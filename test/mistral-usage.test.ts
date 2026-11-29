import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  parseMistralBudget,
  pickMistralApiKey,
  vibeModelAccess,
} from '../src/shared/mistral-usage.ts';
import { classifyProviderRejection } from '../src/shared/model-fallback.ts';

const NOW = Date.parse('2026-11-28T00:00:00Z');
const budget = (usedPercent: number, currency = 'USD') => ({ usedPercent, limit: 30, currency });

describe('parseMistralBudget', () => {
  it('reads the API allowance, not the Vibe & Studio one, and rejects drift', () => {
    assert.deepEqual(
      parseMistralBudget({
        vibe_budget: { usage_percentage: 0, initial_budget: 300, currency: 'USD' },
        api_budget: {
          usage_percentage: 1.5,
          initial_budget: 30,
          currency: 'EUR',
          reset_at: '2026-12-01T00:00:00Z',
        },
      }),
      {
        usedPercent: 1.5,
        limit: 30,
        currency: 'EUR',
        resetAtMs: Date.parse('2026-12-01T00:00:00Z'),
      },
    );
    assert.equal(
      parseMistralBudget({ api_budget: { usage_percentage: '1', initial_budget: 30 } }),
      undefined,
    );
    assert.equal(
      parseMistralBudget({ vibe_budget: { usage_percentage: 0, initial_budget: 300 } }),
      undefined,
    );
    // The Vibe pot reads its own block.
    assert.deepEqual(
      parseMistralBudget({ vibe_budget: { usage_percentage: 10, initial_budget: 300 } }, 'vibe'),
      { usedPercent: 10, limit: 300, currency: 'USD' },
    );
  });
});

describe('vibeModelAccess', () => {
  it('opens a model only when the plan catalog lists it without a requirement', () => {
    const catalog = {
      models: [
        { id: 'mistral-medium-latest', aliases: ['mistral-medium'], requires: null },
        { id: 'deepseek-v4-1-flash-1017', requires: { kind: 'higher_plan' } },
      ],
    };
    assert.equal(vibeModelAccess(catalog, 'mistral-medium'), true);
    assert.equal(vibeModelAccess(catalog, 'deepseek-v4-1-flash-1017'), false);
    assert.equal(vibeModelAccess(catalog, 'not-in-catalog'), false);
    assert.equal(vibeModelAccess(undefined, 'mistral-medium'), undefined);
  });

  it('closes an open id that a gated SKU claims as an alias', () => {
    const catalog = {
      models: [
        { id: 'zai-glm-5-3-flash', aliases: [], requires: null },
        {
          id: 'zai-glm-5-3-flash-vibe-free',
          aliases: ['zai-glm-5-3-flash'],
          requires: { kind: 'higher_plan' },
        },
      ],
    };
    assert.equal(vibeModelAccess(catalog, 'zai-glm-5-3-flash'), false);
  });
});

describe('pickMistralApiKey', () => {
  it('ranks Vibe keys by Vibe allowance among plans that can run the model', () => {
    const big = { usedPercent: 0, limit: 300, currency: 'USD' };
    const picked = pickMistralApiKey(
      [
        { key: 'key-free', budget: { ...big, limit: 10 }, payg: false, canRun: false },
        { key: 'key-proo', budget: { ...big, usedPercent: 99 }, payg: false, canRun: true },
      ],
      NOW,
      'vibe',
    );
    // The Free key has more left ($10 vs $3) but its plan cannot run the model.
    assert.equal(picked.key, 'key-proo');
    assert.match(picked.reason, /Vibe allowance 99% used/);
    let error: unknown;
    try {
      pickMistralApiKey([{ key: 'key-free', budget: big, canRun: false }], NOW, 'vibe');
    } catch (thrown) {
      error = thrown;
    }
    // A pool moves past the model rather than failing the run.
    assert.equal(classifyProviderRejection(error), 'plan');
    const thrown = (pick: () => unknown) => {
      try {
        pick();
      } catch (caught) {
        return caught;
      }
    };
    const spent = {
      key: 'key-proo',
      budget: { ...big, usedPercent: 100 },
      payg: false,
      canRun: true,
    };
    const locked = { key: 'key-free', budget: { ...big, limit: 10 }, payg: false, canRun: false };
    // Spent among the plans that can run it: only this model is out, a locked key may serve another.
    assert.equal(
      classifyProviderRejection(thrown(() => pickMistralApiKey([locked, spent], NOW, 'vibe'))),
      'plan',
    );
    // Every key could run it and all are spent: the account is out.
    assert.equal(
      classifyProviderRejection(thrown(() => pickMistralApiKey([spent], NOW, 'vibe'))),
      'credits',
    );
  });

  it('picks the key with the largest share of its API allowance left, across currencies', () => {
    const picked = pickMistralApiKey(
      [
        // $27.95 left beats €25.50 as a bare number, but €25.50 is the whole allowance.
        { key: 'key-aaaa', budget: { usedPercent: 6.8, limit: 30, currency: 'USD' }, payg: true },
        { key: 'key-bbbb', budget: { usedPercent: 0, limit: 25.5, currency: 'EUR' }, payg: false },
        { key: 'key-cccc', payg: false },
      ],
      NOW,
    );
    assert.equal(picked.key, 'key-bbbb');
    assert.match(
      picked.reason,
      /^picked 2\/3 \(…bbbb, API allowance 0% used \(25\.50 of 25\.5 EUR left/,
    );
    // Equal shares in one currency go to the larger balance, whatever the list order
    // (at 2% used, left / limit would round the $10 share above the $300 one).
    const usedTwo = (limit: number) => ({ usedPercent: 2, limit, currency: 'USD' });
    assert.equal(
      pickMistralApiKey(
        [
          { key: 'key-smal', budget: usedTwo(10), payg: false },
          { key: 'key-bigg', budget: usedTwo(300), payg: false },
        ],
        NOW,
        'vibe',
      ).key,
      'key-bigg',
    );
  });

  it('once every readable allowance is spent, prefers pay-as-you-go, then unknown usage', () => {
    const spent = { key: 'key-aaaa', budget: budget(100), payg: false };
    const paid = { key: 'key-bbbb', budget: budget(100), payg: true };
    const unknown = { key: 'key-cccc', payg: false };
    // A Free-plan key reads as no allowance, not as unknown usage.
    const free = {
      key: 'key-dddd',
      budget: parseMistralBudget({ api_budget: { usage_percentage: 0, initial_budget: 0 } }),
      payg: false,
    };
    assert.equal(pickMistralApiKey([spent, unknown, paid], NOW).key, 'key-bbbb');
    // Pay-as-you-go still counts when that key's budget read failed.
    assert.equal(
      pickMistralApiKey([spent, unknown, { key: 'key-eeee', payg: true }], NOW).key,
      'key-eeee',
    );
    const picked = pickMistralApiKey([spent, free, unknown], NOW);
    assert.equal(picked.key, 'key-cccc');
    assert.match(picked.reason, /^no allowance left; usage or pay-as-you-go unknown, picked 3\/3/);
    // A spent budget whose subscription could not be read may still bill overage.
    const paygUnknown = { key: 'key-ffff', budget: budget(100) };
    assert.equal(pickMistralApiKey([spent, paygUnknown], NOW).key, 'key-ffff');
  });

  it('rejects a list whose every key is known to be spent with pay-as-you-go off', () => {
    const spent = (key: string) => ({ key, budget: budget(100), payg: false });
    assert.throws(
      () => pickMistralApiKey([spent('key-aaaa'), spent('key-bbbb')], NOW),
      /credits exhausted for all 2 keys/,
    );
    assert.equal(
      pickMistralApiKey(
        [
          { key: 'key-aaaa', payg: false },
          { key: 'key-bbbb', payg: false },
        ],
        NOW,
      ).key,
      'key-aaaa',
    );
  });
});
