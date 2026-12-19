import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveApiKeyLists } from '../src/shared/mistral-usage.ts';
import { withMistralRetry, mistralBillingError } from '../src/shared/mistral-retry.ts';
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
