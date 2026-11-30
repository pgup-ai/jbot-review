import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { PrFile } from './github.ts';
import { UNVERIFIED_HYPOTHESIS_LEAD, UNVERIFIED_TITLE_PREFIX } from './prompt.ts';
import { UNVERIFIED_UNAVAILABLE_LEAD, unverifiedEntries } from './report.ts';
import type { Finding } from './types.ts';

const MARKER = /\n<!-- jbot-review:carry:(\{[^\n]*\}) -->/;
const BLOCK = /<pre lang="text"><code>([\s\S]*?)<\/code><\/pre>/g;
const ENTRY = /^([^\n]+)\n([^\n]+)\n\n([\s\S]+)$/;
const EVIDENCE_CHARS = 500;

/** Later runs that verify a withheld concern again; past it, a finder has to raise the concern anew. */
export const CARRY_LIMIT = 1;

export interface CarryPlan {
  reason: string;
  candidates: Finding[];
  /** Carries already spent per site, as the reviewed body recorded them. */
  spent: Map<string, number>;
}

// Model paths may carry a leading ./ that GitHub's filenames lack.
const site = (finding: Pick<Finding, 'path' | 'line'>) =>
  `${posix.normalize(finding.path)}:${finding.line}`;

const blockKey = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 12);

/**
 * Lists each shown concern as [hash of its visible block, carries spent, line, evidence quote]. The
 * hypothesis itself stays in the visible section; the hash ties a block to the driver.
 */
export function withCarryMarker(
  body: string,
  head: string | undefined,
  unresolved: Finding[],
  plan?: Pick<CarryPlan, 'candidates' | 'spent'>,
): string {
  if (!head || !unresolved.length) return body;
  const carried = new Set(plan?.candidates.map(site));
  const entries = unverifiedEntries(unresolved).map((text, index) => {
    const finding = unresolved[index];
    // A verifier that never answered spends nothing: the concern is still unjudged.
    const spent =
      (plan?.spent.get(site(finding)) ?? 0) +
      (carried.has(site(finding)) && !finding.verificationUnavailable ? 1 : 0);
    const evidence = finding.evidence?.trim();
    return [
      blockKey(text),
      spent,
      // A path may itself end in ":<digits>", so the visible location alone is ambiguous.
      finding.line,
      ...(evidence && evidence.length <= EVIDENCE_CHARS ? [evidence] : []),
    ];
  });
  // A quote holding "-->" would end the comment early.
  const json = JSON.stringify({ head, entries }).replace(
    /[<>-]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${body}\n<!-- jbot-review:carry:${json} -->`;
}

/** Withheld concerns of one posted review, read back as tentative candidates. */
export function carriedCandidates(
  body: string,
): { head: string; candidates: Array<{ finding: Finding; spent: number }> } | undefined {
  // Only the driver's footer is authoritative; model-written summaries precede it.
  const footer = body.lastIndexOf('</sup>');
  const match = footer >= 0 && body.slice(footer + 6).match(MARKER);
  if (!match) return;
  let row: { head?: unknown; entries?: unknown };
  try {
    row = JSON.parse(match[1]);
  } catch {
    return;
  }
  if (typeof row.head !== 'string' || !/^[a-f0-9]{40}$/.test(row.head)) return;
  if (!Array.isArray(row.entries) || row.entries.length > 10) return;
  const entries = new Map<string, { spent: number; line: number; evidence?: string }>();
  for (const entry of row.entries) {
    if (!Array.isArray(entry)) return;
    const [key, spent, line, evidence] = entry;
    if (typeof key !== 'string' || ![spent, line].every((n) => Number.isInteger(n) && n >= 0))
      return;
    entries.set(key, { spent, line, ...(typeof evidence === 'string' ? { evidence } : {}) });
  }
  const candidates = [];
  for (const [, text] of body.slice(0, footer).matchAll(BLOCK)) {
    const entry = entries.get(blockKey(text));
    const parsed = text
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
      .replace(/\n\n\[Concern truncated to \d+ bytes; omitted \d+ bytes\.\]$/, '')
      .match(ENTRY);
    if (!entry || !parsed) continue;
    const [, title, location, rest] = parsed;
    const path = entry.line > 0 ? location.slice(0, -`:${entry.line}`.length) : location;
    const quoted = rest.startsWith(UNVERIFIED_UNAVAILABLE_LEAD)
      ? rest.slice(UNVERIFIED_UNAVAILABLE_LEAD.length)
      : rest.split(UNVERIFIED_HYPOTHESIS_LEAD)[1];
    const hypothesis = (
      quoted === undefined
        ? rest
        : quoted
            .split('\n')
            .filter((quote) => quote.startsWith('>'))
            .map((quote) => quote.replace(/^> ?/, ''))
            .join('\n')
    ).trim();
    if (!hypothesis) continue;
    candidates.push({
      spent: entry.spent,
      finding: {
        path: posix.normalize(path),
        line: entry.line,
        severity: 'P3' as const,
        kind: 'investigate' as const,
        confidence: 'low' as const,
        title: title.startsWith(UNVERIFIED_TITLE_PREFIX)
          ? title.slice(UNVERIFIED_TITLE_PREFIX.length)
          : title,
        body: hypothesis,
        ...(entry.evidence ? { evidence: entry.evidence } : {}),
      },
    });
  }
  return { head: row.head, candidates };
}

/** Which of the latest review's withheld concerns this run verifies again. */
export async function planCarryForward(input: {
  priorBody: string;
  head: string;
  files: PrFile[];
  /** False when this run cannot verify; the spent counts still pass through to its body. */
  enabled: boolean;
  /** The PR's patches at a reviewed head. */
  reviewed: (head: string) => Promise<PrFile[]>;
}): Promise<CarryPlan> {
  const prior = carriedCandidates(input.priorBody);
  const spent = new Map(prior?.candidates.map((row) => [site(row.finding), row.spent]));
  const done = (reason: string, candidates: Finding[] = []) => ({ reason, candidates, spent });
  if (!prior?.candidates.length) return done('no-withheld-concerns');
  if (!input.enabled) return done('verification-off');
  const due = prior.candidates.filter((row) => row.spent < CARRY_LIMIT);
  if (!due.length) return done('carry-limit');
  const reviewed =
    prior.head === input.head
      ? input.files
      : await input.reviewed(prior.head).catch(() => undefined);
  if (!reviewed) return done('history-unavailable');
  // The whole patch, hunk headers included: a shifted hunk would leave the concern on another line.
  const patches = new Map(reviewed.map((file) => [file.filename, file.patch]));
  const unchanged = new Set(
    input.files
      .filter((file) => file.patch && patches.get(file.filename) === file.patch)
      .map((file) => file.filename),
  );
  const candidates = due.map((row) => row.finding).filter((row) => unchanged.has(row.path));
  return done(candidates.length ? 'carried' : 'edits-since-review', candidates);
}
