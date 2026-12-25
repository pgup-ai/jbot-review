import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it, test } from 'node:test';

import { GIT_DIFF_ARGS } from '../src/shared/git.ts';
import { renderUnverifiedSection } from '../src/shared/report.ts';
import {
  buildReviewContext,
  buildReviewScopeContext,
  discoverGuidelineDocs,
  applicableGuidelines,
  canCheckGlobalGuidelinesInMain,
  deliveredGuidelinePaths,
  withoutBudgetNote,
  citedGuidelineSections,
  discoverGuidelines,
  formatContextBudget,
  formatDiffScope,
  formatFinderGuidelines,
  formatGuidelines,
  formatLinkedIssues,
  formatRankedGuidelines,
  rankGuidelineSections,
  selectFinderGuidelineText,
  selectGuidelineSections,
  truncatePrBody,
  MAX_CHANGED_FILES_BYTES,
  MAX_COMMITS_BYTES,
  MAX_FINDER_GUIDELINE_BYTES,
  MAX_LENS_GUIDELINE_BYTES,
  MAX_LINKED_ISSUES_BYTES,
  MAX_PR_BODY_BYTES,
  MAX_PRIOR_COMMENTS_BYTES,
  isGuidelineSource,
  formatPriorComments,
} from '../src/shared/review-context.ts';

const GIT_DIFF_COMMAND = `git ${GIT_DIFF_ARGS.join(' ')}`;

it('selects complete heading subtrees and rejects missing, fenced or ambiguous titles', () => {
  const text =
    '# Guide\nIntro\n## Commands\nRun tests\n## Contracts\nKeep parity\n### Defaults\nKeep defaults\n```md\n## Fake\n```\n## Style\nUse tabs';
  const scoped = selectGuidelineSections(text, ['Contracts', 'Defaults'])!;
  assert.match(
    scoped,
    /## Contracts\nKeep parity\n### Defaults\nKeep defaults\n```md\n## Fake\n```/,
  );
  assert.match(scoped, /other text omitted: Guide, Commands, Style/);
  assert.doesNotMatch(scoped, /Run tests|Use tabs/);
  assert.equal(selectGuidelineSections(text, ['Fake']), undefined);
  assert.equal(selectGuidelineSections(text + '\n## Contracts\nOther', ['Contracts']), undefined);
});

it('moves the sections that name a changed path ahead of the rest of each doc', () => {
  const discovered = {
    docs: [
      '# Rules\nLedger basics\n## Deploys\nShip ledger builds\n```md\n# Not a heading\n```\n## Refunds\nLedger refunds stay append-only',
      '# Style\nLedger naming',
      '# Other\nLedger tabs',
    ].map((text, index) => ({ label: `doc-${index}.md`, text, relevance: 1 as const })),
    referenced: [],
    budgetExhausted: false,
  };
  const ranked = rankGuidelineSections(discovered, ['apps/ledger/src/refunds/refund.service.ts']);
  assert.equal(
    ranked.docs[0].text,
    '## Refunds\nLedger refunds stay append-only\n# Rules\nLedger basics\n## Deploys\nShip ledger builds\n```md\n# Not a heading\n```',
  );
  // "ledger" is in every section, so it tells none apart.
  assert.deepEqual(ranked.docs.slice(1), discovered.docs.slice(1));
  const small = rankGuidelineSections({ ...discovered, docs: discovered.docs.slice(0, 1) }, [
    'x/refunds.ts',
  ]);
  assert.match(small.docs[0].text, /^## Refunds/);
  // A moved subsection brings its short `##` parent, not a long one or the `#` overview.
  const text = [
    '# Guide',
    'overview',
    '## Payments',
    'Payment defaults',
    '### Refunds',
    'refunds rule',
    '## Big',
    'x'.repeat(3000),
    '### Chargebacks',
    'chargebacks rule',
  ].join('\n');
  const nested = rankGuidelineSections(
    { ...discovered, docs: [{ label: 'n.md', text, relevance: 1 }] },
    ['x/refunds.ts', 'y/chargebacks.ts'],
  );
  assert.match(
    nested.docs[0].text,
    /^## Payments\nPayment defaults\n### Refunds\nrefunds rule\n### Chargebacks\nchargebacks rule\n# Guide\n/,
  );
});

it('finds the loaded rule sections a finding cites', () => {
  const docs = [
    {
      label: '.pr-governance/design/STANDARDS.md (§6.2)',
      text: '## 6.2 Placement\nTests go in api-spec files.',
      relevance: 3 as const,
    },
    {
      label: 'other/docs/RULES.md',
      text: '## 3. Queues\nRetry with backoff.\n## 4. Other\ny',
      relevance: 1 as const,
    },
    {
      label: 'docs/RULES.md',
      text: '# Rules\n## 3. Locks\nNo pessimistic locks.\n## 4. Other\nx',
      relevance: 1 as const,
    },
    {
      label: '.cursor/rules/security.mdc',
      text: '## 2. Secrets\nNever log tokens.',
      relevance: 1 as const,
    },
    {
      label: '.pr-governance/design/INVARIANTS.md',
      text: '# Invariants\n### OTHER-013\nUnrelated.\n### INV-013\nNo shared writes.',
      relevance: 1 as const,
    },
  ];
  assert.deepEqual(
    citedGuidelineSections(
      // An exact path beats a longer one ending in it; a bare name two files share is skipped.
      'Violates `STANDARDS.md` §6.2, docs/RULES.md §3 and security.mdc §2, not RULES.md §4 or GONE.md §1. See INVARIANTS.md §INV-013.',
      docs,
    ),
    [
      '### .pr-governance/design/STANDARDS.md §6.2\n## 6.2 Placement\nTests go in api-spec files.',
      '### docs/RULES.md §3\n## 3. Locks\nNo pessimistic locks.',
      '### .cursor/rules/security.mdc §2\n## 2. Secrets\nNever log tokens.',
      '### .pr-governance/design/INVARIANTS.md §INV-013\n### INV-013\nNo shared writes.',
    ],
  );
});

it('finds a loaded rule cited by file and heading title', () => {
  const docs = [
    {
      label: 'AGENTS.md',
      text: '# Agents\n## Code\nx\n## Code hygiene\nReuse before adding.\n## Conventions\nPin invariants, not prose.\n## Misc\n## Misc\n## API\ny\n## 安全规则\n不要记录令牌。\n## İnfo\nz\n## Case\nc\n## case\nd',
      relevance: 1 as const,
    },
  ];
  const cited = (text: string) => citedGuidelineSections(text, docs).join('\n');
  assert.match(
    cited('`AGENTS.md` (Conventions) says so'),
    /^### AGENTS\.md \(Conventions\)\n## Conventions\nPin invariants, not prose\.\n/,
  );
  // Case-insensitive, quoted inside brackets, and the longest title wins over a shorter prefix.
  assert.match(
    cited("AGENTS.md ('code hygiene': reuse)"),
    /^### AGENTS\.md \(Code hygiene\)\n## Code hygiene\nReuse before adding\./,
  );
  assert.match(
    cited('AGENTS.md ("## Code hygiene") and AGENTS.md’s conventions'),
    /Code hygiene\)[^]*### AGENTS\.md \(Conventions\)/,
  );
  assert.match(cited('AGENTS.md (安全规则)'), /^### AGENTS\.md \(安全规则\)\n## 安全规则/);
  assert.match(cited('AGENTS.md (İnfo)'), /^### AGENTS\.md \(İnfo\)/);
  // A partial word, a title two headings share, a short title, or a bare space names nothing.
  for (const text of [
    'AGENTS.md (Conventions-based)',
    'AGENTS.md (安全规则变更)',
    'AGENTS.md (Misc)',
    'AGENTS.md (Case)',
    'AGENTS.md (API)',
    'AGENTS.md Conventions',
  ])
    assert.equal(cited(text), '', text);
});

it('finds a routed rule section cited by its bare ID', () => {
  const docs = [
    {
      label: '.pr-governance/design/STANDARDS.md (§4)',
      text: '## 4. Rollouts\nThe PR body names the deploy order.',
      relevance: 1 as const,
      ruleIds: ['TS-4', 'TS-4.1', 'INV-013-A'],
    },
  ];
  for (const [cite, id] of [
    ['TS-4 requires a deploy order; INV-4 does not.', 'TS-4'],
    ['The ts-4.1-based check fails.', 'TS-4.1'],
    ['See INV-013-A.', 'INV-013-A'],
  ])
    assert.deepEqual(citedGuidelineSections(cite, docs), [
      `### .pr-governance/design/STANDARDS.md §${id}\n${docs[0].text}`,
    ]);
  assert.equal(citedGuidelineSections('Per STANDARDS.md §4 (TS-4).', docs).length, 1);
  const parent = [{ ...docs[0], text: `${docs[0].text}\n### 4.1 Order\nReader first.` }];
  assert.equal(citedGuidelineSections('Per STANDARDS.md §4.1 and TS-4.', parent).length, 2);
});

it('names the skipped sections of a cut doc in the full guidance notice', () => {
  const text = [
    '# Big',
    '## Kept',
    'x'.repeat(100 * 1024),
    '## Skipped one',
    'y',
    '## Skipped two',
  ];
  const full = formatGuidelines({
    docs: [{ label: 'big.md', text: text.join('\n'), relevance: 1 }],
    referenced: [],
    budgetExhausted: false,
  });
  assert.match(full, /skipped sections by file: big\.md \(Skipped one, Skipped two\)\./);
});

it('ranks every section on one scale, fills the budget best-fit and lists the rest', () => {
  const filler = (name: string) =>
    Array.from({ length: 12 }, (_, i) => `## ${name} ${i}\n${'x'.repeat(5 * 1024)}`).join('\n');
  const out = formatRankedGuidelines(
    {
      docs: [
        { label: 'a.md', text: filler('Alpha'), relevance: 3 },
        { label: 'b.md', text: filler('Beta'), relevance: 3 },
        { label: 'root.md', text: '## Style\nuse tabs', relevance: 1 },
        {
          label: 'z.md',
          text: '# Rules\n## Deploys\nship\n## Refunds\nrefunds stay append-only',
          relevance: 3,
        },
        {
          label: '.pr-governance/design/STANDARDS.md (§6.2)',
          text: `## 6.2 Placement\nTests go in api-spec files.\n${'y'.repeat(7 * 1024)}\nSpecs sit beside the code.`,
          relevance: 3,
        },
      ],
      referenced: [],
      budgetExhausted: false,
    },
    [{ filename: 'apps/ledger/src/refunds/refund.service.ts' }],
  );
  assert.ok(Buffer.byteLength(out) <= 96 * 1024);
  assert.match(out, /^### \.pr-governance\/design\/STANDARDS\.md \(§6\.2\)\n## 6\.2 Placement/m);
  // A routed rule is never clipped at the per-section cap.
  assert.match(out, /y\nSpecs sit beside the code\./);
  // The matching section outranks equally routed filler that sorts earlier, and keeps its parent heading.
  assert.match(out, /### z\.md\n# Rules\n[^]*## Refunds\nrefunds stay append-only/);
  assert.match(out, /open any that apply: .*b\.md: Beta \d+/);
  // A section naming no changed path is dropped even with room left; only a count remains.
  assert.doesNotMatch(out, /use tabs/);
  assert.doesNotMatch(out, /root\.md|Style/);
  assert.match(out, /1 sections in 1 docs name nothing in this diff and were omitted\./);
});

it('places each section under its own parents and drops nothing for generic paths', () => {
  const discovered = {
    docs: [
      {
        label: 'nest.md',
        text: '# Ledger\n## Rules\n### Refunds\nstay append-only\n# Payouts\n## Rules\n### Chargebacks\nsettle in a day',
        relevance: 1 as const,
      },
    ],
    referenced: [],
    budgetExhausted: false,
  };
  const out = formatRankedGuidelines(discovered, [
    { filename: 'src/refunds.ts' },
    { filename: 'src/chargebacks.ts' },
  ]);
  assert.match(out, /### Refunds\nstay append-only\n# Payouts\n## Rules\n### Chargebacks/);
  assert.match(out, /4 sections in 1 docs name nothing/);
  assert.doesNotMatch(
    formatRankedGuidelines(discovered, [{ filename: 'src/app.ts' }]),
    /name nothing/,
  );
});

it('charges a parent heading shared by selected sections once', () => {
  const text = [
    `# ${'Ledger '.repeat(300)}`,
    ...Array.from({ length: 18 }, (_, i) => `## Rule ${i}\n${'x'.repeat(5 * 1024)}`),
  ].join('\n');
  const out = formatRankedGuidelines(
    { docs: [{ label: 'a.md', text, relevance: 3 }], referenced: [], budgetExhausted: false },
    [{ filename: 'src/ledger.ts' }],
  );
  assert.equal(out.match(/^## Rule \d+$/gm)?.length, 18);
});

it('delivers a guideline set small enough for the main prompt whole', () => {
  const discovered = {
    docs: [
      { label: 'AGENTS.md', text: '# Agents\n## Deploys\nship on green', relevance: 1 as const },
    ],
    referenced: [],
    budgetExhausted: false,
  };
  // Nothing names src/unrelated.ts, yet no section is dropped: follow-up reuse relies on it.
  assert.equal(
    formatRankedGuidelines(discovered, [{ filename: 'src/unrelated.ts' }]),
    formatGuidelines(discovered),
  );
});

it('ranks rules for business logic ahead of rules for its tests', () => {
  const doc = (label: string, word: string) => ({
    label,
    text: Array.from(
      { length: 10 },
      (_, i) => `## ${word} rule ${i}\n${'x'.repeat(6 * 1024)}`,
    ).join('\n'),
    relevance: 2 as const,
  });
  const other = {
    label: 'other.md',
    text: Array.from({ length: 40 }, (_, i) => `## Topic ${i}\ny`).join('\n'),
    relevance: 2 as const,
  };
  const out = formatRankedGuidelines(
    {
      docs: [doc('refunds.md', 'Refund'), doc('charges.md', 'Charge'), other],
      referenced: [],
      budgetExhausted: false,
    },
    [{ filename: 'src/pay/refund.spec.ts' }, { filename: 'src/pay/charge.ts' }],
  );
  // Every business-logic rule fits; the budget runs out inside the test rules.
  assert.equal(out.match(/^## Charge rule \d$/gm)?.length, 10);
  assert.ok((out.match(/^## Refund rule \d$/gm)?.length ?? 0) < 10);
});

test('delivered guideline paths are the docs a formatted block opens a fragment for', () => {
  const formatted = [
    '### AGENTS.md',
    'Rules.',
    '### Inner heading',
    '### docs/a.md (§2) [part 1/2]',
    'More rules.',
    '### Review guidance budget',
    'docs/LOG.md was skipped.',
  ].join('\n');
  assert.deepEqual(
    [...deliveredGuidelinePaths(formatted, ['AGENTS.md', 'docs/a.md (§2)', 'docs/LOG.md'])],
    ['AGENTS.md', 'docs/a.md'],
  );
});

test('the budget note is not part of the rule text', () => {
  assert.equal(
    withoutBudgetNote('### AGENTS.md\nRules.\n\n### Review guidance budget\nD9 skipped.'),
    '### AGENTS.md\nRules.',
  );
  assert.equal(withoutBudgetNote('### Review guidance budget\nAll skipped.'), '');
  assert.equal(withoutBudgetNote('### AGENTS.md\nRules.'), '### AGENTS.md\nRules.');
});

describe('formatContextBudget', () => {
  it('reports per-fragment bytes largest-first with a total, dropping empties', () => {
    const line = formatContextBudget([
      { name: 'guidelines', text: 'x'.repeat(100) },
      { name: 'diff', text: 'y'.repeat(250) },
    ]);
    assert.equal(line, 'Context budget (bytes): diff=250 guidelines=100 total=350');
  });

  it('measures UTF-8 bytes, not code units', () => {
    assert.match(formatContextBudget([{ name: 'core', text: '日' }]), /core=3 total=3/);
  });
});

async function withTempRepo(run: (repo: string) => Promise<void>): Promise<void> {
  const repo = await mkdtemp(join(tmpdir(), 'jbot-review-guidelines-'));
  try {
    await run(repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

describe('discoverGuidelines', () => {
  it('does not rediscover generated review output as guidelines through references or aliases', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.jbot-review'));
      await mkdir(join(repo, 'docs'));
      await writeFile(join(repo, '.jbot-review/last-run.md'), 'STALE_REVIEW_FINDING');
      await symlink(join(repo, '.jbot-review/last-run.md'), join(repo, 'previous-review.md'));
      await writeFile(join(repo, 'docs/last-run.md'), 'LEGITIMATE_DOMAIN_RULE');
      await writeFile(
        join(repo, 'AGENTS.md'),
        [
          '# Guidance',
          '`./.jbot-review/last-run.md`',
          '[Alias](previous-review.md)',
          '[Domain guide](docs/last-run.md)',
        ].join('\n'),
      );
      const discovered = await discoverGuidelineDocs(repo);
      assert.deepEqual(discovered.docs.map(({ label }) => label).sort(), [
        'AGENTS.md',
        'docs/last-run.md',
      ]);
      assert.deepEqual(discovered.referenced, []);
      assert.doesNotMatch(formatGuidelines(discovered), /STALE_REVIEW_FINDING/);
      assert.match(formatGuidelines(discovered), /LEGITIMATE_DOMAIN_RULE/);
    });
  });

  it('preloads governance README references while keeping root-guideline references listed', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.pr-governance', 'design'), { recursive: true });
      await mkdir(join(repo, '.pr-governance', 'review'), { recursive: true });
      await writeFile(join(repo, 'AGENTS.md'), '# Agents\nRoot agent instructions');
      await writeFile(join(repo, 'REVIEW.md'), '# Review\nRoot review instructions');
      await writeFile(
        join(repo, '.pr-governance', 'README.md'),
        [
          '# Governance',
          '',
          'Required reading:',
          '- `../AGENTS.md`',
          '- `design/NORTH_STAR.md`',
          '- [Review rubric](review/PR_REVIEW_RUBRIC.md)',
        ].join('\n'),
      );
      await writeFile(
        join(repo, '.pr-governance', 'design', 'NORTH_STAR.md'),
        '# North Star\nNested design instructions',
      );
      await writeFile(
        join(repo, '.pr-governance', 'review', 'PR_REVIEW_RUBRIC.md'),
        '# Rubric\nNested review instructions',
      );

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### AGENTS\.md\n# Agents/);
      assert.match(guidelines, /### REVIEW\.md\n# Review/);
      assert.match(guidelines, /### \.pr-governance\/README\.md\n# Governance/);
      assert.match(guidelines, /### \.pr-governance\/design\/NORTH_STAR\.md\n# North Star/);
      assert.match(guidelines, /Nested design instructions/);
      assert.match(guidelines, /Nested review instructions/);
      assert.doesNotMatch(guidelines, /### Referenced Markdown documents/);
    });
  });

  it('preloads TECHNICAL_STANDARDS.md and ARCHITECTURE.md from the repo root', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(join(repo, 'TECHNICAL_STANDARDS.md'), '# Standards\nNo floating promises.');
      await writeFile(
        join(repo, 'ARCHITECTURE.md'),
        '# Architecture\nServices never import from app/.',
      );

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### TECHNICAL_STANDARDS\.md\n# Standards/);
      assert.match(guidelines, /No floating promises\./);
      assert.match(guidelines, /### ARCHITECTURE\.md\n# Architecture/);
      assert.match(guidelines, /Services never import from app\//);
    });
  });

  it('lists governance references that exceed the guidance budget instead of dropping them', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.pr-governance'), { recursive: true });
      // 9 x 120 KB files exhaust the bounded candidate pool before the last reference.
      const bigBody = 'x'.repeat(120 * 1024);
      const references: string[] = [];
      for (let index = 1; index <= 9; index += 1) {
        await writeFile(
          join(repo, '.pr-governance', `BIG_${index}.md`),
          `# Big ${index}\n${bigBody}`,
        );
        references.push(`- \`BIG_${index}.md\``);
      }
      await writeFile(join(repo, '.pr-governance', 'LAST.md'), '# Last\nBudget exhausted by now');
      references.push('- `LAST.md`');
      await writeFile(
        join(repo, '.pr-governance', 'README.md'),
        ['# Governance', '', ...references].join('\n'),
      );

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### Review guidance budget/);
      assert.doesNotMatch(guidelines, /Budget exhausted by now/);
      assert.match(guidelines, /Referenced Markdown documents not preloaded/);
      assert.match(guidelines, /\.pr-governance\/LAST\.md/);
    });
  });

  it('preloads markdown references from root guidelines once, including governance overlaps', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.pr-governance'), { recursive: true });
      await mkdir(join(repo, 'docs'), { recursive: true });
      await writeFile(
        join(repo, 'AGENTS.md'),
        ['# Agents', '', 'Read `docs/SHARED.md` and [extra](docs/EXTRA.md).'].join('\n'),
      );
      await writeFile(join(repo, 'REVIEW.md'), '# Review\nAlso read `docs/SHARED.md`.');
      await writeFile(
        join(repo, '.pr-governance', 'README.md'),
        '# Governance\nRequired: `../docs/SHARED.md`',
      );
      await writeFile(join(repo, 'docs', 'SHARED.md'), '# Shared\nLoad this once');
      await writeFile(join(repo, 'docs', 'EXTRA.md'), '# Extra\nLoad this too');

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### docs\/SHARED\.md\n# Shared/);
      assert.match(guidelines, /Load this once/);
      assert.match(guidelines, /### docs\/EXTRA\.md\n# Extra/);
      assert.match(guidelines, /Load this too/);
      assert.equal(guidelines.match(/Load this once/g)?.length, 1);
      assert.doesNotMatch(guidelines, /### Referenced Markdown documents/);
    });
  });

  it('lists root-guideline references that exceed the guidance budget instead of dropping them', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, 'docs'), { recursive: true });
      const bigBody = 'x'.repeat(120 * 1024);
      const references: string[] = [];
      for (let index = 1; index <= 9; index += 1) {
        await writeFile(join(repo, 'docs', `BIG_${index}.md`), `# Big ${index}\n${bigBody}`);
        references.push(`- \`docs/BIG_${index}.md\``);
      }
      await writeFile(join(repo, 'docs', 'LAST.md'), '# Last\nBudget exhausted by now');
      references.push('- `docs/LAST.md`');
      await writeFile(join(repo, 'AGENTS.md'), ['# Agents', '', ...references].join('\n'));

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### Review guidance budget/);
      assert.doesNotMatch(guidelines, /Budget exhausted by now/);
      assert.match(guidelines, /Referenced Markdown documents not preloaded/);
      assert.match(guidelines, /docs\/LAST\.md/);
    });
  });

  it('falls back to immediate governance files when no governance README exists', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.pr-governance'), { recursive: true });
      await writeFile(join(repo, '.pr-governance', 'PARADIGM_SNAPSHOT.md'), '# Snapshot');

      const guidelines = await discoverGuidelines(repo);

      assert.match(guidelines, /### \.pr-governance\/PARADIGM_SNAPSHOT\.md\n# Snapshot/);
    });
  });

  it('loads compatible review-bot rules and scopes nested Bugbot files to changed paths', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, '.cursor', 'rules'), { recursive: true });
      await mkdir(join(repo, 'backend', 'api', '.cursor'), { recursive: true });
      await mkdir(join(repo, 'frontend', '.cursor'), { recursive: true });
      await mkdir(join(repo, '.jbot-review'), { recursive: true });
      await writeFile(join(repo, '.cursor', 'BUGBOT.md'), '# Root Bugbot\nAlways load this');
      await writeFile(join(repo, '.cursor', 'rules', 'a.mdc'), '# A Cursor Rule\nRoot rule A');
      await writeFile(join(repo, '.cursor', 'rules', 'b.mdc'), '# B Cursor Rule\nRoot rule B');
      await writeFile(join(repo, '.cursor', 'rules', 'review.mdc'), '# Cursor Rule\nRoot rule');
      await writeFile(join(repo, '.coderabbit.yaml'), 'reviews:\n  high_level_summary: true\n');
      await writeFile(
        join(repo, 'backend', 'api', '.cursor', 'BUGBOT.md'),
        '# API Bugbot\nScoped API rule',
      );
      await writeFile(
        join(repo, 'frontend', '.cursor', 'BUGBOT.md'),
        '# Frontend Bugbot\nShould not load',
      );
      await writeFile(join(repo, '.jbot-review', 'rules.md'), '# Private J-Bot\nShould not load');

      const guidelines = await discoverGuidelines(repo, ['backend/api/routes/user.ts']);

      assert.match(guidelines, /### \.cursor\/BUGBOT\.md\n# Root Bugbot/);
      assert.match(guidelines, /### \.cursor\/rules\/a\.mdc\n# A Cursor Rule/);
      assert.match(guidelines, /### \.cursor\/rules\/b\.mdc\n# B Cursor Rule/);
      assert.match(guidelines, /### \.cursor\/rules\/review\.mdc\n# Cursor Rule/);
      assert.ok(
        guidelines.indexOf('### .cursor/rules/a.mdc') <
          guidelines.indexOf('### .cursor/rules/b.mdc'),
      );
      assert.ok(
        guidelines.indexOf('### .cursor/rules/b.mdc') <
          guidelines.indexOf('### .cursor/rules/review.mdc'),
      );
      assert.match(guidelines, /### \.coderabbit\.yaml\nreviews:/);
      assert.match(guidelines, /### backend\/api\/\.cursor\/BUGBOT\.md\n# API Bugbot/);
      assert.doesNotMatch(guidelines, /Frontend Bugbot/);
      assert.doesNotMatch(guidelines, /Private J-Bot/);
    });
  });

  it('ignores governance references outside the repository root', async () => {
    const outsideFile = join(tmpdir(), `jbot-review-outside-${Date.now()}.md`);
    await writeFile(outsideFile, '# Outside\nDo not load this');
    try {
      await withTempRepo(async (repo) => {
        const traversalFile = resolve(repo, '..', 'outside.md');
        await mkdir(join(repo, '.pr-governance'), { recursive: true });
        try {
          await writeFile(
            join(repo, '.pr-governance', 'README.md'),
            [
              '# Governance',
              '',
              `- [absolute outside](${outsideFile})`,
              '- `../../outside.md`',
              '- `INSIDE.md`',
            ].join('\n'),
          );
          await writeFile(join(repo, '.pr-governance', 'INSIDE.md'), '# Inside\nAvailable only');
          await writeFile(traversalFile, '# Traversal\nDo not load this either');

          const guidelines = await discoverGuidelines(repo, ['../outside.ts']);

          assert.match(guidelines, /### \.pr-governance\/INSIDE\.md\n# Inside/);
          assert.match(guidelines, /Available only/);
          assert.doesNotMatch(guidelines, /Do not load this/);
          assert.doesNotMatch(guidelines, /Do not load this either/);
        } finally {
          await rm(traversalFile, { force: true });
        }
      });
    } finally {
      await rm(outsideFile, { force: true });
    }
  });

  it('ignores symlinked guideline files and rule directories that resolve outside the repository', async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), 'jbot-review-outside-guidelines-'));
    try {
      await writeFile(join(outsideDir, 'SECRET.md'), '# Secret\nDo not inject this');
      await mkdir(join(outsideDir, 'rules'), { recursive: true });
      await writeFile(
        join(outsideDir, 'rules', 'outside.mdc'),
        '# Outside Rule\nDo not inject this either',
      );

      await withTempRepo(async (repo) => {
        await mkdir(join(repo, '.cursor'), { recursive: true });
        await symlink(join(outsideDir, 'SECRET.md'), join(repo, 'AGENTS.md'));
        await symlink(join(outsideDir, 'rules'), join(repo, '.cursor', 'rules'));
        await writeFile(join(repo, 'REVIEW.md'), '# Review\nValid in-repo guidance');

        const guidelines = await discoverGuidelines(repo);

        assert.match(guidelines, /### REVIEW\.md\n# Review/);
        assert.doesNotMatch(guidelines, /Secret/);
        assert.doesNotMatch(guidelines, /Outside Rule/);
        assert.doesNotMatch(guidelines, /Do not inject this/);
      });
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('loads DESIGN.md and DECISIONS.md as root guidance', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(join(repo, 'DESIGN.md'), '# Design\nArchitecture decisions');
      await writeFile(join(repo, 'DECISIONS.md'), '# Decisions\nADR log');
      const guidelines = await discoverGuidelines(repo);
      assert.match(guidelines, /### DESIGN\.md\n# Design/);
      assert.match(guidelines, /### DECISIONS\.md\n# Decisions/);
    });
  });

  it('loads guideline files whole up to the per-file cap and truncates past it', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(
        join(repo, 'REVIEW.md'),
        ['# Review', 'x'.repeat(100 * 1024), 'REVIEW_END'].join('\n'),
      );
      await writeFile(
        join(repo, 'AGENTS.md'),
        ['# Agents', '世界'.repeat(25000), 'END_SHOULD_NOT_APPEAR'].join('\n'),
      );

      const { docs } = await discoverGuidelineDocs(repo);
      const text = (label: string) => docs.find((doc) => doc.label === label)!.text;

      assert.match(text('REVIEW.md'), /REVIEW_END$/);
      assert.match(text('AGENTS.md'), /Guidance truncated after \d+ bytes/);
      assert.doesNotMatch(text('AGENTS.md'), /END_SHOULD_NOT_APPEAR|\uFFFD/);
    });
  });
});

describe('selectFinderGuidelineText', () => {
  // Doc B exceeds the 24KiB finder cap behind doc A, so only a prefix fits.
  const discovered = {
    docs: [
      { label: 'apps/web/AGENTS.md', text: 'scoped rule', relevance: 3 },
      { label: 'ARCHITECTURE.md', text: 'x'.repeat(25 * 1024), relevance: 1 },
    ],
    referenced: [],
    budgetExhausted: false,
  } as never;
  const params = {
    discovered,
    forFiles: ['apps/web/a.ts'],
    full: 'FULL_GUIDELINE_SET',
    widen: 'auto' as const,
    mainCanReadWorkspace: true,
  };

  it('keeps a useful prefix of an oversized lower-relevance doc', () => {
    const text = selectFinderGuidelineText({ ...params, complianceRuns: true });
    assert.match(text, /scoped rule/);
    assert.match(text, /ARCHITECTURE\.md \[part 1\/\d+\]/);
    assert.match(text, /x{100}/);
    assert.match(text, /full set is reviewed by the separate guideline-compliance pass/);
  });

  it('keeps the slice for tool-capable finders when compliance is skipped, naming omitted docs', () => {
    // The old widen-to-full behavior inverted the guideline budget on exactly
    // the small PRs that skip the compliance pass; a tool-capable finder can
    // read the named docs instead.
    const text = selectFinderGuidelineText({ ...params, complianceRuns: false });
    assert.match(text, /scoped rule/);
    assert.match(text, /x{100}/);
    assert.match(text, /guideline-compliance pass is not running/);
    assert.match(text, /ARCHITECTURE\.md/);
    assert.doesNotMatch(text, /full set is reviewed by the separate guideline-compliance pass/);
    // Guidance read at the base sends omitted reads there, not to the PR's checkout.
    const based = selectFinderGuidelineText({
      ...params,
      complianceRuns: false,
      baseRevision: 'abc1234',
    });
    assert.match(based, /git show abc1234:<path>/);
    assert.match(based, /never read guideline files from the working tree/);
  });

  it('renders a clean coverage note when discovery was capped but nothing was sliced out', () => {
    // budgetExhausted alone must not produce "omitted file(s): ." — an
    // instruction naming nothing.
    const exhausted = {
      docs: [{ label: 'AGENTS.md', text: 'rule', relevance: 1 }],
      referenced: [],
      budgetExhausted: true,
    } as never;
    const text = selectFinderGuidelineText({
      ...params,
      discovered: exhausted,
      complianceRuns: false,
    });
    assert.match(text, /guideline-compliance pass is not running/);
    assert.doesNotMatch(text, /omitted file\(s\): \./);
  });

  it('bounds the omitted-doc label list so hostile repos cannot regrow the block', () => {
    const many = {
      docs: [
        { label: 'apps/web/AGENTS.md', text: 'scoped rule', relevance: 3 },
        ...Array.from({ length: 300 }, (_, i) => ({
          label: `rules/${'long-segment-'.repeat(8)}${i}.mdc`,
          text: 'x'.repeat(2 * 1024),
          relevance: 1,
        })),
      ],
      referenced: [],
      budgetExhausted: false,
    } as never;
    const text = selectFinderGuidelineText({
      ...params,
      discovered: many,
      complianceRuns: false,
    });
    const note = text.split('### Review guidance budget')[1] ?? '';
    // Docs are kept whole; the trailing note is bounded and discloses omissions
    // (its tail may be cut by the hard render cap when docs fill the budget).
    assert.ok(Buffer.byteLength(text, 'utf8') <= 24 * 1024, 'render stays within the finder cap');
    assert.ok(Buffer.byteLength(note, 'utf8') < 3 * 1024, `note is ${note.length} chars`);
    assert.match(note, /omitted file\(s\)/, 'omissions are disclosed');
  });

  it('names unloaded referenced docs and survives an oversized first label', () => {
    // [P1] referenced files the discovery budget could not preload were only
    // exposed by the full rendering; with compliance skipped they must appear
    // in the finder disclosure or no session ever sees their paths. And a
    // first label larger than the label budget must not render a dangling
    // "omitted file(s): " with an empty list.
    const withReferenced = {
      docs: [
        { label: 'apps/web/AGENTS.md', text: 'scoped rule', relevance: 3 },
        { label: 'ARCHITECTURE.md', text: 'x'.repeat(25 * 1024), relevance: 1 },
      ],
      referenced: ['docs/UNLOADED_RULES.md'],
      budgetExhausted: true,
    } as never;
    const text = selectFinderGuidelineText({
      ...params,
      discovered: withReferenced,
      complianceRuns: false,
    });
    assert.match(text, /ARCHITECTURE\.md/);
    assert.match(text, /docs\/UNLOADED_RULES\.md/);

    const oversized = {
      docs: [
        { label: 'apps/web/AGENTS.md', text: 'scoped rule', relevance: 3 },
        { label: `rules/${'x'.repeat(1200)}.md`, text: 'y'.repeat(25 * 1024), relevance: 1 },
      ],
      referenced: [],
      budgetExhausted: false,
    } as never;
    const clipped = selectFinderGuidelineText({
      ...params,
      discovered: oversized,
      complianceRuns: false,
    });
    assert.doesNotMatch(clipped, /omitted file\(s\): {2}and/);
    assert.doesNotMatch(clipped, /omitted file\(s\): \./);
    assert.match(clipped, /1 omitted file\(s\) not listed/);
  });

  it('widens to the full set for tool-less finders and under the kill switch', () => {
    // A backend that cannot read the checkout cannot recover an omitted doc.
    assert.equal(
      selectFinderGuidelineText({ ...params, complianceRuns: false, mainCanReadWorkspace: false }),
      'FULL_GUIDELINE_SET',
    );
    assert.equal(
      selectFinderGuidelineText({ ...params, complianceRuns: false, widen: 'full' }),
      'FULL_GUIDELINE_SET',
    );
  });
});

describe('formatDiffScope', () => {
  it('prefers SHAs and emits a three-dot diff command', () => {
    const baseSha = 'a'.repeat(40);
    const headSha = 'b'.repeat(40);
    const text = formatDiffScope({ baseRef: 'develop', baseSha, headSha });

    assert.match(text, /Base: develop \(a{40}\)/);
    assert.match(text, /Head: b{40}/);
    assert.ok(text.includes(`${GIT_DIFF_COMMAND} ${baseSha}...${headSha}`));
    assert.match(text, /Only review changes within this diff\./);
  });

  it('keeps the command but only for omitted code when sessions embed their hunks', () => {
    const baseSha = 'a'.repeat(40);
    const text = formatDiffScope({ baseSha, headSha: 'b'.repeat(40), embedded: true });

    assert.ok(text.includes(`${GIT_DIFF_COMMAND} ${baseSha}...${'b'.repeat(40)}`));
    assert.match(text, /run this only for changed code they omit/);
    assert.doesNotMatch(text, /To see exactly/);
  });

  it('falls back to origin/<baseRef>...HEAD when SHAs are missing', () => {
    const text = formatDiffScope({ baseRef: 'main' });

    assert.match(text, /Base: main/);
    assert.ok(text.includes(`${GIT_DIFF_COMMAND} origin/main...HEAD`));
  });

  it('uses HEAD when only the base SHA is known', () => {
    const baseSha = 'c'.repeat(40);
    const text = formatDiffScope({ baseSha });

    assert.ok(text.includes(`${GIT_DIFF_COMMAND} ${baseSha}...HEAD`));
  });

  it('returns an empty string when no scope data is available', () => {
    assert.equal(formatDiffScope({}), '');
  });

  it('emits a two-dot worktree diff command in local mode', () => {
    const baseSha = 'd'.repeat(40);
    const text = formatDiffScope({ baseSha, worktree: true });

    // Two-dot against the working tree (no ...HEAD), with the content-shaping
    // flags that match the embedded hunks, and it must say so.
    assert.ok(text.includes(`${GIT_DIFF_COMMAND} ${baseSha}`));
    assert.doesNotMatch(text, /\.\.\./);
    assert.match(text, /working tree/i);
    assert.match(text, /uncommitted/i);
  });
});

describe('buildReviewContext', () => {
  const baseParams = {
    pullTitle: 'Add retry logic',
    pullBody: '',
    changedFiles: ['src/a.ts'],
    priorComments: [],
    commits: [],
    checkSummary: 'All checks passed',
    guidelines: '',
  };

  it('builds lens scope without history while preserving intent and bounded evidence', () => {
    const params = {
      ...baseParams,
      pullBody: '## Commits\nThis heading belongs to PR intent.',
      diffScope: { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
      linkedIssues: [{ number: 7, title: 'Preserve ordering', body: 'Keep rows stable.' }],
      priorComments: ['PRIOR_SENTINEL'],
      commits: [{ sha: 'c'.repeat(40), message: 'COMMIT_SENTINEL' }],
      checkSummary: 'CHECK_SENTINEL',
    };
    const context = buildReviewScopeContext(params);
    assert.match(context, /## Commits\nThis heading belongs to PR intent/);
    assert.match(context, /#7: Preserve ordering/);
    assert.match(context, /Keep rows stable/);
    assert.match(context, /src\/a\.ts/);
    assert.ok(context.includes(`${'a'.repeat(40)}...${'b'.repeat(40)}`));
    assert.doesNotMatch(context, /PRIOR_SENTINEL|COMMIT_SENTINEL|CHECK_SENTINEL/);
    const oversized = buildReviewScopeContext({ ...params, pullBody: '界'.repeat(8000) });
    assert.match(oversized, /PR description truncated/);
  });

  it('embeds the diff scope inside the Pull request section', () => {
    const context = buildReviewContext({
      ...baseParams,
      diffScope: { baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
    });

    const sections = context.split('\n\n');
    const prSection = sections.find((section) => section.startsWith('## Pull request')) ?? '';
    assert.match(prSection, /Base: main/);
    assert.ok(prSection.includes(`${GIT_DIFF_COMMAND} ${'a'.repeat(40)}...${'b'.repeat(40)}`));
  });

  it('omits the diff scope lines when no scope is provided', () => {
    const context = buildReviewContext(baseParams);

    assert.doesNotMatch(context, /git diff/);
    assert.doesNotMatch(context, /Base:/);
  });

  it('bounds an oversized PR description at the byte budget and discloses the truncation', () => {
    const context = buildReviewContext({
      ...baseParams,
      pullBody: `${'x'.repeat(8000)}TAIL_SENTINEL`,
    });

    assert.match(context, /\[PR description truncated to keep the review prompt bounded\.\]/);
    assert.doesNotMatch(context, /TAIL_SENTINEL/);
  });

  it('keeps a small PR description intact without a truncation notice', () => {
    const context = buildReviewContext({ ...baseParams, pullBody: 'Fixes the retry backoff.' });

    assert.match(context, /Fixes the retry backoff\./);
    assert.doesNotMatch(context, /PR description truncated/);
  });

  it('keeps the truncated output within the byte budget INCLUDING the disclosure notice', () => {
    // The cap is a hard budget (invariant #4): body slice + appended notice
    // together must not exceed it, or the "bounded" block still bloats.
    const out = truncatePrBody('x'.repeat(8000));
    assert.ok(
      Buffer.byteLength(out, 'utf8') <= MAX_PR_BODY_BYTES,
      `truncated body ${Buffer.byteLength(out, 'utf8')} bytes exceeds the ${MAX_PR_BODY_BYTES} cap`,
    );
    assert.match(out, /PR description truncated/);
  });

  it('truncates the PR description on a UTF-8 boundary, never mid-character', () => {
    const context = buildReviewContext({ ...baseParams, pullBody: '€'.repeat(3000) });

    assert.match(context, /PR description truncated/);
    assert.ok(!context.includes('�'), 'truncation split a multi-byte character');
  });

  it('caps changed files, commits, and prior comments at their byte budgets (invariant #4)', () => {
    // These blocks grow with PR maturity and previously had no budget — the
    // likely source of the 232KB assembled-context outliers.
    const context = buildReviewContext({
      ...baseParams,
      changedFiles: Array.from({ length: 2000 }, (_, i) => `src/dir/file-${i}.ts`),
      commits: Array.from({ length: 500 }, (_, i) => ({
        sha: 'a'.repeat(40),
        message: `commit ${i} ${'m'.repeat(80)}`,
        author: 'dev',
      })),
      priorComments: Array.from({ length: 50 }, (_, i) => `comment ${i} ${'x'.repeat(1000)}`),
    });
    const section = (title: string): string =>
      context.split('\n\n').find((candidate) => candidate.startsWith(title)) ?? '';

    const changedFiles = section('## Changed files');
    assert.ok(Buffer.byteLength(changedFiles, 'utf8') <= MAX_CHANGED_FILES_BYTES);
    assert.match(changedFiles, /file-0\.ts/);
    assert.doesNotMatch(changedFiles, /file-1999\.ts/);
    assert.match(changedFiles, /more changed file\(s\) not listed .*diff itself is unaffected/);

    const commits = section('## Commits');
    assert.ok(Buffer.byteLength(commits, 'utf8') <= MAX_COMMITS_BYTES);
    assert.match(commits, /commit 0 /);
    assert.match(commits, /more commit\(s\) not listed/);

    const priorComments = section('## Prior review comments');
    assert.ok(Buffer.byteLength(priorComments, 'utf8') <= MAX_PRIOR_COMMENTS_BYTES);
    assert.match(priorComments, /comment 49 /);
    assert.match(priorComments, /more prior review comment\(s\) not shown/);
  });

  it('keeps a late human decision over long bot summaries on a busy PR', () => {
    const bots = ['cubic-dev-ai[bot]', 'coderabbitai[bot]', 'greptile-apps[bot]'];
    const comments = [
      `github-actions[bot] (COMMENTED): ${renderUnverifiedSection([{ path: 'src/a.ts', line: 1, severity: 'P2', title: 'Maybe racy', body: 'Unconfirmed.' }], 'o', 'r').join('\n')}`,
      ...Array.from(
        { length: 40 },
        (_, i) => `${bots[i % 3]} (COMMENTED): summary ${i} ${'x'.repeat(1500)}`,
      ),
      ...Array.from({ length: 20 }, () => 'author (COMMENTED): '),
      'author (APPROVED): ',
      'author (COMMENTED): Not applied: credential risk accepted for this experiment.',
      `cubic-dev-ai[bot] (COMMENTED): summary late ${'x'.repeat(1500)}`,
    ];

    const block = formatPriorComments(comments);

    assert.ok(Buffer.byteLength(block, 'utf8') <= MAX_PRIOR_COMMENTS_BYTES);
    const positions = [
      'Unverified concerns (1)',
      'author (APPROVED)',
      'Not applied',
      'summary late',
    ].map((text) => block.indexOf(text));
    // All kept, and rendered chronologically despite the human-first budget order.
    assert.ok(positions.every((position, i) => position > (positions[i - 1] ?? 0)));
    assert.doesNotMatch(block, /summary 0 |author \(COMMENTED\): \n/);
    assert.match(block, /more prior review comment\(s\) not shown/);
  });

  it('leaves small changed-file, commit, and prior-comment blocks unchanged', () => {
    const context = buildReviewContext({
      ...baseParams,
      commits: [{ sha: 'a'.repeat(40), message: 'one commit', author: 'dev' }],
      priorComments: ['a prior comment'],
    });

    assert.match(context, /- src\/a\.ts/);
    assert.match(context, /one commit/);
    assert.match(context, /- a prior comment/);
    assert.doesNotMatch(context, /not listed|not shown/);
  });

  it('caps the WHOLE linked-issues block at the byte budget and discloses every omission', () => {
    const block = formatLinkedIssues(
      [
        { number: 7, title: 'Retry on 503', body: 'Please retry GETs.' },
        { number: 8, title: 'Big issue', body: 'y'.repeat(8000) },
        { number: 9, title: 'Starved issue', body: 'never fits' },
      ],
      2, // dropped by the fetch (cap / cross-repo)
    );

    // Hard budget (invariant #4): headings, notices, and joiners count too.
    assert.ok(
      Buffer.byteLength(block, 'utf8') <= MAX_LINKED_ISSUES_BYTES,
      `block is ${Buffer.byteLength(block, 'utf8')} bytes, over the ${MAX_LINKED_ISSUES_BYTES} cap`,
    );
    assert.match(block, /### #7: Retry on 503\nPlease retry GETs\./);
    assert.match(block, /\[Issue body truncated to keep the review prompt bounded\.\]/);
    assert.doesNotMatch(block, /### #9/, 'issue 9 no longer fits and must be omitted');
    assert.match(
      block,
      /\(3 closing issue\(s\) not shown: issue cap, cross-repo, or byte budget\.\)/,
    );

    // A title alone larger than the whole budget cannot break the cap.
    const giantTitle = formatLinkedIssues([{ number: 1, title: 'T'.repeat(9000), body: '' }]);
    assert.ok(Buffer.byteLength(giantTitle, 'utf8') <= MAX_LINKED_ISSUES_BYTES);
    assert.match(giantTitle, /\(1 closing issue\(s\) not shown/);

    // All-omitted (e.g. only cross-repo closing refs) still discloses; no refs → no block.
    assert.match(formatLinkedIssues([], 2), /\(2 closing issue\(s\) not shown/);
    assert.equal(formatLinkedIssues([], 0), '');

    assert.match(
      buildReviewContext({
        ...baseParams,
        linkedIssues: [{ number: 7, title: 'Retry on 503', body: 'x' }],
      }),
      /## Linked issues/,
    );
    assert.doesNotMatch(buildReviewContext(baseParams), /Linked issues/);
  });
});

describe('discoverGuidelineDocs', () => {
  it('returns structured docs and marks scoped guidance higher relevance', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(join(repo, 'AGENTS.md'), '# Agents\nRoot');
      await mkdir(join(repo, 'apps', 'web'), { recursive: true });
      await writeFile(join(repo, 'apps', 'web', 'AGENTS.md'), '# Web Agents\nScoped');

      const discovered = await discoverGuidelineDocs(repo, ['apps/web/index.ts']);
      const root = discovered.docs.find((d) => d.label === 'AGENTS.md');
      const scoped = discovered.docs.find((d) => d.label === 'apps/web/AGENTS.md');

      assert.ok(root, 'root AGENTS.md present');
      assert.ok(scoped, 'scoped AGENTS.md present');
      assert.ok(scoped.relevance > root.relevance, 'scoped outranks root');
      // formatGuidelines still emits the legacy section markers for both docs.
      // (Asserting against discoverGuidelines() would be circular — it now
      // delegates to formatGuidelines. The pre-existing discoverGuidelines
      // regex assertions above are the real behavior-preservation guard.)
      const full = formatGuidelines(discovered);
      assert.match(full, /### AGENTS\.md\n# Agents/);
      assert.match(full, /### apps\/web\/AGENTS\.md\n# Web Agents/);
    });
  });
});

describe('formatFinderGuidelines', () => {
  it('drops pointer stubs and agent skills from context-pack finders and says where they went', () => {
    const discovered = {
      docs: [
        { label: 'AGENTS.md', relevance: 1 as const, text: `# Rules\n${'RULE_TEXT '.repeat(80)}` },
        { label: '.cursor/BUGBOT.md', relevance: 1 as const, text: 'Read AGENTS.md. POINTER_TEXT' },
        {
          label: 'CLAUDE.md',
          relevance: 1 as const,
          text: 'See DESIGN.md.\nAlways run migrations before deploying. MIXED_RULE',
        },
        {
          label: '.agents/skills/audit/SKILL.md',
          relevance: 2 as const,
          text: `## Required reading\nSKILL_TEXT ${'x'.repeat(700)}`,
        },
      ],
      referenced: [],
      budgetExhausted: false,
    };
    const pack = formatFinderGuidelines(discovered, { contextPack: true });
    assert.match(pack, /RULE_TEXT[\s\S]*MIXED_RULE|MIXED_RULE[\s\S]*RULE_TEXT/);
    assert.doesNotMatch(pack, /POINTER_TEXT|SKILL_TEXT/);
    assert.match(
      pack,
      /omitted file\(s\): \.cursor\/BUGBOT\.md, \.agents\/skills\/audit\/SKILL\.md\. The full set is reviewed by the separate guideline-compliance pass\./,
    );
    assert.match(
      formatFinderGuidelines(discovered),
      /POINTER_TEXT[\s\S]*SKILL_TEXT|SKILL_TEXT[\s\S]*POINTER_TEXT/,
    );
  });

  it('omits lens procedures while retaining nested, ambiguous, and fenced contract evidence', () => {
    const discovered = {
      docs: [
        {
          label: 'AGENTS.md',
          relevance: 1 as const,
          text: [
            '# Guide',
            'DOMAIN_INVARIANT',
            '## Commands ##',
            'npm run build PROCEDURE_ONLY',
            '  ## Development workflow',
            'INDENTED_PROCEDURE_ONLY',
            '### Command contract',
            'NESTED_CONTRACT',
            '## Domain semantics',
            '```md',
            '## Development workflow',
            'FENCED_CONTRACT',
            '```',
            '## Commit messages',
            'COMMIT_PROCEDURE_ONLY',
            '## Accounting',
            'DOMAIN_TAIL',
          ].join('\r\n'),
        },
        {
          label: 'docs/commands.md',
          relevance: 2 as const,
          text: '## Commands\nBUSINESS_COMMAND_CONTRACT',
        },
      ],
      referenced: [],
      budgetExhausted: false,
    };
    const original = formatFinderGuidelines(discovered);
    assert.match(original, /PROCEDURE_ONLY/);
    const lens = formatFinderGuidelines(discovered, { lens: true });
    assert.doesNotMatch(lens, /PROCEDURE_ONLY/);
    for (const evidence of [
      'DOMAIN_INVARIANT',
      'NESTED_CONTRACT',
      'FENCED_CONTRACT',
      'DOMAIN_TAIL',
      'BUSINESS_COMMAND_CONTRACT',
    ])
      assert.ok(lens.includes(evidence));
    assert.match(
      lens,
      /introductory text omitted; nested subsections retained:.*AGENTS\.md: Commands/,
    );
    assert.equal(formatFinderGuidelines(discovered), original);
    assert.ok(
      Buffer.byteLength(formatFinderGuidelines(discovered, { lens: true, capBytes: 256 })) <= 256,
    );

    const large = {
      ...discovered,
      docs: [
        {
          label: 'REVIEW.md',
          relevance: 1 as const,
          text: 'DOMAIN_RULE '.repeat(2500) + 'FINAL_CONTRACT',
        },
      ],
    };
    const embeddedOnly = {
      discovered: large,
      forFiles: ['index.ts'],
      complianceRuns: false,
      mainCanReadWorkspace: false,
      widen: 'auto' as const,
      full: formatGuidelines(large),
    };
    // The checkout-blind main finder still widens to the whole set...
    assert.match(selectFinderGuidelineText(embeddedOnly), /FINAL_CONTRACT/);
    // ...while a lens keeps a small contract excerpt: rules are the compliance
    // pass's job, and the lens is told not to audit them.
    const lensSlice = selectFinderGuidelineText({ ...embeddedOnly, lens: true });
    assert.match(lensSlice, /DOMAIN_RULE/);
    assert.ok(Buffer.byteLength(lensSlice, 'utf8') <= MAX_LENS_GUIDELINE_BYTES);
    const missing = selectFinderGuidelineText({
      discovered: { ...large, referenced: ['docs/missing.md'] },
      forFiles: ['index.ts'],
      complianceRuns: false,
      mainCanReadWorkspace: false,
      widen: 'auto',
      full: formatGuidelines(large),
      lens: true,
    });
    assert.match(missing, /Omitted guidance is unavailable/);
    assert.doesNotMatch(missing, /Read any omitted file/);
  });

  it('keeps scoped guidance and drops lower-relevance root docs past the cap', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(join(repo, 'AGENTS.md'), '# Root\n' + 'x'.repeat(4000));
      await mkdir(join(repo, 'apps', 'web'), { recursive: true });
      await writeFile(join(repo, 'apps', 'web', 'REVIEW.md'), '# Scoped review\nfindme-scoped');

      const discovered = await discoverGuidelineDocs(repo, ['apps/web/index.ts']);
      const finder = formatFinderGuidelines(discovered, { capBytes: 1024 });

      assert.ok(Buffer.byteLength(finder, 'utf8') <= 1024 + 256, 'within cap (+ notice slack)');
      assert.match(finder, /findme-scoped/, 'scoped doc kept');
      assert.doesNotMatch(finder, /x{4000}/, 'large root doc dropped');
      assert.match(finder, /omitted from this pass/, 'omission notice present');
    });
  });

  it('returns the same docs as the full render when everything fits', async () => {
    await withTempRepo(async (repo) => {
      await writeFile(join(repo, 'AGENTS.md'), '# Agents\nsmall');
      const discovered = await discoverGuidelineDocs(repo, []);
      const finder = formatFinderGuidelines(discovered, { capBytes: 96 * 1024 });
      assert.match(finder, /### AGENTS\.md\n# Agents/);
      assert.doesNotMatch(finder, /omitted from this pass/);
    });
  });

  it('always keeps the highest-relevance doc even when it alone exceeds the cap', async () => {
    await withTempRepo(async (repo) => {
      await mkdir(join(repo, 'apps', 'web'), { recursive: true });
      await writeFile(join(repo, 'apps', 'web', 'REVIEW.md'), '# Scoped\n' + 'findme '.repeat(500));
      const discovered = await discoverGuidelineDocs(repo, ['apps/web/index.ts']);
      const finder = formatFinderGuidelines(discovered, { capBytes: 256 });
      assert.match(finder, /findme/, 'top doc kept despite exceeding the cap');
    });
  });

  it('uses MAX_FINDER_GUIDELINE_BYTES by default and is smaller than the total cap', () => {
    assert.ok(MAX_FINDER_GUIDELINE_BYTES < 96 * 1024);
    assert.ok(MAX_LENS_GUIDELINE_BYTES < MAX_FINDER_GUIDELINE_BYTES);
  });

  it('demotes .mdc rules whose declared globs match none of the changed files', async () => {
    await withTempRepo(async (repo) => {
      // Adversarial ordering: without demotion, budget order keeps the small
      // early non-matching doc and drops the large late matching one.
      await mkdir(join(repo, '.cursor', 'rules'), { recursive: true });
      await writeFile(
        join(repo, '.cursor', 'rules', 'aaa-python.mdc'),
        '---\nglobs: *.py\n---\n# Python rules\nfindme-python\n' + 'p'.repeat(250),
      );
      await writeFile(
        join(repo, '.cursor', 'rules', 'mmm-always.mdc'),
        '---\nglobs: *.py\nalwaysApply: true\n---\nfindme-always',
      );
      // Flow sequence + brace set + a trailing YAML comment, all of which
      // Cursor tolerates and the parser must too.
      await writeFile(
        join(repo, '.cursor', 'rules', 'zzz-ts.mdc'),
        '---\nglobs: ["*.{ts,tsx}"] # typescript\n---\n# TS rules\nfindme-ts\n' + 't'.repeat(280),
      );
      // Oversized declared scopes are ignored, leaving the doc unscoped rather
      // than wrongly demoted. Sorts after zzz-ts so the tight-cap phase above
      // is undisturbed.
      await writeFile(
        join(repo, '.cursor', 'rules', 'zzz2-huge.mdc'),
        '---\nglobs:\n  - "' + '*'.repeat(150) + '"\n---\nfindme-huge',
      );
      // An unbalanced brace must degrade to "no match", never crash discovery.
      await writeFile(
        join(repo, '.cursor', 'rules', 'zzz3-broken.mdc'),
        '---\nglobs: "{*.zzz"\n---\nfindme-broken',
      );
      // A brace bomb ({a,b} × 25 = 2^25 combinations) must be discarded in
      // one over-cap expansion pass; this test HANGING is its failure mode.
      await writeFile(
        join(repo, '.cursor', 'rules', 'zzz4-bomb.mdc'),
        '---\nglobs: "' + '{a,b}'.repeat(25) + '"\n---\nfindme-bomb',
      );

      for (const [name, glob] of [
        ['extglob', '@(src|test)/**/*.ts'],
        ['plus', '+(src|test)/**/*.ts'],
        ['optional', '?(src|test)/**/*.ts'],
        ['question', 'src/?.ts'],
      ]) {
        await writeFile(
          join(repo, '.cursor', 'rules', `${name}.mdc`),
          `---\nglobs: "${glob}"\n---\nfindme-${name}`,
        );
      }
      const discovered = await discoverGuidelineDocs(repo, ['src/index.ts']);
      const finder = formatFinderGuidelines(discovered, {
        capBytes: 720,
        forFiles: ['src/index.ts'],
      });
      assert.match(finder, /findme-ts/, 'glob-matching rule outranks a non-matching one');
      assert.match(finder, /findme-always/, 'alwaysApply rule is never demoted');
      assert.doesNotMatch(finder, /findme-python/, 'non-matching rule is first out under the cap');

      const applicable = applicableGuidelines(discovered, ['src/index.ts']);
      const selected = formatGuidelines(applicable);
      assert.doesNotMatch(selected, /findme-python/);
      for (const rule of ['ts', 'always', 'huge', 'broken', 'bomb', 'extglob', 'plus', 'optional'])
        assert.ok(selected.includes(`findme-${rule}`));
      assert.doesNotMatch(selected, /findme-question/);
      assert.match(
        formatGuidelines(applicableGuidelines(discovered, ['src/a.ts'])),
        /findme-question/,
      );
      assert.equal(applicableGuidelines(discovered, []).docs.length, discovered.docs.length);
      assert.equal(applicable.referenced, discovered.referenced);
      assert.equal(applicable.budgetExhausted, discovered.budgetExhausted);

      // Demoted, never dropped: with budget to spare it still renders.
      const roomy = formatFinderGuidelines(discovered, { forFiles: ['src/index.ts'] });
      assert.match(roomy, /findme-python/);
      assert.match(roomy, /findme-huge/, 'an unusable declared scope never demotes the doc');
      assert.match(roomy, /findme-broken/, 'a malformed glob is a non-match, not a crash');
      assert.match(roomy, /findme-bomb/, 'a brace bomb leaves the doc unscoped, never demoted');
    });
  });
});

it('keeps dedicated guideline checking unless complete global rules fit in main', () => {
  const root = { label: 'AGENTS.md', text: 'Preserve invariants.', relevance: 1 as const };
  const scoped = {
    label: '.cursor/rules/browser.mdc',
    text: 'Check browser behavior.',
    relevance: 1 as const,
    globs: ['ui/**'],
  };
  const discovered = { docs: [root, scoped], referenced: [], budgetExhausted: false };
  assert.equal(
    canCheckGlobalGuidelinesInMain(applicableGuidelines(discovered, ['worker/task.ts'])),
    true,
  );
  assert.equal(
    canCheckGlobalGuidelinesInMain(applicableGuidelines(discovered, ['ui/caller.ts'])),
    false,
  );
  for (const override of [
    { referenced: ['unknown.md'] },
    { budgetExhausted: true },
    { docs: [{ ...root, text: 'x'.repeat(MAX_FINDER_GUIDELINE_BYTES) }] },
    { docs: [{ ...root, text: '[Guidance truncated after 100 bytes.]' }] },
    { docs: [{ ...root, label: 'review/contracts.md' }] },
    { docs: [{ ...root, relevance: 3 as const }] },
    { docs: [{ ...scoped, globs: ['!(ui)/**'] }] },
  ])
    assert.equal(canCheckGlobalGuidelinesInMain({ ...discovered, ...override }), false);
});

it('gives main every rule of a set that just fits, severity levels included', () => {
  const severity = {
    label: 'AGENTS.md (§Severity)',
    text: `## Severity\n${'- `P0`: a wrong balance.\n'.repeat(160)}- \`P1\`: last level.`,
    relevance: 1 as const,
    severity: true as const,
  };
  const docs = (lines: number) => ({
    docs: [
      severity,
      {
        label: 'AGENTS.md',
        text: `${'Keep it small.\n'.repeat(lines)}Last rule.`,
        relevance: 1 as const,
      },
    ],
    referenced: [],
    budgetExhausted: false,
  });
  let lines = 1;
  while (canCheckGlobalGuidelinesInMain(docs(lines + 1))) lines += 1;
  const finder = formatFinderGuidelines(docs(lines));
  assert.ok(finder.includes(severity.text));
  assert.match(finder, /Last rule\./);
});

describe('isGuidelineSource', () => {
  it('recognises every file discovery can load or route by, and nothing else', () => {
    for (const path of [
      'AGENTS.md',
      'pkg/CLAUDE.md',
      '.cursorrules',
      'greptile.json',
      'docs/agents/testing.md',
      '.cursor/rules/style.mdc',
      '.pr-governance/review/rules-for-diff.yaml',
    ])
      assert.equal(isGuidelineSource(path), true, path);
    for (const path of ['src/a.ts', 'pkg/greptile.json', 'notes.txt'])
      assert.equal(isGuidelineSource(path), false, path);
  });
});
