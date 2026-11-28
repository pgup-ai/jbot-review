import { formatShortDuration, isFiniteNumber, isNonArrayRecord, percentLabel } from './text.ts';

// Undocumented, read by Mistral's own Vibe CLI with a standard key; drift reads as "no usage".
const MISTRAL_BUDGET_URL = 'https://api.mistral.ai/v1/billing/budget';
const MISTRAL_USAGE_TIMEOUT_MS = 4_000;

/** The plan's included API allowance; `vibe_budget` is the separate Vibe & Studio one. */
export interface MistralApiBudget {
  usedPercent: number;
  limitUsd: number;
  resetAtMs?: number;
  /** Past the allowance, pay-as-you-go bills on instead of refusing requests. */
  payg: boolean;
}

export function parseMistralBudget(payload: unknown): MistralApiBudget | undefined {
  if (!isNonArrayRecord(payload) || !isNonArrayRecord(payload.api_budget)) return undefined;
  const { usage_percentage, initial_budget, reset_at, payg_enabled } = payload.api_budget;
  if (!isFiniteNumber(usage_percentage) || usage_percentage < 0) return undefined;
  if (!isFiniteNumber(initial_budget) || initial_budget <= 0) return undefined;
  const resetAtMs = typeof reset_at === 'string' ? Date.parse(reset_at) : undefined;
  return {
    usedPercent: usage_percentage,
    limitUsd: initial_budget,
    ...(resetAtMs !== undefined && Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
    payg: payg_enabled === true,
  };
}

function leftUsd(budget: MistralApiBudget): number {
  return Math.max(0, budget.limitUsd * (1 - budget.usedPercent / 100));
}

function formatBudget(budget: MistralApiBudget, now: number): string {
  const resets =
    budget.resetAtMs !== undefined && budget.resetAtMs > now
      ? `, resets in ${formatShortDuration(budget.resetAtMs - now)}`
      : '';
  return (
    `API allowance ${percentLabel(budget.usedPercent, 100)} used ` +
    `($${leftUsd(budget).toFixed(2)} of $${budget.limitUsd} left${resets}), ` +
    `pay-as-you-go ${budget.payg ? 'on' : 'off'}`
  );
}

async function fetchMistralBudget(key: string): Promise<MistralApiBudget | undefined> {
  try {
    const response = await fetch(MISTRAL_BUDGET_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(MISTRAL_USAGE_TIMEOUT_MS),
    });
    return response.ok ? parseMistralBudget(await response.json()) : undefined;
  } catch {
    return undefined;
  }
}

interface MistralKeyProbe {
  key: string;
  budget?: MistralApiBudget;
}

/**
 * The key with the most included API allowance left wins. A spent allowance
 * refuses requests unless pay-as-you-go bills on, so such a key is picked only
 * when nothing else is left.
 */
export function pickMistralApiKey(
  probes: readonly MistralKeyProbe[],
  now: number,
): { key: string; reason: string } {
  const reachable = probes.filter(
    (probe): probe is Required<MistralKeyProbe> => probe.budget !== undefined,
  );
  if (reachable.length === 0) {
    return { key: probes[0].key, reason: `usage unavailable; using first of ${probes.length}` };
  }
  const open = reachable.filter((probe) => leftUsd(probe.budget) > 0);
  const payg = reachable.filter((probe) => probe.budget.payg);
  const pool = open.length > 0 ? open : payg.length > 0 ? payg : reachable;
  const best = pool.reduce((a, b) => (leftUsd(b.budget) > leftUsd(a.budget) ? b : a));
  const prefix = open.length === 0 ? `all ${reachable.length} allowances spent; ` : '';
  return {
    key: best.key,
    reason:
      `${prefix}picked ${probes.indexOf(best) + 1}/${probes.length} ` +
      `(…${best.key.slice(-4)}, ${formatBudget(best.budget, now)})`,
  };
}

async function selectMistralApiKey(
  providerID: string,
  rawValue: string,
  log: (msg: string) => void,
): Promise<string> {
  if (providerID !== 'mistral') return rawValue;
  const keys = rawValue
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  if (keys.length === 0) return rawValue;
  const probes = await Promise.all(
    keys.map(async (key) => ({ key, budget: await fetchMistralBudget(key) })),
  );
  const now = Date.now();
  probes.forEach(({ key, budget }, index) =>
    log(
      `Mistral key ${index + 1}/${probes.length} (…${key.slice(-4)}): ` +
        (budget ? formatBudget(budget, now) : 'usage unavailable.'),
    ),
  );
  if (keys.length === 1) return keys[0];
  const picked = pickMistralApiKey(probes, now);
  log(`Mistral key: ${picked.reason}`);
  return picked.key;
}

/** Mirrors `resolveOpencodeApiKeys`: roles sharing one Mistral key list share the pick. */
export async function resolveMistralApiKeys(
  roles: { providerID: string; apiKey: string; auxProviderID: string; auxApiKey: string },
  log: (msg: string) => void,
): Promise<{ apiKey: string; auxApiKey: string }> {
  const apiKey = await selectMistralApiKey(roles.providerID, roles.apiKey, log);
  const shared =
    roles.auxApiKey === roles.apiKey &&
    roles.providerID === 'mistral' &&
    roles.auxProviderID === 'mistral';
  return {
    apiKey,
    auxApiKey: shared
      ? apiKey
      : await selectMistralApiKey(roles.auxProviderID, roles.auxApiKey, log),
  };
}
