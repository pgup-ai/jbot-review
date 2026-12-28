import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  extractRuleSection,
  parseDiffRoutes,
  parseRuleIdDocs,
  selectDiffRoutes,
  splitRuleId,
} from '../src/shared/review-routing.ts';

// Synthetic fixtures mirroring the schema/heading shape — no repo content.
const ROUTES_YAML = `version: 1
entries:
  - name: inline-entry
    paths: ['apps/api/src/**']
    docs: ['design/SEAMS.md']
    rules: [INV-2]
  - name: multiline-entry
    paths:
      [
        'libs/mod/**',
        'apps/core/src/thing.service.ts',
      ]
    docs: ['design/INVARIANTS.md', 'design/CONTRACTS.md']
    rules: [INV-17, TS-16.2]
  - name: no-docs
    paths: ['**/*.spec.ts']
    rules: [TS-6, TS-6.2]
`;

describe('parseDiffRoutes', () => {
  it('parses inline and multi-line bracket lists and unquoted rule ids', () => {
    const routes = parseDiffRoutes(ROUTES_YAML);
    assert.equal(routes.length, 3);
    assert.deepEqual(routes[0], {
      name: 'inline-entry',
      paths: ['apps/api/src/**'],
      docs: ['design/SEAMS.md'],
      rules: ['INV-2'],
    });
    assert.deepEqual(routes[1].paths, ['libs/mod/**', 'apps/core/src/thing.service.ts']);
    assert.deepEqual(routes[1].rules, ['INV-17', 'TS-16.2']);
    assert.deepEqual(routes[2].docs, []); // absent list → empty, not an error
  });

  it('keeps a brace-set glob whole and parses CRLF input', () => {
    const routes = parseDiffRoutes(
      "entries:\r\n  - name: x\r\n    paths: ['**/*.{ts,tsx}', 'a/**']\r\n",
    );
    assert.deepEqual(routes[0].paths, ['**/*.{ts,tsx}', 'a/**']);
  });

  it('fails safe (empty) on malformed, entry-less, or oversized input', () => {
    assert.deepEqual(parseDiffRoutes('not: yaml\n'), []);
    assert.deepEqual(parseDiffRoutes(''), []);
    assert.deepEqual(parseDiffRoutes(`entries:\n${'#'.repeat(70 * 1024)}`), []);
    // Over-count keeps the first MAX_ROUTES (routed nested docs load only via
    // routing, so dropping all of it would lose more than the overflow tail).
    const overflow = Array.from(
      { length: 301 },
      (_, i) => `  - name: r${i}\n    paths: ['a${i}/**']`,
    );
    assert.equal(parseDiffRoutes(`entries:\n${overflow.join('\n')}`).length, 300);
  });
});

describe('parseRuleIdDocs', () => {
  it('maps a rule-id prefix to its doc across both README phrasings', () => {
    const readme = [
      '## Rule IDs',
      '- `INV-<n>` — sections of `design/INVARIANTS.md`, for example `INV-9.1`',
      '- `TS-<n>` maps to `design/TECHNICAL_STANDARDS.md`, for example `TS-13.1`',
    ].join('\n');
    const map = parseRuleIdDocs(readme);
    assert.equal(map.get('INV'), 'design/INVARIANTS.md');
    assert.equal(map.get('TS'), 'design/TECHNICAL_STANDARDS.md'); // not the trailing `TS-13.1`
  });

  it('maps prefixes declared for rules numbered within a section', () => {
    const map = parseRuleIdDocs(
      [
        '- `TS-<section>.<n>` — a bullet in `design/STANDARDS.md`, for example `TS-3.10`',
        '- `DEC-<n>` or `DEC-<n>.<k>` — an entry in `design/DECISIONS.md`',
      ].join('\n'),
    );
    assert.deepEqual(
      [...map],
      [
        ['TS', 'design/STANDARDS.md'],
        ['DEC', 'design/DECISIONS.md'],
      ],
    );
  });
});

describe('splitRuleId', () => {
  it('splits a prefixed section id and rejects non-ids', () => {
    assert.deepEqual(splitRuleId('TS-16.2'), { prefix: 'TS', section: '16.2' });
    assert.deepEqual(splitRuleId('INV-9'), { prefix: 'INV', section: '9' });
    assert.deepEqual(splitRuleId('INV-013-A'), { prefix: 'INV', section: '013-A' });
    assert.equal(splitRuleId('not-an-id'), undefined);
    assert.equal(splitRuleId('TS-'), undefined);
    // An absurdly long dotted id is rejected, so it can't bloat a label or note.
    assert.equal(splitRuleId(`TS-${'1.'.repeat(2000)}1`), undefined);
  });
});

describe('selectDiffRoutes', () => {
  it('unions docs and rule ids of every route matching a changed file', () => {
    const matches = (glob: string, file: string) =>
      new RegExp('^' + glob.replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*') + '$').test(file);
    const { docs, ruleIds } = selectDiffRoutes(
      parseDiffRoutes(ROUTES_YAML),
      ['libs/mod/x.ts'],
      matches,
    );
    assert.deepEqual(docs, ['design/INVARIANTS.md', 'design/CONTRACTS.md']);
    assert.deepEqual(ruleIds, ['INV-17', 'TS-16.2']);

    const none = selectDiffRoutes(parseDiffRoutes(ROUTES_YAML), ['README.md'], matches);
    assert.deepEqual(none, { docs: [], ruleIds: [] });
  });
});

describe('extractRuleSection', () => {
  const doc = [
    '# Technical Standards',
    '## 6. Test helpers', // nested: `###` children
    'whole-number section body',
    '### 6.2 Placement',
    'subsection body',
    '## 16. AI', // flat: `##` "children"
    'ai body',
    '## 16.2 Parity',
    'parity body',
    '## 17. Repository',
    'seventeen body',
  ].join('\n');

  it('extracts a section bounded by heading level, not number', () => {
    // Nested: a `##` section keeps its deeper `###` children, stops at the next `##`.
    const whole = extractRuleSection(doc, '6')!;
    assert.match(whole, /^## 6\. Test helpers[\s\S]*### 6\.2 Placement/);
    assert.ok(!whole.includes('## 16. AI'));
    assert.equal(extractRuleSection(doc, '6.2'), '### 6.2 Placement\nsubsection body');
    // Flat: `## 16` and `## 16.2` are siblings — §16 must NOT swallow §16.2, or a
    // route citing both TS-16 and TS-16.2 would duplicate the body.
    assert.equal(extractRuleSection(doc, '16'), '## 16. AI\nai body');
    assert.equal(extractRuleSection(doc, '16.2'), '## 16.2 Parity\nparity body');
    assert.equal(extractRuleSection('## 16.2: Parity\ncolon', '16.2'), '## 16.2: Parity\ncolon');
    assert.equal(extractRuleSection('## 16.2.Parity\ndot', '16.2'), '## 16.2.Parity\ndot');
    assert.equal(extractRuleSection(doc, '99'), undefined);
  });

  it('extracts a section titled by its own rule ID before a numbered heading', () => {
    const ids = [
      '# Invariants',
      '### OTHER-013',
      'other prefix body',
      '### INV-013-A',
      'lettered body',
      '### INV-013',
      'plain body',
      '### INV-017, INV-018',
      'shared body',
      '## Step-1 Setup',
      'step body',
      '## 1. Numbered',
      'numbered body',
    ].join('\n');
    // Another prefix's same-numbered heading and `INV-013-A` must not satisfy `INV-013`.
    assert.equal(extractRuleSection(ids, '013', 'INV'), '### INV-013\nplain body');
    assert.equal(extractRuleSection(ids, '013', 'other'), '### OTHER-013\nother prefix body');
    assert.equal(extractRuleSection(ids, '013-A', 'INV'), '### INV-013-A\nlettered body');
    assert.equal(extractRuleSection(ids, '017', 'INV'), '### INV-017, INV-018\nshared body');
    assert.equal(extractRuleSection(ids, '13', 'INV'), undefined);
    assert.equal(extractRuleSection(ids, '013'), undefined);
    // An exact ID heading beats a same-numbered heading; without one, the number decides.
    assert.equal(extractRuleSection(ids, '1', 'STEP'), '## Step-1 Setup\nstep body');
    assert.equal(extractRuleSection(ids, '1', 'INV'), '## 1. Numbered\nnumbered body');
  });

  it('extracts a rule written as a list item, with its wrapped and nested lines', () => {
    const doc = [
      '## 5. Amounts',
      '- **TS-5.1** Round once.',
      '- **TS-5.11** Show the sign',
      'on every amount.',
      '',
      '  - except zero',
      '- `TS-5.12` Align right.',
      '```md',
      '- **TS-5.13** Example.',
      '```',
      '1. **TS-5.13** Name the currency.',
      '- **TS-5.14** Format as:',
      '  ```',
      '- (1.00)',
      '  ```',
      '```',
      'another example',
      '```',
      '',
      'Examples:',
    ].join('\n');
    assert.equal(extractRuleSection(doc, '5.1', 'TS'), '- **TS-5.1** Round once.');
    assert.equal(
      extractRuleSection(doc, '5.11', 'TS'),
      '- **TS-5.11** Show the sign\non every amount.\n\n  - except zero',
    );
    assert.equal(extractRuleSection(doc, '5.12', 'TS'), '- `TS-5.12` Align right.');
    assert.equal(extractRuleSection(doc, '5.13', 'TS'), '1. **TS-5.13** Name the currency.');
    assert.equal(
      extractRuleSection(doc, '5.14', 'TS'),
      '- **TS-5.14** Format as:\n  ```\n- (1.00)\n  ```',
    );
    assert.equal(extractRuleSection(doc, '5.2', 'TS'), undefined);
    assert.equal(extractRuleSection(doc, '5.1', 'INV'), undefined);
  });

  it('ignores a numbered heading inside a fenced code block', () => {
    const fenced = ['# T', '```md', '## 9. Example', 'FENCED', '```', '## 9. Real', 'REAL'].join(
      '\n',
    );
    assert.equal(extractRuleSection(fenced, '9'), '## 9. Real\nREAL');
    // A `~~~` inside a ``` fence is a different family and must not close it.
    const mixed = ['# T', '```', '~~~', '## 9. Ex', '~~~', '```', '## 9. Real', 'REAL'].join('\n');
    assert.equal(extractRuleSection(mixed, '9'), '## 9. Real\nREAL');
    // An info-string line (```example) opens but does not close a fence.
    const info = [
      '# T',
      '```',
      '## 9. A',
      '```example',
      '## 9. B',
      '```',
      '## 9. Real',
      'REAL',
    ].join('\n');
    assert.equal(extractRuleSection(info, '9'), '## 9. Real\nREAL');
    // A shorter ``` does not close a longer ```` fence.
    const longer = ['# T', '````', '## 9. A', '```', '## 9. B', '````', '## 9. Real', 'REAL'].join(
      '\n',
    );
    assert.equal(extractRuleSection(longer, '9'), '## 9. Real\nREAL');
    // A 4-space-indented marker is indented code, not a fence opener.
    assert.equal(
      extractRuleSection(['# T', '    ```', '## 9. Real', 'REAL'].join('\n'), '9'),
      '## 9. Real\nREAL',
    );
    assert.equal(
      extractRuleSection(['# T', '```js `invalid', '## 9. Real', 'REAL'].join('\n'), '9'),
      '## 9. Real\nREAL',
    );
  });
});
