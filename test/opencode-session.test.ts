import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  createReviewSession,
  configureOpencodeTelemetry,
  finalizeOpencodeSessionsByLabel,
  generationMs,
  opencodeTask,
  promptInSession,
  startProgressLogger,
} from '../src/shared/opencode-session.ts';
import { DENY_ALL } from '../src/shared/opencode-config.ts';
import { rateLimitStall } from '../src/shared/retry-policy.ts';
import { fakeOpencodeServer, fakeRuntime as runtime } from './support/opencode-fake.ts';

import { createTelemetryRecorder } from '../src/shared/telemetry.ts';
import { createToolTelemetryAccumulator } from '../src/shared/tool-telemetry.ts';

const log = () => undefined;

describe('createReviewSession', () => {
  it('applies the retry budget and cancellation to session creation', async (t) => {
    const fake = fakeOpencodeServer(() => ({ text: '{}' }));
    const rt = runtime(fake);
    const controller = new AbortController();
    const create = () => createReviewSession(rt, { label: 'review', model: 'mistral/m' });
    await assert.rejects(
      opencodeTask.run({ signal: controller.signal, deadline: Date.now() - 1 }, create),
      /OpenCode task timed out/,
    );
    assert.equal(fake.calls.length, 0);
    t.mock.method(fake.client.session, 'create', async (_params, options) => {
      controller.abort();
      assert.ok(options.signal.aborted);
      return { id: 'cancelled' };
    });
    await assert.rejects(opencodeTask.run({ signal: controller.signal }, create), {
      name: 'AbortError',
    });
    assert.equal(fake.calls.length, 0);
  });

  it('stops fork setup when its shared deadline expires between requests', async (t) => {
    const fake = fakeOpencodeServer(() => ({ text: '{}' }));
    const rt = runtime(fake);
    const source = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    let now = Date.now();
    const deadline = now + 100;
    t.mock.method(Date, 'now', () => now);
    const fork = fake.client.session.fork.bind(fake.client.session);
    t.mock.method(fake.client.session, 'fork', async (...args) => {
      assert.ok(args[1]?.signal);
      const result = await fork(...args);
      now = deadline;
      return result;
    });
    const calls = fake.calls.length;
    await assert.rejects(
      createReviewSession(rt, {
        label: 'finding-verification-recovery',
        model: 'openai/gpt-5',
        forkFrom: source,
        deadline,
      }),
      /Session setup budget exhausted/,
    );
    assert.equal(fake.calls.length - calls, 1);
  });

  it('registers independent phase labels without model options, including forked verifiers', async () => {
    const fake = fakeOpencodeServer(() => ({ text: '{}' }));
    const rt = runtime(fake);
    rt.explorationExperiment.readEvidence = 'linked';
    rt.explorationExperiment.readEvidencePhase = 'verification';
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    const fork = await createReviewSession(rt, {
      label: 'finding-verification',
      model: 'openai/gpt-5',
      forkFrom: id,
    });
    const options = JSON.parse(readFileSync(rt.sessionOptionsFile, 'utf8'));
    assert.deepEqual(options[id], { jbotSessionLabel: 'review' });
    assert.deepEqual(options[fork], { jbotSessionLabel: 'finding-verification' });
    assert.equal('JBOT_EXPLORATION_CONFIG' in fake.sessions.get(fork)!.environment!, false);
  });

  it('registers Anthropic effort as `effort` for mapped, forked and direct options', async () => {
    const model = 'anthropic/claude-haiku-5-5';
    const rt = runtime(
      fakeOpencodeServer(() => ({ text: '{}' })),
      {
        modelOptions: {
          [model]: { main: { reasoningEffort: 'high' }, verify: { reasoningEffort: 'medium' } },
        },
      },
    );
    const main = await createReviewSession(rt, { label: 'review', model });
    const verify = await createReviewSession(rt, {
      label: 'finding-verification',
      model,
      tier: 'verify',
      forkFrom: main,
    });
    const direct = await createReviewSession(rt, {
      label: 'guideline-compliance',
      model,
      modelOptions: { reasoningEffort: 'low' },
    });
    const options = JSON.parse(readFileSync(rt.sessionOptionsFile, 'utf8'));
    assert.deepEqual(options[main], { effort: 'high' });
    assert.deepEqual(options[verify], { effort: 'medium' });
    assert.deepEqual(options[direct], { effort: 'low' });
  });

  it('creates a plan session at the workspace with the ruleset and replaces its shell env', async () => {
    const fake = fakeOpencodeServer(() => ({ text: '{}' }));
    const id = await createReviewSession(runtime(fake), { label: 'review', model: 'openai/gpt-5' });
    const session = fake.sessions.get(id)!;
    assert.equal(session.agent, 'plan');
    assert.deepEqual(session.model, { providerID: 'openai', id: 'gpt-5' });
    assert.ok(Array.isArray(session.permissions) && session.permissions.length > 0);
    assert.ok(session.environment && 'PATH' in session.environment);
    assert.equal('OPENCODE_CONFIG_CONTENT' in session.environment!, false);
    const plain = await createReviewSession(runtime(fake), {
      label: 'plain',
      model: 'openai/gpt-5',
      agent: 'jbot-plain',
    });
    // session rules append after the agent's, so a tool-less session carries deny-all itself
    assert.deepEqual(fake.sessions.get(plain)!.permissions, DENY_ALL);
  });
});

describe('promptInSession', () => {
  it('does not dispatch a cancelled task or repair after the original deadline', async () => {
    const fake = fakeOpencodeServer(() => ({ text: '{}' }));
    const rt = runtime(fake);
    const model = 'mistral/m';
    const id = await createReviewSession(rt, { label: 'review', model });
    const controller = new AbortController();
    const prompt = () =>
      promptInSession(rt, id, { model, label: 'review-repair', text: 'fix', log });
    await assert.rejects(
      opencodeTask.run({ signal: controller.signal, deadline: Date.now() - 1 }, prompt),
      /OpenCode task timed out/,
    );
    controller.abort();
    await assert.rejects(opencodeTask.run({ signal: controller.signal }, prompt), {
      name: 'AbortError',
    });
    assert.equal(fake.prompts.length, 0);
  });

  it('interrupts a cancelled turn at once and still records its usage', async () => {
    const fake = fakeOpencodeServer(() => ({ hang: true }));
    const rt = runtime(fake);
    const model = 'openai/gpt-5';
    const id = await createReviewSession(rt, { label: 'finding-verification', model });
    const controller = new AbortController();
    const usages: unknown[] = [];
    const prompt = opencodeTask.run({ signal: controller.signal }, () =>
      promptInSession(rt, id, {
        model,
        label: 'finding-verification',
        text: 'check',
        log: (message) => {
          if (message.startsWith('Calling')) setTimeout(() => controller.abort(), 20);
        },
        onTokenUsage: (usage) => usages.push(usage),
      }),
    );
    await assert.rejects(prompt, { name: 'AbortError' });
    assert.equal(fake.sessions.get(id)!.interrupted, 1);
    assert.equal(usages.length, 1);
  });

  it('returns the newest completed assistant text and records usage once, sending no message id', async () => {
    const fake = fakeOpencodeServer((_s, text) => ({
      text: `echo:${text}`,
      delayMs: 20,
      steps: 3,
    }));
    const rt = runtime(fake);
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    const usage: unknown[] = [];
    const first = await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'one',
      label: 'review',
      timeoutMs: 5_000,
      log,
      onTokenUsage: (u) => usage.push(u),
    });
    const second = await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'two',
      label: 'review',
      timeoutMs: 5_000,
      log,
    });
    assert.equal(first, 'echo:one');
    assert.equal(second, 'echo:two');
    assert.equal(usage.length, 1);
    assert.equal((usage[0] as { input: number }).input, 30, 'usage spans every step of the turn');
    assert.ok(fake.prompts.every((p) => p.body.id === undefined));
    assert.ok(fake.calls.some((c) => /POST .*\/wait$/.test(c)));
  });

  it('hands off successful tool inputs from review without copying outputs or verification history', async () => {
    const fake = fakeOpencodeServer(() => ({
      text: '{}',
      tools: [
        {
          name: 'read',
          input: { filePath: 'guard.ts', offset: 20 },
          output: 'source; reviewer conclusion',
        },
      ],
    }));
    const rt = runtime(fake);
    const observed = [];
    rt.onSourceRead = (tool, input) => observed.push({ tool, input });
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'review',
      label: 'review',
      timeoutMs: 5000,
      log,
    });
    await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'verify',
      label: 'finding-verification',
      timeoutMs: 5000,
      log,
    });
    assert.deepEqual(observed, [{ tool: 'read', input: { filePath: 'guard.ts', offset: 20 } }]);
  });

  it('waits in slices shorter than the fetch header timeout and keeps waiting across them', async () => {
    const fake = fakeOpencodeServer(() => ({ text: 'late', delayMs: 250 }));
    const rt = runtime(fake);
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    const result = await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'x',
      label: 'review',
      timeoutMs: 5_000,
      log,
      waitSliceMs: 100,
    });
    assert.equal(result, 'late');
    assert.ok(
      fake.sessions.get(id)!.abortedWaits >= 2,
      'earlier slices were abandoned, not treated as failures',
    );
    assert.equal(fake.sessions.get(id)!.interrupted, 0);
  });

  it('surfaces an assistant error and treats a reasoning-only reply as empty text', async () => {
    const fake = fakeOpencodeServer((_s, text) =>
      text === 'boom' ? { text: 'x', error: 'provider exploded' } : {},
    );
    const rt = runtime(fake);
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    await assert.rejects(
      promptInSession(rt, id, {
        model: 'openai/gpt-5',
        text: 'boom',
        label: 'review',
        timeoutMs: 5_000,
        log,
      }),
      /provider exploded/,
    );
    const empty = await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'quiet',
      label: 'review',
      timeoutMs: 5_000,
      log,
    });
    assert.equal(empty, '');
  });

  it('wraps up a cut-off turn: interrupt, switch to jbot-wrapup, prompt again, restore the agent', async () => {
    const fake = fakeOpencodeServer((session, text) =>
      session.agent === 'jbot-wrapup'
        ? { text: '{"findings":[]}' }
        : { hang: true, text, tools: [{ name: 'read', input: { filePath: 'guard.ts' } }] },
    );
    const pack = {
      ranges: new Map(),
      lines: new Map(),
      symbols: new Set(),
      directories: new Set(),
    };
    const rt = runtime(fake, {
      suppliedContext: (session) => (session === 'review' ? pack : undefined),
    });
    const recorder = createTelemetryRecorder(true);
    configureOpencodeTelemetry(fake.client, createToolTelemetryAccumulator(recorder, 'salt'));
    const reads = [],
      usage = [];
    rt.onSourceRead = (tool, input) => reads.push({ tool, input });
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    const outcome = { wrappedUp: false };
    const result = await promptInSession(rt, id, {
      model: 'openai/gpt-5',
      text: 'long',
      label: 'review',
      timeoutMs: 60_000,
      log,
      outcome,
      wrapUpReserveMs: 59_000,
      onTokenUsage: (value, _model, label) => usage.push({ label, ...value }),
    });
    assert.equal(result, '{"findings":[]}');
    assert.equal(outcome.wrappedUp, true);
    const session = fake.sessions.get(id)!;
    assert.equal(session.interrupted, 1);
    assert.equal(session.agent, 'plan');
    assert.equal(fake.prompts.length, 2);
    assert.deepEqual(reads, [{ tool: 'read', input: { filePath: 'guard.ts' } }]);
    const rows = recorder
      .toJsonl()
      .split('\n')
      .map((line) => JSON.parse(line));
    const main = rows.find((row) => row.session === 'review' && row.kind === 'exploration');
    const wrap = rows.find((row) => row.session === 'review-wrap-up' && row.kind === 'exploration');
    assert.ok(main);
    assert.ok(wrap);
    assert.equal(main.toolCalls, 1);
    assert.equal(main.stopReason, 'aborted');
    assert.equal(wrap.toolCalls, 0);
    assert.equal(wrap.stopReason, 'completed');
    assert.deepEqual([wrap.suppliedRereads, wrap.suppliedSearches], [0, 0]);
    assert.deepEqual(
      usage.map((row) => [row.label, row.input]),
      [
        ['review-wrap-up', 10],
        ['review', 10],
      ],
    );
  });

  it('does not count the main turn again when wrap-up fails', async () => {
    const fake = fakeOpencodeServer((session) =>
      session.agent === 'jbot-wrapup'
        ? { error: 'provider failure' }
        : { hang: true, tools: [{ name: 'read', input: { path: 'guard.ts' } }] },
    );
    const rt = runtime(fake);
    const recorder = createTelemetryRecorder(true);
    configureOpencodeTelemetry(fake.client, createToolTelemetryAccumulator(recorder, 'salt'));
    const usage: object[] = [];
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    await assert.rejects(
      promptInSession(rt, id, {
        model: 'openai/gpt-5',
        text: 'review',
        label: 'review',
        log,
        timeoutMs: 60_000,
        wrapUpReserveMs: 59_990,
        outcome: { wrappedUp: false },
        onTokenUsage: (row) => usage.push(row),
      }),
      /provider failure/,
    );
    const rows = recorder
      .toJsonl()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(rows.find((r) => r.kind === 'exploration' && r.session === 'review').toolCalls, 1);
    assert.deepEqual(
      usage.map((u) => (u as { input: number }).input),
      [10, 10],
    );
  });

  it('reports a listing that stops short and leaves usage unknown without token counts', async () => {
    const fake = fakeOpencodeServer((_s, text) =>
      text === 'deep' ? { text: 'x', steps: 250 } : { text: 'x', noTokens: true },
    );
    const rt = runtime(fake);
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    const lines: string[] = [];
    const usage: object[] = [];
    const spec = {
      model: 'openai/gpt-5',
      label: 'review',
      timeoutMs: 5_000,
      log: (m: string) => lines.push(m),
      onTokenUsage: (u: object) => usage.push(u),
    };
    await promptInSession(rt, id, { ...spec, text: 'first' });
    await promptInSession(rt, id, { ...spec, text: 'deep' });
    assert.deepEqual(Object.keys(usage[0]!), ['promptBytes']);
    assert.ok(lines.some((line) => line.includes('turn listing incomplete')));
  });

  it('interrupts the session when the prompt request itself fails', async () => {
    const fake = fakeOpencodeServer(() => ({ rejectPrompt: true }));
    const rt = runtime(fake);
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    await assert.rejects(
      promptInSession(rt, id, {
        model: 'openai/gpt-5',
        text: 'x',
        label: 'review',
        timeoutMs: 5_000,
        log,
      }),
    );
    assert.equal(fake.sessions.get(id)!.interrupted, 1);
  });

  it('interrupts ordinary and wrap-up turns at their deadline without a nested wrap-up', async () => {
    for (const agent of ['plan', 'jbot-wrapup']) {
      const fake = fakeOpencodeServer(() => ({
        hang: true,
        tools: [{ name: 'read', input: { path: 'guard.ts' } }],
      }));
      const rt = runtime(fake);
      const recorder = createTelemetryRecorder(true);
      configureOpencodeTelemetry(fake.client, createToolTelemetryAccumulator(recorder, 'salt'));
      const usage: object[] = [];
      const id = await createReviewSession(rt, {
        label: 'review',
        model: 'openai/gpt-5',
        agent,
      });
      await assert.rejects(
        promptInSession(rt, id, {
          model: 'openai/gpt-5',
          text: 'x',
          label: 'verify',
          timeoutMs: 100,
          outcome: agent === 'jbot-wrapup' ? { wrappedUp: false } : undefined,
          wrapUpReserveMs: 90,
          log,
          onTokenUsage: (row) => usage.push(row),
        }),
        /did not finish within/,
      );
      assert.equal(fake.sessions.get(id)!.interrupted, 1);
      assert.equal(fake.prompts.length, 1);
      const row = recorder
        .toJsonl()
        .split('\n')
        .map((line) => JSON.parse(line))
        .find((row) => row.kind === 'exploration');
      assert.equal(row.toolCalls, 1);
      assert.equal(row.stopReason, 'failed');
      assert.equal((usage[0] as { input: number }).input, 10);
    }
  });
});

describe('wrap-up capability', () => {
  it('follows the agent: review turns can be finalized, a tool-less one never reserves', async () => {
    const fake = fakeOpencodeServer((session) =>
      session.agent === 'jbot-wrapup' ? { text: 'done' } : { hang: true },
    );
    const rt = runtime(fake);
    const aux = await createReviewSession(rt, { label: 'aux', model: 'openai/gpt-5' });
    const plain = await createReviewSession(rt, {
      label: 'plain',
      model: 'openai/gpt-5',
      agent: 'jbot-plain',
    });
    const auxTurn = promptInSession(rt, aux, {
      model: 'openai/gpt-5',
      text: 'x',
      label: 'aux',
      timeoutMs: 60_000,
      log,
    });
    const outcome = { wrappedUp: false };
    const plainTurn = promptInSession(rt, plain, {
      model: 'openai/gpt-5',
      text: 'x',
      label: 'plain',
      timeoutMs: 300,
      log,
      outcome,
      wrapUpReserveMs: 250,
    });
    while (fake.prompts.length < 2) await new Promise((r) => setTimeout(r, 5));
    assert.equal(finalizeOpencodeSessionsByLabel(rt.client, 'aux', log, 30_000), 1);
    assert.equal(await auxTurn, 'done');
    assert.equal(fake.sessions.get(aux)!.agent, 'plan');
    assert.equal(finalizeOpencodeSessionsByLabel(rt.client, 'plain', log, 30_000), 0);
    await assert.rejects(plainTurn, /did not finish within/);
    assert.equal(outcome.wrappedUp, false);
  });
});

describe('startProgressLogger', () => {
  it('logs tool calls and failures for known sessions by label and ignores the rest', async () => {
    const fake = fakeOpencodeServer(() => ({ text: '' }));
    const rt = runtime(fake);
    const lines: string[] = [];
    const stop = startProgressLogger(rt.client, (m) => lines.push(m));
    const id = await createReviewSession(rt, { label: 'review', model: 'openai/gpt-5' });
    await new Promise((r) => setTimeout(r, 50));
    fake.emit({
      type: 'session.tool.called',
      data: { sessionID: id, input: { command: 'git  diff\n--stat' } },
    });
    fake.emit({
      type: 'session.tool.called',
      data: { sessionID: id, input: { include: '*.ts', path: 'src', pattern: 'runPrReview' } },
    });
    fake.emit({
      type: 'session.tool.called',
      data: { sessionID: 'ses_unknown', input: { filePath: 'x' } },
    });
    fake.emit({
      type: 'session.execution.failed',
      data: { sessionID: id, error: { message: 'quota' } },
    });
    await new Promise((r) => setTimeout(r, 50));
    stop();
    assert.deepEqual(lines, [
      'review tool: command=git diff --stat',
      'review tool: pattern=runPrReview',
      'review execution failed: quota',
    ]);
  });

  it('stops a turn stuck behind a provider rate limit instead of waiting it out', async (t) => {
    const error = { type: 'provider.rate-limit', message: 'Rate limit exceeded.', status: 429 };
    const now = Date.now();
    assert.equal(rateLimitStall({ attempt: 2, at: now + 5_000, error }, now), undefined);
    assert.equal(
      rateLimitStall({ attempt: 2, at: now + 900_000, error: { message: 'overloaded' } }, now),
      undefined,
    );
    assert.match(rateLimitStall({ attempt: 4, at: now + 5_000, error }, now) ?? '', /attempt 4/);

    const fake = fakeOpencodeServer(() => ({ hang: true }));
    const rt = runtime(fake);
    const lines: string[] = [];
    // The first event stream breaks: the logger must resubscribe to see the retries.
    const subscribe = fake.client.event.subscribe.bind(fake.client.event);
    let streams = 0;
    t.mock.method(fake.client.event, 'subscribe', (...args: Parameters<typeof subscribe>) =>
      streams++ === 0
        ? ({
            [Symbol.asyncIterator]: () => ({
              next: () => Promise.reject(new Error('stream reset')),
            }),
          } as unknown as ReturnType<typeof subscribe>)
        : subscribe(...args),
    );
    const stop = startProgressLogger(rt.client, (m) => lines.push(m));
    const model = 'opencode/muse-spark-1.3-contributor-free';
    const id = await createReviewSession(rt, { label: 'review', model });
    // Its interrupt fails, so only the next wait slice can end the turn.
    const stuck = await createReviewSession(rt, { label: 'lens', model });
    const interrupt = fake.client.session.interrupt.bind(fake.client.session);
    t.mock.method(fake.client.session, 'interrupt', (...args: Parameters<typeof interrupt>) =>
      args[0].sessionID === stuck ? Promise.reject(new Error('down')) : interrupt(...args),
    );
    const turn = promptInSession(rt, id, { label: 'review', log, model, text: 'review this' });
    const stuckTurn = promptInSession(rt, stuck, {
      label: 'lens',
      log,
      model,
      text: 'review this',
      waitSliceMs: 20,
    });
    while (fake.prompts.length < 2 || streams < 2) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 50));
    const retry = (sessionID: string, at: unknown, err: unknown = error) =>
      fake.emit({
        type: 'session.retry.scheduled',
        data: { sessionID, attempt: 2, at, error: err },
      });
    retry(id, 'soon');
    retry(id, Date.now() + 900_000, {});
    for (const session of [id, stuck]) retry(session, Date.now() + 900_000);
    await assert.rejects(
      turn,
      /review prompt stopped on a provider rate limit: Rate limit exceeded\./,
    );
    await assert.rejects(stuckTurn, /lens prompt stopped on a provider rate limit/);
    stop();
    assert.ok(fake.sessions.get(id)!.interrupted > 0);
    assert.deepEqual(
      lines.filter((line) => /stream ended|provider retry/.test(line)),
      [
        '(progress stream ended: stream reset)',
        'review provider retry 2: Rate limit exceeded.; not waiting it out',
        'lens provider retry 2: Rate limit exceeded.; not waiting it out',
      ],
    );
  });
});

describe('generationMs', () => {
  it('subtracts merged tool execution and abstains when steps or tool starts are missing; skips token-less steps', () => {
    const tool = (ran: number, completed: number) => ({
      type: 'tool' as const,
      id: `t${ran}`,
      name: 'read',
      state: { status: 'completed' },
      time: { created: ran - 5, ran, completed },
    });
    const step = (created: number, completed?: number, content = [tool(20, 50), tool(40, 70)]) => ({
      id: `m${created}`,
      type: 'assistant',
      time: { created, completed },
      content,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    });
    // 100 ms span, overlapping tools busy 20→70 = 50 ms; second step has no tools.
    assert.equal(generationMs([step(0, 100), step(100, 130, [])]), 80);
    assert.equal(generationMs([step(0, 100), step(100)]), undefined);
    // A step without token counts contributes no time either.
    assert.equal(generationMs([step(0, 100), { ...step(100, 400), tokens: undefined }]), 50);
    const unstarted = { ...tool(20, 50), time: { created: 15, completed: 50 } };
    assert.equal(generationMs([step(0, 100, [unstarted])]), undefined);
    const unfinished = { ...tool(60, 0), time: { created: 55, ran: 60 } };
    assert.equal(generationMs([step(0, 100, [unfinished])]), 60);
    // Settlement after the response body ended is not model time.
    const streamedStep = step(0, 150, [tool(110, 140)]);
    assert.equal(
      generationMs([{ ...streamedStep, time: { ...streamedStep.time, streamed: 100 } }]),
      100,
    );
  });
});
