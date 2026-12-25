import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { posix } from 'node:path';
import { baselineCoversPolicy } from './auxiliary-reuse.ts';
import { completedReviewHead, type PrFile } from './github.ts';
import { GIT_DIFF_ARGS, parseGitDiff } from './git.ts';
import {
  indexEvidenceSource,
  loadPathAliases,
  moduleBindings,
  moduleForms,
  moduleSpecifiers,
  opaqueModuleForms,
  parseSource,
  resolveEvidenceImport,
  JS_SOURCE,
  JS_GLOBS,
} from './evidence.ts';
import { PATH_PATTERNS } from './diff-context.ts';
import {
  applicableGuidelines,
  discoverBaseGuidelineDocs,
  isGuidelineSource,
  type DiscoveredGuidelines,
} from './review-context.ts';
import { VALID_SEVERITIES, type Severity } from './types.ts';

const exec = promisify(execFile);
const MARKER = /\n<!-- jbot-review:baseline:(\{[^\n]*\}) -->\n/;

export interface ReviewBaseline {
  head: string;
  base: string;
  policy: string;
  /** The severity floor the review published at, kept out of `policy`. */
  minSeverity?: Severity;
  /** Files with a concern verification left unresolved; the next follow-up reviews them again. */
  recheck?: string[];
}

export interface IncrementalReviewPlan {
  mode: 'full' | 'incremental';
  reason: string;
  reasonPath?: string;
  files: PrFile[];
  baseline?: string;
  shadow?: ShadowReviewPlan;
}

/** A candidate scope logged beside the real plan and never applied. */
interface ShadowReviewPlan {
  mode: 'full' | 'incremental';
  reason: string;
  files: string[];
  planningMs: number;
}

const BARREL = /(^|\/)index\.[cm]?[jt]sx?$/;

function gitWithin(workspace: string, deadline: () => number, maxBuffer = 2 * 1024 * 1024) {
  return async (...args: string[]) => {
    const timeout = deadline() - Date.now();
    if (timeout <= 0) throw new Error('Impact lookup budget exhausted');
    return (await exec('git', args, { cwd: workspace, timeout, maxBuffer })).stdout;
  };
}

/** PR files edited since the baseline plus PR files importing one, or a module a base merge changed. */
async function deltaImportersPlan(input: {
  workspace: string;
  files: PrFile[];
  head: string;
  edited: Set<string>;
  merged?: Set<string>;
}): Promise<ShadowReviewPlan> {
  const started = Date.now();
  const done = (mode: ShadowReviewPlan['mode'], reason: string, files: string[] = []) => ({
    mode,
    reason,
    files,
    planningMs: Date.now() - started,
  });
  const paths = new Set(input.files.map((file) => file.filename));
  if (!input.edited.size && !input.merged?.size) return done('full', 'broad-or-empty-followup');
  if ([...input.edited].some((path) => !paths.has(path)))
    return done('full', 'change-outside-current-pr-diff');
  const git = gitWithin(input.workspace, () => started + 10_000, 32 * 1024 * 1024);
  const repo = new Set(
    (await git('ls-tree', '-r', '--name-only', '-z', input.head)).split('\0').filter(Boolean),
  );
  const aliases = await loadPathAliases((file) => git('show', `${input.head}:${file}`));
  const targets = new Set([...input.edited, ...(input.merged ?? [])]);
  // A deleted file resolves only against the edits themselves.
  const resolve = (path: string, specifier: string) =>
    resolveEvidenceImport(path, specifier, repo, aliases) ??
    resolveEvidenceImport(path, specifier, targets, aliases);
  // Parsed once per path: a barrel reached by many importers is read and parsed a single time.
  const parsed = new Map<string, Promise<string[] | undefined>>();
  const loads = (path: string) => {
    if (!parsed.has(path))
      parsed.set(
        path,
        (repo.has(path) ? git('show', `${input.head}:${path}`) : Promise.resolve('')).then(
          (text) => {
            // A file that does not parse counts as reaching the edits: over-selecting beats a miss.
            try {
              return moduleSpecifiers(path, text);
            } catch {
              return undefined;
            }
          },
        ),
      );
    return parsed.get(path)!;
  };
  // Only index barrels are followed: reading every imported module would exhaust the budget.
  const reaches = async (path: string, depth = 0): Promise<boolean> => {
    if (targets.has(path)) return true;
    if (depth >= 3 || !BARREL.test(path)) return false;
    const specifiers = await loads(path);
    if (!specifiers) return true;
    for (const specifier of specifiers) {
      const next = resolve(path, specifier);
      if (next && (await reaches(next, depth + 1))) return true;
    }
    return false;
  };
  const selected = new Set(input.edited);
  for (const { filename } of input.files) {
    if (selected.size * 2 >= paths.size) break;
    if (selected.has(filename) || !JS_SOURCE.test(filename)) continue;
    const specifiers = await loads(filename);
    if (!specifiers) selected.add(filename);
    else
      for (const specifier of specifiers) {
        const target = resolve(filename, specifier);
        if (target && (await reaches(target))) {
          selected.add(filename);
          break;
        }
      }
  }
  if (!selected.size) return done('full', 'broad-or-empty-followup');
  // Half the PR or more saves little over a full review.
  if (selected.size * 2 >= paths.size) return done('full', 'broad-impact');
  return done(
    'incremental',
    'delta-importers',
    input.files.map((file) => file.filename).filter((path) => selected.has(path)),
  );
}

export function reviewBaseline(body: string): ReviewBaseline | undefined {
  const footer = body.lastIndexOf('</sup>');
  const match = footer >= 0 && body.slice(footer + 6).match(MARKER);
  const head = completedReviewHead(body) ?? completedReviewHead(body, 'incremental');
  if (!match || !head) return;
  try {
    const row = JSON.parse(match[1]) as ReviewBaseline;
    if (
      row.head === head &&
      /^[a-f0-9]{40}$/.test(row.base) &&
      /^[a-f0-9]{64}$/.test(row.policy) &&
      (row.minSeverity === undefined || VALID_SEVERITIES.has(row.minSeverity)) &&
      (row.recheck === undefined ||
        (Array.isArray(row.recheck) && row.recheck.every((path) => typeof path === 'string')))
    )
      return row;
  } catch {
    return undefined;
  }
}

export function withReviewBaseline(body: string, baseline?: ReviewBaseline): string {
  return baseline ? `${body}\n<!-- jbot-review:baseline:${JSON.stringify(baseline)} -->` : body;
}

function indexImpactSource(path: string, text: string) {
  return {
    ...indexEvidenceSource(path, text),
    // Only module-level bindings can link files: nested locals such as `line` or `event` match unrelated files by name.
    declarations: [...new Set(moduleBindings(path, text).map((binding) => binding.exported))],
  };
}

export function impactedReviewFiles(
  files: PrFile[],
  changed: string[],
  sources: Map<string, string[]>,
): PrFile[] {
  const indexes = new Map(
    [...sources].map(([path, texts]) => [path, texts.map((text) => indexImpactSource(path, text))]),
  );
  const paths = new Set(files.map((file) => file.filename));
  const selected = new Set(changed);
  let grew = true;
  while (grew) {
    grew = false;
    const symbols = new Set(
      [...selected].flatMap((path) => indexes.get(path)!.flatMap((index) => index.declarations)),
    );
    const uses = new Set(
      [...selected].flatMap((path) =>
        indexes
          .get(path)!
          .flatMap((index) => [
            ...index.uses.map((use) => use.symbol),
            ...index.imports.map((binding) => binding.imported),
          ]),
      ),
    );
    const dependencies = new Set(
      [...selected].flatMap((path) =>
        indexes
          .get(path)!
          .flatMap((index) =>
            index.imports.map((binding) => resolveEvidenceImport(path, binding.from, paths)),
          ),
      ),
    );
    const directories = new Set([...selected].map((path) => posix.dirname(path)));
    for (const file of files) {
      if (selected.has(file.filename)) continue;
      if (
        directories.has(posix.dirname(file.filename)) ||
        dependencies.has(file.filename) ||
        indexes
          .get(file.filename)!
          .some(
            (index) =>
              index.uses.some((use) => symbols.has(use.symbol)) ||
              index.imports.some(
                (binding) =>
                  symbols.has(binding.imported) ||
                  selected.has(resolveEvidenceImport(file.filename, binding.from, paths) ?? ''),
              ) ||
              index.declarations.some((symbol) => uses.has(symbol)),
          )
      ) {
        selected.add(file.filename);
        grew = true;
      }
    }
  }
  return files.filter((file) => selected.has(file.filename));
}

// Prose only: .mdx and .svg can import or be imported, so they stay unsupported.
const PROSE_FILE = /\.(md|markdown|rst|adoc|txt)$/i;
// Documents, unlike .txt, which tools read as input: requirements.txt, robots.txt.
const DOCUMENT_FILE = /\.(md|markdown|rst|adoc)$/i;
// Generated snapshots no code imports: Jest's (its spec's expected output) and MikroORM's schema.
const JEST_SNAPSHOT = /^(.*\/)?__snapshots__\/([^/]+)\.snap$/;
const SNAPSHOT_FILE = /(^|\/)migrations\/\.snapshot-[^/]+\.json$/;
const CLIENT_ROUTE_PAGE = /(^|\/)routes?\/.*\.[jt]sx$/i;
// A Remix action or loader, or a TanStack Start server function, makes a route page an endpoint.
const SERVER_ROUTE =
  /^\s*export\s+(?:async\s+)?(?:function|const|let)\s+(?:action|loader)\b|^\s*export\s*\{[^}]*\b(?:action|loader)\b|\bcreateServerFn\b/m;
// Data formats that import nothing (unlike MDX or Vue); one can still name a script it runs.
const CONFIG_FILE = /\.(json[c5]?|ya?ml|toml|ini|lock)$/i;
// Recorded test data, unlike config JSON such as package.json, whose scripts can call changed code.
const JSON_FIXTURE = /(^|\/)(fixtures|__fixtures__)\/(.*\/)?(?!package\.json$)[^/]+\.json$/i;
// Data kept with docs, such as an email template a person uploads; unlike docs/tsconfig.json,
// docs/tslint.json, docs/mkdocs.yml or a dotfile, no tool loads it by name, so code reading it has
// to name its file or directory.
const DOCS_DATA =
  /^docs\/(.*\/)?(?!\.|(package|package-lock|npm-shrinkwrap|pnpm-lock|project|nx|lerna|renovate|tslint|dprint|typedoc|biome|deno|turbo|vercel|mkdocs|docker-compose|compose|pnpm-workspace)\.|[^/]*(config|[-_]rc)\.)[^/]+\.(json[c5]?|ya?ml)$/i;
// Code reads a dotenv value by its key, not an import; a follow-up selects the key's readers.
const DOTENV_FILE = /(^|\/)\.env(\.[\w-]+)*$/;
// A .env.ts module or .env.example.md doc is code or prose, not a dotenv file.
const isDotenv = (path: string) =>
  DOTENV_FILE.test(path) && !JS_SOURCE.test(path) && !PROSE_FILE.test(path);
// Bare test/ and spec/ directories are ambiguous (a route, an API contract), so only these count;
// a package's src/test/ holds shared test helpers, except under a Next.js app/ router, which serves
// any folder not prefixed with an underscore.
const TEST_FILE =
  /(^|\/)__tests__\/|^(?!(.*\/)?app\/.*src\/test\/)(.*\/)?src\/test\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
// A test case by name; a helper under __tests__/ can be imported by specs elsewhere.
const TEST_CASE = /\.(test|spec)\.[cm]?[jt]sx?$/i;

// Type, build, lint and coverage directives can carry references themselves.
const COMMENT_DIRECTIVE =
  /@|[#<>]|\b(?:eslint|tslint|biome|prettier|istanbul|c8|v8|webpack\w*|vite|rollup|deno|bun|jsx|flow|globals?|exported|sourceMappingURL|sourceURL)\b/i;

function isProseComment(path: string, before: string, line: number, removed: string): boolean {
  if (COMMENT_DIRECTIVE.test(removed)) return false;
  try {
    return !!parseSource(path, before).comments?.some(
      ({ loc, start, end }, i, comments) =>
        loc?.start.line === line &&
        loc.end.line === line &&
        before.slice(start, end) === removed.trim() &&
        // Removing a comment between a directive and its target can activate the directive.
        (i === 0 || before.slice(comments[i - 1].end, start).trim() !== ''),
    );
  } catch {
    return false;
  }
}

function mentionsOnlyInComments(
  path: string,
  text: string,
  reference: RegExp,
  mayLoadChangedModule: (from: string) => boolean,
): boolean {
  if (text.includes('\0') || !reference.test(text)) return false;
  const tree = parseSource(path, text);
  const comments = tree.comments ?? [];
  let start = 0;
  for (const comment of comments) {
    if (COMMENT_DIRECTIVE.test(comment.value)) continue;
    if (comment.start == null || comment.end == null) return false;
    if (reference.test(text.slice(start, comment.start))) return false;
    start = comment.end;
  }
  return (
    start > 0 &&
    !reference.test(text.slice(start)) &&
    !moduleForms(tree, true).some((from) => from !== undefined && mayLoadChangedModule(from))
  );
}

interface GuideGuidance {
  current: DiscoveredGuidelines;
  ruleSources: readonly string[];
  changedFiles: string[];
  discover: (files: string[]) => Promise<DiscoveredGuidelines>;
}

export async function guideChangesGuidance(
  path: string,
  added: boolean,
  { current, ruleSources, changedFiles, discover }: GuideGuidance,
): Promise<boolean> {
  if (
    current.budgetExhausted ||
    ruleSources.includes(path) ||
    current.referenced.includes(path) ||
    current.required?.includes(path)
  )
    return true;
  if (!added) return false;
  // A new PR path can activate scoped guidance even when the document itself is ordinary prose.
  const previousFiles = changedFiles.filter((file) => file !== path);
  return !isDeepStrictEqual(
    current,
    applicableGuidelines(await discover(previousFiles), previousFiles),
  );
}

/** Full-scope reasons the stored baseline caused; only a posted review body records a new one. */
export const BASELINE_REFRESH_REASONS: ReadonlySet<string> = new Set([
  'no-completed-baseline',
  'policy-changed',
  'guidelines-changed',
]);

export async function planIncrementalReview(input: {
  workspace: string;
  files: PrFile[];
  head?: string;
  base?: string;
  policy: string;
  minSeverity: Severity;
  /** Prior jbot review bodies, oldest first. */
  priorBodies?: string[];
  forceFull?: boolean;
  worktree?: boolean;
  guidance?: GuideGuidance;
  rulesChangedSince: (head: string) => Promise<boolean>;
}): Promise<IncrementalReviewPlan> {
  let shadow: ShadowReviewPlan | undefined;
  const full = (reason: string): IncrementalReviewPlan => ({
    mode: 'full',
    reason,
    files: input.files,
    ...(shadow ? { shadow } : {}),
  });
  if (input.forceFull) return full('explicit-or-incomplete-review');
  // A later review with an incomplete session sets no baseline and does not erase an earlier
  // one: the follow-up still covers every change since it.
  const baseline = (input.priorBodies ?? []).map(reviewBaseline).reverse().find(Boolean);
  if (!baseline) return full('no-completed-baseline');
  if (!input.base) return full('base-changed');
  if (!baselineCoversPolicy(baseline, input.policy, input.minSeverity))
    return full('policy-changed');
  if (!input.head || input.head === baseline.head) return full('same-head-rerun');
  if (await input.rulesChangedSince(baseline.head)) return full('guidelines-changed');
  let deadline = Date.now() + 5000;
  const git = gitWithin(input.workspace, () => deadline);
  try {
    if (input.worktree && (await git('status', '--porcelain')).trim())
      return full('uncommitted-changes');
    // A base-branch merge or a rebase puts base commits in the head delta; only their edits to PR
    // files count. The tree diff below needs no ancestry, so an amend or a rebase is a follow-up too.
    // Compare merge bases, not base SHAs: a head reviewed behind an unchanged base can merge it later.
    const forks = await Promise.all(
      [
        [baseline.base, baseline.head],
        [input.base, input.head],
      ].map(async ([base, head]) => (await git('merge-base', base, head)).trim()),
    );
    // A base tip the PR has not merged can change code its unchanged files depend on.
    if (input.base !== baseline.base && forks[1] !== input.base) return full('base-changed');
    // A head rebuilt on an older base point turns base commits the review saw as base into PR
    // changes that the head-to-head diff below never shows; a rebased stack rewrites its base the same way.
    const rewritten =
      forks[0] !== forks[1] &&
      !(await git('merge-base', '--is-ancestor', forks[0], forks[1]).then(
        () => true,
        // Exit 1 means not an ancestor; any other failure is unreadable history.
        (error) => (error.code === 1 ? false : Promise.reject(error)),
      ));
    const merged =
      forks[0] === forks[1]
        ? undefined
        : new Set(
            (
              await git(
                'diff',
                '--no-ext-diff',
                '--no-renames',
                '--name-only',
                '-z',
                ...forks,
                '--',
              )
            )
              .split('\0')
              .filter(Boolean),
          );
    const delta = await git(
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-status',
      '-z',
      baseline.head,
      input.head,
      '--',
    );
    const paths = new Set(input.files.map((file) => file.filename));
    const entries = delta.split('\0').filter(Boolean);
    if (rewritten) {
      // Each file's change without hunk line numbers, which move with the base; the enclosing
      // function git names after them still tells a change moved elsewhere apart.
      const patches = async (base: string, head: string) =>
        new Map(
          parseGitDiff(await git(...GIT_DIFF_ARGS, '--no-renames', base, head, '--')).map(
            (file) => [file.filename, file.patch?.replace(/^@@ [^@]* @@/gm, '@@')],
          ),
        );
      const [before, after] = await Promise.all([
        patches(forks[0], baseline.head),
        patches(forks[1], input.head),
      ]);
      const edited = new Set(entries.filter((_, i) => i % 2));
      // The base under the PR may move, but a PR change it absorbed or added is unreviewed. A
      // patchless (binary or mode-only) change has no text to tell its versions apart.
      if (
        [...before.keys(), ...after.keys()].some(
          (path) =>
            (before.get(path) === undefined || before.get(path) !== after.get(path)) &&
            !edited.has(path),
        )
      )
        return full('base-changed');
    }
    // Prose the PR reverted to its base text has left the PR and loads nothing; ruleDocsChanged
    // settles what reverting a rule doc means for the guidance.
    const prose = entries.filter((path, i) => i % 2 && !paths.has(path) && PROSE_FILE.test(path));
    const unreverted = new Set(
      prose.length
        ? (
            await git(
              '--literal-pathspecs',
              'diff',
              '--no-ext-diff',
              '--name-only',
              '-z',
              forks[1],
              input.head,
              '--',
              ...prose,
            )
          ).split('\0')
        : [],
    );
    const touched: [status: string, path: string][] = [];
    for (let i = 0; i < entries.length; i += 2)
      if (
        (!merged?.has(entries[i + 1]) || paths.has(entries[i + 1])) &&
        (!prose.includes(entries[i + 1]) || unreverted.has(entries[i + 1]))
      )
        touched.push([entries[i], entries[i + 1]]);
    const shadowStarted = Date.now();
    shadow = await deltaImportersPlan({
      workspace: input.workspace,
      files: input.files,
      head: input.head,
      edited: new Set(touched.map(([, path]) => path)),
      merged,
    }).catch(() => ({
      mode: 'full' as const,
      reason: 'history-or-impact-unavailable',
      files: [],
      planningMs: Date.now() - shadowStarted,
    }));
    // The shadow's git time does not count against the real plan's budget.
    deadline += Date.now() - shadowStarted;
    const workflow = touched.find(([, path]) =>
      /^\.(github|depot)\/workflows\/[^/]+\.ya?ml$/i.test(path),
    );
    if (workflow) return { ...full('changed-workflow-config'), reasonPath: workflow[1] };
    // Only a single ordinary guide can bypass directory expansion. A rename also has a deletion.
    const [status, guide] = entries.length === 2 ? entries : [];
    const guideOnly =
      !merged?.size &&
      (status === 'A' || status === 'M') &&
      /^(?:docs|guides)\/(?:[\w-]+\/)*[\w-]+\.(?:md|markdown)$/i.test(guide) &&
      !/^(?:_|readme\.|index\.|summary\.|sidebar\.|toc\.)/i.test(posix.basename(guide)) &&
      input.guidance !== undefined &&
      !(await guideChangesGuidance(guide, status === 'A', input.guidance));
    const changed: string[] = [];
    // A new test file is loaded by the runner's glob, never by an import, and its Jest snapshot is
    // its output; a helper or setup file under __tests__/ can be named by config, so it does not count.
    const added: string[] = [];
    for (const [status, path] of touched) {
      if (status === 'A' && (TEST_CASE.test(path) || JEST_SNAPSHOT.test(path))) added.push(path);
      else if (status !== 'M' && !(guideOnly && status === 'A'))
        return full('added-removed-or-renamed-file');
      changed.push(path);
    }
    // A fix's own tests and documents don't make a follow-up broad.
    const broad = () =>
      changed.filter((path) => ![TEST_FILE, JEST_SNAPSHOT, DOCUMENT_FILE].some((p) => p.test(path)))
        .length > 3;
    // A base merge alone still reaches the PR files importing what it changed, selected below.
    if ((!changed.length && !merged?.size) || broad()) return full('broad-or-empty-followup');
    if (input.files.some((file) => !file.patch)) return full('unsupported-or-large-pr');
    const unsupported = input.files
      .map((file) => file.filename)
      .filter(
        (path) =>
          // Rule docs such as the governance routing YAML steer the reviewer, not the code.
          ![JS_SOURCE, PROSE_FILE, DOTENV_FILE, SNAPSHOT_FILE, JEST_SNAPSHOT].some((pattern) =>
            pattern.test(path),
          ) &&
          !isGuidelineSource(path) &&
          // An untouched fixture depends on no code; an edited one may be read by path.
          !(JSON_FIXTURE.test(path) && !changed.includes(path)),
      );
    const docsData = changed.filter((path) => DOCS_DATA.test(path));
    if (
      unsupported.some(
        (path) => (changed.includes(path) && !docsData.includes(path)) || !CONFIG_FILE.test(path),
      )
    )
      return full('unsupported-or-large-pr');
    // What a specifier loading a changed module contains: its file stem, or its directory for an index.
    const modules = [...changed.filter((path) => JS_SOURCE.test(path)), ...(merged ?? [])]
      .map((path) => {
        const stem = posix.basename(path).replace(/\.[^.]+$/, '');
        return stem === 'index' ? posix.basename(posix.dirname(path)) : stem;
      })
      .filter(Boolean);
    // Files at a ref matching a pattern. No match is git grep's exit 1, and a user's
    // color.ui=always would wrap paths in ANSI codes.
    const grep = async (ref: string, args: string[], ...pathspecs: string[]) =>
      (
        await git('grep', '--no-color', '-l', '-z', ...args, ref, '--', ...pathspecs).catch(
          (error) => (error.code === 1 ? '' : Promise.reject(error)),
        )
      )
        .split('\0')
        .filter(Boolean)
        .map((path) => path.slice(ref.length + 1));
    // Config such as a CI workflow loads code by path, not by import: an untouched file is safe while
    // it names no changed module as a whole word (so a script's built .js path counts), no changed
    // module's directory (so a core/*.js glob counts), and no other changed file by full path except
    // a document, which runs nothing (so a reviewer config naming its prompt file is safe).
    const loaded = [
      ...modules,
      ...changed.flatMap((path) => {
        const dir = posix.dirname(path);
        if (JS_SOURCE.test(path)) return dir === '.' ? [] : [dir];
        return DOCUMENT_FILE.test(path) ? [] : [path];
      }),
    ];
    if (
      unsupported.length &&
      loaded.length &&
      (
        await grep(
          input.head,
          ['-w', '-F', ...loaded.flatMap((term) => ['-e', term])],
          ...unsupported.map((path) => `:(literal)${path}`),
        )
      ).length
    )
      return full('unsupported-or-large-pr');
    // Only the document exemption lets a batch this size through, and no graph below follows a
    // link: another PR file naming a changed document by file name needs the full review.
    const others = input.files
      .map((file) => file.filename)
      .filter((path) => !changed.includes(path));
    if (
      changed.filter((path) => !TEST_FILE.test(path) && !JEST_SNAPSHOT.test(path)).length > 3 &&
      others.length &&
      (
        await grep(
          input.head,
          [
            '-w',
            '-F',
            ...changed
              .filter((path) => DOCUMENT_FILE.test(path))
              .flatMap((path) => ['-e', posix.basename(path)]),
          ],
          ...others.map((path) => `:(literal)${path}`),
        )
      ).length
    )
      return full('document-dependencies');
    // Code may name the file or list its directory or a parent: path.join parts, even on separate
    // lines, include a quoted 'docs'. Prose naming the file, such as its runbook, runs nothing but
    // joins the review so the two stay in step.
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const { head } = input;
    const mentions = async (args: string[]) =>
      docsData.length
        ? (await grep(head, ['-E', ...args])).filter((path) => !docsData.includes(path))
        : [];
    const docsNamed = await mentions(
      docsData.flatMap((path) => ['-e', literal(posix.basename(path))]),
    );
    const docsReaders = await mentions(
      docsData.flatMap((path) => [
        '-e',
        `(^|[^[:alnum:]_.-])${literal(posix.dirname(path))}([^[:alnum:]_.-]|$)`,
        // A walk or glob of a parent directory, such as './docs' or 'docs/*/*.json'.
        ...posix
          .dirname(path)
          .split('/')
          .flatMap((_, i, segments) => [
            '-e',
            `['"\`](\\.\\.?/)*${literal(segments.slice(0, i + 1).join('/'))}(/?|/[^'"\`]*\\*[^'"\`]*)['"\`]`,
          ]),
      ]),
    );
    if ([...docsNamed, ...docsReaders].some((path) => !PROSE_FILE.test(path)))
      return full('unsupported-or-large-pr');
    if (changed.some((path) => !paths.has(path))) return full('change-outside-current-pr-diff');
    // A test under a sensitive directory cannot change what that code does, and a monorepo
    // app's own name (apps/api, apps/auth) says nothing about the file inside it, nor does the
    // routes/ directory of a .tsx/.jsx page a client router (TanStack, React Router) renders.
    // Either side counts, so a follow-up that removes a server handler stays sensitive.
    const pages = new Set<string>();
    for (const path of changed) {
      if (!CLIENT_ROUTE_PAGE.test(path)) continue;
      const sides = added.includes(path) ? [input.head] : [baseline.head, input.head];
      const texts = await Promise.all(sides.map((ref) => git('show', `${ref}:${path}`)));
      if (!texts.some((text) => SERVER_ROUTE.test(text))) pages.add(path);
    }
    const sensitive = (path: string) => {
      const inner = path.replace(/^(?:apps|packages)\/[^/]+\//, '');
      const scoped = pages.has(path) ? inner.replace(/(^|\/)routes?\//gi, '$1') : inner;
      return (
        !TEST_FILE.test(path) &&
        !JEST_SNAPSHOT.test(path) &&
        [
          PATH_PATTERNS.security,
          PATH_PATTERNS.data,
          PATH_PATTERNS.api,
          PATH_PATTERNS.infra,
          PATH_PATTERNS.tooling,
        ].some((pattern) => pattern.test(scoped))
      );
    };
    if (changed.some(sensitive)) return full('sensitive-followup');
    if (guideOnly) {
      const slug = posix.parse(guide).name;
      // Readers may name the page without its extension or collect pages by directory or glob.
      const mentions = await grep(input.head, ['-i', '-w', '-F', '-e', slug]);
      const directories = posix.dirname(guide).split('/');
      const loaders = await grep(
        input.head,
        [
          '-i',
          '-E',
          '-e',
          `(^|[^[:alnum:]_-])(${directories.join('|')})(/[^[:alnum:]_./-]|[^[:alnum:]_./-]|$)`,
          '-e',
          '(^|[^[:alnum:]_-])\\.(md|markdown)([^[:alnum:]_-]|$)|mkdocs|docusaurus|vitepress|vuepress|readdir|walkdir|os\\.walk|\\*\\*/\\*([^[:alnum:]._-]|$)',
        ],
        '.',
        ...['md', 'markdown', 'rst', 'adoc', 'txt'].map((ext) => `:(exclude,icase)*.${ext}`),
      );
      const refs = status === 'A' ? [input.head] : [baseline.head, input.head];
      const modes = await Promise.all(
        refs.map((ref) => git('--literal-pathspecs', 'ls-tree', ref, '--', guide)),
      );
      // Git grep skips symlink blobs, including an alias for the guide or its parent directory.
      const treeModes = await git('ls-tree', '-r', '--format=%(objectmode)', input.head);
      const texts = await Promise.all(refs.map((ref) => git('show', `${ref}:${guide}`)));
      const standalone =
        !mentions.some((path) => path !== guide) &&
        !loaders.length &&
        !treeModes.includes('120000') &&
        texts.every((text) => text.trim() && !/^\s*(?:---|\+\+\+)[ \t]*(?:\r?\n|$)/.test(text)) &&
        modes.every((row) => row.startsWith('100644 blob '));
      if (standalone) {
        const files = input.files.filter(
          (file) => file.filename === guide || baseline.recheck?.includes(file.filename),
        );
        return files.length === input.files.length
          ? full('broad-impact')
          : {
              mode: 'incremental',
              reason: 'standalone-guide',
              files,
              baseline: baseline.head,
              shadow,
            };
      }
      return full('document-dependencies');
    }
    // Dotenv edits (`export KEY=` included) are checked by key below, and a new test's or a Jest
    // snapshot's lines are no contract change. An empty pathspec would diff every file.
    const code = changed.filter(
      (path) => !isDotenv(path) && !added.includes(path) && !JEST_SNAPSHOT.test(path),
    );
    const patch = code.length
      ? await git(
          '--literal-pathspecs',
          'diff',
          '--no-color',
          '--no-ext-diff',
          '--no-textconv',
          '--unified=0',
          baseline.head,
          input.head,
          '--',
          ...code,
        )
      : '';
    // Only an ordinary standalone comment disappeared. Check its parser range: a line
    // that looks exactly like a comment can be part of a template literal or JSX text.
    if (!merged?.size && changed.length === 1 && JS_SOURCE.test(changed[0])) {
      const hunk = patch.slice(patch.indexOf('\n@@ '));
      const removal =
        /^\n@@ -(\d+)(?:,1)? \+\d+,0 @@[^\n]*\n-([ \t]*(?:\/\/ |\/\*\* )[A-Za-z]+ [^\r\n]*?)\r?\n$/.exec(
          hunk,
        );
      if (removal && /^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/m.test(patch)) {
        const path = changed[0];
        const before = await git('show', `${baseline.head}:${path}`);
        if (isProseComment(path, before, Number(removal[1]), removal[2])) {
          return {
            mode: 'incremental',
            reason: 'comment-removal',
            files: input.files.filter(
              (file) => file.filename === path || baseline.recheck?.includes(file.filename),
            ),
            baseline: baseline.head,
            shadow,
          };
        }
      }
    }
    if (input.files.length > 80) return full('unsupported-or-large-pr');
    const edits = patch.split('\n').filter((line) => /^[+-](?![+-])/.test(line));
    const testCasesOnly = !merged?.size && changed.every((path) => TEST_CASE.test(path));
    // An export edit changes the contract and a computed load can reach anything; a static
    // import or a comment naming one does not, as both sides' imports feed the graph below.
    if (
      (!testCasesOnly && edits.length > 120) ||
      edits.some((line) => /^[+-]\s*export\b|\b(?:require|import)\s*\(/.test(line))
    )
      return full('broad-or-contract-change');
    const sources = new Map<string, string[]>();
    // The tree listing outgrows the default buffer in large monorepos.
    const listing = await gitWithin(input.workspace, () => deadline, 64 * 1024 * 1024)(
      'ls-tree',
      '-r',
      '--name-only',
      '-z',
      input.head,
    );
    const repo = new Set(listing.split('\0').filter(Boolean));
    let bytes = 0;
    for (const file of input.files) {
      // Prose and dotenv files carry no imports or wiring for the graph to follow.
      if (!JS_SOURCE.test(file.filename)) {
        sources.set(file.filename, ['', '']);
        continue;
      }
      // A file the PR deletes is read as the base has it, so links to what it removed still count.
      // Had the baseline kept it, the delta check above went full.
      const deleted = !repo.has(file.filename);
      const texts = await Promise.all(
        (deleted ? [forks[1], forks[1]] : [baseline.head, input.head]).map((ref) =>
          !deleted && ref === baseline.head && added.includes(file.filename)
            ? ''
            : git('show', `${ref}:${file.filename}`),
        ),
      );
      // A file the follow-up left unchanged is one text, held once: counting it twice kept large PRs full on every follow-up.
      const [before, after] = texts;
      bytes += Buffer.byteLength(after) + (before === after ? 0 : Buffer.byteLength(before));
      if (bytes > 2 * 1024 * 1024) return full('impact-context-too-large');
      sources.set(file.filename, before === after ? [after, after] : texts);
    }
    const edited = changed.flatMap((path) => sources.get(path)!);
    const aliases = await loadPathAliases((file) => git('show', `${input.head}:${file}`));
    for (const [path, texts] of sources) {
      // These forms defeat the simple declaration/reference expansion, except one naming a repo
      // module outside the PR and the merge, which cannot carry this follow-up's change. An
      // unchanged file had its full review at the baseline, so it counts only when it may load a
      // changed module: by name or resolved path (an alias need not name it), or through a
      // computed specifier or eval that could name anything.
      const forms = texts.flatMap((text) => opaqueModuleForms(path, text));
      const targets = forms.map((from) => from && resolveEvidenceImport(path, from, repo, aliases));
      if (
        targets.some((target) => !target || paths.has(target) || !!merged?.has(target)) &&
        (changed.includes(path) ||
          forms.includes('') ||
          targets.some(
            (target) => !!target && (changed.includes(target) || !!merged?.has(target)),
          ) ||
          texts.some((text) => modules.some((name) => text.includes(name))))
      )
        return full('unsupported-module-dependencies');
      // String-keyed wiring (events, queues, DI tokens) is invisible to the symbol graph. An
      // unchanged file counts only when a changed file names one of its keys, or a merge could.
      if (
        texts.some(
          (text) =>
            /@(?:OnEvent|EventPattern|MessagePattern|Process|Processor|SubscribeMessage|Inject)\(\s*['"`{[]|\.(?:emit|emitAsync|publish)\(\s*['"`]/.test(
              text,
            ) &&
            (changed.includes(path) ||
              !!merged?.size ||
              // A key passed as a constant could be any listener's or consumer's.
              edited.some((t) =>
                /(?:@(?:OnEvent|EventPattern|MessagePattern|Process|Processor|SubscribeMessage|Inject)|\.(?:emit|emitAsync|publish))\(\s*(?!['"`{[)\s])|\bprovide:\s*(?!['"`\s])/.test(
                  t,
                ),
              ) ||
              [
                ...text.matchAll(
                  /(?:@(?:OnEvent|EventPattern|MessagePattern|Process|Processor|SubscribeMessage|Inject)|\.(?:emit|emitAsync|publish))\(\s*[{[]?[^'"`)]*(['"`])([^'"`\n]*)\1/g,
                ),
              ].some(
                ([, , key]) => !key || key.includes('${') || edited.some((t) => t.includes(key)),
              )),
        )
      )
        return full('string-keyed-dependencies');
      // Relative imports resolve against the whole tree: an unchanged module outside the PR cannot
      // carry this follow-up's change. A default import is anonymous to the graph only when it
      // names a PR file.
      if (
        texts.some((text) =>
          indexEvidenceSource(path, text).imports.some((binding) =>
            binding.from.startsWith('.')
              ? !resolveEvidenceImport(path, binding.from, repo)
              : binding.imported === 'default' &&
                !!resolveEvidenceImport(path, binding.from, paths, aliases),
          ),
        )
      )
        return full('unresolved-import');
    }
    if (merged?.size) {
      // A PR file importing a module the merge changed can break without being edited.
      for (const [path, [, text]] of sources) {
        const hits = indexEvidenceSource(path, text).imports.flatMap(
          (binding) => resolveEvidenceImport(path, binding.from, merged, aliases) ?? [],
        );
        if (!hits.length) continue;
        // A merged change reaching a sensitive area gets the same full review as a sensitive edit.
        if ([path, ...hits].some(sensitive)) return full('sensitive-followup');
        if (!changed.includes(path)) changed.push(path);
      }
      if (!changed.length || broad()) return full('broad-or-empty-followup');
    }
    const dotenv = changed.filter(isDotenv);
    const lines = dotenv.length
      ? (
          await git(
            '--literal-pathspecs',
            'diff',
            '--no-color',
            '--no-ext-diff',
            '--no-textconv',
            '--unified=0',
            baseline.head,
            input.head,
            '--',
            ...dotenv,
          )
        )
          .split('\n')
          .filter((line) => /^[+-](?![+-])/.test(line) && !/^.\s*(#|$)/.test(line))
      : [];
    const keys = lines.map(
      (line) => line.match(/^.\s*(?:export\s+)?([A-Za-z_]\w*)\s*=/)?.[1] ?? '',
    );
    // A continuation line of a multiline value names no key to look up.
    if (keys.includes('')) return full('unsupported-or-large-pr');
    if (lines.length && edits.length + lines.length > 120) return full('broad-or-contract-change');
    const readsValue = (path: string) => !isDotenv(path) && !PROSE_FILE.test(path);
    // A computed key (env[name], env?.[name], env['A_' + b], env[`A_${b}`],
    // { [name]: v } = process.env) could be any changed key.
    const access = 'env[[:space:]]*(\\?\\.)?[[:space:]]*\\[[[:space:]]*';
    if (
      keys.length &&
      (
        await grep(input.head, [
          '-E',
          '-e',
          `${access}[^]'"\`[:space:]]`,
          '-e',
          `${access}['"][^]]*\\+`,
          '-e',
          `${access}\`[^\`]*\\$\\{`,
          '-e',
          '\\[[^]]+\\][[:space:]]*:[^=]*=[[:space:]]*[[:alnum:]_.]*env([^[:alnum:]_]|$)',
        ])
      ).some(readsValue)
    )
      return full('string-keyed-dependencies');
    const readers = keys.length
      ? (await grep(input.head, ['-w', '-F', ...keys.flatMap((key) => ['-e', key])])).filter(
          readsValue,
        )
      : [];
    if (readers.some((path) => !paths.has(path))) return full('references-outside-pr');
    // A reader's code is unchanged, so its own callers stay out of the graph: only the value moved.
    // An edited Jest snapshot is its spec's expected output, a link the import graph cannot see.
    const owners = changed.flatMap((path) => {
      const spec = path.match(JEST_SNAPSHOT);
      return spec ? [(spec[1] ?? '') + spec[2]] : [];
    });
    if (owners.some((spec) => !paths.has(spec))) return full('references-outside-pr');
    // What an edited test case imports was reviewed at the baseline, so one no PR file imports joins
    // the selection without spreading it; a snapshot's spec still spreads, standing in for the snapshot.
    const imported = new Set(
      [...sources].flatMap(([path, texts]) =>
        texts.flatMap((text) =>
          indexEvidenceSource(path, text).imports.map((binding) =>
            resolveEvidenceImport(path, binding.from, paths, aliases),
          ),
        ),
      ),
    );
    const tests = changed.filter(
      (path) => TEST_CASE.test(path) && !owners.includes(path) && !imported.has(path),
    );
    // Independent specs need no impact expansion, however many cases the follow-up adds.
    const standaloneTestsOnly = testCasesOnly && tests.length === changed.length;
    if (!standaloneTestsOnly && edits.length > 120) return full('broad-or-contract-change');
    const impacted = new Set(
      impactedReviewFiles(
        input.files,
        [...changed.filter((path) => !isDotenv(path) && !tests.includes(path)), ...owners],
        sources,
      ).map((file) => file.filename),
    );
    const files = input.files.filter(
      (file) => impacted.has(file.filename) || tests.includes(file.filename),
    );
    const selection = new Set([
      ...files.map((file) => file.filename),
      ...dotenv,
      ...readers,
      ...docsNamed.filter((path) => paths.has(path)),
    ]);
    if (selection.size === input.files.length || (!standaloneTestsOnly && selection.size > 8))
      return full('broad-impact');
    // A caller through an unchanged intermediary is outside the graph above.
    // Widen to a full review rather than trusting that incomplete graph.
    const terms = [
      ...new Set(
        // Prose has no declarations, and its name is no module anyone imports.
        files
          .filter((file) => JS_SOURCE.test(file.filename))
          .flatMap((file) => [
            posix.basename(file.filename).replace(/\.[^.]+$/, ''),
            ...sources
              .get(file.filename)!
              .flatMap((text) => indexImpactSource(file.filename, text).declarations),
          ]),
      ),
    ];
    if (terms.length > 100) return full('broad-impact');
    // That caller matters only when a PR file left out of the follow-up can load it; prose loads nothing.
    const leftOutCode = input.files.some(
      (file) =>
        !selection.has(file.filename) &&
        !baseline.recheck?.includes(file.filename) &&
        !PROSE_FILE.test(file.filename),
    );
    if (terms.length && leftOutCode) {
      const confirmed = new Set<string>();
      const literals = terms.map(literal);
      const reference = new RegExp(`(?<!\\w)(?:${literals.join('|')})(?!\\w)`);
      for (const ref of [baseline.head, input.head]) {
        const hits = await grep(
          ref,
          ['-w', '-F', ...terms.flatMap((term) => ['-e', term])],
          ...JS_GLOBS,
        );
        for (const path of hits) {
          if (paths.has(path) || confirmed.has(path)) continue;
          // Git treats embedded newlines as separate -e patterns.
          if (terms.some((term) => !term || term.includes('\n')))
            return full('references-outside-pr');
          const text = await git('show', `${ref}:${path}`);
          bytes += Buffer.byteLength(text);
          if (
            bytes > 2 * 1024 * 1024 ||
            !mentionsOnlyInComments(path, text, reference, (from) => {
              if (from.startsWith('node:')) return false;
              // A base merge can change alias resolution between the two trees. An external
              // intermediary or an unresolved loader can also reach the selected files.
              const target = from && resolveEvidenceImport(path, from, repo, aliases);
              return !!merged?.size || !target || !paths.has(target) || selection.has(target);
            })
          )
            return full('references-outside-pr');
          // The delta lists every changed path, including changes brought in by a base merge.
          if (!entries.includes(path)) confirmed.add(path);
        }
      }
    }
    return {
      mode: 'incremental',
      reason: merged?.size ? 'bounded-base-merge' : 'bounded-followup',
      files: input.files.filter(
        (file) => selection.has(file.filename) || !!baseline.recheck?.includes(file.filename),
      ),
      baseline: baseline.head,
      shadow,
    };
  } catch {
    return full('history-or-impact-unavailable');
  }
}

/** Fetch a commit the checkout lacks, such as a reviewed head a force-push left behind. */
export async function fetchMissingCommit(
  workspace: string,
  sha: string,
  url: string,
  token: string,
): Promise<void> {
  const git = (...args: string[]) =>
    exec('git', ['-c', 'credential.helper=', ...args], {
      cwd: workspace,
      timeout: 30_000,
      // The token rides in the environment, never in argv or the checkout's config.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.extraheader',
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
      },
    });
  const present = await git('cat-file', '-e', `${sha}^{commit}`).then(
    () => true,
    () => false,
  );
  if (present) return;
  try {
    // Deepening a shallow clone without a limit would fetch the whole history.
    const shallow = (await git('rev-parse', '--is-shallow-repository')).stdout.trim() === 'true';
    await git('fetch', '-q', '--no-tags', ...(shallow ? ['--depth=50'] : []), url, sha);
  } catch {
    // Fails open: the planner then treats the follow-up as having no readable history.
  }
}

/**
 * Whether `format` renders different guidance at the reviewed head's fork than `current`, for the
 * same files. A failed or partial discovery counts as different.
 */
export async function guidanceChangedSince(
  workspace: string,
  base: string,
  reviewed: string,
  files: string[],
  format: (found: DiscoveredGuidelines) => string,
  current: string,
): Promise<boolean> {
  try {
    const fork = (
      await exec('git', ['merge-base', reviewed, base], { cwd: workspace, timeout: 5000 })
    ).stdout.trim();
    const before = await discoverBaseGuidelineDocs(workspace, fork, files);
    if (before.budgetExhausted || before.snapshotError || before.snapshotSkipped?.length)
      return true;
    return format(applicableGuidelines(before, files)) !== current;
  } catch {
    return true;
  }
}

/**
 * Whether the rules changed between two heads. Callers pass only docs the PR does not edit
 * (those are reviewed as changed files); history git cannot read counts as a change.
 */
export async function ruleDocsChanged(
  workspace: string,
  rules: {
    /** Rule sources the PR does not edit. */
    paths: string[];
    /** Rule sources the PR edits: only their base-side versions count. */
    prEdited: string[];
    prPaths: ReadonlySet<string>;
    base?: string;
    /** False when discovery ran out of budget, so some rule sources went unlisted. */
    complete: boolean;
  },
  from: string,
  to: string,
): Promise<boolean> {
  const git = async (...args: string[]) =>
    (await exec('git', args, { cwd: workspace, timeout: 5000, maxBuffer: 1024 * 1024 })).stdout;
  const changed = async (a: string, b: string, paths: string[]) =>
    paths.length > 0 &&
    (
      await git('--literal-pathspecs', 'diff', '--no-ext-diff', '--name-only', a, b, '--', ...paths)
    ).trim() !== '';
  try {
    const [oldFork, newFork] = rules.base
      ? await Promise.all(
          [from, to].map(async (head) => (await git('merge-base', head, rules.base!)).trim()),
        )
      : [from, to];
    // The PR edits none of these docs now, so the head holds their base text. Compared with the
    // reviewed fork, an edit the PR made and then reverted is no change: the baseline applied that text too.
    if (await changed(oldFork, to, rules.paths)) return true;
    // Guidance is read at the base, so a base edit counts before the PR merges it.
    if (rules.base && (await changed(oldFork, rules.base, [...rules.paths, ...rules.prEdited])))
      return true;
    if (rules.base) {
      const baseDeleted = await git(
        'diff',
        '--no-ext-diff',
        '--no-renames',
        '--name-only',
        '--diff-filter=D',
        '-z',
        oldFork,
        rules.base,
      );
      if (baseDeleted.split('\0').some((path) => path && isGuidelineSource(path))) return true;
    }
    if (rules.base && !rules.complete) {
      const baseEdits = await git(
        'diff',
        '--no-ext-diff',
        '--no-renames',
        '--name-only',
        '-z',
        oldFork,
        rules.base,
      );
      if (baseEdits.split('\0').some((path) => path && isGuidelineSource(path))) return true;
    }
    // What a base merge brought in shows between the two heads' fork points, without the PR's edits.
    if (rules.prEdited.length || !rules.complete) {
      if (!rules.base) return true;
      if (oldFork !== newFork) {
        if (await changed(oldFork, newFork, rules.prEdited)) return true;
        // Discovery that ran out of budget did not list every rule source: any guidance the base changed counts.
        if (!rules.complete) {
          const merged = await git(
            'diff',
            '--no-ext-diff',
            '--no-renames',
            '--name-only',
            '-z',
            oldFork,
            newFork,
          );
          if (merged.split('\0').some((path) => path && isGuidelineSource(path))) return true;
        }
      }
    }
    // Today's discovery cannot list a doc the base deleted, and removing one (an exemption) can add obligations.
    const deleted = await git(
      'diff',
      '--no-ext-diff',
      '--no-renames',
      '--name-only',
      '--diff-filter=D',
      '-z',
      oldFork,
      to,
    );
    return deleted
      .split('\0')
      .some((path) => path && isGuidelineSource(path) && !rules.prPaths.has(path));
  } catch {
    return true;
  }
}
