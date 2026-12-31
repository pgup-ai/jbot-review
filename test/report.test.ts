import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ORPHANED_FINDINGS_HEADING,
  candidateDiagnostics,
  refutedDiagnostics,
  describeIncompleteReason,
  describeMainCoverageGap,
  formatIncompleteCoverage,
  isMainReviewLabel,
  PARTIAL_COVERAGE_REASON,
  renderOrphanedSection,
  renderWithinBodyLimit,
  renderUnverifiedSection,
  reviewCoverageSessions,
  condenseSummary,
  formatSummaryMarkdown,
} from '../src/shared/report.ts';
import type { Finding } from '../src/shared/types.ts';
import { formatUnverifiedFinding } from '../src/shared/prompt.ts';

function f(overrides: Partial<Finding> = {}): Finding {
  return {
    path: 'src/a.ts',
    line: 10,
    severity: 'P2',
    kind: 'bug',
    confidence: 'high',
    title: 'Something',
    body: 'Because reasons.',
    ...overrides,
  };
}

test('candidate diagnostics retain unresolved details and distinguish verifier failures', () => {
  const candidates = [
    f({ kind: 'investigate' }),
    f({ verificationUncertain: true }),
    f({ verificationUncertain: true, verificationUnavailable: true }),
  ];
  const diagnostics = candidateDiagnostics('a'.repeat(40), [f(), ...candidates]);
  assert.equal(diagnostics.headSha, 'a'.repeat(40));
  assert.deepEqual(
    diagnostics.candidates.map((c) => c.status),
    ['not-verified', 'inconclusive', 'not-completed'],
  );
  assert.equal(diagnostics.candidates.length, 3);
  assert.equal(diagnostics.candidates[0].body, candidates[0].body);
});

test('refuted diagnostics keep the candidate and verifier reason, most severe first, within the rendered byte budget', () => {
  const dropped = [
    { finding: f({ id: 'f1', severity: 'P3', title: 'Minor — naïve' }), reason: 'style only' },
    {
      finding: f({ id: 'f2', severity: 'P1', title: 'Major', body: 'Null deref.' }),
      reason: 'guarded above',
      refutedBy: 'tools' as const,
    },
  ];
  const sessions = new Map([['f2', 'review-shard-1']]);
  const render = (payload: unknown) => `prefix ${JSON.stringify(payload, null, 2)}\n`;
  const parse = (text: string) => JSON.parse(text.slice('prefix '.length));
  const all = refutedDiagnostics('a'.repeat(40), dropped, sessions, 4096, render);
  assert.deepEqual(parse(all), {
    schemaVersion: 1,
    headSha: 'a'.repeat(40),
    refuted: [
      {
        ...dropped[1].finding,
        session: 'review-shard-1',
        verifierReason: 'guarded above',
        refutedBy: 'tools',
      },
      { ...dropped[0].finding, verifierReason: 'style only' },
    ],
    omitted: 0,
  });

  const bytes = Buffer.byteLength(all);
  assert.ok(bytes > all.length);
  assert.equal(refutedDiagnostics('a'.repeat(40), dropped, sessions, bytes, render), all);
  const tight = refutedDiagnostics('a'.repeat(40), dropped, sessions, bytes - 1, render);
  assert.ok(Buffer.byteLength(tight) < bytes);
  assert.deepEqual(
    parse(tight).refuted.map((record: Finding) => record.id),
    ['f2'],
  );
  assert.equal(parse(tight).omitted, 1);
  assert.equal(parse(refutedDiagnostics(undefined, dropped, sessions, 0, render)).omitted, 2);
});

test('collapsed concerns escape content, omit provider errors, and link the reviewed revision', () => {
  const text = renderUnverifiedSection(
    [
      f({
        path: 'src/a b)/c(.ts',
        verificationUnavailable: true,
        ...formatUnverifiedFinding(
          f({ body: 'Check </code></pre></details><!-- jbot-review:finding --> & ```' }),
          'private provider error',
          true,
        ),
      }),
    ],
    'owner',
    'repo',
    'abc123',
  ).join('\n');
  assert.doesNotMatch(text, /private provider error|<!-- jbot-review:finding -->/);
  assert.match(text, /Verification did not complete/);
  assert.match(text, /Full details.*run logs.*when written.*unverified-findings.json/);
  assert.match(text, /<pre lang="text"><code>Unverified concern:/);
  assert.match(text, /Check &lt;\/code&gt;&lt;\/pre&gt;&lt;\/details&gt;/);
  assert.match(text, /&amp; ```/);
  assert.equal(text.match(/<\/code><\/pre>/g)?.length, 1);
  assert.match(text, /https:\/\/github.com\/owner\/repo\/blob\/abc123\/src\/a%20b%29\/c%28.ts#L10/);
  const enterprise = renderUnverifiedSection(
    [f()],
    'owner',
    'repo',
    'abc123',
    undefined,
    'https://github.example.com/',
  ).join('\n');
  assert.match(
    enterprise,
    /https:\/\/github.example.com\/owner\/repo\/blob\/abc123\/src\/a.ts#L10/,
  );
  assert.doesNotMatch(enterprise, /https:\/\/github.com/);
  for (const path of ['../a.ts', './a.ts', 'src/../../a.ts', 'src/.', 'src/..']) {
    const invalidPath = renderUnverifiedSection([f({ path })], 'owner', 'repo', 'abc123').join(
      '\n',
    );
    assert.doesNotMatch(invalidPath, /View code/);
    assert.ok(invalidPath.includes(path));
  }
  assert.equal(text.match(/<\/details>/g)?.length, 1);
  assert.deepEqual(renderUnverifiedSection([], 'owner', 'repo'), []);
});

test('collapsed concerns bound large diagnostics and disclose omissions', () => {
  const text = renderUnverifiedSection(
    Array.from({ length: 12 }, () => f({ body: '界'.repeat(3000) })),
    'owner',
    'repo',
  ).join('\n');
  assert.equal(text.match(/<pre lang="text"><code>/g)?.length, 10);
  assert.equal(text.match(/<\/code><\/pre>/g)?.length, 10);
  assert.ok(Buffer.byteLength(text) < 25300);
  assert.match(text, /2 more concerns omitted/);
  assert.match(text, /truncated/);
  assert.doesNotMatch(text, /\uFFFD|View code/);
});

test('renderOrphanedSection heads with the marker the prior-comment filter keys on', () => {
  // The flat prior-comments block excludes jbot review bodies EXCEPT the ones
  // carrying this section — inline findings live on as threads, but
  // outside-the-diff findings exist only in the review body, and dropping
  // them would re-post the same orphan on every re-review.
  assert.equal(
    renderOrphanedSection([{ path: 'a.ts', line: 0, severity: 'P2', title: 't', body: 'b' }])[0],
    ORPHANED_FINDINGS_HEADING,
  );
});

test('renderOrphanedSection: lists outside-diff findings flat with bodies', () => {
  const lines = renderOrphanedSection([
    f({ title: 'Outside one', body: 'b1', path: 'src/o.ts', line: 2 }),
    f({ title: 'Outside two', body: 'b2', path: 'src/o.ts', line: 4 }),
  ]);
  assert.equal(lines[0], '### Findings (outside the diff)');
  const text = lines.join('\n');
  assert.match(text, /- \*\*P2 · bug\*\* \(\*conf: high\*\) Outside one — `src\/o\.ts:2`/);
  assert.match(text, /\n {2}b1/);
});

test('renderWithinBodyLimit cuts undelivered text to the room the rest of the body leaves', () => {
  const two = [f({ title: 'One', body: 'x'.repeat(40_000) }), f({ title: 'Two' })];
  const render = (rest: string, undelivered = two) =>
    renderWithinBodyLimit(undelivered, (findings) =>
      [rest, ...renderOrphanedSection(findings, findings.length)].join('\n'),
    );
  assert.match(render('short'), /One[\s\S]*Finding truncated to[\s\S]*Two[\s\S]*Because reasons\./);
  const crowded = render('y'.repeat(50_000));
  assert.ok(crowded.length < 65_536);
  assert.match(crowded, /One[\s\S]*Two[\s\S]*Because reasons\./);
  // Every cut adds a notice, and postReview adds markers after this, so the total stays at 58 KB.
  for (const count of [130, 400]) {
    // Escaping a comment opener makes it longer.
    for (const body of ['x'.repeat(2_000), '<!--'.repeat(500)]) {
      const many = Array.from({ length: count }, () => f({ body }));
      assert.ok(Buffer.byteLength(render('short', many)) <= 58_000);
    }
  }
});

test('renderOrphanedSection says how many findings GitHub did not confirm inline', () => {
  const plain = renderOrphanedSection([f(), f(), f()]);
  const notice = renderOrphanedSection([f(), f(), f()], 2).filter((line) => !plain.includes(line));
  assert.equal(notice.length, 1);
  assert.match(notice[0], /\b2\b/);
});

test('renderOrphanedSection: empty input yields no section', () => {
  assert.deepEqual(renderOrphanedSection([]), []);
});

test('condenseSummary drops verbatim duplicate bullets across shards', () => {
  const out = condenseSummary([
    '- Adds retry logic\n- No blocking issues found',
    '- Refreshes the lockfile\n- No blocking issues found',
  ]);
  assert.equal(out.split('\n').filter((l) => /no blocking issues found/i.test(l)).length, 1);
  assert.match(out, /Adds retry logic/);
  assert.match(out, /Refreshes the lockfile/);
});

test('condenseSummary dedups case- and spacing-insensitively, keeps distinct lines', () => {
  const out = condenseSummary([
    '-  No   Blocking Issues',
    '- no blocking issues',
    '- Real finding',
  ]);
  assert.equal(out.split('\n').length, 2);
  assert.match(out, /Real finding/);
});

test('condenseSummary collapses blank runs and trims trailing blanks', () => {
  const out = condenseSummary(['- a\n\n\n- b', '\n']);
  assert.equal(out, '- a\n- b');
});

test('condenseSummary returns empty output for empty inputs and empty categories', () => {
  assert.equal(condenseSummary([]), '');
  assert.equal(condenseSummary(['']), '');
  assert.equal(condenseSummary(['**Bugs**']), '');
});

test('formatSummaryMarkdown returns empty output for empty input', () => {
  assert.equal(formatSummaryMarkdown(''), '');
});

test('condenseSummary preserves distinct per-file observations', () => {
  const out = condenseSummary(['- `foo.ts` looks correct', '- `bar.ts` looks correct']);
  assert.equal(out.split('\n').length, 2);
});

test('condenseSummary groups repeated category headers across shards', () => {
  const out = condenseSummary([
    '**Changes**\n- A\n**Bugs**\n- B1',
    '**Changes**\n- C\n**Bugs**\n- B2',
  ]);
  const lines = out.split('\n');
  assert.equal(lines.filter((l) => l === '**Changes**').length, 1);
  assert.equal(lines.filter((l) => l === '**Bugs**').length, 1);
  assert.match(out, /\*\*Changes\*\*\n- A/);
  assert.match(out, /\*\*Changes\*\*\n- A\n- C/);
  assert.match(out, /\*\*Bugs\*\*\n- B1/);
  assert.match(out, /\*\*Bugs\*\*\n- B1\n- B2/);
  assert.doesNotMatch(out, /- C\n\*\*Bugs\*\*/);
});

test('condenseSummary groups category headers with colon variants', () => {
  const out = condenseSummary(['**Changes:**\n- A', '**Changes**:\n- B']);
  assert.equal(out, '**Changes:**\n- A\n- B');
});

test('condenseSummary keeps flat shard summaries independent from prior categories', () => {
  const out = condenseSummary(['**Changes**\n- A', '- B']);
  assert.equal(out, '**Changes**\n- A\n\n- B');
});

test('condenseSummary does not carry category state across shard summaries', () => {
  const out = condenseSummary(['**Bugs**\n- P1 found', '- Updates docs']);
  assert.equal(out, '**Bugs**\n- P1 found\n\n- Updates docs');
});

test('condenseSummary groups bold lead-in summary lines with matching headers', () => {
  const out = condenseSummary([
    '**Changes** — Two minimal changes in assigned files:\n- A',
    '**Changes**\n- B',
    '**No bugs found** — Both changes are correct.',
  ]);
  assert.equal(
    out,
    '**Changes**\nTwo minimal changes in assigned files:\n- A\n- B\n\n**No bugs found**\nBoth changes are correct.',
  );
});

test('condenseSummary groups bold lead-in summary lines with en dash separators', () => {
  const out = condenseSummary(['**Changes** – Two minimal changes in assigned files:\n- A']);
  assert.equal(out, '**Changes**\nTwo minimal changes in assigned files:\n- A');
});

test('condenseSummary suppresses no-finding shard verdicts when findings exist', () => {
  const out = condenseSummary(
    [
      [
        '**Changes**',
        '- Pins accounts at creation',
        '',
        '**Bugs**',
        '- Draft completion skips v3 agreement checks',
      ].join('\n'),
      '**Review** No bugs found in assigned files.',
      'No bugs found in the assigned files.',
    ],
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(
    out,
    '**Changes**\n- Pins accounts at creation\n\n**Bugs**\n- Draft completion skips v3 agreement checks',
  );
});

test('condenseSummary keeps no-finding shard verdicts when no findings exist', () => {
  const out = condenseSummary(['**Review** No bugs found in assigned files.']);
  assert.equal(out, '**Review** No bugs found in assigned files.');
});

test('formatSummaryMarkdown suppresses no-finding sections when findings exist', () => {
  const out = formatSummaryMarkdown(
    [
      '**Changes**',
      '- Updates account pinning',
      '',
      '**No bugs found**',
      'The assigned files look correct.',
      '',
      '**Bugs**',
      '- Draft completion skips v3 checks',
    ].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(
    out,
    '**Changes**\n- Updates account pinning\n\n**Bugs**\n- Draft completion skips v3 checks',
  );
});

test('formatSummaryMarkdown suppresses noun-form all-clear verdicts that omit "found"', () => {
  // Phrasings observed in dogfood reviews: the model writes "No blocking findings
  // in the assigned files" (no "found" verb), which the verb-only regex missed.
  const out = formatSummaryMarkdown(
    [
      '**Bugs**',
      '- Draft completion skips v3 checks',
      'No blocking findings in the assigned files.',
      'No actionable findings in these files.',
      'No actionable findings in my assigned files.',
      'No blocking or advisory findings in the assigned files.',
    ].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(out, '**Bugs**\n- Draft completion skips v3 checks');
});

test('formatSummaryMarkdown does not suppress contextual no-bug prose', () => {
  const out = formatSummaryMarkdown('- No bugs were fixed by this documentation-only change.', {
    suppressNoFindingVerdicts: true,
  });
  assert.equal(out, '- No bugs were fixed by this documentation-only change.');
});

test('formatSummaryMarkdown does not suppress no-finding phrases with contrasting content', () => {
  const out = formatSummaryMarkdown(
    [
      '- No bugs found in the auth shard, but a P1 regression in billing.',
      '**Review** No issues found in module X; config drift detected elsewhere.',
    ].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(
    out,
    [
      '- No bugs found in the auth shard, but a P1 regression in billing.',
      '**Review** No issues found in module X; config drift detected elsewhere.',
    ].join('\n'),
  );
});

test('formatSummaryMarkdown only suppresses standalone no-finding verdict lines', () => {
  const out = formatSummaryMarkdown(
    ['No bugs found in assigned files.', '- Real finding summary follows.'].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(out, '- Real finding summary follows.');
});

test('formatSummaryMarkdown preserves category headers around suppressed verdict bullets', () => {
  const out = formatSummaryMarkdown(
    ['**Bugs**', '- No bugs found in webhook dispatcher', '- Race in queue.ts'].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(out, '**Bugs**\n- Race in `queue.ts`');
});

test('formatSummaryMarkdown drops review headers left empty by no-finding verdict suppression', () => {
  const out = formatSummaryMarkdown(
    [
      '**Changes**',
      '- Updates account pinning',
      '',
      '**Review**',
      'No bugs found in assigned files.',
      '',
      '**Bugs**',
      '- Draft completion skips v3 checks',
    ].join('\n'),
    { suppressNoFindingVerdicts: true },
  );
  assert.equal(
    out,
    '**Changes**\n- Updates account pinning\n\n**Bugs**\n- Draft completion skips v3 checks',
  );
});

test('condenseSummary prunes a category header left empty by cross-shard dedup', () => {
  // Shard 2 repeats the same `- A` under **Changes**; the bullet is deduped,
  // which would otherwise leave shard 2's **Changes** header with nothing below.
  const out = condenseSummary(['**Changes**\n- A\n**Bugs**\n- B', '**Changes**\n- A']);
  assert.equal(out.split('\n').filter((l) => l === '**Changes**').length, 1);
  assert.match(out, /\*\*Changes\*\*\n- A/);
  assert.match(out, /\*\*Bugs\*\*\n- B/);
  // No trailing empty header left dangling.
  assert.doesNotMatch(out, /\*\*Changes\*\*\s*$/);
});

test('formatSummaryMarkdown formats code-like tokens in grouped summaries', () => {
  const out = formatSummaryMarkdown(
    condenseSummary([
      [
        '**Changes**',
        '- Adds integration tests for non-draft DELIVERY (JOB_STARTED) and CLEANUP (JOB_FINISHED) jobs',
        '- Fixes write-task.repository.ts to return { version } from updateStageAndTaskStatus',
        '- Uses { taskStatus, jobId } for JOB_STARTED jobs',
        '- Makes updateStageAndTaskStatus return { version: version + 1 } instead of void',
        '- Re-enables the skipped test in task-object-matches.api-spec.ts',
      ].join('\n'),
    ]),
  );
  assert.match(out, /`DELIVERY` \(`JOB_STARTED`\)/);
  assert.match(out, /`CLEANUP` \(`JOB_FINISHED`\)/);
  assert.match(out, /`write-task\.repository\.ts`/);
  assert.match(out, /`\{ version \}`/);
  assert.match(out, /`\{ taskStatus, jobId \}` for `JOB_STARTED` jobs/);
  assert.match(out, /`\{ version: version \+ 1 \}`/);
  assert.match(out, /`updateStageAndTaskStatus`/);
  assert.match(out, /`task-object-matches\.api-spec\.ts`/);
});

test('formatSummaryMarkdown does not add nested code spans inside formatted filenames', () => {
  const out = formatSummaryMarkdown('- Updates src/TASK-123.ts for JOB_STARTED');
  assert.equal(out, '- Updates `src/TASK-123.ts` for `JOB_STARTED`');
});

test('formatSummaryMarkdown formats dotted member expressions as a single code span', () => {
  const out = formatSummaryMarkdown(
    condenseSummary([
      '- Uses the version from updateOne rather than reloading updatedEvent.version',
    ]),
  );
  assert.equal(
    out,
    '- Uses the version from `updateOne` rather than reloading `updatedEvent.version`',
  );
});

test('formatSummaryMarkdown does not code-span product and protocol proper nouns', () => {
  const out = formatSummaryMarkdown(
    '- Keeps OpenAI, QuickBooks, OAuth, GitHub, TypeScript, iPhone, and macOS readable',
  );
  assert.equal(
    out,
    '- Keeps OpenAI, QuickBooks, OAuth, GitHub, TypeScript, iPhone, and macOS readable',
  );
});

test('condenseSummary dedups raw and already-formatted code-like summary lines before formatting', () => {
  const out = formatSummaryMarkdown(
    condenseSummary([
      '- Fixes write-task.repository.ts to return { version }',
      '- Fixes `write-task.repository.ts` to return `{ version }`',
    ]),
  );
  assert.equal(out, '- Fixes `write-task.repository.ts` to return `{ version }`');
});

test('formatSummaryMarkdown preserves existing links, bare URLs, and code spans', () => {
  const out = formatSummaryMarkdown(
    '- Keeps `alreadyFormatted`, https://example.com/business-events.common.service.ts, and [business-events.common.service.ts](https://example.com/path.ts) untouched while formatting updateOne',
  );
  assert.equal(
    out,
    '- Keeps `alreadyFormatted`, https://example.com/business-events.common.service.ts, and [business-events.common.service.ts](https://example.com/path.ts) untouched while formatting `updateOne`',
  );
});

test('incomplete-coverage notice groups page failures without hiding missing passes', () => {
  const sessions = reviewCoverageSessions([
    { label: 'changes-since-last-review', reason: 'failed' },
    ...Array.from({ length: 15 }, (_, index) => ({
      label: `review-interactions-page-${index + 1}`,
      reason: 'failed',
    })),
    { label: 'review-interactions', reason: 'cut off 300s after the main review' },
    { label: 'guideline-compliance', reason: 'timed out' },
    ...Array.from({ length: 26 }, (_, index) => ({
      label: `guideline-compliance-page-${index + 10}`,
      reason: 'failed',
    })),
    { label: 'finding-verification', reason: 'failed' },
    { label: 'review-shard-2', reason: PARTIAL_COVERAGE_REASON },
    { label: 'review-shard-3-retry', reason: PARTIAL_COVERAGE_REASON },
  ]);
  const notice = formatIncompleteCoverage(sessions);
  assert.ok(sessions.every(({ label }) => label !== 'changes-since-last-review'));
  assert.deepEqual(
    reviewCoverageSessions([{ label: 'changes-since-last-review', reason: 'failed' }]),
    [],
  );
  assert.match(
    notice,
    /Review interactions:\*\* cut off 300s after the main review; 15 pages incomplete/,
  );
  assert.match(notice, /Main review:\*\* cut short, partial findings included/);
  assert.match(notice, /Main review cut short\./);
  assert.equal(notice.split('\n').filter((line) => line.startsWith('- ')).length, 4);
  assert.doesNotMatch(notice, /-page-|-shard-/);
  assert.match(
    formatIncompleteCoverage([{ label: 'review-retry', reason: PARTIAL_COVERAGE_REASON }]),
    /Main review cut short\./,
  );
  for (const label of ['review', 'review-shard-2', 'review-retry', 'review-shard-3-retry'])
    assert.equal(isMainReviewLabel(label), true, label);
  for (const label of ['review-interactions', 'guideline-compliance', 'finding-verification'])
    assert.equal(isMainReviewLabel(label), false, label);
  assert.match(
    formatIncompleteCoverage([{ label: 'guideline-compliance-page-1', reason: 'failed' }]),
    /Guideline compliance:\*\* failed; 1 page incomplete/,
  );
  assert.match(notice, /Guideline compliance:\*\* timed out; 26 pages incomplete/);
  assert.match(notice, /Finding verification:\*\* failed/);
  assert.match(notice, /Candidates with incomplete verification remain in run diagnostics/);
  assert.equal(formatIncompleteCoverage([]), '');
});

test('a cut-off main review names the pages and files it left unreviewed', () => {
  const reason = describeMainCoverageGap(2, 3, [
    { path: 'a.ts', hunks: 1, totalHunks: 2 },
    { path: 'b.ts', hunks: 1, totalHunks: 1 },
  ]);
  assert.equal(
    reason,
    '2 of 3 pages cut off, timed out or empty; not fully reviewed: `a.ts` (1 of 2 hunks), `b.ts`',
  );
  assert.match(
    formatIncompleteCoverage([{ label: 'review', reason }]),
    /Main review cut short\.\n\n- \*\*Main review:\*\* 2 of 3 pages cut off, .*`b\.ts`\.\n/,
  );
});

test('coverage errors collapse to a short reason without leaking provider text', () => {
  assert.equal(
    describeIncompleteReason(new Error('aborted-after-grace (300s)')),
    'cut off 300s after the main review',
  );
  assert.equal(
    describeIncompleteReason(new Error('abandoned-after-grace')),
    'cut off after the main review',
  );
  assert.equal(describeIncompleteReason(new Error('review-interactions timed out')), 'timed out');
  assert.equal(
    describeIncompleteReason(new Error('opencode x prompt did not finish within 600s')),
    'timed out',
  );
  assert.equal(
    describeIncompleteReason(new Error('exited 9: https://secret.example/token=abc')),
    'failed',
  );
  assert.equal(describeIncompleteReason(undefined), 'failed');
});
