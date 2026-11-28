import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseMistralBudget, pickMistralApiKey } from '../src/shared/mistral-usage.ts';

const NOW = Date.parse('2026-11-28T00:00:00Z');
const budget = (usedPercent: number, payg = false) => ({ usedPercent, limitUsd: 30, payg });

describe('parseMistralBudget', () => {
  it('reads the API allowance, not the Vibe & Studio one, and rejects drift', () => {
    assert.deepEqual(
      parseMistralBudget({
        vibe_budget: { usage_percentage: 0, initial_budget: 300, payg_enabled: true },
        api_budget: {
          usage_percentage: 1.5,
          initial_budget: 30,
          reset_at: '2026-12-01T00:00:00Z',
          payg_enabled: false,
        },
      }),
      {
        usedPercent: 1.5,
        limitUsd: 30,
        resetAtMs: Date.parse('2026-12-01T00:00:00Z'),
        payg: false,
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
        { key: 'key-aaaa', budget: budget(60) },
        { key: 'key-bbbb', budget: budget(10) },
        { key: 'key-cccc' },
      ],
      NOW,
    );
    assert.equal(picked.key, 'key-bbbb');
    assert.match(
      picked.reason,
      /^picked 2\/3 \(…bbbb, API allowance 10% used \(\$27\.00 of \$30 left/,
    );
  });

  it('falls back to a pay-as-you-go key once every allowance is spent', () => {
    const picked = pickMistralApiKey(
      [
        { key: 'key-aaaa', budget: budget(100) },
        { key: 'key-bbbb', budget: budget(100, true) },
      ],
      NOW,
    );
    assert.equal(picked.key, 'key-bbbb');
    assert.match(picked.reason, /^all 2 allowances spent; /);
  });

  it('uses the first key when no usage is readable', () => {
    assert.equal(
      pickMistralApiKey([{ key: 'key-aaaa' }, { key: 'key-bbbb' }], NOW).key,
      'key-aaaa',
    );
  });
});
