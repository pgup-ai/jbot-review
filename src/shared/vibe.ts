import { observeVerifierPacket } from './jev-verifier-shadow.ts';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseModelName, truncateForLog } from '@symma/protocol';
import { runCliProcess } from './cli-process.ts';
import {
  assembleAddressedPriorCommentsPrompt,
  assembleChangesSinceLastReviewPrompt,
  assembleFindingVerificationPrompt,
  assembleGuidelineCompliancePrompt,
  assembleReviewPrompt,
  buildJsonRepairFollowupPrompt,
  type VerifiableFinding,
} from './prompt.ts';
import {
  parseChangesSinceLastReviewSummary,
  parseFindingVerdicts,
  parseReview,
  type PromptTokenUsage,
  type TokenUsageRecorder,
} from './opencode.ts';
import { describeToolCall } from './opencode-session.ts';
import { defaultModelOptions, supportedModelOptions } from './config.ts';
import { safeDirectoryGitConfig } from './git.ts';
import { mistralBillingError } from './mistral-retry.ts';
import { IncompleteReviewError } from './types.ts';
import { splitKeyList } from './text.ts';
import { CLI_ENV_ALLOWLIST } from './shell-policy.ts';
import type { AddressedPriorComment, Finding, FindingVerdict, ReviewResult } from './types.ts';

const VIBE_PROMPT_TIMEOUT_MS = 20 * 60_000;
// Vibe's own --time-limit fires this early, so it can stop the turn and write its
// export before the runner's session budget aborts it at the same deadline.
const VIBE_WRAP_UP_MS = 20_000;
const VIBE_REPAIR_PROMPT_BUDGET_BYTES = 80_000;
const VIBE_REPAIR_RESPONSE_BUDGET_BYTES = 20_000;

// max_context_length from GET /v1/model-catalog?surface=vibe-code. Vibe may serve an id
// through any entry naming it as an alias, so each id takes the smallest such window.
export const VIBE_MODEL_LIMITS: Record<string, { contextTokens: number }> = {
  'deepseek-v4-1-flash-1017': { contextTokens: 1_048_576 },
  'mistral-large-4-0': { contextTokens: 1_048_576 },
  'mistral-medium-latest': { contextTokens: 262_144 },
  'zai-glm-5-3': { contextTokens: 1_048_576 },
  // Also an alias of the 262K zai-glm-5-3-flash-vibe-free SKU.
  'zai-glm-5-3-flash': { contextTokens: 262_144 },
  'zai-glm-5-3-flash-vibe-free': { contextTokens: 262_144 },
};

export const VIBE_PROVIDER_ID = 'vibe';
export const VIBE_CLI_BIN = 'vibe';
export const VIBE_TELEMETRY_CAPABILITY = 'opaque' as const;

export interface VibeRuntime {
  /** Run-scoped dir holding one fresh VIBE_HOME per spawn. */
  parent: string;
  /** Each drawn model's own pick: plans gate Vibe models, so roles may need different keys. */
  apiKeyFor(model: string): string;
  rejectKey?(model: string, key: string): string | undefined;
}

export function isVibeProvider(providerID: string): boolean {
  return providerID === VIBE_PROVIDER_ID;
}

/** Vibe takes one key: the runner's allowance pick, or a raw list's first. */
export function firstVibeKey(credential: string): string {
  const [key] = splitKeyList(credential);
  if (!key)
    throw new Error('Missing Mistral API key for vibe. Set mistral-api-key/MISTRAL_API_KEY.');
  return key;
}

export function buildVibeCliArgs(input: {
  model: string;
  modelOptions?: Record<string, unknown>;
  promptFile: string;
  outputDir: string;
  timeLimitSeconds: number;
}): string[] {
  const { modelID } = parseModelName(input.model);
  return [
    '--prompt-file',
    input.promptFile,
    '--model',
    modelID,
    '--thinking',
    // The session's own effort, else the model default; a pinned model holds its tier.
    String(
      supportedModelOptions(
        VIBE_PROVIDER_ID,
        modelID,
        input.modelOptions ?? defaultModelOptions(VIBE_PROVIDER_ID, modelID),
      )?.reasoningEffort ?? 'low',
    ),
    // Vibe has no read-only mode and searches through bash: the smallest set that can explore.
    '--auto-approve',
    '--enabled-tools',
    'bash',
    '--enabled-tools',
    'read_file',
    '--output',
    'streaming',
    '--output-dir',
    input.outputDir,
    '--time-limit',
    String(input.timeLimitSeconds),
  ];
}

/** Vibe stopped at its own time limit; `text` is what it streamed before the deadline. */
export class VibeTimeLimitError extends Error {
  constructor(
    message: string,
    readonly text: string,
  ) {
    super(message);
  }
}

/**
 * The error for a non-zero exit. Exit 3 means Vibe stopped without finishing and
 * export.json names why; only a deadline is a timeout, and it keeps the streamed
 * text so a review page can post what it recovered.
 */
export function vibeExitError(
  label: string,
  exitCode: number | null,
  outcome: unknown,
  output: string,
  text: string,
): Error {
  if (exitCode === 3 && outcome === 'deadline')
    return new VibeTimeLimitError(`vibe ${label} timed out at its time limit`, text);
  const why = typeof outcome === 'string' ? ` (${outcome})` : '';
  // Read from the full output: a long traceback can push the status past the truncation.
  const status = /'raw_status_code': (402|5\d\d)\b/.exec(output)?.[1];
  const upstream = status ? ` (upstream ${status})` : '';
  return new Error(
    `vibe ${label} exited ${exitCode}${why}${upstream}: ${truncateForLog(output, 1000)}`,
  );
}

export function vibeEnv(home: string, apiKey: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CLI_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  // A fresh VIBE_HOME has no trusted folders, so Vibe ignores the checkout's
  // .vibe/, .agents/ and AGENTS.md (it says so on stderr).
  env.HOME = home;
  env.VIBE_HOME = join(home, '.vibe');
  env.MISTRAL_API_KEY = apiKey;
  // Without this, a read like `git status` refreshes the shared index.
  env.GIT_OPTIONAL_LOCKS = '0';
  // Vibe otherwise leaves processes the model started running after a successful run.
  env.VIBE_HEADLESS_KEEP_PROCESSES = 'false';
  return env;
}

export function parseVibeStream(stdout: string): string {
  let text = '';
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const { type, role, content } = entry as { type?: unknown; role?: unknown; content?: unknown };
    if (type !== 'message' || role !== 'assistant' || !Array.isArray(content)) continue;
    // The final assistant message is the answer even without text: a tool-only last
    // turn must surface as no final message, not as an earlier turn's prose.
    text = content
      .filter(
        (part): part is { type: 'text'; text: string } =>
          part?.type === 'text' && typeof part.text === 'string',
      )
      .map((part) => part.text)
      .join('');
  }
  return text.trim();
}

/**
 * Live progress of one Vibe session. Vibe streams an entry only once it completes, so
 * tool lines name finished calls; the heartbeat covers a long or hung model step or
 * tool, which streams nothing until it ends.
 */
export function vibeProgress(
  label: string,
  log: (msg: string) => void,
  startedAt = Date.now(),
): {
  feed: (chunk: string, now?: number) => void;
  heartbeat: (now?: number) => void;
  toolCalls: () => number;
} {
  const seen = new Set<unknown>();
  let pending = '';
  let lastEntryAt = startedAt;
  return {
    feed(chunk, now = Date.now()) {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        try {
          const { type, id, detail } = JSON.parse(line) as {
            type?: unknown;
            id?: unknown;
            detail?: { input?: unknown };
          };
          lastEntryAt = now;
          if (type !== 'effect' || seen.has(id)) continue;
          seen.add(id);
          log(`${label} tool done: ${describeToolCall({ input: detail?.input })}`);
        } catch {
          // Non-JSON lines carry no entry.
        }
      }
    },
    heartbeat(now = Date.now()) {
      const s = (ms: number) => Math.round(ms / 1000);
      log(
        `${label} vibe progress: ${JSON.stringify({ elapsedS: s(now - startedAt), toolCalls: seen.size, sinceLastEntryS: s(now - lastEntryAt) })}`,
      );
    },
    toolCalls: () => seen.size,
  };
}

/**
 * Model time of one run, for decode TPS: everything after the prompt except tool
 * execution. A model step runs until a tool call starts or a message completes, so
 * only effect (tool) spans are excluded; a message's own span is generation.
 */
export function vibeGenerationMs(stdout: string): number | undefined {
  const entries = stdout.split('\n').flatMap((line) => {
    try {
      const { createdAt, updatedAt, type, role } = (JSON.parse(line) ?? {}) as Record<
        string,
        unknown
      >;
      return typeof createdAt === 'number' && typeof updatedAt === 'number'
        ? [
            {
              prompt: type === 'message' && role === 'user',
              tool: type === 'effect',
              createdAt,
              updatedAt,
            },
          ]
        : [];
    } catch {
      return [];
    }
  });
  const prompt = entries.find((entry) => entry.prompt);
  if (!prompt) return undefined;
  let cursor = prompt.createdAt;
  let ms = 0;
  for (const entry of entries
    .filter((entry) => entry !== prompt && entry.createdAt >= prompt.createdAt)
    .sort((a, b) => a.createdAt - b.createdAt)) {
    const modelEnd = entry.tool ? entry.createdAt : entry.updatedAt;
    if (modelEnd > cursor) ms += modelEnd - cursor;
    cursor = Math.max(cursor, entry.updatedAt);
  }
  return ms > 0 ? ms : undefined;
}

/**
 * Wall time and usage of each model call, from Vibe's session journal. Vibe records
 * no first-token time, so a call's ms holds queueing, prefill, decode and the SDK's own
 * retries; set against its context and output tokens, that separates slow decode from
 * waiting on a large context or an upstream retry. Vibe drops journal segments older
 * than its latest snapshot, so `complete` is false once the first record is gone.
 */
export function vibeCallTimings(journal: string): {
  complete: boolean;
  calls: { ms: number; context: number; cached: number; output: number }[];
} {
  type Record = {
    type?: string;
    sequence?: number;
    payload?: {
      kind?: string;
      action_id?: string;
      input?: { determinism?: { time_unix_ms?: number } };
      result?: { type?: string; result?: { usage?: { [key: string]: number } } };
    };
  };
  const calls: { ms: number; context: number; cached: number; output: number }[] = [];
  const started = new Map<string, number>();
  let now: number | undefined;
  let finished: { start: number; usage: { [key: string]: number } } | undefined;
  let first: number | undefined;
  for (const line of journal.split('\n')) {
    let record: Record;
    try {
      record = JSON.parse(line) as Record;
    } catch {
      continue;
    }
    const { type, payload } = record;
    first ??= record.sequence;
    // The core input after a call's result carries the time the call returned.
    const time = payload?.input?.determinism?.time_unix_ms;
    if (type === 'core_input' && typeof time === 'number') {
      if (finished) {
        const { usage } = finished;
        calls.push({
          ms: time - finished.start,
          context: usage.input_tokens ?? 0,
          cached: usage.cached_input_tokens ?? 0,
          // Reasoning is a breakdown of output_tokens, not an addition to it.
          output: usage.output_tokens ?? 0,
        });
        finished = undefined;
      }
      now = time;
    } else if (type === 'action_intent' && payload?.kind === 'completion' && payload.action_id) {
      if (now !== undefined) started.set(payload.action_id, now);
    } else if (type === 'action_result' && payload?.action_id) {
      const start = started.get(payload.action_id);
      if (start !== undefined) finished = { start, usage: payload.result?.result?.usage ?? {} };
    }
  }
  return { complete: first === 1, calls };
}

export function vibeExportUsage(raw: string): PromptTokenUsage | undefined {
  const usage = (JSON.parse(raw) as { usage?: Record<string, unknown> }).usage;
  if (!usage) return undefined;
  const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
  const cached = num(usage.cached_input_tokens);
  return {
    input: Math.max(0, num(usage.input_tokens) - cached),
    output: num(usage.output_tokens),
    reasoning: 0,
    cacheRead: cached,
    cacheWrite: 0,
  };
}

// Vibe installs its bundled plugins read-only, so plain rm fails on them.
export function removeVibeHome(path: string): void {
  const makeWritable = (dir: string): void => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(join(dir, entry.name));
    }
  };
  try {
    makeWritable(path);
  } catch {
    // Best effort: rmSync below reports anything that still cannot go.
  }
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

type VibeOptions = {
  /** This session's model options (compliance and verification set their own). */
  modelOptions?: Record<string, unknown>;
  timeoutMs?: number;
  deadlineAt?: number;
  skipUpstreamRetry?: boolean;
  onTokenUsage?: TokenUsageRecorder;
  onToolCalls?: (count: number) => void;
  runtime: VibeRuntime;
};

/** One absolute deadline for a call and its retry or repair, so neither restarts the allowance. */
function withDeadline<T extends VibeOptions>(options: T): T & { deadlineAt: number } {
  return {
    ...options,
    deadlineAt: Math.min(
      options.deadlineAt ?? Infinity,
      Date.now() + (options.timeoutMs ?? VIBE_PROMPT_TIMEOUT_MS),
    ),
  };
}

export async function runVibeReview(
  workspace: string,
  model: string,
  prContext: string,
  guidelines: string,
  log: (msg: string) => void,
  unbounded: VibeOptions & {
    lensAddendum?: string;
    contextFirst?: boolean;
    contextPack?: boolean;
    evidenceQuotes?: boolean;
    embeddedFirstPrompt?: boolean;
    label?: string;
  },
): Promise<ReviewResult> {
  let toolCalls = 0;
  const options = {
    ...withDeadline(unbounded),
    onToolCalls: (count: number) => {
      toolCalls += count;
    },
  };
  const label = options.label ?? 'review';
  const prompt = assembleReviewPrompt(
    prContext,
    guidelines,
    options.lensAddendum ?? '',
    options.evidenceQuotes ?? false,
    options.embeddedFirstPrompt ?? false,
    { contextFirst: options.contextFirst, contextPack: options.contextPack },
  );
  log(`Prompt assembled (${label}, vibe): ${prompt.length} chars, guidelines=${!!guidelines}`);
  // A page cut off at Vibe's time limit returns what it streamed as a partial
  // result, which the runner posts under a coverage notice.
  const cutOff = (error: unknown, attempt: string): ReviewResult => {
    if (!(error instanceof VibeTimeLimitError)) throw error;
    log(`${attempt} reached Vibe's time limit; keeping what it streamed.`);
    return { ...parseReview(error.text, attempt, log), partial: true };
  };
  let raw: string;
  try {
    raw = await runVibePrompt(workspace, model, prompt, label, log, options);
  } catch (error) {
    return cutOff(error, label);
  }
  let result: ReviewResult;
  try {
    result = parseReview(raw, label, log, { strict: true });
  } catch (error) {
    const repaired = await repairVibeJson(
      workspace,
      model,
      prompt,
      raw,
      error,
      label,
      log,
      options,
    ).catch((repairError: unknown) => cutOff(repairError, `${label}-repair`));
    if (typeof repaired !== 'string') return repaired;
    result = parseReview(repaired, `${label}-repair`, log, { strict: true });
  }
  // DeepSeek sometimes answers a main page at once with nothing; the shard retry asks again.
  if (!options.lensAddendum && !toolCalls && !result.summary.trim() && !result.findings.length)
    throw new Error(`vibe ${label} returned an empty review without using a tool`);
  return result;
}

/** Vibe has no session to continue, so the repair is a fresh prompt quoting the bad reply. */
function repairVibeJson(
  workspace: string,
  model: string,
  prompt: string,
  raw: string,
  error: unknown,
  label: string,
  log: (msg: string) => void,
  options: VibeOptions,
): Promise<string> {
  const message = error instanceof Error ? error.message : String(error);
  log(`${label} response unparseable; sending one JSON repair prompt via vibe: ${message}`);
  return runVibePrompt(
    workspace,
    model,
    buildJsonRepairFollowupPrompt({
      originalPrompt: prompt,
      invalidResponse: raw,
      parseError: message,
      promptBudgetBytes: VIBE_REPAIR_PROMPT_BUDGET_BYTES,
      responseBudgetBytes: VIBE_REPAIR_RESPONSE_BUDGET_BYTES,
    }),
    `${label}-repair`,
    log,
    options,
  );
}

export async function runVibeAddressedPriorCommentsCheck(
  workspace: string,
  model: string,
  prContext: string,
  log: (msg: string) => void,
  options: VibeOptions,
): Promise<AddressedPriorComment[]> {
  const label = 'addressed-prior-comments';
  const raw = await runVibePrompt(
    workspace,
    model,
    assembleAddressedPriorCommentsPrompt(prContext),
    label,
    log,
    options,
  );
  return parseReview(raw, label, log, { strict: true, field: 'addressedPriorComments' })
    .addressedPriorComments;
}

export async function runVibeGuidelineComplianceCheck(
  workspace: string,
  model: string,
  prContext: string,
  guidelines: string,
  log: (msg: string) => void,
  unbounded: VibeOptions,
): Promise<Finding[]> {
  const label = 'guideline-compliance';
  const options = withDeadline(unbounded);
  const prompt = assembleGuidelineCompliancePrompt(prContext, guidelines);
  // The guideline pass keeps findings only from an IncompleteReviewError.
  const cutOff = (error: unknown, attempt: string): never => {
    if (!(error instanceof VibeTimeLimitError)) throw error;
    throw new IncompleteReviewError(error.message, parseReview(error.text, attempt, log).findings);
  };
  const raw = await runVibePrompt(workspace, model, prompt, label, log, options).catch((error) =>
    cutOff(error, label),
  );
  try {
    return parseReview(raw, label, log, { strict: true, field: 'findings' }).findings;
  } catch (error) {
    const attempt = `${label}-repair`;
    const repaired = await repairVibeJson(
      workspace,
      model,
      prompt,
      raw,
      error,
      label,
      log,
      options,
    ).catch((repairError) => cutOff(repairError, attempt));
    const { findings } = parseReview(repaired, attempt, log, { strict: true, field: 'findings' });
    // The repair saw only the head of a longer reply, so findings past it may be missing.
    if (Buffer.byteLength(raw) > VIBE_REPAIR_RESPONSE_BUDGET_BYTES)
      throw new IncompleteReviewError(`${label} reply exceeded the repair budget`, findings);
    return findings;
  }
}

export async function runVibeChangesSinceLastReview(
  workspace: string,
  model: string,
  deltaContext: string,
  log: (msg: string) => void,
  options: VibeOptions,
): Promise<string> {
  const label = 'changes-since-last-review';
  const raw = await runVibePrompt(
    workspace,
    model,
    assembleChangesSinceLastReviewPrompt(deltaContext),
    label,
    log,
    options,
  );
  return parseChangesSinceLastReviewSummary(raw, label, log);
}

export async function runVibeFindingVerification(
  workspace: string,
  model: string,
  prContext: string,
  findings: VerifiableFinding[],
  log: (msg: string) => void,
  unbounded: VibeOptions,
  proof = false,
): Promise<FindingVerdict[] | undefined> {
  const options = withDeadline(unbounded);
  const prompt = assembleFindingVerificationPrompt(prContext, findings, false, proof);
  const raw = await runVibePrompt(workspace, model, prompt, 'finding-verification', log, options);
  try {
    return parseFindingVerdicts(raw, findings.length, log, { strict: true });
  } catch (error) {
    const label = 'finding-verification';
    const repaired = await repairVibeJson(
      workspace,
      model,
      prompt,
      raw,
      error,
      label,
      log,
      options,
    );
    return parseFindingVerdicts(repaired, findings.length, log);
  }
}

async function runVibePrompt(
  workspace: string,
  model: string,
  prompt: string,
  label: string,
  log: (msg: string) => void,
  unbounded: VibeOptions,
): Promise<string> {
  const options = withDeadline(unbounded);
  let retriedTransient = false;
  for (;;) {
    const key = options.runtime.apiKeyFor(model);
    if (Date.now() >= options.deadlineAt) throw new VibeTimeLimitError('Vibe prompt timed out', '');
    try {
      return await spawnVibePrompt(workspace, model, prompt, label, log, options, key);
    } catch (error) {
      if (mistralBillingError(error)) {
        if (!options.runtime.rejectKey?.(model, key)) throw error;
        continue;
      }
      const transient = options.skipUpstreamRetry
        ? /\bUnknown model: /
        : /\bUnknown model: |\(upstream 5\d\d\)/;
      if (retriedTransient || !(error instanceof Error) || !transient.test(error.message))
        throw error;
      retriedTransient = true;
      log(`${label}: Vibe failed transiently on ${model}; retrying once.`);
    }
  }
}

async function spawnVibePrompt(
  workspace: string,
  model: string,
  prompt: string,
  label: string,
  log: (msg: string) => void,
  options: VibeOptions,
  key: string,
): Promise<string> {
  // The runner's session budget ends at the earlier of the timeout and the run deadline.
  const budgetMs = Math.min(
    options.timeoutMs ?? VIBE_PROMPT_TIMEOUT_MS,
    (options.deadlineAt ?? Infinity) - Date.now(),
  );
  // One VIBE_HOME per spawn under the run dir, which the runner removes.
  const home = mkdtempSync(join(options.runtime.parent, 'session-'));
  const promptFile = join(home, 'prompt.md');
  const outputDir = join(home, 'out');
  writeFileSync(promptFile, prompt, { mode: 0o600 });
  writeFileSync(join(home, '.gitconfig'), safeDirectoryGitConfig(workspace), { mode: 0o600 });
  log(`Calling ${label} prompt (agent=vibe-cli, model=${model})`);
  const progress = vibeProgress(label, log);
  const heartbeat = setInterval(() => progress.heartbeat(), 60_000);
  heartbeat.unref();
  let result: Awaited<ReturnType<typeof runCliProcess>>;
  try {
    // Under the backend's process scope, so an aborted session kills Vibe's process group.
    result = await runCliProcess(
      VIBE_CLI_BIN,
      buildVibeCliArgs({
        model,
        modelOptions: options.modelOptions,
        promptFile,
        outputDir,
        timeLimitSeconds: Math.max(1, Math.ceil((budgetMs - VIBE_WRAP_UP_MS) / 1000)),
      }),
      {
        cwd: workspace,
        env: vibeEnv(home, key),
        timeoutMs: Math.max(1, budgetMs),
        timeoutMessage: `vibe ${label} prompt timed out after ${Math.round(budgetMs / 1000)}s (model=${model})`,
        onStdout: (chunk) => progress.feed(chunk),
      },
    );
  } finally {
    // runCliProcess can throw before returning its promise.
    clearInterval(heartbeat);
  }
  let outcome: unknown;
  try {
    const exported = readFileSync(join(outputDir, 'export.json'), 'utf8');
    const { outcome: ended, error } = JSON.parse(exported) as {
      outcome?: unknown;
      error?: { code?: unknown } | null;
    };
    // Vibe prints only the billing service's own sentence, whose wording changes; the code does not.
    outcome = error?.code && ended !== 'deadline' ? `${ended}: ${error.code}` : ended;
    const usage = vibeExportUsage(exported);
    const generationMs = vibeGenerationMs(result.stdout);
    if (usage)
      options.onTokenUsage?.(generationMs ? { ...usage, generationMs } : usage, model, label);
  } catch {
    // A run killed before Vibe wrote its export reports no usage.
  }
  try {
    const journalDir = join(outputDir, 'session', 'journal');
    const journal = readdirSync(journalDir)
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .map((name) => readFileSync(join(journalDir, name), 'utf8'))
      .join('\n');
    log(`${label} vibe timing: ${JSON.stringify(vibeCallTimings(journal))}`);
  } catch {
    // No journal: Vibe stopped before its first model call.
  }
  const text = parseVibeStream(result.stdout);
  // stdout streams model and tool content that can quote billing errors.
  if (result.exitCode !== 0)
    throw vibeExitError(label, result.exitCode, outcome, result.stderr || 'no stderr', text);
  log(`${label} prompt complete via vibe: ${text.length} chars`);
  if (!text) {
    throw new Error(
      `vibe ${label} produced no final message; stderr: ${truncateForLog(result.stderr, 1000)}`,
    );
  }
  observeVerifierPacket(label, model, prompt);
  options.onToolCalls?.(progress.toolCalls());
  return text;
}
