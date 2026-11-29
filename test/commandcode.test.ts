import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { mainReviewModelOptions } from '../src/shared/config.ts';
import { NativeEvidenceStore } from '../src/shared/native-evidence.ts';
import { REVIEW_LENSES } from '../src/shared/prompt.ts';
import { IncompleteReviewError } from '../src/shared/types.ts';

import {
  buildCommandCodeCliArgs,
  runCommandCodeReview,
  runCommandCodeAddressedPriorCommentsCheck,
  runCommandCodeGuidelineComplianceCheck,
  runCommandCodeFindingVerification,
  classifyCommandCodePromptFailure,
  composeCommandCodeMonthlyWindow,
  formatCommandCodeKeyProbeLine,
  pickCommandCodeAccessKey,
  selectCommandCodeAccessKey,
  formatCommandCodePlanUsage,
  parseCommandCodeMonthlySpend,
  parseCommandCodePeriodBounds,
  parseCommandCodePlanUsage,
  commandCodeEnvForHome,
  commandCodeSessionEffort,
  commandCodeAuthPath,
  commandCodeSessionEstimatedCost,
  formatCommandCodePromptTimeoutMessage,
  isCommandCodeProvider,
  parseCommandCodeJsonOutput,
  parseCommandCodeModelList,
  writeCommandCodeAuth,
  writeCommandCodeReadOnlySettings,
} from '../src/shared/commandcode.ts';
import { truncateUtf8WithNotice } from '../src/shared/prompt.ts';

describe('CommandCode CLI provider helpers', () => {
  it('matches only the explicit commandcode provider id', () => {
    assert.equal(isCommandCodeProvider('commandcode'), true);
    assert.equal(isCommandCodeProvider('CommandCode'), false);
    assert.equal(isCommandCodeProvider(' commandcode '), false);
  });

  it('writes the CLI auth file from a single access key', () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-commandcode-home-'));
    try {
      const path = writeCommandCodeAuth('cc-access-key', home);

      assert.equal(path, commandCodeAuthPath(home));
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { apiKey: 'cc-access-key' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('omits --model for the default CommandCode model', () => {
    assert.deepEqual(buildCommandCodeCliArgs({ model: 'commandcode/default' }), [
      '-p',
      '--trust',
      '--skip-onboarding',
      '--no-skills',
      '--no-auto-update',
      '--output-format',
      'json',
      '--permission-mode',
      'plan',
      '--max-turns',
      '1000',
    ]);
  });

  it('passes explicit CommandCode model ids without the provider prefix', () => {
    assert.deepEqual(buildCommandCodeCliArgs({ model: 'commandcode/Qwen/Qwen3.7-Max' }), [
      '-p',
      '--trust',
      '--skip-onboarding',
      '--no-skills',
      '--no-auto-update',
      '--output-format',
      'json',
      '--permission-mode',
      'plan',
      '--max-turns',
      '1000',
      '--model',
      'Qwen/Qwen3.7-Max',
    ]);
    assert.deepEqual(
      buildCommandCodeCliArgs({
        model: 'commandcode/deepseek/deepseek-v4-flash',
        effort: 'high',
      }).slice(-4),
      ['--model', 'deepseek/deepseek-v4-flash', '--effort', 'high'],
    );
  });

  it('delivers --effort from the per-model allowlist: built-in defaults on match or fallback, clamped when explicit', () => {
    // Built-in defaults (main medium, aux low) deliver where the model
    // declares that tier and otherwise take the entry's fallback, so DeepSeek
    // flash mains run low; explicit efforts clamp so one global knob still
    // reaches restricted models. The main path exercises the raw matrix.
    const deepseek = 'commandcode/deepseek/deepseek-v4-flash';
    const effortOf = (model: string, opts: Record<string, unknown> | undefined, explicit = false) =>
      commandCodeSessionEffort(model, undefined, {
        auxModel: 'commandcode/unused',
        mainModelOptions: opts,
        explicit,
      });
    assert.equal(effortOf(deepseek, { reasoningEffort: 'high' }), 'high');
    assert.equal(effortOf(deepseek, { reasoningEffort: 'max' }), 'max');
    assert.equal(effortOf(deepseek, { reasoningEffort: 'low' }), 'high');
    assert.equal(effortOf(deepseek, { reasoningEffort: 'medium' }), 'high');
    assert.equal(effortOf(deepseek, { reasoningEffort: 'low' }, true), 'high');
    assert.equal(effortOf(deepseek, { reasoningEffort: 'max' }, true), 'max');
    for (const explicit of [false, true]) {
      assert.equal(
        effortOf('commandcode/Qwen/Qwen3.7-Max', { reasoningEffort: 'high' }, explicit),
        undefined,
      );
      for (const variant of ['flash', 'pro', 'pro-ultraspeed']) {
        const model = `commandcode/xiaomi/mimo-v2.6-${variant}`;
        const effort = effortOf(model, { reasoningEffort: 'low' }, explicit);
        assert.equal(effort, undefined);
        assert.ok(!buildCommandCodeCliArgs({ model, effort }).includes('--effort'));
      }
    }
    assert.equal(effortOf(deepseek, {}), undefined);
    assert.equal(effortOf(deepseek, undefined), undefined);
    // The flash variants have no medium: mains fall back to low, an explicit
    // medium clamps upward.
    for (const flash of [
      'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-fast',
      'deepseek-v4-flash-fast',
    ]) {
      assert.equal(effortOf(`commandcode/deepseek/${flash}`, { reasoningEffort: 'low' }), 'low');
      assert.equal(effortOf(`commandcode/deepseek/${flash}`, { reasoningEffort: 'medium' }), 'low');
      assert.equal(
        effortOf(`commandcode/deepseek/${flash}`, { reasoningEffort: 'medium' }, true),
        'high',
      );
    }
    // The GLM 5.3 family is pinned to high, explicit requests included; only compliance's low passes.
    for (const glm of ['z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flashx', 'zai-org/glm-5.3']) {
      assert.equal(effortOf(`commandcode/${glm}`, { reasoningEffort: 'medium' }), 'high');
      assert.equal(effortOf(`commandcode/${glm}`, { reasoningEffort: 'max' }, true), 'high');
      assert.equal(effortOf(`commandcode/${glm}`, { reasoningEffort: 'low' }, true), 'low');
      assert.equal(effortOf(`commandcode/${glm}`, { reasoningEffort: 'none' }, true), 'high');
      assert.equal(effortOf(`commandcode/${glm}`, { temperature: 0 }, true), 'high');
    }
    // Models that declare medium get it for mains and low for aux sessions.
    for (const model of [
      'gpt-5.6-luna',
      'meta/muse-spark-1.3-contributor',
      'stealth/space-bunny-alpha',
    ]) {
      assert.equal(effortOf(`commandcode/${model}`, { reasoningEffort: 'medium' }), 'medium');
      assert.equal(effortOf(`commandcode/${model}`, { reasoningEffort: 'low' }), 'low');
    }
    assert.equal(effortOf('commandcode/gpt-5.6-luna', { reasoningEffort: 'max' }, true), 'max');
    assert.equal(
      effortOf('commandcode/meta/muse-spark-1.3-contributor', { reasoningEffort: 'max' }, true),
      'xhigh',
    );
    assert.equal(
      effortOf('commandcode/stealth/space-bunny-alpha', { reasoningEffort: 'max' }, true),
      'high',
    );
    // Gapped ladder (low, medium, xhigh): an explicit high ties up to xhigh.
    const omni = 'commandcode/qwen/qwen3.8-omni-flash';
    assert.equal(effortOf(omni, { reasoningEffort: 'high' }, true), 'xhigh');

    // Role selection: the aux default delivers low or the fallback, main
    // options and the verifier override clamp; an aux model sharing the main
    // entry follows it.
    const ctx = {
      auxModel: deepseek,
      auxModelOptions: { reasoningEffort: 'low' },
      mainModelOptions: { reasoningEffort: 'low' },
      explicit: true,
    };
    assert.equal(commandCodeSessionEffort(deepseek, undefined, ctx), 'high');
    assert.equal(commandCodeSessionEffort(deepseek, { reasoningEffort: 'low' }, ctx), 'high');
    assert.equal(
      commandCodeSessionEffort(deepseek, undefined, { ...ctx, auxModelOptions: undefined }),
      'high',
    );
    const flash = 'commandcode/deepseek/deepseek-v4.1-flash';
    assert.equal(commandCodeSessionEffort(flash, undefined, { ...ctx, auxModel: flash }), 'low');
    // The verifier runs one ladder step below the finder's effective tier,
    // floored at the ladder's lowest; a max request on omni-flash lands the
    // finder on xhigh and the verifier on medium rather than beside it.
    const verifierCtx = { ...ctx, auxModel: flash, explicit: false };
    assert.equal(commandCodeSessionEffort(flash, { reasoningEffort: 'low' }, verifierCtx), 'low');
    assert.equal(
      commandCodeSessionEffort(flash, { reasoningEffort: 'medium' }, verifierCtx),
      'low',
    );
    assert.equal(
      commandCodeSessionEffort(deepseek, { reasoningEffort: 'low' }, verifierCtx),
      'high',
    );
    const maxCtx = { ...verifierCtx, mainModelOptions: { reasoningEffort: 'max' }, explicit: true };
    assert.equal(commandCodeSessionEffort(flash, { reasoningEffort: 'xhigh' }, maxCtx), 'high');
    assert.equal(commandCodeSessionEffort(omni, { reasoningEffort: 'xhigh' }, maxCtx), 'medium');
    // A main-only default raises the finder, so the verifier steps down from it.
    const muse = 'commandcode/meta/muse-spark-1.3-contributor';
    const raisedCtx = {
      auxModel: muse,
      mainModelOptions: { reasoningEffort: 'low' },
      mainReviewOptions: { reasoningEffort: 'high' },
      explicit: false,
    };
    assert.equal(
      commandCodeSessionEffort(muse, { reasoningEffort: 'medium' }, raisedCtx),
      'medium',
    );
  });

  it('configures native workspace access and denies tools when disabled', () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-commandcode-home-'));
    try {
      const path = writeCommandCodeReadOnlySettings(home);

      assert.equal(path, join(home, '.commandcode', 'settings.json'));
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
        tasteLearning: false,
        permissions: { deny: ['*'] },
      });
      writeCommandCodeReadOnlySettings(home, '/github/workspace');
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).permissions, {
        defaultMode: 'plan',
        additionalDirectories: ['/github/workspace'],
        deny: ['web_search', 'web_fetch'],
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('isolates CLI auth, configuration and preload hooks from the ambient environment', () => {
    const overrides = {
      COMMAND_CODE_API_KEY: 'stale-api-key',
      HOME: '/ambient-home',
      GITHUB_TOKEN: 'ambient-token',
      GIT_DIR: '/other/repo/.git',
      NODE_OPTIONS: '--require=/other/hook.js',
      BUN_OPTIONS: '--preload=/other/hook.js',
      PWD: '/other/repo',
    };
    const previous = Object.fromEntries(
      Object.keys(overrides).map((key) => [key, process.env[key]]),
    );
    try {
      Object.assign(process.env, overrides);
      const env = commandCodeEnvForHome('/tmp/jbot-commandcode-home-test')!;
      assert.equal(env.HOME, '/tmp/jbot-commandcode-home-test');
      assert.equal(env.XDG_CONFIG_HOME, '/tmp/jbot-commandcode-home-test/.config');
      for (const key of Object.keys(overrides).filter((key) => key !== 'HOME'))
        assert.equal(env[key], undefined, key);
      assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
      assert.equal(process.env.COMMAND_CODE_API_KEY, 'stale-api-key');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('labels prompt timeouts with the session and model', () => {
    assert.equal(
      formatCommandCodePromptTimeoutMessage(
        'review-integrity',
        'commandcode/zai-org/GLM-5.2',
        1770_000,
      ),
      'commandcode review-integrity prompt timed out after 1770s (model=commandcode/zai-org/GLM-5.2)',
    );
  });

  it('parses model ids from CommandCode list output', () => {
    assert.deepEqual(
      parseCommandCodeModelList(
        [
          'Available models  ·  3 models',
          '',
          'Open Source',
          '',
          'zai-org/GLM-5.2                      powerful coding with 1M context',
          'Qwen/Qwen3.7-Max                     frontier coding',
          '',
          'OpenAI',
          '',
          'gpt-5.5                              latest frontier model',
          '',
          'Pass the full id, or just the short name after the last "/":',
          'cmd --model qwen3.7-max',
        ].join('\n'),
      ),
      ['zai-org/GLM-5.2', 'Qwen/Qwen3.7-Max', 'gpt-5.5'],
    );
  });

  it('parses final text and token totals from CommandCode NDJSON output', () => {
    const result = parseCommandCodeJsonOutput(
      [
        '{"type":"event","event":',
        JSON.stringify({ type: 'event', event: { type: 'tool_running' } }),
        JSON.stringify({
          type: 'event',
          event: { type: 'tool_completed', toolName: 'read_file', result: 'private content' },
        }),
        JSON.stringify({
          type: 'event',
          event: { type: 'tool_hook_blocked', toolName: 'untrusted-name' },
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          sessionId: 'session-1',
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 30,
            cacheWriteTokens: 40,
          },
          durationMs: 1000,
          finalText: '{"summary":"ok","findings":[]}',
        }),
      ].join('\n'),
    );

    assert.deepEqual(result, {
      finalText: '{"summary":"ok","findings":[]}',
      sessionId: 'session-1',
      toolOutcomes: { 'read_file:tool_completed': 1, 'other:tool_hook_blocked': 1 },
      usage: { input: 100, output: 20, reasoning: 0, cacheRead: 30, cacheWrite: 40 },
    });

    const finalText = '{"summary":"recovered","findings":[]}';
    assert.deepEqual(
      parseCommandCodeJsonOutput(
        `{"type":"event","event":{"type":"run_end","result":{"finalText":${JSON.stringify(
          finalText,
        )},"usage":{"inputTokens":297159,"outputTokens":19247,"cacheReadTokens":191556,"cacheWriteTokens":0},"nextState":{"sessionId":"session-2","messages":[`,
      ),
      {
        finalText,
        sessionId: 'session-2',
        usage: {
          input: 297159,
          output: 19247,
          reasoning: 0,
          cacheRead: 191556,
          cacheWrite: 0,
        },
      },
    );
  });

  it('keeps a successful CommandCode result when usage is unavailable', () => {
    assert.deepEqual(
      parseCommandCodeJsonOutput(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          usage: { inputTokens: 1 },
          finalText: 'ok',
        }),
      ),
      { finalText: 'ok' },
    );
  });

  it('rejects CommandCode output without a successful result frame', () => {
    assert.throws(
      () =>
        parseCommandCodeJsonOutput(
          JSON.stringify({ type: 'result', subtype: 'error', finalText: '' }),
        ),
      /CommandCode JSON result was error/,
    );
    assert.throws(
      () => parseCommandCodeJsonOutput(JSON.stringify({ type: 'event', event: {} })),
      /contained no result frame/,
    );
  });

  it('discovers a nested session transcript and fails open when it is absent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-commandcode-home-'));
    try {
      const sessions = join(home, '.commandcode', 'projects', 'repo');
      mkdirSync(sessions, { recursive: true });
      writeFileSync(
        join(sessions, 'session-1.jsonl'),
        [
          '{"type":"header"}',
          '{"type":"message","message":{"role":"assistant"},"usage":{"costUsd":0.2}}',
          'corrupt line',
          '{"type":"message","message":{"role":"assistant"},"usage":{"costUsd":0.3}}',
          '{"type":"message","message":{"role":"assistant"},"usage":{"costUsd":-1}}',
          '{"type":"message","message":{"role":"user"},"usage":{"costUsd":10}}',
        ].join('\n'),
      );

      assert.equal(await commandCodeSessionEstimatedCost(home, 'session-1'), 0.5);
      assert.equal(await commandCodeSessionEstimatedCost(home, 'missing'), undefined);
      assert.equal(
        await commandCodeSessionEstimatedCost(join(home, 'missing'), 'session-1'),
        undefined,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('classifies CommandCode rate-limit failures from CLI output', () => {
    assert.equal(
      classifyCommandCodePromptFailure('HTTP 429 Too Many Requests. Retry-After: 30'),
      'rate_limit',
    );
    assert.equal(classifyCommandCodePromptFailure('provider rate limit exceeded'), 'rate_limit');
    assert.equal(classifyCommandCodePromptFailure('rate_limit_exceeded'), 'rate_limit');
    assert.equal(classifyCommandCodePromptFailure('request throttled'), 'rate_limit');
  });

  it('classifies CommandCode usage and quota failures from CLI output', () => {
    assert.equal(
      classifyCommandCodePromptFailure('Usage exceeded for this workspace'),
      'usage_exceeded',
    );
    assert.equal(classifyCommandCodePromptFailure('quota_exceeded'), 'usage_exceeded');
  });

  it('does not classify unrelated CommandCode failures', () => {
    assert.equal(classifyCommandCodePromptFailure('model id not found'), undefined);
  });

  it('truncates repair context by bytes with an omission notice', () => {
    const value = 'abc😃def';
    const truncated = truncateUtf8WithNotice(value, 6, 'Context');

    assert.equal(Buffer.byteLength(truncated.split('\n\n')[0]!, 'utf8') <= 6, true);
    assert.match(truncated, /\[Context truncated to \d+ bytes; omitted \d+ bytes\.\]/);
  });
});

describe('CommandCode plan usage', () => {
  const now = 1_788_230_000_000;
  const payload = {
    credits: {
      belowThreshold: false,
      creditThreshold: 0,
      monthlyCredits: 38.0527,
      purchasedCredits: 0,
      freeCredits: 0,
    },
    windowLimits: {
      limited: true,
      exceeded: null,
      fiveHour: {
        used: 0.6132,
        cap: 14,
        exceeded: false,
        resetAt: now + 2 * 3_600_000 + 41 * 60_000,
      },
      weekly: { used: 35, cap: 35, exceeded: true, resetAt: now + 49 * 3_600_000 },
    },
  };

  it('parses the credits payload and formats the one-line meter', () => {
    const usage = parseCommandCodePlanUsage(payload);
    assert.ok(usage);
    assert.equal(
      formatCommandCodePlanUsage(usage, now),
      'CommandCode plan usage: 5h 0.6/14 (4%, resets in 2h 41m), weekly 35.0/35 (100%, EXCEEDED, resets in 2d 1h); 38.1 plan credits remaining.',
    );
    // An idle window (resetAt 0 until first use) shows no countdown.
    assert.match(
      formatCommandCodePlanUsage(
        { ...usage, fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 } },
        now,
      ),
      /^CommandCode plan usage: 5h 0\.0\/14 \(0%\), weekly/,
    );
    // Purchased credits surface — that is the balance overage draws from.
    assert.match(
      formatCommandCodePlanUsage({ ...usage, purchasedCredits: 12 }, now),
      / \+ 12\.0 purchased\.$/,
    );
    // Sub-percent spend stays distinguishable from a zero meter.
    assert.match(
      formatCommandCodePlanUsage(
        { ...usage, fiveHour: { used: 0.0006, cap: 14, exceeded: false, resetAt: now } },
        now,
      ),
      /5h 0\.0\/14 \(<1%\)/,
    );
  });

  it('composes and formats the monthly billing-period meter', () => {
    assert.equal(
      parseCommandCodeMonthlySpend({ totalMonthlyCredits: 32.2563, periodBasis: 'billing-period' }),
      32.2563,
    );
    const bounds = parseCommandCodePeriodBounds({
      data: {
        currentPeriodStart: '2026-08-13T22:06:17.000Z',
        currentPeriodEnd: '2026-09-13T22:06:17.000Z',
      },
    });
    assert.deepEqual(bounds, {
      startIso: '2026-08-13T22:06:17.000Z',
      endMs: Date.parse('2026-09-13T22:06:17.000Z'),
    });
    // Drift in either secondary payload drops only the monthly enrichment.
    for (const bad of [null, [], { totalMonthlyCredits: -1 }, { totalMonthlyCredits: 'x' }]) {
      assert.equal(parseCommandCodeMonthlySpend(bad), undefined);
    }
    for (const bad of [
      null,
      {},
      { data: { currentPeriodEnd: '2026-09-13T22:06:17.000Z' } },
      { data: { currentPeriodStart: 'x', currentPeriodEnd: '2026-09-13T22:06:17.000Z' } },
      {
        data: {
          currentPeriodStart: '2026-09-13T22:06:17.000Z',
          currentPeriodEnd: '2026-08-13T22:06:17.000Z',
        },
      },
    ]) {
      assert.equal(parseCommandCodePeriodBounds(bad), undefined);
    }
    // Zero plan total (free account) has nothing to meter, and a negative
    // remaining would shrink the cap below the plan's real total.
    assert.equal(composeCommandCodeMonthlyWindow(0, 0, 1), undefined);
    assert.equal(composeCommandCodeMonthlyWindow(32, -5, 1), undefined);

    const usage = parseCommandCodePlanUsage(payload);
    assert.ok(usage);
    usage.monthly = composeCommandCodeMonthlyWindow(32.2563, usage.monthlyCredits, bounds!.endMs);
    assert.match(
      formatCommandCodePlanUsage(usage, now),
      /, monthly 32\.3\/70\.3 \(46%, resets Sep 13\); 38\.1 plan credits remaining\.$/,
    );
  });

  it('degrades to a credits-only line without windows and rejects drifted shapes', () => {
    const usage = parseCommandCodePlanUsage({ credits: { monthlyCredits: 5 } });
    assert.ok(usage);
    assert.equal(usage.fiveHour, undefined);
    // Explicit null degrades too: null is this API's none value (see the live
    // payload's windowLimits.exceeded: null), not shape drift.
    assert.ok(parseCommandCodePlanUsage({ credits: { monthlyCredits: 5 }, windowLimits: null }));
    assert.equal(
      formatCommandCodePlanUsage(usage, now),
      'CommandCode plan usage: 5.0 plan credits remaining.',
    );
    // Alpha API: any shape drift parses to undefined, never throws. A field
    // that is PRESENT but invalid poisons the whole payload (a partial line
    // would hide a real limit); only absent fields degrade.
    const window = { used: 1, cap: 14, exceeded: false, resetAt: now };
    for (const drifted of [
      null,
      'x',
      {},
      { credits: {} },
      { credits: { monthlyCredits: 'a' } },
      { credits: { monthlyCredits: 5, purchasedCredits: 'x' } },
      { credits: { monthlyCredits: 5 }, windowLimits: 'x' },
      { credits: { monthlyCredits: 5 }, windowLimits: [] },
      { credits: { monthlyCredits: 5 }, windowLimits: { fiveHour: 'x' } },
      { credits: { monthlyCredits: 5 }, windowLimits: { fiveHour: [window] } },
      { credits: { monthlyCredits: 5 }, windowLimits: { fiveHour: { ...window, used: -1 } } },
      { credits: { monthlyCredits: 5 }, windowLimits: { fiveHour: { ...window, cap: 0 } } },
      { credits: { monthlyCredits: 5 }, windowLimits: { weekly: { ...window, resetAt: 'soon' } } },
      { credits: { monthlyCredits: 5 }, windowLimits: { weekly: { ...window, exceeded: 'yes' } } },
    ]) {
      assert.equal(parseCommandCodePlanUsage(drifted), undefined);
    }
  });
});

describe('CommandCode multi-key pick', () => {
  const usage = (monthlyCredits: number, fiveExceeded = false, weekExceeded = false) => ({
    monthlyCredits,
    purchasedCredits: 0,
    fiveHour: { used: 1, cap: 14, resetAt: 1, exceeded: fiveExceeded },
    weekly: { used: 1, cap: 35, resetAt: 1, exceeded: weekExceeded },
  });

  it('checks plan limits for single keys and normalized lists', async (t) => {
    let remaining = 1;
    let fiveExceeded = false;
    const requests: string[] = [];
    t.mock.method(
      globalThis,
      'fetch',
      async (_url: unknown, options: { headers: Record<string, string> }) => {
        requests.push(options.headers.Authorization);
        return new Response(
          JSON.stringify({
            credits: { monthlyCredits: remaining },
            windowLimits: { fiveHour: usage(remaining, fiveExceeded).fiveHour },
          }),
        );
      },
    );
    for (const [raw, key] of [
      [' solo ', ' solo '],
      ['key,', 'key'],
      [',key,', 'key'],
    ]) {
      const logs: string[] = [];
      assert.deepEqual(await selectCommandCodeAccessKey(raw, (line) => logs.push(line)), {
        key,
        usageLogged: true,
      });
      assert.ok(logs.some((line) => line.includes('1.0 plan credits remaining')));
      assert.equal(requests.at(-1), `Bearer ${key}`);
      remaining = 0;
      await assert.rejects(
        selectCommandCodeAccessKey(raw, () => {}),
        /monthly plan credits exhausted/,
      );
      remaining = 1;
      fiveExceeded = true;
      await assert.rejects(
        selectCommandCodeAccessKey(raw, () => {}),
        /5-hour or weekly usage limits exhausted/,
      );
      fiveExceeded = false;
    }
    assert.deepEqual(await selectCommandCodeAccessKey(',,', () => {}), {
      key: ',,',
      usageLogged: false,
    });
  });

  it('excludes exhausted monthly plans even with weekly headroom or purchased credits', () => {
    for (const monthlyCredits of [0, -1]) {
      const exhausted = {
        key: 'exhausted',
        usage: { ...usage(monthlyCredits), purchasedCredits: 100 },
      };
      assert.equal(
        pickCommandCodeAccessKey([
          exhausted,
          {
            key: 'funded',
            usage: { ...usage(1), weekly: { used: 30, cap: 35, resetAt: 1, exceeded: false } },
          },
        ]).key,
        'funded',
      );
      assert.throws(
        () => pickCommandCodeAccessKey([exhausted, { key: 'limited', usage: usage(1, true) }]),
        /5-hour or weekly usage limits exhausted/,
      );
      assert.throws(() => pickCommandCodeAccessKey([exhausted]), /monthly plan credits exhausted/);
      assert.throws(
        () => pickCommandCodeAccessKey([exhausted, { key: 'unknown' }]),
        /monthly plan credits exhausted/,
      );
    }
  });

  it('formats per-key probe lines with masked tails', () => {
    const probe = {
      key: 'user_abcd',
      usage: {
        monthlyCredits: 5,
        purchasedCredits: 0,
        monthly: { used: 5, cap: 10, periodEndMs: 1 },
      },
    };
    assert.equal(
      formatCommandCodeKeyProbeLine(probe, 0, 2, 0),
      'CommandCode key 1/2 (…abcd): monthly 5.0/10.0 (50%, resets Jan 1); 5.0 plan credits remaining.',
    );
    assert.equal(
      formatCommandCodeKeyProbeLine({ key: 'user_wxyz' }, 1, 2, 0),
      'CommandCode key 2/2 (…wxyz): usage unavailable.',
    );
  });

  it('ranks eligible keys by weekly headroom and rejects exhausted or unavailable limits', () => {
    // Share of the WEEKLY limit still open ranks first — read from the credits
    // payload, so the pick never depends on the slower monthly enrichment.
    const withWeekly = (monthlyCredits: number, used: number, cap: number) => ({
      ...usage(monthlyCredits),
      weekly: { used, cap, resetAt: 1, exceeded: false },
    });
    const weeklyPick = pickCommandCodeAccessKey([
      { key: 'big', usage: withWeekly(30.8, 13.2, 35) },
      { key: 'tiny', usage: withWeekly(9.1, 0.9, 6) },
    ]);
    assert.equal(weeklyPick.key, 'tiny');
    assert.match(weeklyPick.reason, /picked 2\/2 \(…tiny, 85% of weekly limit left\)/);
    // No weekly cap at all means nothing can throttle: full headroom.
    const uncapped = pickCommandCodeAccessKey([
      { key: 'capped', usage: withWeekly(50, 1, 35) },
      { key: 'unlimited', usage: { monthlyCredits: 1, purchasedCredits: 0 } },
    ]);
    assert.equal(uncapped.key, 'unlimited');
    assert.match(uncapped.reason, /\(…ited, no weekly limit\)$/);
    // Equal weekly headroom: most credits remaining wins; ties keep the first.
    assert.equal(
      pickCommandCodeAccessKey([
        { key: 'k1', usage: usage(3) },
        { key: 'k2', usage: usage(9) },
      ]).key,
      'k2',
    );
    assert.equal(
      pickCommandCodeAccessKey([
        { key: 'k1', usage: usage(5) },
        { key: 'k2', usage: usage(5) },
      ]).key,
      'k1',
    );
    // A window-limited key loses to an open one regardless of balance.
    const windowAware = pickCommandCodeAccessKey([
      { key: 'k1', usage: usage(9, true) },
      { key: 'k2', usage: usage(3) },
    ]);
    assert.equal(windowAware.key, 'k2');
    assert.match(windowAware.reason, /picked 2\/2 \(…k2, 97% of weekly limit left\)/);
    for (const window of ['fiveHour', 'weekly'] as const) {
      for (const used of [14, 15]) {
        const exhausted = {
          key: 'exhausted',
          usage: {
            ...usage(9),
            purchasedCredits: 100,
            [window]: { used, cap: 14, resetAt: 1, exceeded: false },
          },
        };
        assert.equal(
          pickCommandCodeAccessKey([exhausted, { key: 'open', usage: usage(1) }]).key,
          'open',
        );
        assert.throws(
          () => pickCommandCodeAccessKey([exhausted, { key: 'unknown' }]),
          /5-hour or weekly usage limits exhausted/,
        );
      }
    }
    assert.throws(
      () =>
        pickCommandCodeAccessKey([
          { key: 'weekly-a', usage: usage(9, false, true) },
          { key: 'five-hour', usage: usage(36, true) },
          { key: 'weekly-b', usage: usage(24, false, true) },
        ]),
      /5-hour or weekly usage limits exhausted/,
    );
    assert.equal(
      pickCommandCodeAccessKey([{ key: 'unknown' }, { key: 'open', usage: usage(5) }]).key,
      'open',
    );
    assert.throws(
      () => pickCommandCodeAccessKey([{ key: 'k1' }, { key: 'k2' }]),
      /usage unavailable for all keys/,
    );
  });
});

it('resumes each CommandCode review explicitly while verification stays fresh', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'jbot-commandcode-resume-'));
  writeCommandCodeAuth('test-key', home);
  writeCommandCodeReadOnlySettings(home, '/tmp/workspace');
  const cli = join(home, 'command-code');
  writeFileSync(
    cli,
    String.raw`#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : undefined;
let input = '';
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', async () => {
  const benchmark = args[args.indexOf('--benchmark-output') + 1];
  fs.writeFileSync(benchmark, JSON.stringify({wallTimeMs: 100, turnDetails: [{apiDurationMs: 80, toolDurationMs: 5, toolCalls: []}]}));
  if (model === 'abort') {
    console.log(JSON.stringify({type:'event',event:{type:'tool_completed',toolName:'read_file',result:'PRIVATE_CONTENT'}}));
    console.log(JSON.stringify({type:'event',event:{type:'run_end',result:{usage:{inputTokens:12,outputTokens:3,cacheReadTokens:0,cacheWriteTokens:0}}}}));
    setInterval(() => {}, 1000);
    return;
  }
  if (model.startsWith('denied') && (!resume || model === 'denied-twice')) {
    console.error('Reasoning effort set to low for model.');
    const finalText = model === 'denied-findings' || model === 'denied-twice'
      ? JSON.stringify({findings:[{path:resume ? 'c.ts' : 'a.ts',line:1,severity:'P1',title:'Bug',body:'Concrete defect'}]})
      : 'I will review.';
    const sessionId = model === 'denied-resumable' || model === 'denied-twice' ? 'denied-session' : undefined;
    console.log(JSON.stringify({type:'result',subtype:'success',stopReason:'permission_denied',finalText,sessionId}));
    process.exitCode = model === 'denied' ? 9 : 0;
    return;
  }
  const repair = path.basename(process.env.HOME).startsWith('repair-');
  if (repair && JSON.parse(fs.readFileSync(path.join(process.env.HOME,'.commandcode','settings.json'),'utf8')).permissions.deny[0] !== '*') throw new Error('Repair tools enabled');
  if (args.includes('--mod')) throw new Error('Custom mod loaded');
  if (repair && args.includes('--add-dir')) throw new Error('Repair has workspace access');
  fs.appendFileSync(path.join(repair ? path.dirname(process.env.HOME) : process.env.HOME, 'calls.jsonl'), JSON.stringify({model, resume, repair, args, input, cwd: process.cwd()}) + '\n');
  const sessionId = resume || encodeURIComponent(model) + (repair ? '-repair-session' : '-session');
  const dir = path.join(process.env.HOME, '.commandcode', 'projects');
  fs.mkdirSync(dir, {recursive: true});
  fs.appendFileSync(path.join(dir, sessionId + '.jsonl'), JSON.stringify({type:'message', message:{role:'assistant'}, usage:{costUsd: resume ? 0.125 : 0.25}}) + '\n');
  let finalText = model === 'repair' && !resume && !repair ? '{}' : resume
    ? model === 'invalid' ? '{}' : JSON.stringify({findings: [{path:'b.ts',line:1,severity:'P2',title:'extra',body:'rule'}]})
    : JSON.stringify({summary:'main',findings:[{path:'a.ts',line:1,severity:'P1',title:'main',body:'defect'}]});
  if (model === 'expired') finalText = '{}';
  if (model.startsWith('aux-')) {
    const field = model === 'aux-addressed' ? 'addressedPriorComments' : 'findings';
    const wrong = field === 'findings' ? 'addressedPriorComments' : 'findings';
    finalText = model === 'aux-broken' ? '{}' : JSON.stringify({[repair ? field : wrong]: []});
  }
  console.log(JSON.stringify({type:'result',subtype:'success',finalText,
    sessionId: model === 'missing' ? undefined : resume && model === 'mismatch' ? 'wrong-session' : sessionId,
    usage:{inputTokens:1,outputTokens:1,cacheReadTokens:0,cacheWriteTokens:0}}));
});
`,
  );
  chmodSync(cli, 0o700);
  const pathBefore = process.env.PATH;
  process.env.PATH = `${home}:${pathBefore}`;
  try {
    for (const model of ['denied', 'denied-zero', 'denied-findings']) {
      await assert.rejects(
        runCommandCodeReview(home, `commandcode/${model}`, 'FULL_DIFF', '', () => {}, {
          runtime: { home, tools: true },
          timeoutMs: 5000,
        }),
        (error: unknown) => {
          assert.ok(error instanceof IncompleteReviewError);
          assert.match(error.message, /native tool permission denied; check workspace permissions/);
          assert.equal(error.findings.length, model === 'denied-findings' ? 1 : 0);
          return true;
        },
      );
    }
    await assert.rejects(
      runCommandCodeReview(home, 'commandcode/denied-twice', 'FULL_DIFF', '', () => {}, {
        runtime: { home, tools: true },
        timeoutMs: 5000,
      }),
      (error: unknown) => {
        assert.ok(error instanceof IncompleteReviewError);
        assert.deepEqual(
          error.findings.map((finding) => finding.path),
          ['a.ts', 'c.ts'],
        );
        return true;
      },
    );
    const costs: (number | undefined)[] = [];
    const resumed = await runCommandCodeReview(
      home,
      'commandcode/denied-resumable',
      'FULL_DIFF',
      '',
      () => {},
      {
        runtime: { home, tools: true },
        timeoutMs: 5000,
        onTokenUsage: (usage) => costs.push(usage.estimatedCostUsd),
      },
    );
    assert.deepEqual(costs, [0.125, undefined]);
    assert.deepEqual(
      resumed.findings.map((finding) => finding.path),
      ['b.ts'],
    );
    const resumeCall = readFileSync(join(home, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((call) => call.model === 'denied-resumable');
    assert.equal(resumeCall.resume, 'denied-session');
    assert.match(resumeCall.input, /outside the reviewed repository was denied/);
    await Promise.all(
      ['first', 'second', 'repair', 'missing', 'mismatch', 'invalid'].map(async (model) => {
        const observed: string[] = [];
        const evidence = new NativeEvidenceStore(home, 'head');
        evidence.observe = async (transcript) => {
          observed.push(transcript);
          return { files: 0, omitted: 0, unsupportedReads: 0 };
        };
        const coverage: Array<{ state: string }> = [];
        const usage: Array<{ estimatedCostUsd?: number; promptBytes?: number }> = [];
        const result = await runCommandCodeReview(
          home,
          `commandcode/${model}`,
          'FULL_DIFF',
          '',
          () => {},
          {
            runtime: { home, tools: true, evidence },
            guidelineSweep: {
              guidelines: 'FULL_GUIDELINES',
              onCoverage: (row) => coverage.push(row),
            },
            onTokenUsage: (row) => usage.push(row),
            timeoutMs: 5000,
          },
        );
        const completed = ['first', 'second', 'repair'].includes(model);
        assert.equal(observed.length, model === 'missing' ? 0 : 1);
        if (completed) assert.match(observed[0], /0\.125/);
        assert.equal(result.summary, 'main');
        assert.equal(result.findings.length, completed ? 2 : 1);
        assert.equal(coverage[0].state, completed ? 'completed' : 'failed');
        if (completed)
          assert.deepEqual(
            usage.map((row) => row.estimatedCostUsd),
            model === 'repair' ? [0.25, 0.25, undefined] : [0.25, undefined],
          );
      }),
    );
    // A tool-less lens gets the embedded-only lens prompt: no read/grep steps
    // for the directive to contradict.
    await runCommandCodeReview(home, 'commandcode/first', 'LENS_CTX', '', () => {}, {
      runtime: { home, tools: false },
      lensAddendum: REVIEW_LENSES.interactions,
      timeoutMs: 5000,
    });
    await runCommandCodeFindingVerification(
      home,
      'commandcode/verifier',
      'BLIND_VERIFY_CTX',
      [],
      () => {},
      5000,
      undefined,
      { home, tools: false },
    );
    const evidence = new NativeEvidenceStore(home, 'head');
    let preparations = 0;
    evidence.prepare = async () => {
      preparations++;
      throw new Error('Unexpected optional preparation');
    };
    await runCommandCodeFindingVerification(
      home,
      'commandcode/verifier',
      'verification context',
      [],
      () => {},
      5000,
      undefined,
      { home, tools: true, evidence },
    );
    assert.equal(preparations, 0);
    const muse = 'commandcode/meta/muse-spark-1.3-contributor';
    await runCommandCodeReview(home, muse, 'FULL_DIFF', '', () => {}, {
      runtime: { home, tools: true },
      effort: 'low',
      modelOptions: mainReviewModelOptions(muse, { reasoningEffort: 'low' }, false),
      guidelineSweep: { guidelines: 'FULL_GUIDELINES' },
      timeoutMs: 5000,
    });
    const calls = readFileSync(join(home, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 18);
    const lensCall = calls.find((call) => call.input.includes('LENS_CTX'));
    assert.match(lensCall.input, /Tool use disabled/);
    assert.doesNotMatch(lensCall.input, /targeted reads|Batch independent searches/);
    const blindCall = calls.find((call) => call.input.includes('BLIND_VERIFY_CTX'));
    assert.doesNotMatch(blindCall.input, /full repository is checked out/);
    for (const call of calls) {
      assert.equal(existsSync(call.args[call.args.indexOf('--benchmark-output') + 1]), false);
      if (call === lensCall || call === blindCall) continue;
      if (!call.repair) assert.equal(call.cwd, realpathSync(join(home, 'launch')));
      else assert.ok(call.cwd.startsWith(realpathSync(home) + '/repair-'));
      assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'plan');
      assert.equal(call.args.includes('--mod'), false);
      if (call.repair) {
        assert.equal(existsSync(call.cwd), false);
        assert.equal(
          JSON.parse(readFileSync(join(home, '.commandcode', 'settings.json'), 'utf8')).permissions
            .defaultMode,
          'plan',
        );
        assert.equal(call.resume, undefined);
        assert.match(call.input, /Tool use disabled/);
      }
      if (call.model === 'meta/muse-spark-1.3-contributor') {
        assert.equal(call.args[call.args.indexOf('--effort') + 1], call.resume ? 'low' : 'high');
      }
      if (call.resume && call.model !== 'denied-resumable') {
        assert.equal(call.resume, encodeURIComponent(call.model) + '-session');
        assert.match(call.input, /FULL_GUIDELINES/);
      }
    }
    assert.equal(calls.find((call) => call.model === 'verifier').resume, undefined);
    for (const [model, addressed] of [
      ['aux-addressed', true],
      ['aux-guidelines', false],
      ['aux-broken', true],
    ] as const) {
      const args = [home, `commandcode/${model}`, 'context'] as const;
      const call = addressed
        ? runCommandCodeAddressedPriorCommentsCheck(...args, () => {}, 5000, undefined, {
            home,
            tools: true,
          })
        : runCommandCodeGuidelineComplianceCheck(...args, 'rules', () => {}, 5000, undefined, {
            home,
            tools: true,
          });
      if (model === 'aux-broken') await assert.rejects(call, /parse|array|JSON/i);
      else assert.deepEqual(await call, []);
      const auxCalls = readFileSync(join(home, 'calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((call) => call.model === model);
      assert.equal(auxCalls.length, 2);
      assert.equal(auxCalls[1].resume, undefined);
      assert.equal(auxCalls[1].repair, true);
    }
    let now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now);
    try {
      await assert.rejects(
        runCommandCodeReview(home, 'commandcode/expired', 'FULL_DIFF', '', () => {}, {
          runtime: { home, tools: true },
          timeoutMs: 5000,
          onTokenUsage: () => {
            now += 6000;
          },
        }),
        /findings array/,
      );
      const expired = readFileSync(join(home, 'calls.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((call) => call.model === 'expired');
      assert.equal(expired.length, 1);
    } finally {
      clock.mock.restore();
    }
    const interval = globalThis.setInterval;
    const timer = t.mock.method(globalThis, 'setInterval', ((callback: () => void, ms: number) => {
      assert.equal(ms, 60_000);
      return interval(callback, 10);
    }) as typeof setInterval);
    const partial: unknown[] = [];
    const partialUsage: unknown[] = [];
    const logs: string[] = [];
    await assert.rejects(
      runCommandCodeReview(home, 'commandcode/abort', '', '', (line) => logs.push(line), {
        runtime: {
          home,
          tools: true,
          onProgress: (_label, _model, progress) => partial.push(progress),
        },
        timeoutMs: 200,
        onTokenUsage: (usage) => partialUsage.push(usage),
      }),
      /timed out/,
    );
    assert.equal(partial.length, 1);
    assert.equal((partial[0] as { complete: boolean }).complete, false);
    assert.deepEqual((partial[0] as { toolOutcomes: unknown }).toolOutcomes, {
      'read_file:tool_completed': 1,
    });
    assert.equal((partialUsage[0] as { input: number }).input, 12);
    assert.match(logs.join('\n'), /final progress/);
    assert.match(logs.join('\n'), /CommandCode progress/);
    timer.mock.restore();
    const count = logs.length;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(logs.length, count);

    assert.doesNotMatch(logs.join('\n'), /PRIVATE_CONTENT/);
  } finally {
    if (pathBefore === undefined) delete process.env.PATH;
    else process.env.PATH = pathBefore;
    rmSync(home, { recursive: true, force: true });
  }
});
