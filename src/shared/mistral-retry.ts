import type { ReviewBackend } from './session-concurrency.ts';

export function mistralBillingError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /\bbilling_(?:payment_failure|spend_limit_\w+|\w+_budget_exhausted)\b|resolve your last payment failure|spending limit (?:of [\d.,]+ [A-Z]{3} )?(?:reached|exceeded)|monthly included (?:API|Vibe) usage is used up|\bpayment required\b|\b(?:HTTP|status(?:Code)?["']?\s*[:=]|upstream)\s*402\b/i.test(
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
  let current = Promise.resolve(first);
  const active = new Set<{ label: string; cancelled: boolean }>();
  async function run<T>(
    model: string,
    label: string,
    timeoutMs: number | undefined,
    call: (backend: ReviewBackend, remaining?: number) => Promise<T>,
  ): Promise<T> {
    if (!model.startsWith('mistral/')) return call(first, timeoutMs);
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    const token = { label, cancelled: false };
    active.add(token);
    try {
      for (;;) {
        const attempt = current;
        const backend = await attempt;
        if (token.cancelled) throw new Error('Mistral session aborted.');
        try {
          const remaining = deadline === undefined ? undefined : deadline - Date.now();
          if (remaining !== undefined && remaining <= 0)
            throw new Error('Mistral session timed out.');
          return await call(backend, remaining);
        } catch (error) {
          if (!mistralBillingError(error) || token.cancelled) throw error;
          if (current === attempt) {
            current = Promise.resolve()
              .then(() => {
                const key = nextKey();
                log('Mistral billing rejection; retrying with the next eligible key.');
                return boot(key);
              })
              .then((replacement) => {
                backends.push(replacement);
                return replacement;
              });
          }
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
    runGuidelineComplianceCheck: (model, context, guidelines, logger, ms, usage, options, label) =>
      run(model, label ?? 'guideline-compliance', ms, (b, remaining) =>
        b.runGuidelineComplianceCheck(
          model,
          context,
          guidelines,
          logger,
          remaining,
          usage,
          options,
          label,
        ),
      ),
    runFindingVerification: (model, context, findings, logger, ms, ...rest) =>
      run(model, 'finding-verification', ms, (b, remaining) =>
        b.runFindingVerification(model, context, findings, logger, remaining, ...rest),
      ),
    runChangesSinceLastReview: (model, context, logger, ms, usage) =>
      run(model, 'changes-since-last-review', ms, (b, remaining) =>
        b.runChangesSinceLastReview(model, context, logger, remaining, usage),
      ),
    abortSessionsByLabel(label, logger) {
      for (const token of active) if (token.label === label) token.cancelled = true;
      return backends.reduce((n, b) => n + (b.abortSessionsByLabel?.(label, logger) ?? 0), 0);
    },
    finalizeSessionsByLabel: (label, logger, ms) =>
      backends.reduce((n, b) => n + (b.finalizeSessionsByLabel?.(label, logger, ms) ?? 0), 0),
  };
}
