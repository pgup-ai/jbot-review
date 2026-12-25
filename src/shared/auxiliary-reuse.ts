import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { SEVERITY_RANK } from './filter.ts';
import { COMPARE_FILES_CAP, type PrFile } from './github.ts';
import { VALID_SEVERITIES, type Severity } from './types.ts';

const execFileAsync = promisify(execFile);
const MARKER = /<!-- jbot-review:auxiliary:(\[[^\n]*\]) -->/;

export interface AuxiliaryBaseline {
  session: string;
  head: string;
  base: string;
  policy: string;
  /** The severity floor the pass published at, kept out of `policy`. */
  minSeverity?: Severity;
}

/** A looser or equal floor published everything the current one would; an unknown floor may not have. */
export function baselineCoversPolicy(
  baseline: { policy: string; minSeverity?: Severity },
  policy: string,
  minSeverity: Severity,
): boolean {
  return (
    baseline.policy === policy &&
    baseline.minSeverity !== undefined &&
    SEVERITY_RANK[baseline.minSeverity] >= SEVERITY_RANK[minSeverity]
  );
}

export function auxiliaryPolicy(value: unknown): string {
  // Bump when scheduling semantics change without changing the assembled prompts.
  return createHash('sha256')
    .update(JSON.stringify([1, value]))
    .digest('hex');
}

export function auxiliaryBaselines(body: string): AuxiliaryBaseline[] {
  // Only the driver's footer is authoritative; model-written summaries precede it.
  const footer = body.lastIndexOf('</sup>');
  if (footer < 0) return [];
  const match = body.slice(footer + 6).match(MARKER);
  if (!match) return [];
  try {
    const rows: unknown = JSON.parse(match[1]);
    if (!Array.isArray(rows) || rows.length > 10) return [];
    return rows.filter(
      (row): row is AuxiliaryBaseline =>
        row &&
        typeof row.session === 'string' &&
        /^(review-[a-z]+|guideline-compliance)$/.test(row.session) &&
        typeof row.head === 'string' &&
        /^[a-f0-9]{40}$/.test(row.head) &&
        typeof row.base === 'string' &&
        /^[a-f0-9]{40}$/.test(row.base) &&
        typeof row.policy === 'string' &&
        /^[a-f0-9]{64}$/.test(row.policy) &&
        (row.minSeverity === undefined || VALID_SEVERITIES.has(row.minSeverity)),
    );
  } catch {
    return [];
  }
}

export function withAuxiliaryBaselines(body: string, rows: AuxiliaryBaseline[]): string {
  return rows.length ? `${body}\n<!-- jbot-review:auxiliary:${JSON.stringify(rows)} -->` : body;
}

/** `files` undefined means check every file; empty means none changed. */
export async function planComplianceRecheck(input: {
  priorBody: string;
  policy: string;
  minSeverity: Severity;
  head: string;
  files: PrFile[];
  /** The base...head patches a completed pass audited. */
  audited: (base: string, head: string) => Promise<PrFile[]>;
  rulesChangedSince: (head: string) => Promise<boolean>;
}): Promise<{ reason: string; baseline?: AuxiliaryBaseline; files?: string[] }> {
  const baseline = auxiliaryBaselines(input.priorBody).find(
    (row) => row.session === 'guideline-compliance',
  );
  if (!baseline) return { reason: 'no-completed-baseline' };
  if (!baselineCoversPolicy(baseline, input.policy, input.minSeverity))
    return { reason: 'policy-changed', baseline };
  if (baseline.head === input.head) return { reason: 'same-head-rerun', baseline };
  if (await input.rulesChangedSince(baseline.head))
    return { reason: 'guidelines-changed', baseline };
  // The compare API lists at most 300 files; PRs that large always check every file.
  if (input.files.length >= COMPARE_FILES_CAP) return { reason: 'large-pr', baseline };
  // The audited diff, not today's base: a retargeted PR must not carry over files it never had.
  const audited = await input.audited(baseline.base, baseline.head).catch(() => undefined);
  if (!audited) return { reason: 'history-unavailable', baseline };
  // Only +/- lines count: merging the base branch shifts hunks and context, not the PR's edits.
  const edits = (patch?: string) =>
    patch
      ?.split('\n')
      .filter((line) => /^[+-]/.test(line))
      .join('\n');
  const prior = new Map(audited.map((file) => [file.filename, edits(file.patch)]));
  const files = input.files
    .filter((file) => !file.patch || prior.get(file.filename) !== edits(file.patch))
    .map((file) => file.filename);
  if (files.length === input.files.length) return { reason: 'every-file-changed', baseline };
  return {
    reason: files.length ? 'edits-since-review' : 'no-edits-since-review',
    baseline,
    files,
  };
}

/** The rule sources compliance's change check watches: the documents its prompt delivers, plus `always`. */
export function complianceRuleSources<T extends { paths: string[]; prEdited: string[] }>(
  rules: T,
  delivered: Set<string>,
  always: string[],
): T {
  const watched = (path: string) => delivered.has(path) || always.includes(path);
  return { ...rules, paths: rules.paths.filter(watched), prEdited: rules.prEdited.filter(watched) };
}

export function isRoutineDocumentation(paths: string[]): boolean {
  return (
    paths.length > 0 &&
    paths.every((path) =>
      /^(?:(?:.*\/)?(?:readme|changelog)\.(?:md|rst|adoc)|docs\/audits\/[^\n]+\.md)$/i.test(path),
    )
  );
}

export async function planAuxiliaryReuse(input: {
  workspace: string;
  base?: string;
  head?: string;
  reviewedHead?: string;
  policyFor: (session: string) => string;
  minSeverity: Severity;
  sessions: string[];
  priorBodies: string[];
  guidelineFollowup?: { baseline: string; coveredByMain: boolean };
  rulesChangedSince: (head: string) => Promise<boolean>;
}): Promise<Array<{ session: string; reason: string; baseline?: AuxiliaryBaseline }>> {
  const latest = input.priorBodies.at(-1) ?? '';
  const prior = auxiliaryBaselines(latest);
  const deltas = new Map<string, Promise<string>>();
  return Promise.all(
    input.sessions.map(async (session) => {
      const baseline = [...prior].reverse().find((row) => row.session === session);
      let reason: string;
      if (!baseline) reason = 'no-completed-baseline';
      else if (baseline.base !== input.base) reason = 'base-changed';
      else if (!baselineCoversPolicy(baseline, input.policyFor(session), input.minSeverity))
        reason = 'policy-changed';
      else if (!input.head || baseline.head === input.head || input.reviewedHead === input.head)
        reason = 'explicit-rerun';
      else if (await input.rulesChangedSince(baseline.head)) reason = 'guidelines-changed';
      else if (session === 'guideline-compliance' && input.guidelineFollowup) {
        reason =
          baseline.head !== input.guidelineFollowup.baseline
            ? 'guideline-baseline-mismatch'
            : input.guidelineFollowup.coveredByMain
              ? 'global-guidelines-in-main'
              : 'relevant-guidelines';
      } else {
        let delta = deltas.get(baseline.head);
        if (!delta) {
          const git = (...args: string[]) =>
            execFileAsync('git', args, {
              cwd: input.workspace,
              timeout: 1500,
              maxBuffer: 1024 * 1024,
            });
          delta = git('merge-base', '--is-ancestor', baseline.head, input.head)
            .then(() =>
              git(
                'diff',
                '--no-ext-diff',
                '--no-textconv',
                '--name-only',
                '--no-renames',
                '-z',
                baseline.head,
                input.head!,
                '--',
              ),
            )
            .then(({ stdout }) =>
              isRoutineDocumentation(stdout.split('\0').filter(Boolean))
                ? 'documentation-only'
                : 'relevant-changes',
            )
            .catch(() => 'history-unavailable');
          deltas.set(baseline.head, delta);
        }
        reason = await delta;
      }
      return {
        session,
        reason,
        ...(['documentation-only', 'global-guidelines-in-main'].includes(reason)
          ? { baseline }
          : {}),
      };
    }),
  );
}
