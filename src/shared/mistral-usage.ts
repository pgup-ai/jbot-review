import { resolveOpencodeApiKeys } from './opencode-usage.ts';
import { formatShortDuration, isFiniteNumber, isNonArrayRecord, percentLabel } from './text.ts';

// Mistral's beta billing API (docs.mistral.ai/api/endpoint/beta/billing), which a
// standard key can read; any failure or drift reads as "usage unavailable".
const MISTRAL_BILLING_URL = 'https://api.mistral.ai/v1/billing';
const MISTRAL_USAGE_TIMEOUT_MS = 4_000;

/** The plan's included API allowance; `vibe_budget` is the separate Vibe & Studio one. */
export interface MistralApiBudget {
  usedPercent: number;
  limit: number;
  currency: string;
  resetAtMs?: number;
}

export function parseMistralBudget(payload: unknown): MistralApiBudget | undefined {
  if (!isNonArrayRecord(payload) || !isNonArrayRecord(payload.api_budget)) return undefined;
  const { usage_percentage, initial_budget, currency, reset_at } = payload.api_budget;
  if (!isFiniteNumber(usage_percentage) || usage_percentage < 0) return undefined;
  // Zero is a real answer: a Free-plan account includes no API allowance.
  if (!isFiniteNumber(initial_budget) || initial_budget < 0) return undefined;
  const resetAtMs = typeof reset_at === 'string' ? Date.parse(reset_at) : undefined;
  return {
    usedPercent: usage_percentage,
    limit: initial_budget,
    currency: typeof currency === 'string' && currency ? currency : 'USD',
    ...(resetAtMs !== undefined && Number.isFinite(resetAtMs) ? { resetAtMs } : {}),
  };
}

function left(budget: MistralApiBudget): number {
  return budget.limit > 0 ? Math.max(0, budget.limit * (1 - budget.usedPercent / 100)) : 0;
}

interface MistralKeyProbe {
  key: string;
  budget?: MistralApiBudget;
  /** API pay-as-you-go, from the subscription: the budget's own flag covers only Vibe. */
  payg: boolean;
}

function formatProbe({ budget, payg }: MistralKeyProbe, now: number): string {
  if (!budget) return 'usage unavailable.';
  if (budget.limit === 0) return `no included API allowance, pay-as-you-go ${payg ? 'on' : 'off'}`;
  const resets =
    budget.resetAtMs !== undefined && budget.resetAtMs > now
      ? `, resets in ${formatShortDuration(budget.resetAtMs - now)}`
      : '';
  return (
    `API allowance ${percentLabel(budget.usedPercent, 100)} used ` +
    `(${left(budget).toFixed(2)} of ${budget.limit} ${budget.currency} left${resets}), ` +
    `pay-as-you-go ${payg ? 'on' : 'off'}`
  );
}

async function fetchBilling(key: string, path: string): Promise<unknown> {
  try {
    const response = await fetch(`${MISTRAL_BILLING_URL}/${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(MISTRAL_USAGE_TIMEOUT_MS),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function probeMistralKey(key: string): Promise<MistralKeyProbe> {
  const [budget, subscription] = await Promise.all([
    fetchBilling(key, 'budget'),
    fetchBilling(key, 'subscription'),
  ]);
  return {
    key,
    budget: parseMistralBudget(budget),
    payg: isNonArrayRecord(subscription) && subscription.payg_enabled === true,
  };
}

/**
 * The key with the most included API allowance left wins. A spent allowance
 * refuses requests unless pay-as-you-go bills on, so after the open keys come
 * pay-as-you-go keys, then keys whose usage could not be read. When every key
 * is known to refuse, it throws a credits rejection rather than send one.
 * Amounts in different currencies compare as-is.
 */
export function pickMistralApiKey(
  probes: readonly MistralKeyProbe[],
  now: number,
): { key: string; reason: string } {
  const reachable = probes.filter(
    (probe): probe is Required<MistralKeyProbe> => probe.budget !== undefined,
  );
  const open = reachable.filter((probe) => left(probe.budget) > 0);
  const best = (pool: Required<MistralKeyProbe>[]) =>
    pool.reduce((a, b) => (left(b.budget) > left(a.budget) ? b : a));
  const picked = (probe: MistralKeyProbe, prefix: string) => ({
    key: probe.key,
    reason:
      `${prefix}picked ${probes.indexOf(probe) + 1}/${probes.length} ` +
      `(…${probe.key.slice(-4)}, ${formatProbe(probe, now)})`,
  });
  if (open.length > 0) return picked(best(open), '');
  const payg = reachable.filter((probe) => probe.payg);
  if (payg.length > 0) return picked(payg[0], 'no allowance left; pay-as-you-go ');
  const unreadable = probes.find((probe) => !probe.budget);
  if (unreadable) {
    const prefix = reachable.length > 0 ? `all ${reachable.length} readable spent; ` : '';
    return picked(unreadable, `${prefix}usage unknown, `);
  }
  throw new Error(
    `Mistral API credits exhausted for all ${probes.length} keys, with pay-as-you-go off.`,
  );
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
  const probes = await Promise.all(keys.map(probeMistralKey));
  const now = Date.now();
  probes.forEach((probe, index) =>
    log(
      `Mistral key ${index + 1}/${probes.length} (…${probe.key.slice(-4)}): ${formatProbe(probe, now)}`,
    ),
  );
  const picked = pickMistralApiKey(probes, now);
  if (keys.length > 1) log(`Mistral key: ${picked.reason}`);
  return picked.key;
}

type Roles = { providerID: string; apiKey: string; auxProviderID: string; auxApiKey: string };

/** Mirrors `resolveOpencodeApiKeys`: roles sharing one Mistral key list share the pick. */
async function resolveMistralApiKeys(
  roles: Roles,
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

/** Every provider whose key may be a comma-separated list resolves to one key per role. */
export async function resolveApiKeyLists(
  roles: Roles,
  log: (msg: string) => void,
): Promise<{ apiKey: string; auxApiKey: string }> {
  return resolveMistralApiKeys({ ...roles, ...(await resolveOpencodeApiKeys(roles, log)) }, log);
}
