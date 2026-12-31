import { escapeHtml, formatFileList, neutralizeMarkers } from './text.ts';
import type { Finding, Severity } from './types.ts';
import { SEVERITY_RANK, isUnresolvedFinding, type VerdictApplication } from './filter.ts';
import { formatFindingLabel, formatFindingLocation } from './github.ts';
import { UNVERIFIED_HYPOTHESIS_LEAD, truncateUtf8WithNotice } from './prompt.ts';

/**
 * Pure review-body layout helpers. `runner.ts` wires these into the posted
 * review body; kept here so the layout rules are unit-testable in isolation.
 * Grouping the findings by category is left to the model (in its summary),
 * not enforced in code.
 */

function findingLine(finding: Finding): string {
  return `- ${formatFindingLabel(finding)} ${neutralizeMarkers(finding.title)} — \`${formatFindingLocation(finding)}\``;
}

/**
 * The "outside the diff" section: findings that could not be anchored inline,
 * listed flat with their full bodies (they are uncommon and self-contained).
 */
export const ORPHANED_FINDINGS_HEADING = '### Findings (outside the diff)';
export const ADVISORY_FINDINGS_HEADING = '<summary>Unverified concerns (';

// GitHub refuses a review body over 65,536 characters; the rest is for thread markers.
const REVIEW_BODY_BYTES = 58_000;
const TRUNCATION_NOTICE_BYTES = 100;

/** Renders a review body, cutting the text of `undelivered` findings to what the rest leaves room for. */
export function renderWithinBodyLimit(
  undelivered: Finding[],
  render: (undelivered: Finding[]) => string,
): string {
  const room =
    REVIEW_BODY_BYTES -
    Buffer.byteLength(render(undelivered.map((finding) => ({ ...finding, body: '' }))));
  const share = Math.floor(room / undelivered.length) - TRUNCATION_NOTICE_BYTES;
  // Escaped before the cut: `render` escapes too, and that lengthens the text.
  return render(
    undelivered.map((finding) => ({
      ...finding,
      body:
        share > 0 ? truncateUtf8WithNotice(neutralizeMarkers(finding.body), share, 'Finding') : '',
    })),
  );
}

export function renderOrphanedSection(orphaned: Finding[], undelivered = 0): string[] {
  if (orphaned.length === 0) return [];
  const lines = [ORPHANED_FINDINGS_HEADING, ''];
  if (undelivered > 0)
    lines.push(
      `_GitHub did not confirm the inline comments for the last ${undelivered} finding(s) below._`,
      '',
    );
  for (const finding of orphaned)
    lines.push(findingLine(finding), `  ${neutralizeMarkers(finding.body)}`);
  return lines;
}

export const UNVERIFIED_UNAVAILABLE_LEAD = 'Verification did not complete.\n\n';

/** The escaped text of each concern the section shows; the carry marker hashes these. */
export function unverifiedEntries(findings: Finding[]): string[] {
  return findings.slice(0, 10).map((finding) => {
    // Failed-verifier prefixes can contain provider errors; expose only the hypothesis.
    const body = finding.verificationUnavailable
      ? UNVERIFIED_UNAVAILABLE_LEAD + (finding.body.split(UNVERIFIED_HYPOTHESIS_LEAD)[1] ?? '')
      : finding.body;
    const text = escapeHtml(`${finding.title}\n${formatFindingLocation(finding)}\n\n${body}`);
    return truncateUtf8WithNotice(text, 2400, 'Concern');
  });
}

export function renderUnverifiedSection(
  findings: Finding[],
  owner: string,
  repo: string,
  headSha?: string,
  diagnosticsUrl?: string,
  serverUrl = 'https://github.com',
): string[] {
  if (!findings.length) return [];
  const lines = [
    '<details>',
    `${ADVISORY_FINDINGS_HEADING}${findings.length})</summary>`,
    '',
    'Unconfirmed hypotheses, not posted as inline findings. Excluded from severity counts.',
    '',
  ];
  for (const [index, text] of unverifiedEntries(findings).entries()) {
    const finding = findings[index];
    lines.push(`<pre lang="text"><code>${text}</code></pre>`, '');
    if (headSha && !/(^|\/)\.{1,2}(\/|$)/.test(finding.path)) {
      const path = finding.path
        .split('/')
        .map((segment) => encodeURIComponent(segment).replaceAll('(', '%28').replaceAll(')', '%29'))
        .join('/');
      lines.push(
        `[View code](${serverUrl.replace(/\/$/, '')}/${owner}/${repo}/blob/${headSha}/${path}${finding.line > 0 ? `#L${finding.line}` : ''})`,
        '',
      );
    }
  }
  if (findings.length > 10) lines.push(`${findings.length - 10} more concerns omitted.`, '');
  if (diagnosticsUrl)
    lines.push(`[Full diagnostics](${diagnosticsUrl}) (\`unverified-findings.json\`).`, '');
  else
    lines.push(
      'Full details, including omitted concerns, are in the run logs and, when written, `unverified-findings.json`.',
      '',
    );
  lines.push('</details>', '');
  return lines;
}

/** Normalize a summary line for duplicate detection: drop marker, case, and spacing. */
function summaryLineKey(line: string): string {
  return line
    .trim()
    .replace(/^[-*+]\s+/, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function isNoFindingVerdict(line: string): boolean {
  if (isCategoryHeader(line)) return isNoFindingKey(categoryKey(line));
  const key = summaryLineKey(
    line
      .trim()
      .replace(/^\*\*[^*]+\*\*\s*/, '')
      .replace(/^review\s+/, ''),
  );
  return isNoFindingKey(key);
}

function isNoFindingKey(key: string): boolean {
  if (/[;,]|\.\s+\S|\b(?:although|but|except|however|though|yet)\b/.test(key)) return false;
  // Qualifier cluster the model stacks before the noun, e.g. "blocking",
  // "blocking or advisory", "new actionable".
  const quals =
    '(?:(?:new|blocking|actionable|advisory|major|critical|significant)\\s+(?:or\\s+)?)*';
  const nouns = '(?:bugs?|findings?|issues?|concerns?|problems?)';
  // (a) verb form: "no <noun> [were] found [in <scope>]". The "found" verb keeps
  // this from matching change-prose like "no bugs were fixed by this change".
  if (
    new RegExp(
      `^no ${quals}${nouns} (?:were )?found(?: (?:in|within) [a-z0-9_./ -]{1,80})?\\.?$`,
    ).test(key)
  ) {
    return true;
  }
  // (b) noun form without an explicit verb, anchored to a review scope:
  // "no blocking findings in the assigned files". Requiring the scope noun
  // (files/shard/diff/...) keeps this from eating real findings.
  return new RegExp(
    `^no ${quals}${nouns} (?:in|within|across|for) (?:the |my |these |this |your )*(?:assigned |changed )*(?:files?|shard|diff|pr|hunks?|changes?)\\.?$`,
  ).test(key);
}

/** A line that is only a bold category header, e.g. `**Bugs**` or `**Bugs**:`. */
function isCategoryHeader(line: string): boolean {
  return /^\s*\*\*[^*]+\*\*:?\s*$/.test(line);
}

function splitCategoryLeadIn(line: string): { header: string; rest: string } | undefined {
  const match = line.match(/^\s*(\*\*[^*]+\*\*)\s*(?:—|–|-|:)\s*(.+)$/);
  if (!match) return undefined;
  return { header: match[1], rest: match[2].trim() };
}

function categoryKey(line: string): string {
  return line
    .trim()
    .replace(/^\*\*/, '')
    .replace(/\*\*:?\s*$/, '')
    .replace(/:$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function formatSummaryLine(line: string): string {
  if (!line.trim() || isCategoryHeader(line)) return line;

  return line
    .split(/(`[^`]*`|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)]+)/g)
    .map((segment) => {
      if (
        !segment ||
        segment.startsWith('`') ||
        segment.startsWith('[') ||
        /^https?:\/\//.test(segment)
      ) {
        return segment;
      }
      return formatPlainSummarySegment(segment);
    })
    .join('');
}

function formatPlainSummarySegment(segment: string): string {
  let out = segment;
  out = formatOutsideCodeSpans(out, (part) =>
    part.replace(/(^|[^\w`])(\{\s*[A-Za-z_$][^{}\n]{0,80}\})(?=$|[^\w`])/g, '$1`$2`'),
  );
  out = formatOutsideCodeSpans(out, (part) =>
    part.replace(
      /(^|[^\w`])((?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|sql|css|scss|html|go|py|rb|java|kt|rs|tf|toml))(?=$|[\s),.;:])/g,
      '$1`$2`',
    ),
  );
  out = formatOutsideCodeSpans(out, (part) =>
    part.replace(
      /(^|[^\w`])([A-Za-z_$][\w$]*(?:(?:[A-Z][a-z0-9]+)|(?:[a-z0-9][A-Z]))[\w$]*(?:\.[A-Za-z_$][\w$]*)+)(?=$|[^\w`])/g,
      '$1`$2`',
    ),
  );
  out = formatOutsideCodeSpans(out, (part) =>
    part.replace(
      /(^|[^\w`])([a-z_$][\w$]*(?:(?:[A-Z][a-z0-9]+)|(?:[a-z0-9][A-Z]))[\w$]*(?:\(\))?)(?=$|[^\w`])/g,
      (match, prefix, token) =>
        PROPER_NOUN_EXCEPTIONS.has(token) ? match : `${prefix}\`${token}\``,
    ),
  );
  out = formatOutsideCodeSpans(out, (part) =>
    part.replace(/(^|[^\w`])([A-Z][A-Z0-9_]{2,})(?=$|[^\w`])/g, (match, prefix, token) =>
      COMMON_UPPERCASE_WORDS.has(token) ? match : `${prefix}\`${token}\``,
    ),
  );
  return out;
}

function formatOutsideCodeSpans(text: string, format: (segment: string) => string): string {
  return text
    .split(/(`[^`]*`)/g)
    .map((segment) => (segment.startsWith('`') ? segment : format(segment)))
    .join('');
}

const COMMON_UPPERCASE_WORDS = new Set([
  'API',
  'CD',
  'CI',
  'CLI',
  'CSS',
  'CSV',
  'DB',
  'DOM',
  'HTTP',
  'HTML',
  'ID',
  'JSON',
  'JWT',
  'LLM',
  'MCP',
  'PR',
  'REST',
  'SDK',
  'SQL',
  'UI',
  'URI',
  'URL',
  'XML',
  'YAML',
]);

const PROPER_NOUN_EXCEPTIONS = new Set(['eBay', 'iPad', 'iPhone', 'iOS', 'macOS']);

/**
 * Merge per-shard summaries into one public block. Lines under matching bold
 * category headers are grouped together and duplicate content is removed.
 * Markdown token formatting is applied later by `formatSummaryMarkdown`.
 */
export function condenseSummary(
  parts: string[],
  options: { suppressNoFindingVerdicts?: boolean } = {},
): string {
  const seen = new Set<string>();
  const sections = new Map<string, { header: string; lines: string[] }>();
  const blocks: Array<{ type: 'section'; key: string } | { type: 'top'; lines: string[] }> = [];

  for (const part of parts) {
    let currentKey = '';
    let suppressingNoFindingSection = false;
    for (const raw of part.split('\n')) {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) continue;

      if (isCategoryHeader(line)) {
        if (options.suppressNoFindingVerdicts && isNoFindingVerdict(line)) {
          currentKey = '';
          suppressingNoFindingSection = true;
          continue;
        }
        suppressingNoFindingSection = false;
        currentKey = categoryKey(line);
        if (!sections.has(currentKey)) {
          sections.set(currentKey, { header: line.trim(), lines: [] });
          blocks.push({ type: 'section', key: currentKey });
        }
        continue;
      }

      const leadIn = splitCategoryLeadIn(line);
      if (leadIn) {
        suppressingNoFindingSection = false;
        if (
          options.suppressNoFindingVerdicts &&
          (isNoFindingVerdict(leadIn.header) || isNoFindingVerdict(leadIn.rest))
        ) {
          continue;
        }
        currentKey = categoryKey(leadIn.header);
        if (!sections.has(currentKey)) {
          sections.set(currentKey, { header: leadIn.header, lines: [] });
          blocks.push({ type: 'section', key: currentKey });
        }
        const key = `${currentKey}:${summaryLineKey(leadIn.rest)}`;
        if (!seen.has(key)) {
          seen.add(key);
          sections.get(currentKey)!.lines.push(leadIn.rest);
        }
        continue;
      }

      if (suppressingNoFindingSection) continue;
      if (options.suppressNoFindingVerdicts && isNoFindingVerdict(line)) continue;

      const key = `${currentKey || 'top'}:${summaryLineKey(line)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if (currentKey) {
        sections.get(currentKey)!.lines.push(line);
      } else {
        let topBlock: string[];
        const previousBlock = blocks[blocks.length - 1];
        if (previousBlock?.type === 'top') {
          topBlock = previousBlock.lines;
        } else {
          topBlock = [];
          blocks.push({ type: 'top', lines: topBlock });
        }
        topBlock.push(line);
      }
    }
  }

  const out: string[] = [];
  for (const block of blocks) {
    const lines =
      block.type === 'top'
        ? block.lines
        : [sections.get(block.key)!.header, ...sections.get(block.key)!.lines];
    if (lines.length === 0 || (block.type === 'section' && lines.length === 1)) continue;
    if (out.length > 0) out.push('');
    out.push(...lines);
  }

  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] !== '') break;
    out.pop();
  }
  return out.join('\n');
}

export function formatSummaryMarkdown(
  summary: string,
  options: { suppressNoFindingVerdicts?: boolean } = {},
): string {
  const out: string[] = [];
  let suppressingNoFindingSection = false;
  let pendingHeader = '';

  const pushFormattedLine = (line: string): void => {
    if (pendingHeader) {
      out.push(formatSummaryLine(pendingHeader));
      pendingHeader = '';
    }
    out.push(formatSummaryLine(line));
  };

  for (const raw of summary.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) {
      if (pendingHeader) continue;
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (isCategoryHeader(line)) {
      if (options.suppressNoFindingVerdicts && isNoFindingVerdict(line)) {
        pendingHeader = '';
        suppressingNoFindingSection = true;
        continue;
      }
      if (options.suppressNoFindingVerdicts) {
        pendingHeader = line;
        suppressingNoFindingSection = false;
        continue;
      }
      suppressingNoFindingSection = false;
    } else if (suppressingNoFindingSection) {
      continue;
    }
    if (options.suppressNoFindingVerdicts && isNoFindingVerdict(line)) {
      suppressingNoFindingSection = false;
      continue;
    }
    pushFormattedLine(line);
  }
  if (pendingHeader && !options.suppressNoFindingVerdicts)
    out.push(formatSummaryLine(pendingHeader));
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

export const PARTIAL_COVERAGE_REASON = 'cut short, partial findings included';

/** Main review passes: the single session, a shard, or the fresh-session retry of either. */
export const isMainReviewLabel = (label: string): boolean =>
  /^review(-shard-\d+)?(-retry)?$/.test(label);

export interface IncompleteSession {
  label: string;
  reason: string;
}

export function reviewCoverageSessions(sessions: IncompleteSession[]): IncompleteSession[] {
  return sessions.filter(({ label }) => label !== 'changes-since-last-review');
}

/** Footer-safe reason: the raw error may carry provider text and stays in the log. */
export function describeIncompleteReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const grace = /after-grace(?: \((\d+)s\))?/.exec(message);
  if (grace)
    return grace[1]
      ? `cut off ${grace[1]}s after the main review`
      : 'cut off after the main review';
  if (/timed?\s*out|did not finish within|deadline/i.test(message)) return 'timed out';
  return 'failed';
}

export function describeMainCoverageGap(
  cutOffPages: number,
  totalPages: number,
  files: { path: string; hunks: number; totalHunks: number }[],
): string {
  const pages = `${cutOffPages} of ${totalPages} page${totalPages === 1 ? '' : 's'} cut off, timed out or empty`;
  if (!files.length) return pages;
  const listed = files.map(({ path, hunks, totalHunks }) =>
    hunks === totalHunks ? `\`${path}\`` : `\`${path}\` (${hunks} of ${totalHunks} hunks)`,
  );
  return `${pages}; not fully reviewed: ${formatFileList(listed)}`;
}

export function formatIncompleteCoverage(sessions: readonly IncompleteSession[]): string {
  if (sessions.length === 0) return '';
  const verificationFailed = sessions.some(
    ({ label }) => label === 'finding-verification' || label === 'late-finding-verification',
  );
  const groups = new Map<string, IncompleteSession[]>();
  for (const session of sessions) {
    const label = isMainReviewLabel(session.label)
      ? 'review'
      : session.label.replace(/-page-\d+$/, '');
    const group = groups.get(label) ?? [];
    group.push(session);
    groups.set(label, group);
  }
  const list = [...groups].map(([label, group]) => {
    const name = label === 'review' ? 'Main review' : label.replaceAll('-', ' ');
    const reason =
      group.find((session) => session.label === label)?.reason ??
      [...new Set(group.map((session) => session.reason))].join('; ');
    const pages = group.filter((session) => /-page-\d+$/.test(session.label)).length;
    return `- **${name[0].toUpperCase()}${name.slice(1)}:** ${reason}${pages ? `; ${pages} page${pages === 1 ? '' : 's'} incomplete` : ''}.`;
  });
  const main = sessions.some(({ label }) => isMainReviewLabel(label)) ? 'cut short' : 'completed';
  return [
    `⚠️ **Review incomplete.** Main review ${main}.`,
    '',
    ...list,
    '',
    `Findings from completed passes and any recovered from passes cut short were retained.${verificationFailed ? ' Candidates with incomplete verification remain in run diagnostics.' : ''}`,
  ].join('\n');
}

export function getMergeGuidance(
  findings: Pick<Finding, 'severity' | 'kind' | 'confidence' | 'verificationUncertain'>[],
  incomplete: boolean,
): {
  state: string;
  mergeGuidance: string;
} {
  const hasBlockingFinding = findings.some(
    (finding) =>
      !isUnresolvedFinding(finding) && SEVERITY_RANK[finding.severity] <= SEVERITY_RANK.P2,
  );
  if (hasBlockingFinding) {
    return {
      state: 'Needs changes before approval',
      mergeGuidance: 'Address the P0/P1/P2 findings before treating this PR as ready to approve.',
    };
  }

  if (incomplete) {
    return {
      state: 'Review incomplete',
      mergeGuidance: 'Do not treat incomplete coverage as an all-clear result.',
    };
  }

  if (findings.some(isUnresolvedFinding)) {
    return {
      state: 'Unverified concerns remain',
      mergeGuidance:
        'Some candidates could not be substantiated. Do not treat this review as an all-clear result.',
    };
  }

  if (findings.length === 0) {
    return {
      state: 'Good to go from jbot-review',
      mergeGuidance: 'No new findings were found in this review run.',
    };
  }

  return {
    state: 'Mergeable with non-blocking comments',
    mergeGuidance: 'Only P3/nit findings were found; jbot-review does not consider these blocking.',
  };
}

export function buildSeverityTable(
  findings: Pick<Finding, 'severity' | 'kind' | 'confidence' | 'verificationUncertain'>[],
): string[] {
  const graded = findings.filter((finding) => !isUnresolvedFinding(finding));
  const counts = countBySeverity(graded);
  const unverified = findings.length - graded.length;
  return [
    `| Total | P0 | P1 | P2 | P3 | nit |${unverified ? ' Unverified |' : ''}`,
    `| ---: | ---: | ---: | ---: | ---: | ---: |${unverified ? ' ---: |' : ''}`,
    `| ${findings.length} | ${counts.P0} | ${counts.P1} | ${counts.P2} | ${counts.P3} | ${counts.nit} |${unverified ? ` ${unverified} |` : ''}`,
    ...(unverified ? ['', 'Unverified concerns are excluded from the severity counts.'] : []),
  ];
}

function countBySeverity(findings: Pick<Finding, 'severity'>[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { P0: 0, P1: 0, P2: 0, P3: 0, nit: 0 };
  for (const finding of findings) {
    counts[finding.severity] += 1;
  }
  return counts;
}

export function candidateDiagnostics(headSha: string | undefined, findings: Finding[]) {
  return {
    schemaVersion: 1,
    headSha,
    candidates: findings.filter(isUnresolvedFinding).map((finding) => ({
      status: finding.verificationUnavailable
        ? 'not-completed'
        : finding.verificationUncertain
          ? 'inconclusive'
          : 'not-verified',
      ...finding,
    })),
  };
}

/**
 * Refuted candidates for run diagnostics, rendered by `render` with the most severe
 * first: as many as keep the whole rendered text within `maxBytes`.
 */
export function refutedDiagnostics(
  headSha: string | undefined,
  dropped: VerdictApplication['dropped'],
  sessions: Map<string, string>,
  maxBytes: number,
  render: (payload: unknown) => string,
): string {
  const records = [...dropped]
    .sort((a, b) => SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity])
    .map(({ finding, reason, refutedBy }) => ({
      ...finding,
      session: finding.id === undefined ? undefined : sessions.get(finding.id),
      verifierReason: reason,
      refutedBy,
    }));
  const text = (kept: number) =>
    render({
      schemaVersion: 1,
      headSha,
      refuted: records.slice(0, kept),
      omitted: records.length - kept,
    });
  let fits = 0;
  for (let low = 1, high = records.length; low <= high;) {
    const mid = (low + high) >> 1;
    if (Buffer.byteLength(text(mid)) <= maxBytes) low = (fits = mid) + 1;
    else high = mid - 1;
  }
  return text(fits);
}
