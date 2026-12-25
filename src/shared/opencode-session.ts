import { AsyncLocalStorage } from 'node:async_hooks';
import { observeVerifierPacket } from './jev-verifier-shadow.ts';
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { EvidenceTraceRow } from './evidence-baseline.ts';
import { readExplorationStats } from './exploration-policy.ts';
import type { TelemetryStopReason } from './telemetry.ts';
import type { OpenCodeClient } from '@opencode/client';
import { parseModelName } from '@symma/protocol';
import {
  CLOSED_BOOK_AGENT,
  DENY_ALL,
  MAIN_AGENT,
  PLAIN_AGENT,
  REVIEWER_AGENT,
  TOOL_LESS_AGENTS,
  WRAPUP_AGENT,
  VERIFY_AGENT,
  permissionRules,
  providerModelOptions,
  sessionEnvironment,
  sessionModelOptions,
  type OptionTier,
} from './opencode-config.ts';
import type { OpencodeRuntime } from './opencode-server.ts';
import { WRAP_UP_PROMPT } from './prompt.ts';
import { rateLimitStall, type ProviderRetry } from './retry-policy.ts';
import { suppliedOverlap, type SuppliedContext } from './review-read-locations.ts';
import { WRAP_UP_MARGIN_MS, wrapUpReserveMs } from './time-budget.ts';
import {
  extractPromptTokenUsage,
  type TokenUsageInfo,
  formatTokenUsage,
  type PromptTokenUsage,
  type TokenUsageRecorder,
} from './token-usage.ts';
import {
  classifyReadonlyTool,
  countDiffFileHeaders,
  serializedBytes,
  toolIdentity,
  type ToolTelemetryAccumulator,
} from './tool-telemetry.ts';

const PROMPT_TIMEOUT_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Below undici's 300 s headersTimeout: `session.wait` answers only when the turn is idle. */
const WAIT_SLICE_MS = 240_000;
/** Bounds the documented but never-observed gap between `session.wait` returning and the message completing. */
const SETTLE_POLL_MS = 1_000;
const SETTLE_POLL_LIMIT = 10;
const TRANSCRIPT_CAP_CHARS = 2 * 1024 * 1024;
export const OPENCODE_TELEMETRY_CAPABILITY = 'observable' as const;
/** V2 tool ids → the names the shared telemetry classifier knows. */
const TOOL_CLASS_ALIASES: Record<string, string> = { shell: 'bash', execute: 'bash' };

export type SemaphorePriority = 'verification' | 'high' | 'normal' | 'low';

export class Semaphore {
  private queues: Record<SemaphorePriority, Array<{ grant: () => void; group?: string }>> = {
    verification: [],
    high: [],
    normal: [],
    low: [],
  };
  private active = 0;
  private auxiliaryActive = 0;
  private lastGranted: SemaphorePriority = 'normal';
  private reserveSlot = true;

  constructor(
    private readonly limit: number,
    private readonly reviewScheduling = false,
  ) {}

  async acquire(
    priority: SemaphorePriority = 'normal',
    signal?: AbortSignal,
    group?: string,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.limit === 0) return () => undefined;
    const auxiliary = priority === 'normal' || priority === 'low';
    const queue = this.queues[priority];
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', abort);
        this.active++;
        if (auxiliary) this.auxiliaryActive++;
        this.lastGranted = priority;
        resolve();
      };
      const abort = () => {
        queue.splice(queue.indexOf(waiter), 1);
        reject(signal?.reason);
      };
      const waiter = { grant, group };
      queue.push(waiter);
      signal?.addEventListener('abort', abort, { once: true });
      this.drain();
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      if (auxiliary) this.auxiliaryActive--;
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit) {
      const { verification, high, normal, low } = this.queues;
      // One slot stays available to main/verification; a serial provider cannot reserve one.
      const auxiliaryRoom =
        !this.reviewScheduling ||
        !this.reserveSlot ||
        this.auxiliaryActive < Math.max(1, this.limit - 1);
      const auxiliaryTurn =
        this.reviewScheduling &&
        this.auxiliaryActive === 0 &&
        (this.limit > 1 || this.lastGranted !== 'normal');
      const ordered = auxiliaryTurn
        ? [verification, normal, high, low]
        : [verification, high, normal, low];
      const queue = ordered.find(
        (q) => q.length && (auxiliaryRoom || q === verification || q === high),
      );
      const next = queue?.shift();
      if (!next || !queue) break;
      if (next.group) {
        const sameGroup = queue.filter((waiter) => waiter.group === next.group);
        queue.splice(
          0,
          queue.length,
          ...queue.filter((waiter) => waiter.group !== next.group),
          ...sameGroup,
        );
      }
      next.grant();
    }
  }

  releaseReservation(): void {
    this.reserveSlot = false;
    this.drain();
  }

  get freeSlots(): number {
    return this.limit - this.active;
  }

  isBusy(): boolean {
    return this.active > 0 || Object.values(this.queues).some((queue) => queue.length > 0);
  }
}

let sessionSlots: Semaphore | undefined;
let sessionSlotLimit = 0;

export function configureSessionConcurrency(limit: number): void {
  const normalized = Math.max(0, Math.floor(limit));
  if (normalized === sessionSlotLimit) return;
  if (sessionSlots?.isBusy()) return;
  sessionSlotLimit = normalized;
  sessionSlots = normalized > 0 ? new Semaphore(normalized) : undefined;
}

const toolTelemetry = new WeakMap<object, ToolTelemetryAccumulator>();
export function configureOpencodeTelemetry(
  client: OpenCodeClient,
  telemetry: ToolTelemetryAccumulator,
): void {
  toolTelemetry.set(client, telemetry);
}

/** sessionID → label (progress logger) and current agent (wrap-up capability, restore); never removed, ids are unique per run. */
const sessionsByClient = new WeakMap<object, Map<string, { label: string; agent: string }>>();
/** Sessions interrupted because their provider rate limit outlasts the grace, with the reason. */
const rateLimitedSessions = new WeakMap<object, Map<string, string>>();
function rememberSession(
  client: OpenCodeClient,
  sessionID: string,
  patch: Partial<{ label: string; agent: string }>,
): void {
  const sessions =
    sessionsByClient.get(client) ?? new Map<string, { label: string; agent: string }>();
  sessionsByClient.set(client, sessions);
  sessions.set(sessionID, { label: '', agent: MAIN_AGENT, ...sessions.get(sessionID), ...patch });
}

/** The fields jbot reads from a V2 assistant message (structural; no generated-type import). */
export interface AssistantMessage {
  id: string;
  type: string;
  /** streamed: provider response body ended, before tool settlement. */
  time: { created: number; streamed?: number; completed?: number };
  content?: Array<
    | { type: 'text'; text: string }
    | { type: 'reasoning'; text: string }
    | {
        type: 'tool';
        id: string;
        name: string;
        state: {
          status: string;
          input?: Record<string, unknown>;
          content?: unknown;
          error?: unknown;
        };
        time: { created: number; ran?: number; completed?: number };
      }
  >;
  finish?: string;
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  error?: unknown;
}

export interface PromptOutcome {
  /** Set once a turn is cut off, so a failed wrap-up still reads as cut off. */
  wrappedUp: boolean;
}

export interface PromptSpec {
  inheritedContext?: boolean;
  model: string;
  text: string;
  label: string;
  timeoutMs?: number;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onDispatch?: (text: string) => void;
  onModelSteps?: (steps: number | undefined) => void;
  /** Grace-abort registry key; repair/continue prompts keep the BASE label. */
  abortLabel?: string;
  /** Set by callers that accept a partial answer; its presence enables the wrap-up reserve. */
  outcome?: PromptOutcome;
  /** Test hook: reserve to keep for the wrap-up instead of wrapUpReserveMs(timeoutMs). */
  wrapUpReserveMs?: number;
  /** Test hook: wait slice length instead of WAIT_SLICE_MS. */
  waitSliceMs?: number;
}

export interface CreateSessionSpec {
  label: string;
  model: string;
  tier?: OptionTier;
  modelOptions?: Record<string, unknown>;
  agent?: string;
  forkFrom?: string;
  deadline?: number;
  reportFindings?: boolean;
}

// All turns of a retried task, including JSON repair, share one budget and cancellation.
export const opencodeTask = new AsyncLocalStorage<{ signal: AbortSignal; deadline?: number }>();

/** Control-plane calls never wait on a wedged server longer than one request timeout. */
const control = (deadline = Infinity) => {
  const task = opencodeTask.getStore();
  task?.signal.throwIfAborted();
  const now = Date.now();
  if (task?.deadline !== undefined && task.deadline <= now)
    throw new Error('OpenCode task timed out.');
  const timeout = Math.min(REQUEST_TIMEOUT_MS, deadline - now, (task?.deadline ?? Infinity) - now);
  if (timeout <= 0) throw new Error('Session setup budget exhausted.');
  const signal = AbortSignal.timeout(timeout);
  return { signal: task ? AbortSignal.any([task.signal, signal]) : signal };
};

function modelRef(model: string) {
  const { providerID, modelID } = parseModelName(model);
  return { providerID, id: modelID };
}

export async function createReviewSession(
  runtime: OpencodeRuntime,
  spec: CreateSessionSpec,
): Promise<string> {
  const { client } = runtime;
  const agent = spec.agent ?? MAIN_AGENT;
  const model = modelRef(spec.model);
  const permissions = TOOL_LESS_AGENTS.has(agent) ? DENY_ALL : permissionRules();
  let sessionID: string;
  if (spec.forkFrom) {
    sessionID = (await client.session.fork({ sessionID: spec.forkFrom }, control(spec.deadline)))
      .id;
    await client.session.switchAgent({ sessionID, agent }, control(spec.deadline));
    await client.session.switchModel({ sessionID, model }, control(spec.deadline));
    // A fork keeps its source's rules; the verifier gets its own agent's.
    await client.session.update({ sessionID, permissions }, control(spec.deadline));
  } else {
    sessionID = (
      await client.session.create(
        {
          location: { directory: runtime.workspace },
          agent,
          model,
          title: `jbot-review ${spec.label}`,
          permissions,
        },
        control(spec.deadline),
      )
    ).id;
  }
  await client.session.environment(
    { sessionID, variables: sessionEnvironment() },
    control(spec.deadline),
  );
  rememberSession(client, sessionID, { label: spec.label, agent });
  registerSessionOptions(runtime, sessionID, spec);
  return sessionID;
}

const sessionOptionsByRuntime = new WeakMap<
  OpencodeRuntime,
  Record<string, Record<string, unknown>>
>();

/** The file the plugin re-reads per request; tmp+rename so a read never sees a partial map. */
export function registerSessionOptions(
  runtime: OpencodeRuntime,
  sessionID: string,
  spec: CreateSessionSpec,
): void {
  const options = providerModelOptions(
    spec.model,
    spec.modelOptions ?? sessionModelOptions(runtime.modelOptions, spec.model, spec.tier ?? 'main'),
  );
  const experiment = runtime.explorationExperiment;
  const label = experiment.readEvidence && experiment.readEvidencePhase !== 'all';
  if (!options && !label && !spec.reportFindings) return;
  const map = sessionOptionsByRuntime.get(runtime) ?? {};
  map[sessionID] = {
    ...options,
    ...(label ? { jbotSessionLabel: spec.label } : {}),
    ...(spec.reportFindings ? { jbotReportFindings: true } : {}),
  };
  sessionOptionsByRuntime.set(runtime, map);
  const tmp = `${runtime.sessionOptionsFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(map));
  renameSync(tmp, runtime.sessionOptionsFile);
}

async function latestAssistant(
  client: OpenCodeClient,
  sessionID: string,
): Promise<AssistantMessage | undefined> {
  const page = await client.message.list(
    { sessionID, type: 'assistant', order: 'desc', limit: 1 },
    control(),
  );
  return page.data?.[0] as unknown as AssistantMessage | undefined;
}

/** The turn's assistant messages, oldest first; `complete` is false when the page ended inside the turn. */
async function assistantsSince(
  client: OpenCodeClient,
  sessionID: string,
  previousID: string | undefined,
  startedAt: number,
): Promise<{ messages: AssistantMessage[]; complete: boolean }> {
  const limit = 200; // the server's cap (measured: a larger value is rejected)
  const page = await client.message.list(
    { sessionID, type: 'assistant', order: 'desc', limit },
    { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
  );
  const messages: AssistantMessage[] = [];
  const listed = (page.data ?? []) as unknown as AssistantMessage[];
  let complete = false;
  for (const message of listed) {
    // The previous turn's message may be gone (compaction); the turn's start bounds it too.
    if (message.id === previousID || message.time.created < startedAt) {
      complete = true;
      break;
    }
    messages.unshift(message);
  }
  // No boundary seen: a partial page still holds the whole session, a full one may not.
  return { messages, complete: complete || listed.length < limit };
}

function assistantText(message: AssistantMessage): string {
  return (message.content ?? [])
    .filter(
      (part): part is { type: 'text'; text: string } => part.type === 'text' && Boolean(part.text),
    )
    .map((part) => part.text)
    .join('\n\n')
    .trim();
}

export function recordAssistantTools(
  telemetry: ToolTelemetryAccumulator,
  session: string,
  messages: AssistantMessage[],
  options: {
    experiment?: ReturnType<typeof readExplorationStats>;
    stopReason?: TelemetryStopReason;
    supplied?: SuppliedContext;
    workspace: string;
  },
): void {
  for (const message of messages) {
    for (const part of message.content ?? []) {
      if (
        part.type !== 'tool' ||
        (part.state.status !== 'completed' && part.state.status !== 'error')
      ) {
        continue;
      }
      const toolClass = classifyReadonlyTool(
        TOOL_CLASS_ALIASES[part.name] ?? part.name,
        part.state.input,
      );
      const identity = toolIdentity(toolClass, part.state.input, options.workspace);
      const finish = telemetry.startTool({
        session,
        backend: 'opencode',
        capability: OPENCODE_TELEMETRY_CAPABILITY,
        toolClass,
        inputBytes: serializedBytes(part.state.input),
        ...(options.supplied
          ? {
              supplied: suppliedOverlap(
                options.workspace,
                part.name,
                part.state.input ?? {},
                options.supplied,
              ),
            }
          : {}),
        exactRequest: createHash('sha256')
          .update(JSON.stringify([part.name, part.state.input]))
          .digest('hex'),
        ...identity,
        ...(toolClass === 'diff-recovery'
          ? { diffScope: identity.identityKind === 'path' ? ('path' as const) : ('whole' as const) }
          : {}),
      });
      const output = part.state.status === 'completed' ? part.state.content : part.state.error;
      const outputBytes = serializedBytes(output);
      finish({
        success: part.state.status === 'completed',
        ...(toolClass === 'diff-recovery' && part.state.status === 'completed'
          ? { diffFileHeaders: countDiffFileHeaders(output) }
          : {}),
        ...(part.state.status === 'error' ? { failureClass: 'execution' as const } : {}),
        outputBytesBeforeCap: outputBytes,
        outputBytesAfterCap: outputBytes,
        resultIdentity: createHash('sha256')
          .update(JSON.stringify(output) ?? '')
          .digest('hex'),
        durationMs: Math.max((part.time.completed ?? part.time.created) - part.time.created, 0),
      });
    }
  }
  telemetry.finishSession({
    session,
    backend: 'opencode',
    capability: OPENCODE_TELEMETRY_CAPABILITY,
    budgetTier: 'observe-only',
    stopReason: options.stopReason ?? 'completed',
    ...(options.experiment ? { experiment: options.experiment } : {}),
    ...(options.supplied ? { suppliedTracked: true } : {}),
    ...(messages.length > 0 ? { turnCount: messages.length } : {}),
  });
}

async function interruptBestEffort(
  client: OpenCodeClient,
  sessionID: string,
  label: string,
  log: (msg: string) => void,
): Promise<void> {
  try {
    await client.session.interrupt(
      { sessionID },
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    log(`Interrupted ${label} session ${sessionID}.`);
  } catch (error) {
    log(
      `(failed to interrupt ${label} session ${sessionID}: ${
        error instanceof Error ? error.message : String(error)
      })`,
    );
  }
}

/** The client wraps an aborted fetch as ClientError("Transport") with the DOMException in `cause`. */
function isAbort(error: unknown): boolean {
  const names = [
    (error as { name?: string })?.name,
    (error as { cause?: { name?: string } })?.cause?.name,
  ];
  return names.some((name) => name === 'TimeoutError' || name === 'AbortError');
}

async function waitForTurn(
  client: OpenCodeClient,
  sessionID: string,
  previousID: string | undefined,
  spec: PromptSpec,
  timeoutMs: number,
): Promise<AssistantMessage> {
  const started = Date.now();
  const task = opencodeTask.getStore();
  const deadline = Math.min(started + timeoutMs, task?.deadline ?? Infinity);
  const slice = spec.waitSliceMs ?? WAIT_SLICE_MS;
  const timedOut = () =>
    new Error(
      `opencode ${spec.label} prompt did not finish within ${Math.round(timeoutMs / 1000)}s`,
    );
  const rateLimited = () => {
    const reason = rateLimitedSessions.get(client)?.get(sessionID);
    if (!reason) return;
    rateLimitedSessions.get(client)!.delete(sessionID);
    return new Error(`opencode ${spec.label} prompt stopped on a provider rate limit: ${reason}`);
  };
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    const sliceSignal = AbortSignal.timeout(Math.min(slice, remaining));
    try {
      await client.session.wait(
        { sessionID },
        { signal: task ? AbortSignal.any([task.signal, sliceSignal]) : sliceSignal },
      );
      break;
    } catch (error) {
      task?.signal.throwIfAborted();
      if (!isAbort(error)) throw error;
      const limited = rateLimited();
      if (limited) throw limited;
      if (remaining <= slice) throw timedOut();
      spec.log(
        `${spec.label} prompt still running (${Math.round((Date.now() - started) / 1000)}s)`,
      );
    }
  }
  const limited = rateLimited();
  if (limited) throw limited;
  for (let attempt = 0; ; attempt++) {
    const message = await latestAssistant(client, sessionID);
    if (message && message.id !== previousID && message.time.completed) return message;
    if (attempt >= SETTLE_POLL_LIMIT) {
      throw new Error(
        `opencode ${spec.label} prompt settled without a completed assistant message`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
  }
}

async function exportTranscript(
  runtime: OpencodeRuntime,
  sessionID: string,
  label: string,
  log: (msg: string) => void,
): Promise<void> {
  if (!runtime.transcriptDir) return;
  try {
    const transcript = await runtime.client.session.export(
      { sessionID, sanitize: true },
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    let body = JSON.stringify(transcript, null, 2);
    if (body.length > TRANSCRIPT_CAP_CHARS) {
      body =
        body.slice(0, TRANSCRIPT_CAP_CHARS) + `\n/* truncated at ${TRANSCRIPT_CAP_CHARS} chars */`;
    }
    mkdirSync(runtime.transcriptDir, { recursive: true });
    writeFileSync(join(runtime.transcriptDir, `${label}-${sessionID}.json`), body);
  } catch (error) {
    log(
      `(transcript export failed for ${label}: ${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** The evidence each turn started from and every call it made, for scripts/evidence-baseline.ts. */
function traceTurn(
  dir: string,
  turn: {
    label: string;
    sessionID: string;
    workspace: string;
    prompt: string;
    supplied?: SuppliedContext;
    messages: AssistantMessage[];
    complete: boolean;
  },
  log: (msg: string) => void,
): void {
  const { messages, supplied, ...rest } = turn;
  const calls = messages.flatMap((message) =>
    (message.content ?? []).flatMap((part) =>
      part.type === 'tool'
        ? [
            {
              name: part.name,
              toolClass: classifyReadonlyTool(
                TOOL_CLASS_ALIASES[part.name] ?? part.name,
                part.state.input,
              ),
              input: part.state.input ?? {},
              status: part.state.status,
              output: part.state.content ?? part.state.error,
            },
          ]
        : [],
    ),
  );
  const row: EvidenceTraceRow = {
    ...rest,
    supplied: supplied && {
      ranges: [...supplied.ranges],
      lines: [...supplied.lines],
      symbols: [...supplied.symbols],
      directories: [...supplied.directories],
    },
    calls,
  };
  try {
    // Unsanitized prompts and tool output: owner-only, including a file left by an earlier run.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(
      join(dir, 'evidence-trace.jsonl'),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fchmodSync(fd, 0o600);
      // appendFileSync on an fd loops until the whole row is written.
      appendFileSync(fd, `${JSON.stringify(row)}\n`);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    log(`(evidence trace failed for ${turn.label}: ${formatUnknown(error)})`);
  }
}

export async function promptInSession(
  runtime: OpencodeRuntime,
  sessionID: string,
  spec: PromptSpec,
): Promise<string> {
  const release = sessionSlots ? await sessionSlots.acquire() : undefined;
  try {
    return await promptHoldingSlot(runtime, sessionID, spec);
  } finally {
    release?.();
  }
}

export function reportedFindingRows(runtime: OpencodeRuntime, sessionID: string): unknown[] {
  const file = join(
    dirname(runtime.sessionOptionsFile),
    `reported-${createHash('sha256').update(sessionID).digest('hex')}.jsonl`,
  );
  // Recovery is best-effort: an unreadable journal or a partial last line from a page cut off
  // mid-append must not mask the page's own error.
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as unknown];
    } catch {
      return [];
    }
  });
}

function sessionExplorationStats(runtime: OpencodeRuntime, sessionID: string) {
  try {
    const file = join(
      dirname(runtime.sessionOptionsFile),
      `exploration-${createHash('sha256').update(sessionID).digest('hex')}.json`,
    );
    return readExplorationStats(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return undefined;
  }
}

async function promptHoldingSlot(
  runtime: OpencodeRuntime,
  sessionID: string,
  spec: PromptSpec,
): Promise<string> {
  const { client } = runtime;
  const { label, log } = spec;
  const abortLabel = spec.abortLabel ?? label;
  const task = opencodeTask.getStore();
  task?.signal.throwIfAborted();
  registerOpencodeSessionForAbort(client, abortLabel, sessionID);
  let attempted = false;
  let usage: PromptTokenUsage | undefined;
  try {
    const previous = await latestAssistant(client, sessionID);
    const initialExperiment = sessionExplorationStats(runtime, sessionID);
    const startedAt = Date.now();
    let recorded = false;
    const recordTurn = async (
      fallback: AssistantMessage[],
      stopReason: TelemetryStopReason = 'completed',
    ) => {
      if (recorded) return;
      recorded = true;
      // Usage spans the whole turn: V2 writes one assistant message per step.
      let turn = fallback;
      let complete = false;
      try {
        const since = await assistantsSince(client, sessionID, previous?.id, startedAt);
        if (since.messages.length > 0) turn = since.messages;
        complete = since.complete;
        if (!since.complete)
          log(`${label} turn listing incomplete; usage and tools are under-counted`);
      } catch (error) {
        log(`${label} turn listing failed; using available messages: ${formatUnknown(error)}`);
      }
      spec.onModelSteps?.(complete ? turn.length : undefined);
      if (runtime.onSourceRead && !label.includes('verification')) {
        for (const assistant of turn) {
          for (const part of assistant.content ?? []) {
            if (part.type === 'tool' && part.state.status === 'completed' && part.state.input)
              runtime.onSourceRead(part.name, part.state.input);
          }
        }
      }
      const supplied = runtime.suppliedContext?.(abortLabel);
      if (runtime.transcriptDir)
        traceTurn(
          runtime.transcriptDir,
          {
            label,
            sessionID,
            workspace: runtime.workspace,
            prompt: spec.text,
            supplied,
            messages: turn,
            complete,
          },
          log,
        );
      const telemetry = toolTelemetry.get(client);
      if (telemetry) {
        const current = sessionExplorationStats(runtime, sessionID);
        const experiment =
          current &&
          Object.fromEntries(
            Object.entries(current).map(([key, value]) => [
              key,
              value - (initialExperiment?.[key] ?? 0),
            ]),
          );
        recordAssistantTools(telemetry, label, turn, {
          experiment,
          stopReason,
          supplied,
          workspace: runtime.workspace,
        });
      }
      const turnUsage = sumUsage(turn);
      log(`${label} ${formatTokenUsage(turnUsage)}`);
      usage = extractPromptTokenUsage(turnUsage);
      const ms = generationMs(turn);
      if (usage && ms !== undefined) usage.generationMs = ms;
    };
    task?.signal.throwIfAborted();
    const timeoutMs = Math.min(
      spec.timeoutMs ?? PROMPT_TIMEOUT_MS,
      task?.deadline === undefined ? Infinity : task.deadline - Date.now(),
    );
    if (task && timeoutMs <= 0) throw new Error(`opencode ${label} timed out before dispatch`);
    log(`Calling ${label} prompt (${spec.model})`);
    attempted = true;
    // No caller-supplied message id: the earlier v2 attempt stalled with one (ROADMAP).
    try {
      spec.onDispatch?.(spec.text);
      await client.session.prompt({ sessionID, text: spec.text }, control());
      observeVerifierPacket(label, spec.model, spec.inheritedContext ? null : spec.text);
    } catch (error) {
      // The server may have accepted the prompt before the request failed.
      await interruptBestEffort(client, sessionID, label, log);
      await recordTurn([], 'failed');
      throw error;
    }

    const agent = sessionsByClient.get(client)?.get(sessionID)?.agent ?? MAIN_AGENT;
    // A wrap-up turn never wraps up again; closed-book stays in place so its tools stay denied.
    const canWrapUp =
      agent !== WRAPUP_AGENT &&
      !agent.startsWith(VERIFY_AGENT) &&
      !TOOL_LESS_AGENTS.has(agent) &&
      spec.text !== WRAP_UP_PROMPT;
    const reserve =
      canWrapUp && spec.outcome ? (spec.wrapUpReserveMs ?? wrapUpReserveMs(timeoutMs)) : 0;
    let requestWrapUp: ((budgetMs: number) => void) | undefined;
    const wrapUpDue = new Promise<number>((resolve) => {
      requestWrapUp = resolve;
    });
    const unregister = canWrapUp
      ? registerFinalizeTrigger(client, abortLabel, requestWrapUp!)
      : () => undefined;
    const reserveTimer =
      reserve > 0 ? setTimeout(() => requestWrapUp!(reserve), timeoutMs - reserve) : undefined;
    let message: AssistantMessage;
    try {
      const settled = await Promise.race([
        waitForTurn(client, sessionID, previous?.id, spec, timeoutMs).then((m) => ({ message: m })),
        wrapUpDue.then((budgetMs) => ({ budgetMs })),
      ]);
      if ('budgetMs' in settled) {
        const wrapUpDeadline = Date.now() + settled.budgetMs - WRAP_UP_MARGIN_MS;
        log(
          `${label} prompt cut off; wrapping up in-session within ${Math.round(settled.budgetMs / 1000)}s`,
        );
        if (spec.outcome) spec.outcome.wrappedUp = true;
        await interruptBestEffort(client, sessionID, label, log);
        await recordTurn([], 'aborted');
        const wrapUpAgent = agent === CLOSED_BOOK_AGENT ? agent : WRAPUP_AGENT;
        await client.session.switchAgent({ sessionID, agent: wrapUpAgent }, control());
        rememberSession(client, sessionID, { agent: wrapUpAgent });
        try {
          return await promptHoldingSlot(runtime, sessionID, {
            ...spec,
            text: WRAP_UP_PROMPT,
            label: `${label}-wrap-up`,
            timeoutMs: Math.max(0, wrapUpDeadline - Date.now()),
            abortLabel,
            outcome: undefined,
          });
        } finally {
          rememberSession(client, sessionID, { agent });
          await client.session
            .switchAgent({ sessionID, agent }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
            .catch(() => undefined);
        }
      }
      message = settled.message;
    } catch (error) {
      // A timed-out or failed wait leaves the session generating; stop it now.
      await interruptBestEffort(client, sessionID, label, log);
      await recordTurn([], task?.signal.aborted ? 'aborted' : 'failed');
      throw error;
    } finally {
      clearTimeout(reserveTimer);
      unregister();
    }

    await recordTurn([message], message.error ? 'failed' : 'completed');
    if (message.error) {
      throw new Error(`opencode ${label} prompt failed: ${formatUnknown(message.error)}`);
    }
    const text = assistantText(message);
    if (!text) {
      log(
        `${label} response contained no text part (types: ${(message.content ?? []).map((p) => p.type).join(', ')})`,
      );
    }
    await exportTranscript(runtime, sessionID, label, log);
    return text;
  } finally {
    unregisterOpencodeSessionForAbort(client, abortLabel, sessionID);
    if (attempted) {
      spec.onTokenUsage?.(
        { ...usage, promptBytes: Buffer.byteLength(spec.text, 'utf8') },
        spec.model,
        label,
      );
    }
  }
}

function sumUsage(messages: AssistantMessage[]): TokenUsageInfo {
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  let cost: number | undefined;
  let counted = false;
  for (const message of messages) {
    if (message.tokens) counted = true;
    tokens.input += message.tokens?.input ?? 0;
    tokens.output += message.tokens?.output ?? 0;
    tokens.reasoning += message.tokens?.reasoning ?? 0;
    tokens.cache.read += message.tokens?.cache?.read ?? 0;
    tokens.cache.write += message.tokens?.cache?.write ?? 0;
    if (typeof message.cost === 'number') cost = (cost ?? 0) + message.cost;
  }
  // No message reported tokens: leave usage unknown rather than record zeros.
  return { cost, tokens: counted ? tokens : undefined };
}

/**
 * Each token-reporting step's span up to its response end (`streamed`, else
 * `completed`) minus overlapping tool runs (merged); undefined while such a step
 * is unfinished or a finished tool lacks its start, so tool time never counts
 * as model time.
 */
export function generationMs(messages: AssistantMessage[]): number | undefined {
  if (messages.length === 0) return undefined;
  let total = 0;
  for (const { time, content, tokens } of messages) {
    if (!tokens) continue;
    const end = time.streamed ?? time.completed;
    if (end === undefined) return undefined;
    const runs: Array<[number, number]> = [];
    for (const part of content ?? []) {
      if (part.type !== 'tool') continue;
      if (part.time.ran === undefined) {
        if (part.time.completed === undefined) continue;
        return undefined;
      }
      const start = Math.max(time.created, part.time.ran);
      // Still running when the response ended: it ran until at least that end.
      const stop = Math.min(end, part.time.completed ?? end);
      if (stop > start) runs.push([start, stop]);
    }
    runs.sort((a, b) => a[0] - b[0]);
    let busy = 0;
    let covered = time.created;
    for (const [start, stop] of runs) {
      if (stop <= covered) continue;
      busy += stop - Math.max(start, covered);
      covered = stop;
    }
    total += end - time.created - busy;
  }
  return total;
}

function formatUnknown(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (
    value &&
    typeof value === 'object' &&
    'message' in value &&
    typeof (value as { message: unknown }).message === 'string'
  ) {
    return (value as { message: string }).message;
  }
  return JSON.stringify(value) ?? String(value);
}

export function agentForModel(
  singleShot: boolean,
  reviewerAgent = false,
  toolLess = false,
): string {
  if (singleShot) return PLAIN_AGENT;
  if (toolLess) return CLOSED_BOOK_AGENT;
  return reviewerAgent ? REVIEWER_AGENT : MAIN_AGENT;
}

/**
 * Grace-abandon abort registry (TASK-076): sessions register while a prompt
 * is in flight and leave on settle — aborting a finished session is a
 * server-side no-op, the set is cleared on the first abort, and the registry
 * dies with the client.
 */
const abortableSessionsByLabel = new WeakMap<object, Map<string, Set<string>>>();

export function registerOpencodeSessionForAbort(
  client: OpenCodeClient,
  label: string,
  sessionID: string,
): void {
  const byLabel = abortableSessionsByLabel.get(client) ?? new Map<string, Set<string>>();
  abortableSessionsByLabel.set(client, byLabel);
  const ids = byLabel.get(label) ?? new Set<string>();
  byLabel.set(label, ids);
  ids.add(sessionID);
}

const finalizeTriggersByLabel = new WeakMap<object, Map<string, Set<(budgetMs: number) => void>>>();

function registerFinalizeTrigger(
  client: OpenCodeClient,
  label: string,
  trigger: (budgetMs: number) => void,
): () => void {
  const byLabel = finalizeTriggersByLabel.get(client) ?? new Map<string, Set<typeof trigger>>();
  finalizeTriggersByLabel.set(client, byLabel);
  const triggers = byLabel.get(label) ?? new Set<typeof trigger>();
  byLabel.set(label, triggers);
  triggers.add(trigger);
  return () => triggers.delete(trigger);
}

/** Wraps up every in-flight prompt under label (the ReviewBackend.finalizeSessionsByLabel contract). */
export function finalizeOpencodeSessionsByLabel(
  client: OpenCodeClient,
  label: string,
  log: (msg: string) => void,
  budgetMs: number,
): number {
  const triggers = finalizeTriggersByLabel.get(client)?.get(label);
  if (!triggers || triggers.size === 0) return 0;
  const count = triggers.size;
  for (const trigger of triggers) trigger(budgetMs);
  triggers.clear();
  log(`Asked ${count} ${label} session(s) to wrap up within ${Math.round(budgetMs / 1000)}s.`);
  return count;
}

export function unregisterOpencodeSessionForAbort(
  client: OpenCodeClient,
  label: string,
  sessionID: string,
): void {
  abortableSessionsByLabel.get(client)?.get(label)?.delete(sessionID);
}

/**
 * Best-effort, fire-and-forget: used when the settle grace abandons a result.
 * Returns the signalled count (the ReviewBackend.abortSessionsByLabel contract).
 */
export function abortOpencodeSessionsByLabel(
  client: OpenCodeClient,
  label: string,
  log: (msg: string) => void,
): number {
  const ids = abortableSessionsByLabel.get(client)?.get(label);
  if (!ids || ids.size === 0) return 0;
  const count = ids.size;
  for (const sessionID of ids) void interruptBestEffort(client, sessionID, label, log);
  ids.clear();
  return count;
}

/** V2's tool events carry the call input but no tool name; its identifying string argument stands in. */
export function describeToolCall(props: Record<string, unknown>): string {
  const input = props.input as Record<string, unknown> | undefined;
  const strings = new Map(
    Object.entries(input ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  // Argument order is the model's: a grep can open with `include`, hiding its pattern.
  const key =
    ['pattern', 'command', 'filePath', 'path'].find((name) => strings.has(name)) ??
    strings.keys().next().value;
  if (key === undefined) return '?';
  const value = strings.get(key)!.replace(/\s+/g, ' ');
  return `${key}=${value.length > 120 ? `${value.slice(0, 120)}…` : value}`;
}

/**
 * Best effort: a broken stream is logged once (invariant 3). Its one effect on a
 * review is interrupting a turn stuck behind a provider rate limit.
 */
export function startProgressLogger(
  client: OpenCodeClient,
  log: (msg: string) => void,
): () => void {
  const controller = new AbortController();
  void (async () => {
    // Rate-limit fail-fast rides on this stream, so a dropped one is resubscribed.
    for (let backoffMs = 100; !controller.signal.aborted;) {
      let received = false;
      try {
        for await (const event of client.event.subscribe({ signal: controller.signal })) {
          received = true;
          // payload sits under `data` (measured)
          const raw = event as {
            type?: string;
            data?: Record<string, unknown>;
            sessionID?: string;
          };
          const props = (raw.data ?? raw) as Record<string, unknown>;
          const sessionID = (props.sessionID ?? raw.sessionID) as string | undefined;
          const label = sessionID ? sessionsByClient.get(client)?.get(sessionID)?.label : undefined;
          if (!label) continue;
          if (raw.type === 'session.tool.called') {
            log(`${label} tool: ${describeToolCall(props)}`);
          } else if (raw.type === 'session.execution.failed') {
            log(
              `${label} execution failed: ${formatUnknown(props.error ?? props.message ?? 'unknown')}`,
            );
          } else if (raw.type === 'session.retry.scheduled') {
            const retry = props as unknown as ProviderRetry;
            if (typeof retry.at !== 'number' || typeof retry.error?.message !== 'string') continue;
            const reason = rateLimitStall(retry, Date.now());
            log(
              `${label} provider retry ${retry.attempt}: ${retry.error.message}${reason ? '; not waiting it out' : ''}`,
            );
            if (reason) {
              const limited = rateLimitedSessions.get(client) ?? new Map<string, string>();
              rateLimitedSessions.set(client, limited.set(sessionID!, reason));
              void interruptBestEffort(client, sessionID!, label, log);
            }
          } else if (raw.type === 'permission.asked') {
            log(
              `${label} permission asked (denied by the jbot plugin): ${formatUnknown(props.action ?? props)}`,
            );
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          log(`(progress stream ended: ${error instanceof Error ? error.message : String(error)})`);
        }
      }
      // Only consecutive failures back off; a stream that delivered events starts over.
      if (received) backoffMs = 100;
      await sleep(backoffMs, undefined, { signal: controller.signal }).catch(() => undefined);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  })();
  return () => controller.abort();
}
