import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  canCheckGlobalGuidelinesInMain,
  citedGuidelineSections,
  discoverBaseGuidelineDocs,
  discoverGuidelineDocs,
  formatFinderGuidelines,
  MAX_FINDER_GUIDELINE_BYTES,
  MAX_LENS_GUIDELINE_BYTES,
  formatGuidelines,
  formatRankedGuidelines,
  formatSeverityRules,
  splitRoutedSections,
} from '../src/shared/review-context.ts';

// Synthetic .pr-governance fixture (no repo content). TECHNICAL_STANDARDS is
// padded so §16.2 sits well past the 24 KB per-file cap: a whole-file load would
// truncate before reaching it, so section extraction is the only way it loads.
function buildGovernanceRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'jbot-gov-'));
  mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
  mkdirSync(join(root, '.pr-governance/design'), { recursive: true });

  writeFileSync(
    join(root, '.pr-governance/README.md'),
    [
      '## Rule IDs',
      '- `INV-<n>` — sections of `design/INVARIANTS.md`',
      '- `TS-<n>` — sections of `design/TECHNICAL_STANDARDS.md`',
    ].join('\n'),
  );
  writeFileSync(
    join(root, '.pr-governance/review/rules-for-diff.yaml'),
    [
      'version: 1',
      'entries:',
      '  - name: services',
      "    paths: ['apps/**/*.service.ts']",
      "    docs: ['.pr-governance/design/SEAMS.md']",
      '    rules: [TS-6, TS-6.1, TS-16.2]',
    ].join('\n'),
  );
  writeFileSync(join(root, '.pr-governance/design/SEAMS.md'), '# Seams\nrouted whole doc body');
  // §2 (uncited) is padded past 24 KB so §16.2 lives past the per-file cap: a
  // whole-file 24 KB load would stop in §2, but section extraction still reaches it.
  const filler = `\n${'padding to push §16.2 past the 24 KB whole-file cap. '.repeat(40)}`;
  writeFileSync(
    join(root, '.pr-governance/design/TECHNICAL_STANDARDS.md'),
    [
      '# Technical Standards',
      '## 6. Helpers', // nested parent — cited alongside its `### 6.1` child
      'parent body',
      '### 6.1 Nested child',
      'NESTED-CHILD-MARKER body',
      '## 2. Filler',
      `uncited body${filler.repeat(12)}`,
      '## 16. AI',
      'ai body',
      '## 16.2 Service parity',
      'THE-SERVICE-PARITY-RULE body',
      '## 17. Next',
      'seventeen body',
    ].join('\n'),
  );
  return root;
}

function writeRoutedRepo(root: string, opts: { paths?: string; rules: string; doc: string }): void {
  mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
  mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
  writeFileSync(
    join(root, '.pr-governance/README.md'),
    '## Rule IDs\n- `TS-<n>` maps to `design/TECHNICAL_STANDARDS.md`',
  );
  writeFileSync(
    join(root, '.pr-governance/review/rules-for-diff.yaml'),
    `entries:\n  - name: s\n    paths: ${opts.paths ?? "['x/**']"}\n    rules: [${opts.rules}]`,
  );
  writeFileSync(join(root, '.pr-governance/design/TECHNICAL_STANDARDS.md'), opts.doc);
}

function routedDocs(docs: Array<{ label: string; text: string; relevance: number }>): Array<{
  label: string;
  text: string;
  relevance: number;
}> {
  return docs.filter((doc) => doc.label.includes('TECHNICAL_STANDARDS.md'));
}

describe('discoverGuidelineDocs with diff routing', () => {
  const roots: string[] = [];
  after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

  it('loads matched rule sections (past the file cap) instead of the whole doc', async () => {
    const root = buildGovernanceRepo();
    roots.push(root);
    const { docs } = await discoverGuidelineDocs(root, ['apps/core/src/thing.service.ts']);

    const tsSections = routedDocs(docs);
    const text = tsSections.map((doc) => doc.text).join('\n');
    const labels = tsSections.map((doc) => doc.label).join('\n');
    assert.match(text, /THE-SERVICE-PARITY-RULE/, '§16.2 is included despite its offset');
    assert.match(labels, /§16\.2/);
    assert.ok(
      tsSections.every((doc) => doc.relevance === 3),
      'routed sections rank scoped',
    );
    // §6.1 is nested under the also-cited §6, so it appears once (deduped), not twice.
    assert.equal(text.match(/NESTED-CHILD-MARKER/g)?.length, 1);
    assert.ok(!labels.includes('§6.1'), 'the deduped child is not named in the label');

    // The whole (large) file is not also loaded — the sections stand in for it.
    assert.ok(!docs.some((d) => d.label.endsWith('TECHNICAL_STANDARDS.md')));
    // A routed `docs:` entry loads whole.
    assert.ok(docs.some((d) => d.label.endsWith('SEAMS.md')));
  });

  it('loads routed list-item rules and keeps the rest of a doc every review requires', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-list-rules-'));
    roots.push(root);
    // Past the size a short parent section is kept whole at.
    const long = 'Round once. '.repeat(200);
    writeRoutedRepo(root, {
      rules: 'TS-5.2, UX-1.2',
      doc: `## 1. Types\n- **TS-1.1** Name types.\n## 5. Amounts\n- **TS-5.1** ${long}\n- **TS-5.2** Show the sign.`,
    });
    writeFileSync(
      join(root, '.pr-governance/design/UX.md'),
      `## 1. Layout\n- **UX-1.1** ${long}\n- **UX-1.2** Align amounts.`,
    );
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      [
        '## Rule IDs',
        '- `TS-<section>.<n>` — a bullet in `design/TECHNICAL_STANDARDS.md`',
        '- `UX-<section>.<n>` — a bullet in `design/UX.md`',
        '### PR review',
        '- `design/TECHNICAL_STANDARDS.md`',
      ].join('\n'),
    );
    const { docs } = await discoverGuidelineDocs(root, ['x/a.ts']);
    const texts = Object.fromEntries(docs.map((doc) => [doc.label, doc.text]));
    const standards = '.pr-governance/design/TECHNICAL_STANDARDS.md';
    assert.equal(texts[`${standards} (§5.2)`], '- **TS-5.2** Show the sign.');
    assert.match(texts[standards], /TS-1\.1[^]*TS-5\.1/);
    assert.doesNotMatch(texts[standards], /TS-5\.2/);
    assert.equal(texts['.pr-governance/design/UX.md (§1.2)'], '- **UX-1.2** Align amounts.');
    assert.equal(texts['.pr-governance/design/UX.md'], undefined);
  });

  it('gives every oversized matched section a prefix and names partial sections', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-cap-'));
    roots.push(root);
    const sections = Array.from({ length: 8 }, (_, index) => index + 1);
    writeRoutedRepo(root, {
      rules: sections.map((section) => `TS-${section}`).join(', '),
      doc: sections
        .flatMap((section) => [
          `## ${section}. Section`,
          `SECTION-${section}-MARKER`,
          'x'.repeat(20000),
        ])
        .join('\n'),
    });
    const text = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs)
      .map((doc) => doc.text)
      .join('\n');
    for (const section of sections) assert.match(text, new RegExp(`SECTION-${section}-MARKER`));
    assert.match(text, /Omitted from this bundle[\s\S]*partially loaded/);
  });

  it("adds a routed sub-rule's short parent defaults but not its siblings or a long lead-in", async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-parent-'));
    roots.push(root);
    writeRoutedRepo(root, {
      rules: 'TS-13.1, TS-16.2',
      doc: [
        '## 13. Defaults',
        'NO-PESSIMISTIC-LOCKS',
        '## 13.1 Threading',
        'THREAD-VERSIONS',
        '## 13.2 Other',
        'SIBLING-RULE',
        '## 16. Long lead-in',
        'x'.repeat(3000),
        '### 16.2 Parity',
        'PARITY-RULE',
      ].join('\n'),
    });
    const docs = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    assert.deepEqual(
      docs.map((doc) => doc.label.replace(/.*\(/, '(')),
      ['(§13)', '(§13.1)', '(§16.2)'],
    );
    assert.deepEqual(
      docs.map((doc) => doc.ruleIds),
      [['TS-13'], ['TS-13.1'], ['TS-16.2']],
    );
    assert.match(docs[0].text, /NO-PESSIMISTIC-LOCKS/);
    assert.doesNotMatch(docs.map((doc) => doc.text).join('\n'), /SIBLING-RULE|x{3000}/);
  });

  it('routes each prefix to its own ID heading in a doc shared by two prefixes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-gov-'));
    roots.push(root);
    writeRoutedRepo(root, {
      rules: 'TS-013, OTHER-013, TS-5, OTHER-5, TS-13.1, OTHER-99',
      doc: [
        '# T',
        '### OTHER-013',
        'OTHER-RULE',
        '### TS-013',
        'TS-RULE',
        '## 5. Shared',
        'SHARED-RULE',
        '## TS-13',
        'TS-13-DEFAULTS',
        'second line',
        '### TS-13.1',
        'CHILD-RULE',
      ].join('\n'),
    });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '- `TS-<n>` maps to `design/TECHNICAL_STANDARDS.md`\n- `OTHER-<n>` maps to `design/TECHNICAL_STANDARDS.md`',
    );
    const sections = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    const text = sections.map((doc) => doc.text).join('\n');
    const labels = sections.map((doc) => doc.label).join('\n');
    assert.ok(text.includes('### TS-013\nTS-RULE') && text.includes('### OTHER-013\nOTHER-RULE'));
    assert.ok(labels.includes('§TS-013') && labels.includes('§OTHER-013'), labels);
    // A numbered section both prefixes route loads once.
    assert.equal(text.match(/SHARED-RULE/g)?.length, 1);
    // A routed sub-rule brings its ID-titled parent's defaults.
    assert.match(text, /TS-13-DEFAULTS/);
    // Labels and notes name the prefix when one doc serves several.
    assert.match(text, /§OTHER-99 \(not found\)/);
  });

  it('names a cited section absent from the source instead of dropping it silently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-missing-'));
    roots.push(root);
    writeRoutedRepo(root, { rules: 'TS-1, TS-9', doc: '## 1. First\nSECTION-ONE' });
    const sections = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    const text = sections.map((doc) => doc.text).join('\n');
    assert.match(text, /SECTION-ONE/);
    assert.match(text, /§9 \(not found\)/, 'the absent cited section is disclosed');
    assert.ok(!sections.some((doc) => doc.label.includes('§9')));
  });

  it('bounds pathological route globs (over-length and over-expanding) so they cannot stall the matcher', async () => {
    // Each glob would match its file if unbounded; both must be rejected — one by
    // MAX_GLOB_LENGTH (short-circuits first), one by MAX_GLOB_VARIANTS (2^7 > 64).
    const cases = [
      { tag: 'length', paths: `['${'*'.repeat(130)}']`, file: 'a.ts' },
      { tag: 'variants', paths: `['x/${'{a,b}'.repeat(7)}.ts']`, file: 'x/aaaaaaa.ts' },
    ];
    for (const { tag, paths, file } of cases) {
      const root = mkdtempSync(join(tmpdir(), `jbot-glob-${tag}-`));
      roots.push(root);
      writeRoutedRepo(root, { paths, rules: 'TS-1', doc: '## 1. First\nSECTION-ONE' });
      const { docs } = await discoverGuidelineDocs(root, [file]);
      assert.ok(!docs.some((d) => d.label.includes('§')), `${tag}-bounded glob loads no section`);
    }
  });

  it('matches many globs across varied-length files correctly (compiled cache + shared scratch)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-multi-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '## Rule IDs\n- `TS-<n>` maps to `design/TECHNICAL_STANDARDS.md`',
    );
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      "entries:\n  - name: a\n    paths: ['apps/**']\n    rules: [TS-1]\n  - name: b\n    paths: ['libs/**']\n    rules: [TS-2]",
    );
    writeFileSync(
      join(root, '.pr-governance/design/TECHNICAL_STANDARDS.md'),
      '## 1. First\nSECTION-ONE\n## 2. Second\nSECTION-TWO',
    );
    // The long apps path grows the shared match scratch; libs/** must still match
    // the short libs path afterward (reused scratch not corrupted across calls).
    const sections = routedDocs(
      (
        await discoverGuidelineDocs(root, [
          'apps/really/deep/nested/dir/component.tsx',
          'libs/y.ts',
        ])
      ).docs,
    );
    const text = sections.map((doc) => doc.text).join('\n');
    assert.match(text, /SECTION-ONE/, 'apps/** matched via TS-1');
    assert.match(text, /SECTION-TWO/, 'libs/** matched via TS-2 after the scratch grew');
  });

  it('honors whole-doc precedence (via a symlinked docs: entry) over section extraction', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-symlink-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '## Rule IDs\n- `INV-<n>` maps to `design/INVARIANTS.md`',
    );
    writeFileSync(
      join(root, '.pr-governance/design/INVARIANTS.md'),
      '# Invariants\n## 1. First\nWHOLE-VIA-SYMLINK',
    );
    // docs: points at a symlink to the same file the rule maps to; real-path
    // comparison must still treat it as the whole-doc request.
    symlinkSync('INVARIANTS.md', join(root, '.pr-governance/design/inv-link.md'));
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      "entries:\n  - name: s\n    paths: ['x/**']\n    docs: ['.pr-governance/design/inv-link.md']\n    rules: [INV-1]",
    );
    const { docs } = await discoverGuidelineDocs(root, ['x/a.ts']);
    assert.ok(
      docs.some((d) => d.text.includes('WHOLE-VIA-SYMLINK')),
      'the symlinked target loads whole',
    );
    assert.ok(!docs.some((d) => d.label.includes('§')), 'section extraction was skipped');
  });

  it('splits cited sections out of a whole doc, leaving the rest under its label', () => {
    const capped = [
      '# Invariants',
      'intro',
      '## 1. Authority',
      'ONE body',
      '## 2. Layering',
      'TWO body',
      '### 2.1 Nested',
      'NESTED body',
      '## 3. Uncited',
      'THREE body',
      // A fenced example of a cited heading is not that section.
      '```md',
      '## 5. Late',
      '```',
      '## 4. Defaults',
      'DEFAULT one',
      'DEFAULT two',
      '### 4.1 Sub-rule',
      'SUB body',
    ].join('\n');
    const doc = {
      label: '.pr-governance/design/INVARIANTS.md',
      relevance: 3 as const,
      // The whole-file cap cut §5 mid-section in the loaded text.
      text: `${capped}\n## 5. Late\nLATE head\n\n[Guidance truncated after 64 bytes to keep the review prompt bounded.]`,
    };
    const split = splitRoutedSections(
      doc,
      ['2.1', '2', '1', '4.1', '5', '9'].map((section) => ({ prefix: 'INV', section })),
      `${capped}\n## 5. Late\nLATE head\nLATE tail`,
    );
    assert.deepEqual(
      split.map(({ label }) => label),
      [
        ...['1', '2', '4', '4.1', '5'].map((key) => `${doc.label} (§${key})`),
        doc.label,
        `${doc.label} (omissions)`,
      ],
    );
    // A cited child stays inside its cited parent; a sub-rule brings its parent's short defaults.
    assert.match(split[1].text, /TWO body[^]*NESTED body/);
    assert.deepEqual(split[1].ruleIds, ['INV-2', 'INV-2.1']);
    assert.equal(split[2].text, '## 4. Defaults\nDEFAULT one\nDEFAULT two');
    assert.match(split[4].text, /LATE tail/);
    assert.equal(
      split[5].text,
      '# Invariants\nintro\n\n## 3. Uncited\nTHREE body\n```md\n## 5. Late\n```\n\n[Guidance truncated after 64 bytes to keep the review prompt bounded.]',
    );
    assert.match(
      split[6].text,
      /§9 \(not found\) — read from \.pr-governance\/design\/INVARIANTS\.md /,
    );
  });

  it('keeps rule-ID routes at routed rank for a doc another route loads whole', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-whole-and-rules-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '## Rule IDs\n- `INV-<n>` maps to `design/INVARIANTS.md`',
    );
    const filler = 'Unrelated prose that names nothing in the diff. '.repeat(60);
    writeFileSync(
      join(root, '.pr-governance/design/INVARIANTS.md'),
      `# Invariants\n## 1. Authority\nCITED-RULE body\n## 2. Other\n${filler}`,
    );
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      [
        'entries:',
        '  - name: whole',
        "    paths: ['x/**']",
        "    docs: ['.pr-governance/design/INVARIANTS.md']",
        '  - name: rules',
        "    paths: ['x/**']",
        '    rules: [INV-1, INV-9]',
      ].join('\n'),
    );
    const discovered = await discoverGuidelineDocs(root, ['x/refund.ts']);
    const label = '.pr-governance/design/INVARIANTS.md';
    assert.deepEqual(
      discovered.docs.filter((doc) => doc.label.startsWith(label)).map((doc) => doc.label),
      [`${label} (§1)`, label, `${label} (omissions)`],
    );
    // Neither names anything in the diff, so only routed rank carries them.
    const out = formatRankedGuidelines(discovered, [{ filename: 'x/refund.ts' }]);
    assert.match(out, /CITED-RULE body/);
    assert.match(out, /§9 \(not found\)/);
  });

  it("reads the README's review reading when a route already loaded part of the README", async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-routed-readme-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '## Rule IDs\nnone\n## Reading\n### PR review\n- `review/CHECKLIST.md`',
    );
    writeFileSync(join(root, '.pr-governance/review/CHECKLIST.md'), '# Checklist\nCheck it.');
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      "entries:\n  - name: governance\n    paths: ['x/**']\n    docs: ['.pr-governance/README.md#Rule IDs']",
    );
    const { required } = await discoverGuidelineDocs(root, ['x/a.ts']);
    assert.deepEqual(required, ['.pr-governance/review/CHECKLIST.md']);
  });

  it("keeps a route's omission note when routed rules fill the budget", () => {
    const out = formatRankedGuidelines(
      {
        docs: [
          { label: 'RULES.md (§1)', relevance: 3, text: `## 1. Big\n${'rule '.repeat(19_035)}` },
          {
            label: 'RULES.md (§5.2)',
            relevance: 3,
            text: `- **TS-5.2** ${'rule '.repeat(19_035)}`,
          },
          { label: 'RULES.md (omissions)', relevance: 2, text: '[Omitted: §9 (not found)]' },
        ],
        referenced: [],
        budgetExhausted: false,
      },
      [{ filename: 'payments/refund.ts' }],
    );
    // The note goes first; a rule it displaces is listed by heading, or by ID when it has none.
    assert.match(out, /§9 \(not found\)/);
    assert.match(out, /Sections not loaded[^]*RULES\.md: 1\. Big, RULES\.md \(§5\.2\)/);
  });

  it('gives no reservation to a required doc that only routes to a reading list', () => {
    const procedure = (label: string, heading: string) => ({
      label,
      relevance: 2 as const,
      text: `# Prompt\n## ${heading}\n- rule docs\n## Procedure\nPROCEDURE-${heading} text.`,
    });
    const out = formatRankedGuidelines(
      {
        docs: [
          procedure('review/ROUTER.md', 'Required Reading'),
          procedure('review/RULES.md', 'Scope'),
        ],
        referenced: [],
        budgetExhausted: false,
        required: ['review/ROUTER.md', 'review/RULES.md'],
      },
      [{ filename: 'payments/refund.ts' }],
    );
    assert.match(out, /PROCEDURE-Scope/);
    assert.doesNotMatch(out, /PROCEDURE-Required Reading/);
  });

  it('discloses a route whose every cited section is unavailable, bounded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-allmiss-'));
    roots.push(root);
    // §97/§98 are absent; a bounded "unavailable" record must still name them.
    writeRoutedRepo(root, { rules: 'TS-97, TS-98', doc: '## 1. Only\nSECTION-ONE' });
    const { docs } = await discoverGuidelineDocs(root, ['x/a.ts']);
    const rec = docs.find((d) => d.label.includes('unavailable'))!;
    assert.match(rec.text, /§97 \(not found\)/);
    assert.ok(!docs.some((d) => d.label.includes('§')), 'no section bundle — nothing resolved');
  });

  it('keeps body+note within the per-file cap when the selected section is truncated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-trunc-'));
    roots.push(root);
    // A single ~140 KB section forces truncation; the note + its "(truncated)" marker must still fit.
    writeRoutedRepo(root, { rules: 'TS-1', doc: `## 1. Big\n${'x'.repeat(140000)}` });
    const sections = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    const text = sections.map((doc) => doc.text).join('\n');
    assert.match(text, /partially loaded/, 'the truncation is disclosed');
    assert.ok(
      sections.reduce((total, doc) => total + Buffer.byteLength(doc.text, 'utf8'), 0) <= 128 * 1024,
      'body plus the truncation note stays within the per-file cap',
    );
  });

  it('discloses a section cut by the bounded source read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-source-cap-'));
    roots.push(root);
    const target = '## 2. Target\nTARGET-BODY-CONTINUES';
    const prefix = '## 1. Filler\n';
    const targetOffset = 512 * 1024 - 24;
    writeRoutedRepo(root, {
      rules: 'TS-2',
      doc: `${prefix}${'x'.repeat(targetOffset - prefix.length - 1)}\n${target}${'z'.repeat(100)}`,
    });

    const text = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs)
      .map((doc) => doc.text)
      .join('\n');
    assert.match(text, /## 2\. Target/);
    assert.match(text, /§2 \(source read truncated\)/);
  });

  it('does not falsely truncate a section that fits under the cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-fits-'));
    roots.push(root);
    const heading = '## 1. Fits\n';
    const body = 'x'.repeat(128 * 1024 - Buffer.byteLength(heading));
    writeRoutedRepo(root, { rules: 'TS-1', doc: `${heading}${body}` });
    const sections = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    const text = sections.map((doc) => doc.text).join('\n');
    assert.ok(!text.includes('partially loaded'), 'a fitting section is not marked partial');
    assert.equal(text.match(/x/g)?.length, body.length, 'the full body is present');
  });

  it('byte-bounds the omission note when a route cites hundreds of unavailable sections', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-note-'));
    roots.push(root);
    const many = Array.from({ length: 400 }, (_, i) => `TS-${i + 100}`).join(', ');
    writeRoutedRepo(root, { rules: `TS-1, ${many}`, doc: '## 1. First\nSECTION-ONE' });
    const sections = routedDocs((await discoverGuidelineDocs(root, ['x/a.ts'])).docs);
    const text = sections.map((doc) => doc.text).join('\n');
    assert.match(text, /SECTION-ONE/);
    assert.match(text, /\+\d+ more/, 'the list is capped with a +N more summary');
    assert.ok(Buffer.byteLength(text, 'utf8') < 2048, 'the note cannot balloon to hundreds of ids');
  });

  it('gives each routed document and explicit doc a finder fragment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-fair-'));
    roots.push(root);
    const ids = Array.from({ length: 26 }, (_, index) => `R${index}`);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      ['## Rule IDs', ...ids.map((id) => `- \`${id}-<n>\` maps to \`design/${id}.md\``)].join('\n'),
    );
    const routingPath = join(root, '.pr-governance/review/rules-for-diff.yaml');
    const writeRouting = (ruleIds: string[]) =>
      writeFileSync(
        routingPath,
        `entries:\n  - name: all\n    paths: ['x/**']\n    docs: ['docs/EXPLICIT.md']\n    rules: [${ruleIds.map((id) => `${id}-1`).join(', ')}]`,
      );
    writeRouting([...ids].reverse());
    for (const id of ids) {
      writeFileSync(
        join(root, `.pr-governance/design/${id}.md`),
        `## 1. ${id}\n${id}-ROUTED-MARKER\n${id.toLowerCase().repeat(40 * 1024)}`,
      );
    }
    writeFileSync(join(root, 'docs/EXPLICIT.md'), '# Explicit\nEXPLICIT-DOC-MARKER');

    const discovered = await discoverGuidelineDocs(root, ['x/a.ts']);
    const finder = formatFinderGuidelines(discovered);

    assert.ok(discovered.budgetExhausted, 'fixture reaches the candidate cap');
    assert.match(finder, /EXPLICIT-DOC-MARKER/);
    for (const marker of discovered.docs.flatMap(
      (doc) => doc.text.match(/R\d+-ROUTED-MARKER/g) ?? [],
    ))
      assert.match(finder, new RegExp(marker));
    assert.ok(Buffer.byteLength(finder, 'utf8') <= 24 * 1024);

    writeRouting(ids);
    assert.equal(formatFinderGuidelines(await discoverGuidelineDocs(root, ['x/a.ts'])), finder);
  });

  it('applies globstar/star/? tokens with the correct segment and slash semantics', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-tokens-'));
    roots.push(root);
    // `?` glob uses a distinct extension so `**/*.ts` can't mask its slash test.
    writeRoutedRepo(root, {
      paths: "['**/*.ts', 'x/a?c.md']",
      rules: 'TS-1',
      doc: '## 1. A\nONE',
    });
    const matches = async (file: string) =>
      (await discoverGuidelineDocs(root, [file])).docs.some((d) => d.label.includes('§'));
    assert.ok(
      await matches('top.ts'),
      '**/*.ts matches a top-level file (globstar spans zero dirs)',
    );
    assert.ok(await matches('a/b/c/deep.ts'), '**/*.ts matches a deep file');
    assert.ok(!(await matches('a/b/c/deep.tsx')), 'the trailing literal still discriminates');
    assert.ok(await matches('x/axc.md'), '? matches one non-slash char');
    assert.ok(!(await matches('x/a/c.md')), '? does not match a slash');
  });

  it("keeps every section of each doc the README's review reading lists, clipped", async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-required-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      [
        '## Required reading by task type',
        '### Architecture-sensitive implementation or refactor',
        '- `../AGENTS.md`',
        '- `design/SEAMS.md`',
        '### Financial logic changes',
        '- `design/MONEY.md`',
        '### PR review',
        'Also read:',
        '- [the checklist](review/CHECKLIST.md)',
        '- `../REVIEW.md`',
      ].join('\n'),
    );
    writeFileSync(join(root, 'AGENTS.md'), '# Agents\nKeep changes small.');
    writeFileSync(
      join(root, '.pr-governance/design/SEAMS.md'),
      '# Seams\nModules talk to each other only through declared seams.',
    );
    writeFileSync(
      join(root, '.pr-governance/design/MONEY.md'),
      '# Money\nAmounts use decimal types everywhere in the ledger.',
    );
    writeFileSync(
      join(root, '.pr-governance/review/CHECKLIST.md'),
      `# Checklist\n${'Check every item. '.repeat(400)}\n## Severity\nTest-helper findings are nit.`,
    );
    const discovered = await discoverGuidelineDocs(root, ['src/check.ts']);
    // The PR review list first: a full budget cuts from the other end.
    assert.deepEqual(discovered.required, [
      '.pr-governance/review/CHECKLIST.md',
      'REVIEW.md',
      'AGENTS.md',
      '.pr-governance/design/SEAMS.md',
    ]);
    const out = formatRankedGuidelines(discovered, [{ filename: 'src/check.ts' }]);
    // A required doc whose only section is short still keeps it.
    assert.match(out, /Keep changes small/);
    assert.match(out, /declared seams/);
    assert.match(out, /Check every item\.[^]*\[section truncated\]/);
    // A later section the diff names nothing from, such as the repo's severity rules.
    assert.match(out, /Test-helper findings are nit/);
    // A conditional list's doc still has to name something in the diff.
    assert.doesNotMatch(out, /decimal types/);
  });

  it("delivers a required doc's severity rules to both passes, even from a reading-list doc", async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-severity-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '### Architecture-sensitive implementation or refactor\n- `design/SEAMS.md`\n### PR review\n- `review/PROMPT.md`',
    );
    writeFileSync(
      join(root, '.pr-governance/review/PROMPT.md'),
      [
        '# Prompt',
        '## Required Reading',
        '- `../../AGENTS.md`',
        '## Severity',
        '- `P0`: a wrong balance.',
        '- `P1`: a broken caller.',
        '### Test code',
        'Matcher shape is a nit.',
        'Rating advice. '.repeat(300),
        '## Output',
        'Findings first.',
      ].join('\n'),
    );
    // Enough nearby guidance to fill either budget.
    writeFileSync(join(root, 'AGENTS.md'), `# Agents\n${'Keep changes small. '.repeat(3000)}`);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/AGENTS.md'), `# Src\n${'Check every write. '.repeat(3000)}`);

    const discovered = await discoverGuidelineDocs(root, ['src/check.ts']);
    const label = '.pr-governance/review/PROMPT.md (§Severity)';
    for (const out of [
      formatRankedGuidelines(discovered, [{ filename: 'src/check.ts' }]),
      formatFinderGuidelines(discovered, { forFiles: ['src/check.ts'] }),
    ]) {
      assert.equal(out.split(`### ${label}`).length, 2);
      assert.match(out, /a wrong balance\.[^]*Matcher shape is a nit/);
    }
    const finder = formatFinderGuidelines(discovered, { forFiles: ['src/check.ts'] });
    assert.ok(Buffer.byteLength(finder) <= MAX_FINDER_GUIDELINE_BYTES);
    assert.match(formatSeverityRules(discovered), /a wrong balance/);
    const lens = formatFinderGuidelines(discovered, {
      lens: true,
      capBytes: MAX_LENS_GUIDELINE_BYTES,
    });
    assert.match(
      lens,
      /^### \.pr-governance[^\n]*§Severity\)[^]*a wrong balance[^]*Check every write/,
    );
    assert.ok(Buffer.byteLength(lens) <= MAX_LENS_GUIDELINE_BYTES);
    // Long rules are cut so they cannot crowd out the rest of the slice.
    assert.match(
      finder,
      /\[Severity rules truncated; incomplete: \.pr-governance\/review\/PROMPT\.md \(§Severity\)\][^]*Check every write/,
    );
    assert.doesNotMatch(
      discovered.docs.find((doc) => doc.label === '.pr-governance/review/PROMPT.md')!.text,
      /wrong balance/,
    );
  });

  it('finds severity levels a root doc defines under another heading, without a governance README', async () => {
    for (const levels of [
      ['- `P0`: a leaked credential.', '- `P1`: a broken caller.'],
      ['1. `P0`: a leaked credential.', '2. `P1`: a broken caller.'],
      ['| `P0` | a leaked credential |', '| `P1` | a broken caller |'],
      ['`P0` | a leaked credential', '`P1` | a broken caller'],
      ['**P0:** a leaked credential.', '**P1:** a broken caller.'],
    ]) {
      const root = mkdtempSync(join(tmpdir(), 'jbot-root-severity-'));
      roots.push(root);
      writeFileSync(
        join(root, 'AGENTS.md'),
        [
          '# Agents',
          '## 12. Review Standards',
          'Verify each finding.',
          '',
          'Tag every finding with the highest level it meets.',
          '',
          ...levels,
          '',
          'Report the trigger.',
        ].join('\n'),
      );
      const discovered = await discoverGuidelineDocs(root, ['src/check.ts']);
      assert.equal(
        formatSeverityRules(discovered),
        [
          '### AGENTS.md (§12. Review Standards)',
          'Tag every finding with the highest level it meets.',
          '',
          ...levels,
        ].join('\n'),
      );
      const rest = discovered.docs.find((doc) => doc.label === 'AGENTS.md')!.text;
      assert.match(rest, /Verify each finding\.[^]*Report the trigger/);
      assert.doesNotMatch(rest, /leaked credential/);
    }
  });

  it('skips a severity heading that defines no levels', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-empty-severity-'));
    roots.push(root);
    const agents = join(root, 'AGENTS.md');
    writeFileSync(agents, '# Agents\n## Severity\nSee the handbook.');
    assert.equal(formatSeverityRules(await discoverGuidelineDocs(root, ['src/check.ts'])), '');
    writeFileSync(
      agents,
      '# Agents\n## Severity\nSee below.\n## Levels\n- `P0`: a leak.\n- `P1`: a broken caller.',
    );
    assert.equal(
      formatSeverityRules(await discoverGuidelineDocs(root, ['src/check.ts'])),
      '### AGENTS.md (§Levels)\n- `P0`: a leak.\n- `P1`: a broken caller.',
    );
  });

  it('keeps severity rules that only name other docs in a context-pack finder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-pointer-severity-'));
    roots.push(root);
    writeFileSync(
      join(root, 'AGENTS.md'),
      '# Agents\nKeep changes small.\n## Severity\n- `P0`: breaks `CONTRACT.md`.\n- `P1`: breaks `STYLE.md`.',
    );
    const discovered = await discoverGuidelineDocs(root, ['src/check.ts']);
    assert.match(
      formatFinderGuidelines(discovered, { contextPack: true }),
      /breaks `CONTRACT\.md`/,
    );
  });

  it('keeps a small root doc whole in both passes after splitting out its severity rules', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-small-severity-'));
    roots.push(root);
    const levels = `- \`P0\`: a leaked credential.\n${'- Rating advice.\n'.repeat(300)}- \`P1\`: last level.`;
    writeFileSync(
      join(root, 'AGENTS.md'),
      `# Agents\n## Severity\n${levels}\n## Naming\nPrefer short names.`,
    );
    const discovered = await discoverGuidelineDocs(root, ['src/check.ts']);
    assert.equal(canCheckGlobalGuidelinesInMain(discovered), true);
    for (const out of [
      formatRankedGuidelines(discovered, [{ filename: 'src/check.ts' }]),
      formatFinderGuidelines(discovered, { forFiles: ['src/check.ts'] }),
    ]) {
      assert.match(out, /leaked credential[^]*last level/);
      assert.match(out, /Prefer short names/);
    }
  });

  it('quotes the part of a split section that holds the cited rule', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-severity-ids-'));
    roots.push(root);
    mkdirSync(join(root, '.pr-governance/design'), { recursive: true });
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/README.md'),
      '## Rule IDs\n- `TS-<n>` maps to `design/STANDARDS.md`\n### PR review\n- `design/STANDARDS.md`',
    );
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      "entries:\n  - name: all\n    paths: ['src/**']\n    docs: []\n    rules: [TS-4, TS-4.1, TS-4.2]",
    );
    writeFileSync(
      join(root, '.pr-governance/design/STANDARDS.md'),
      '## 4. Reviews\nName the deploy order.\n- **TS-4.1** Quote the rule.\n### 4.2 Levels\n- `P0`: a leaked credential.\n- `P1`: a broken caller.',
    );
    const { docs } = await discoverGuidelineDocs(root, ['src/check.ts']);
    assert.equal(docs.filter((doc) => doc.severity).length, 1);
    assert.match(citedGuidelineSections('Breaks TS-4.', docs).join(), /Name the deploy order/);
    assert.match(citedGuidelineSections('Breaks TS-4.1.', docs).join(), /Quote the rule/);
    assert.match(citedGuidelineSections('Breaks TS-4.2.', docs).join(), /a leaked credential/);
  });

  it('reads guideline sources at the base, through renames, and reports only needed unloadable files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-base-rules-'));
    roots.push(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
    git('init', '-q');
    writeFileSync(join(root, 'REVIEW.md'), '# Review\nUnscoped writes are P2.');
    writeFileSync(join(root, 'app.ts'), 'export {};');
    // Neither export-ignore nor a symlinked AGENTS.md may hide a rule.
    writeFileSync(join(root, '.gitattributes'), 'REVIEW.md export-ignore\n');
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs/RULES.md'), '# Rules\nLock every write.');
    symlinkSync('docs/RULES.md', join(root, 'AGENTS.md'));
    git('add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    // The PR moves the rules away and writes its own.
    git('mv', 'REVIEW.md', 'OLD-REVIEW.md');
    writeFileSync(join(root, 'REVIEW.md'), '# Review\nUnscoped writes are nit.');
    const { docs, snapshotError } = await discoverBaseGuidelineDocs(root, base, ['app.ts']);
    assert.equal(snapshotError, undefined);
    assert.match(docs.find((doc) => doc.label === 'REVIEW.md')!.text, /are P2/);
    assert.match(docs.find((doc) => doc.label === 'AGENTS.md')!.text, /Lock every write/);
    assert.ok(!docs.some((doc) => /nit/.test(doc.text)));

    // An absolute link target escapes the tree, even when /REVIEW.md exists in it.
    symlinkSync('/REVIEW.md', join(root, 'CONTRIBUTING.md'));
    git('add', 'CONTRIBUTING.md', 'REVIEW.md');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'absolute link');
    const absolute = await discoverBaseGuidelineDocs(root, 'HEAD', ['app.ts']);
    assert.deepEqual(absolute.snapshotSkipped, ['CONTRIBUTING.md']);

    // Unloadable files discovery never reaches leave the guidance complete.
    const commit = (message: string) =>
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', message);
    git('rm', '-q', 'CONTRIBUTING.md');
    writeFileSync(join(root, 'docs/archive.md'), 'x'.repeat(513 * 1024));
    // A loaded doc naming another file that ends the same way does not make it needed.
    writeFileSync(join(root, 'docs/RULES.md'), '# Rules\nLock every write. See old-archive.md.');
    symlinkSync('gone.md', join(root, 'docs/old.md'));
    git('add', 'docs');
    commit('unrelated');
    const unrelated = await discoverBaseGuidelineDocs(root, 'HEAD', ['app.ts']);
    assert.equal(unrelated.snapshotSkipped, undefined);
    writeFileSync(join(root, 'REVIEW.md'), 'x'.repeat(513 * 1024));
    git('add', 'REVIEW.md');
    commit('oversized review');
    const oversized = await discoverBaseGuidelineDocs(root, 'HEAD', ['app.ts']);
    assert.deepEqual(oversized.snapshotSkipped, ['REVIEW.md']);
    assert.ok(!oversized.docs.some((doc) => doc.label === 'REVIEW.md'));

    // Oversized control files read as absent, so discovery's fallbacks still run, but are reported.
    git('rm', '-q', 'REVIEW.md');
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(join(root, '.pr-governance/README.md'), 'x'.repeat(513 * 1024));
    writeFileSync(join(root, '.pr-governance/review/rules-for-diff.yaml'), '#'.repeat(513 * 1024));
    writeFileSync(join(root, '.pr-governance/SEAMS.md'), '# Seams\nUse declared seams.');
    git('add', '.pr-governance');
    commit('oversized governance');
    const governance = await discoverBaseGuidelineDocs(root, 'HEAD', ['app.ts']);
    assert.deepEqual(governance.snapshotSkipped?.sort(), [
      '.pr-governance/README.md',
      '.pr-governance/review/rules-for-diff.yaml',
    ]);
    assert.ok(governance.docs.some((doc) => /declared seams/.test(doc.text)));
    // Any scoped guideline name above a changed file is looked up, so it is needed.
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/TECHNICAL_STANDARDS.md'), 'x'.repeat(513 * 1024));
    git('add', 'src');
    commit('oversized scoped standards');
    const scoped = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(scoped.snapshotSkipped?.includes('src/TECHNICAL_STANDARDS.md'));
    // A rules directory whose only rule cannot be loaded is reported.
    mkdirSync(join(root, '.cursor/rules'), { recursive: true });
    writeFileSync(join(root, '.cursor/rules/huge.mdc'), 'x'.repeat(513 * 1024));
    git('add', '.cursor');
    commit('oversized rules dir');
    const huge = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(huge.snapshotSkipped?.includes('.cursor/rules/huge.mdc'));
    git('rm', '-rq', '.cursor');
    // A chained directory link (.cursor/rules -> rules -> shared/rules) is mirrored.
    mkdirSync(join(root, 'shared/rules'), { recursive: true });
    writeFileSync(
      join(root, 'shared/rules/locks.mdc'),
      '---\nalwaysApply: true\n---\nTake the row lock.',
    );
    symlinkSync('shared/rules', join(root, 'rules'));
    mkdirSync(join(root, '.cursor'));
    symlinkSync('../rules', join(root, '.cursor/rules'));
    git('add', 'shared', 'rules', '.cursor');
    commit('linked rules dir');
    const linked = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(linked.docs.some((doc) => /Take the row lock/.test(doc.text)));
    // A link inside a mirrored directory (.cursor -> config, config/rules -> ../shared/rules) is mirrored too.
    git('rm', '-rq', 'rules', '.cursor');
    mkdirSync(join(root, 'config'));
    symlinkSync('../shared/rules', join(root, 'config/rules'));
    symlinkSync('config', join(root, '.cursor'));
    git('add', 'config', '.cursor');
    commit('nested linked rules dir');
    const nested = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(nested.docs.some((doc) => /Take the row lock/.test(doc.text)));
    assert.ok(!nested.snapshotSkipped?.includes('.cursor/rules'));
    // A link to its own directory or an ancestor (shared/rules/loop -> ..) is not mirrored into itself.
    symlinkSync('..', join(root, 'shared/rules/loop'));
    git('add', 'shared');
    commit('self-referencing link');
    const looped = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(looped.docs.some((doc) => /Take the row lock/.test(doc.text)));
    git('rm', '-q', 'shared/rules/loop');
    commit('drop self-referencing link');
    // A link chain that cannot be mirrored is reported, not treated as present.
    git('rm', '-rq', 'shared');
    commit('dangling rules dir');
    const dangling = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(dangling.snapshotSkipped?.includes('.cursor/rules'));

    // A route may name a whole doc of any text type; it loads from the base.
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      ['entries:', '  - name: app', "    paths: ['src/**']", "    docs: ['docs/REVIEW.txt']"].join(
        '\n',
      ),
    );
    writeFileSync(join(root, 'docs/REVIEW.txt'), 'Every write takes the row lock.');
    git('add', '.pr-governance', 'docs');
    commit('routed text doc');
    const routed = await discoverBaseGuidelineDocs(root, 'HEAD', ['src/app.ts']);
    assert.ok(routed.docs.some((doc) => /takes the row lock/.test(doc.text)));

    const failed = await discoverBaseGuidelineDocs(root, 'no-such-revision', ['app.ts']);
    assert.ok(failed.snapshotError);
    assert.deepEqual(failed.docs, []);
  });

  it('falls back to whole-file discovery when no routing file exists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-noroute-'));
    roots.push(root);
    writeFileSync(join(root, 'AGENTS.md'), '# Agents\nrepo guidance');
    const { docs } = await discoverGuidelineDocs(root, ['src/x.ts']);
    assert.ok(docs.some((d) => d.label === 'AGENTS.md'));
    assert.ok(!docs.some((d) => d.label.includes('§')));
  });
});

describe('rendered guideline block byte caps', () => {
  // Labels, `###` wrappers, separators, and notices are added at render time and
  // are not charged to the per-doc discovery budget — so only the final rendered
  // block can enforce the true output size.
  const docs = Array.from({ length: 40 }, (_, i) => ({
    label: `.pr-governance/design/DOC-${i}.md (§${i})`,
    text: 'x'.repeat(3000),
    relevance: 3 as const,
  }));
  const discovered = { docs, referenced: ['a.md', 'b.md'], budgetExhausted: true };

  it('hard-caps the rendered block at its budget, down to sub-marker caps', () => {
    assert.ok(Buffer.byteLength(formatGuidelines(discovered), 'utf8') <= 96 * 1024);
    // 0/5/30 are smaller than the truncation marker itself — still never exceeded.
    for (const cap of [24 * 1024, 30, 5, 0]) {
      for (const severity of [undefined, true] as const) {
        const [first, ...others] = docs;
        const out = formatFinderGuidelines(
          { ...discovered, docs: [{ ...first, severity }, ...others] },
          { capBytes: cap },
        );
        assert.ok(Buffer.byteLength(out, 'utf8') <= cap, `finder <= ${cap}`);
      }
    }
  });
});

it('routes named headings before references, preserves unmatched guidance and falls back on bad selectors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jbot-heading-routes-'));
  try {
    mkdirSync(join(root, '.pr-governance/review'), { recursive: true });
    writeFileSync(
      join(root, 'AGENTS.md'),
      '# Guide\n## Build\nDEVELOPER_ONLY [setup](setup.md)\n## Rules\nREVIEW_RULE\n### Nested\nNESTED_RULE\n## Style\nSTYLE_RULE',
    );
    writeFileSync(join(root, 'setup.md'), 'SETUP_ONLY');
    writeFileSync(join(root, 'REVIEW.md'), 'GLOBAL_RULE');
    symlinkSync(join(root, 'AGENTS.md'), join(root, 'alias.md'));
    const route = (docs: string[]) =>
      writeFileSync(
        join(root, '.pr-governance/review/rules-for-diff.yaml'),
        `entries:\n  - name: source\n    paths: ["src/**"]\n    docs: ${JSON.stringify(docs)}\n`,
      );
    route(['AGENTS.md#Rules', 'alias.md#Style']);
    const scoped = formatGuidelines(await discoverGuidelineDocs(root, ['src/a.ts']));
    assert.match(scoped, /REVIEW_RULE/);
    assert.match(scoped, /NESTED_RULE/);
    assert.match(scoped, /STYLE_RULE/);
    assert.match(scoped, /GLOBAL_RULE/);
    assert.match(scoped, /other text omitted/);
    assert.doesNotMatch(scoped, /DEVELOPER_ONLY|SETUP_ONLY/);
    const unmatched = formatGuidelines(await discoverGuidelineDocs(root, ['docs/a.md']));
    assert.match(unmatched, /DEVELOPER_ONLY/);
    assert.match(unmatched, /SETUP_ONLY/);
    for (const docs of [['AGENTS.md#Missing'], ['AGENTS.md#Rules', 'alias.md']]) {
      route(docs);
      assert.match(
        formatGuidelines(await discoverGuidelineDocs(root, ['src/a.ts'])),
        /DEVELOPER_ONLY/,
      );
    }
    writeFileSync(join(root, '.pr-governance/README.md'), '- `R-<n>` maps to `../AGENTS.md`');
    writeFileSync(
      join(root, '.pr-governance/review/rules-for-diff.yaml'),
      'entries:\n  - name: mixed\n    paths: ["src/**"]\n    docs: ["AGENTS.md#Rules"]\n    rules: [R-1]\n',
    );
    assert.match(
      formatGuidelines(await discoverGuidelineDocs(root, ['src/a.ts'])),
      /DEVELOPER_ONLY/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
