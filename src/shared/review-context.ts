import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { diffRiskScore } from './diff-context.ts';
import { GIT_DIFF_ARGS } from './git.ts';
import type { PrFile } from './github.ts';
import { ADVISORY_FINDINGS_HEADING, ORPHANED_FINDINGS_HEADING } from './report.ts';
import {
  buildFairGuidelineFragments,
  buildGuidelineFragments,
  type GuidelineFragment,
  type GuidelineFragmentSource,
  selectGuidelineFragments,
} from './guideline-fragments.ts';
import {
  extractRuleSection,
  markdownHeadings,
  parseDiffRoutes,
  parseRuleIdDocs,
  selectDiffRoutes,
  splitRuleId,
} from './review-routing.ts';

export interface ReviewCommit {
  sha: string;
  message: string;
  author?: string;
}

/** Same-repo issue this PR closes — intent input for the claims-verification pass. */
export interface LinkedIssue {
  number: number;
  title: string;
  body: string;
}

export interface DiffScope {
  baseRef?: string;
  baseSha?: string;
  headSha?: string;
  /**
   * Local mode: the right side is the WORKING TREE (merge-base→worktree), so
   * the reproduction command is a two-dot `git diff <base>` that includes
   * uncommitted changes — not the three-dot `<base>...HEAD`, which stops at the
   * last commit and would hide the very edits under review on a dirty tree.
   */
  worktree?: boolean;
  /** Sessions embed their diff hunks, so the command is only for what they omit. */
  embedded?: boolean;
}

/** Relevance tiers for finder-pass guideline ranking; higher = kept first. */
const GUIDELINE_RELEVANCE = { root: 1, governance: 2, scoped: 3 } as const;
type GuidelineRelevance = (typeof GUIDELINE_RELEVANCE)[keyof typeof GUIDELINE_RELEVANCE];

export interface GuidelineDoc {
  /** Relative-path label, e.g. "apps/web/AGENTS.md". */
  label: string;
  /** Trimmed, byte-bounded text (may end with a per-file truncation notice). */
  text: string;
  /** Higher = more relevant to the changed files (scoped > governance > root). */
  relevance: GuidelineRelevance;
  /** The routed rules this document holds the section of, e.g. `TS-6` and a nested `TS-6.1`. */
  ruleIds?: string[];
  /**
   * Path scopes a `.mdc` rule declared for itself (Cursor `globs:` frontmatter).
   * Absent for docs with no declared scope and for `alwaysApply: true` rules.
   */
  globs?: string[];
  /** The repo's severity rules, split out of the doc that defines them. */
  severity?: true;
}

export function selectGuidelineSections(text: string, titles: string[]): string | undefined {
  const lines = text.split('\n');
  const headings = markdownHeadings(lines);
  const byTitle = new Map<string, typeof headings>();
  for (const heading of headings) {
    const same = byTitle.get(heading.title);
    if (same) same.push(heading);
    else byTitle.set(heading.title, [heading]);
  }
  // A section ends at the next heading of its level or higher.
  const ends = new Map<(typeof headings)[number], number>();
  const open: typeof headings = [];
  for (const heading of headings) {
    while (open.length && open.at(-1)!.level >= heading.level) ends.set(open.pop()!, heading.line);
    open.push(heading);
  }
  // +1 where a selected section starts and -1 where it ends; a positive running sum is inside.
  const depth = Array.from({ length: lines.length + 1 }, () => 0);
  for (const title of titles) {
    const matches = byTitle.get(title) ?? [];
    if (matches.length !== 1) return undefined;
    depth[matches[0].line]++;
    depth[ends.get(matches[0]) ?? lines.length]--;
  }
  let inside = 0;
  const included = lines.map((_, line) => (inside += depth[line]) > 0);
  const omitted = headings.filter((heading) => !included[heading.line]).map((h) => h.title);
  return [
    lines.filter((_, line) => included[line]).join('\n'),
    `[Only routed sections loaded; other text omitted: ${boundedJoin(omitted, MAX_OMISSION_NOTE_BYTES)}.]`,
  ].join('\n\n');
}

/**
 * Cursor `.mdc` frontmatter: the one discovered-guideline source that declares
 * its own path scope. Returns the effective globs — empty for `alwaysApply`
 * rules and for docs without frontmatter, so absence means "applies anywhere".
 */
// Both PR-controlled inputs to globMatches are bounded, and matching is a
// linear-time walk (no RegExp anywhere), so hostile frontmatter can neither
// stall nor crash the review. An unusable glob is dropped at parse time,
// leaving the doc unscoped (never demoted).
const MAX_GLOB_LENGTH = 128;
const MAX_GLOBS_PER_DOC = 64;
const MAX_GLOB_VARIANTS = 64;
// Bound routing work; whole-file discovery still supplies guidance when this ceiling is reached.
const MAX_ROUTE_MATCH_OPS = 300_000_000;

/** Cuts an unquoted trailing `# comment` — valid YAML Cursor tolerates. */
function stripYamlComment(value: string): string {
  let quote: string | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(value[i - 1]))) return value.slice(0, i).trimEnd();
  }
  return value;
}

function parseMdcGlobs(text: string): string[] {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  if (!frontmatter) return [];
  const lines = frontmatter.split(/\r?\n/);
  if (lines.some((line) => /^alwaysApply:\s*true\b/.test(line))) return [];
  const unquote = (value: string) => value.trim().replace(/^['"]|['"]$/g, '');
  const globs: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const inline = lines[i].match(/^globs:\s*(.*)$/);
    if (!inline) continue;
    const value = stripYamlComment(inline[1].trim());
    if (value) {
      // YAML flow sequences (`globs: ["a", "b"]`) reduce to the comma form;
      // the split must not break inside a brace set (`*.{ts,tsx}`).
      const entries = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
      globs.push(...splitOutsideBraces(entries).map(unquote));
    } else {
      for (let j = i + 1; j < lines.length; j += 1) {
        const item = lines[j].match(/^\s*-\s*(.+)$/);
        if (!item) break;
        globs.push(unquote(stripYamlComment(item[1])));
      }
    }
  }
  return globs
    .filter((glob) => glob.length > 0 && glob.length <= MAX_GLOB_LENGTH)
    .filter((glob) => expandBraces(glob).length <= MAX_GLOB_VARIANTS)
    .slice(0, MAX_GLOBS_PER_DOC);
}

function splitOutsideBraces(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * `{a,b}` sets multiply into brace-free variants; unbalanced braces stay
 * literal. Iterative — one brace set per pass — and bails the moment the
 * working set exceeds the cap, so a brace bomb ({a,b} × N) costs at most
 * one over-cap pass instead of expanding its full Cartesian product. An
 * over-cap result (length > MAX_GLOB_VARIANTS) marks the glob unusable.
 */
function expandBraces(glob: string): string[] {
  let variants = [glob];
  for (;;) {
    const next: string[] = [];
    let expanded = false;
    for (const variant of variants) {
      const open = variant.indexOf('{');
      let close = -1;
      if (open >= 0) {
        let depth = 0;
        for (let i = open; i < variant.length; i += 1) {
          if (variant[i] === '{') depth += 1;
          else if (variant[i] === '}') {
            depth -= 1;
            if (depth === 0) {
              close = i;
              break;
            }
          }
        }
      }
      if (open < 0 || close < 0) {
        next.push(variant);
        continue;
      }
      expanded = true;
      const prefix = variant.slice(0, open);
      const suffix = variant.slice(close + 1);
      for (const part of splitOutsideBraces(variant.slice(open + 1, close))) {
        next.push(prefix + part + suffix);
      }
      if (next.length > MAX_GLOB_VARIANTS) return next;
    }
    if (!expanded) return next;
    variants = next;
  }
}

type GlobToken =
  | { kind: 'lit'; ch: string }
  | { kind: 'any1' }
  | { kind: 'star' }
  | { kind: 'globstar' }
  | { kind: 'globstarSlash' };

function tokenizeGlob(glob: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < glob.length; i += 1) {
    if (glob[i] === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          tokens.push({ kind: 'globstarSlash' });
        } else {
          tokens.push({ kind: 'globstar' });
        }
      } else {
        tokens.push({ kind: 'star' });
      }
    } else if (glob[i] === '?') {
      tokens.push({ kind: 'any1' });
    } else {
      tokens.push({ kind: 'lit', ch: glob[i] });
    }
  }
  return tokens;
}

// Reusable reachability rows: route matching runs matchTokens over every
// (glob, file) pair, so allocating a fresh array per token per call dominated
// large diffs. Node is single-threaded and matchTokens never awaits, so shared
// scratch grown to the longest path seen is safe and keeps the loop alloc-free.
let matchRowA = new Uint8Array(0);
let matchRowB = new Uint8Array(0);

// Token-work counter for the routing work budget (see MAX_ROUTE_MATCH_OPS);
// reset by the routing caller before each pass.
let matchOps = 0;

/**
 * Linear-time glob match: one reachability pass per token over the target,
 * O(tokens × length) with no regex engine. Wildcard propagation is a single
 * left-to-right sweep with a carry flag — NOT an inner scan from every reachable
 * index — so an adversarial pattern (triple-star, or globstar-then-star on a
 * deep path) stays linear instead of going quadratic per glob/file pair.
 */
function matchTokens(tokens: GlobToken[], target: string): boolean {
  const len = target.length;
  if (matchRowA.length < len + 1) {
    matchRowA = new Uint8Array(len + 1);
    matchRowB = new Uint8Array(len + 1);
  }
  let cur = matchRowA;
  let next = matchRowB;
  cur.fill(0, 0, len + 1);
  cur[0] = 1;
  for (const token of tokens) {
    matchOps += len;
    next.fill(0, 0, len + 1);
    switch (token.kind) {
      // A literal/single-char token can empty the frontier; when it does, no
      // suffix can rematch, so bail immediately. This keeps a non-matching glob
      // (the common case across many changed files) O(prefix), not O(tokens).
      case 'lit': {
        let hit = false;
        for (let j = 0; j < len; j += 1)
          if (cur[j] && target[j] === token.ch) {
            next[j + 1] = 1;
            hit = true;
          }
        if (!hit) return false;
        break;
      }
      case 'any1': {
        let hit = false;
        for (let j = 0; j < len; j += 1)
          if (cur[j] && target[j] !== '/') {
            next[j + 1] = 1;
            hit = true;
          }
        if (!hit) return false;
        break;
      }
      case 'star': {
        // Carry within the path segment only — a star never crosses a `/`.
        let reach = false;
        for (let k = 0; k <= len; k += 1) {
          if (cur[k]) reach = true;
          if (reach) next[k] = 1;
          if (k < len && target[k] === '/') reach = false;
        }
        break;
      }
      case 'globstar': {
        let reach = false;
        for (let k = 0; k <= len; k += 1) {
          if (cur[k]) reach = true;
          if (reach) next[k] = 1;
        }
        break;
      }
      case 'globstarSlash': {
        // `**/` spans any leading directories or none: reachable at the start
        // index (zero dirs) and after each subsequent `/`.
        let reach = false;
        for (let k = 0; k <= len; k += 1) {
          if (cur[k]) {
            reach = true;
            next[k] = 1;
          } else if (reach && k > 0 && target[k - 1] === '/') {
            next[k] = 1;
          }
        }
        break;
      }
    }
    const tmp = cur;
    cur = next;
    next = tmp;
  }
  return cur[len] === 1;
}

function matchGlobVariant(glob: string, target: string): boolean {
  return matchTokens(tokenizeGlob(glob), target);
}

/** Slash-less globs match the basename (Cursor's `*.ts` means "any .ts file"). */
export function globMatches(glob: string, file: string): boolean {
  const target = glob.includes('/') ? file : file.slice(file.lastIndexOf('/') + 1);
  return expandBraces(glob).some((variant) => matchGlobVariant(variant, target));
}

/**
 * Compile a bounded glob into matchable token variants once (expand braces +
 * tokenize), cached by glob string. Route selection matches every glob against
 * every changed file, so without this each glob would re-expand and re-tokenize
 * per file — O(globs × files) redundant work that stalls large diffs. `null`
 * marks a glob that fails the length/variant bound (treated as non-matching).
 */
function compileBoundedGlob(
  glob: string,
  cache: Map<string, GlobToken[][] | null>,
): GlobToken[][] | null {
  const cached = cache.get(glob);
  if (cached !== undefined) return cached;
  let variants: GlobToken[][] | null = null;
  if (glob.length <= MAX_GLOB_LENGTH) {
    const expanded = expandBraces(glob);
    if (expanded.length <= MAX_GLOB_VARIANTS) variants = expanded.map(tokenizeGlob);
  }
  cache.set(glob, variants);
  return variants;
}

export interface DiscoveredGuidelines {
  /** Loaded docs in discovery order. */
  docs: GuidelineDoc[];
  /** Labels referenced by loaded docs but not themselves loaded (sorted). */
  referenced: string[];
  /** True when the bounded candidate pool was exhausted before all files. */
  budgetExhausted: boolean;
  /** Labels of the docs the governance README requires for every PR review (REVIEW_READING). */
  required?: string[];
}

export function applicableGuidelines(
  discovered: DiscoveredGuidelines,
  changedFiles: string[],
): DiscoveredGuidelines {
  return {
    ...discovered,
    docs: discovered.docs.filter(
      (doc) =>
        !changedFiles.length ||
        !doc.globs?.length ||
        // Unknown glob syntax must not silently remove a repository contract.
        doc.globs.some((glob) => expandBraces(glob).some((part) => /[{}[\]!()|\\]/.test(part))) ||
        doc.globs.some((glob) => changedFiles.some((file) => globMatches(glob, file))),
    ),
  };
}

/**
 * Citations must name the file, then `§N`, `§PREFIX-N` or a heading title in brackets or
 * quotes or after `'s` (`AGENTS.md` (Conventions)): a bare `§N` or title could be any doc's.
 */
export function citedGuidelineSections(text: string, docs: GuidelineDoc[]): string[] {
  const sections = new Set<string>();
  const cited = new Set<GuidelineDoc>();
  const pathOf = (doc: GuidelineDoc) => doc.label.replace(/ \(.*\)$/, '');
  const cites =
    /([\w./-]+\.mdc?)`?(?:\s*§\s*(?:([A-Za-z][A-Za-z0-9]*)-(\d+(?:\.\d+)*(?:-[A-Za-z0-9]+)?)|(\d+(?:\.\d+)*))|['’]s\s+|\s*[([`'"“‘]+\s*(?:#+\s+)?)/g;
  for (const { 0: cite, 1: file, 2: prefix, 3: idSection, 4: number, index } of text.matchAll(
    cites,
  )) {
    const section = idSection ?? number;
    const sectionLabel = prefix ? `${prefix}-${section}` : section;
    const paths = new Set(
      docs.map(pathOf).filter((path) => path === file || path.endsWith(`/${file}`)),
    );
    // An exact path wins; a name two files end in could mean either.
    const path = paths.has(file) ? file : paths.size === 1 ? [...paths][0] : undefined;
    const named = text.slice(index + cite.length).toLowerCase();
    for (const doc of docs) {
      if (pathOf(doc) !== path) continue;
      // The longest title the citation starts with; three letters or fewer name too little.
      const [title, runnerUp] = section
        ? []
        : markdownHeadings(doc.text.split('\n'))
            .map((heading) => heading.title)
            .filter((title) => {
              // Lowercasing can lengthen a title (İ → i̇), so the boundary sits after the folded form.
              const folded = title.toLowerCase();
              return (
                title.length > 3 &&
                named.startsWith(folded) &&
                !/^[\p{L}\p{M}\p{N}_-]/u.test(named.slice(folded.length))
              );
            })
            .sort((a, b) => b.length - a.length);
      // Titles that differ only in case are as ambiguous as duplicates.
      const unique = runnerUp?.toLowerCase() !== title?.toLowerCase();
      const found = section
        ? extractRuleSection(doc.text, section, prefix)
        : title && unique && selectGuidelineSections(doc.text, [title]);
      if (found) {
        sections.add(`### ${path} ${section ? `§${sectionLabel}` : `(${title})`}\n${found}`);
        // A nested section leaves the rest of the document uncited.
        if (found === doc.text.trim()) cited.add(doc);
        break;
      }
    }
  }
  // A bare `TS-20` names no file: only a routed rule section carries that ID.
  for (const [full, id] of text.matchAll(
    /\b([A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*)(?:-[A-Za-z0-9]+)?\b/g,
  )) {
    // `INV-013-A` is an ID; `TS-20-based` is `TS-20` in a compound word.
    const names = [full, id].map((name) => name.toUpperCase());
    const name = names.find((name) => docs.some((doc) => doc.ruleIds?.includes(name)));
    const doc = docs.find((doc) => name && doc.ruleIds?.includes(name));
    // A section the finding also cited by file is already in.
    if (doc && !cited.has(doc)) sections.add(`### ${pathOf(doc)} §${name}\n${doc.text}`);
  }
  return [...sections];
}

// Layout and layer words every repo shares; they name no feature.
const GENERIC_PATH_WORD =
  /^(?:src|libs?|apps?|index|tests?|specs?|e2e|api|controllers?|services?|modules?|utils?|helpers|dtos?|entit(?:y|ies)|types|repositor(?:y|ies))$/;

/** Words of a path or prose, space-padded so ` term ` matches whole words. */
function termText(text: string): string {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return ` ${words} `;
}

/** A changed path's phrases and words, e.g. `refund-policy.ts` → `refund policy`, `refund`, `policy`. */
function pathTerms(file: string): string[] {
  const phrases = file
    .replace(/\.[^./]+$/, '')
    .split(/[/.]/)
    .map((part) => termText(part).trim().split(' '))
    .filter((words) => words.some((word) => !GENERIC_PATH_WORD.test(word)));
  return [...phrases.map((words) => words.join(' ')), ...phrases.flat()].filter(
    (term) => term.length >= 3 && !GENERIC_PATH_WORD.test(term),
  );
}

/**
 * Each doc's heading-delimited sections, scored by the query terms they name: a
 * term's rarity across all sections times its query weight, doubled in a
 * heading. A term in over a quarter of all sections tells none apart and is ignored.
 */
function scoreSections(docs: GuidelineDoc[], query: Map<string, number>) {
  const split = docs.map((doc) => {
    const lines = doc.text.split('\n');
    const levels = new Map(markdownHeadings(lines).map(({ line, level }) => [line, level]));
    const starts = [0, ...[...levels.keys()].filter((line) => line > 0), lines.length];
    return starts.slice(0, -1).map((start, index) => {
      const text = lines.slice(start, starts[index + 1]).join('\n');
      const words = termText(text);
      return {
        text,
        level: levels.get(start) ?? 0,
        words,
        vocabulary: new Set(words.trim().split(' ')),
        heading: levels.has(start) ? termText(lines[start]) : '',
      };
    });
  });
  const sections = split.flat();
  // Single words are set lookups; only multi-word path phrases need a scan.
  const names = (section: (typeof sections)[number], term: string) =>
    term.includes(' ') ? section.words.includes(` ${term} `) : section.vocabulary.has(term);
  const weights = [...query].flatMap(([term, weight]) => {
    const found = sections.filter((section) => names(section, term)).length;
    return found && found <= Math.max(1, sections.length / 4)
      ? [{ term, weight: weight * Math.log(1 + sections.length / found) }]
      : [];
  });
  return split.map((doc) =>
    doc.map((section, order) => ({
      text: section.text,
      level: section.level,
      order,
      score: weights.reduce(
        (sum, { term, weight }) =>
          names(section, term)
            ? sum + weight * (section.heading.includes(` ${term} `) ? 2 : 1)
            : sum,
        0,
      ),
    })),
  );
}

/**
 * Moves each doc's sections that name a changed directory or file ahead of the
 * rest, so a byte budget that cuts the doc keeps them instead of its opening.
 */
export function rankGuidelineSections(
  discovered: DiscoveredGuidelines,
  changedFiles: string[],
): DiscoveredGuidelines {
  const scoredDocs = scoreSections(
    discovered.docs,
    new Map(changedFiles.flatMap(pathTerms).map((term) => [term, 1])),
  );
  return {
    ...discovered,
    docs: discovered.docs.map((doc, index) => {
      const scored = scoredDocs[index];
      if (!scored.some(({ score }) => score > 0)) return doc;
      const emitted = new Set<number>();
      const parts: string[] = [];
      for (const section of [...scored].sort((a, b) => b.score - a.score || a.order - b.order)) {
        // A moved subsection keeps its short `##`-and-deeper parents' lead-in ahead of it;
        // a `#` overview stays put, or small budgets would open on it again.
        const parents = [];
        for (let level = section.level, i = section.order - 1; i >= 0 && level > 2; i--) {
          const parent = scored[i];
          if (!parent.level || parent.level >= level) continue;
          if (parent.level === 1) break;
          if (Buffer.byteLength(parent.text) <= MAX_PARENT_RULE_BYTES) parents.unshift(parent);
          level = parent.level;
        }
        for (const { order, text } of [...parents, section]) {
          if (emitted.has(order)) continue;
          emitted.add(order);
          parts.push(text);
        }
      }
      return { ...doc, text: parts.join('\n') };
    }),
  };
}

const GIT_DIFF_COMMAND = `git ${GIT_DIFF_ARGS.join(' ')}`;

/**
 * Renders the PR base/head and the exact three-dot diff command the agent
 * should run. Three-dot (merge-base) diff is required: GitHub's patch — which
 * inline-comment anchors are validated against — is merge-base-relative.
 * Returns '' when nothing about the scope is known.
 *
 * Prefers the base SHA, which is unambiguous in any checkout. Only when the
 * SHA is absent does it fall back to `origin/<baseRef>`, which assumes the
 * conventional `origin` remote name; both entry points pass the base SHA, so
 * the agent can also locate the base from the surrounding context if that
 * assumption does not hold.
 */
export function formatDiffScope(scope: DiffScope): string {
  const lines: string[] = [];
  if (scope.baseRef || scope.baseSha) {
    const sha = scope.baseSha ? ` (${scope.baseSha})` : '';
    lines.push(`Base: ${scope.baseRef ?? '(unknown ref)'}${sha}`);
  }
  if (scope.headSha) lines.push(`Head: ${scope.headSha}`);

  const base = scope.baseSha ?? (scope.baseRef ? `origin/${scope.baseRef}` : undefined);
  // An imperative "run" made models re-fetch hunks their prompt already embeds.
  const run = (what: string) =>
    scope.embedded
      ? `Your assigned hunks are embedded in this prompt; run this only for changed code they omit. It shows ${what}:`
      : `To see exactly ${what}, run:`;
  if (base && scope.worktree) {
    // Two-dot against the working tree: matches the merge-base→worktree diff the
    // local run was built from, uncommitted changes included. Reuse the canonical
    // safe argv so model-run diffs match the embedded hunks without invoking
    // external diff or textconv drivers.
    lines.push(
      run('what this review covers (merge-base → working tree, includes uncommitted changes)'),
      `    ${GIT_DIFF_COMMAND} ${base}`,
      'Only review changes within this diff.',
    );
  } else if (base) {
    const head = scope.headSha ?? 'HEAD';
    lines.push(
      run('what this PR changes'),
      `    ${GIT_DIFF_COMMAND} ${base}...${head}`,
      'Only review changes within this diff.',
    );
  }
  return lines.join('\n');
}

/**
 * One-line UTF-8 byte report of the assembled context fragments, largest first,
 * for spotting prompt-bloat / dilution regressions in run logs. Dev-facing
 * observability only — never added to a model-visible prompt.
 */
export function formatContextBudget(fragments: Array<{ name: string; text: string }>): string {
  const sized = fragments
    .map(({ name, text }) => ({ name, bytes: Buffer.byteLength(text, 'utf8') }))
    .filter(({ bytes }) => bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const total = sized.reduce((sum, { bytes }) => sum + bytes, 0);
  const parts = sized.map(({ name, bytes }) => `${name}=${bytes}`).join(' ');
  return `Context budget (bytes): ${parts} total=${total}`;
}

export interface BuildReviewContextParams {
  pullTitle: string;
  pullBody: string;
  changedFiles: string[];
  priorComments: string[];
  commits: ReviewCommit[];
  checkSummary: string;
  guidelines: string;
  diffScope?: DiffScope;
  linkedIssues?: LinkedIssue[];
  /** Closing issues the fetch dropped (cap, cross-repo) — disclosed in the block. */
  linkedIssuesOmitted?: number;
}

// Issue bodies are author-controlled and unbounded like the PR body; all linked
// issues share one cap (invariant #4).
export const MAX_LINKED_ISSUES_BYTES = 4 * 1024;
const LINKED_ISSUE_TRUNCATION_NOTICE =
  '\n[Issue body truncated to keep the review prompt bounded.]';
// Room held back for the trailing omission line so it always fits.
const LINKED_ISSUE_OMISSION_RESERVE_BYTES = 96;

/**
 * Data-only block (the instruction to review against it lives in prompt.ts).
 * Every emitted byte — headings, bodies, placeholders, notices, joiners —
 * charges the shared budget, so the rendered block never exceeds
 * MAX_LINKED_ISSUES_BYTES. `omittedCount` carries issues the fetch already
 * dropped (cap, cross-repo); issues that don't fit here add to it, and one
 * trailing line discloses the total.
 */
export function formatLinkedIssues(issues: LinkedIssue[], omittedCount = 0): string {
  // All-omitted (e.g. every closing reference is cross-repo) still discloses.
  if (issues.length === 0 && omittedCount === 0) return '';
  const intro = '## Linked issues\n\nGitHub records this PR as closing these issues.';
  const sections = [intro];
  const cost = (section: string) => Buffer.byteLength(`\n\n${section}`, 'utf8');
  let omitted = omittedCount;
  let remaining =
    MAX_LINKED_ISSUES_BYTES -
    Buffer.byteLength(intro, 'utf8') -
    LINKED_ISSUE_OMISSION_RESERVE_BYTES;
  for (const issue of issues) {
    const heading = `### #${issue.number}: ${issue.title || '(untitled)'}`;
    const body = issue.body.trim();
    const full = `${heading}\n${body || '(no body)'}`;
    if (cost(full) <= remaining) {
      sections.push(full);
      remaining -= cost(full);
      continue;
    }
    const bodyBudget = remaining - cost(`${heading}\n${LINKED_ISSUE_TRUNCATION_NOTICE}`);
    if (body && bodyBudget > 0) {
      const buffer = Buffer.from(body, 'utf8');
      const truncated = `${heading}\n${buffer.toString(
        'utf8',
        0,
        findUtf8Boundary(buffer, bodyBudget),
      )}${LINKED_ISSUE_TRUNCATION_NOTICE}`;
      sections.push(truncated);
      remaining -= cost(truncated);
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    sections.push(
      `(${omitted} closing issue(s) not shown: issue cap, cross-repo, or byte budget.)`,
    );
  }
  return sections.join('\n\n');
}

// Author-controlled and unbounded upstream; cap like every injected block (invariant #4).
export const MAX_PR_BODY_BYTES = 4 * 1024;
const PR_BODY_TRUNCATION_NOTICE =
  '\n\n[PR description truncated to keep the review prompt bounded.]';

/** Shared by the enhanced (buildReviewContext) and basic (runner) PR-context paths. */
export function truncatePrBody(body: string): string {
  const buffer = Buffer.from(body, 'utf8');
  if (buffer.length <= MAX_PR_BODY_BYTES) return body;
  // Reserve the notice's bytes so body + notice together stay within the cap.
  const budget = MAX_PR_BODY_BYTES - Buffer.byteLength(PR_BODY_TRUNCATION_NOTICE, 'utf8');
  return buffer.toString('utf8', 0, findUtf8Boundary(buffer, budget)) + PR_BODY_TRUNCATION_NOTICE;
}

// These blocks grow with PR maturity and were the last uncapped ones
// (invariant #4). Budgets sit alongside the PR-body/linked-issue caps above.
export const MAX_CHANGED_FILES_BYTES = 8 * 1024;
export const MAX_COMMITS_BYTES = 4 * 1024;
export const MAX_PRIOR_COMMENTS_BYTES = 8 * 1024;
// One runaway comment must not evict every other one from the capped block.
const MAX_PRIOR_COMMENT_ENTRY_CHARS = 2_000;

/**
 * Keeps whole entries, taken in `order`, until the byte budget, then one
 * disclosure line; kept entries render in their original order. The
 * disclosure's widest form is reserved up front so it always fits.
 */
function capListSection(
  header: string,
  entries: string[],
  budgetBytes: number,
  omission: (omitted: number) => string,
  order: number[] = [...entries.keys()],
): string {
  let used = Buffer.byteLength(header, 'utf8');
  const reserve = Buffer.byteLength(`\n${omission(order.length)}`, 'utf8');
  const kept = new Set<number>();
  let omitted = 0;
  for (const [rank, index] of order.entries()) {
    const cost = Buffer.byteLength(`\n${entries[index]}`, 'utf8');
    if (used + cost + reserve > budgetBytes) {
      omitted = order.length - rank;
      break;
    }
    kept.add(index);
    used += cost;
  }
  const lines = [header, ...entries.filter((_, index) => kept.has(index))];
  if (omitted > 0) lines.push(omission(omitted));
  return lines.join('\n');
}

/**
 * Budget priority (indices) for `login (STATE): body` review entries: humans
 * and jbot's body-only findings before other bots, newest first within each,
 * so a late human decision outlives long bot summaries. Empty COMMENTED
 * bodies (the wrappers GitHub creates for inline replies) carry nothing and
 * are dropped.
 */
export function rankPriorComments(comments: string[]): number[] {
  return comments
    .flatMap((comment, index) => {
      const match = /^(\S+) \(([^)]*)\): ([\s\S]*)$/.exec(comment);
      if (match?.[2] === 'COMMENTED' && (!match[3].trim() || match[3] === '(no body)')) return [];
      const bot =
        (!match || match[1].endsWith('[bot]')) &&
        !comment.includes(ORPHANED_FINDINGS_HEADING) &&
        !comment.includes(ADVISORY_FINDINGS_HEADING);
      return [{ index, bot }];
    })
    .sort((a, b) => Number(a.bot) - Number(b.bot) || b.index - a.index)
    .map(({ index }) => index);
}

export function formatPriorComments(comments: string[]): string {
  const order = rankPriorComments(comments);
  return order.length > 0
    ? capListSection(
        '## Prior review comments',
        comments.map(
          (comment) =>
            `- ${comment.length > MAX_PRIOR_COMMENT_ENTRY_CHARS ? `${comment.slice(0, MAX_PRIOR_COMMENT_ENTRY_CHARS)}…` : comment}`,
        ),
        MAX_PRIOR_COMMENTS_BYTES,
        (omitted) => `(and ${omitted} more prior review comment(s) not shown.)`,
        order,
      )
    : '';
}

export function formatReviewCommits(commits: ReviewCommit[]): string {
  return commits.length > 0
    ? capListSection(
        '## Commits',
        commits.map((commit) => {
          const author = commit.author ? ` (${commit.author})` : '';
          return `- ${commit.sha.slice(0, 7)}${author}: ${commit.message}`;
        }),
        MAX_COMMITS_BYTES,
        (omitted) => `(and ${omitted} more commit(s) not listed.)`,
      )
    : '## Commits\n(none)';
}

export function buildReviewScopeContext(
  params: Pick<
    BuildReviewContextParams,
    'pullTitle' | 'pullBody' | 'changedFiles' | 'diffScope' | 'linkedIssues' | 'linkedIssuesOmitted'
  >,
  includeChangedFiles = true,
): string {
  const sections: string[] = [];

  const pullRequestLines = [
    '## Pull request',
    `Title: ${params.pullTitle || '(untitled)'}`,
    params.pullBody ? `Description:\n${truncatePrBody(params.pullBody)}` : 'Description: (none)',
  ];
  const diffScopeText = params.diffScope ? formatDiffScope(params.diffScope) : '';
  if (diffScopeText) pullRequestLines.push(diffScopeText);
  sections.push(pullRequestLines.join('\n'));

  const linkedIssuesBlock = formatLinkedIssues(
    params.linkedIssues ?? [],
    params.linkedIssuesOmitted ?? 0,
  );
  if (linkedIssuesBlock) sections.push(linkedIssuesBlock);

  if (includeChangedFiles)
    sections.push(
      params.changedFiles.length > 0
        ? capListSection(
            '## Changed files',
            params.changedFiles.map((file) => `- ${file}`),
            MAX_CHANGED_FILES_BYTES,
            (omitted) =>
              `(and ${omitted} more changed file(s) not listed to keep the prompt bounded; the diff itself is unaffected.)`,
          )
        : '## Changed files\n(none)',
    );

  return sections.join('\n\n');
}

export function buildReviewContext(params: BuildReviewContextParams): string {
  const sections = [buildReviewScopeContext(params)];

  sections.push(formatReviewCommits(params.commits));

  sections.push(['## Check status summary', params.checkSummary || '(unavailable)'].join('\n'));

  const priorCommentsBlock = formatPriorComments(params.priorComments);
  if (priorCommentsBlock) sections.push(priorCommentsBlock);

  if (params.guidelines) {
    sections.push(['## Repository review guidelines', params.guidelines].join('\n'));
  }

  return sections.join('\n\n');
}

const ROOT_GUIDELINE_FILES = [
  'AGENTS.md',
  'REVIEW.md',
  'TECHNICAL_STANDARDS.md',
  'ARCHITECTURE.md',
  'DESIGN.md',
  'DECISIONS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  '.cursor/BUGBOT.md',
  '.github/copilot-instructions.md',
  '.cursorrules',
  '.windsurfrules',
  '.coderabbit.yaml',
  '.coderabbit.yml',
  'greptile.json',
];

const SCOPED_GUIDELINE_FILES = [
  'AGENTS.md',
  'REVIEW.md',
  'TECHNICAL_STANDARDS.md',
  'DESIGN.md',
  'DECISIONS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  '.cursor/BUGBOT.md',
  '.agents/REVIEW.md',
  '.devin/REVIEW.md',
  '.cursor/REVIEW.md',
  '.cursorrules',
  '.windsurfrules',
];

const RULE_DIRECTORY_FILES = new Set(['.md', '.mdc']);

/** Whether discovery could load this path as guidance: a known guideline file or any rule doc. */
export function isGuidelineSource(path: string): boolean {
  return (
    ROOT_GUIDELINE_FILES.includes(path) ||
    GUIDELINE_CONTROL_FILES.includes(path) ||
    SCOPED_GUIDELINE_FILES.some((name) => path.endsWith(`/${name}`)) ||
    /\.mdc?$/.test(path)
  );
}
const exec = promisify(execFile);

/**
 * Discovers guidelines as of `base` from a snapshot outside the checkout, so a
 * PR cannot edit, move or rename away the rules or severity ratings it is
 * reviewed against. Fails closed: when the snapshot cannot be built, no
 * repository guidance loads and `snapshotError` says why. A file that cannot be
 * loaded (over MAX_RULE_DOC_BYTES, or a link that does not resolve inside the
 * tree) is left out; `snapshotSkipped` lists it when discovery looked it up or
 * listed its directory, so unrelated files stay silent.
 */
export async function discoverBaseGuidelineDocs(
  workspace: string,
  base: string,
  changedFiles: string[],
): Promise<DiscoveredGuidelines & { snapshotError?: unknown; snapshotSkipped?: string[] }> {
  const root = await mkdtemp(join(tmpdir(), 'jbot-guidelines-'));
  let snapshot: Awaited<ReturnType<typeof readBaseGuidelines>>;
  try {
    // Unloadable files stay absent, so discovery takes the same path as for a missing one.
    snapshot = await readBaseGuidelines(workspace, base);
    for (const [path, content] of snapshot.files) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }
  } catch (snapshotError) {
    await rm(root, { recursive: true, force: true });
    return { docs: [], referenced: [], budgetExhausted: false, snapshotError };
  }
  try {
    const attempted = new Set<string>();
    const discovered = await discoverGuidelineDocs(root, changedFiles, attempted);
    // Missing guidance: a base file discovery looked up, or a guideline file in a
    // directory it listed, that the snapshot lacks for any reason.
    const missing = [...snapshot.basePaths].filter(
      (path) =>
        !snapshot.files.has(path) &&
        (attempted.has(path) ||
          ((isGuidelineSource(path) || posix.dirname(path) === '.pr-governance') &&
            attempted.has(`${posix.dirname(path)}/`))),
    );
    return missing.length ? { ...discovered, snapshotSkipped: missing } : discovered;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Hard cap on entries that directory-link mirroring adds; links past it stay absent (and are reported if consulted). */
const MAX_MIRRORED_ENTRIES = 50_000;
const MAX_SYMLINK_HOPS = 8;
const MAX_BLOB_BATCH_BYTES = 16 * 1024 * 1024;

/**
 * Every guideline source at `base`, read from the tree itself: `git archive`
 * would honor `export-ignore` and leave symlinks dangling. A symlink resolves
 * inside the tree, up to MAX_SYMLINK_HOPS.
 */
async function readBaseGuidelines(
  workspace: string,
  base: string,
): Promise<{ files: Map<string, Buffer>; basePaths: Set<string> }> {
  const options = { cwd: workspace, timeout: 30_000, maxBuffer: 64 * 1024 * 1024 };
  const tree = new Map<string, { mode: string; sha: string; size: number }>();
  const listing = (await exec('git', ['ls-tree', '-r', '-l', '-z', base], options)).stdout;
  for (const entry of listing.split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t(.+)$/.exec(entry);
    if (match) tree.set(match[4], { mode: match[1], sha: match[2], size: Number(match[3]) || 0 });
  }
  // Bounded batches: one large repo's markdown never shares a single output buffer.
  const readBlobs = async (shas: string[]): Promise<Map<string, Buffer>> => {
    const blobs = new Map<string, Buffer>();
    const sizes = new Map([...tree.values()].map(({ sha, size }) => [sha, size]));
    for (let start = 0; start < shas.length;) {
      let end = start;
      for (
        let bytes = 0;
        end < shas.length && (end === start || bytes < MAX_BLOB_BATCH_BYTES);
        end++
      )
        bytes += sizes.get(shas[end]) ?? 0;
      const pending = exec('git', ['cat-file', '--batch'], { ...options, encoding: 'buffer' });
      pending.child.stdin?.end(`${shas.slice(start, end).join('\n')}\n`);
      const out = (await pending).stdout;
      for (let at = 0; at < out.length;) {
        const eol = out.indexOf(0x0a, at);
        const [sha, type, size] = out.subarray(at, eol).toString().split(' ');
        if (type !== 'blob') throw new Error(`guideline object ${sha} is not a blob`);
        blobs.set(sha, out.subarray(eol + 1, eol + 1 + Number(size)));
        at = eol + 1 + Number(size) + 1;
      }
      start = end;
    }
    return blobs;
  };
  // A symlinked directory (`.cursor/rules` -> a tracked rules dir) is listed by
  // ls-tree only as the link: mirror the guideline files under its final target,
  // following link chains up to MAX_SYMLINK_HOPS. A link that cannot be mirrored
  // stays absent, and is reported if discovery looks it up.
  const symlinks = [...tree].filter(([, { mode }]) => mode === '120000');
  const linkBlobs = await readBlobs(symlinks.map(([, { sha }]) => sha));
  // A mirrored entry keeps the path it was copied from, so a link inside it resolves from its real location.
  const origin = new Map<string, string>();
  const linkTarget = (path: string): string | null | undefined => {
    const entry = tree.get(path);
    if (entry?.mode !== '120000') return undefined;
    const raw = linkBlobs.get(entry.sha)!.toString();
    const target = posix.isAbsolute(raw)
      ? ''
      : posix.normalize(posix.join(posix.dirname(origin.get(path) ?? path), raw));
    return target && !target.startsWith('../') ? target : null;
  };
  // Real (non-mirrored) directories, computed once; mirroring copies only from real entries.
  const realDirectories = new Set<string>();
  for (const [path] of tree)
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir))
      realDirectories.add(dir);
  const realEntries = [...tree];
  const finalDirectory = (path: string): string | undefined => {
    const seen = new Set<string>();
    for (let at = path, hop = 0; hop <= MAX_SYMLINK_HOPS && !seen.has(at); hop++) {
      seen.add(at);
      const next = linkTarget(at);
      if (next === null) return undefined;
      if (next === undefined) return realDirectories.has(at) ? at : undefined;
      at = next;
    }
    return undefined;
  };
  // Repeat until no link adds entries: mirroring one link can create another (`.cursor` -> `config`
  // copies `config/rules` -> `../shared/rules` as `.cursor/rules`).
  const mirrored = new Set<string>();
  for (let pass = 0; pass <= MAX_SYMLINK_HOPS; pass++) {
    const pending = [...tree].filter(
      ([path, { mode }]) => mode === '120000' && !mirrored.has(path) && !isGuidelineSource(path),
    );
    if (pending.length === 0) break;
    for (const [link] of pending) {
      mirrored.add(link);
      const target = finalDirectory(link);
      const home = origin.get(link) ?? link;
      // A link to its own directory or an ancestor would copy itself forever.
      if (!target || home === target || home.startsWith(`${target}/`)) continue;
      for (const [path, entry] of realEntries)
        if (path.startsWith(`${target}/`)) {
          if (origin.size >= MAX_MIRRORED_ENTRIES) break;
          const copy = `${link}/${path.slice(target.length + 1)}`;
          if (tree.has(copy)) continue;
          tree.set(copy, entry);
          origin.set(copy, origin.get(path) ?? path);
        }
    }
  }
  // Resolve each symlink to the file it names inside the tree; one that cannot stays absent.
  const targets = new Map<string, { mode: string; sha: string; size: number }>();
  let links = [...tree]
    .filter(([path]) => isGuidelineSource(path) || posix.dirname(path) === '.pr-governance')
    .map(([path, entry]) => ({ path, at: origin.get(path) ?? path, entry }));
  for (let hop = 0; links.length > 0; hop++) {
    const linkTargets = await readBlobs(
      links.filter(({ entry }) => entry.mode === '120000').map(({ entry }) => entry.sha),
    );
    const next: typeof links = [];
    for (const link of links) {
      if (link.entry.mode !== '120000') {
        targets.set(link.path, link.entry);
        continue;
      }
      const raw = linkTargets.get(link.entry.sha)!.toString();
      const target = posix.isAbsolute(raw)
        ? undefined
        : posix.normalize(posix.join(posix.dirname(link.at), raw));
      const entry = target === undefined || target.startsWith('../') ? undefined : tree.get(target);
      if (hop < MAX_SYMLINK_HOPS && entry) next.push({ path: link.path, at: target!, entry });
    }
    links = next;
  }
  // A route may name a whole doc of any text type (docs/REVIEW.txt).
  const routing = targets.get(GUIDELINE_CONTROL_FILES[0]);
  if (routing && routing.size <= MAX_RULE_DOC_BYTES)
    for (const route of parseDiffRoutes(
      (await readBlobs([routing.sha])).get(routing.sha)!.toString(),
    ))
      for (const doc of route.docs) {
        const path = posix.normalize(doc.split('#')[0]);
        const entry = tree.get(path);
        if (entry?.mode.startsWith('100') && !targets.has(path)) targets.set(path, entry);
      }
  // Discovery reads at most MAX_RULE_DOC_BYTES of a file; a larger one is left out.
  const kept = [...targets].filter(
    ([, { mode, size }]) => size <= MAX_RULE_DOC_BYTES && mode !== '160000',
  );
  const blobs = await readBlobs([...new Set(kept.map(([, { sha }]) => sha))]);
  return {
    files: new Map(kept.map(([path, { sha }]) => [path, blobs.get(sha)!])),
    basePaths: new Set(
      [...tree].flatMap(([path, { mode }]) =>
        mode === '120000' && [...targets.keys()].some((kept) => kept.startsWith(`${path}/`))
          ? []
          : [path],
      ),
    ),
  };
}

// Whole docs, so section ranking can pick past a doc's opening; render budgets bound the prompt.
const MAX_GUIDELINE_FILE_BYTES = 128 * 1024;
const MAX_GUIDELINE_TOTAL_BYTES = 96 * 1024;
const MAX_GUIDELINE_CANDIDATE_BYTES = 1024 * 1024;
const MAX_GUIDELINE_FRAGMENT_BYTES = 4 * 1024;
// A rule doc is read in full to locate a section (which can sit past the
// per-file guideline cap); only the extracted section is charged to the budget.
const MAX_RULE_DOC_BYTES = 512 * 1024;
const MAX_PARENT_RULE_BYTES = 2 * 1024;
// The governance README's PR review list, then the base reading chain it adds to; a full budget
// keeps the earlier docs.
const REVIEW_READING = ['PR review', 'Architecture-sensitive implementation or refactor'];

// Routes are PR-controlled and can cite hundreds of sections with arbitrarily
// long dotted ids, so their omission metadata needs its own bound.
const MAX_OMISSION_NOTE_BYTES = 1024;

/** Join items with ", " within maxBytes (for caps that fit the summary), summing the rest as "+N more". */
export function boundedJoin(items: string[], maxBytes: number): string {
  // Reserve room for a trailing ", +N more" so appending it can't breach the cap.
  const budget = maxBytes - 16;
  const shown: string[] = [];
  let used = 0;
  for (const item of items) {
    const add = (shown.length > 0 ? 2 : 0) + Buffer.byteLength(item, 'utf8');
    if (used + add > budget) break;
    shown.push(item);
    used += add;
  }
  const more = items.length - shown.length;
  if (more === 0) return shown.join(', ');
  return shown.length > 0 ? `${shown.join(', ')}, +${more} more` : `+${more} more`;
}

function renderOmissionNote(ids: string[], path: string): string {
  if (ids.length === 0) return '';
  return `\n\n[Omitted from this bundle to stay within budget: ${boundedJoin(ids, MAX_OMISSION_NOTE_BYTES)} — read from ${path} if relevant.]`;
}

/**
 * Read up to MAX_RULE_DOC_BYTES from a governance file via a bounded handle
 * read — never allocating the whole of a repo-controlled, possibly oversized
 * file — and cut to a UTF-8 boundary.
 */
async function readWholeBounded(realPath: string): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(realPath, 'r');
  try {
    const { size } = await handle.stat();
    const byteLimit = Math.min(size, MAX_RULE_DOC_BYTES);
    if (byteLimit <= 0) return { text: '', truncated: false };
    const buffer = Buffer.alloc(byteLimit);
    const { bytesRead } = await handle.read(buffer, 0, byteLimit, 0);
    return {
      text: buffer.toString('utf8', 0, findUtf8Boundary(buffer, bytesRead)),
      truncated: size > bytesRead,
    };
  } finally {
    await handle.close();
  }
}

function isGeneratedReviewReport(path: string): boolean {
  return /(^|\/)\.jbot-review\/last-run\.md$/.test(path.replaceAll('\\', '/'));
}

const GOVERNANCE_ROUTING = 'review/rules-for-diff.yaml';
const GOVERNANCE_INDEX = 'README.md';
/** Governance files that steer discovery (which docs and sections load) without being docs themselves. */
export const GUIDELINE_CONTROL_FILES = [GOVERNANCE_ROUTING, GOVERNANCE_INDEX].map(
  (path) => `.pr-governance/${path}`,
);

/**
 * The sections a doc's routed rule IDs cite, in section order, with the keys the
 * doc lacks. Pure, so extraction and a whole doc's split agree.
 */
function routedRuleSections(text: string, rules: { prefix: string; section: string }[]) {
  const uniqueRules = [
    ...new Map(rules.map((rule) => [`${rule.prefix}-${rule.section}`, rule])).values(),
  ].sort((a, b) => a.section.localeCompare(b.section, undefined, { numeric: true }));
  // Several prefixes routed into one doc are told apart in labels and notes.
  const multiPrefix = new Set(uniqueRules.map((rule) => rule.prefix)).size > 1;
  const keyOf = (prefix: string, section: string) =>
    multiPrefix ? `${prefix}-${section}` : section;
  const extracted = uniqueRules.map(({ prefix, section }) => ({
    section,
    ruleId: `${prefix}-${section}`,
    key: keyOf(prefix, section),
    text: extractRuleSection(text, section, prefix),
  }));
  const found = extracted.filter(
    (entry): entry is { section: string; ruleId: string; key: string; text: string } =>
      Boolean(entry.text),
  );
  // Cited sections not present in the source (removed, mis-numbered, or past
  // the MAX_RULE_DOC_BYTES read) — named in the omission note, never dropped
  // silently.
  const missing = extracted.filter((entry) => !entry.text).map((entry) => entry.key);
  // A sub-rule refines its parent's defaults (TS-13.1 under §13): add each uncited
  // parent's own text, up to its first sub-heading, when it is short enough to be
  // defaults. A longer lead-in is a rule body the route did not cite.
  const parents = new Map<string, { prefix: string; section: string }>();
  for (const { prefix, section } of uniqueRules) {
    const parts = section.split('.');
    for (let index = 1; index < parts.length; index += 1) {
      const parent = parts.slice(0, index).join('.');
      parents.set(`${prefix}-${parent}`, { prefix, section: parent });
    }
  }
  for (const [id, { prefix, section: parent }] of parents) {
    if (uniqueRules.some((rule) => `${rule.prefix}-${rule.section}` === id)) continue;
    const lines = extractRuleSection(text, parent, prefix)?.split('\n') ?? [];
    const next = markdownHeadings(lines).find(({ line }) => line > 0)?.line;
    const own = lines.slice(0, next).join('\n').trim();
    if (own.includes('\n') && Buffer.byteLength(own) <= MAX_PARENT_RULE_BYTES)
      found.push({ section: parent, ruleId: id, key: keyOf(prefix, parent), text: own });
  }
  found.sort((a, b) => a.section.localeCompare(b.section, undefined, { numeric: true }));
  // A nested child (`### 6.1` under `## 6`) is already inside its selected
  // parent's extract — drop the duplicate so it is neither emitted nor budgeted
  // twice. Strictly-larger guard: equal-length distinct sections keep both; the
  // same section routed by two prefixes keeps one copy.
  const sections = found.filter(
    (entry, index) =>
      !found.some(
        (other, otherIndex) =>
          (other.text.length > entry.text.length && other.text.includes(entry.text)) ||
          (otherIndex < index && other.text === entry.text),
      ),
  );
  return { sections, found, missing };
}

const SEVERITY_HEADING = /^(?:[\d.]+\s+)?severity\b/i;
/** A list item, table row or `P0:` line that defines a level: "- `P0`: a wrong balance." */
const SEVERITY_LEVEL_LINE =
  /^\s*(?:(?:[-*+|]|\d+[.)])\s*[`*_]*(?=P[0-3]\b)|[`*_]*(?=P[0-3][`*_]*\s*[|:]))(P[0-3])/;

/**
 * Lines [start, end) holding a doc's severity rules: its severity section when
 * that names two or more levels, or the list that defines them with the
 * paragraph introducing it.
 */
function severityRuleLines(lines: string[]) {
  const headings = markdownHeadings(lines);
  for (const [index, { title, line: start, level }] of headings.entries()) {
    if (!SEVERITY_HEADING.test(title)) continue;
    const next = headings.slice(index + 1).find((heading) => heading.level <= level);
    const end = next?.line ?? lines.length;
    const named = lines
      .slice(start, end)
      .join('\n')
      .match(/\bP[0-3]\b/g);
    if (new Set(named).size > 1) return { title, start, end };
  }
  for (const [index, { title, line }] of headings.entries()) {
    const sectionEnd = headings[index + 1]?.line ?? lines.length;
    const levels = lines.slice(line + 1, sectionEnd).flatMap((text, i) => {
      const level = SEVERITY_LEVEL_LINE.exec(text)?.[1];
      return level ? [{ level, at: line + 1 + i }] : [];
    });
    if (new Set(levels.map(({ level }) => level)).size < 2) continue;
    let start = levels[0].at;
    while (start - 1 > line && !lines[start - 1].trim()) start--;
    while (start - 1 > line && lines[start - 1].trim()) start--;
    let end = levels.at(-1)!.at + 1;
    while (end < sectionEnd && lines[end].trim()) end++;
    return { title, start, end };
  }
  return undefined;
}

/** The file a doc or one of its extracted sections came from. */
const sectionSource = (label: string) => label.replace(/ \(§.*\)$/, '');

/**
 * Gives the repo's severity rules their own doc, labelled like a routed section:
 * they name nothing in the diff, so a byte budget would rank them out. The docs a
 * governance README requires define them first, then the root guideline files.
 */
function splitSeverityRules(docs: GuidelineDoc[], required: string[]): GuidelineDoc[] {
  for (const sources of [required, ROOT_GUIDELINE_FILES]) {
    const split = docs.flatMap((doc): GuidelineDoc[] => {
      const source = sectionSource(doc.label);
      if (!sources.includes(source)) return [doc];
      const lines = doc.text.replace(/\r\n/g, '\n').split('\n');
      const found = severityRuleLines(lines);
      if (!found) return [doc];
      const { title, start, end } = found;
      const text = lines.slice(start, end).join('\n').trim();
      const rest = [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim();
      const severity = { ...doc, label: `${source} (§${title})`, text, severity: true as const };
      if (!rest) return [severity];
      if (!doc.ruleIds) return [severity, { ...doc, text: rest }];
      // A finding that cites a rule by ID quotes the part holding that rule's body.
      const kept = doc.ruleIds.filter((id) => {
        const rule = splitRuleId(id);
        // A heading left without its body holds no rule; a one-line list item does.
        return rule && /^[^#]|\n/.test(extractRuleSection(rest, rule.section, rule.prefix) ?? '');
      });
      return [
        { ...severity, ruleIds: doc.ruleIds.filter((id) => !kept.includes(id)) },
        { ...doc, text: rest, ruleIds: kept },
      ];
    });
    if (split.some((doc) => doc.severity)) return split;
  }
  return docs;
}

/**
 * A doc one route loads whole while another cites its rule IDs: each cited
 * section becomes its own doc, labelled like an extracted one so it ranks as a
 * routed rule, and the rest stays under the doc's label. `source` is the doc
 * read past the whole-file cap, so a cited section the capped text cut is kept;
 * `absent` says why a cited rule has no section.
 */
export function splitRoutedSections(
  doc: GuidelineDoc,
  rules: { prefix: string; section: string }[],
  source = doc.text,
  absent = 'not found',
): GuidelineDoc[] {
  const full = source.replace(/\r\n/g, '\n').trimStart();
  const { sections, found, missing } = routedRuleSections(full, rules);
  const loaded = doc.text.replace(/\r\n/g, '\n');
  // The loaded text is the source's opening, plus a notice when the whole-file cap cut it.
  const notice = loaded.match(/\n\[Guidance truncated[^\n]*\]$/)?.[0] ?? '';
  let rest = loaded.slice(0, loaded.length - notice.length).trimEnd();
  const length = full.startsWith(rest) ? rest.length : 0;
  // Remove each section by its place in the source, last first, so a section the cap
  // cut loses only its loaded part and a look-alike heading elsewhere is left alone.
  const starts = sections.map(({ text }) => ({ text, at: full.indexOf(text) }));
  for (const { text, at } of starts.sort((x, y) => y.at - x.at))
    if (!length) rest = rest.replace(text, '');
    else if (at < length) rest = rest.slice(0, at) + rest.slice(Math.min(at + text.length, length));
  rest = `${rest.replace(/\n{3,}/g, '\n\n').trim()}\n${notice}`.trim();
  const note = renderOmissionNote(
    missing.map((key) => `§${key} (${absent})`),
    doc.label,
  ).trim();
  return [
    ...sections.map(({ key, text }) => ({
      ...doc,
      label: `${doc.label} (§${key})`,
      text,
      ruleIds: found.filter((entry) => text.includes(entry.text)).map((entry) => entry.ruleId),
    })),
    ...(rest ? [{ ...doc, text: rest }] : []),
    ...(note
      ? [
          {
            label: `${doc.label} (omissions)`,
            text: note,
            relevance: GUIDELINE_RELEVANCE.governance,
          },
        ]
      : []),
  ];
}

export async function discoverGuidelineDocs(
  cwd: string,
  changedFiles: string[] = [],
  /** Collects every path discovery looks up, and `dir/` for every directory it lists. */
  attempted?: Set<string>,
): Promise<DiscoveredGuidelines> {
  const docs: GuidelineDoc[] = [];
  const seen = new Set<string>();
  const seenRealPaths = new Set<string>();
  const routedSections = new Map<string, string[]>();
  const referencedDocs = new Map<string, string>();
  const workspaceRoot = await realpath(cwd);
  let remainingCandidateBytes = MAX_GUIDELINE_CANDIDATE_BYTES;
  let budgetExhausted = false;

  function markBudgetExhausted(): void {
    budgetExhausted = true;
  }

  async function resolveExistingInsideWorkspace(
    path: string,
  ): Promise<{ absolutePath: string; realPath: string } | undefined> {
    const absolutePath = resolve(path);
    attempted?.add(relative(cwd, absolutePath));
    if (!isInsideDirectory(cwd, absolutePath)) return undefined;
    if (isGeneratedReviewReport(relative(cwd, absolutePath))) return undefined;
    try {
      const realPath = await realpath(absolutePath);
      if (!isInsideDirectory(workspaceRoot, realPath)) return undefined;
      if (isGeneratedReviewReport(relative(workspaceRoot, realPath))) return undefined;
      return { absolutePath, realPath };
    } catch {
      return undefined;
    }
  }

  const governanceDir = resolve(cwd, '.pr-governance');

  // Whole-file read of a governance file (routing config, README, or rule doc),
  // independent of the guideline budget — see MAX_RULE_DOC_BYTES.
  async function readGovernanceFile(relativePath: string): Promise<string | undefined> {
    const resolved = await resolveExistingInsideWorkspace(resolve(governanceDir, relativePath));
    if (!resolved) return undefined;
    try {
      return (await readWholeBounded(resolved.realPath)).text;
    } catch {
      return undefined;
    }
  }

  /** The docs the governance README lists for every review. */
  function requiredReading(readme: string): string[] {
    // List by list: extraction puts every backticked path ahead of every link.
    return REVIEW_READING.flatMap((title) =>
      extractMarkdownDocumentReferences(selectGuidelineSections(readme, [title]) ?? ''),
    ).flatMap((reference) => {
      const path = resolveMarkdownReference(cwd, governanceDir, reference);
      return path ? [relative(cwd, path)] : [];
    });
  }

  async function readBoundedGuidelineFile(realPath: string): Promise<string | undefined> {
    if (remainingCandidateBytes <= 0) {
      markBudgetExhausted();
      return undefined;
    }

    const handle = await open(realPath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= 0) return undefined;

      const byteLimit = Math.min(size, MAX_GUIDELINE_FILE_BYTES, remainingCandidateBytes);
      const buffer = Buffer.alloc(byteLimit);
      const { bytesRead } = await handle.read(buffer, 0, byteLimit, 0);
      if (bytesRead <= 0) return undefined;

      const includedBytes = findUtf8Boundary(buffer, bytesRead);
      if (includedBytes <= 0) return undefined;

      remainingCandidateBytes -= includedBytes;
      const text = buffer.toString('utf8', 0, includedBytes);
      if (size <= includedBytes) return text;

      return [
        text,
        '',
        `[Guidance truncated after ${includedBytes} bytes to keep the review prompt bounded.]`,
      ].join('\n');
    } finally {
      await handle.close();
    }
  }

  async function addGuidelineFile(
    label: string,
    path: string,
    relevance: GuidelineRelevance,
  ): Promise<{ text: string; absolutePath: string } | undefined> {
    const resolved = await resolveExistingInsideWorkspace(path);
    if (!resolved) return undefined;
    if (seen.has(resolved.absolutePath) || seenRealPaths.has(resolved.realPath)) return undefined;
    try {
      let text: string | undefined;
      const sections = routedSections.get(resolved.realPath);
      if (sections?.length) {
        const source = await readWholeBounded(resolved.realPath);
        const selected = !source.truncated && selectGuidelineSections(source.text, sections);
        if (selected) {
          const cap = Math.min(MAX_GUIDELINE_FILE_BYTES, remainingCandidateBytes);
          const notice = '\n[Selected guidance truncated to fit the byte budget.]';
          if (cap < Buffer.byteLength(notice)) {
            markBudgetExhausted();
            return undefined;
          }
          text =
            Buffer.byteLength(selected) <= cap
              ? selected
              : truncateUtf8(selected, cap - Buffer.byteLength(notice)) + notice;
          remainingCandidateBytes -= Buffer.byteLength(text);
        }
      }
      text ??= await readBoundedGuidelineFile(resolved.realPath);
      if (!text) return undefined;
      const trimmed = text.trim();
      if (!trimmed) return undefined;
      seen.add(resolved.absolutePath);
      seenRealPaths.add(resolved.realPath);
      const globs = label.endsWith('.mdc') ? parseMdcGlobs(trimmed) : [];
      docs.push({ label, text: trimmed, relevance, ...(globs.length > 0 ? { globs } : {}) });
      return { text, absolutePath: resolved.absolutePath };
    } catch {
      return undefined;
    }
  }

  async function addReferencedDoc(baseDir: string, reference: string): Promise<void> {
    const referencedPath = resolveMarkdownReference(cwd, baseDir, reference);
    if (!referencedPath || seen.has(referencedPath)) return;
    const resolved = await resolveExistingInsideWorkspace(referencedPath);
    if (!resolved || seenRealPaths.has(resolved.realPath)) return;
    try {
      await access(resolved.realPath);
    } catch {
      return;
    }
    referencedDocs.set(referencedPath, formatGuidelineLabel(cwd, referencedPath));
  }

  async function preloadOrListReferencedDoc(baseDir: string, reference: string): Promise<void> {
    const referencedPath = resolveMarkdownReference(cwd, baseDir, reference);
    if (!referencedPath || seen.has(referencedPath)) return;
    // Referenced docs are review guidance by definition: preload them (budget
    // permitting) so loading does not depend on the model volunteering extra
    // reads. Path-escape and symlink checks happen inside addGuidelineFile.
    // Nested references inside preloaded docs are intentionally not followed.
    const loaded = await addGuidelineFile(
      formatGuidelineLabel(cwd, referencedPath),
      referencedPath,
      GUIDELINE_RELEVANCE.governance,
    );
    // Budget exhausted (or unreadable): fall back to listing the doc so the
    // agent can still read it on demand instead of never seeing it.
    if (!loaded) await addReferencedDoc(baseDir, reference);
  }

  // Referenced-doc preloading is DEFERRED until every primary guideline file
  // has had its chance at the budget: primary files have no list-as-available
  // fallback, so a large referenced doc loading early could silently evict
  // the actual review rules.
  const deferredReferences: Array<{ baseDir: string; reference: string }> = [];

  async function flushDeferredReferences(): Promise<void> {
    for (const { baseDir, reference } of deferredReferences) {
      await preloadOrListReferencedDoc(baseDir, reference);
    }
    deferredReferences.length = 0;
  }

  async function addGuidelineWithReferences(
    relativePath: string,
    relevance: GuidelineRelevance,
  ): Promise<void> {
    const result = await addGuidelineFile(relativePath, resolve(cwd, relativePath), relevance);
    if (!result) return;
    const baseDir = ['AGENTS.md', 'REVIEW.md'].includes(relativePath)
      ? cwd
      : dirname(result.absolutePath);
    for (const reference of extractMarkdownDocumentReferences(result.text)) {
      deferredReferences.push({ baseDir, reference });
    }
  }

  async function addRuleDirectory(
    relativeDir: string,
    relevance: GuidelineRelevance,
  ): Promise<void> {
    attempted?.add(`${relative(cwd, resolve(cwd, relativeDir))}/`);
    const resolvedDir = await resolveExistingInsideWorkspace(resolve(cwd, relativeDir));
    if (!resolvedDir) return;
    try {
      const entries = await readdir(resolvedDir.realPath, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile()) continue;
        const ext = entry.name.match(/\.[^.]+$/)?.[0] ?? '';
        if (!RULE_DIRECTORY_FILES.has(ext)) continue;
        await addGuidelineWithReferences(`${relativeDir}/${entry.name}`, relevance);
      }
    } catch {
      /* directory absent */
    }
  }

  // Fragment matched sections round-robin so each gets a prefix before any one
  // section can consume the per-file budget.
  async function addRuleSections(
    governanceRelPath: string,
    rules: { prefix: string; section: string }[],
  ): Promise<void> {
    if (rules.length === 0) return;
    if (remainingCandidateBytes <= 0) {
      markBudgetExhausted();
      return;
    }
    const resolved = await resolveExistingInsideWorkspace(
      resolve(governanceDir, governanceRelPath),
    );
    if (!resolved || seenRealPaths.has(resolved.realPath)) return;
    let source: { text: string; truncated: boolean };
    try {
      source = await readWholeBounded(resolved.realPath);
    } catch {
      return;
    }
    const { sections: deduped, found, missing } = routedRuleSections(source.text, rules);
    const sourceTruncated = source.truncated
      ? deduped
          .filter((entry) => source.text.trimEnd().endsWith(entry.text))
          .map((entry) => entry.key)
      : [];
    if (deduped.length === 0) {
      // Every cited section was unavailable — disclose the request (invariant #4)
      // instead of contributing nothing (missing is non-empty here). Skip rather
      // than overshoot when the bounded note won't fit the remaining budget.
      const note = renderOmissionNote(
        missing.map((section) =>
          source.truncated
            ? `§${section} (not found before source read limit)`
            : `§${section} (not found)`,
        ),
        `.pr-governance/${governanceRelPath}`,
      ).trim();
      const noteBytes = Buffer.byteLength(note, 'utf8');
      if (noteBytes > remainingCandidateBytes) {
        markBudgetExhausted();
        return;
      }
      seen.add(resolved.absolutePath);
      seenRealPaths.add(resolved.realPath);
      remainingCandidateBytes -= noteBytes;
      docs.push({
        label: `.pr-governance/${governanceRelPath} (unavailable)`,
        text: note,
        relevance: GUIDELINE_RELEVANCE.scoped,
      });
      return;
    }
    seen.add(resolved.absolutePath);
    seenRealPaths.add(resolved.realPath);
    const cap = Math.min(MAX_GUIDELINE_FILE_BYTES, remainingCandidateBytes);
    const sources: GuidelineFragmentSource[] = deduped.map((entry) => ({
      id: entry.key,
      label: `§${entry.key}`,
      text: entry.text,
      relevance: GUIDELINE_RELEVANCE.scoped,
    }));
    const fragments = buildFairGuidelineFragments(sources, cap, MAX_GUIDELINE_FRAGMENT_BYTES);
    let bodyCap = cap;
    let plan = selectGuidelineFragments(fragments, bodyCap, (fragment) => fragment.text, '');
    let note = '';
    for (;;) {
      const droppedIds = [
        ...plan.omittedSourceLabels.map((label) => `${label} (partially loaded)`),
        ...sourceTruncated.map((section) => `§${section} (source read truncated)`),
        ...missing.map((section) =>
          source.truncated
            ? `§${section} (not found before source read limit)`
            : `§${section} (not found)`,
        ),
      ];
      note = renderOmissionNote(droppedIds, `.pr-governance/${governanceRelPath}`).trim();
      const separatorBytes = plan.text && note ? 2 : 0;
      const total =
        Buffer.byteLength(plan.text, 'utf8') + separatorBytes + Buffer.byteLength(note, 'utf8');
      if (total <= cap) break;
      const nextBodyCap = Math.max(0, bodyCap - (total - cap));
      if (nextBodyCap === bodyCap) break;
      bodyCap = nextBodyCap;
      plan = selectGuidelineFragments(fragments, bodyCap, (fragment) => fragment.text, '');
    }

    const selectedBySection = new Map<string, string[]>();
    for (const fragment of plan.selected) {
      const parts = selectedBySection.get(fragment.sourceId) ?? [];
      parts.push(fragment.text);
      selectedBySection.set(fragment.sourceId, parts);
    }
    const emitted: GuidelineDoc[] = sources.flatMap((source) => {
      const parts = selectedBySection.get(source.id);
      return parts
        ? [
            {
              label: `.pr-governance/${governanceRelPath} (${source.label})`,
              text: parts.join(''),
              relevance: GUIDELINE_RELEVANCE.scoped,
              ruleIds: found
                .filter((entry) => source.text.includes(entry.text))
                .map((entry) => entry.ruleId),
            },
          ]
        : [];
    });
    if (note) {
      emitted.push({
        label: `.pr-governance/${governanceRelPath} (omissions)`,
        text: note,
        relevance: GUIDELINE_RELEVANCE.governance,
      });
    }
    const usedBytes = emitted.reduce((total, doc) => total + Buffer.byteLength(doc.text), 0);
    if (usedBytes > remainingCandidateBytes || emitted.length === 0) {
      markBudgetExhausted();
      return;
    }
    remainingCandidateBytes -= usedBytes;
    docs.push(...emitted);
  }

  // Diff-scoped routing first, so its rule sections and docs win the budget over
  // the generic files below (see review-routing.ts). Absent or malformed → that
  // whole-file discovery is the fallback.
  {
    const routingText = await readGovernanceFile(GOVERNANCE_ROUTING);
    const routes = routingText ? parseDiffRoutes(routingText) : [];
    if (routes.length > 0) {
      // Route globs are PR-controlled; bound them like `.mdc` globs, compile each
      // once, and fail open past a total work budget so matching can't stall.
      const globCache = new Map<string, GlobToken[][] | null>();
      matchOps = 0;
      const boundedGlobMatch = (glob: string, file: string): boolean => {
        const variants = compileBoundedGlob(glob, globCache);
        if (!variants) return false;
        const target = glob.includes('/') ? file : file.slice(file.lastIndexOf('/') + 1);
        for (const tokens of variants) {
          // Check per variant, not per glob: each variant is a full token pass, so
          // a 64-variant glob could otherwise overshoot the ceiling substantially.
          if (matchOps > MAX_ROUTE_MATCH_OPS) return false;
          if (matchTokens(tokens, target)) return true;
        }
        return false;
      };
      let matched = selectDiffRoutes(routes, changedFiles, boundedGlobMatch);
      // If the work budget was blown mid-scan, the matched set is a partial,
      // order-dependent subset — discard it whole so the outcome is deterministic
      // (whole-file discovery below still supplies guidance) rather than silently
      // dropping whichever routes happened to be scanned last.
      if (matchOps > MAX_ROUTE_MATCH_OPS) matched = { docs: [], ruleIds: [] };
      const readmeText = await readGovernanceFile(GOVERNANCE_INDEX);
      const ruleIdDocs = readmeText ? parseRuleIdDocs(readmeText) : new Map<string, string>();
      const required = requiredReading(readmeText ?? '');
      const wholeDocRealPaths = new Set<string>();
      const routedDocs = new Set<string>();
      for (const doc of matched.docs) {
        const hash = doc.indexOf('#');
        const path = hash < 0 ? doc : doc.slice(0, hash);
        const title = hash < 0 ? '' : doc.slice(hash + 1);
        const resolved = await resolveExistingInsideWorkspace(resolve(cwd, path));
        if (!resolved) continue;
        routedDocs.add(path);
        if (!title) wholeDocRealPaths.add(resolved.realPath);
        else
          routedSections.set(resolved.realPath, [
            ...(routedSections.get(resolved.realPath) ?? []),
            title,
          ]);
      }
      for (const path of wholeDocRealPaths) routedSections.delete(path);
      const sectionsByDoc = new Map<string, { prefix: string; section: string }[]>();
      for (const id of matched.ruleIds) {
        const parsed = splitRuleId(id);
        const raw = parsed && ruleIdDocs.get(parsed.prefix);
        if (!raw) continue;
        // One key per file: two spellings of a path would load or split it twice.
        const doc = relative(governanceDir, resolve(governanceDir, raw));
        sectionsByDoc.set(doc, [...(sectionsByDoc.get(doc) ?? []), parsed]);
      }
      // Mixed heading and numbered-rule routes keep the whole file so neither loses rules.
      for (const doc of sectionsByDoc.keys()) {
        const resolved = await resolveExistingInsideWorkspace(resolve(governanceDir, doc));
        if (resolved) routedSections.delete(resolved.realPath);
      }
      // `docs:` loads first so section candidates cannot consume its budget. A doc
      // loaded whole keeps its cited sections at routed-rule rank by splitting them
      // out; one reached through a symlink stays whole.
      for (const doc of [...routedDocs].sort())
        await addGuidelineWithReferences(doc, GUIDELINE_RELEVANCE.scoped);
      for (const [doc, sections] of [...sectionsByDoc].sort(([a], [b]) => a.localeCompare(b))) {
        const path = resolve(governanceDir, doc);
        const label = relative(cwd, path);
        // A doc every review requires keeps the rules its routes leave uncited.
        if (required.includes(label))
          await addGuidelineFile(label, path, GUIDELINE_RELEVANCE.scoped);
        const whole = docs.findIndex((loaded) => resolve(cwd, loaded.label) === path);
        if (whole < 0) {
          await addRuleSections(doc, sections);
          continue;
        }
        // Only sections past the whole-file cap add bytes; past the candidate budget
        // the split falls back to the capped text and names what that leaves out.
        const added = (loaded: GuidelineDoc[]) =>
          loaded.reduce((total, { text }) => total + Buffer.byteLength(text), 0) -
          Buffer.byteLength(docs[whole].text);
        const capped = () =>
          splitRoutedSections(
            docs[whole],
            sections,
            undefined,
            // Only a doc cut on load can hide a rule past the cut.
            /\[Guidance truncated[^\n]*\]$/.test(docs[whole].text)
              ? 'not found before the read limit'
              : 'not found',
          );
        const source = await readGovernanceFile(doc);
        // A read that stopped at its own limit may end mid-rule: trust the capped text instead.
        let split =
          source && Buffer.byteLength(source) <= MAX_RULE_DOC_BYTES - 4
            ? splitRoutedSections(docs[whole], sections, source)
            : capped();
        if (added(split) > remainingCandidateBytes) {
          markBudgetExhausted();
          split = capped();
        }
        remainingCandidateBytes = Math.max(0, remainingCandidateBytes - Math.max(0, added(split)));
        docs.splice(whole, 1, ...split);
      }
    }
  }

  for (const relativePath of ROOT_GUIDELINE_FILES) {
    await addGuidelineWithReferences(relativePath, GUIDELINE_RELEVANCE.root);
  }
  await addRuleDirectory('.cursor/rules', GUIDELINE_RELEVANCE.root);

  for (const dir of getChangedFileAncestorDirs(changedFiles)) {
    for (const name of SCOPED_GUIDELINE_FILES) {
      await addGuidelineWithReferences(`${dir}/${name}`, GUIDELINE_RELEVANCE.scoped);
    }
    await addRuleDirectory(`${dir}/.cursor/rules`, GUIDELINE_RELEVANCE.scoped);
  }

  const readme =
    (
      await addGuidelineFile(
        '.pr-governance/README.md',
        resolve(governanceDir, 'README.md'),
        GUIDELINE_RELEVANCE.governance,
      )
    )?.text ??
    // A route already loaded the README, whole or in part; its reading chain still applies.
    (await readGovernanceFile(GOVERNANCE_INDEX))?.trim();

  if (readme) {
    // Governance README references are review rules; they outrank the
    // deferred root-guideline references for the remaining budget.
    for (const reference of extractMarkdownDocumentReferences(readme)) {
      await preloadOrListReferencedDoc(governanceDir, reference);
    }
    await flushDeferredReferences();
    const required = requiredReading(readme);
    const rated = splitSeverityRules(docs, required);
    return { ...buildDiscoveredGuidelines(rated, seen, referencedDocs, budgetExhausted), required };
  }

  try {
    attempted?.add('.pr-governance/');
    const resolvedGovernanceDir = await resolveExistingInsideWorkspace(governanceDir);
    if (resolvedGovernanceDir) {
      const entries = await readdir(resolvedGovernanceDir.realPath, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile()) continue;
        await addGuidelineFile(
          `.pr-governance/${entry.name}`,
          resolve(governanceDir, entry.name),
          GUIDELINE_RELEVANCE.governance,
        );
      }
    }
  } catch {
    /* directory absent */
  }

  await flushDeferredReferences();
  const rated = splitSeverityRules(docs, []);
  return buildDiscoveredGuidelines(rated, seen, referencedDocs, budgetExhausted);
}

export async function discoverGuidelines(
  cwd: string,
  changedFiles: string[] = [],
): Promise<string> {
  return formatGuidelines(await discoverGuidelineDocs(cwd, changedFiles));
}

function getChangedFileAncestorDirs(changedFiles: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of changedFiles) {
    const parts = file.split('/').filter(Boolean);
    parts.pop();
    for (let index = 1; index <= parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join('/'));
    }
  }
  return [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
}

function buildDiscoveredGuidelines(
  docs: GuidelineDoc[],
  loadedPaths: Set<string>,
  referencedDocs: Map<string, string>,
  budgetExhausted: boolean,
): DiscoveredGuidelines {
  const referenced = [...referencedDocs]
    .filter(([path]) => !loadedPaths.has(path))
    .map(([, label]) => label)
    .sort();
  return { docs, referenced, budgetExhausted };
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  return buffer.toString('utf8', 0, findUtf8Boundary(buffer, maxBytes));
}

function renderGuidelineFragment(fragment: GuidelineFragment): string {
  return `### ${fragment.label}\n${fragment.text}`;
}

/** Each omitted source with the headings of its sections past the included prefix. */
function skippedSections(sources: GuidelineFragmentSource[], selected: GuidelineFragment[]) {
  return sources.flatMap((source) => {
    const included = selected
      .filter((fragment) => fragment.sourceId === source.id)
      .reduce((text, fragment) => text + fragment.text, '');
    if (included.length === source.text.length) return [];
    const from = included.split('\n').length - 1;
    const headings = markdownHeadings(source.text.split('\n'))
      .filter(({ line, title }) => line >= from && title)
      .map(({ title }) => title);
    return [headings.length ? `${source.label} (${boundedJoin(headings, 256)})` : source.label];
  });
}

function renderGuidelineBlock(
  sources: GuidelineFragmentSource[],
  capBytes: number,
  buildNotice: (omittedSourceLabels: string[], skipped: () => string[]) => string,
): string {
  if (capBytes <= 0) return '';
  const fragments = buildFairGuidelineFragments(sources, capBytes, MAX_GUIDELINE_FRAGMENT_BYTES);
  let bodyCap = capBytes;
  let plan = selectGuidelineFragments(fragments, bodyCap, renderGuidelineFragment);
  // Part headings alone can push a set that fits past the cap.
  if (plan.omittedSourceLabels.length > 0 && !buildNotice([], () => [])) {
    const unsplit = buildGuidelineFragments(sources, Infinity);
    const whole = selectGuidelineFragments(unsplit, capBytes, renderGuidelineFragment);
    if (whole.omittedSourceLabels.length === 0) return whole.text;
  }

  for (;;) {
    const notice = truncateUtf8(
      buildNotice(plan.omittedSourceLabels, () => skippedSections(sources, plan.selected)),
      Math.min(3 * 1024, Math.floor(capBytes / 3)),
    );
    const separator = plan.text && notice ? '\n\n' : '';
    const output = `${plan.text}${separator}${notice}`;
    const outputBytes = Buffer.byteLength(output, 'utf8');
    if (outputBytes <= capBytes) return output;
    const nextBodyCap = Math.max(0, bodyCap - (outputBytes - capBytes));
    if (nextBodyCap === bodyCap) return truncateUtf8(notice, capBytes);
    bodyCap = nextBodyCap;
    plan = selectGuidelineFragments(fragments, bodyCap, renderGuidelineFragment);
  }
}

export function canCheckGlobalGuidelinesInMain(discovered: DiscoveredGuidelines): boolean {
  return (
    !discovered.budgetExhausted &&
    discovered.referenced.length === 0 &&
    discovered.docs.every(
      (doc) =>
        doc.relevance === GUIDELINE_RELEVANCE.root &&
        ROOT_GUIDELINE_FILES.includes(doc.severity ? sectionSource(doc.label) : doc.label) &&
        !doc.globs?.length &&
        !/\[[^\n]*truncated/i.test(doc.text),
    ) &&
    Buffer.byteLength(formatGuidelines(discovered)) <= MAX_FINDER_GUIDELINE_BYTES
  );
}

function guidelineSources(
  docs: GuidelineDoc[],
  relevance: (doc: GuidelineDoc) => number = (doc) => doc.relevance,
): GuidelineFragmentSource[] {
  return docs.map((doc, index) => ({
    id: `${index}:${doc.label}`,
    label: doc.label,
    text: doc.text,
    relevance: relevance(doc),
  }));
}

function uniqueLabels(labels: string[]): string[] {
  return [...new Set(labels)];
}

function omittedLabelText(labels: string[]): string {
  if (labels.length === 0) return '';
  const joined = boundedJoin(labels, MAX_OMITTED_LABEL_BYTES);
  return joined.startsWith('+')
    ? `${labels.length} omitted file(s) not listed (label budget)`
    : `omitted file(s): ${joined}`;
}

const GUIDANCE_BUDGET_HEADING = '### Review guidance budget';

/** The rule text of a formatted guideline block, without the budget note that names what it left out. */
export function withoutBudgetNote(formatted: string): string {
  if (formatted.startsWith(`${GUIDANCE_BUDGET_HEADING}\n`)) return '';
  const at = formatted.indexOf(`\n${GUIDANCE_BUDGET_HEADING}\n`);
  return at < 0 ? formatted : formatted.slice(0, at).trimEnd();
}

/** Paths of the docs whose text `formatted` carries, by the `### label` heading each rendered fragment opens with. */
export function deliveredGuidelinePaths(formatted: string, labels: string[]): Set<string> {
  const headings = new Set(
    formatted
      .split('\n')
      .filter((line) => line.startsWith('### '))
      .map((line) => line.slice(4).replace(/ \[part \d+\/\d+\]$/, '')),
  );
  return new Set(
    labels.filter((label) => headings.has(label)).map((label) => label.replace(/ \(.*\)$/, '')),
  );
}

/**
 * Full guideline render: every loaded doc, plus the budget notice (when the
 * total discovery budget was exhausted) and the referenced-but-not-loaded
 * pointer list. This is what the dedicated guideline-compliance session and
 * the back-compat `discoverGuidelines` wrapper receive.
 */
export function formatGuidelines(discovered: DiscoveredGuidelines): string {
  return renderGuidelineBlock(
    guidelineSources(discovered.docs),
    MAX_GUIDELINE_TOTAL_BYTES,
    (omitted, skipped) =>
      guidelineBudgetNote(
        discovered,
        omitted.length > 0
          ? [
              `Guidance fragments were omitted to stay within the ${MAX_GUIDELINE_TOTAL_BYTES} byte review budget; skipped sections by file: ${boundedJoin(skipped(), MAX_SKIPPED_SECTIONS_BYTES)}.`,
            ]
          : [],
      ),
  );
}

function guidelineBudgetNote(discovered: DiscoveredGuidelines, omissions: string[]): string {
  const notes = [...omissions];
  if (discovered.budgetExhausted) {
    notes.push(
      `Additional files were skipped after the ${MAX_GUIDELINE_CANDIDATE_BYTES} byte guideline candidate budget was reached.`,
    );
  }
  if (discovered.referenced.length > 0) {
    notes.push(
      `Referenced Markdown documents not preloaded: ${boundedJoin(discovered.referenced, MAX_OMITTED_LABEL_BYTES)}. Read any that apply to the changed files or review question.`,
    );
  }
  return notes.length > 0 ? `${GUIDANCE_BUDGET_HEADING}\n${notes.join(' ')}` : '';
}

// Replaying 159 rules cited in real reviews: 50 kept 97% of routed ones while lifting unrouted 37% → 83%.
const ROUTED_DOC_PRIOR = 50;
const MAX_RANKED_SECTION_BYTES = 6 * 1024;
// Per required doc, charged at the clipped size each section renders at.
const MAX_REQUIRED_DOC_BYTES = 12 * 1024;

/**
 * The guideline-compliance budget (JBOT_GUIDELINE_RANK=legacy restores
 * formatGuidelines): every section of every applicable doc on one scale — rule-ID
 * routes, then routed and nearby docs with a head start, then changed-path terms
 * weighted by how critical each file is — filled best-fit, clipping unrouted
 * sections at 6 KB.
 */
export function formatRankedGuidelines(discovered: DiscoveredGuidelines, files: PrFile[]): string {
  // A set small enough for the main prompt stays whole: an incremental follow-up
  // reuses the guideline pass on the promise that main saw every rule (coveredByMain).
  if (canCheckGlobalGuidelinesInMain(discovered)) return formatGuidelines(discovered);
  // Changed-line words were tried as terms and ranked worse: they name unrelated rules.
  const query = new Map<string, number>();
  for (const file of files) {
    const weight = Math.min(2, Math.max(0.2, diffRiskScore(file) / 30));
    for (const term of pathTerms(file.filename))
      query.set(term, Math.max(query.get(term) ?? 0, weight));
  }
  const scored = scoreSections(discovered.docs, query);
  const units = discovered.docs.flatMap((doc, index) => {
    const chain: { order: number; heading: string }[] = [];
    return scored[index].map((section) => {
      const heading = section.level ? section.text.split('\n', 1)[0] : '';
      // The parent headings a subsection needs to read in place, by position: titles repeat.
      const lead = chain.slice(0, Math.max(0, section.level - 1)).filter(Boolean);
      if (section.level) {
        chain.length = section.level - 1;
        chain[section.level - 1] = { order: section.order, heading };
      }
      // A route's bounded omission note goes first, or a full budget would leave the
      // rule IDs it names unreported.
      const note = / \((?:omissions|unavailable)\)$/.test(doc.label);
      const routed = note || doc.label.includes(' (§');
      const rank = note
        ? Number.MAX_VALUE
        : routed
          ? Number.MAX_SAFE_INTEGER
          : section.score + (doc.relevance === GUIDELINE_RELEVANCE.scoped ? ROUTED_DOC_PRIOR : 0);
      return {
        index,
        doc,
        section,
        heading,
        lead,
        rank,
        max: routed ? Infinity : MAX_RANKED_SECTION_BYTES,
      };
    });
  });
  // The repo requires these docs for every review, so they load in reading order,
  // severity rules included, even when no changed path names them.
  // A doc the README requires that carries its own reading list is a router to the
  // rule docs: its procedure text earns no reservation and ranks like any other section.
  const routers = new Set(
    discovered.docs
      .filter((doc) =>
        markdownHeadings(doc.text.split('\n')).some(({ title }) =>
          /^required reading$/i.test(title),
        ),
      )
      // By path: a split can move the heading into one of the doc's sections.
      .map((doc) => doc.label.replace(/ \(.*\)$/, '')),
  );
  const requiredLabels = [
    ...new Set([
      'REVIEW.md',
      ...(discovered.required ?? []).filter((label) => !routers.has(label)),
    ]),
  ];
  requiredLabels.forEach((label, position) => {
    let used = 0;
    for (const unit of units
      .filter((unit) => unit.doc.label === label)
      .sort((a, b) => a.section.order - b.section.order)) {
      used += Math.min(Buffer.byteLength(unit.section.text), unit.max);
      if (used > MAX_REQUIRED_DOC_BYTES) break;
      // Below routed rules, in reading order.
      unit.rank = Number.MAX_SAFE_INTEGER - 1 - position;
    }
  });
  units.sort((a, b) => b.rank - a.rank || a.index - b.index || a.section.order - b.section.order);

  // Notes are bounded lists plus under 512 bytes of fixed prose, so the cap holds by construction.
  const budget =
    MAX_GUIDELINE_TOTAL_BYTES - MAX_SKIPPED_SECTIONS_BYTES - MAX_OMITTED_LABEL_BYTES - 512;
  const clip = ({ section, max }: (typeof units)[number]) =>
    Buffer.byteLength(section.text) <= max
      ? section.text
      : truncateUtf8(section.text, max - 32) + '\n[section truncated]';
  const chosen = new Set<(typeof units)[number]>();
  // Doc headers and headings already charged, so shared parents are paid for once.
  const paid = new Set<string>();
  const skipped: typeof units = [];
  const unrelated = new Set<string>();
  let dropped = 0;
  let used = 0;
  for (const unit of units) {
    // Dropped, not listed: no cited rule in the replay came from an unrouted section naming
    // nothing in the diff. Generic paths alone (src/app/index.ts) give nothing to rank by.
    if (query.size > 0 && unit.rank <= 0) {
      unrelated.add(unit.doc.label);
      dropped += 1;
      continue;
    }
    const header = paid.has(`${unit.index}`) ? 0 : Buffer.byteLength(`### ${unit.doc.label}\n`) + 2;
    const lead = unit.lead.filter((parent) => !paid.has(`${unit.index}:${parent.order}`));
    const bytes =
      header +
      Buffer.byteLength(clip(unit)) +
      Buffer.byteLength(lead.map((parent) => parent.heading).join('\n')) +
      2;
    if (used + bytes > budget) {
      skipped.push(unit);
      continue;
    }
    chosen.add(unit);
    paid.add(`${unit.index}`);
    for (const { order } of [...lead, unit.section]) paid.add(`${unit.index}:${order}`);
    used += bytes;
  }

  const blocks = discovered.docs.flatMap((doc, index) => {
    const mine = [...chosen]
      .filter((unit) => unit.index === index)
      .sort((a, b) => a.section.order - b.section.order);
    if (!mine.length) return [];
    const emitted = new Set<number>();
    const body = mine.map((unit) => {
      const lead = unit.lead.filter((parent) => !emitted.has(parent.order));
      for (const parent of lead) emitted.add(parent.order);
      emitted.add(unit.section.order);
      return [...lead.map((parent) => parent.heading), clip(unit)].join('\n');
    });
    return [`### ${doc.label}\n${body.join('\n')}`];
  });
  // A routed list item has no heading; its label carries the rule ID.
  const listed = skipped.map(({ doc, heading }) =>
    heading ? `${doc.label.replace(/ \(.*\)$/, '')}: ${heading.replace(/^#+\s*/, '')}` : doc.label,
  );
  const note = guidelineBudgetNote(discovered, [
    ...(skipped.length > 0
      ? [
          `Sections not loaded to stay within the ${MAX_GUIDELINE_TOTAL_BYTES} byte review budget, highest-ranked first; open any that apply: ${boundedJoin(listed, MAX_SKIPPED_SECTIONS_BYTES)}.`,
        ]
      : []),
    ...(dropped > 0
      ? [
          `${dropped} sections in ${unrelated.size} docs name nothing in this diff and were omitted.`,
        ]
      : []),
  ]);
  return [...blocks, note].filter(Boolean).join('\n\n');
}

/** The repo's severity rules for the sessions that rate findings, or '' when it has none. */
export function formatSeverityRules(
  discovered: DiscoveredGuidelines,
  maxBytes = MAX_SEVERITY_RULES_BYTES,
): string {
  const docs = discovered.docs.filter((doc) => doc.severity);
  const blocks = docs.map((doc) => `### ${doc.label}\n${doc.text}`);
  const rules = blocks.join('\n\n');
  if (Buffer.byteLength(rules) <= maxBytes) return rules;
  const kept = truncateUtf8(rules, maxBytes - MAX_SEVERITY_NOTE_BYTES);
  const partial = docs.filter((_, index) => !kept.includes(blocks[index]));
  const labels = boundedJoin(uniqueLabels(partial.map((doc) => doc.label)), 200);
  return `${kept}\n[Severity rules truncated; incomplete: ${labels}]`;
}

/**
 * Finder-pass guideline budget. Bug-finder shards and recall lenses get this
 * relevance-ranked slice instead of the full set; the dedicated
 * guideline-compliance session still receives every loaded doc via
 * formatGuidelines. Smaller than MAX_GUIDELINE_TOTAL_BYTES on purpose: finders
 * spend attention on the diff, not on the full standards corpus.
 */
export const MAX_FINDER_GUIDELINE_BYTES = 24 * 1024;
/** Lens passes keep a contract excerpt only: rules are the compliance pass's job. */
export const MAX_LENS_GUIDELINE_BYTES = 8 * 1024;
// Taken first from the finder slice, 1 KB of a lens's: a finding rated without the repo's levels is misrated.
const MAX_SEVERITY_RULES_BYTES = 3 * 1024;
const MAX_SEVERITY_NOTE_BYTES = 256;
// Rendered omitted-doc labels in the budget note (invariant #4 backstop).
const MAX_OMITTED_LABEL_BYTES = 1024;
// Skipped section headings tell a session with tools which part of a file to open.
const MAX_SKIPPED_SECTIONS_BYTES = 1536;

/**
 * Relevance-ranked, byte-capped render for finder sessions (shards + lenses).
 * Equal-relevance docs contribute round-robin fragments, so discovery order
 * and one oversized file cannot decide all coverage.
 */
export function formatFinderGuidelines(
  discovered: DiscoveredGuidelines,
  options: {
    capBytes?: number;
    forFiles?: string[];
    complianceCovers?: boolean;
    canReadWorkspace?: boolean;
    lens?: boolean;
    /** context-pack finders: no pointer stubs or agent skills. */
    contextPack?: boolean;
    /** Guidance was read at this base revision; the checkout holds the PR's version. */
    baseRevision?: string;
  } = {},
): string {
  const capBytes = options.capBytes ?? MAX_FINDER_GUIDELINE_BYTES;
  const complianceCovers = options.complianceCovers ?? true;

  // A rule that declared its own path scope and matches none of the changed
  // files ranks below everything else: demoted (first out under the cap),
  // never dropped outright — the compliance pass still sees the full set.
  const { forFiles } = options;
  const effectiveRelevance = (doc: GuidelineDoc): number =>
    forFiles && doc.globs && !doc.globs.some((glob) => forFiles.some((f) => globMatches(glob, f)))
      ? 0
      : doc.relevance;
  const procedureOmissions: string[] = [];
  // A short doc whose every line names another doc, or an agent skill, sends a finder reading instead of reviewing.
  const pointer = (doc: GuidelineDoc) => {
    const lines = doc.text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    return (
      (Buffer.byteLength(doc.text) < 600 &&
        lines.length > 0 &&
        lines.every((line) => /\.md\b/i.test(line))) ||
      /(^|\/)(\.agents\/|SKILL\.md$)/i.test(doc.label)
    );
  };
  const pointers =
    options.contextPack && !options.lens
      ? discovered.docs.filter((doc) => !doc.severity && pointer(doc)).map((doc) => doc.label)
      : [];
  const pointerLabels = new Set(pointers);
  const finderDocs = discovered.docs.filter((doc) => !pointerLabels.has(doc.label));
  const docs = options.lens
    ? discovered.docs.map((doc) => {
        const lines = doc.text.replace(/\r\n/g, '\n').split('\n');
        const headings = markdownHeadings(lines);
        const omitted = new Set<number>();
        for (const [index, heading] of headings.entries()) {
          // Unknown headings and nested sections may contain domain contracts; retain them.
          if (
            !/^(?:commands|development commands|development workflow|pull request workflow|pr workflow|commit messages|context7 steps|review-quality gate)$/i.test(
              heading.title,
            )
          )
            continue;
          if (/^commands$/i.test(heading.title) && !/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(doc.label))
            continue;
          procedureOmissions.push(`${doc.label}: ${heading.title}`);
          const end = headings[index + 1]?.line ?? lines.length;
          for (let line = heading.line; line < end; line++) omitted.add(line);
        }
        return { ...doc, text: lines.filter((_, index) => !omitted.has(index)).join('\n') };
      })
    : finderDocs;
  let cut = false;
  const render = (sources: GuidelineDoc[], cap: number) =>
    renderGuidelineBlock(
      guidelineSources(sources, effectiveRelevance),
      cap,
      (fragmentOmissions) => {
        cut = fragmentOmissions.length > 0;
        const omitted = uniqueLabels([
          ...fragmentOmissions,
          ...pointers,
          ...(!complianceCovers ? discovered.referenced : []),
        ]);
        if (omitted.length === 0 && !discovered.budgetExhausted && procedureOmissions.length === 0)
          return '';
        const budgetNotes: string[] = [];
        if (procedureOmissions.length > 0) {
          budgetNotes.push(
            `Development-procedure headings and introductory text omitted; nested subsections retained: ${boundedJoin(procedureOmissions, MAX_OMITTED_LABEL_BYTES)}`,
          );
        }
        if (fragmentOmissions.length > 0) {
          budgetNotes.push(
            `Guidance was partially or fully omitted from this pass to stay within the ${capBytes} byte finder budget; ${omittedLabelText(omitted)}`,
          );
        } else if (omitted.length > 0) {
          budgetNotes.push(omittedLabelText(omitted));
        }
        if (discovered.budgetExhausted) {
          budgetNotes.push(
            `repository guidance also hit the ${MAX_GUIDELINE_CANDIDATE_BYTES} byte candidate budget upstream`,
          );
        }
        const coverage = complianceCovers
          ? 'The full set is reviewed by the separate guideline-compliance pass.'
          : options.canReadWorkspace === false
            ? 'The guideline-compliance pass is not running this run. Omitted guidance is unavailable to this session.'
            : options.baseRevision
              ? `The guideline-compliance pass is not running this run. Read any omitted guideline file that applies to the changed files from the base revision with \`git show ${options.baseRevision}:<path>\`; never read guideline files from the working tree, which holds the PR's own version.`
              : 'The guideline-compliance pass is not running this run. Read any omitted file that applies to the changed files.';
        return `${GUIDANCE_BUDGET_HEADING}\n${budgetNotes.join('; ')}. ${coverage}`;
      },
    );
  const rendered = render(docs, capBytes);
  // Pin the severity rules only when something was cut: the pinned block shortens long ones.
  const severityCap = Math.min(MAX_SEVERITY_RULES_BYTES, Math.floor(capBytes / 8));
  const severity = cut ? formatSeverityRules(discovered, severityCap) : '';
  const room = capBytes - Buffer.byteLength(severity) - 2;
  if (!severity || room < 0) return rendered;
  const rest = docs.filter((doc) => !doc.severity);
  return `${severity}\n\n${render(rest, room)}`;
}

/**
 * The guideline text a finder session receives. When the compliance pass runs
 * it audits the full set in parallel, so finders keep the relevance-ranked
 * slice — byte-identical to the slice used before this selector existed. When
 * it is skipped, only backends that cannot read the checkout still widen to
 * the full set ("no doc seen by zero sessions" is load-bearing only there);
 * tool-capable finders keep the slice with the omitted docs named for
 * on-demand reads. Lenses never widen: the main finder carries the full set
 * in that case and a lens keeps its `MAX_LENS_GUIDELINE_BYTES` excerpt.
 * `widen: 'full'` (JBOT_GUIDELINE_WIDEN=full) restores the old
 * widen-everywhere behavior.
 */
export function selectFinderGuidelineText(params: {
  discovered: DiscoveredGuidelines;
  forFiles: string[];
  complianceRuns: boolean;
  mainCanReadWorkspace: boolean;
  widen: 'auto' | 'full';
  full: string;
  lens?: boolean;
  contextPack?: boolean;
  baseRevision?: string;
}): string {
  const full = !params.complianceRuns && (params.widen === 'full' || !params.mainCanReadWorkspace);
  if (full && !params.lens) return params.full;
  return formatFinderGuidelines(params.discovered, {
    forFiles: params.forFiles,
    complianceCovers: params.complianceRuns,
    canReadWorkspace: params.mainCanReadWorkspace,
    capBytes: params.lens ? MAX_LENS_GUIDELINE_BYTES : full ? MAX_GUIDELINE_TOTAL_BYTES : undefined,
    lens: params.lens,
    contextPack: params.contextPack,
    baseRevision: params.baseRevision,
  });
}

function extractMarkdownDocumentReferences(markdown: string): string[] {
  const references: string[] = [];
  const patterns = [/`([^`\n]+\.md(?:#[^`\n]+)?)`/gi, /\[[^\]]+\]\(([^)\s]+\.md(?:#[^)]+)?)\)/gi];

  for (const pattern of patterns) {
    for (const match of markdown.matchAll(pattern)) {
      const reference = match[1]?.trim();
      if (reference) references.push(reference);
    }
  }

  return [...new Set(references)];
}

function resolveMarkdownReference(
  cwd: string,
  baseDir: string,
  reference: string,
): string | undefined {
  const pathWithoutAnchor = reference.split('#')[0];
  if (!pathWithoutAnchor || /^[a-z][a-z0-9+.-]*:/i.test(pathWithoutAnchor)) return undefined;

  // Governance README refs resolve from .pr-governance unless they
  // explicitly start at .pr-governance.
  const referenceBaseDir = pathWithoutAnchor.startsWith('.pr-governance') ? cwd : baseDir;
  const resolvedPath = resolve(referenceBaseDir, pathWithoutAnchor);
  return isInsideDirectory(cwd, resolvedPath) ? resolvedPath : undefined;
}

function isInsideDirectory(parent: string, child: string): boolean {
  const relativePath = relative(resolve(parent), resolve(child));
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function findUtf8Boundary(buffer: Buffer, length: number): number {
  let start = length;
  while (start > 0 && (buffer[start - 1] & 0xc0) === 0x80) {
    start -= 1;
  }

  if (start === length) {
    const lastByte = buffer[length - 1];
    return utf8SequenceLength(lastByte) > 1 ? length - 1 : length;
  }

  const leadIndex = start - 1;
  const sequenceLength = utf8SequenceLength(buffer[leadIndex]);
  return length - leadIndex < sequenceLength ? leadIndex : length;
}

function utf8SequenceLength(byte: number): number {
  if (byte <= 0x7f) return 1;
  if (byte >= 0xc2 && byte <= 0xdf) return 2;
  if (byte >= 0xe0 && byte <= 0xef) return 3;
  if (byte >= 0xf0 && byte <= 0xf4) return 4;
  return 1;
}

function formatGuidelineLabel(cwd: string, path: string): string {
  return relative(resolve(cwd), resolve(path));
}
