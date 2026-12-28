/**
 * Diff-scoped review routing. A repo can declare, per changed-path glob, which
 * governance docs and rule IDs apply (a `rules-for-diff.yaml`), and map rule-ID
 * prefixes to the doc that defines them (the "Rule IDs" section of a governance
 * README). jbot then loads the matched docs and the specific rule SECTIONS
 * ahead of generic guidance, so a large standards file contributes its relevant
 * sections instead of an arbitrary head-of-file truncation.
 *
 * Every parser is fail-safe: malformed or oversized input yields an empty
 * result, and the caller falls back to whole-file discovery. These are pure
 * (string in, value out); file IO and byte budgeting live in the caller.
 */

export interface DiffRoute {
  name: string;
  paths: string[];
  docs: string[];
  rules: string[];
}

const MAX_ROUTING_BYTES = 64 * 1024;
const MAX_ROUTES = 300;
const MAX_LIST_ITEMS = 400;

/**
 * Parse the bounded `entries:` list of a rules-for-diff.yaml. Only the shape
 * this schema uses is recognized — `name` scalars and `paths`/`docs`/`rules`
 * bracketed lists (inline or multi-line); anything else is ignored, not an
 * error. Not a general YAML parser.
 */
export function parseDiffRoutes(text: string): DiffRoute[] {
  if (text.length > MAX_ROUTING_BYTES) return [];
  const yamlText = text.replace(/\r\n/g, '\n');
  const region = yamlText.match(/^entries:[ \t]*$([\s\S]*)/m)?.[1];
  if (!region) return [];
  // Keep the first MAX_ROUTES rather than rejecting the whole file: routed docs
  // (often nested under `.pr-governance/design/`) are reachable ONLY via routing
  // — generic discovery does not recurse there — so dropping all routing would
  // lose more guidance than dropping the overflow tail.
  const routes: DiffRoute[] = [];
  for (const block of region.split(/^[ \t]*-[ \t]+name:/m).slice(1, MAX_ROUTES + 1)) {
    const name = block.match(/^[ \t]*(.+)$/m)?.[1]?.trim();
    if (!name) continue;
    routes.push({
      name,
      paths: parseBracketList(block, 'paths'),
      docs: parseBracketList(block, 'docs'),
      rules: parseBracketList(block, 'rules'),
    });
  }
  return routes;
}

/** A line-anchored `key: [ ... ]` list; items are comma-separated, quotes optional. */
function parseBracketList(block: string, key: string): string[] {
  // `\s*` after the colon: the schema puts the `[` on the same line (inline)
  // or on the next (multi-line block).
  const inner = block.match(new RegExp(`(?:^|\\n)[ \\t]*${key}:\\s*\\[([\\s\\S]*?)\\]`))?.[1];
  if (inner === undefined) return [];
  return splitTopLevel(inner)
    .map((token) =>
      token
        .trim()
        .replace(/^['"]|['"]$/g, '')
        .trim(),
    )
    .filter((token) => token.length > 0)
    .slice(0, MAX_LIST_ITEMS);
}

/**
 * Split on commas that are outside quotes and brace sets, so a brace-set glob
 * (`**​/*.{ts,tsx}`) the downstream matcher supports stays one item instead of
 * splitting into two broken paths.
 */
function splitTopLevel(inner: string): string[] {
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | undefined;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      items.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  items.push(current);
  return items;
}

/**
 * Parse a governance README's rule-ID declaration into `PREFIX → doc path`
 * (the path is relative to the README's directory). Matches a backticked
 * `` `PREFIX-<n>` `` or `` `PREFIX-<section>.<n>` `` followed on the same line by the
 * first backticked `.md` path — covering the phrasings in the wild (`— sections of`,
 * `— a bullet in`, `maps to`).
 */
export function parseRuleIdDocs(readmeText: string): Map<string, string> {
  const map = new Map<string, string>();
  const pattern = /`([A-Za-z][A-Za-z0-9]*)-<\w+>(?:\.<\w+>)*`[^`\n]*?`([^`\n]+\.md)`/gi;
  for (const match of readmeText.replace(/\r\n/g, '\n').matchAll(pattern))
    map.set(match[1].toUpperCase(), match[2].trim());
  return map;
}

// A real rule id is short (`TS-16.2`); reject absurdly long ones so a
// PR-controlled routing file can't inject a huge section number that later
// bloats a bundle label or omission note past budget.
const MAX_RULE_ID_LENGTH = 64;

/** Split `TS-16.2` (or `INV-013-A`) into its prefix and section; undefined if not an ID. */
export function splitRuleId(id: string): { prefix: string; section: string } | undefined {
  const trimmed = id.trim();
  if (trimmed.length > MAX_RULE_ID_LENGTH) return undefined;
  const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)-(\d+(?:\.\d+)*(?:-[A-Za-z0-9]+)?)$/);
  return match ? { prefix: match[1].toUpperCase(), section: match[2] } : undefined;
}

/** Docs + rule IDs of every route whose paths glob-match at least one changed file. */
export function selectDiffRoutes(
  routes: DiffRoute[],
  changedFiles: string[],
  matches: (glob: string, file: string) => boolean,
): { docs: string[]; ruleIds: string[] } {
  const docs = new Set<string>();
  const ruleIds = new Set<string>();
  for (const route of routes) {
    if (!route.paths.some((glob) => changedFiles.some((file) => matches(glob, file)))) continue;
    for (const doc of route.docs) docs.add(doc);
    for (const rule of route.rules) ruleIds.add(rule);
  }
  return { docs: [...docs], ruleIds: [...ruleIds] };
}

/**
 * Extract the section a numbered heading owns. Sections are numbered headings
 * (`## 6. Title`, `### 6.2 Title`); a rule's section number is the heading's
 * leading numeric token (a trailing dot on whole numbers is ignored). Given the
 * rule's prefix, a heading titled with that exact ID (`### INV-001`,
 * `### INV-013-A`, zero padding included) wins over a numbered heading. Bounded
 * by the `#` level, not the number: a `##` section runs to the next `##`/`#`,
 * so its deeper (`###`) subsections are included, while flat same-level
 * headings (`## 16` then `## 16.2`) stay separate — which is what a doc that
 * cites both `TS-16` and `TS-16.2` wants (no duplicated body). With no such
 * heading, the list item that opens with the exact ID (`- **TS-16.2** …`).
 */
export function extractRuleSection(
  docText: string,
  section: string,
  prefix?: string,
): string | undefined {
  const lines = docText.replace(/\r\n/g, '\n').split('\n');
  const headings = markdownHeadings(lines);
  const numbered = headings.findIndex(
    ({ title }) => title.match(/^(\d+(?:\.\d+)*)(?=\s|$|[.:)\-–—])/)?.[1] === section,
  );
  const byId = (title: string) => {
    const id = title.match(
      /^([A-Za-z][A-Za-z0-9]*)-(\d+(?:\.\d+)*(?:-[A-Za-z0-9]+)?)(?=\s|$|[.:,)–—]|-(?![A-Za-z0-9]))/,
    );
    return id?.[1].toUpperCase() === prefix?.toUpperCase() && id?.[2] === section;
  };
  const titled = prefix ? headings.findIndex(({ title }) => byId(title)) : -1;
  const start = titled >= 0 ? titled : numbered;
  if (start < 0) return prefix && extractRuleBullet(lines, `${prefix}-${section}`);
  const first = headings[start];
  const end = headings.slice(start + 1).find(({ level }) => level <= first.level)?.line;
  return lines.slice(first.line, end).join('\n').trim();
}

/** The list item that opens with a rule ID, with its wrapped and nested lines. */
function extractRuleBullet(lines: string[], id: string): string | undefined {
  const fenced = fencedLines(lines);
  const start = lines.findIndex(
    (line, index) =>
      !fenced[index] &&
      /^\s*(?:[-*+]|\d+[.)])\s+[*_`]*([A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*(?:-[A-Za-z0-9]+)?)(?![\w-])/
        .exec(line)?.[1]
        .toUpperCase() === id.toUpperCase(),
  );
  if (start < 0) return undefined;
  const indent = lines[start].search(/\S/);
  const end = lines.findIndex(
    (line, index) =>
      index > start &&
      line.trim() &&
      line.search(/\S/) <= indent &&
      // Inside a fence the item opened, unindented example lines still belong to it.
      (fenced[index]
        ? fenced[index] === 'open'
        : !lines[index - 1].trim() || /^\s*(?:[-*+]|\d+[.)]|#{1,6})\s/.test(line)),
  );
  return lines
    .slice(start, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

/** Which lines sit in ``` / ~~~ fences: headings and rules there are examples, not policy. */
function fencedLines(lines: readonly string[]): ('open' | 'inside' | undefined)[] {
  // CommonMark fence rules: at most 3 spaces of indent; a fence closes only on a
  // bare run of the SAME character at least as long as the opener — so
  // ` ```example `, a `~~~` in a ``` block, and a shorter ``` in a ```` block all
  // fail to close it.
  const fenced: ('open' | 'inside' | undefined)[] = [];
  let fenceChar: '`' | '~' | undefined;
  let fenceLen = 0;
  for (const line of lines) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const run = m?.[1];
    const char = run?.[0] as '`' | '~' | undefined;
    if (fenceChar === undefined) {
      const opens = char !== undefined && (char === '~' || !m![2].includes('`'));
      fenced.push(opens ? 'open' : undefined);
      if (opens) {
        fenceChar = char;
        fenceLen = run!.length;
      }
    } else {
      fenced.push('inside');
      if (char === fenceChar && run!.length >= fenceLen && m![2].trim() === '') {
        fenceChar = undefined;
      }
    }
  }
  return fenced;
}

export function markdownHeadings(lines: readonly string[]) {
  const fenced = fencedLines(lines);
  return lines.flatMap((line, index) => {
    const match = fenced[index] ? null : line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
    return match
      ? [
          {
            line: index,
            level: match[1].length,
            title: (match[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim(),
          },
        ]
      : [];
  });
}
