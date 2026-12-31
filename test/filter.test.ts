import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  anchorFindings,
  applyFindingVerdicts,
  checkDescriptionVerdict,
  allegesPrStatement,
  citesPrStatementRule,
  filterFindings,
  splitForVerification,
  filterReviewNoise,
  collapseRepeatedFindings,
  isUnresolvedFinding,
  mergeVerdictsByLocation,
  dedupeFindings,
  demoteLowConfidenceBlockingFindings,
  isNoiseFile,
  isPrCleanAfterRun,
  openFindingThreadIds,
  recheckReasons,
  resolveFindingAnchors,
  selectFindingIndexes,
  shouldPostReviewComment,
  suppressPreviouslyReported,
  threadsLeftOpen,
  unchangedLines,
  routeFinding,
  capTestConvention,
  newFindingCount,
  autoResolvableThreadIds,
  bodyFindingMarker,
  coveredFilesMarker,
} from '../src/shared/filter.ts';
import type { PriorFindingRef } from '../src/shared/filter.ts';
import { formatFindingCommentBody } from '../src/shared/github.ts';
import type { Finding } from '../src/shared/types.ts';

function diff(addable: Map<string, Set<number>>, hasHeadSha = true) {
  return { addable, unchanged: new Map(), stacked: false, hasHeadSha };
}

function finding(overrides: Partial<Finding>): Finding {
  return {
    path: 'src/example.ts',
    line: 10,
    severity: 'P2',
    title: 'Example finding',
    body: 'Example body',
    ...overrides,
  };
}

describe('demoteLowConfidenceBlockingFindings', () => {
  it('demotes low-confidence P0/P1/P2 findings to P3', () => {
    const { findings, demotedCount } = demoteLowConfidenceBlockingFindings([
      finding({ severity: 'P0', confidence: 'low' }),
      finding({ severity: 'P1', confidence: 'low' }),
      finding({ severity: 'P2', confidence: 'low' }),
    ]);

    assert.equal(demotedCount, 3);
    assert.deepEqual(
      findings.map((f) => f.severity),
      ['P3', 'P3', 'P3'],
    );
  });

  it('keeps high/medium confidence blocking findings unchanged', () => {
    const input = [
      finding({ severity: 'P0', confidence: 'high' }),
      finding({ severity: 'P1', confidence: 'medium' }),
    ];
    const { findings, demotedCount } = demoteLowConfidenceBlockingFindings(input);

    assert.equal(demotedCount, 0);
    assert.deepEqual(findings, input);
  });

  it('does not demote findings without a confidence field', () => {
    const input = [finding({ severity: 'P0' })];
    const { findings, demotedCount } = demoteLowConfidenceBlockingFindings(input);

    assert.equal(demotedCount, 0);
    assert.equal(findings[0].severity, 'P0');
  });

  it('leaves low-confidence advisory findings (P3/nit) unchanged', () => {
    const input = [
      finding({ severity: 'P3', confidence: 'low' }),
      finding({ severity: 'nit', confidence: 'low' }),
    ];
    const { findings, demotedCount } = demoteLowConfidenceBlockingFindings(input);

    assert.equal(demotedCount, 0);
    assert.deepEqual(findings, input);
  });
});

describe('isNoiseFile', () => {
  it('still filters lockfiles', () => {
    assert.equal(isNoiseFile('package-lock.json'), true);
    assert.equal(isNoiseFile('src/app.ts'), false);
  });
});

describe('dedupeFindings', () => {
  it('keeps the first finding on a path:line collision', () => {
    const main = [finding({ line: 5, title: 'Stale cache entry from main' })];
    const compliance = [
      finding({ line: 5, title: 'Stale cache entry from compliance' }),
      finding({ line: 9, title: 'unique compliance finding' }),
    ];

    const merged = dedupeFindings(main, compliance);

    assert.deepEqual(
      merged.map((f) => f.title),
      ['Stale cache entry from main', 'unique compliance finding'],
    );
  });

  it('does not collide findings in different files', () => {
    const merged = dedupeFindings(
      [finding({ path: 'a.ts', line: 5 })],
      [finding({ path: 'b.ts', line: 5 })],
    );

    assert.equal(merged.length, 2);
  });

  it('keeps the more severe finding on a collision regardless of input order', () => {
    const main = [finding({ line: 5, severity: 'P3', title: 'Stale cache entry from main' })];
    const compliance = [
      finding({ line: 5, severity: 'P2', title: 'Stale cache entry from compliance' }),
    ];

    const merged = dedupeFindings(main, compliance);

    assert.deepEqual(
      merged.map((f) => f.title),
      ['Stale cache entry from compliance'],
    );
  });

  it('breaks severity ties by confidence', () => {
    const main = [
      finding({ line: 5, severity: 'P2', confidence: 'low', title: 'Stale cache entry from main' }),
    ];
    const compliance = [
      finding({
        line: 5,
        severity: 'P2',
        confidence: 'high',
        title: 'Stale cache entry from compliance',
      }),
    ];

    const merged = dedupeFindings(main, compliance);

    assert.deepEqual(
      merged.map((f) => f.title),
      ['Stale cache entry from compliance'],
    );
  });

  it('keeps the earlier list on a full tie and preserves first-seen position', () => {
    const main = [
      finding({
        line: 5,
        severity: 'P2',
        confidence: 'high',
        title: 'Stale cache entry from main',
      }),
      finding({ line: 9, severity: 'P3', title: 'main only' }),
    ];
    const compliance = [
      finding({
        line: 5,
        severity: 'P2',
        confidence: 'high',
        title: 'Stale cache entry from compliance',
      }),
    ];

    const merged = dedupeFindings(main, compliance);

    assert.deepEqual(
      merged.map((f) => f.title),
      ['Stale cache entry from main', 'main only'],
    );
  });

  it('keeps two different defects on one line, but merges two wordings of one defect', () => {
    const merged = (a: Partial<Finding>, b: Partial<Finding>) =>
      dedupeFindings([finding({ severity: 'P1', ...a })], [finding(b)]).length === 1;

    assert.equal(
      merged(
        { title: 'Refund uses the pre-tax subtotal', body: 'The customer is refunded too little.' },
        { title: 'Webhook retry sends a second refund', body: 'No idempotency key is passed.' },
      ),
      false,
    );
    // Similar titles.
    assert.equal(
      merged(
        { title: '`drain` infinite-loops when one item remains' },
        { title: '`drain` infinite-loops on odd-length arrays' },
      ),
      true,
    );
    // Titles share one word; each body names what the other title is about.
    const loop = {
      title: '`drain` never terminates on odd-length arrays',
      body: '`width` returns 0 once one item remains, so the loop pushes empty batches.',
    };
    assert.equal(
      merged(loop, {
        title: '`width` returns 0 when one item remains',
        body: 'On odd-length arrays `drain` then loops and never terminates.',
      }),
      true,
    );
    // Only one side names the other's subject: two defects in one function.
    assert.equal(
      merged(loop, {
        title: '`drain` mutates its input argument',
        body: 'Callers reuse those arrays and never expect a change.',
      }),
      false,
    );
    // One shared word is not enough, nor is a word found inside another.
    assert.equal(merged({ title: 'File read' }, { title: 'Profile read' }), false);
    assert.equal(merged({ title: 'Lock race' }, { title: 'Block trace' }), false);
    assert.equal(merged({ title: 'Loop hangs' }, { title: 'Loops hang' }), true);
    // Equal titles with no comparable word would share one verdict, so they still merge.
    assert.equal(merged({ title: 'Bug' }, { title: 'Bug' }), true);
  });
});

describe('dedupeFindings with file-level (line 0) anchors', () => {
  it('keeps two DIFFERENT file-level findings on the same file', () => {
    const merged = dedupeFindings(
      [finding({ line: 0, title: 'Missing provider options wiring in subagent runner' })],
      [finding({ line: 0, title: 'Duplicate groups beyond cap are unretrievable' })],
    );

    assert.equal(merged.length, 2);
  });

  it('does not merge short missing-* file-level findings only because they share one word', () => {
    const merged = dedupeFindings(
      [finding({ line: 0, title: 'Missing provider options wiring' })],
      [finding({ line: 0, title: 'Missing validation coverage' })],
    );

    assert.equal(merged.length, 2);
  });

  it('dedupes file-level findings describing the same issue, keeping the stronger', () => {
    const merged = dedupeFindings(
      [
        finding({
          line: 0,
          severity: 'P2',
          title: 'Provider options not wired into subagent runner',
        }),
      ],
      [
        finding({
          line: 0,
          severity: 'P1',
          title: 'Subagent runner provider options wiring missing',
        }),
      ],
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].severity, 'P1');
  });

  it('never collides a file-level finding with a line-anchored one', () => {
    const merged = dedupeFindings(
      [finding({ line: 0, title: 'Same words here' })],
      [finding({ line: 12, title: 'Same words here' })],
    );

    assert.equal(merged.length, 2);
  });
});

describe('selectFindingIndexes', () => {
  it('selects blocking findings most-severe-first with original indexes', () => {
    const findings = [
      finding({ severity: 'P3' }),
      finding({ severity: 'P2' }),
      finding({ severity: 'nit' }),
      finding({ severity: 'P0' }),
      finding({ severity: 'P1' }),
    ];

    assert.deepEqual(selectFindingIndexes(findings), [3, 4, 1, 0, 2]);
  });

  it('includes advisory findings after equally severe blockers', () => {
    const findings = [
      finding({ severity: 'P2' }),
      finding({ severity: 'P2' }),
      finding({ severity: 'P3' }),
    ];

    assert.deepEqual(selectFindingIndexes(findings), [0, 1, 2]);
    assert.deepEqual(selectFindingIndexes([finding({ severity: 'P3' })]), [0]);
  });
});

describe('applyFindingVerdicts', () => {
  // Non-blocking findings interleaved with blocking ones is the case most
  // likely to break the verdict-position -> finding-index translation.
  const findings = [
    finding({ severity: 'P3', title: 'advisory survives untouched' }),
    finding({ severity: 'P2', title: 'refute me' }),
    finding({ severity: 'nit', title: 'nit survives untouched' }),
    finding({ severity: 'P2', title: 'uncertain me' }),
    finding({ severity: 'P2', title: 'confirm me' }),
  ];
  const selected = selectFindingIndexes(findings);

  it('maps verdict positions back to the right findings', () => {
    const {
      findings: result,
      dropped,
      demoted,
    } = applyFindingVerdicts(findings, selected, [
      { index: 0, verdict: 'refuted', reason: 'guarded' },
      { index: 1, verdict: 'uncertain' },
      { index: 2, verdict: 'confirmed' },
      { index: 3, verdict: 'confirmed' },
      { index: 4, verdict: 'confirmed' },
    ]);

    assert.deepEqual(
      dropped.map(({ finding: f }) => f.title),
      ['refute me'],
    );
    assert.deepEqual(
      demoted.map(({ finding: f }) => f.title),
      ['uncertain me'],
    );
    assert.deepEqual(
      result.map((f) => `${f.title}:${f.severity}`),
      [
        'advisory survives untouched:P3',
        'nit survives untouched:nit',
        'Unverified concern: uncertain me:P3',
        'confirm me:P2',
      ],
    );
  });

  it('reports which pass refuted without changing the applied result', () => {
    const verdicts = [
      { index: 0, verdict: 'refuted' as const, reason: 'guarded' },
      { index: 1, verdict: 'uncertain' as const },
      { index: 2, verdict: 'confirmed' as const },
    ];
    const plain = applyFindingVerdicts(findings, selected, verdicts);
    const tagged = applyFindingVerdicts(
      findings,
      selected,
      verdicts.map((verdict) => ({ ...verdict, refutedBy: 'tools' as const })),
    );
    assert.deepEqual(tagged.findings, plain.findings);
    assert.deepEqual(tagged.demoted, plain.demoted);
    assert.deepEqual(tagged.dropped, [
      { finding: findings[1], reason: 'guarded', refutedBy: 'tools' },
    ]);
  });

  it('withholds a refuted P0 or P1 with the reason, and still drops lower severities', () => {
    const proposed = (['P0', 'P1', 'P2', 'P3'] as const).map((severity) =>
      finding({ severity, title: severity }),
    );
    const verdicts = proposed.map((_, index) => ({
      index,
      verdict: 'refuted' as const,
      reason: 'Only rewrites a string.',
    }));
    for (const { findings: result, dropped, demoted } of [
      applyFindingVerdicts(proposed, [0, 1, 2, 3], verdicts),
      mergeVerdictsByLocation(proposed, proposed, verdicts),
    ]) {
      assert.deepEqual(
        dropped.map(({ finding: f }) => f.title),
        ['P2', 'P3'],
      );
      assert.equal(demoted.length, 2);
      assert.deepEqual(
        result.map((f) => [f.title, f.severity, f.verificationUncertain]),
        [
          ['Unverified concern: P0', 'P3', true],
          ['Unverified concern: P1', 'P3', true],
        ],
      );
      assert.match(result[0].body, /disputed this P0.*Only rewrites a string\./);
      // Withheld as P3, so a second refutation drops it.
      const again = verdicts.slice(0, 2);
      assert.deepEqual(applyFindingVerdicts(result, [0, 1], again).findings, []);
      assert.deepEqual(mergeVerdictsByLocation(result, result, again).findings, []);
    }
  });

  it('labels uncertain advisories without upgrading nits or retaining high confidence', () => {
    const proposed = [
      finding({ severity: 'P3', confidence: 'high', title: 'p3', body: 'Definitely broken.' }),
      finding({ severity: 'nit', confidence: 'high', title: 'nit' }),
    ];
    const verdicts = [
      { index: 0, verdict: 'uncertain' as const, reason: 'Caller unavailable.' },
      { index: 1, verdict: 'uncertain' as const },
    ];
    for (const { findings: result, dropped } of [
      applyFindingVerdicts(proposed, [0, 1], verdicts),
      mergeVerdictsByLocation(proposed, proposed, verdicts),
    ]) {
      assert.deepEqual(dropped, []);
      assert.deepEqual(
        result.map((f) => [f.severity, f.kind, f.confidence]),
        [
          ['P3', 'investigate', 'low'],
          ['nit', 'investigate', 'low'],
        ],
      );
      assert.match(result[0].title, /^Unverified concern:/);
      assert.match(result[0].body, /Verification inconclusive/);
      assert.equal(result[0].verificationUnavailable, undefined);
      assert.match(result[0].body, /Caller unavailable/);
      assert.match(result[0].body, /> Definitely broken/);
    }
  });

  it('promotes verified hypotheses only with a grounded replacement at the original location', () => {
    const candidate = finding({
      kind: 'investigate',
      confidence: 'low',
      severity: 'P3',
      id: 'candidate',
    });
    const confirmed = {
      ...candidate,
      kind: 'bug' as const,
      confidence: 'high' as const,
      severity: 'P1' as const,
      path: 'cannot-relocate.ts',
      line: 999,
      body: 'A demonstrated trigger loses jobs.',
      evidence: 'return jobs.slice(0, 100);',
    };
    for (const replacement of [
      confirmed,
      undefined,
      { ...confirmed, kind: 'investigate' as const },
      { ...confirmed, evidence: '' },
    ]) {
      const verdicts = [
        {
          index: 0,
          verdict: 'confirmed' as const,
          reason: '201 submitted jobs become 100.',
          finding: replacement,
        },
      ];
      for (const result of [
        applyFindingVerdicts([candidate], [0], verdicts),
        mergeVerdictsByLocation([candidate], [candidate], verdicts),
      ]) {
        const promoted = replacement === confirmed;
        assert.equal(isUnresolvedFinding(result.findings[0]), !promoted);
        const routed = anchorFindings(
          result.findings,
          diff(new Map([[candidate.path, new Set([candidate.line])]])),
        );
        assert.equal(routed.inline.length, promoted ? 1 : 0);
        if (promoted) {
          assert.equal(result.findings[0].severity, 'P1');
          assert.equal(result.findings[0].body, verdicts[0].reason);
          assert.equal(result.findings[0].path, candidate.path);
          assert.equal(result.findings[0].line, candidate.line);
          assert.equal(result.findings[0].id, candidate.id);
        }
      }
    }
  });

  it('lets the verifier raise only a confirmed P2 or P3 defect, with a stated impact', () => {
    const target = finding({ severity: 'P2', kind: 'bug' });
    const raise = {
      index: 0,
      verdict: 'confirmed' as const,
      reason: 'Refunds the wrong amount.',
      severity: 'P0' as const,
    };
    const severityOf = (f: typeof target, verdict: Parameters<typeof applyFindingVerdicts>[2][0]) =>
      [applyFindingVerdicts([f], [0], [verdict]), mergeVerdictsByLocation([f], [f], [verdict])].map(
        (result) => result.findings[0].severity,
      );

    assert.deepEqual(severityOf(target, raise), ['P0', 'P0']);
    // The higher rating must say why; the finder's text only argues for a P2.
    const { body } = applyFindingVerdicts([target], [0], [raise]).findings[0];
    assert.ok(body.startsWith(target.body) && body.includes(raise.reason));
    for (const [f, verdict, expected] of [
      [target, { ...raise, severity: 'P3' as const }, 'P2'],
      [target, { ...raise, reason: ' ' }, 'P2'],
      [target, { ...raise, description: '' }, 'P2'],
      [{ ...target, kind: 'maintainability' as const }, raise, 'P2'],
      [{ ...target, severity: 'P3' as const }, raise, 'P0'],
      [{ ...target, severity: 'P3' as const }, { ...raise, severity: 'P2' as const }, 'P3'],
      [{ ...target, severity: 'P3' as const, kind: 'performance' as const }, raise, 'P3'],
      [{ ...target, severity: 'nit' as const }, raise, 'nit'],
      [{ ...target, severity: 'P1' as const }, raise, 'P1'],
    ] as const)
      assert.deepEqual(severityOf(f, verdict), [expected, expected]);
  });

  it('retains missing verdicts as unverified advisories', () => {
    const {
      findings: result,
      dropped,
      demoted,
    } = applyFindingVerdicts(findings, selected, [{ index: 0, verdict: 'refuted' }]);

    assert.equal(dropped.length, 1);
    assert.equal(demoted.length, 4);
    assert.equal(result.length, findings.length - 1);
    for (const f of result) {
      assert.equal(f.verificationUncertain, true);
      assert.equal(f.verificationUnavailable, true);
      assert.match(f.body, /Verification not completed/);
      assert.equal(f.confidence, 'low');
      assert.match(f.body, /Finding verification did not complete\./);
    }
    assert.equal(result.find((f) => f.title.includes('nit survives'))?.severity, 'nit');
    assert.equal(applyFindingVerdicts(findings, selected, []).demoted.length, findings.length);
    const [failed] = applyFindingVerdicts(
      [finding({ severity: 'P1' })],
      [0],
      [
        {
          index: 0,
          verdict: 'uncertain',
          unavailable: true,
          reason: 'exited 1: {"user_id":"org_x"}',
        },
      ],
    ).findings;
    assert.doesNotMatch(failed.body, /org_x/);

    // An unchecked P0-P2 claim stays a question in the review body, never an inline thread.
    const unchecked = filterFindings(applyFindingVerdicts(findings, selected, []).findings, {
      minSeverity: 'nit',
      maxFindings: 0,
    });
    const routed = anchorFindings(unchecked, diff(new Map([['src/example.ts', new Set([10])]])));
    assert.equal(routed.inline.length, 0);
    assert.equal(routed.withheld.length, findings.length);
  });
});

describe('recheckReasons', () => {
  it('counts each re-checked finding by its own verdict, an unbacked confirmation, or none', () => {
    assert.equal(
      recheckReasons(['uncertain', 'refuted', 'confirmed', undefined, 'uncertain']),
      'uncertain 2, refuted 1, unbacked confirmation 1, no verdict 1',
    );
    assert.equal(recheckReasons([]), '');
  });
});

describe('mergeVerdictsByLocation (TASK-079/080)', () => {
  // Verdicts re-attach to the (possibly larger) final list by location;
  // blocking stragglers pass through unverified and are counted.
  const targets = [
    finding({ path: 'a.ts', line: 1, severity: 'P2', title: 'refute me' }),
    finding({ path: 'b.ts', line: 2, severity: 'P2', title: 'uncertain me' }),
    finding({ path: 'c.ts', line: 3, severity: 'P2', title: 'confirm me' }),
  ];
  const straggler = finding({ path: 'late.ts', line: 9, severity: 'P1', title: 'late blocking' });
  const lateAdvisory = finding({
    path: 'late.ts',
    line: 10,
    severity: 'P3',
    title: 'late advisory',
  });
  const finalFindings = [targets[0], targets[1], targets[2], straggler, lateAdvisory];

  it('re-attaches verdicts by location and counts all late findings as unverified', () => {
    const { findings, dropped, demoted, lateUnverified } = mergeVerdictsByLocation(
      finalFindings,
      targets,
      [
        { index: 0, verdict: 'refuted', reason: 'guarded' },
        { index: 1, verdict: 'uncertain' },
        { index: 2, verdict: 'confirmed' },
      ],
    );

    assert.deepEqual(
      dropped.map(({ finding: f }) => f.title),
      ['refute me'],
    );
    assert.deepEqual(
      demoted.map(({ finding: f }) => f.title),
      ['uncertain me'],
    );
    assert.deepEqual(
      findings.map((f) => `${f.title}:${f.severity}`),
      [
        'Unverified concern: uncertain me:P3',
        'confirm me:P2',
        'late blocking:P1',
        'late advisory:P3',
      ],
    );
    assert.deepEqual(
      lateUnverified.map((f) => f.title),
      ['late blocking', 'late advisory'],
    );
  });

  it('never applies a verdict to a finding the verifier did not judge', () => {
    // Two shapes of the same hazard: dedupe keeps distinct file-level (line 0)
    // findings on one file, and a stronger LATE finding can replace the
    // verified one at the same nonzero line. The title joins the key, so both
    // stay unjudged and count as late instead of inheriting the verdict.
    const targetZero = finding({ path: 'app.ts', line: 0, severity: 'P2', title: 'wiring gap' });
    const twinZero = finding({ path: 'app.ts', line: 0, severity: 'P1', title: 'cap unreachable' });
    const { findings, dropped, lateUnverified } = mergeVerdictsByLocation(
      [targetZero, twinZero],
      [targetZero],
      [{ index: 0, verdict: 'refuted' }],
    );

    assert.deepEqual(
      dropped.map(({ finding: f }) => f.title),
      ['wiring gap'],
    );
    assert.deepEqual(
      findings.map((f) => f.title),
      ['cap unreachable'],
    );
    assert.deepEqual(
      lateUnverified.map((f) => f.title),
      ['cap unreachable'],
    );

    // Same-line replacement: the late stronger finding at refuted a.ts:1 has a
    // different title, so the old verdict must not drop it.
    const replacement = finding({ path: 'a.ts', line: 1, severity: 'P0', title: 'worse bug' });
    const replaced = mergeVerdictsByLocation([replacement], targets, [
      { index: 0, verdict: 'refuted' },
    ]);
    assert.deepEqual(
      replaced.findings.map((f) => f.title),
      ['worse bug'],
    );
    assert.deepEqual(
      replaced.lateUnverified.map((f) => f.title),
      ['worse bug'],
    );
  });

  it('never lets delimiter-bearing fields forge another finding identity', () => {
    // "a:1" + line 2 + "x" must not collide with "a" + line 1 + "2:x".
    const target = finding({ path: 'a:1', line: 2, severity: 'P1', title: 'x' });
    const lookalike = finding({ path: 'a', line: 1, severity: 'P1', title: '2:x' });
    const { findings, lateUnverified } = mergeVerdictsByLocation(
      [lookalike],
      [target],
      [{ index: 0, verdict: 'refuted' }],
    );
    assert.deepEqual(
      findings.map((f) => f.title),
      ['2:x'],
    );
    assert.deepEqual(
      lateUnverified.map((f) => f.title),
      ['2:x'],
    );
  });

  it('marks missing snapshot verdicts unverified while leaving late findings for follow-up', () => {
    const { findings, lateUnverified } = mergeVerdictsByLocation(finalFindings, targets, [
      { index: 0, verdict: 'refuted' },
    ]);
    assert.equal(findings.length, finalFindings.length - 1);
    assert.ok(findings.slice(0, 2).every((f) => f.verificationUncertain && f.confidence === 'low'));
    assert.ok(lateUnverified.every((f) => !f.verificationUncertain));
    assert.deepEqual(
      lateUnverified.map((f) => f.title),
      ['late blocking', 'late advisory'],
    );
  });
});

describe('suppressPreviouslyReported', () => {
  const thread = {
    path: 'src/example.ts',
    line: 10,
    body: '**P2 (bug, high)** — Refund amount uses pre-tax subtotal\n\nDetails about the subtotal bug.',
  };

  it('suppresses a re-detected finding at the same location with matching title words', () => {
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 11, title: 'Refund amount uses pre-tax subtotal' })],
      [thread],
    );

    assert.equal(suppressedCount, 1);
    assert.equal(findings.length, 0);
    // A grouped jbot thread also covers its other sites in this PR's files, never a P1 there.
    const grouped = { ...thread, sites: [{ path: 'src/b.ts', line: 20 }] };
    const site = finding({
      path: 'src/b.ts',
      line: 20,
      title: 'Refund amount uses pre-tax subtotal',
    });
    const prFiles = new Map([['src/b.ts', new Set([20])]]);
    assert.deepEqual(suppressPreviouslyReported([site], [grouped], prFiles).findings, []);
    const blocking = { ...site, severity: 'P1' as const };
    assert.deepEqual(suppressPreviouslyReported([blocking], [grouped], prFiles).findings, [
      blocking,
    ]);
    assert.deepEqual(suppressPreviouslyReported([site], [grouped], new Map()).findings, [site]);
    // A decline covers the primary thread's own lines only, never its grouped sites.
    const declined = { ...grouped, isResolved: true, declined: true };
    assert.deepEqual(suppressPreviouslyReported([site], [declined], prFiles).findings, [site]);
    // Prose in a thread body is never read as sites.
    const prose = { ...thread, body: `${thread.body}\n\nSame issue at: \`src/b.ts:20\`.` };
    assert.deepEqual(suppressPreviouslyReported([site], [prose], prFiles).findings, [site]);
  });

  it('keeps a different issue near the same lines', () => {
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 11, title: 'Unhandled rejection when webhook delivery times out' })],
      [thread],
    );

    assert.equal(suppressedCount, 0);
    assert.equal(findings.length, 1);
  });

  it('keeps a similar issue outside the line tolerance', () => {
    const { findings } = suppressPreviouslyReported(
      [finding({ line: 20, title: 'Refund amount uses pre-tax subtotal' })],
      [thread],
    );

    assert.equal(findings.length, 1);
  });

  it('keeps findings in other files', () => {
    const { findings } = suppressPreviouslyReported(
      [finding({ path: 'src/other.ts', line: 10, title: 'Refund amount uses pre-tax subtotal' })],
      [thread],
    );

    assert.equal(findings.length, 1);
  });

  it('matches file-level findings only against file-level threads', () => {
    const fileLevelThread = { path: 'src/example.ts', body: 'Missing provider options wiring' };
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [
        finding({ line: 0, title: 'Missing provider options wiring' }),
        finding({ line: 0, title: 'Refund amount uses pre-tax subtotal' }),
      ],
      [fileLevelThread, thread],
    );

    assert.equal(suppressedCount, 1);
    assert.deepEqual(
      findings.map((f) => f.title),
      ['Refund amount uses pre-tax subtotal'],
    );
  });

  it('matches a changed-file anchor miss against its prior file-level thread', () => {
    const fileLevelThread = { path: 'src/example.ts', body: 'Missing provider options wiring' };
    const addable = new Map([['src/example.ts', new Set([5])]]);
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 99, title: 'Missing provider options wiring' })],
      [fileLevelThread],
      addable,
    );

    assert.equal(suppressedCount, 1);
    assert.equal(findings.length, 0);
  });

  it('does not treat a valid inline anchor as a file-level fallback', () => {
    const fileLevelThread = { path: 'src/example.ts', body: 'Missing provider options wiring' };
    const addable = new Map([['src/example.ts', new Set([5])]]);
    const { findings } = suppressPreviouslyReported(
      [finding({ line: 5, title: 'Missing provider options wiring' })],
      [fileLevelThread],
      addable,
    );

    assert.equal(findings.length, 1);
  });

  it('never suppresses when a title has no significant words to compare', () => {
    const { findings } = suppressPreviouslyReported(
      [finding({ line: 10, title: 'fix it' })],
      [thread],
    );

    assert.equal(findings.length, 1);
  });

  it('suppresses matching non-Latin titles when the prior thread body contains the same words', () => {
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 10, title: 'Ошибка обработки платежа' })],
      [
        {
          path: 'src/example.ts',
          line: 10,
          body: '**P2** — Ошибка обработки платежа при повторе',
        },
      ],
    );

    assert.equal(suppressedCount, 1);
    assert.equal(findings.length, 0);
  });

  it('is a no-op without prior threads', () => {
    const input = [finding({})];
    const { findings, suppressedCount } = suppressPreviouslyReported(input, []);

    assert.equal(suppressedCount, 0);
    assert.equal(findings, input);
  });

  it('never suppresses against a RESOLVED thread: a re-detection is a regression signal', () => {
    const resolvedThread = { ...thread, isResolved: true };
    const { findings, suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 11, title: 'Refund amount uses pre-tax subtotal' })],
      [resolvedThread],
    );

    assert.equal(suppressedCount, 0);
    assert.equal(findings.length, 1);
  });

  it('keeps P0, P1 and security findings an open lower-rated thread would hide', () => {
    const title = 'Refund amount uses pre-tax subtotal';
    const survives = (found: Partial<Finding>, posted: Partial<Finding>) =>
      suppressPreviouslyReported(
        [finding({ line: 11, title, ...found })],
        [
          {
            path: thread.path,
            line: 10,
            body: formatFindingCommentBody(finding({ title, ...posted })),
          },
        ],
      ).findings.length === 1;

    assert.equal(survives({ severity: 'P0' }, { severity: 'P1' }), true);
    assert.equal(survives({ severity: 'P1' }, { severity: 'P2', kind: 'bug' }), true);
    assert.equal(survives({ kind: 'security' }, { severity: 'P3', confidence: 'high' }), true);
    assert.equal(survives({ severity: 'P1' }, { severity: 'P1' }), false);
    assert.equal(survives({ severity: 'P1' }, { severity: 'P2', kind: 'security' }), false);
    assert.equal(survives({ severity: 'P2' }, { severity: 'P3' }), false);
  });

  it('drops only the open threads this run resolves as addressed', () => {
    const threads = [
      { id: 'open' },
      { id: 'fixed' },
      { id: 'grouped', sites: [{ path: 'src/b.ts', line: 20 }] },
      { id: 'declined', isResolved: true },
    ];
    assert.deepEqual(
      threadsLeftOpen(threads, [{ id: 'fixed' }, { id: 'grouped' }, { id: 'declined' }]).map(
        ({ id }) => id,
      ),
      ['open', 'grouped', 'declined'],
    );
  });

  it('suppresses against a resolved thread a human declined', () => {
    const { suppressedCount } = suppressPreviouslyReported(
      [finding({ line: 11, title: 'Refund amount uses pre-tax subtotal' })],
      [{ ...thread, isResolved: true, declined: true }],
    );

    assert.equal(suppressedCount, 1);
  });
});

describe('filterReviewNoise', () => {
  const noise = (findings: Finding[]) => filterReviewNoise(findings);

  it('suppresses a P2-or-lower finding declined near the same lines, until those lines change', () => {
    const thread = {
      path: 'src/example.ts',
      line: 12,
      body: '**P2 · maintainability** — Wrap the repository write\n\nTS-13 requires it.',
      isResolved: true,
      declined: true,
    };
    const byRule = finding({ title: 'Unscoped write (TS-13)' });
    const byTitle = finding({ title: 'Wrap the repository write' });
    const kept = [
      finding({ title: 'Different issue (INV-1)' }),
      finding({ title: 'Missing in-transaction recheck (TS-13)' }),
      finding({ title: 'Wrap the repository write (CWE-89)' }),
      finding({ line: 40, title: 'Unscoped write (TS-13)' }),
      finding({ severity: 'P1', title: 'Unscoped write (TS-13)' }),
      finding({ kind: 'security', title: 'Wrap the repository write' }),
    ];
    const suppress = (thread: PriorFindingRef, list: Finding[]) =>
      suppressPreviouslyReported(list, [thread]).findings;
    assert.deepEqual(suppress(thread, [byRule, byTitle, ...kept]), kept);
    // Loose overlap with the thread body is not the same claim.
    const loose = finding({ title: 'Repository requires wrapping' });
    assert.deepEqual(suppress(thread, [loose]), [loose]);
    for (const changed of [
      { ...thread, outdated: true },
      { ...thread, declined: false },
    ])
      assert.deepEqual(suppress(changed, [byRule]), [byRule]);
  });

  it('drops non-security findings on design notes and plans', () => {
    const paths = ['docs/x-design-note.md', 'docs/a/plans/p.md', 'ROLLOUT-plan.md'];
    const { findings, dropped } = noise([
      ...paths.map((path) => finding({ path, title: path })),
      finding({ path: paths[1], kind: 'security', title: 'committed credential' }),
      finding({ title: 'own code' }),
    ]);
    assert.deepEqual(
      findings.map((f) => f.title),
      ['committed credential', 'own code'],
    );
    assert.equal(dropped.length, 3);
  });

  it('sends a self-declared unverified finding to verification as a hypothesis', () => {
    const [self, prose, body, defect, security] = noise([
      finding({ title: 'Unverified: retry may double-post' }),
      finding({ kind: 'security', title: 'Webhook signature is not verified' }),
      finding({ title: 'Retry double-posts', body: 'Rules out the unverified hypothesis.' }),
      // A title that names an unverified input is a defect, not a label.
      finding({ title: 'Unverified redirect parameter enables open redirect' }),
      finding({ kind: 'security', title: 'Unverified: webhook signature permits forgery' }),
    ]).findings;
    assert.equal(isUnresolvedFinding(self), true);
    assert.deepEqual([prose, body, defect, security].map(isUnresolvedFinding), [
      false,
      false,
      false,
      false,
    ]);
    const [labeled] = noise([
      finding({ title: 'Retry double-posts (verification not completed)' }),
    ]).findings;
    assert.equal(isUnresolvedFinding(labeled), true);
  });

  it('rates a TS-6 test-style finding nit unless it shows the case passes with the line reverted', () => {
    const [helper, reverted, matcher, matcherWithHelper, ineffective, bug, mixed] = noise([
      finding({
        path: 'src/a.spec.ts',
        title: 'Use `createTestOrder` instead of inline test data (TS-6)',
      }),
      finding({
        path: 'src/a.spec.ts',
        title: 'Clean up in `afterAll` (TS-6)',
        body: 'The case still passes with the guard removed.',
      }),
      // Matcher shape can hide a test passing for the wrong reason: never clamped.
      finding({
        path: 'src/a.spec.ts',
        title: '`expect(result?.id).toBeDefined()` cannot fail (TS-6.6)',
        body: 'It still passes when the authorization guard is removed.',
      }),
      finding({
        path: 'src/a.spec.ts',
        title: 'Use `createTestUser` and assert with `toBeDefined` (TS-6.6)',
      }),
      // A helper that hides the case under test is a coverage gap, not style.
      finding({
        path: 'src/a.spec.ts',
        kind: 'maintainability',
        title: '`createTestUser` builds an admin (TS-6.6)',
        body: 'The authorization test never exercises the restricted role.',
      }),
      finding({
        path: 'src/a.spec.ts',
        kind: 'bug',
        title: '`afterAll` deletes the shared tenant (TS-6)',
      }),
      finding({
        path: 'src/b.spec.ts',
        title: 'No case fails when the guard is reverted; use `createTestOrder` (TS-6.3)',
      }),
    ]).findings;
    assert.deepEqual(
      [helper, reverted, matcher, matcherWithHelper, ineffective, bug, mixed].map(
        (f) => f.severity,
      ),
      ['nit', 'P2', 'P2', 'P2', 'P2', 'P2', 'P2'],
    );
    // Verification can promote a hypothesis to a rated finding; the cap applies again.
    assert.equal(
      capTestConvention({ ...helper, severity: 'P2', kind: 'maintainability' }).severity,
      'nit',
    );
    assert.equal(capTestConvention(matcher).severity, 'P2');
    // Any coverage claim keeps severity, however it is phrased.
    const claim = finding({
      kind: 'maintainability',
      title: 'Use `createTestOrder` instead of inline test data (TS-6)',
      body: 'As written the case may pass without catching its regression.',
    });
    assert.equal(capTestConvention(claim).severity, 'P2');
  });

  it('collapses one rule and title across sites into one thread listing every site', () => {
    const findings = collapseRepeatedFindings(
      [
        finding({
          path: 'src/a.ts',
          line: 3,
          severity: 'P3',
          title: 'Comment restates the code (§12.1)',
        }),
        finding({ path: 'src/b.ts', line: 8, title: 'Comment restates the code (§12.1)' }),
        finding({
          path: 'src/d.ts',
          line: 2,
          severity: 'P0',
          kind: 'investigate',
          verificationUncertain: true,
          title: 'Comment restates the code (§12.1)',
        }),
        finding({ path: 'src/c.ts', line: 5, title: 'Comment restates the code' }),
      ],
      () => 'inline',
    );
    // The unresolved site keeps its own entry instead of riding on a verified one.
    assert.deepEqual(
      findings.map((f) => f.path),
      ['src/b.ts', 'src/d.ts', 'src/c.ts'],
    );
    assert.match(findings[0].body, /Same issue at: `src\/a\.ts:3`\.$/);
    assert.deepEqual(findings[0].alsoAt, [{ path: 'src/a.ts', line: 3 }]);
  });
});

describe('shouldPostReviewComment', () => {
  it('posts a re-run with a new body-only finding, not one a prior body already lists', () => {
    // A posted body carries the keys as its last line (buildBody).
    const posted = (findings: Finding[], prefix = '## J-Bot Code Review') =>
      `${prefix}\n${bodyFindingMarker(findings)}`;
    let id = 0;
    const review = (body: string) => ({ id: ++id, body });
    const contextLine = finding({ severity: 'P1', line: 1, title: 'Lock is released early' });
    const older = finding({ line: 9, title: 'Older issue' });
    assert.equal(
      shouldPostReviewComment(1, newFindingCount([contextLine], [review(posted([older]))])),
      true,
    );
    const listed = posted([older, contextLine]);
    assert.equal(
      shouldPostReviewComment(1, newFindingCount([contextLine], [review(listed)])),
      false,
    );
    // The same title on another file, and another entry on this path, are not this finding.
    const split = posted([
      { ...contextLine, path: 'src/other.ts' },
      { ...contextLine, title: 'Other' },
    ]);
    assert.equal(newFindingCount([contextLine], [review(split)]), 1);
    // A key quoted earlier in the body, not in jbot's trailer, is never read.
    const quoted = posted([older], `Quoted: ${bodyFindingMarker([contextLine])} in a finding`);
    assert.equal(newFindingCount([contextLine], [review(quoted)]), 1);
    // An unverified concern re-detected is old; confirmed since, it is new.
    const concern = finding({ title: 'Retry may race', verificationUncertain: true });
    assert.equal(newFindingCount([concern], [review(posted([concern]))]), 0);
    const confirmed = finding({ title: concern.title });
    assert.equal(newFindingCount([confirmed], [review(posted([concern]))]), 1);
    // A grouped finding with one new site is new.
    const reported = finding({ path: 'src/a.ts', line: 10, title: 'Unscoped write (TS-13)' });
    const group = { ...reported, alsoAt: [{ path: 'src/b.ts', line: 20 }] };
    assert.equal(newFindingCount([group], [review(posted([reported]))]), 1);
    // Changed code at the same site is new too.
    const before = { ...contextLine, evidence: 'releaseLock();' };
    const after = { ...before, evidence: 'releaseLock(); retry();' };
    assert.equal(newFindingCount([after], [review(posted([before]))]), 1);
    // A grouped site with changed code is new, judged by its own quote.
    const sited = { ...group, alsoAt: [{ path: 'src/b.ts', line: 20, evidence: 'a();' }] };
    const resited = { ...group, alsoAt: [{ path: 'src/b.ts', line: 20, evidence: 'b();' }] };
    assert.equal(newFindingCount([resited], [review(posted([sited]))]), 1);
    // Per file: a later review that skipped a.ts does not make its finding new; one that covered it and dropped it does.
    const earlier = review(posted([contextLine]));
    const skipped = review(`## J-Bot\n${coveredFilesMarker(['src/b.ts'])}`);
    assert.equal(newFindingCount([contextLine], [earlier, skipped]), 0);
    const dropped = review(`## J-Bot\n${coveredFilesMarker(['src/example.ts'])}`);
    assert.equal(newFindingCount([contextLine], [earlier, skipped, dropped]), 1);
    // An incremental review that listed an outside-PR caller reported it, though its coverage omits that file.
    const caller = finding({
      path: 'src/caller.ts',
      line: 4,
      title: 'Caller breaks on new return type',
    });
    const incremental = review(`${posted([caller])}\n${coveredFilesMarker(['src/example.ts'])}`);
    assert.equal(newFindingCount([caller], [incremental]), 0);
  });

  it('always posts the first visible run, clean or not', () => {
    assert.equal(shouldPostReviewComment(0, 0), true);
    assert.equal(shouldPostReviewComment(0, 3), true);
  });

  it('posts a re-run when it has findings or incomplete coverage', () => {
    assert.equal(shouldPostReviewComment(2, 0), false);
    assert.equal(shouldPostReviewComment(2, 1), true);
    assert.equal(shouldPostReviewComment(2, 0, false), true);
  });

  it('posts a clean re-run that refreshes an unusable baseline', () => {
    assert.equal(shouldPostReviewComment(2, 0, true, true), true);
    assert.equal(shouldPostReviewComment(2, 0, true, false), false);
  });
});

describe('isPrCleanAfterRun', () => {
  it('is clean only with known thread state, no new findings, and no open threads', () => {
    assert.equal(isPrCleanAfterRun(0, 0, true), true);
    assert.equal(isPrCleanAfterRun(0, 0, true, false), false);
    assert.equal(isPrCleanAfterRun(2, 0, true), false); // this run posted findings
    assert.equal(isPrCleanAfterRun(0, 1, true), false); // a finding thread is still open
    assert.equal(isPrCleanAfterRun(0, 0, false), false); // thread state could not be verified
  });
});

describe('openFindingThreadIds', () => {
  it('counts threads not already resolved and not resolved this run', () => {
    const threads = [
      { id: 't1', isResolved: false },
      { id: 't2', isResolved: false },
      { id: 't3', isResolved: true }, // resolved earlier / by a human → closed
    ];
    assert.deepEqual(openFindingThreadIds(threads, []), ['t1', 't2']);
    assert.deepEqual(openFindingThreadIds(threads, ['t1']), ['t2']);
    assert.deepEqual(openFindingThreadIds(threads, ['t1', 't2']), []);
  });

  it('keeps a thread open when its resolve failed (id not in resolvedThisRun)', () => {
    // The model claimed t1 addressed but the reply/resolve post failed, so t1
    // is NOT in resolvedThisRun → it stays open and blocks the 🚀.
    const threads = [{ id: 't1', isResolved: false }];
    assert.deepEqual(openFindingThreadIds(threads, []), ['t1']);
  });

  it('treats an already-resolved thread as closed regardless of this run', () => {
    assert.deepEqual(openFindingThreadIds([{ id: 't1', isResolved: true }], []), []);
  });
});

describe('resolveFindingAnchors', () => {
  const patch = [
    '@@ -1,1 +1,3 @@',
    ' const a = 1;',
    '+const total = order.total;',
    '+return total;',
  ].join('\n');
  const addable = new Map([['a.ts', new Set([2, 3])]]);
  const patchByPath = new Map([['a.ts', patch]]);

  it('moves only the findings whose line cannot anchor, in place', () => {
    const bogus = finding({ path: 'a.ts', line: 99, evidence: 'return total;' });
    const valid = finding({ path: 'a.ts', line: 2, evidence: 'const total = order.total;' });
    const declared = finding({ path: 'a.ts', line: 0, evidence: 'return total;' });
    const noEvidence = finding({ path: 'a.ts', line: 99 });
    const numbered = finding({
      path: 'a.ts',
      line: 99,
      evidence: '1  const a = 1;\n2 +const total = order.total;',
    });

    const moved = resolveFindingAnchors(
      [bogus, valid, declared, noEvidence, numbered],
      addable,
      patchByPath,
      true,
    );

    assert.deepEqual(moved, [bogus, numbered]);
    assert.equal(bogus.line, 3, 're-anchored in place so every consumer agrees');
    assert.equal(valid.line, 2, 'an anchor corroborated by its evidence is left alone');
    assert.equal(declared.line, 0, 'line 0 stays an explicit file-level signal');
    assert.equal(noEvidence.line, 99, 'nothing to match without evidence');
    assert.deepEqual(
      [numbered.line, numbered.evidence],
      [2, 'const a = 1;\nconst total = order.total;'],
      'a quote copied from a numbered page diff anchors and comes out as plain code',
    );
    const blank = finding({ path: 'e.ts', line: 99, evidence: '1  a();\n2\n3 +b();' });
    resolveFindingAnchors(
      [blank],
      new Map([['e.ts', new Set([3])]]),
      new Map([['e.ts', ['@@ -1,2 +1,3 @@', ' a();', ' ', '+b();'].join('\n')]]),
      true,
    );
    assert.deepEqual(
      [blank.line, blank.evidence],
      [3, 'a();\n\nb();'],
      "a blank line's number quoted without its trailing spaces still counts as numbered",
    );

    const off = finding({ path: 'a.ts', line: 99, evidence: '3 +return total;' });
    assert.deepEqual(resolveFindingAnchors([off], addable, patchByPath, false), []);
    assert.equal(off.line, 99, 'inert when evidence quotes are disabled');
    assert.equal(off.evidence, 'return total;', 'but the verifier still gets plain code');
  });

  it('leaves a finding alone when nothing matches its quote', () => {
    const unmatched = finding({ path: 'a.ts', line: 99, evidence: 'never appears' });
    const noPatch = finding({ path: 'other.ts', line: 99, evidence: 'return total;' });

    assert.deepEqual(resolveFindingAnchors([unmatched, noPatch], addable, patchByPath, true), []);
    assert.equal(unmatched.line, 99, 'an unmatched quote must not move the finding');
    assert.equal(noPatch.line, 99, 'nor may a path with no patch');
  });

  it('re-anchors an addable line its evidence contradicts, keeping corroborated ones', () => {
    // The claimed line parses as a valid anchor, but the quote uniquely lives
    // elsewhere — trusting the quote is the evidence contract's whole point.
    const wrong = finding({ path: 'a.ts', line: 2, evidence: 'return total;' });
    const insideWindow = finding({
      path: 'a.ts',
      line: 3,
      evidence: 'const total = order.total;\nreturn total;',
    });

    const moved = resolveFindingAnchors([wrong, insideWindow], addable, patchByPath, true);

    assert.deepEqual(moved, [wrong]);
    assert.equal(wrong.line, 3, 'moved to the line the evidence identifies');
    assert.equal(
      insideWindow.line,
      3,
      'a claimed line inside the evidence window is corroborated, not churned to the window anchor',
    );

    // Ambiguity fails closed exactly as it does for unanchorable lines.
    const ambiguousPatch = ['@@ -0,0 +1,3 @@', '+return x;', '+const y = 1;', '+return x;'].join(
      '\n',
    );
    const ambiguous = finding({ path: 'b.ts', line: 2, evidence: 'return x;' });
    resolveFindingAnchors(
      [ambiguous],
      new Map([['b.ts', new Set([1, 2, 3])]]),
      new Map([['b.ts', ambiguousPatch]]),
      true,
    );
    assert.equal(ambiguous.line, 2, 'ambiguous evidence leaves an addable claim untouched');

    // A context/added duplicate is still ambiguous: the added copy must not
    // win by being the only rescuable one.
    const mixedPatch = ['@@ -1,2 +1,3 @@', ' return x;', '+const z = 2;', '+return x;'].join('\n');
    const mixed = finding({ path: 'c.ts', line: 2, evidence: 'return x;' });
    resolveFindingAnchors(
      [mixed],
      new Map([['c.ts', new Set([2, 3])]]),
      new Map([['c.ts', mixedPatch]]),
      true,
    );
    assert.equal(mixed.line, 2, 'a context+added duplicate never moves an addable claim');

    // Source starting with digits matches as written, even as a line prefix, so it is
    // never read as a copied line number.
    const digitsPatch = ['@@ -0,0 +1,2 @@', '+15 + 1 + total; // base', '+1 + total;'].join('\n');
    const digits = finding({ path: 'd.ts', line: 2, evidence: '15 + 1 + total;' });
    resolveFindingAnchors(
      [digits],
      new Map([['d.ts', new Set([1, 2])]]),
      new Map([['d.ts', digitsPatch]]),
      true,
    );
    assert.deepEqual([digits.line, digits.evidence], [1, '15 + 1 + total;']);
  });

  it('lets dedupe collapse one issue the model anchored to two different wrong lines', () => {
    // Why this runs before dedupe and suppression: both compare path:line, so a
    // finding left on a bad line escapes the collision it should have had.
    const a = finding({ path: 'a.ts', line: 40, evidence: 'return total;' });
    const b = finding({ path: 'a.ts', line: 99, evidence: 'return total;' });

    resolveFindingAnchors([a, b], addable, patchByPath, true);

    assert.equal(dedupeFindings([a], [b]).length, 1);
  });
});

describe('anchorFindings', () => {
  it('routes findings on lines this PR did not write to the review body', () => {
    const moved = 'const total = computeInvoiceTotal(order.lines);';
    const patches = new Map([
      ['src/old.ts', `@@ -1,2 +1,1 @@\n keep\n-${moved}`],
      ['src/new.ts', `@@ -1,1 +1,4 @@\n context\n+  ${moved}\n+return total;\n+const fresh = 1;`],
    ]);
    const unchanged = unchangedLines(patches);
    const addable = new Map([['src/new.ts', new Set([2, 3, 4])]]);
    // Line 40 is an unchanged caller farther down the same changed file.
    const sites = [1, 2, 3, 4, 40].map((line) =>
      finding({ path: 'src/new.ts', line, title: `L${line}` }),
    );
    const lines = (stacked: boolean) => ({ addable, unchanged, stacked, hasHeadSha: true });
    for (const stacked of [false, true]) {
      const routed = anchorFindings(
        sites.map((f) => ({ ...f })),
        lines(stacked),
      );
      assert.deepEqual(
        routed.orphaned.map((f) => f.line),
        stacked ? [1, 2, 40] : [1, 2],
      );
      assert.deepEqual(
        routed.inline.map((f) => f.line),
        [3, 4],
      );
      assert.equal(routed.anchorMissed.length, stacked ? 0 : 1);
    }
    // Grouping follows the same routes: a context-line or outside-file site never hides an inline one.
    const collapsed = collapseRepeatedFindings(
      [
        { path: 'src/new.ts', line: 1 },
        { path: 'src/new.ts', line: 3 },
        { path: 'src/elsewhere.ts', line: 5 },
      ].map(({ path, line }) =>
        finding({
          path,
          line,
          severity: line === 3 ? 'P2' : 'P1',
          title: 'Unscoped write (TS-13)',
        }),
      ),
      (f) => routeFinding(f, lines(false)),
    );
    assert.deepEqual(
      anchorFindings(collapsed, lines(false)).inline.map((f) => f.line),
      [3],
    );
  });

  const addable = new Map([['a.ts', new Set([1, 2])]]);

  it('splits findings into inline, file-level, and orphaned buckets', () => {
    const fallback = finding({ path: 'a.ts', line: 99 });
    const unresolved = [
      finding({ path: 'a.ts', line: 1, verificationUncertain: true }),
      finding({ path: 'a.ts', line: 0, kind: 'investigate' }),
      finding({ path: 'outside.ts', line: 99, confidence: 'low' }),
    ];
    const out = anchorFindings(
      [
        finding({ path: 'a.ts', line: 1 }),
        finding({ path: 'a.ts', line: 0 }),
        fallback,
        finding({ path: 'outside.ts', line: 99 }),
        ...unresolved,
      ],
      diff(addable),
    );
    assert.deepEqual([out.inline.length, out.fileLevel.length, out.orphaned.length], [1, 2, 1]);
    assert.equal(fallback.line, 0);
    assert.deepEqual(out.withheld, unresolved);
    assert.equal(out.withheld[2].line, 99);
    const bounded = anchorFindings(
      filterFindings(
        [
          ...unresolved,
          finding({ path: 'a.ts', line: 2, severity: 'P1', confidence: 'high' }),
          finding({ path: 'a.ts', line: 1, severity: 'P2', confidence: 'high' }),
        ],
        { minSeverity: 'P1', maxFindings: 1 },
      ),
      diff(addable),
    );
    assert.equal(bounded.inline.length, 1);
    assert.equal(bounded.inline[0].severity, 'P1');
    assert.deepEqual(bounded.withheld, unresolved);

    assert.equal(
      isPrCleanAfterRun(
        out.inline.length + out.fileLevel.length + out.orphaned.length + out.withheld.length,
        0,
        true,
        true,
      ),
      false,
    );
    assert.deepEqual(out.anchorMissed, [fallback], 'a model-declared line 0 is not an anchor miss');
  });

  it('skips verification only for findings no verdict can bring above the floor', () => {
    const skipped = [
      finding({ severity: 'nit', kind: 'bug' }),
      finding({ severity: 'P3', kind: 'performance' }),
      finding({ severity: 'P3', kind: undefined }),
      finding({ severity: 'P2', kind: 'maintainability' }),
    ];
    const verifiable = [
      finding({ severity: 'P1', kind: 'maintainability' }),
      finding({ severity: 'P2', kind: 'bug' }),
      finding({ severity: 'P2', kind: 'security' }),
      finding({ severity: 'P2', kind: 'performance' }),
      finding({ severity: 'P3', kind: 'bug' }),
      finding({ severity: 'P3', kind: 'security' }),
      finding({ severity: 'P3', kind: 'investigate' }),
      finding({ severity: 'P3', kind: 'maintainability', confidence: 'low' }),
      finding({ severity: 'nit', verificationUncertain: true }),
    ];
    assert.deepEqual(splitForVerification([...skipped, ...verifiable], 'P1'), {
      verifiable,
      belowFloor: skipped,
    });
    assert.deepEqual(splitForVerification(skipped, 'nit').belowFloor, []);
    // Verified but not raised: the floor still hides them, tentative ones aside.
    const options = { minSeverity: 'P1' as const, maxFindings: 0 };
    assert.deepEqual(filterFindings(verifiable, options), [verifiable[0], ...verifiable.slice(6)]);
  });

  it('keeps findings outside the changed-file set in the review body', () => {
    const f = finding({ path: 'outside.ts', line: 99 });
    assert.equal(anchorFindings([f], diff(addable)).orphaned[0], f);
  });

  it('does not create a file-level route without a review head', () => {
    const f = finding({ path: 'a.ts', line: 99 });
    const out = anchorFindings([f], diff(addable, false));
    assert.equal(out.orphaned[0], f);
    assert.equal(f.line, 99);
  });
});

describe('autoResolvableThreadIds', () => {
  it('never auto-resolves a grouped thread, on the addressed check or the resolve retry', () => {
    const threads = [{ id: 'single' }, { id: 'grouped', sites: [{ path: 'src/b.ts', line: 20 }] }];
    assert.deepEqual(autoResolvableThreadIds(['single', 'grouped', 'unknown'], threads), [
      'single',
      'unknown',
    ]);
  });
});

describe('checkDescriptionVerdict', () => {
  const body =
    '## Summary\nAdds a status value.\n\n## Rollout\nDeploy the reader first;\nthe writer is gated by a flag.';
  const pr = { body, truncated: false, statementRule: true };
  const refuted = {
    index: 0,
    verdict: 'refuted' as const,
    description: 'Deploy the reader first; the writer is gated by a flag.',
  };
  const absent = { index: 0, verdict: 'confirmed' as const, description: '' };

  it('drops a rule-citing finding when the description states the required fact', () => {
    assert.equal(checkDescriptionVerdict(refuted, finding({}), pr), refuted);
    assert.equal(
      checkDescriptionVerdict(
        { ...refuted, description: 'All consumers were checked.' },
        finding({}),
        pr,
      ).verdict,
      'uncertain',
    );
  });

  it('confirms the gap at P2 or lower when a complete description lacks the fact', () => {
    assert.equal(checkDescriptionVerdict(absent, finding({ severity: 'P1' }), pr), absent);
    const { findings } = applyFindingVerdicts([finding({ severity: 'P1' })], [0], [absent]);
    assert.equal(findings[0].severity, 'P2');
    assert.equal(isUnresolvedFinding(findings[0]), false);
    const promoted = {
      ...absent,
      reason: 'The description names no deploy order.',
      finding: {
        title: 'No deploy order',
        severity: 'P1' as const,
        kind: 'docs' as const,
        evidence: 'x',
      },
    };
    const [candidate] = applyFindingVerdicts(
      [finding({ confidence: 'low' })],
      [0],
      [promoted],
    ).findings;
    assert.deepEqual([candidate.severity, isUnresolvedFinding(candidate)], ['P2', false]);
  });

  it('treats a truncated description as unknown, never as absent', () => {
    const truncated = { ...pr, truncated: true };
    assert.equal(checkDescriptionVerdict(absent, finding({}), truncated).verdict, 'uncertain');
    assert.equal(checkDescriptionVerdict(refuted, finding({}), truncated), refuted);
  });

  it('never lets the description refute a finding about code', () => {
    for (const [target, cites] of [
      [finding({}), false],
      [finding({ kind: 'security' }), true],
      [finding({ severity: 'P1' }), true],
    ] as const)
      assert.equal(
        checkDescriptionVerdict(refuted, target, { ...pr, statementRule: cites }).verdict,
        'uncertain',
      );
    const plain = { index: 0, verdict: 'refuted' as const };
    assert.equal(
      checkDescriptionVerdict(plain, finding({}), { ...pr, statementRule: false }),
      plain,
    );
  });

  it('offers the description only to a finding about what the PR states', () => {
    const rules = ["## 8. Rollouts\nThe PR body's Rollout section names the deploy order."];
    const about = { title: 'No deploy order', body: 'The PR description names no deploy order.' };
    assert.equal(allegesPrStatement(about, rules), true);
    for (const body of [
      'The PR never states the deploy order.',
      'The deploy order is missing from the PR description.',
      'No deploy order is stated in the PR body.',
    ])
      assert.equal(allegesPrStatement({ title: 't', body }, rules), true, body);
    // Code findings citing the same mixed section, even ones that mention the description.
    for (const body of [
      'This PR never checks the tier.',
      'This PR should include a guard.',
      'The PR description says the reader ships first; the handler ignores the flag.',
      'The handler does not honor the flag the PR description promises.',
    ])
      assert.equal(allegesPrStatement({ title: 'Missing guard', body }, rules), false, body);
    assert.equal(allegesPrStatement(about, []), false);
  });

  it('accepts only a cited rule whose own text asks for a PR statement', () => {
    assert.equal(
      citesPrStatementRule([
        "## 4. Rollouts\nThe PR body's Rollout section names the deploy order.",
      ]),
      true,
    );
    for (const rule of [
      '## 7. Timeouts\nEvery outbound request sets a timeout.',
      '## 8. Claims\nDo not rely on the PR description; it may name an order that never shipped.',
      '## 9. Consumers\nWhile the PR description can list consumers, verify the code.',
    ])
      assert.equal(citesPrStatementRule([rule]), false, rule);
  });
});
