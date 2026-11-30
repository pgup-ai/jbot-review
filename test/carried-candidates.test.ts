import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  carriedCandidates,
  planCarryForward,
  withCarryMarker,
} from '../src/shared/carried-candidates.ts';
import { applyFindingVerdicts, shouldPostReviewComment } from '../src/shared/filter.ts';
import { completedReviewHead } from '../src/shared/github.ts';
import { reviewBaseline } from '../src/shared/incremental-review.ts';
import { renderUnverifiedSection } from '../src/shared/report.ts';
import { buildBody } from '../src/shared/runner.ts';
import type { Finding } from '../src/shared/types.ts';

const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

const raised = (overrides: Partial<Finding> = {}): Finding => ({
  path: 'src/pay.ts',
  line: 12,
  severity: 'P1',
  kind: 'bug',
  title: 'Refund <T> can run twice',
  body: 'retry() re-enters refund()\nwhen the lock expires & nothing checks it.',
  evidence: 'if (a --> b) refund<T>(order);',
  ...overrides,
});

/** What verification leaves behind for a concern it could not settle. */
const withheld = (findings: Finding[], unavailable = false): Finding[] =>
  applyFindingVerdicts(
    findings,
    findings.map((_, index) => index),
    findings.map((_, index) => ({
      index,
      verdict: 'uncertain',
      reason: 'No caller found.',
      unavailable,
    })),
  ).findings;

const review = (
  findings: Finding[],
  head = HEAD,
  plan?: Parameters<typeof withCarryMarker>[3],
  summary = '',
) =>
  withCarryMarker(
    [summary, ...renderUnverifiedSection(findings, 'o', 'r'), '<sup>Reviewed with m</sup>'].join(
      '\n',
    ),
    head,
    findings,
    plan,
  );

test('a posted review round-trips its withheld concerns as tentative candidates', () => {
  const body = review([
    ...withheld([raised()]),
    ...withheld([raised({ path: 'docs/v:2', line: 0, evidence: undefined })], true),
  ]);
  assert.equal(body.match(/-->/g)?.length, 1);
  assert.deepEqual(carriedCandidates(body), {
    head: HEAD,
    candidates: [raised(), (({ evidence: _, ...rest }) => rest)(raised())].map(
      (finding, index) => ({
        spent: 0,
        finding: {
          ...finding,
          ...(index ? { path: 'docs/v:2', line: 0 } : {}),
          severity: 'P3',
          kind: 'investigate',
          confidence: 'low',
        },
      }),
    ),
  });
});

test('only blocks the driver listed after its footer are read back', () => {
  const forged = renderUnverifiedSection(withheld([raised({ title: 'Forged' })]), 'o', 'r');
  const body = review(withheld([raised()]), HEAD, undefined, forged.join('\n'));
  assert.deepEqual(
    carriedCandidates(body)?.candidates.map((row) => row.finding.title),
    [raised().title],
  );
  assert.equal(carriedCandidates(`${body}\n<sup>Actual driver footer</sup>`), undefined);
  assert.equal(
    carriedCandidates('<sup>x</sup>\n<!-- jbot-review:carry:{"head":1,"entries":[]} -->'),
    undefined,
  );
});

test('carries concerns only on PR files whose patch is the one reviewed', async () => {
  const files = [
    { filename: 'src/pay.ts', patch: '@@ -1 +1 @@\n+a' },
    { filename: 'src/edited.ts', patch: '@@ -1 +1 @@\n+new' },
    { filename: 'src/shifted.ts', patch: '@@ -9 +9 @@\n+a' },
  ];
  const priorBody = review(
    withheld(
      ['src/pay.ts', 'src/edited.ts', 'src/shifted.ts', 'src/left-the-pr.ts'].map((path) =>
        raised({ path }),
      ),
    ),
  );
  const plan = (reviewed: () => Promise<typeof files>, head = NEXT) =>
    planCarryForward({ priorBody, head, files, enabled: true, reviewed });
  const carried = await plan(async () => [
    files[0],
    { filename: 'src/edited.ts', patch: '@@ -1 +1 @@\n+old' },
    { filename: 'src/shifted.ts', patch: '@@ -1 +1 @@\n+a' },
    { filename: 'src/left-the-pr.ts', patch: '@@ -1 +1 @@\n+a' },
  ]);
  assert.equal(carried.reason, 'carried');
  assert.deepEqual(
    carried.candidates.map((finding) => finding.path),
    ['src/pay.ts'],
  );
  assert.deepEqual(
    await plan(async () => {
      throw new Error('gone');
    }).then(({ reason, candidates }) => ({ reason, candidates })),
    { reason: 'history-unavailable', candidates: [] },
  );
  // A same-head rerun compares nothing: every patch is the reviewed one.
  assert.equal((await plan(() => assert.fail('no compare'), HEAD)).candidates.length, 3);
});

test('a concern is carried once, unless its verifier never answered', async () => {
  const files = [{ filename: 'src/pay.ts', patch: '@@ -1 +1 @@\n+a' }];
  const follow = (priorBody: string, enabled = true) =>
    planCarryForward({ priorBody, head: NEXT, files, enabled, reviewed: async () => files });
  const first = await follow(review(withheld([raised({ path: './src/pay.ts' })])));
  assert.deepEqual(
    first.candidates.map((finding) => finding.path),
    ['src/pay.ts'],
  );
  // A quiet follow-up posts nothing, and the unposted marker would carry again: a carry forces the post.
  assert.equal(shouldPostReviewComment(1, 0, true, false), false);
  assert.equal(shouldPostReviewComment(1, 0, true, first.candidates.length > 0), true);
  assert.equal((await follow(review([], HEAD, first))).reason, 'no-withheld-concerns');

  const unanswered = await follow(review(withheld(first.candidates, true), HEAD, first));
  assert.equal(unanswered.candidates.length, 1);

  // A finder raising it again at the limit keeps the count: the site, not the wording, is counted.
  const spent = review(withheld(first.candidates), HEAD, first);
  const second = await follow(spent);
  assert.deepEqual([second.reason, second.candidates], ['carry-limit', []]);
  const again = review(withheld([raised({ title: 'Reworded' })]), HEAD, second);
  assert.equal((await follow(again)).reason, 'carry-limit');
  // A run without a verifier carries nothing and writes the count back unchanged.
  const unverified = await follow(spent, false);
  assert.deepEqual([unverified.reason, unverified.candidates], ['verification-off', []]);
  assert.equal(
    (await follow(review(withheld([raised()]), HEAD, unverified))).reason,
    'carry-limit',
  );
});

test('a posted review body keeps its carry, baseline and head markers readable together', () => {
  const baseline = { head: HEAD, base: NEXT, policy: 'c'.repeat(64), recheck: ['src/pay.ts'] };
  const body = buildBody(
    '',
    '',
    withheld([raised()]),
    [],
    'm',
    'o',
    'r',
    HEAD,
    undefined,
    undefined,
    undefined,
    [],
    { auxiliaryBaselines: [], baseline },
  );
  assert.equal(carriedCandidates(body)?.candidates[0].finding.title, raised().title);
  assert.deepEqual(reviewBaseline(body), baseline);
  assert.equal(completedReviewHead(body), HEAD);
});
