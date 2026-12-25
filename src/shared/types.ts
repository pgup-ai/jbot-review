export type Severity = 'P0' | 'P1' | 'P2' | 'P3' | 'nit';

export class IncompleteReviewError extends Error {
  constructor(
    message: string,
    readonly findings: Finding[],
  ) {
    super(message);
  }
}

/** The one severity allowlist — parsers and entries validate against this. */
export const VALID_SEVERITIES: ReadonlySet<Severity> = new Set(['P0', 'P1', 'P2', 'P3', 'nit']);

export const VALID_FINDING_KINDS: ReadonlySet<FindingKind> = new Set<FindingKind>([
  'bug',
  'security',
  'performance',
  'maintainability',
  'architecture',
  'test',
  'docs',
  'investigate',
]);
export const VALID_CONFIDENCES: ReadonlySet<FindingConfidence> = new Set<FindingConfidence>([
  'high',
  'medium',
  'low',
]);
export const EVIDENCE_MAX_CHARS = 400;

/**
 * The one Finding-shape gate: required fields validate or the value is
 * rejected; optionals normalize with the live parse path's tolerance
 * (unknown kind/confidence dropped, evidence trimmed and capped). Both the
 * model-response parser and the shard cache go through here, so the two
 * cannot drift.
 */
export function sanitizeFinding(value: unknown): Finding | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const f = value as Record<string, unknown>;
  if (
    typeof f.path !== 'string' ||
    typeof f.line !== 'number' ||
    // Line 0 is a deliberate file-level anchor; negative or fractional
    // lines are noise.
    !Number.isInteger(f.line) ||
    f.line < 0 ||
    typeof f.title !== 'string' ||
    typeof f.body !== 'string' ||
    typeof f.severity !== 'string' ||
    !VALID_SEVERITIES.has(f.severity as Severity)
  ) {
    return undefined;
  }
  return {
    path: f.path,
    line: f.line,
    severity: f.severity as Severity,
    kind:
      typeof f.kind === 'string' && VALID_FINDING_KINDS.has(f.kind as FindingKind)
        ? (f.kind as FindingKind)
        : undefined,
    confidence:
      typeof f.confidence === 'string' && VALID_CONFIDENCES.has(f.confidence as FindingConfidence)
        ? (f.confidence as FindingConfidence)
        : undefined,
    title: f.title,
    body: f.body,
    ...(typeof f.evidence === 'string' && f.evidence.trim()
      ? { evidence: f.evidence.trim().slice(0, EVIDENCE_MAX_CHARS) }
      : {}),
  };
}
export type FindingKind =
  | 'bug'
  | 'security'
  | 'performance'
  | 'maintainability'
  | 'architecture'
  | 'test'
  | 'docs'
  | 'investigate';
export type FindingConfidence = 'high' | 'medium' | 'low';

export interface Finding {
  path: string;
  /** Line number on the new (RIGHT) side of the diff. */
  line: number;
  severity: Severity;
  kind?: FindingKind;
  confidence?: FindingConfidence;
  title: string;
  body: string;
  /** Verbatim quote of the changed line the finding hangs on (evidenceQuotes); grounds the verifier and enables orphan re-anchoring. Models may omit it. */
  evidence?: string;
  /** Stable per-run id for disposition tracing (reviewTelemetry); absent when telemetry is off, never posted. */
  id?: string;
  /** Set by verification, never accepted from model output. */
  verificationUncertain?: boolean;
  verificationUnavailable?: boolean;
  /** Other sites of the same issue, collapsed into this finding. */
  alsoAt?: Array<{ path: string; line: number; evidence?: string }>;
}

export interface AddressedPriorComment {
  id: string;
  addressedByCommit?: string;
}

export interface ReviewResult {
  summary: string;
  findings: Finding[];
  addressedPriorComments: AddressedPriorComment[];
  /** The turn was cut off at its deadline and wrapped up: findings cover only what it had established. */
  partial?: boolean;
}

export type VerificationVerdict = 'confirmed' | 'refuted' | 'uncertain';

export interface ProofReference {
  path: string;
  line: number;
  quote: string;
}

export interface VerificationProof {
  trigger: string;
  producer: ProofReference[];
  guard: ProofReference[];
  effect: ProofReference[];
}

export interface VerificationSupport {
  explanation: string;
  references: ProofReference[];
}

export interface VerifiedSupport extends VerificationSupport {
  target: string;
  revision: string;
  sourceHashes: Record<string, string>;
}

export function parseVerificationSupport(value: unknown): VerificationSupport | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const support = value as VerificationSupport;
  if (
    typeof support.explanation !== 'string' ||
    !support.explanation.trim() ||
    Buffer.byteLength(support.explanation) > 2400 ||
    !Array.isArray(support.references) ||
    support.references.length < 1 ||
    support.references.length > 6
  )
    return undefined;
  for (const ref of support.references) {
    if (!validProofReference(ref)) return undefined;
  }
  const result = {
    explanation: support.explanation.trim(),
    references: support.references.map(({ path, line, quote }) => ({ path, line, quote })),
  };
  return Buffer.byteLength(JSON.stringify(result)) <= 8192 ? result : undefined;
}

function validProofReference(ref: ProofReference): boolean {
  return (
    !!ref &&
    typeof ref.path === 'string' &&
    ref.path.length <= 512 &&
    !ref.path.startsWith('/') &&
    !/[\p{Cc}\\]/u.test(ref.path) &&
    !ref.path.split('/').some((part) => !part || ['..', '.', '.git'].includes(part)) &&
    Number.isSafeInteger(ref.line) &&
    ref.line >= 1 &&
    typeof ref.quote === 'string' &&
    ref.quote.trim().length >= 8 &&
    ref.quote.length <= 500 &&
    !/[\r\n]/.test(ref.quote)
  );
}

/** One adversarial-verifier judgement, keyed by finding index. */
export interface FindingVerdict {
  index: number;
  verdict: VerificationVerdict;
  reason?: string;
  finding?: Pick<Finding, 'title' | 'severity' | 'kind' | 'evidence'>;
  /** The level the verifier rates an ordinary confirmed finding at; applied only as a raise. */
  severity?: Severity;
  unavailable?: boolean;
  /** Set when the verifier judged from the PR description: the text it quoted, or ''. */
  description?: string;
  proof?: VerificationProof;
  support?: VerificationSupport;
  /** Driver-owned source checks; never parsed from model output. */
  verifiedSupport?: VerifiedSupport;
  /** Driver-owned: the verification pass a refutation came from. */
  refutedBy?: 'tool-less' | 'tools';
}

export function parseVerificationProof(value: unknown): VerificationProof | undefined {
  const proof = value as VerificationProof | null;
  if (
    !proof ||
    typeof proof.trigger !== 'string' ||
    !proof.trigger.trim() ||
    proof.trigger.length > 1200
  )
    return undefined;
  for (const role of ['producer', 'guard', 'effect'] as const) {
    const refs = proof[role];
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 3) return undefined;
    for (const ref of refs) {
      if (!validProofReference(ref)) return undefined;
    }
  }
  const copy = (refs: ProofReference[]) =>
    refs.map(({ path, line, quote }) => ({ path, line, quote }));
  return {
    trigger: proof.trigger,
    producer: copy(proof.producer),
    guard: copy(proof.guard),
    effect: copy(proof.effect),
  };
}
