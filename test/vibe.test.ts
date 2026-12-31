import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildVibeCliArgs,
  firstVibeKey,
  parseVibeStream,
  vibeProgress,
  vibeExitError,
  VibeTimeLimitError,
  removeVibeHome,
  runVibeFindingVerification,
  runVibeGuidelineComplianceCheck,
  runVibeReview,
  vibeEnv,
  vibeExportUsage,
  vibeCallTimings,
  vibeGenerationMs,
} from '../src/shared/vibe.ts';
import { selectReviewBackends } from '../src/shared/backend-selection.ts';
import { modelSupportsPromptCache } from '../src/shared/config.ts';
import { classifyMainShardFailure } from '../src/shared/retry-policy.ts';
import { IncompleteReviewError } from '../src/shared/types.ts';

describe('vibe backend', () => {
  it('routes vibe models to the Vibe CLI with the Mistral key and no prompt cache', () => {
    const selection = selectReviewBackends({
      providerID: 'vibe',
      modelID: 'deepseek-v4-1-flash-1017',
      apiKey: 'mistral-key',
      auxProviderID: 'vibe',
      auxModelID: 'deepseek-v4-1-flash-1017',
      auxApiKey: '',
    });
    assert.equal(selection.mainCliBackend, 'vibe');
    assert.equal(selection.needsOpencode, false);
    assert.equal(modelSupportsPromptCache('vibe', 'deepseek-v4-1-flash-1017'), false);
  });

  it('runs the catalog model headless with auto-approved bash/read_file only', () => {
    const args = buildVibeCliArgs({
      model: 'vibe/deepseek-v4-1-flash-1017',
      promptFile: '/t/prompt.md',
      outputDir: '/t/out',
      timeLimitSeconds: 600,
    });
    assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), [
      '--model',
      'deepseek-v4-1-flash-1017',
    ]);
    assert.equal(args[args.indexOf('--thinking') + 1], 'low');
    const glm = buildVibeCliArgs({
      model: 'vibe/zai-glm-5-3',
      promptFile: '/t/prompt.md',
      outputDir: '/t/out',
      timeLimitSeconds: 600,
    });
    assert.equal(glm[glm.indexOf('--thinking') + 1], 'high');
    const compliance = buildVibeCliArgs({
      model: 'vibe/zai-glm-5-3',
      modelOptions: { reasoningEffort: 'low' },
      promptFile: '/t/prompt.md',
      outputDir: '/t/out',
      timeLimitSeconds: 600,
    });
    assert.equal(compliance[compliance.indexOf('--thinking') + 1], 'low');
    assert.ok(args.includes('--auto-approve'));
    const tools = args.flatMap((arg, i) => (args[i - 1] === '--enabled-tools' ? [arg] : []));
    assert.deepEqual(tools, ['bash', 'read_file']);
  });

  it('isolates VIBE_HOME so the checkout stays untrusted and no host env leaks', () => {
    const ambient = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'leak';
    let env: NodeJS.ProcessEnv;
    try {
      env = vibeEnv('/tmp/h', 'mistral-key');
    } finally {
      if (ambient === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = ambient;
    }
    assert.equal(env.VIBE_HOME, '/tmp/h/.vibe');
    assert.equal(env.MISTRAL_API_KEY, 'mistral-key');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.VIBE_HEADLESS_KEEP_PROCESSES, 'false');
  });

  it('takes the last assistant message from the streaming NDJSON', () => {
    const stdout = [
      JSON.stringify({ type: 'message', role: 'user', content: [{ type: 'text', text: 'q' }] }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'draft' }],
      }),
      JSON.stringify({ type: 'effect', title: 'bash' }),
      'not json',
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: '{"findings":' },
          { type: 'text', text: '[]}' },
        ],
      }),
    ].join('\n');
    assert.equal(parseVibeStream(stdout), '{"findings":[]}');
    const toolOnlyLast = JSON.stringify({ type: 'message', role: 'assistant', content: [] });
    assert.equal(parseVibeStream(`${stdout}\n${toolOnlyLast}`), '');
  });

  it('logs each completed tool call once across chunks, and a heartbeat in between', () => {
    const logs: string[] = [];
    const progress = vibeProgress('review', (msg) => logs.push(msg), 0);
    const bash = JSON.stringify({
      type: 'effect',
      id: 'e1',
      detail: { kind: 'shell', input: { command: 'git diff main...HEAD' } },
    });
    const read = JSON.stringify({
      type: 'effect',
      id: 'e2',
      detail: { kind: 'file_read', input: { file_path: 'src/a.ts', offset: 10 } },
    });
    progress.feed(
      `${JSON.stringify({ type: 'message', role: 'assistant', content: [] })}\n${bash.slice(0, 20)}`,
      1000,
    );
    progress.feed(`${bash.slice(20)}\n${bash}\n${read}\n`, 5000);
    progress.heartbeat(65_000);
    assert.deepEqual(logs, [
      'review tool done: command=git diff main...HEAD',
      'review tool done: file_path=src/a.ts',
      'review vibe progress: {"elapsedS":65,"toolCalls":2,"sinceLastEntryS":60}',
    ]);
  });

  it('counts model time between the prompt, tool calls and answer, excluding tool runs', () => {
    const entry = (fields: object) => JSON.stringify(fields);
    // Shape of a real run: prompt, a bash call at +1704 ms running 104 ms, answer at +2356 ms.
    const stdout = [
      entry({ type: 'message', role: 'user', createdAt: 1000, updatedAt: 1000 }),
      entry({ type: 'effect', createdAt: 2704, updatedAt: 2808 }),
      entry({ type: 'message', role: 'assistant', createdAt: 3356, updatedAt: 3356 }),
    ].join('\n');
    assert.equal(vibeGenerationMs(stdout), 1704 + 548);
    // Overlapping tool calls count their union once.
    const parallel = [
      entry({ type: 'message', role: 'user', createdAt: 0, updatedAt: 0 }),
      entry({ type: 'effect', createdAt: 100, updatedAt: 500 }),
      entry({ type: 'effect', createdAt: 200, updatedAt: 300 }),
      entry({ type: 'message', role: 'assistant', createdAt: 700, updatedAt: 700 }),
    ].join('\n');
    assert.equal(vibeGenerationMs(parallel), 100 + 200);
    // A message streamed over a span is generation, not excluded like a tool run.
    const streamed = [
      entry({ type: 'message', role: 'user', createdAt: 0, updatedAt: 0 }),
      entry({ type: 'message', role: 'assistant', createdAt: 400, updatedAt: 1000 }),
    ].join('\n');
    assert.equal(vibeGenerationMs(streamed), 1000);
    assert.equal(vibeGenerationMs('not json'), undefined);
  });

  it('times each model call from the journal with its own usage, skipping tool actions', () => {
    const at = (time_unix_ms: number) =>
      JSON.stringify({ type: 'core_input', payload: { input: { determinism: { time_unix_ms } } } });
    const intent = (action_id: string, kind: string) =>
      JSON.stringify({ type: 'action_intent', payload: { action_id, kind } });
    const result = (action_id: string, usage?: object) =>
      JSON.stringify({
        type: 'action_result',
        payload: { action_id, result: { result: { usage } } },
      });
    // Shape of a real run: call 1 issues a tool, the tool runs, call 2 answers.
    const calls = [
      at(1000),
      intent('c1', 'completion'),
      result('c1', { input_tokens: 7643, cached_input_tokens: 3328, output_tokens: 107 }),
      at(4190),
      intent('t1', 'tool'),
      result('t1'),
      at(4580),
      intent('c2', 'completion'),
      result('c2', {
        input_tokens: 8879,
        cached_input_tokens: 7552,
        output_tokens: 25,
        reasoning_tokens: 5,
      }),
      at(5538),
      'not json',
    ];
    const opening = JSON.stringify({ sequence: 1, type: 'command_reserved' });
    // Reasoning is part of output_tokens, so it is not added again.
    assert.deepEqual(vibeCallTimings([opening, ...calls].join('\n')), {
      complete: true,
      calls: [
        { ms: 3190, context: 7643, cached: 3328, output: 107 },
        { ms: 958, context: 8879, cached: 7552, output: 25 },
      ],
    });
    // A journal whose first segment Vibe dropped after a snapshot is marked incomplete.
    const resumed = JSON.stringify({ sequence: 31, type: 'command_reserved' });
    assert.equal(vibeCallTimings([resumed, ...calls].join('\n')).complete, false);
  });

  it('reports uncached input separately from cache reads', () => {
    const usage = vibeExportUsage(
      JSON.stringify({
        usage: { input_tokens: 15334, output_tokens: 60, cached_input_tokens: 8960 },
      }),
    );
    assert.deepEqual(usage, {
      input: 6374,
      output: 60,
      reasoning: 0,
      cacheRead: 8960,
      cacheWrite: 0,
    });
  });

  it('removes a home whose plugin files Vibe made read-only', () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-vibe-test-'));
    const plugin = join(home, '.vibe', 'plugins', 'p');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, 'plugin.json'), '{}');
    chmodSync(join(plugin, 'plugin.json'), 0o444);
    chmodSync(plugin, 0o555);
    removeVibeHome(home);
    assert.equal(existsSync(home), false);
  });

  it('keeps streamed text only when Vibe stops at its deadline, and reads that as a timeout', () => {
    const deadline = vibeExitError('review', 3, 'deadline', 'stderr', '{"findings":[]}');
    assert.ok(deadline instanceof VibeTimeLimitError);
    assert.equal(deadline.text, '{"findings":[]}');
    assert.equal(classifyMainShardFailure(deadline).failureClass, 'timeout');
    const refusal = vibeExitError('review', 3, 'refusal', 'declined', '');
    assert.ok(!(refusal instanceof VibeTimeLimitError));
    assert.match(refusal.message, /exited 3 \(refusal\): declined/);
  });

  it('retries a Vibe billing refusal under the replacement key in a fresh CLI process', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-vibe-fake-'));
    const path = process.env.PATH;
    t.after(() => {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    });
    process.env.PATH = path ? `${dir}:${path}` : dir;
    const answer = JSON.stringify({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: '{"findings":[]}' }],
    });
    writeFileSync(
      join(dir, 'vibe'),
      [
        '#!/bin/sh',
        `if [ "$MISTRAL_API_KEY" = quoted ]; then echo '${answer.replace('findings', 'payment required')}'; exit 1; fi`,
        'while [ $# -gt 0 ]; do [ "$1" = --output-dir ] && out="$2"; shift; done',
        // The billing sentence is free text; only the export's error code names the refusal.
        'if [ "$MISTRAL_API_KEY" = blocked ]; then',
        '  mkdir -p "$out"',
        `  printf '%s\\n' '{"outcome":"infrastructure_failure","error":{"code":"model_billing_denied"}}' > "$out/export.json"`,
        `  echo "Error: You've used your weekly included Vibe usage." >&2; exit 2`,
        'fi',
        '[ "$MISTRAL_API_KEY" = working ] || exit 1',
        `echo '${answer}'`,
      ].join('\n'),
      { mode: 0o755 },
    );
    let key = 'blocked';
    const runtime = {
      parent: dir,
      apiKeyFor: () => key,
      rejectKey(role: string, failed: string) {
        assert.equal(role, 'vibe/m');
        assert.equal(failed, 'blocked');
        return (key = 'working');
      },
    };
    assert.deepEqual(
      await runVibeGuidelineComplianceCheck(dir, 'vibe/m', 'ctx', 'rules', () => {}, {
        runtime,
        timeoutMs: 10000,
      }),
      [],
    );
    assert.equal(key, 'working');
    key = 'quoted';
    await assert.rejects(
      runVibeGuidelineComplianceCheck(dir, 'vibe/m', 'ctx', 'rules', () => {}, {
        runtime,
        timeoutMs: 10000,
      }),
      /exited 1/,
    );
  });

  it('returns what Vibe streamed before its deadline as a partial review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-vibe-fake-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const answer = JSON.stringify({
      findings: [{ path: 'a.ts', line: 1, severity: 'P1', title: 't', body: 'b' }],
    });
    const line = JSON.stringify({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: answer }],
    });
    // Stands in for the CLI: streams one answer, records a deadline, exits 3 like Vibe.
    writeFileSync(
      join(bin, 'vibe'),
      [
        '#!/bin/sh',
        'while [ $# -gt 0 ]; do [ "$1" = --output-dir ] && out="$2"; shift; done',
        'mkdir -p "$out"',
        `printf '%s\\n' '{"outcome":"deadline","error":{"code":"any"},"usage":{}}' > "$out/export.json"`,
        `printf '%s\\n' '${line}'`,
        'exit 3',
      ].join('\n'),
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const result = await runVibeReview(dir, 'vibe/m', 'ctx', '', () => {}, {
        runtime: { parent: dir, apiKeyFor: () => 'k' },
        timeoutMs: 60_000,
      });
      assert.equal(result.partial, true);
      assert.deepEqual(
        result.findings.map(({ path: file, title }) => [file, title]),
        [['a.ts', 't']],
      );
      // The guideline pass keeps them too, as the IncompleteReviewError its caller reads.
      await assert.rejects(
        runVibeGuidelineComplianceCheck(dir, 'vibe/m', 'ctx', 'rules', () => {}, {
          runtime: { parent: dir, apiKeyFor: () => 'k' },
          timeoutMs: 60_000,
        }),
        (error: unknown) =>
          error instanceof IncompleteReviewError && error.findings[0]?.title === 't',
      );
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an empty main review only when no tool ran', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-vibe-fake-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const message = (text: string) =>
      JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] });
    const answer = message(JSON.stringify({ summary: ' ', findings: [] }));
    const tool = JSON.stringify({ type: 'effect', id: 'e1', detail: { input: { path: 'a.ts' } } });
    // Each session prints its own reply; the last one repeats.
    const reply = (...sessions: string[][]) => {
      rmSync(join(dir, 'calls'), { force: true });
      writeFileSync(
        join(bin, 'vibe'),
        [
          '#!/bin/sh',
          `n=$(($(cat "${dir}/calls" 2>/dev/null || echo 0) + 1)); echo $n > "${dir}/calls"`,
          ...sessions.flatMap((lines, index) => [
            ...(index < sessions.length - 1 ? [`if [ $n = ${index + 1} ]; then`] : []),
            ...lines.map((line) => `printf '%s\\n' '${line}'`),
            ...(index < sessions.length - 1 ? ['exit; fi'] : []),
          ]),
        ].join('\n'),
        { mode: 0o755 },
      );
    };
    const review = (lensAddendum?: string) =>
      runVibeReview(dir, 'vibe/m', 'ctx', '', () => {}, {
        runtime: { parent: dir, apiKeyFor: () => 'k' },
        timeoutMs: 60_000,
        lensAddendum,
      });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      // Unparseable first, then an empty repair, counts as empty too.
      for (const sessions of [[[message('Looks fine.')], [answer]], [[answer]]]) {
        reply(...sessions);
        assert.deepEqual(
          classifyMainShardFailure(await review().catch((error: unknown) => error)),
          { failureClass: 'empty-review', retryable: true },
        );
      }
      assert.deepEqual((await review('lens')).findings, []);
      for (const sessions of [[[tool, answer]], [[tool, message('Looks fine.')], [answer]]]) {
        reply(...sessions);
        assert.deepEqual((await review()).findings, []);
      }
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries an unlisted model once and repairs an unparseable verifier or guideline reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-vibe-fake-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const say = (text: string) =>
      `printf '%s\\n' '${JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text }] })}'`;
    const answer = JSON.stringify({
      verdicts: [{ index: 0, verdict: 'refuted', reason: 'r' }],
      findings: [{ path: 'a.ts', line: 1, severity: 'P3', title: 't', body: 'b' }],
    });
    // Call 1 fails like a session that did not list the model; calls 2, 4 and 6 answer in
    // prose; call 7, a repair, streams its answer and stops at Vibe's deadline.
    writeFileSync(
      join(bin, 'vibe'),
      [
        '#!/bin/sh',
        `n=$(($(cat "${dir}/calls" 2>/dev/null || echo 0) + 1)); echo $n > "${dir}/calls"`,
        'if [ $n = 1 ]; then echo "Error: Unknown model: m. Available: x" >&2; exit 1; fi',
        `if [ $n = 2 ] || [ $n = 4 ] || [ $n = 6 ]; then ${say('Here is my answer.')}; exit 0; fi`,
        say(answer),
        'while [ $# -gt 0 ]; do [ "$1" = --output-dir ] && out="$2"; shift; done',
        `if [ $n = 7 ]; then mkdir -p "$out"; echo '{"outcome":"deadline","usage":{}}' > "$out/export.json"; exit 3; fi`,
      ].join('\n'),
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    const options = { runtime: { parent: dir, apiKeyFor: () => 'k' }, timeoutMs: 60_000 };
    const finding = { path: 'a.ts', line: 1, severity: 'P3', title: 't', body: 'b' };
    try {
      const verdicts = await runVibeFindingVerification(
        dir,
        'vibe/m',
        'ctx',
        [finding],
        () => {},
        options,
      );
      assert.deepEqual(
        verdicts?.map((verdict) => verdict.verdict),
        ['refuted'],
      );
      const findings = await runVibeGuidelineComplianceCheck(
        dir,
        'vibe/m',
        'ctx',
        'rules',
        () => {},
        options,
      );
      assert.deepEqual(
        findings.map((found) => found.title),
        ['t'],
      );
      await assert.rejects(
        runVibeGuidelineComplianceCheck(dir, 'vibe/m', 'ctx', 'rules', () => {}, options),
        (error: unknown) =>
          error instanceof IncompleteReviewError && error.findings[0]?.title === 't',
      );
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries once on an upstream 5xx unless the caller retries with a fresh window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-vibe-fake-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const answer = JSON.stringify({ verdicts: [{ index: 0, verdict: 'refuted', reason: 'r' }] });
    writeFileSync(
      join(bin, 'vibe'),
      [
        '#!/bin/sh',
        `n=$(($(cat "${dir}/calls" 2>/dev/null || echo 0) + 1)); echo $n > "${dir}/calls"`,
        `if [ $n = 1 ]; then head -c 1200 /dev/zero | tr '\\0' x >&2; echo "body.data.id Field required [input_value={'error': {'raw_status_code': 502}}]" >&2; exit 2; fi`,
        `printf '%s\\n' '${JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: answer }] })}'`,
      ].join('\n'),
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const verdicts = await runVibeFindingVerification(
        dir,
        'vibe/m',
        'ctx',
        [{ path: 'a.ts', line: 1, severity: 'P3', title: 't', body: 'b' }],
        () => {},
        { runtime: { parent: dir, apiKeyFor: () => 'k' }, timeoutMs: 60_000 },
      );
      assert.deepEqual(
        verdicts?.map((verdict) => verdict.verdict),
        ['refuted'],
      );
      // A main shard's first attempt leaves the 5xx to the shard retry.
      rmSync(join(dir, 'calls'));
      const failure = await runVibeReview(dir, 'vibe/m', 'ctx', '', () => {}, {
        runtime: { parent: dir, apiKeyFor: () => 'k' },
        timeoutMs: 60_000,
        skipUpstreamRetry: true,
      }).catch((error: unknown) => error);
      assert.deepEqual(classifyMainShardFailure(failure), {
        failureClass: 'provider-transient',
        retryable: true,
      });
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the first key of a comma-separated pool and rejects an empty one', () => {
    assert.equal(firstVibeKey(' , k1, k2'), 'k1');
    assert.throws(() => firstVibeKey(' , '), /Missing Mistral API key/);
  });
});
