import type { GuidelineSweep } from './guideline-sweep.ts';
import {
  Semaphore,
  withTimeout,
  type SemaphorePriority,
  type TokenUsageRecorder,
} from './opencode.ts';
import { opencodeTask } from './opencode-session.ts';
import {
  classifyTelemetryStopReason,
  type BackendTelemetryCapability,
  type PhaseTelemetryTracker,
} from './telemetry.ts';
import type { ToolTelemetryAccumulator } from './tool-telemetry.ts';
import type { AddressedPriorComment, Finding, FindingVerdict, ReviewResult } from './types.ts';

export interface ReviewBackend {
  name: string;
  observability?: BackendTelemetryCapability;
  canReadWorkspace?: boolean;
  /** Its tools can modify the checkout, so its workspace access is not read-only. */
  writesWorkspace?: boolean;
  supportsGuidelineSweep?: boolean;
  runReview(
    model: string,
    prContext: string,
    guidelines: string,
    log: (msg: string) => void,
    options?: {
      modelOptions?: Record<string, unknown>;
      guidelineSweep?: GuidelineSweep;
      deadlineAt?: number;
      lensAddendum?: string;
      contextFirst?: boolean;
      contextPack?: boolean;
      /** Tools off; backends without that mode ignore it. */
      toolLess?: boolean;
      /** The caller retries an upstream 5xx with a fresh window; backends without a local retry ignore it. */
      skipUpstreamRetry?: boolean;
      label?: string;
      timeoutMs?: number;
      onTokenUsage?: TokenUsageRecorder;
      evidenceQuotes?: boolean;
      embeddedFirstPrompt?: boolean;
    },
  ): Promise<ReviewResult>;
  runAddressedPriorCommentsCheck(
    model: string,
    prContext: string,
    log: (msg: string) => void,
    timeoutMs?: number,
    onTokenUsage?: TokenUsageRecorder,
  ): Promise<AddressedPriorComment[]>;
  runGuidelineComplianceCheck(
    model: string,
    prContext: string,
    guidelines: string,
    log: (msg: string) => void,
    timeoutMs?: number,
    onTokenUsage?: TokenUsageRecorder,
    /** Compliance's own options (effort pinned to low); backends without per-session options ignore them. */
    modelOptions?: Record<string, unknown>,
    /** One page's label in logs and telemetry; sent only to OpenCode, which keys its own rows by it. */
    label?: string,
    /** Publish partial results before waiting on a replacement server. */
    onRecovered?: (findings: Finding[]) => void,
  ): Promise<Finding[]>;
  runFindingVerification(
    model: string,
    prContext: string,
    findings: Finding[],
    log: (msg: string) => void,
    timeoutMs?: number,
    onTokenUsage?: TokenUsageRecorder,
    /**
     * TASK-157: the verifier's own model options (effort floored at the main
     * pass). Passed only when the aux entry does not already deliver them;
     * backends without per-session option support ignore it.
     */
    modelOptions?: Record<string, unknown>,
    /** `single-shot` runs tools off, `capped` a few tool turns; other backends ignore it. */
    mode?: 'single-shot' | 'capped',
    proof?: boolean,
  ): Promise<FindingVerdict[] | undefined>;
  runChangesSinceLastReview(
    model: string,
    deltaContext: string,
    log: (msg: string) => void,
    timeoutMs?: number,
    onTokenUsage?: TokenUsageRecorder,
  ): Promise<string>;
  /**
   * TASK-076: best-effort abort of this backend's in-flight sessions for a
   * prompt label, called when the settle grace abandons an auxiliary result.
   * Absent on backends without abort support; callers feature-test. Returns
   * the number of sessions signalled: 0 means everything under the label had
   * already settled.
   */
  abortSessionsByLabel?(label: string, log: (msg: string) => void): number;
  /**
   * Best-effort wrap-up of this backend's in-flight sessions for a prompt
   * label: the turn is aborted, tools are dropped, and one final answer is
   * requested within budgetMs. Returns the number of sessions signalled.
   */
  finalizeSessionsByLabel?(label: string, log: (msg: string) => void, budgetMs: number): number;
  /** Sessions that could start now without queueing; absent when unknown. */
  freeSessions?(): number;
}

export interface SessionSlots {
  acquire(priority?: SemaphorePriority, signal?: AbortSignal, group?: string): Promise<() => void>;
  readonly freeSlots: number;
}

export function createProviderSessionLimiters(
  providerIDs: string[],
  concurrencyFor: (providerID: string) => number | undefined,
): {
  configured: Array<{ providerID: string; limit: number }>;
  forProvider: (providerID: string) => SessionSlots | undefined;
  releaseReservations: () => void;
} {
  const limiters = new Map<string, { limit: number; slots: Semaphore }>();
  for (const providerID of new Set(providerIDs)) {
    const limit = concurrencyFor(providerID);
    if (limit !== undefined) limiters.set(providerID, { limit, slots: new Semaphore(limit, true) });
  }
  return {
    configured: [...limiters].map(([providerID, { limit }]) => ({ providerID, limit })),
    forProvider: (providerID) => limiters.get(providerID)?.slots,
    releaseReservations: () => {
      for (const { slots } of limiters.values()) slots.releaseReservation();
    },
  };
}

export function limitReviewBackendSessions(
  backend: ReviewBackend,
  role: 'main' | 'aux',
  globalSlots: SessionSlots | undefined,
  providerSlots?: SessionSlots,
  telemetry?: { phases: PhaseTelemetryTracker; tools: ToolTelemetryAccumulator },
): ReviewBackend {
  const pending = new Map<AbortController, string>();
  const rolePriority = role === 'main' ? 'high' : 'normal';
  const withSlots = async <T>(
    session: string,
    run: () => Promise<T>,
    priority: SemaphorePriority = rolePriority,
    budget?: { timeoutMs: number; deadlineAt?: number; log: (message: string) => void },
    /** Telemetry name when one session of a group (a compliance page) needs its own row. */
    telemetrySession = session,
  ): Promise<T> => {
    const controller = new AbortController();
    // The caller can cancel a session that is still queued.
    const task = opencodeTask.getStore();
    const signal = task ? AbortSignal.any([controller.signal, task.signal]) : controller.signal;
    pending.set(controller, session);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: Promise<T> | undefined;
    let timedOut = false;
    if (budget?.deadlineAt !== undefined)
      timer = setTimeout(
        () => controller.abort(new Error(`${session} deadline expired while queued`)),
        Math.max(0, budget.deadlineAt - Date.now()),
      );
    let providerRelease: (() => void) | undefined;
    let globalRelease: (() => void) | undefined;
    const queueDone = telemetry?.phases.start({
      phase: role === 'main' ? 'main-queue' : 'auxiliary-queue',
      scope: 'session',
      session: telemetrySession,
      backend: backend.name,
    });
    try {
      providerRelease = providerSlots
        ? await providerSlots.acquire(priority, signal, role === 'aux' ? session : undefined)
        : undefined;
      signal.throwIfAborted();
      globalRelease = globalSlots
        ? await globalSlots.acquire(priority, signal, role === 'aux' ? session : undefined)
        : undefined;
      signal.throwIfAborted();
      pending.delete(controller);
      clearTimeout(timer);
      if (budget?.deadlineAt !== undefined && budget.deadlineAt <= Date.now())
        throw new Error(`${session} deadline expired while queued`);
      queueDone?.();
      const executionDone = telemetry?.phases.start({
        phase: role === 'main' ? 'main-execution' : 'auxiliary-execution',
        scope: 'session',
        session: telemetrySession,
        backend: backend.name,
      });
      try {
        running = run();
        const result = budget
          ? await withTimeout(
              running,
              Math.max(0, Math.min(budget.timeoutMs, (budget.deadlineAt ?? Infinity) - Date.now())),
              `${session} timed out`,
              () => {
                timedOut = true;
                // Verifier calls have individual backend timeouts but share a label across shards and waves.
                if (priority !== 'verification')
                  backend.abortSessionsByLabel?.(session, budget.log);
              },
            )
          : await running;
        executionDone?.();
        telemetry?.tools.finishSession({
          session: telemetrySession,
          backend: backend.name,
          capability: backend.observability ?? 'opaque',
          budgetTier: 'observe-only',
          stopReason: 'completed',
          ...((backend.observability ?? 'opaque') === 'opaque'
            ? { explorationMode: 'unavailable' as const }
            : {}),
        });
        return result;
      } catch (error) {
        const stopReason = classifyTelemetryStopReason(error);
        executionDone?.(stopReason);
        telemetry?.tools.finishSession({
          session: telemetrySession,
          backend: backend.name,
          capability: backend.observability ?? 'opaque',
          budgetTier: 'observe-only',
          stopReason,
          ...((backend.observability ?? 'opaque') === 'opaque'
            ? { explorationMode: 'unavailable' as const }
            : {}),
        });
        throw error;
      }
    } catch (error) {
      queueDone?.(classifyTelemetryStopReason(error));
      throw error;
    } finally {
      clearTimeout(timer);
      pending.delete(controller);
      const release = async () => {
        providerRelease?.();
        // Let the next provider waiter enter the global queue before releasing its slot.
        if (providerRelease && globalRelease)
          await new Promise<void>((resolve) => queueMicrotask(resolve));
        globalRelease?.();
      };
      // Timeout ends the caller's wait, not ownership of the still-running provider work.
      if (timedOut && running) void running.then(release, release);
      else await release();
    }
  };
  return {
    name: backend.name,
    observability: backend.observability,
    canReadWorkspace: backend.canReadWorkspace,
    writesWorkspace: backend.writesWorkspace,
    supportsGuidelineSweep: backend.supportsGuidelineSweep,
    abortSessionsByLabel: (label, log) => {
      let queued = 0;
      for (const [controller, session] of pending) {
        if (session !== label || controller.signal.aborted) continue;
        controller.abort(new Error(`${label} stopped while queued`));
        queued++;
      }
      return queued + (backend.abortSessionsByLabel?.(label, log) ?? 0);
    },
    freeSessions: () =>
      Math.min(...[globalSlots, providerSlots].map((slots) => slots?.freeSlots ?? Infinity)),
    // Queued sessions have no turn to wrap up; they settle at grace expiry as before.
    ...(backend.finalizeSessionsByLabel
      ? { finalizeSessionsByLabel: backend.finalizeSessionsByLabel.bind(backend) }
      : {}),
    runReview: (model, context, guidelines, log, options) => {
      // Every lens shares the same bound: its own timeout after slot acquisition
      // and the run deadline (also while queued). The settle grace does the rest.
      const budget =
        options?.deadlineAt !== undefined || options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs ?? Infinity, deadlineAt: options.deadlineAt, log }
          : undefined;
      return withSlots(
        options?.label ?? 'review',
        () =>
          backend.runReview(
            model,
            context,
            guidelines,
            log,
            budget
              ? {
                  ...options,
                  timeoutMs: Math.max(
                    0,
                    Math.min(budget.timeoutMs, (budget.deadlineAt ?? Infinity) - Date.now()),
                  ),
                }
              : options,
          ),
        rolePriority,
        budget,
      );
    },
    runAddressedPriorCommentsCheck: (...args) =>
      withSlots(
        'addressed-prior-comments',
        () => backend.runAddressedPriorCommentsCheck(...args),
        'low',
      ),
    runGuidelineComplianceCheck: (...args) =>
      withSlots(
        'guideline-compliance',
        () => backend.runGuidelineComplianceCheck(...args),
        rolePriority,
        undefined,
        args[7],
      ),
    runFindingVerification: (model, context, findings, log, timeoutMs, ...rest) => {
      // Parallel shards may queue: the timeout runs from the call, not from slot admission.
      const deadlineAt = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
      return withSlots(
        'finding-verification',
        () =>
          backend.runFindingVerification(
            model,
            context,
            findings,
            log,
            deadlineAt === undefined ? undefined : Math.max(0, deadlineAt - Date.now()),
            ...rest,
          ),
        'verification',
        timeoutMs === undefined ? undefined : { timeoutMs, deadlineAt, log },
      );
    },
    runChangesSinceLastReview: (...args) =>
      withSlots(
        'changes-since-last-review',
        () => backend.runChangesSinceLastReview(...args),
        'low',
      ),
  };
}
