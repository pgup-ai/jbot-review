import { observeVerifierPacket } from './jev-verifier-shadow.ts';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseModelName, spawnWithTimeout, truncateForLog } from '@symma/protocol';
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
import { CLI_ENV_ALLOWLIST } from './shell-policy.ts';
import type { AddressedPriorComment, Finding, FindingVerdict, ReviewResult } from './types.ts';

// Mistral Vibe CLI (`vibe -p`). Runs bill the account's Vibe allowance, not the
// API one, even with a workspace API key (measured 2026-11-28).
const VIBE_PROMPT_TIMEOUT_MS = 20 * 60_000;
// Vibe's own --time-limit stops the turn cleanly; the kill timer is the backstop.
const VIBE_KILL_GRACE_MS = 30_000;
const VIBE_REPAIR_PROMPT_BUDGET_BYTES = 80_000;
const VIBE_REPAIR_RESPONSE_BUDGET_BYTES = 20_000;

export const VIBE_PROVIDER_ID = 'vibe';
export const VIBE_CLI_BIN = 'vibe';
export const VIBE_TELEMETRY_CAPABILITY = 'opaque' as const;

export interface VibeRuntime {
  /** Run-scoped dir holding one fresh VIBE_HOME per spawn. */
  parent: string;
  apiKey: string;
}

export function isVibeProvider(providerID: string): boolean {
  return providerID === VIBE_PROVIDER_ID;
}

/** MISTRAL_API_KEY may be a comma-separated pool; Vibe takes one key. */
export function firstVibeKey(credential: string): string {
  const key = credential
    .split(',')
    .map((value) => value.trim())
    .find(Boolean);
  if (!key)
    throw new Error('Missing Mistral API key for vibe. Set mistral-api-key/MISTRAL_API_KEY.');
  return key;
}

export function buildVibeCliArgs(input: {
  model: string;
  promptFile: string;
  outputDir: string;
  timeLimitSeconds: number;
}): string[] {
  return [
    '--prompt-file',
    input.promptFile,
    '--model',
    parseModelName(input.model).modelID,
    '--thinking',
    'low',
    // Experiment: tools run unattended. Vibe has no read-only mode, and its search
    // goes through bash, so bash + read_file is the smallest set that can explore.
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
  return env;
}

/** The answer is the last assistant message in `--output streaming` NDJSON. */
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
    const parts = content
      .filter(
        (part): part is { type: 'text'; text: string } =>
          part?.type === 'text' && typeof part.text === 'string',
      )
      .map((part) => part.text);
    if (parts.length) text = parts.join('');
  }
  return text.trim();
}

export function vibeExportUsage(raw: string): PromptTokenUsage | undefined {
  let usage: Record<string, unknown> | undefined;
  try {
    usage = (JSON.parse(raw) as { usage?: Record<string, unknown> }).usage;
  } catch {
    return undefined;
  }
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
function removeVibeHome(path: string): void {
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

type VibeOptions = { timeoutMs?: number; onTokenUsage?: TokenUsageRecorder; runtime?: VibeRuntime };

export async function runVibeReview(
  workspace: string,
  model: string,
  prContext: string,
  guidelines: string,
  log: (msg: string) => void,
  options: VibeOptions & {
    lensAddendum?: string;
    contextFirst?: boolean;
    contextPack?: boolean;
    evidenceQuotes?: boolean;
    embeddedFirstPrompt?: boolean;
    label?: string;
  } = {},
): Promise<ReviewResult> {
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
  const raw = await runVibePrompt(workspace, model, prompt, label, log, options);
  try {
    return parseReview(raw, label, log, { strict: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`${label} response unparseable; sending one JSON repair prompt via vibe: ${message}`);
    const repaired = await runVibePrompt(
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
    return parseReview(repaired, `${label}-repair`, log, { strict: true });
  }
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
  return parseReview(raw, label, log).addressedPriorComments;
}

export async function runVibeGuidelineComplianceCheck(
  workspace: string,
  model: string,
  prContext: string,
  guidelines: string,
  log: (msg: string) => void,
  options: VibeOptions,
): Promise<Finding[]> {
  const label = 'guideline-compliance';
  const prompt = assembleGuidelineCompliancePrompt(prContext, guidelines);
  const raw = await runVibePrompt(workspace, model, prompt, label, log, options);
  return parseReview(raw, label, log).findings;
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
  options: VibeOptions,
  proof = false,
): Promise<FindingVerdict[] | undefined> {
  const prompt = assembleFindingVerificationPrompt(prContext, findings, false, proof);
  const raw = await runVibePrompt(workspace, model, prompt, 'finding-verification', log, options);
  return parseFindingVerdicts(raw, findings.length, log);
}

async function runVibePrompt(
  workspace: string,
  model: string,
  prompt: string,
  label: string,
  log: (msg: string) => void,
  options: VibeOptions,
): Promise<string> {
  const runtime = options.runtime;
  if (!runtime) throw new Error('Missing vibe runtime. A run dir and API key are required.');
  const timeoutMs = options.timeoutMs ?? VIBE_PROMPT_TIMEOUT_MS;
  const home = mkdtempSync(join(runtime.parent, 'session-'));
  const promptFile = join(home, 'prompt.md');
  const outputDir = join(home, 'out');
  writeFileSync(promptFile, prompt, { mode: 0o600 });
  log(`Calling ${label} prompt (agent=vibe-cli, model=${model})`);
  let result;
  let usage: PromptTokenUsage | undefined;
  try {
    result = await spawnWithTimeout(
      VIBE_CLI_BIN,
      buildVibeCliArgs({
        model,
        promptFile,
        outputDir,
        timeLimitSeconds: Math.max(30, Math.floor(timeoutMs / 1000)),
      }),
      {
        cwd: workspace,
        env: vibeEnv(home, runtime.apiKey),
        timeoutMs: timeoutMs + VIBE_KILL_GRACE_MS,
        timeoutMessage: `vibe ${label} prompt timed out after ${Math.round(timeoutMs / 1000)}s (model=${model})`,
      },
    );
    try {
      usage = vibeExportUsage(readFileSync(join(outputDir, 'export.json'), 'utf8'));
    } catch {
      // A run killed before Vibe wrote its export reports no usage.
    }
  } finally {
    try {
      removeVibeHome(home);
    } catch (error) {
      // Never let teardown replace the error being unwound.
      log(`vibe ${label}: session home teardown failed: ${String(error)}`);
    }
  }
  if (usage)
    options.onTokenUsage?.({ ...usage, promptBytes: Buffer.byteLength(prompt) }, model, label);
  if (result.exitCode !== 0) {
    throw new Error(
      `vibe ${label} exited ${result.exitCode}: ${truncateForLog(result.stderr || result.stdout, 1000)}`,
    );
  }
  const text = parseVibeStream(result.stdout);
  log(`${label} prompt complete via vibe: ${text.length} chars`);
  if (!text) {
    throw new Error(
      `vibe ${label} produced no final message; stderr: ${truncateForLog(result.stderr, 1000)}`,
    );
  }
  observeVerifierPacket(label, model, prompt);
  return text;
}
