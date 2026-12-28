import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveApiKeyLists } from '../src/shared/mistral-usage.ts';
import { opencodeTask } from '../src/shared/opencode-session.ts';
import { withMistralRetry, mistralBillingError } from '../src/shared/mistral-retry.ts';
import { IncompleteReviewError, type Finding } from '../src/shared/types.ts';
import type { ReviewBackend } from '../src/shared/session-concurrency.ts';

const quiet = () => {};
const model = 'mistral/example';
function backend(call: (model: string) => Promise<string>) {
  return { name: 'opencode', runChangesSinceLastReview: call } as ReviewBackend;
}

test('billing refusals rotate in allowance order, once across concurrent sessions, then stay on the working key', async (t) => {
  const raw = 'third,first,spent,second,first';
  const used = new Map([
    ['first', 0],
    ['second', 30],
    ['third', 50],
    ['spent', 100],
  ]);
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get('authorization')!.slice(7);
    return Response.json(
      url.endsWith('/budget')
        ? { api_budget: { initial_budget: 100, usage_percentage: used.get(key) } }
        : { payg_enabled: false },
    );
  });
  const keys = await resolveApiKeyLists(
    { providerID: 'mistral', apiKey: raw, auxProviderID: 'mistral', auxApiKey: raw },
    quiet,
  );
  assert.equal(keys.apiKey, 'first');
  const boots: string[] = [];
  const retry = withMistralRetry(
    backend(async () => {
      throw Error('Please resolve your last payment failure to restore access.');
    }),
    keys.nextMistralKey!,
    async (key) => {
      boots.push(key);
      return backend(async (role) => {
        assert.equal(role, model);
        if (key === 'second') throw Error('API key spending limit of 100 EUR reached.');
        return key;
      });
    },
    quiet,
  );
  const run = () => retry.runChangesSinceLastReview(model, 'context', quiet);
  assert.deepEqual(await Promise.all([run(), run()]), ['third', 'third']);
  assert.equal(await run(), 'third');
  assert.deepEqual(boots, ['second', 'third']);
  assert.throws(keys.nextMistralKey!, /credits exhausted/);
});

test('other providers and transient errors do not consume a key', async () => {
  const retry = withMistralRetry(
    backend(async (role) => {
      throw Error(role === model ? 'HTTP 429' : 'HTTP 402');
    }),
    () => assert.fail(),
    async () => assert.fail(),
    quiet,
  );
  await assert.rejects(retry.runChangesSinceLastReview(model, '', quiet), /429/);
  await assert.rejects(retry.runChangesSinceLastReview('other/model', '', quiet), /402/);
  for (const text of [
    'billing_payment_failure',
    'billing_spend_limit_api_key',
    'billing_api_budget_exhausted',
    'Your plan’s monthly included API usage is used up',
    'Please resolve your last payment failure to restore access.',
    'HTTP 402',
  ])
    assert.ok(mistralBillingError(Error(text)));
  for (const text of ['HTTP 500', 'timeout', 'invalid API key', 'requires a plan upgrade'])
    assert.equal(mistralBillingError(Error(text)), false);
});

test('exhaustion stops further dispatches on the rejected credential', async () => {
  let calls = 0;
  const retry = withMistralRetry(
    backend(async () => {
      calls++;
      throw Error('HTTP 402');
    }),
    () => {
      throw Error('Mistral API credits exhausted');
    },
    async () => assert.fail(),
    quiet,
  );
  for (let i = 0; i < 2; i++)
    await assert.rejects(retry.runChangesSinceLastReview(model, '', quiet), /credits exhausted/);
  assert.equal(calls, 1);
});

test('main review keeps its model, prompt and remaining timeout when rotating', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const first = {
    name: 'opencode',
    runReview: async () => {
      throw Error('billing_payment_failure');
    },
  } as unknown as ReviewBackend;
  const retry = withMistralRetry(
    first,
    () => 'next',
    async () => {
      now += 350;
      return {
        ...first,
        runReview: async (role, context, guidelines, _, options) => {
          assert.deepEqual(
            [role, context, guidelines, options?.timeoutMs],
            [model, 'patch', 'rules', 650],
          );
          return { findings: [], addressedPriorComments: [], summary: 'done' };
        },
      };
    },
    quiet,
  );
  assert.equal(
    (await retry.runReview(model, 'patch', 'rules', quiet, { timeoutMs: 1000 })).summary,
    'done',
  );
});

test('Vibe retries use model access and Vibe quota independently of API failures', async (t) => {
  const raw = 'shared,gated,vibeOnly,apiOnly';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const key = new Headers(init.headers).get('authorization')!.slice(7);
    if (url.includes('model-catalog'))
      return Response.json({
        models: [{ id: 'm', requires: key === 'gated' ? { kind: 'higher_plan' } : null }],
      });
    if (url.endsWith('/subscription'))
      return Response.json({ payg_enabled: false, vibe_payg_enabled: false });
    const budget = (used: number) => ({ initial_budget: 10, usage_percentage: used });
    return Response.json({
      api_budget: budget(key === 'shared' ? 0 : key === 'apiOnly' ? 20 : 100),
      vibe_budget: budget(key === 'apiOnly' ? 100 : key === 'vibeOnly' ? 50 : 0),
    });
  });
  const keys = await resolveApiKeyLists(
    { providerID: 'mistral', apiKey: raw, auxProviderID: 'vibe', auxModelID: 'm', auxApiKey: raw },
    quiet,
  );
  const vibe = keys.vibePicks.get('vibe/m')!;
  assert.equal(keys.apiKey, 'shared');
  assert.equal(keys.nextMistralKey!(), 'apiOnly');
  assert.equal(vibe.current(), 'shared');
  assert.equal(vibe.reject('shared'), 'vibeOnly');
  assert.equal(vibe.reject('shared'), 'vibeOnly');
  assert.throws(() => vibe.reject('vibeOnly'), /plan upgrade/);
});

test('a transient boot failure retries the replacement without consuming another key', async () => {
  let boots = 0,
    picks = 0;
  const retry = withMistralRetry(
    backend(async () => {
      throw Error('HTTP 402');
    }),
    () => String(++picks),
    async (key) => {
      if (++boots === 1) throw Error('startup timeout');
      return backend(async () => key);
    },
    quiet,
  );
  const run = () => retry.runChangesSinceLastReview(model, '', quiet);
  await assert.rejects(run(), /startup timeout/);
  assert.equal(await run(), '1');
  assert.equal(boots, 2);
});

test('compliance preserves reported findings and honours group cancellation during boot', async () => {
  const finding: Finding = {
    path: 'a.ts',
    line: 1,
    severity: 'P2',
    title: 'earlier',
    body: 'detail',
  };
  for (const cancel of [false, true]) {
    const first = {
      ...backend(async () => ''),
      runGuidelineComplianceCheck: async () => {
        throw new IncompleteReviewError('HTTP 402', [finding]);
      },
    };
    let calls = 0;
    const recovered: Finding[] = [];
    const retry: ReviewBackend = withMistralRetry(
      first,
      () => 'replacement',
      async () => {
        assert.deepEqual(recovered, [finding]);
        if (cancel) retry.abortSessionsByLabel!('guideline-compliance', quiet);
        return {
          ...first,
          runGuidelineComplianceCheck: async (...args) => {
            calls++;
            assert.equal(args[7], 'guideline-compliance-page-1');
            return [];
          },
        };
      },
      quiet,
    );
    const run = retry.runGuidelineComplianceCheck(
      model,
      '',
      '',
      quiet,
      10000,
      undefined,
      undefined,
      'guideline-compliance-page-1',
      (rows) => recovered.push(...rows),
    );
    if (cancel)
      await assert.rejects(
        run,
        (error: unknown) => error instanceof IncompleteReviewError && error.findings[0] === finding,
      );
    else assert.deepEqual(await run, [finding]);
    assert.equal(calls, cancel ? 0 : 1);
  }
});

test(
  'a timed-out or cancelled waiter leaves shared startup available to other tasks',
  { timeout: 3000 },
  async () => {
    let finish!: (value: ReviewBackend) => void;
    const pending = new Promise<ReviewBackend>((resolve) => {
      finish = resolve;
    });
    let boots = 0;
    const retry = withMistralRetry(
      backend(async () => {
        throw Error('HTTP 402');
      }),
      () => 'next',
      () => {
        boots++;
        return pending;
      },
      quiet,
    );
    const survivor = retry.runChangesSinceLastReview(model, '', quiet);
    const short = retry.runChangesSinceLastReview(model, '', quiet, 50);
    await assert.rejects(short, /timed out during startup/);
    const cancelled = retry.runAddressedPriorCommentsCheck(model, '', quiet);
    assert.equal(retry.abortSessionsByLabel!('addressed-prior-comments', quiet), 1);
    assert.equal(retry.abortSessionsByLabel!('addressed-prior-comments', quiet), 0);
    await assert.rejects(cancelled, /aborted/);
    finish(backend(async () => 'done'));
    assert.equal(await survivor, 'done');
    assert.equal(boots, 1);
  },
);

test("a caller's cancellation reaches its own session only", async () => {
  const signals: AbortSignal[] = [];
  const retry = withMistralRetry(
    backend(async () => {
      signals.push(opencodeTask.getStore()!.signal);
      return 'done';
    }),
    () => assert.fail(),
    async () => assert.fail(),
    quiet,
  );
  const caller = new AbortController();
  const run = () => retry.runChangesSinceLastReview(model, '', quiet);
  await Promise.all([opencodeTask.run({ signal: caller.signal }, run), run()]);
  caller.abort();
  assert.deepEqual(
    signals.map((signal) => signal.aborted),
    [true, false],
  );
});

test('an already cancelled caller does not wait for a pending replacement boot', async () => {
  let finishBoot!: (backend: ReviewBackend) => void;
  let booting!: () => void;
  const bootStarted = new Promise<void>((resolve) => {
    booting = resolve;
  });
  const retry = withMistralRetry(
    backend(async () => {
      throw Error('HTTP 402');
    }),
    () => 'next',
    () => {
      booting();
      return new Promise((resolve) => {
        finishBoot = resolve;
      });
    },
    quiet,
  );
  const run = () => retry.runChangesSinceLastReview(model, '', quiet);
  const sibling = run();
  await bootStarted;
  await assert.rejects(opencodeTask.run({ signal: AbortSignal.abort() }, run), {
    name: 'AbortError',
  });
  finishBoot(backend(async () => 'done'));
  assert.equal(await sibling, 'done');
});
