import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkAutoApprovalEligibility,
  classifyPriorJbotThread,
  compactJbotReviewBody,
  completedReviewHead,
  withReviewCoverage,
  formatFindingLabel,
  formatFindingCommentBody,
  formatPriorJbotThreadsForPrompt,
  isBotAddressedReply,
  listClosingIssues,
  listPriorJbotThreads,
  MAX_PRIOR_JBOT_THREADS_BYTES,
  minimizePullRequestReview,
  postAddressedThreadReply,
  postApprovalReview,
  postReview,
  reviewPostState,
  removeOwnPrReaction,
  selectResolvedJbotReviewsToFinalize,
  selectSupersededCleanJbotReviews,
  updateReviewBody,
  type JbotReviewGroup,
  type Octokit,
  type PriorJbotThread,
} from '../src/shared/github.ts';
import {
  decideApprovalContinuity,
  decideAutoApproval,
  isDefinitiveApprovalRejection,
} from '../src/shared/approval.ts';
import { auxiliaryBaselines } from '../src/shared/auxiliary-reuse.ts';
import { ORPHANED_FINDINGS_HEADING } from '../src/shared/report.ts';
import { buildBody } from '../src/shared/runner.ts';
import type { Finding } from '../src/shared/types.ts';

const REVIEW_BODY = [
  '## J-Bot Code Review',
  '',
  '**Review state:** Needs changes before approval',
  '',
  '### Findings Summary',
  '',
  '| Total | P0 | P1 | P2 | P3 | nit |',
  '| ---: | ---: | ---: | ---: | ---: | ---: |',
  '| 1 | 0 | 0 | 1 | 0 | 0 |',
  '',
  '<!-- jbot-review:review -->',
].join('\n');
const LINKED_REVIEW_BODY = [
  REVIEW_BODY.replace('| 1 | 0 | 0 | 1 | 0 | 0 |', '| 2 | 0 | 0 | 1 | 1 | 0 |'),
  '<!-- jbot-review:linked-comments:200 -->',
].join('\n');

describe('removeOwnPrReaction', () => {
  it('removes the viewer reaction without using the issues REST API', async () => {
    const calls: Array<{ query: string; variables: unknown }> = [];
    const octokit = {
      graphql: async (query: string, variables: unknown) => {
        calls.push({ query, variables });
        if (query.includes('JbotPrReaction')) {
          return {
            repository: {
              pullRequest: {
                id: 'PR_1',
                reactionGroups: [
                  { content: 'ROCKET', viewerHasReacted: true },
                  { content: 'HEART', viewerHasReacted: false },
                ],
              },
            },
          };
        }
        return { removeReaction: { clientMutationId: null } };
      },
    } as unknown as Octokit;

    await removeOwnPrReaction(octokit, 'acme', 'widget', 1, 'rocket');

    assert.equal(calls.length, 2);
    assert.match(calls[1]!.query, /removeReaction/);
    assert.deepEqual(calls[1]!.variables, {
      input: { subjectId: 'PR_1', content: 'ROCKET' },
    });
  });

  it('does nothing when the PR or viewer reaction is absent', async () => {
    for (const repository of [
      null,
      { pullRequest: null },
      {
        pullRequest: {
          id: 'PR_1',
          reactionGroups: [{ content: 'ROCKET', viewerHasReacted: false }],
        },
      },
      {
        pullRequest: {
          id: 'PR_1',
          reactionGroups: [{ content: 'HEART', viewerHasReacted: true }],
        },
      },
    ]) {
      let calls = 0;
      const octokit = {
        graphql: async () => {
          calls += 1;
          return { repository };
        },
      } as unknown as Octokit;

      await removeOwnPrReaction(octokit, 'acme', 'widget', 1, 'rocket');
      assert.equal(calls, 1);
    }
  });
});

describe('formatFindingLabel', () => {
  it('keeps confidence explicit but visually secondary', () => {
    assert.equal(
      formatFindingLabel({
        severity: 'P3',
        kind: 'investigate',
        confidence: 'low',
      }),
      '**P3 · investigate** (*conf: low*)',
    );
    assert.equal(
      formatFindingLabel({
        severity: 'P2',
        kind: 'bug',
        confidence: 'medium',
      }),
      '**P2 · bug** (*conf: med*)',
    );
  });

  it('omits absent optional metadata', () => {
    assert.equal(formatFindingLabel({ severity: 'P1' }), '**P1**');
  });
});

describe('auto approval', () => {
  const eligible = {
    state: 'open',
    draft: false,
    headSha: 'headsha',
    reviewedHeadSha: 'headsha',
    mergeable: true,
  } as const;
  const pullResponse = (headSha: string) => ({
    data: {
      state: 'open',
      draft: false,
      head: { sha: headSha },
      mergeable: true,
    },
  });
  const approvalOctokit = (pulls: Record<string, unknown>) =>
    ({ rest: { pulls } }) as unknown as Octokit;
  const postApproval = (octokit: Octokit) =>
    postApprovalReview(octokit, 'acme', 'widget', 12, 'review body', 'headsha');

  it('requires the exact open, non-draft, mergeable reviewed head', () => {
    assert.deepEqual(decideAutoApproval(eligible), { status: 'eligible' });
    assert.equal(decideAutoApproval({ ...eligible, state: 'closed' }).status, 'blocked');
    assert.equal(decideAutoApproval({ ...eligible, draft: true }).status, 'blocked');
    assert.equal(decideAutoApproval({ ...eligible, headSha: 'new-head' }).status, 'blocked');
    assert.equal(decideAutoApproval({ ...eligible, mergeable: false }).status, 'blocked');
    assert.equal(decideAutoApproval({ ...eligible, mergeable: null }).status, 'blocked');
    assert.deepEqual(
      decideApprovalContinuity({
        state: 'open',
        draft: false,
        headSha: 'headsha',
        reviewedHeadSha: 'headsha',
      }),
      { status: 'eligible' },
    );
  });

  it('deduplicates only this bot approval on the reviewed head', async () => {
    const listReviews = {};
    let pullReads = 0;
    let approvedCommit = 'headsha';
    const octokit = {
      rest: {
        pulls: {
          listReviews,
          get: async () => {
            pullReads++;
            return pullResponse('headsha');
          },
        },
      },
      paginate: async (endpoint: unknown) => {
        assert.equal(endpoint, listReviews);
        return [
          {
            state: 'APPROVED',
            commit_id: approvedCommit,
            user: { login: 'github-actions[bot]' },
            body: '## J-Bot Code Review\n\n<!-- jbot-review:review -->',
          },
        ];
      },
      graphql: async () => ({ viewer: { login: 'github-actions' } }),
    };

    assert.deepEqual(
      await checkAutoApprovalEligibility(
        octokit as unknown as Octokit,
        'acme',
        'widget',
        12,
        'headsha',
      ),
      { status: 'already-approved' },
    );
    assert.equal(pullReads, 1, 'an existing approval still requires a fresh safety read');

    approvedCommit = 'old-head';
    assert.deepEqual(
      await checkAutoApprovalEligibility(
        octokit as unknown as Octokit,
        'acme',
        'widget',
        12,
        'headsha',
      ),
      { status: 'eligible' },
    );
    assert.equal(pullReads, 2, 'an older approval must not cover the newly reviewed head');
  });

  it('rejects a stale approved head after a fresh safety read', async () => {
    let reviewReads = 0;
    const octokit = {
      rest: {
        pulls: {
          listReviews: {},
          get: async () => pullResponse('new-head'),
        },
      },
      paginate: async () => {
        reviewReads++;
        return [];
      },
      graphql: async () => ({ viewer: { login: 'github-actions' } }),
    };

    assert.deepEqual(
      await checkAutoApprovalEligibility(
        octokit as unknown as Octokit,
        'acme',
        'widget',
        12,
        'headsha',
      ),
      { status: 'blocked', reason: 'the pull request head changed during review' },
    );
    assert.equal(reviewReads, 1);
  });

  it('does not deduplicate an approval superseded by changes requested', async () => {
    const listReviews = {};
    const review = {
      commit_id: 'headsha',
      user: { login: 'github-actions[bot]' },
      body: '## J-Bot Code Review\n\n<!-- jbot-review:review -->',
    };
    const octokit = {
      rest: {
        pulls: {
          listReviews,
          get: async () => pullResponse('headsha'),
        },
      },
      paginate: async () => [
        { ...review, state: 'APPROVED' },
        { ...review, state: 'CHANGES_REQUESTED', commit_id: 'newer-head' },
      ],
      graphql: async () => ({ viewer: { login: 'github-actions' } }),
    };

    assert.deepEqual(
      await checkAutoApprovalEligibility(
        octokit as unknown as Octokit,
        'acme',
        'widget',
        12,
        'headsha',
      ),
      { status: 'eligible' },
    );
  });

  it('pins approval to the reviewed commit and keeps the review marker', async () => {
    let request: Record<string, unknown> | undefined;
    const octokit = approvalOctokit({
      createReview: async (params: Record<string, unknown>) => {
        request = params;
      },
      get: async () => pullResponse('headsha'),
    });

    await postApproval(octokit);

    assert.equal(request?.event, 'APPROVE');
    assert.equal(request?.commit_id, 'headsha');
    assert.match(String(request?.body), /jbot-review:threads:0/);
    assert.match(String(request?.body), /jbot-review:review/);
  });

  it('keeps a confirmed approval when mergeability is temporarily unknown', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const octokit = approvalOctokit({
      createReview: async (params: Record<string, unknown>) => {
        requests.push(params);
      },
      get: async () => ({
        data: {
          state: 'open',
          draft: false,
          head: { sha: 'headsha' },
          mergeable: null,
        },
      }),
    });

    await postApproval(octokit);

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.event, 'APPROVE');
  });

  it('fails a raced approval without posting a blocking review', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const octokit = approvalOctokit({
      createReview: async (params: Record<string, unknown>) => {
        requests.push(params);
      },
      get: async () => pullResponse('new-head'),
    });

    await assert.rejects(postApproval(octokit), /may still be active:.*head changed during review/);

    assert.deepEqual(
      requests.map((request) => request.event),
      ['APPROVE'],
    );
  });

  it('fails when the pull request cannot be revalidated without another review', async () => {
    const requests: Array<Record<string, unknown>> = [];
    const octokit = approvalOctokit({
      createReview: async (params: Record<string, unknown>) => {
        requests.push(params);
      },
      get: async () => {
        throw new Error('network');
      },
    });

    await assert.rejects(postApproval(octokit), /may still be active:.*could not be revalidated/);

    assert.deepEqual(
      requests.map((request) => request.event),
      ['APPROVE'],
    );
  });

  it('fails when GitHub does not confirm approval without another review', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let reviewCalls = 0;
    const octokit = approvalOctokit({
      createReview: async (params: Record<string, unknown>) => {
        requests.push(params);
        reviewCalls++;
        if (reviewCalls === 1) throw new Error('network');
      },
    });

    await assert.rejects(
      postApproval(octokit),
      /may still be active:.*did not confirm it was posted/,
    );

    assert.deepEqual(
      requests.map((request) => request.event),
      ['APPROVE'],
    );
  });

  it('falls back only for definitive GitHub approval rejections', () => {
    assert.equal(isDefinitiveApprovalRejection({ status: 403 }), true);
    assert.equal(isDefinitiveApprovalRejection({ status: 422 }), true);
    assert.equal(isDefinitiveApprovalRejection({ status: 500 }), false);
    assert.equal(isDefinitiveApprovalRejection(new Error('network')), false);
  });
});

describe('isBotAddressedReply', () => {
  it('counts the addressed marker only from the bot itself', () => {
    const marker = 'done\n\n<!-- jbot-review:addressed -->';
    assert.equal(isBotAddressedReply('jbot', marker, 'jbot'), true);
    // On GitHub Actions the viewer is `github-actions` but replies are authored
    // as `github-actions[bot]` — the bot must still recognize its own marker.
    assert.equal(isBotAddressedReply('github-actions[bot]', marker, 'github-actions'), true);
    // A PR author copying the hidden marker must NOT close the finding.
    assert.equal(isBotAddressedReply('attacker', marker, 'github-actions'), false);
    assert.equal(isBotAddressedReply('attacker', marker, 'jbot'), false);
    // A human and an app that share a name are different accounts, in both directions.
    assert.equal(isBotAddressedReply('some-app', marker, 'some-app[bot]'), false);
    assert.equal(isBotAddressedReply('some-app[bot]', marker, 'some-app'), false);
    assert.equal(isBotAddressedReply('jbot', 'no marker here', 'jbot'), false);
    assert.equal(isBotAddressedReply(undefined, marker, 'jbot'), false);
  });
});

describe('classifyPriorJbotThread', () => {
  it('sends an addressed-but-unresolved thread to resolve-only, else context or skip', () => {
    assert.equal(
      classifyPriorJbotThread({ addressed: false, isResolved: false }),
      'review-context',
    );
    assert.equal(classifyPriorJbotThread({ addressed: true, isResolved: false }), 'resolve-only');
    assert.equal(classifyPriorJbotThread({ addressed: true, isResolved: true }), 'skip');
  });
});

describe('superseded clean review selection', () => {
  it('selects only visible prior reviews that reported no findings', () => {
    const clean = [
      '## J-Bot Code Review',
      '',
      '✅ _No new findings._',
      '',
      `<!-- jbot-review:completed-head:${'a'.repeat(40)} -->`,
      '<!-- jbot-review:threads:0 -->',
      '<!-- jbot-review:review -->',
    ].join('\n');
    const review = (overrides: Partial<JbotReviewGroup>): JbotReviewGroup => ({
      id: 1,
      nodeId: 'PRR_1',
      body: clean,
      isMinimized: false,
      threads: [],
      ...overrides,
    });
    const unverifiedOnly = clean.replace(
      '✅ _No new findings._',
      [
        '| Total | P0 | P1 | P2 | P3 | nit | Unverified |',
        '| ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
        '| 2 | 0 | 0 | 0 | 0 | 0 | 2 |',
      ].join('\n'),
    );
    const selected = selectSupersededCleanJbotReviews(
      [
        review({ id: 1 }),
        review({ id: 2, isMinimized: true }),
        review({
          id: 3,
          body: `${REVIEW_BODY}\n<!-- jbot-review:threads:1 -->`,
          threads: [{ id: 't3', isResolved: false }],
        }),
        // Outside-the-diff finding: no thread, but the body still carries it.
        review({ id: 4, body: `${REVIEW_BODY}\n<!-- jbot-review:threads:0 -->` }),
        // Legacy body without the thread-count marker.
        review({ id: 5, body: '## J-Bot Code Review\n\n✅ _No new findings._' }),
        review({
          id: 6,
          body: clean.replace(/completed-head:[0-9a-f]+/, 'incomplete'),
        }),
        review({ id: 7, body: clean.replace('completed-head', 'incremental-head') }),
        review({ id: 8, body: `rechecked\n${unverifiedOnly}` }),
        // Unverified concern outside the PR: no recheck baseline, so it stays.
        review({ id: 9, body: unverifiedOnly }),
      ],
      (body) => body.includes('rechecked'),
    );

    assert.deepEqual(
      selected.map((item) => item.id),
      [1, 7, 8],
    );
  });
});

describe('resolved review finalization', () => {
  it('selects only reviews whose full finding count is represented by resolved threads', () => {
    const review = (overrides: Partial<JbotReviewGroup>): JbotReviewGroup => ({
      id: 1,
      nodeId: 'PRR_1',
      body: REVIEW_BODY,
      isMinimized: false,
      threads: [{ id: 't1', isResolved: true }],
      ...overrides,
    });
    const selected = selectResolvedJbotReviewsToFinalize(
      [
        review({ id: 1 }),
        review({ id: 2, threads: [{ id: 't2', isResolved: false }] }),
        review({ id: 3, threads: [{ id: 't3', isResolved: false }] }),
        review({
          id: 4,
          threads: [
            { id: 't4', isResolved: true },
            { id: 't5', isResolved: true },
          ],
        }),
        review({
          id: 5,
          body: `${REVIEW_BODY}\n<!-- jbot-review:compacted -->`,
          isMinimized: true,
        }),
        review({ id: 6, body: `${REVIEW_BODY}\n<!-- jbot-review:compacted -->` }),
      ],
      ['t3'],
    );

    assert.deepEqual(
      selected.map((item) => item.id),
      [1, 3, 6],
    );
  });

  it('finalizes a review whose body-only findings were never going to have threads', () => {
    // The summary total counts outside-the-diff findings, which render in the
    // body and never become threads — so total-vs-threads can never balance and
    // such a review would stay expanded forever.
    const twoFindings = REVIEW_BODY.replace(
      '| 1 | 0 | 0 | 1 | 0 | 0 |',
      '| 2 | 0 | 0 | 1 | 1 | 0 |',
    );
    const base = {
      nodeId: 'PRR_1',
      isMinimized: false,
      threads: [{ id: 't1', isResolved: true }],
    };
    const select = (body: string, id: number) =>
      selectResolvedJbotReviewsToFinalize([{ id, body, ...base }], []).map((r) => r.id);

    assert.deepEqual(select(`${twoFindings}\n<!-- jbot-review:threads:1 -->`, 1), [1]);
    assert.deepEqual(
      select(twoFindings, 2),
      [],
      'without the marker the old total-vs-threads rule stands, so old reviews are unchanged',
    );
    assert.deepEqual(
      select(`${twoFindings}\n<!-- jbot-review:threads:2 -->`, 3),
      [],
      'a thread the run expected but did not find is still a reason to refuse',
    );
  });

  it('hides the stale body in a details block and preserves review markers', () => {
    const body = compactJbotReviewBody(REVIEW_BODY, 1);
    const pluralBody = compactJbotReviewBody(REVIEW_BODY, 2);
    const linkedBody = compactJbotReviewBody(LINKED_REVIEW_BODY, 2);

    assert.match(body, /✅ \*\*All 1 review thread resolved\.\*\*/);
    assert.match(pluralBody, /✅ \*\*All 2 review threads resolved\.\*\*/);
    assert.match(body, /<summary>Show original review<\/summary>/);
    assert.match(body, /Review state:\*\* Needs changes before approval/);
    assert.equal(body.match(/jbot-review:review/g)?.length, 1);
    assert.equal(body.match(/jbot-review:compacted/g)?.length, 1);
    assert.match(linkedBody, /jbot-review:linked-comments:200 -->$/);
    assert.equal(compactJbotReviewBody(body, 1), body);
    const head = 'a'.repeat(40);
    const complete = withReviewCoverage(LINKED_REVIEW_BODY, head, true);
    const compacted = compactJbotReviewBody(complete, 2);
    assert.equal(completedReviewHead(compacted), head);
    assert.equal(compactJbotReviewBody(compacted, 2), compacted);
    for (const original of [LINKED_REVIEW_BODY, withReviewCoverage(complete, head, false)])
      assert.equal(completedReviewHead(compactJbotReviewBody(original, 2)), undefined);
  });

  it('updates the submitted review summary body', async () => {
    let request: unknown;
    const octokit = {
      rest: {
        pulls: {
          updateReview: async (params: unknown) => {
            request = params;
          },
        },
      },
    };

    await updateReviewBody(octokit as unknown as Octokit, 'acme', 'widget', 12, 77, 'compacted');

    assert.deepEqual(request, {
      owner: 'acme',
      repo: 'widget',
      pull_number: 12,
      review_id: 77,
      body: 'compacted',
    });
  });

  it('minimizes the submitted review as resolved', async () => {
    let query = '';
    let variables: unknown;
    const octokit = {
      graphql: async (request: string, params: unknown) => {
        query = request;
        variables = params;
      },
    };

    await minimizePullRequestReview(octokit as unknown as Octokit, 'PRR_77');

    assert.match(query, /minimizeComment/);
    assert.match(query, /classifier: RESOLVED/);
    assert.deepEqual(variables, { reviewNodeId: 'PRR_77' });

    await minimizePullRequestReview(octokit as unknown as Octokit, 'PRR_77', 'OUTDATED');
    assert.match(query, /classifier: OUTDATED/);
  });

  function summaryOctokit(viewer: string, graphqlAuthor: string, minimized: unknown[] = []) {
    const restLogin = graphqlAuthor.endsWith('[bot]') ? graphqlAuthor : `${graphqlAuthor}[bot]`;
    const listReviews = {};
    const listReviewComments = {};
    const octokit = {
      rest: { pulls: { listReviews, listReviewComments } },
      paginate: async (endpoint: unknown) => {
        if (endpoint === listReviews) {
          return [
            {
              id: 77,
              node_id: 'PRR_77',
              user: { login: restLogin },
              body: LINKED_REVIEW_BODY,
            },
          ];
        }
        if (endpoint === listReviewComments) {
          return [
            {
              id: 100,
              user: { login: restLogin },
              pull_request_review_id: 77,
              in_reply_to_id: null,
              body: 'finding\n\n<!-- jbot-review:finding -->',
            },
            {
              id: 101,
              user: { login: restLogin },
              pull_request_review_id: 77,
              in_reply_to_id: 100,
              body: '✅ Addressed.\n\n<!-- jbot-review:addressed -->',
            },
            {
              id: 200,
              user: { login: restLogin },
              pull_request_review_id: 88,
              in_reply_to_id: null,
              body: 'file finding\n\n<!-- jbot-review:finding -->',
            },
            {
              id: 201,
              user: { login: restLogin },
              pull_request_review_id: 88,
              in_reply_to_id: 200,
              body: '✅ Addressed.\n\n<!-- jbot-review:addressed -->',
            },
          ];
        }
        throw new Error('unexpected pagination endpoint');
      },
      graphql: async (query: string, variables: unknown) => {
        if (query.includes('JbotReviewMinimization')) {
          minimized.push(variables);
          return { nodes: [{ id: 'PRR_77', isMinimized: true }] };
        }
        return {
          viewer: { login: viewer },
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: 'PRRT_resolved',
                    isResolved: true,
                    path: 'src/example.ts',
                    line: 4,
                    originalLine: 4,
                    comments: {
                      nodes: [
                        null,
                        {
                          databaseId: 100,
                          body: 'finding\n\n<!-- jbot-review:finding -->',
                          url: 'https://github.com/acme/widget/pull/1#discussion_r100',
                          author: { __typename: 'Bot', login: graphqlAuthor },
                        },
                        {
                          databaseId: 101,
                          body: '✅ Addressed.\n\n<!-- jbot-review:addressed -->',
                          url: 'https://github.com/acme/widget/pull/1#discussion_r101',
                          author: { __typename: 'Bot', login: graphqlAuthor },
                        },
                      ],
                    },
                  },
                  {
                    id: 'PRRT_file',
                    isResolved: true,
                    path: 'src/other.ts',
                    line: null,
                    originalLine: null,
                    comments: {
                      nodes: [
                        {
                          databaseId: 200,
                          body: 'file finding\n\n<!-- jbot-review:finding -->',
                          url: 'https://github.com/acme/widget/pull/1#discussion_r200',
                          author: { __typename: 'Bot', login: graphqlAuthor },
                        },
                        {
                          databaseId: 201,
                          body: '✅ Addressed.\n\n<!-- jbot-review:addressed -->',
                          url: 'https://github.com/acme/widget/pull/1#discussion_r201',
                          author: { __typename: 'Bot', login: graphqlAuthor },
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        };
      },
    };
    return octokit;
  }

  it('reads summary minimization while grouping direct and linked threads', async () => {
    const minimized: unknown[] = [];
    const octokit = summaryOctokit('github-actions', 'github-actions[bot]', minimized);

    const result = await listPriorJbotThreads(octokit as unknown as Octokit, 'acme', 'widget', 1);

    assert.deepEqual(result.threads, []);
    assert.deepEqual(result.unresolvedAddressedThreadIds, []);
    // Outcomes cover even the skip-classified threads the review context omits.
    assert.deepEqual(
      result.outcomes.map(({ threadId, addressed, resolved, humanReplies }) => ({
        threadId,
        addressed,
        resolved,
        humanReplies,
      })),
      [
        { threadId: 'PRRT_resolved', addressed: true, resolved: true, humanReplies: 0 },
        { threadId: 'PRRT_file', addressed: true, resolved: true, humanReplies: 0 },
      ],
    );
    assert.deepEqual(minimized, [{ ids: ['PRR_77'] }]);
    assert.deepEqual(result.reviewGroups, [
      {
        id: 77,
        nodeId: 'PRR_77',
        body: LINKED_REVIEW_BODY,
        isMinimized: true,
        threads: [
          { id: 'PRRT_resolved', isResolved: true },
          { id: 'PRRT_file', isResolved: true },
        ],
      },
    ]);
    assert.deepEqual(
      selectResolvedJbotReviewsToFinalize(result.reviewGroups, []).map((review) => review.id),
      [77],
    );
  });
  it("recognizes an app's threads when GraphQL drops the [bot] suffix the viewer carries", async () => {
    const octokit = summaryOctokit('review-app[bot]', 'review-app');

    const result = await listPriorJbotThreads(octokit as unknown as Octokit, 'acme', 'widget', 1);

    assert.deepEqual(
      result.outcomes.map(({ threadId, humanReplies }) => ({ threadId, humanReplies })),
      [
        { threadId: 'PRRT_resolved', humanReplies: 0 },
        { threadId: 'PRRT_file', humanReplies: 0 },
      ],
    );
    assert.deepEqual(
      selectResolvedJbotReviewsToFinalize(result.reviewGroups, []).map((review) => review.id),
      [77],
    );
  });
});

describe('prior thread outcomes', () => {
  it('counts human replies and User reactions, excluding bot accounts from both', async () => {
    const octokit = {
      rest: { pulls: { listReviews: {}, listReviewComments: {} } },
      paginate: async () => [],
      graphql: async () => ({
        viewer: { login: 'github-actions' },
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PRRT_live',
                  isResolved: false,
                  path: 'src/x.ts',
                  line: 7,
                  originalLine: 7,
                  comments: {
                    nodes: [
                      {
                        databaseId: 300,
                        body: 'finding\n\n<!-- jbot-review:finding -->',
                        url: 'https://github.com/acme/widget/pull/1#discussion_r300',
                        author: { login: 'github-actions[bot]' },
                        reactionGroups: [
                          {
                            content: 'THUMBS_UP',
                            reactors: { nodes: [{ __typename: 'User' }, { __typename: 'User' }] },
                          },
                          {
                            content: 'THUMBS_DOWN',
                            reactors: { nodes: [{ __typename: 'User' }, { __typename: 'Bot' }] },
                          },
                          { content: 'HEART', reactors: { nodes: [{ __typename: 'User' }] } },
                        ],
                      },
                      {
                        databaseId: 301,
                        body: 'this is a false positive',
                        url: 'https://github.com/acme/widget/pull/1#discussion_r301',
                        author: { login: 'alice' },
                      },
                      {
                        databaseId: 302,
                        body: 'noted',
                        url: 'https://github.com/acme/widget/pull/1#discussion_r302',
                        author: { login: 'dependabot[bot]' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    };

    const result = await listPriorJbotThreads(octokit as unknown as Octokit, 'acme', 'widget', 1);

    assert.equal(result.threads.length, 1, 'the live thread still reaches review context');
    assert.deepEqual(result.outcomes, [
      {
        threadId: 'PRRT_live',
        path: 'src/x.ts',
        line: 7,
        resolved: false,
        addressed: false,
        humanReplies: 1,
        thumbsUp: 2,
        thumbsDown: 1,
        confused: 0,
      },
    ]);
  });

  it('flags a thread as declined only when the PR author or a writer replied last', async () => {
    const quoted = formatFindingCommentBody({
      path: 'src/x.ts',
      line: 7,
      severity: 'P2',
      title: 'Echoed input',
      body: 'The fixture says <!-- jbot-sites:src/auth.ts:12 --> verbatim.',
    });
    assert.ok(quoted.includes('&lt;!-- jbot-sites:src/auth.ts:12 -->'));
    const thread = (
      id: string,
      isResolved: boolean,
      lastAuthor: string,
      association = 'MEMBER',
      topAuthor = 'github-actions[bot]',
      topBody = 'finding\n\n<!-- jbot-sites:src%2Fy.ts:20 -->\n<!-- jbot-review:finding -->',
    ) => ({
      id,
      isResolved,
      isOutdated: id === 'PRRT_open',
      path: 'src/x.ts',
      line: 7,
      originalLine: 7,
      comments: {
        nodes: [
          {
            databaseId: id.length,
            body: topBody,
            url: `https://github.com/acme/widget/pull/1#${id}`,
            author: { login: topAuthor },
          },
          {
            databaseId: id.length + 100,
            body: 'Declined: intended.',
            url: `https://github.com/acme/widget/pull/1#${id}-reply`,
            authorAssociation: association,
            author: { login: lastAuthor },
          },
        ],
      },
    });
    const addressedOpen = (
      id: string,
      topBody = 'finding\n\n<!-- jbot-sites:src%2Fy.ts:20 -->\n<!-- jbot-review:finding -->',
    ) => {
      const base = thread(id, false, 'github-actions', 'NONE', 'github-actions[bot]', topBody);
      base.comments.nodes[1] = {
        ...base.comments.nodes[1],
        body: '✅ Addressed.\n\n<!-- jbot-review:addressed -->',
        author: { login: 'github-actions[bot]' },
      };
      return base;
    };
    const octokit = {
      rest: { pulls: { listReviews: {}, listReviewComments: {} } },
      paginate: async () => [],
      graphql: async () => ({
        viewer: { login: 'github-actions' },
        repository: {
          pullRequest: {
            author: { login: 'bob' },
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                thread('PRRT_declined', true, 'alice'),
                thread('PRRT_open', false, 'alice'),
                thread('PRRT_bot_last', true, 'github-actions'),
                thread('PRRT_outsider', true, 'carol', 'CONTRIBUTOR'),
                thread('PRRT_author', true, 'bob', 'CONTRIBUTOR'),
                // A human copies both markers into a comment of their own.
                thread('PRRT_forged_thread', false, 'carol', 'CONTRIBUTOR', 'mallory'),
                thread(
                  'PRRT_quoted',
                  false,
                  'github-actions',
                  'NONE',
                  'github-actions[bot]',
                  quoted,
                ),
                // Resolved with the PR author's reply last, but posted by someone else: not jbot's, not declined.
                thread('PRRT_forged_declined', true, 'bob', 'CONTRIBUTOR', 'mallory'),
                thread(
                  'PRRT_malformed',
                  false,
                  'github-actions',
                  'NONE',
                  'github-actions[bot]',
                  'finding\n\n<!-- jbot-sites:src%ZZ.ts:1,src%2Fy.ts:20 -->\n<!-- jbot-review:finding -->',
                ),
                // Addressed but never resolved: a single-site thread is retried; a grouped one stays an open thread.
                addressedOpen('PRRT_single_addressed', 'finding\n\n<!-- jbot-review:finding -->'),
                addressedOpen('PRRT_grouped_addressed'),
              ],
            },
          },
        },
      }),
    };

    const result = await listPriorJbotThreads(octokit as unknown as Octokit, 'acme', 'widget', 1);

    assert.deepEqual(
      result.threads.map(({ id, declined, outdated }) => ({ id, declined, outdated })),
      [
        { id: 'PRRT_declined', declined: true, outdated: false },
        { id: 'PRRT_open', declined: false, outdated: true },
        { id: 'PRRT_bot_last', declined: false, outdated: false },
        { id: 'PRRT_outsider', declined: false, outdated: false },
        { id: 'PRRT_author', declined: true, outdated: false },
        { id: 'PRRT_quoted', declined: false, outdated: false },
        { id: 'PRRT_malformed', declined: false, outdated: false },
        { id: 'PRRT_grouped_addressed', declined: false, outdated: false },
      ],
    );
    // Only the single-site addressed thread is retry-resolved; the grouped one stays open and keeps suppressing.
    assert.deepEqual(result.unresolvedAddressedThreadIds, ['PRRT_single_addressed']);
    assert.ok(!result.threads.some(({ id }) => id === 'PRRT_forged_declined'));
    // A marked comment someone else posted is not a jbot finding, so it suppresses nothing.
    assert.ok(!result.outcomes.some(({ threadId }) => threadId === 'PRRT_forged_thread'));
    // Grouped sites come from the structured marker on jbot's own threads.
    assert.deepEqual(
      result.threads.map(({ id, sites }) => [id, sites]),
      [
        ['PRRT_declined', [{ path: 'src/y.ts', line: 20 }]],
        ['PRRT_open', [{ path: 'src/y.ts', line: 20 }]],
        ['PRRT_bot_last', [{ path: 'src/y.ts', line: 20 }]],
        ['PRRT_outsider', [{ path: 'src/y.ts', line: 20 }]],
        ['PRRT_author', [{ path: 'src/y.ts', line: 20 }]],
        // A marker the model quoted is escaped on posting and never read as sites.
        ['PRRT_quoted', []],
        // One undecodable entry voids the whole list.
        ['PRRT_malformed', []],
        ['PRRT_grouped_addressed', [{ path: 'src/y.ts', line: 20 }]],
      ],
    );
  });
});

describe('listClosingIssues', () => {
  it('keeps same-repo issues up to the cap and counts every other closing reference as omitted', async () => {
    const octokit = {
      graphql: async () => ({
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              totalCount: 6,
              nodes: [
                {
                  number: 1,
                  title: 'A',
                  body: 'body a',
                  repository: { name: 'widget', owner: { login: 'ACME' } },
                },
                {
                  number: 2,
                  title: 'B',
                  body: null,
                  repository: { name: 'widget', owner: { login: 'acme' } },
                },
                {
                  number: 3,
                  title: 'X',
                  body: 'cross-repo',
                  repository: { name: 'other', owner: { login: 'acme' } },
                },
                null,
              ],
            },
          },
        },
      }),
    };

    const result = await listClosingIssues(octokit as unknown as Octokit, 'acme', 'widget', 1);

    assert.deepEqual(result, {
      issues: [
        { number: 1, title: 'A', body: 'body a' },
        { number: 2, title: 'B', body: '' },
      ],
      omitted: 4,
    });
  });
});

describe('review posting', () => {
  it('links standalone file-level comments from the submitted review body', async () => {
    let request: { body?: string; commit_id?: string } | undefined;
    const octokit = {
      rest: {
        pulls: {
          createReview: async (params: { body?: string; commit_id?: string }) => {
            request = params;
          },
        },
      },
    };

    await postReview(
      octokit as unknown as Octokit,
      'acme',
      'widget',
      12,
      'COMMENT',
      () => 'review body',
      [],
      [200, 200, 201],
      'headsha',
    );

    assert.match(request?.body ?? '', /jbot-review:linked-comments:200,201/);
    assert.doesNotMatch(request?.body ?? '', /200,200/);
    // The expected-thread count must be built from the same deduped ids as the
    // footer, or finalization waits forever for a thread that never existed.
    assert.match(request?.body ?? '', /jbot-review:threads:2 -->/);
    assert.match(request?.body ?? '', /jbot-review:linked-comments:200,201 -->$/);
    assert.equal(request?.commit_id, 'headsha', 'a push landing mid-review must not move it');

    await postReview(
      octokit as unknown as Octokit,
      'acme',
      'widget',
      12,
      'COMMENT',
      () => 'review body\n<!-- jbot-review:linked-comments:999 -->',
      [],
      [],
      'headsha',
    );
    assert.doesNotMatch(request?.body ?? '', /jbot-review:linked-comments/);
  });

  const finding = (line: number): Finding => ({
    path: 'a.ts',
    line,
    severity: 'P2',
    title: `t${line}`,
    body: 'b',
  });

  type Posted = { id?: number; body: string; commit_id?: string };

  /**
   * Fake GitHub: each batched createReview fails with the next of `statuses` (then succeeds),
   * after storing the review when that attempt is in `applied`. Per-comment posts reject `badLine`.
   */
  function flakyOctokit(
    statuses: number[],
    {
      badLine,
      applied = [],
      alter = (body) => body,
      prior = [],
    }: {
      badLine?: number;
      applied?: number[];
      alter?: (body: string) => string;
      prior?: Posted[];
    } = {},
  ) {
    const state = { batches: 0, posted: [] as number[], reviews: [...prior] };
    const octokit = {
      paginate: async () => [...state.reviews],
      rest: {
        pulls: {
          listReviews: {},
          createReview: async (params: Posted & { comments?: unknown[] }) => {
            const status = params.comments ? statuses[state.batches++] : undefined;
            if (status === undefined || applied.includes(state.batches))
              state.reviews.push({
                ...params,
                id: state.reviews.length + 1,
                body: alter(params.body),
              });
            if (status !== undefined) throw Object.assign(new Error('failed'), { status });
          },
          createReviewComment: async (params: { line: number }) => {
            if (params.line === badLine) throw Object.assign(new Error('bad'), { status: 422 });
            state.posted.push(params.line);
            return { data: { id: 300 + params.line } };
          },
        },
      },
    };
    return { octokit: octokit as unknown as Octokit, state };
  }

  const HEAD = 'a'.repeat(40);
  const baseline = {
    session: 'guideline-compliance',
    head: HEAD,
    base: 'b'.repeat(40),
    policy: 'c'.repeat(64),
  };
  const post = (octokit: Octokit, findings: Finding[]) =>
    postReview(
      octokit,
      'acme',
      'widget',
      12,
      'COMMENT',
      (undelivered) =>
        buildBody(
          '',
          '',
          findings,
          undelivered,
          'm',
          'acme',
          'widget',
          HEAD,
          undefined,
          {},
          '',
          [],
          {
            auxiliaryBaselines: [baseline],
            undelivered: undelivered.length,
          },
        ),
      findings,
      [],
      HEAD,
      0,
    );
  const lines = (findings: Finding[]) => findings.map(({ line }) => line);

  it('salvages the still-anchorable comments and keeps the text of the rest', async () => {
    const partial = flakyOctokit([422], { badLine: 99 });
    const undelivered = await post(partial.octokit, [finding(5), finding(99), finding(7)]);

    assert.deepEqual(partial.state.posted, [5, 7], 'one bad anchor no longer costs the good ones');
    assert.deepEqual(lines(undelivered), [99]);
    const [{ body }] = partial.state.reviews;
    assert.match(body, /\*\*P2\*\* t99 — `a\.ts:99`\n {2}b/, 'the body holds the lost finding');
    assert.match(
      body,
      /jbot-review:linked-comments:305,307/,
      'salvaged comments are linked so the review can still be finalized',
    );
    // Nothing may follow the trailer, or one baseline parses without the other.
    assert.equal(completedReviewHead(body), HEAD);
    assert.deepEqual(auxiliaryBaselines(body), [baseline]);

    // Everything salvaged: nothing listed, or the body would claim a loss that did not happen.
    const full = flakyOctokit([422]);
    assert.deepEqual(await post(full.octokit, [finding(5), finding(7)]), []);
    assert.ok(!full.state.reviews[0].body.includes(ORPHANED_FINDINGS_HEADING));
  });

  it('recognizes its own review only among those that appeared since', () => {
    const own = { id: 2, body: '## J-Bot Code Review\r\nown\r\n', commit_id: HEAD };
    const state = (...added: Array<typeof own>) =>
      reviewPostState(
        [{ ...own, id: 1 }, ...added],
        new Set([1]),
        HEAD,
        own.body.replace(/\r/g, ''),
      );
    assert.equal(state(), 'absent');
    assert.equal(state(own), 'posted', 'GitHub may store CRLF line ends');
    assert.equal(state({ ...own, body: '## J-Bot Code Review\nother' }), 'unknown');
    assert.equal(state({ ...own, body: 'A human review' }), 'absent');
    assert.equal(
      state({ ...own, body: '## J-Bot Code Review\nother', commit_id: 'old' }),
      'absent',
    );
  });

  it('never duplicates or loses comments after an ambiguous failure', async () => {
    const findings = [finding(5), finding(7)];

    const applied = flakyOctokit([502], { applied: [1] });
    assert.deepEqual(await post(applied.octokit, findings), []);
    assert.equal(applied.state.reviews.length, 1, 'a review that did post is not sent again');

    const transient = flakyOctokit([502]);
    assert.deepEqual(await post(transient.octokit, findings), []);
    assert.equal(transient.state.batches, 2);

    const late = flakyOctokit([502, 502], { applied: [2] });
    assert.deepEqual(await post(late.octokit, findings), []);
    assert.equal(late.state.reviews.length, 1, 'a retry that did post needs no fallback review');

    const bodyOnly = flakyOctokit([502], { applied: [1] });
    await post(bodyOnly.octokit, []);
    assert.equal(bodyOnly.state.reviews.length, 1, 'nor is one without inline comments');

    // An older review of this head with the same body is not this attempt.
    const rerun = flakyOctokit([502], { prior: applied.state.reviews });
    assert.deepEqual(await post(rerun.octokit, findings), []);
    assert.equal(rerun.state.batches, 2);

    const down = flakyOctokit([502, 502]);
    assert.deepEqual(lines(await post(down.octokit, findings)), [5, 7]);
    assert.equal(down.state.batches, 2, 'one retry only');
    assert.equal(down.state.reviews.length, 1);
    assert.match(down.state.reviews[0].body, /t5 — `a\.ts:5`[\s\S]*t7 — `a\.ts:7`/);

    // A new jbot review of this head with another body: cannot tell, so no batch is sent twice.
    const unknown = flakyOctokit([502], {
      applied: [1],
      alter: () => '## J-Bot Code Review\nother',
    });
    assert.deepEqual(lines(await post(unknown.octokit, findings)), [5, 7]);
    assert.equal(unknown.state.batches, 1);
    for (const { state } of [applied, transient, late, rerun, down, unknown])
      assert.deepEqual(state.posted, [], 'no comment is posted on its own after such a failure');
  });
});

describe('formatPriorJbotThreadsForPrompt', () => {
  it('bounds the rendered block at the byte budget, dropping old fixed threads first', () => {
    // Count caps alone allow ≈133KB; the byte budget is the invariant-#4
    // backstop, and unresolved-first ordering makes it evict resolved threads.
    const thread = (index: number, isResolved: boolean): PriorJbotThread => ({
      id: `PRRT_${isResolved ? 'resolved' : 'open'}_${index}`,
      isResolved,
      replyToCommentId: index,
      path: 'src/example.ts',
      line: index + 1,
      body: `**P3** finding ${index} ${'b'.repeat(1000)}`,
      url: `https://github.com/example/repo/pull/1#discussion_r${index}`,
      replies: Array.from({ length: 5 }, (_, reply) => ({
        author: 'dev',
        body: `reply ${reply} ${'r'.repeat(800)}`,
        url: `https://github.com/example/repo/pull/1#discussion_r${index}${reply}`,
      })),
    });
    const threads = [
      { ...thread(0, true), declined: true },
      ...Array.from({ length: 19 }, (_, i) => thread(i + 1, true)),
      ...Array.from({ length: 3 }, (_, i) => thread(100 + i, false)),
    ];

    const prompt = formatPriorJbotThreadsForPrompt(threads);

    assert.ok(
      Buffer.byteLength(prompt, 'utf8') <= MAX_PRIOR_JBOT_THREADS_BYTES,
      `rendered block ${Buffer.byteLength(prompt, 'utf8')} bytes exceeds the budget`,
    );
    const openPositions = [102, 101, 100].map((index) =>
      prompt.indexOf(`### PRRT_open_${index}\n`),
    );
    assert.ok(openPositions[0] >= 0, 'newest open thread is shown');
    assert.deepEqual(
      openPositions,
      [...openPositions].sort((a, b) => a - b),
      'newest first',
    );
    assert.match(prompt, /Showing \d+ of 23 prior jbot-review threads/);
    // Declined beats fixed despite being oldest; among fixed, the oldest go first.
    assert.match(prompt, /PRRT_resolved_0\b/);
    assert.match(prompt, /PRRT_resolved_19\b/);
    assert.doesNotMatch(prompt, /PRRT_resolved_1\b/);
  });

  it('includes human thread replies so declined suggestions are not re-raised', () => {
    const thread: PriorJbotThread = {
      id: 'PRRT_example',
      isResolved: false,
      replyToCommentId: 1001,
      path: 'src/example/order-line.ts',
      line: 207,
      body: [
        '**P3** - Safe access pattern on config',
        '',
        'Consider using `line.config?.id ?? ""`.',
        '',
        '<!-- jbot-review:finding -->',
      ].join('\n'),
      url: 'https://github.com/example/repo/pull/1#discussion_r1001',
      replies: [
        {
          author: 'reviewer',
          body: [
            'Not applied: `config` is required on `LineDto`, and the backend contract test covers it.',
          ].join('\n'),
          url: 'https://github.com/example/repo/pull/1#discussion_r1002',
        },
      ],
    };

    const prompt = formatPriorJbotThreadsForPrompt([thread]);

    assert.match(prompt, /Thread replies:/);
    assert.match(prompt, /reviewer:/);
    assert.match(prompt, /Not applied: `config` is required/);
    assert.match(prompt, /do not re-post it and do not mark it addressed/);
    assert.doesNotMatch(prompt, /jbot-review:finding/);
    assert.match(prompt, /Canonical rules for these threads:/);
    assert.match(prompt, /unless a newer commit creates a materially different problem/);
    assert.match(prompt, /not re-raising an issue does not make it addressed/);
  });

  it('keeps only the latest thread replies in prompt context', () => {
    const thread: PriorJbotThread = {
      id: 'PRRT_example',
      isResolved: false,
      replyToCommentId: 1001,
      path: 'src/example.ts',
      line: 42,
      body: 'Original finding',
      url: 'https://github.com/example/repo/pull/1#discussion_r1',
      replies: Array.from({ length: 7 }, (_, index) => ({
        author: `reviewer-${index + 1}`,
        body: `reply ${index + 1}`,
        url: `https://github.com/example/repo/pull/1#discussion_r${index + 2}`,
      })),
    };

    const prompt = formatPriorJbotThreadsForPrompt([thread]);

    assert.match(prompt, /Thread replies: latest 5 of 7/);
    assert.doesNotMatch(prompt, /reply 1/);
    assert.doesNotMatch(prompt, /reply 2/);
    assert.match(prompt, /reply 3/);
    assert.match(prompt, /reply 7/);
  });
});

describe('postAddressedThreadReply', () => {
  it('posts a concise addressed reply with the hidden marker', async () => {
    let postedBody = '';
    const octokit = {
      rest: {
        pulls: {
          createReplyForReviewComment: async (params: { body: string }) => {
            postedBody = params.body;
          },
        },
      },
    };

    await postAddressedThreadReply({
      octokit: octokit as Parameters<typeof postAddressedThreadReply>[0]['octokit'],
      owner: 'acme',
      repo: 'widget',
      pullNumber: 12,
      thread: {
        id: 'PRRT_example',
        isResolved: false,
        replyToCommentId: 123,
        path: 'src/example.ts',
        line: 9,
        body: 'Prior finding',
        url: 'https://github.com/acme/widget/pull/12#discussion_r123',
        replies: [],
      },
      addressedByCommit: 'abcdef1234567890',
    });

    assert.equal(
      postedBody,
      [
        '✅ Addressed in [abcdef1](https://github.com/acme/widget/commit/abcdef1234567890).',
        '',
        '<!-- jbot-review:addressed -->',
      ].join('\n'),
    );
  });
});
