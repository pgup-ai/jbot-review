import {
  formatShortDuration,
  isFiniteNumber,
  isNonArrayRecord,
  percentLabel,
  splitKeyList,
} from './text.ts';

// Undocumented console route (referenced by neither the console bundle nor the
// CLI), and the only place the Go plan's caps are exposed — so treat any drift
// as "no usage" rather than as a failure.
const OPENCODE_GO_STATUS_URL = 'https://opencode.ai/console/api/go/status';
const OPENCODE_USAGE_TIMEOUT_MS = 4_000;
// Horizon for a monthly meter with no usable reset timestamp: about one billing period.
const MONTHLY_FALLBACK_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;

/** Providers whose key is an opencode.ai account credential. */
function isOpencodeAccountProvider(providerID: string): boolean {
  return providerID === 'opencode' || providerID === 'opencode-go';
}

interface OpencodeUsageWindow {
  /** Microcents: the plan meters allowance in money, not tokens. */
  used: number;
  limit: number;
  resetAtMs?: number;
}

export interface OpencodeGoUsage {
  fiveHour?: OpencodeUsageWindow;
  week?: OpencodeUsageWindow;
  month?: OpencodeUsageWindow;
  /** Overage draws on the credit balance instead of failing the request. */
  useBalance: boolean;
}

/** The meters carry microcents as decimal strings. */
function microCents(value: unknown): number | undefined {
  if (isFiniteNumber(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseOpencodeGoStatus(payload: unknown): OpencodeGoUsage | undefined {
  if (!isNonArrayRecord(payload) || !isNonArrayRecord(payload.access)) return undefined;
  const { meters } = payload.access;
  // A present `meters` that is not a record (null included) is drift, not an
  // unmetered account: reading it as "unlimited" would let its key pass every cap gate.
  if (meters !== undefined && !isNonArrayRecord(meters)) return undefined;
  const windows = isNonArrayRecord(meters) ? meters : undefined;
  // Absent drops just that segment, present but unreadable poisons the payload.
  // Returns null for unreadable, undefined for absent.
  const windowOf = (value: unknown): OpencodeUsageWindow | null | undefined => {
    if (value === undefined) return undefined;
    if (!isNonArrayRecord(value)) return null;
    const used = microCents(value.usedMicroCents);
    const limit = microCents(value.limitMicroCents);
    if (used === undefined || used < 0 || limit === undefined || limit <= 0) return null;
    if (value.resetsAt != null && typeof value.resetsAt !== 'string') return null;
    const resetAtMs = typeof value.resetsAt === 'string' ? Date.parse(value.resetsAt) : undefined;
    if (resetAtMs !== undefined && !Number.isFinite(resetAtMs)) return null;
    return { used, limit, ...(resetAtMs === undefined ? {} : { resetAtMs }) };
  };
  const fiveHour = windowOf(windows?.fiveHour);
  const week = windowOf(windows?.week);
  const month = windowOf(windows?.month);
  if (fiveHour === null || week === null || month === null) return undefined;
  return { fiveHour, week, month, useBalance: payload.useBalance === true };
}

function usd(value: number): string {
  return `$${(value / 1e8).toFixed(2)}`;
}

/** A reset already past is stale, so it gets no countdown rather than "0m". */
function resetsIn(window: OpencodeUsageWindow, now: number): string {
  return window.resetAtMs !== undefined && window.resetAtMs > now
    ? `, resets in ${formatShortDuration(window.resetAtMs - now)}`
    : '';
}

function meterLabel(
  label: string,
  window: OpencodeUsageWindow | undefined,
  now: number,
): string | undefined {
  if (!window) return undefined;
  const exceeded = window.used >= window.limit ? ', EXCEEDED' : '';
  return `${label} ${usd(window.used)}/${usd(window.limit)} (${percentLabel(
    window.used,
    window.limit,
  )}${exceeded}${resetsIn(window, now)})`;
}

function formatOpencodeGoUsageBody(usage: OpencodeGoUsage, now: number): string {
  const meters = [
    meterLabel('5h', usage.fiveHour, now),
    meterLabel('weekly', usage.week, now),
    meterLabel('monthly', usage.month, now),
  ]
    .filter(Boolean)
    .join(', ');
  if (!meters) return 'plan reports no meters.';
  return `${meters}; overage ${usage.useBalance ? 'draws on the credit balance' : 'is blocked'}.`;
}

/**
 * Share of the weekly cap still open; no weekly meter means nothing throttles,
 * so full headroom. A spent window floors at zero rather than ranking by how
 * far past the cap it is.
 */
function weeklyHeadroom(usage: OpencodeGoUsage): number {
  return usage.week ? Math.max(0, 1 - usage.week.used / usage.week.limit) : 1;
}

function monthlyLeft(month: OpencodeUsageWindow): number {
  return Math.max(0, month.limit - month.used);
}

/**
 * Monthly allowance left per millisecond until it resets, so allowance that
 * would otherwise lapse unused is spent first. No monthly meter means nothing
 * lapses, so it scores zero. A reset already past is stale, not imminent.
 */
function monthlyUrgency(usage: OpencodeGoUsage, now: number): number {
  if (!usage.month) return 0;
  const untilReset = (usage.month.resetAtMs ?? now) - now;
  return monthlyLeft(usage.month) / (untilReset > 0 ? untilReset : MONTHLY_FALLBACK_HORIZON_MS);
}

function spent(window?: OpencodeUsageWindow): boolean {
  return window !== undefined && window.used >= window.limit;
}

/** A spent monthly cap ends the plan only when overage cannot bill the balance. */
function hardBlocked(usage: OpencodeGoUsage): boolean {
  return spent(usage.month) && !usage.useBalance;
}

interface OpencodeKeyProbe {
  key: string;
  usage?: OpencodeGoUsage;
}

/**
 * Keys with the 5h and weekly windows open are eligible; the one with the most
 * monthly allowance left per unit of time until its reset wins, weekly
 * breaks ties. Unlike CommandCode a
 * spent plan is never fatal here — overage bills the credit balance rather than
 * refusing the request — so an exhausted key stays selectable as a last resort.
 */
export function pickOpencodeApiKey(
  probes: readonly OpencodeKeyProbe[],
  now: number,
): {
  key: string;
  reason: string;
} {
  const reachable = probes.filter(
    (probe): probe is { key: string; usage: OpencodeGoUsage } => probe.usage !== undefined,
  );
  if (reachable.length === 0) {
    return { key: probes[0].key, reason: `probes unavailable; using first of ${probes.length}` };
  }
  const windowOpen = reachable.filter(
    (probe) =>
      !hardBlocked(probe.usage) && !spent(probe.usage.fiveHour) && !spent(probe.usage.week),
  );
  // Every window spent: a plan that bills overage to the balance still serves,
  // one with overage blocked cannot — so it only wins if nothing else is left.
  const overageOk = reachable.filter((probe) => probe.usage.useBalance);
  const pool = windowOpen.length > 0 ? windowOpen : overageOk.length > 0 ? overageOk : reachable;
  const best = pool.reduce((a, b) => {
    const urgencyA = monthlyUrgency(a.usage, now);
    const urgencyB = monthlyUrgency(b.usage, now);
    if (urgencyB > urgencyA) return b;
    if (urgencyB === urgencyA && weeklyHeadroom(b.usage) > weeklyHeadroom(a.usage)) return b;
    return a;
  });
  const prefix = windowOpen.length === 0 ? `all ${reachable.length} window-limited; ` : '';
  const { month } = best.usage;
  const standing = month
    ? `${usd(monthlyLeft(month))} of monthly limit left${resetsIn(month, now)}`
    : 'no monthly limit';
  return {
    key: best.key,
    reason:
      `${prefix}picked ${probes.indexOf(best) + 1}/${probes.length} ` +
      `(…${best.key.slice(-4)}, ${standing})`,
  };
}

/** One per-key meter line logged BEFORE the pick, so the decision's inputs are visible. */
export function formatOpencodeKeyProbeLine(
  probe: OpencodeKeyProbe,
  index: number,
  total: number,
  now: number,
): string {
  const label = `Opencode key ${index + 1}/${total} (…${probe.key.slice(-4)})`;
  return probe.usage
    ? `${label}: ${formatOpencodeGoUsageBody(probe.usage, now)}`
    : `${label}: plan usage unavailable.`;
}

/** Plan meters for one key, or undefined on ANY failure. Never throws. */
async function fetchOpencodeGoUsage(key: string): Promise<OpencodeGoUsage | undefined> {
  try {
    const response = await fetch(OPENCODE_GO_STATUS_URL, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(OPENCODE_USAGE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return parseOpencodeGoStatus(await response.json());
  } catch {
    return undefined;
  }
}

/**
 * Resolves a comma-separated opencode key list to the open-window account with the
 * most monthly allowance left per unit of time until its reset, probing once per run so both roles share that account.
 * A single key still reports its meters; a non-opencode provider is returned
 * untouched without a request.
 */
async function selectOpencodeApiKey(
  providerID: string,
  rawValue: string,
  log: (msg: string) => void,
): Promise<string> {
  if (!isOpencodeAccountProvider(providerID)) return rawValue;
  const keys = splitKeyList(rawValue);
  // Nothing parseable keeps the raw value: legacy garbage-in behavior.
  if (keys.length === 0) return rawValue;
  if (keys.length === 1) {
    // No pick to make, but the meters still go up front so the allowance left
    // is visible before the run spends into it, as the CommandCode path does.
    const usage = await fetchOpencodeGoUsage(keys[0]);
    log(
      usage
        ? `Opencode plan usage: ${formatOpencodeGoUsageBody(usage, Date.now())}`
        : 'Opencode plan usage unavailable.',
    );
    return keys[0];
  }
  const probes = await Promise.all(
    keys.map(async (key) => ({ key, usage: await fetchOpencodeGoUsage(key) })),
  );
  const now = Date.now();
  probes.forEach((probe, index) =>
    log(formatOpencodeKeyProbeLine(probe, index, probes.length, now)),
  );
  const picked = pickOpencodeApiKey(probes, now);
  log(`Opencode key: ${picked.reason}`);
  return picked.key;
}

export type KeyRoles = {
  providerID: string;
  apiKey: string;
  auxProviderID: string;
  auxApiKey: string;
  /** For picks that depend on the model, such as which plans may run it. */
  modelID?: string;
  auxModelID?: string;
};

/**
 * The key each role runs with. Roles drawing on the same `pool` with one key
 * list share the pick instead of probing it twice; anything else resolves on its
 * own, which is a no-op off the providers `select` handles (`pool` undefined).
 * Only the main role's pick may reject the run: an auxiliary pick that throws
 * keeps its list's first key, so auxiliary sessions fail open as usual.
 */
export async function resolveRoleKeys(
  roles: KeyRoles,
  pool: (providerID: string, modelID?: string) => string | undefined,
  select: (
    providerID: string,
    rawValue: string,
    log: (msg: string) => void,
    modelID?: string,
  ) => Promise<string>,
  log: (msg: string) => void,
): Promise<{ apiKey: string; auxApiKey: string }> {
  const apiKey = await select(roles.providerID, roles.apiKey, log, roles.modelID);
  const mainPool = pool(roles.providerID, roles.modelID);
  const shared =
    roles.auxApiKey === roles.apiKey &&
    mainPool !== undefined &&
    mainPool === pool(roles.auxProviderID, roles.auxModelID);
  return {
    apiKey,
    auxApiKey: shared
      ? apiKey
      : await select(roles.auxProviderID, roles.auxApiKey, log, roles.auxModelID).catch(
          (error: unknown) => {
            log(
              `Auxiliary key: ${error instanceof Error ? error.message : String(error)} Keeping the first key.`,
            );
            return splitKeyList(roles.auxApiKey)[0] ?? roles.auxApiKey;
          },
        ),
  };
}

export function resolveOpencodeApiKeys(
  roles: KeyRoles,
  log: (msg: string) => void,
): Promise<{ apiKey: string; auxApiKey: string }> {
  // opencode and opencode-go bill one account's allowance.
  return resolveRoleKeys(
    roles,
    (providerID) => (isOpencodeAccountProvider(providerID) ? 'opencode' : undefined),
    selectOpencodeApiKey,
    log,
  );
}
