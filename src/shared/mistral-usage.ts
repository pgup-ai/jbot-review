import { resolveOpencodeApiKeys, resolveRoleKeys, type KeyRoles } from './opencode-usage.ts';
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
  /**
   * API pay-as-you-go, from the subscription (the budget's own flag covers only
   * Vibe); undefined when the subscription could not be read.
   */
  payg?: boolean;
}

type ReadProbe = MistralKeyProbe & { budget: MistralApiBudget };

function paygLabel(payg: boolean | undefined): string {
  return `pay-as-you-go ${payg === undefined ? 'unknown' : payg ? 'on' : 'off'}`;
}

function formatProbe({ budget, payg }: MistralKeyProbe, now: number): string {
  if (!budget) return 'usage unavailable.';
  if (budget.limit === 0) return `no included API allowance, ${paygLabel(payg)}`;
  const resets =
    budget.resetAtMs !== undefined && budget.resetAtMs > now
      ? `, resets in ${formatShortDuration(budget.resetAtMs - now)}`
      : '';
  return (
    `API allowance ${percentLabel(budget.usedPercent, 100)} used ` +
    `(${left(budget).toFixed(2)} of ${budget.limit} ${budget.currency} left${resets}), ` +
    paygLabel(payg)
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
    payg:
      isNonArrayRecord(subscription) && typeof subscription.payg_enabled === 'boolean'
        ? subscription.payg_enabled
        : undefined,
  };
}

/**
 * The key with the most included API allowance left wins. A spent allowance
 * refuses requests unless pay-as-you-go bills on, so after the open keys come
 * pay-as-you-go keys, then keys whose budget or pay-as-you-go could not be read.
 * Only when every key is known to refuse (spent, pay-as-you-go off) does it
 * throw a credits rejection rather than send one.
 * Amounts in different currencies compare as-is.
 */
export function pickMistralApiKey(
  probes: readonly MistralKeyProbe[],
  now: number,
): { key: string; reason: string } {
  const reachable = probes.filter((probe): probe is ReadProbe => probe.budget !== undefined);
  const open = reachable.filter((probe) => left(probe.budget) > 0);
  const best = (pool: ReadProbe[]) =>
    pool.reduce((a, b) => (left(b.budget) > left(a.budget) ? b : a));
  const picked = (probe: MistralKeyProbe, prefix: string) => ({
    key: probe.key,
    reason:
      `${prefix}picked ${probes.indexOf(probe) + 1}/${probes.length} ` +
      `(…${probe.key.slice(-4)}, ${formatProbe(probe, now)})`,
  });
  if (open.length > 0) return picked(best(open), '');
  // A failed budget read does not hide a subscription that bills overage.
  const payg = probes.find((probe) => probe.payg === true);
  if (payg) return picked(payg, 'no allowance left; pay-as-you-go ');
  const unreadable = probes.find((probe) => !probe.budget || probe.payg === undefined);
  if (unreadable) return picked(unreadable, 'no allowance left; usage or pay-as-you-go unknown, ');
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

/** Every provider whose key may be a comma-separated list resolves to one key per role. */
export async function resolveApiKeyLists(
  roles: KeyRoles,
  log: (msg: string) => void,
): Promise<{ apiKey: string; auxApiKey: string }> {
  return resolveRoleKeys(
    { ...roles, ...(await resolveOpencodeApiKeys(roles, log)) },
    (providerID) => providerID === 'mistral',
    selectMistralApiKey,
    log,
  );
}
