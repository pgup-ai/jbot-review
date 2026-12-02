import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { COMPARE_FILES_CAP, type PrFile } from './github.ts';

const execFileAsync = promisify(execFile);
const MARKER = /<!-- jbot-review:auxiliary:(\[[^\n]*\]) -->/;

export interface AuxiliaryBaseline {
  session: string;
  head: string;
  base: string;
  policy: string;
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
        /^[a-f0-9]{64}$/.test(row.policy),
    );
  } catch {
    return [];
  }
}

export function withAuxiliaryBaselines(body: string, rows: AuxiliaryBaseline[]): string {
  return rows.length ? `${body}\n<!-- jbot-review:auxiliary:${JSON.stringify(rows)} -->` : body;
}

/**
 * `files` undefined means check every file against every rule; empty means none changed.
 * With `fullDocs`, those rule documents changed since the baseline and are checked against every
 * file, and the rest only against `files`.
 */
export async function planComplianceRecheck(input: {
  priorBody: string;
  policy: string;
  head: string;
  files: PrFile[];
  /** The base...head patches a completed pass audited. */
  audited: (base: string, head: string) => Promise<PrFile[]>;
  /** Paths of the rule documents the pass checks. */
  ruleDocs: string[];
  /** Rule sources changed since a head, plus documents that pass never loaded; undefined when unknown. */
  changedRules: (head: string) => Promise<string[] | undefined>;
}): Promise<{
  reason: string;
  baseline?: AuxiliaryBaseline;
  files?: string[];
  fullDocs?: string[];
}> {
  const baseline = auxiliaryBaselines(input.priorBody).find(
    (row) => row.session === 'guideline-compliance',
  );
  if (!baseline) return { reason: 'no-completed-baseline' };
  if (baseline.policy !== input.policy) return { reason: 'policy-changed', baseline };
  if (baseline.head === input.head) return { reason: 'same-head-rerun', baseline };
  const full = { reason: 'guidelines-changed', baseline };
  const changed = await input.changedRules(baseline.head);
  if (!changed) return full;
  // A changed control file or rule-checks list reshapes every document's rules.
  if (
    changed.length &&
    (changed.some((path) => !input.ruleDocs.includes(path)) ||
      input.ruleDocs.every((path) => changed.includes(path)))
  )
    return full;
  const fullDocs = changed.length ? changed : undefined;
  // Without the files' own edits, changed rules mean every document is checked against every file.
  const unnarrowed = (reason: string) => (fullDocs ? full : { reason, baseline });
  // The compare API lists at most 300 files; PRs that large always check every file.
  if (input.files.length >= COMPARE_FILES_CAP) return unnarrowed('large-pr');
  // The audited diff, not today's base: a retargeted PR must not carry over files it never had.
  const audited = await input.audited(baseline.base, baseline.head).catch(() => undefined);
  if (!audited) return unnarrowed('history-unavailable');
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
  if (files.length === input.files.length) return unnarrowed('every-file-changed');
  if (fullDocs) return { reason: 'guideline-documents-changed', baseline, files, fullDocs };
  return {
    reason: files.length ? 'edits-since-review' : 'no-edits-since-review',
    baseline,
    files,
  };
}

export interface ComplianceGroup {
  files: 'every' | 'edited';
  docs: 'every' | 'changed' | 'unchanged';
}

/** The page groups a recheck plan allows: `full` always, `split` only when documents changed. */
export function complianceGroups(plan: { files?: string[]; fullDocs?: string[] }): {
  full: ComplianceGroup[];
  split?: ComplianceGroup[];
} {
  const edited = Boolean(plan.files?.length);
  if (!plan.fullDocs) return { full: [{ files: edited ? 'edited' : 'every', docs: 'every' }] };
  // Without the split, changed rules reach every file.
  return {
    full: [{ files: 'every', docs: 'every' }],
    split: [
      { files: 'every', docs: 'changed' },
      ...(edited ? [{ files: 'edited' as const, docs: 'unchanged' as const }] : []),
    ],
  };
}

/**
 * Each page repeats the PR context, and pages run in parallel. The per-document split pays when it
 * adds no page, or when its extra page buys a slowest page at least a quarter smaller. Arguments are
 * each plan's page prompt sizes; unplannable means undefined.
 */
export function documentSplitPays(split?: number[], full?: number[]): boolean {
  // An empty split checks nothing, so it never replaces the full recheck.
  if (!split?.length) return false;
  if (!full || split.length <= full.length) return true;
  return Math.max(...split) <= 0.75 * Math.max(...full);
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
      else if (baseline.policy !== input.policyFor(session)) reason = 'policy-changed';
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
