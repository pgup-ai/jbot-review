import { IncompleteReviewError, type Finding } from './types.ts';
import { opencodeTask } from './opencode-session.ts';
import { withTimeout } from './opencode.ts';
import type { ReviewBackend } from './session-concurrency.ts';

export function mistralBillingError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /\bmodel_billing_denied\b|\bbilling_(?:payment_failure|spend_limit_\w+|\w+_budget_exhausted)\b|resolve your last payment failure|spending limit (?:of [\d.,]+ [A-Z]{3} )?(?:reached|exceeded)|monthly included (?:API|Vibe) usage is used up|\bpayment required\b|\b(?:HTTP|status(?:Code)?["']?\s*[:=]|upstream)\s*402\b/i.test(
    text,
  );
}

// OpenCode binds credentials at boot. Keep prior servers alive for sibling sessions,
// and share a single replacement boot across concurrent rejections of the same key.
export function withMistralRetry(
  first: ReviewBackend,
  nextKey: () => string,
  boot: (key: string) => Promise<ReviewBackend>,
  log: (message: string) => void,
): ReviewBackend {
  const backends = [first];
  let current: () => Promise<ReviewBackend> = async () => first;
  function rotate() {
    let key: string;
    try {
      key = nextKey();
    } catch (error) {
      current = async () => {
        throw error;
      };
      throw error;
    }
    log('Mistral billing rejection; retrying with the next eligible key.');
    let pending: Promise<ReviewBackend> | undefined;
    current = () =>
      (pending ??= boot(key).then(
        (backend) => {
          backends.push(backend);
          return backend;
        },
        (error) => {
          pending = undefined;
          throw error;
        },
      ));
  }
  const active = new Set<{ label: string; controller: AbortController; waiting: boolean }>();
  async function run<T>(
    model: string,
    label: string,
    timeoutMs: number | undefined,
    call: (backend: ReviewBackend, remaining?: number) => Promise<T>,
  ): Promise<T> {
    if (!model.startsWith('mistral/')) return call(first, timeoutMs);
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const token = { label, controller: new AbortController(), waiting: true };
    const outer = opencodeTask.getStore()?.signal;
    const signal = outer
      ? AbortSignal.any([token.controller.signal, outer])
      : token.controller.signal;
    signal.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    active.add(token);
    try {
      for (;;) {
        const attempt = current;
        const waitMs = deadline === undefined ? Infinity : deadline - Date.now();
        if (waitMs <= 0) throw new Error('Mistral session timed out.');
        // The boot belongs to the pool. Only this caller's wait expires.
        token.waiting = true;
        const pending = Promise.race([cancelled, attempt()]);
        const backend = Number.isFinite(waitMs)
          ? await withTimeout(pending, waitMs, 'Mistral session timed out during startup.')
          : await pending;
        signal.throwIfAborted();
        try {
          const remaining = deadline === undefined ? undefined : deadline - Date.now();
          if (remaining !== undefined && remaining <= 0)
            throw new Error('Mistral session timed out.');
          token.waiting = false;
          return await opencodeTask.run({ signal, deadline }, () => call(backend, remaining));
        } catch (error) {
          if (!mistralBillingError(error) || signal.aborted) throw error;
          if (current === attempt) rotate();
        }
      }
    } finally {
      active.delete(token);
    }
  }
  return {
    ...first,
    runReview: (model, context, guidelines, logger, options) =>
      run(model, options?.label ?? 'review', options?.timeoutMs, (b, timeoutMs) =>
        b.runReview(model, context, guidelines, logger, options && { ...options, timeoutMs }),
      ),
    runAddressedPriorCommentsCheck: (model, context, logger, ms, usage) =>
      run(model, 'addressed-prior-comments', ms, (b, remaining) =>
        b.runAddressedPriorCommentsCheck(model, context, logger, remaining, usage),
      ),
    async runGuidelineComplianceCheck(
      model,
      context,
      guidelines,
      logger,
      ms,
      usage,
      options,
      label,
      onRecovered,
    ) {
      const carried: Finding[] = [];
      try {
        const findings = await run(
          model,
          'guideline-compliance',
          ms,
          async (backend, remaining) => {
            try {
              return await backend.runGuidelineComplianceCheck(
                model,
                context,
                guidelines,
                logger,
                remaining,
                usage,
                options,
                label,
              );
            } catch (error) {
              if (error instanceof IncompleteReviewError) {
                carried.push(...error.findings);
                onRecovered?.(error.findings);
              }
              throw error;
            }
          },
        );
        return [...carried, ...findings];
      } catch (error) {
        if (!carried.length) throw error;
        throw new IncompleteReviewError(
          error instanceof Error ? error.message : String(error),
          carried,
        );
      }
    },
    runFindingVerification: (model, context, findings, logger, ms, ...rest) =>
      run(model, 'finding-verification', ms, (b, remaining) =>
        b.runFindingVerification(model, context, findings, logger, remaining, ...rest),
      ),
    runChangesSinceLastReview: (model, context, logger, ms, usage) =>
      run(model, 'changes-since-last-review', ms, (b, remaining) =>
        b.runChangesSinceLastReview(model, context, logger, remaining, usage),
      ),
    abortSessionsByLabel(label, logger) {
      let waiting = 0;
      for (const token of active) {
        if (token.label !== label || token.controller.signal.aborted) continue;
        if (token.waiting) waiting++;
        token.controller.abort(new Error('Mistral session aborted.'));
      }
      return backends.reduce((n, b) => n + (b.abortSessionsByLabel?.(label, logger) ?? 0), waiting);
    },
    finalizeSessionsByLabel: (label, logger, ms) =>
      backends.reduce((n, b) => n + (b.finalizeSessionsByLabel?.(label, logger, ms) ?? 0), 0),
  };
}
