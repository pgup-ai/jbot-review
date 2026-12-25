import { withTimeout } from './opencode.ts';
import type { FindingVerdict } from './types.ts';

/** How long to wait for a cancelled tools pass to report its token usage. */
const CANCEL_SETTLE_MS = 5_000;

/**
 * Tool-less and tool-using checks of the same targets. Only an accepted tool-less
 * confirmation is final, so the tools pass decides every other target. Run in parallel,
 * the tools pass checks all targets and is cancelled once nothing is left for it.
 */
export async function runVerificationPasses<T>({
  targets,
  parallel,
  confirm,
  recheck,
}: {
  targets: T[];
  parallel: boolean;
  /** Accepted tool-less confirmations; the pass handles its own failure. */
  confirm: () => Promise<FindingVerdict[]>;
  recheck: (targets: T[], signal?: AbortSignal) => Promise<FindingVerdict[] | undefined>;
}): Promise<{ confirmed: FindingVerdict[]; rechecked: FindingVerdict[]; failure?: Error }> {
  const controller = new AbortController();
  // Started first, so it takes the first free session.
  const confirming = confirm();
  const early = parallel ? recheck(targets, controller.signal) : undefined;
  early?.catch(() => undefined);
  try {
    const confirmed = await confirming;
    const settled = new Set(confirmed.map((verdict) => verdict.index));
    const rest = targets.flatMap((_, index) => (settled.has(index) ? [] : [index]));
    if (rest.length === 0) return { confirmed, rechecked: [] };
    try {
      const verdicts = early
        ? await early
        : (await recheck(rest.map((index) => targets[index])))?.map((verdict) => ({
            ...verdict,
            index: rest[verdict.index],
          }));
      return {
        confirmed,
        rechecked: (verdicts ?? []).filter((verdict) => !settled.has(verdict.index)),
      };
    } catch (error) {
      // The confirmations stand; the other targets stay unverified.
      return {
        confirmed,
        rechecked: [],
        failure: error instanceof Error ? error : new Error(String(error)),
      };
    }
  } finally {
    controller.abort();
    if (early)
      await withTimeout(early, CANCEL_SETTLE_MS, 'cancelled tools pass still running').catch(
        () => undefined,
      );
  }
}
