import { resolveOpencodeApiKeys, resolveRoleKeys, type KeyRoles } from './opencode-usage.ts';
import {
  formatShortDuration,
  isFiniteNumber,
  isNonArrayRecord,
  percentLabel,
  splitKeyList,
} from './text.ts';

// Mistral's beta billing API (docs.mistral.ai/api/endpoint/beta/billing) and the
// model catalog the Vibe CLI loads, both readable with a standard key; any
// failure or drift reads as "unavailable".
const MISTRAL_API_URL = 'https://api.mistral.ai/v1';
const VIBE_MODEL_CATALOG_PATH = 'model-catalog?surface=vibe-code';
/** The catalog the Vibe CLI loads; models:update publishes it and the key pick gates on it. */
export const VIBE_MODEL_CATALOG_URL = `${MISTRAL_API_URL}/${VIBE_MODEL_CATALOG_PATH}`;
const MISTRAL_USAGE_TIMEOUT_MS = 4_000;

/**
 * Which monthly allowance a request draws on: `mistral` calls the API directly,
 * `vibe` runs through the Vibe CLI, and the account meters the two separately.
 */
export type MistralPot = 'api' | 'vibe';

function mistralPot(providerID: string): MistralPot | undefined {
  if (providerID === 'mistral') return 'api';
  if (providerID === 'vibe') return 'vibe';
  return undefined;
}

export interface MistralBudget {
  usedPercent: number;
  limit: number;
  currency: string;
  resetAtMs?: number;
}

export function parseMistralBudget(
  payload: unknown,
  pot: MistralPot = 'api',
): MistralBudget | undefined {
  const block = isNonArrayRecord(payload) ? payload[`${pot}_budget`] : undefined;
  if (!isNonArrayRecord(block)) return undefined;
  const { usage_percentage, initial_budget, currency, reset_at } = block;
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

/**
 * Whether the key's plan may run `modelID` through Vibe: every catalog entry
 * naming it, by id or alias, has `requires: null` (a Free plan sees DS v4.1 Flash
 * as `higher_plan`). Vibe resolves an id a gated SKU lists as an alias to that
 * SKU even when an open entry has the same id. A model the catalog does not list
 * cannot run; an unreadable catalog is unknown.
 */
export function vibeModelAccess(payload: unknown, modelID: string): boolean | undefined {
  if (!isNonArrayRecord(payload) || !Array.isArray(payload.models)) return undefined;
  const entries = payload.models.filter(
    (model: unknown): model is Record<string, unknown> =>
      isNonArrayRecord(model) &&
      (model.id === modelID || (Array.isArray(model.aliases) && model.aliases.includes(modelID))),
  );
  return entries.length > 0 && entries.every((model) => model.requires == null);
}

function left(budget: MistralBudget): number {
  return budget.limit > 0 ? Math.max(0, budget.limit * (1 - budget.usedPercent / 100)) : 0;
}

interface MistralKeyProbe {
  key: string;
  budget?: MistralBudget;
  /** Pay-as-you-go for this pot, from the subscription; undefined when unreadable. */
  payg?: boolean;
  /** Vibe only: whether the plan may run the requested model; undefined when unknown. */
  canRun?: boolean;
}

type ReadProbe = MistralKeyProbe & { budget: MistralBudget };

function paygLabel(payg: boolean | undefined): string {
  return `pay-as-you-go ${payg === undefined ? 'unknown' : payg ? 'on' : 'off'}`;
}

function formatProbe(probe: MistralKeyProbe, now: number, pot: MistralPot): string {
  if (probe.canRun === false) return 'plan cannot run this model (needs a higher plan).';
  const { budget, payg } = probe;
  const name = pot === 'api' ? 'API' : 'Vibe';
  if (!budget) return 'usage unavailable.';
  if (budget.limit === 0) return `no included ${name} allowance, ${paygLabel(payg)}`;
  const resets =
    budget.resetAtMs !== undefined && budget.resetAtMs > now
      ? `, resets in ${formatShortDuration(budget.resetAtMs - now)}`
      : '';
  return (
    `${name} allowance ${percentLabel(budget.usedPercent, 100)} used ` +
    `(${left(budget).toFixed(2)} of ${budget.limit} ${budget.currency} left${resets}), ` +
    paygLabel(payg)
  );
}

async function fetchMistral(key: string, path: string): Promise<unknown> {
  try {
    const response = await fetch(`${MISTRAL_API_URL}/${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(MISTRAL_USAGE_TIMEOUT_MS),
    });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function probeMistralKey(
  key: string,
  pot: MistralPot,
  modelID: string | undefined,
): Promise<MistralKeyProbe> {
  const [budget, subscription, catalog] = await Promise.all([
    fetchMistral(key, 'billing/budget'),
    fetchMistral(key, 'billing/subscription'),
    pot === 'vibe' && modelID ? fetchMistral(key, VIBE_MODEL_CATALOG_PATH) : undefined,
  ]);
  // The subscription names each pot's pay-as-you-go: payg_enabled (API), vibe_payg_enabled (Vibe).
  const payg = isNonArrayRecord(subscription)
    ? subscription[pot === 'api' ? 'payg_enabled' : 'vibe_payg_enabled']
    : undefined;
  const canRun = modelID && pot === 'vibe' ? vibeModelAccess(catalog, modelID) : undefined;
  return {
    key,
    budget: parseMistralBudget(budget, pot),
    payg: typeof payg === 'boolean' ? payg : undefined,
    ...(canRun === undefined ? {} : { canRun }),
  };
}

/**
 * The key with the largest share of its `pot` allowance left wins, among keys
 * whose plan can run the model. Shares, not amounts: keys bill in USD or EUR, and
 * a share compares across currencies without an exchange rate. A spent allowance
 * refuses requests unless pay-as-you-go bills on, so after the open keys come
 * pay-as-you-go keys, then keys whose budget or pay-as-you-go could not be read.
 * Only when every key is known to refuse does it throw a rejection rather than
 * send one: no plan can run the model, or every allowance is spent with
 * pay-as-you-go off.
 */
export function pickMistralApiKey(
  probes: readonly MistralKeyProbe[],
  now: number,
  pot: MistralPot = 'api',
): { key: string; reason: string } {
  const runnable = probes.filter((probe) => probe.canRun !== false);
  if (runnable.length === 0)
    throw new Error(
      `Mistral Vibe model requires a plan upgrade: none of the ${probes.length} keys' plans can run it.`,
    );
  const reachable = runnable.filter((probe): probe is ReadProbe => probe.budget !== undefined);
  const open = reachable.filter((probe) => left(probe.budget) > 0);
  // From the percentage alone: left / limit rounds differently per limit and splits equal shares.
  const share = ({ budget }: ReadProbe) => 1 - budget.usedPercent / 100;
  // Equal shares in one currency go to the deeper balance; amounts never compare across currencies.
  const deeper = (a: ReadProbe, b: ReadProbe) =>
    share(b) === share(a) &&
    b.budget.currency === a.budget.currency &&
    left(b.budget) > left(a.budget);
  const best = (pool: ReadProbe[]) =>
    pool.reduce((a, b) => (share(b) > share(a) || deeper(a, b) ? b : a));
  const picked = (probe: MistralKeyProbe, prefix: string) => ({
    key: probe.key,
    reason:
      `${prefix}picked ${probes.indexOf(probe) + 1}/${probes.length} ` +
      `(…${probe.key.slice(-4)}, ${formatProbe(probe, now, pot)})`,
  });
  if (open.length > 0) return picked(best(open), '');
  // A failed budget read does not hide a subscription that bills overage.
  const payg = runnable.find((probe) => probe.payg === true);
  if (payg) return picked(payg, 'no allowance left; pay-as-you-go ');
  const unreadable = runnable.find((probe) => !probe.budget || probe.payg === undefined);
  if (unreadable) return picked(unreadable, 'no allowance left; usage or pay-as-you-go unknown, ');
  // Keys a plan excluded may still have allowance for another model, so exhaustion
  // among the rest names only this model (a per-model plan rejection), not the account.
  if (runnable.length < probes.length)
    throw new Error(
      `Mistral Vibe model requires a plan upgrade: all ${runnable.length} keys whose plan can run it ` +
        `are out of Vibe credits, with pay-as-you-go off.`,
    );
  throw new Error(
    `Mistral ${pot === 'api' ? 'API' : 'Vibe'} credits exhausted for all ${probes.length} keys, ` +
      `with pay-as-you-go off.`,
  );
}

type KeyPick = { current: () => string; reject: (key?: string) => string };

async function selectMistralApiKey(
  pot: MistralPot,
  rawValue: string,
  log: (msg: string) => void,
  modelID: string | undefined,
  rejected: Set<string>,
  register: (pick: KeyPick) => void,
): Promise<string> {
  const keys = splitKeyList(rawValue);
  if (keys.length === 0) return rawValue;
  const probes = await Promise.all(keys.map((key) => probeMistralKey(key, pot, modelID)));
  const now = Date.now();
  const label = pot === 'api' ? 'Mistral key' : 'Mistral Vibe key';
  probes.forEach((probe, index) =>
    log(
      `${label} ${index + 1}/${probes.length} (…${probe.key.slice(-4)}): ${formatProbe(probe, now, pot)}`,
    ),
  );
  const picked = pickMistralApiKey(probes, now, pot);
  if (keys.length > 1) log(`${label}: ${picked.reason}`);
  let selected = picked.key;
  const current = () => {
    if (!rejected.has(selected)) return selected;
    const remaining = probes.filter((probe) => !rejected.has(probe.key));
    if (!remaining.length)
      throw new Error(
        `Mistral ${pot === 'api' ? 'API' : 'Vibe'} credits exhausted after billing rejections.`,
      );
    const next = pickMistralApiKey(remaining, Date.now(), pot);
    selected = next.key;
    log(`${label} after billing rejection: ${next.reason}`);
    return selected;
  };
  register({
    current,
    reject(failed = selected) {
      rejected.add(failed);
      return current();
    },
  });
  return picked.key;
}

/** Every provider whose key may be a comma-separated list resolves to one key per role. */
export async function resolveApiKeyLists(roles: KeyRoles, log: (msg: string) => void) {
  const rejected = { api: new Set<string>(), vibe: new Set<string>() };
  const vibePicks = new Map<string, KeyPick>();
  let nextMistralKey: (() => string) | undefined;
  const keys = await resolveRoleKeys(
    { ...roles, ...(await resolveOpencodeApiKeys(roles, log)) },
    // Vibe plans gate models, so a Vibe pick holds only for the model it was made for.
    (providerID, modelID) => {
      const pot = mistralPot(providerID);
      return pot === 'vibe' ? `mistral-vibe:${modelID}` : pot && 'mistral-api';
    },
    (provider, raw, logger, model) => {
      const pot = mistralPot(provider);
      if (!pot) return Promise.resolve(raw);
      return selectMistralApiKey(pot, raw, logger, model, rejected[pot], (pick) => {
        if (pot === 'api') nextMistralKey ??= pick.reject;
        else if (model && !vibePicks.has(`vibe/${model}`)) vibePicks.set(`vibe/${model}`, pick);
      });
    },
    log,
  );
  return { ...keys, nextMistralKey, vibePicks };
}
