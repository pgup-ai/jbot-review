import { classifyProviderRejection } from './model-fallback.ts';

/**
 * Main-shard retry policy (TASK-150/155): a deterministic failure re-buys the
 * identical error for up to another finder window (the INC-001 waste class),
 * so only plausibly-transient classes retry. Classification is by message
 * shape — provider errors arrive as strings from a dozen backends — and
 * unknown stays retryable: a wrongly skipped retry loses a review, a wasted
 * one only loses time.
 */

export type MainShardFailureClass =
  | 'provider-rejected'
  | 'auth'
  | 'model-not-found'
  | 'model-no-response'
  | 'context-length'
  | 'unsupported-effort'
  | 'runtime-stopped'
  | 'rate-limit'
  | 'timeout'
  | 'parse'
  | 'empty-review'
  | 'provider-transient'
  | 'unknown';

const NON_RETRYABLE: ReadonlySet<MainShardFailureClass> = new Set([
  'provider-rejected',
  'auth',
  'model-not-found',
  'model-no-response',
  'context-length',
  'unsupported-effort',
  'runtime-stopped',
]);

export function classifyMainShardFailure(error: unknown): {
  failureClass: MainShardFailureClass;
  retryable: boolean;
} {
  // Ahead of auth and provider-transient, which a 403 region block and an "Upstream" refusal would hit.
  if (classifyProviderRejection(error))
    return { failureClass: 'provider-rejected', retryable: false };
  const message = error instanceof Error ? error.message : String(error);
  const matches = (pattern: RegExp) => pattern.test(message);
  const failureClass: MainShardFailureClass = matches(
    /\b401\b|\b403\b|unauthorized|(invalid|incorrect).{0,12}(api.?key|token)|authentication/i,
  )
    ? 'auth'
    : matches(
          /unknown model|model.{0,24}not (found|exist)|no such model|\bmodel\s+["'][^"'\r\n]+["']\s+(?:is\s+)?not (?:offered by the agent|found|existent)\b/i,
        )
      ? 'model-not-found'
      : // A CLI that re-prompted the model to exhaustion re-buys the same silence.
        matches(/produced no response|continuation budget exhausted/i)
        ? 'model-no-response'
        : matches(
              // `too large|long` needs context/size wording nearby: bare "took
              // too long" is a timeout, and misreading it here skips the retry.
              /context.{0,12}length|maximum context|\b413\b|over the \d+-byte argv limit|(context|prompt|input|message|tokens?).{0,24}too (large|long)|too (large|long).{0,32}(context|window|tokens?|limit)|exceeds.{0,24}(context|token)/i,
            )
          ? 'context-length'
          : matches(
                // Anchored on the refusal and on the tier NAMES the provider
                // enumerates ("[1210] ... please use low, high, or max"): a generic
                // verb like "please use" would swallow timeouts, which keep retrying.
                /\b(?:reasoning|thinking)\b[\s\S]{0,80}?(?:cannot be disabled|\b(?:minimal|low|medium|high|xhigh|max)\b[\s\S]{0,16}?\b(?:minimal|low|medium|high|xhigh|max)\b)/i,
              )
            ? 'unsupported-effort'
            : matches(/\b429\b|rate.?limit|quota/i)
              ? 'rate-limit'
              : matches(/timed?\s*out|timeout|deadline|did not finish within|took too long/i)
                ? 'timeout'
                : matches(/parse|json|schema|repair/i)
                  ? 'parse'
                  : matches(
                        // No bare `api` token: it labeled any stray mention as
                        // provider-transient when `unknown` (equally retryable)
                        // is the honest class for unrecognized shapes.
                        /\b5\d\d\b|overloaded|upstream|stream|socket|econn|enotfound|fetch failed|network|unavailable/i,
                      )
                    ? 'provider-transient'
                    : // A stopped CLI scope rejects every later session, so its retry fails at once.
                      matches(/CLI runtime stopped/)
                      ? 'runtime-stopped'
                      : matches(/empty review without opening a file/)
                        ? 'empty-review'
                        : 'unknown';
  return { failureClass, retryable: !NON_RETRYABLE.has(failureClass) };
}

/** A retry is pointless below this first-attempt duration — the PR state
 * cannot meaningfully have moved, and the freshness fetch is not free. */
export const STALE_CHECK_MIN_ATTEMPT_MS = 60_000;

type StaleReviewReason = 'merged' | 'closed' | 'head-moved';

export function classifyReviewStaleness(
  fresh: { state: 'open' | 'closed'; merged: boolean; headSha: string },
  reviewedHeadSha: string,
): StaleReviewReason | undefined {
  if (fresh.merged) return 'merged';
  if (fresh.state === 'closed') return 'closed';
  if (fresh.headSha && fresh.headSha !== reviewedHeadSha) return 'head-moved';
  return undefined;
}

/**
 * Thrown instead of retrying when the PR merged, closed, or moved to a new
 * head while the failed attempt ran: the retry's output could never be
 * posted against the reviewed state. Callers classify the run as skipped
 * (`stale-before-retry`), post nothing, and finish telemetry normally.
 */
export class StaleReviewError extends Error {
  constructor(public readonly reason: StaleReviewReason) {
    super(`stale-before-retry: PR ${reason} while the review was running`);
    this.name = 'StaleReviewError';
  }
}

export interface ProviderRetry {
  attempt: number;
  /** Epoch ms of the next attempt. */
  at: number;
  error: { type?: string; message: string; status?: number };
}

const RATE_LIMIT_GRACE_MS = 60_000;
const RATE_LIMIT_MAX_ATTEMPT = 3;

/**
 * Why a rate-limited retry is not worth waiting out, or undefined. opencode
 * scheduled the next attempt 15 min out on a Zen free 429 (measured
 * 2026-09-24), leaving the session silent until the finder or aux timeout.
 */
export function rateLimitStall(retry: ProviderRetry, now: number): string | undefined {
  const { error } = retry;
  const limited =
    error.type === 'provider.rate-limit' ||
    error.status === 429 ||
    /rate.?limit|free usage|quota/i.test(error.message);
  const waitMs = retry.at - now;
  if (!limited || (waitMs <= RATE_LIMIT_GRACE_MS && retry.attempt <= RATE_LIMIT_MAX_ATTEMPT))
    return undefined;
  return `${error.message} (attempt ${retry.attempt}, next in ${Math.max(0, Math.round(waitMs / 1000))}s)`;
}
