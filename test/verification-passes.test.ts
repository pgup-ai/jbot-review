import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { FindingVerdict } from '../src/shared/types.ts';
import { runVerificationPasses } from '../src/shared/verification-passes.ts';

const confirmed = (index: number): FindingVerdict => ({ index, verdict: 'confirmed' });
const refuted = (index: number): FindingVerdict => ({ index, verdict: 'refuted' });

it('cancels the parallel tools pass once every target is confirmed, after it settles', async () => {
  const events: string[] = [];
  const result = await runVerificationPasses({
    targets: ['a', 'b'],
    parallel: true,
    confirm: async () => {
      events.push('confirm');
      return [confirmed(0), confirmed(1)];
    },
    recheck: (targets, signal) => {
      events.push(`recheck ${targets.join('')}`);
      return new Promise((_, reject) =>
        signal!.addEventListener('abort', () =>
          setTimeout(() => {
            events.push('usage recorded');
            reject(signal!.reason);
          }, 5),
        ),
      );
    },
  });
  assert.deepEqual(events, ['confirm', 'recheck ab', 'usage recorded']);
  assert.deepEqual(result, { confirmed: [confirmed(0), confirmed(1)], rechecked: [] });
});

it('lets the tools pass decide only the targets left unconfirmed, in either order', async () => {
  for (const parallel of [true, false]) {
    const rechecks: string[] = [];
    const result = await runVerificationPasses({
      targets: ['a', 'b', 'c'],
      parallel,
      confirm: async () => [confirmed(1)],
      recheck: async (targets, signal) => {
        rechecks.push(targets.join(''));
        assert.equal(Boolean(signal), parallel);
        return targets.map((_, index) => refuted(index));
      },
    });
    assert.deepEqual(rechecks, [parallel ? 'abc' : 'ac']);
    assert.deepEqual(result, { confirmed: [confirmed(1)], rechecked: [refuted(0), refuted(2)] });
  }
});

it('keeps confirmations when the tools pass fails, and cancels it when confirming throws', async () => {
  for (const parallel of [true, false]) {
    const result = await runVerificationPasses({
      targets: ['a', 'b'],
      parallel,
      confirm: async () => [confirmed(0)],
      recheck: async () => {
        throw new Error('provider unavailable');
      },
    });
    assert.deepEqual(result.confirmed, [confirmed(0)]);
    assert.deepEqual(result.rechecked, []);
    assert.match(result.failure!.message, /provider unavailable/);
  }
  let signal: AbortSignal | undefined;
  await assert.rejects(
    runVerificationPasses({
      targets: ['a'],
      parallel: true,
      confirm: async () => {
        throw new Error('evidence check failed');
      },
      recheck: async (_, s) => {
        signal = s;
        return [];
      },
    }),
    /evidence check failed/,
  );
  assert.equal(signal!.aborted, true);
});
