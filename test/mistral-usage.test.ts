import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseMistralBudget, pickMistralApiKey } from '../src/shared/mistral-usage.ts';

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
  });
});

describe('pickMistralApiKey', () => {
  it('picks the key with the most API allowance left', () => {
    const picked = pickMistralApiKey(
      [
        { key: 'key-aaaa', budget: budget(60), payg: true },
        { key: 'key-bbbb', budget: budget(10, 'EUR'), payg: false },
        { key: 'key-cccc', payg: false },
      ],
      NOW,
    );
    assert.equal(picked.key, 'key-bbbb');
    assert.match(
      picked.reason,
      /^picked 2\/3 \(…bbbb, API allowance 10% used \(27\.00 of 30 EUR left/,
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
