import {
  computeFinderTimeoutMs,
  computeRunDeadline,
  computeRetryTimeoutMs,
  computeVerificationTimeoutMs,
  computeEvidenceTimeoutMs,
  computeAuxiliaryGraceMs,
  wrapUpReserveMs,
  sharedPrefixLaunchDelayMs,
  SHARED_PREFIX_STAGGER_MS,
} from '../src/shared/time-budget.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  buildBody,
  requestFindingVerdicts,
  writeDiagnostics,
  buildSummaryScopeBlock,
  shouldSummarizeChangesSinceLastReview,
  buildMainShardFailureMessage,
  emitReviewTelemetry,
  formatReviewedWith,
  normalizeOptions,
  startLensPasses,
  startGuidelineComplianceCheck,
  startChangesSinceLastReviewSummary,
  renderReviewMetadataBlock,
  settleWithinGrace,
  takeSettledAuxiliary,
  runPrReview,
  runShardedReview,
  buildSlimVerifierContext,
  fallbackReviewParams,
} from '../src/shared/runner.ts';
import { defaultModelOptions } from '../src/shared/config.ts';
import { newFindingCount } from '../src/shared/filter.ts';
import { createTelemetryRecorder } from '../src/shared/telemetry.ts';
import type { Octokit } from '../src/shared/github.ts';
import { StaleReviewError } from '../src/shared/retry-policy.ts';
import { ModelRejectedError } from '../src/shared/model-fallback.ts';
import {
  limitReviewBackendSessions,
  type ReviewBackend,
} from '../src/shared/session-concurrency.ts';
import { Semaphore } from '../src/shared/opencode-session.ts';
import { completedReviewHead } from '../src/shared/github.ts';
import { auxiliaryBaselines } from '../src/shared/auxiliary-reuse.ts';
import { applyFindingVerdicts, selectFindingIndexes } from '../src/shared/filter.ts';
import type { Finding } from '../src/shared/types.ts';
import { IncompleteReviewError } from '../src/shared/types.ts';
import { measureReviewPrompt, reviewPromptBudget } from '../src/shared/review-plan.ts';
import { assembleFindingVerificationPrompt } from '../src/shared/prompt.ts';
import { budgetReviewBackend } from '../src/shared/prompt-budget.ts';

const PRIOR_JBOT_REVIEW = [
  '## J-Bot Code Review',
  '- earlier summary',
  '**Reviewed head:** `abc123def456`',
].join('\n');

const RESOLVED_JBOT_REVIEW = [
  '## J-Bot Code Review',
  '',
  '### Findings Summary',
  '',
  '| Total | P0 | P1 | P2 | P3 | nit |',
  '| ---: | ---: | ---: | ---: | ---: | ---: |',
  '| 1 | 0 | 0 | 1 | 0 | 0 |',
  '',
  '<!-- jbot-review:review -->',
].join('\n');

describe('buildSummaryScopeBlock', () => {
  it('no longer instructs shards to describe changes since the reviewed head', () => {
    const block = buildSummaryScopeBlock();
    assert.doesNotMatch(block, /reviewed head/i);
    assert.doesNotMatch(block, /Latest prior reviewed head/i);
  });

  it('keeps the scope guardrail and asks for conclusions only', () => {
    const block = buildSummaryScopeBlock();
    assert.match(block, /affect ONLY the text of the "summary" field/);
    assert.match(block, /findings always come from the complete PR diff/);
    assert.match(block, /review conclusions/i);
  });

  // Regression pins for the wording that originally leaked into review scope on
  // small models (the headline recall gap): never tell the model to diff or
  // review only the prior..head delta. The delta narrative now lives in a
  // separate non-finder pass, so the finder shards never see this framing.
  it('never tells the model to diff or review only the delta', () => {
    const block = buildSummaryScopeBlock();
    assert.doesNotMatch(block, /git log/i);
    assert.doesNotMatch(block, /git diff/i);
    assert.doesNotMatch(block, /summarize only/i);
    assert.doesNotMatch(block, /review only/i);
  });
});

describe('shouldSummarizeChangesSinceLastReview', () => {
  it('is false on the first review (no prior jbot reviews)', () => {
    assert.equal(shouldSummarizeChangesSinceLastReview([], 'fffeeeddd111'), false);
  });

  it('is false when the head is unchanged since the last review', () => {
    assert.equal(shouldSummarizeChangesSinceLastReview([PRIOR_JBOT_REVIEW], 'abc123def456'), false);
  });

  it('is true on a re-review with a real delta', () => {
    assert.equal(shouldSummarizeChangesSinceLastReview([PRIOR_JBOT_REVIEW], 'fffeeeddd111'), true);
  });
});

describe('buildBody', () => {
  const finding: Finding = { path: 'a.ts', line: 1, severity: 'P2', title: 't', body: 'b' };

  it('renders the changes-since block above the summary when findings are present', () => {
    const body = buildBody(
      '- Reworked archive path.',
      '- Verdict looks good.',
      [finding],
      [],
      'm',
      'o',
      'r',
    );
    assert.match(body, /## J-Bot Code Review/);
    assert.match(body, /\*\*Changes since last review\*\*/);
    assert.ok(
      body.indexOf('Changes since last review') < body.indexOf('Verdict looks good'),
      'block must precede the summary',
    );
  });

  it('keys every unverified concern in its trailer, past the shown ones, and escapes quoted markers', () => {
    const concerns = Array.from({ length: 101 }, (_, i) => ({
      ...finding,
      title: `Concern ${i} <!-- jbot-site:abc -->`,
      verificationUncertain: true,
    }));
    const body = buildBody('', '', concerns, [], 'm', 'o', 'r');
    assert.equal(newFindingCount(concerns, [{ id: 1, body }]), 0);
    assert.doesNotMatch(body.slice(0, body.lastIndexOf('\n')), /<!-- jbot-site:abc/);
  });

  it('omits the changes-since block (and header) when the text is empty', () => {
    const body = buildBody('', '- Verdict looks good.', [finding], [], 'm', 'o', 'r');
    assert.doesNotMatch(body, /Changes since last review/);
  });

  it('drops the per-shard verification narrative on a zero-findings review', () => {
    const body = buildBody(
      '',
      '- I verified the auth path and it is sound.',
      [],
      [],
      'm',
      'o',
      'r',
    );
    assert.doesNotMatch(body, /I verified the auth path/);
    assert.match(body, /No new findings/);
  });

  it('keeps the summary when there are findings to contextualize', () => {
    const body = buildBody('', '- Grouped finding summary.', [finding], [], 'm', 'o', 'r');
    assert.match(body, /Grouped finding summary/);
  });

  it('omits the summary block (no filler) when findings exist but the summary is empty', () => {
    const body = buildBody('', '', [finding], [], 'm', 'o', 'r');
    assert.doesNotMatch(body, /No summary provided/);
  });

  it('omits the summary block when every summary line is an all-clear verdict', () => {
    const body = buildBody(
      '',
      'No blocking findings in the assigned files.',
      [finding],
      [],
      'm',
      'o',
      'r',
    );
    assert.doesNotMatch(body, /No summary provided/);
    assert.doesNotMatch(body, /No blocking findings/);
  });

  it('keeps the changes-since block on a clean re-review even when the summary is dropped', () => {
    const body = buildBody(
      '- Rebased onto main.',
      '- low-value verification narrative.',
      [],
      [],
      'm',
      'o',
      'r',
    );
    assert.match(body, /\*\*Changes since last review\*\*/);
    assert.match(body, /Rebased onto main/);
    assert.doesNotMatch(body, /low-value verification narrative/);
  });

  it('collapses unresolved claims in the review body while preserving coverage provenance', () => {
    const uncertain: Finding = {
      ...finding,
      title: 'Unverified concern: Caller may be missing',
      kind: 'investigate',
      body: 'The caller was not supplied.\n\nOriginal reviewer hypothesis (unverified):\n\nLong hypothesis.',
    };
    const baseline = {
      session: 'review-interactions',
      head: 'a'.repeat(40),
      base: 'b'.repeat(40),
      policy: 'c'.repeat(64),
    };
    const body = buildBody(
      '',
      'Speculative summary must stay private',
      [uncertain],
      [uncertain],
      'model',
      'owner',
      'repo',
      'd'.repeat(40),
      undefined,
      undefined,
      undefined,
      [],
      {
        auxiliaryBaselines: [baseline],
        diagnosticsUrl: 'https://github.com/owner/repo/actions/runs/123#artifacts',
      },
    );
    assert.match(body, /<details>\n<summary>Unverified concerns \(1\)<\/summary>/);
    assert.match(body, /Caller may be missing/);
    assert.match(body, /The caller was not supplied/);
    assert.match(body, /Long hypothesis/);
    assert.ok(body.includes('https://github.com/owner/repo/actions/runs/123#artifacts'));
    assert.match(body, /unverified-findings.json/);
    assert.doesNotMatch(body, /Speculative summary must stay private|<!-- jbot-review:finding -->/);
    assert.match(body, /\| 1 \| 0 \| 0 \| 0 \| 0 \| 0 \| 1 \|/);
    assert.match(body, /Review state:\*\* Unverified concerns remain/);
    assert.deepEqual(auxiliaryBaselines(body), [baseline]);
    assert.equal(completedReviewHead(body), 'd'.repeat(40));
    assert.equal(uncertain.verificationUncertain, undefined);
  });
});

describe('session timeout budgeting', () => {
  it('reserves verification time without starving short finder budgets', () => {
    assert.equal(computeFinderTimeoutMs(0), undefined);
    assert.equal(computeFinderTimeoutMs(10), 285_000);
    assert.equal(computeFinderTimeoutMs(1), 15_000);
    assert.equal(computeFinderTimeoutMs(30), 24.5 * 60_000);
    assert.equal(computeFinderTimeoutMs(30, false), 29.5 * 60_000);
    assert.equal(computeFinderTimeoutMs(120), 30 * 60_000); // ceiling
  });

  it('gives verification what actually remains, or signals a skip', () => {
    assert.equal(computeVerificationTimeoutMs(0, 999_999), undefined);
    // 6m budget, 3m elapsed: 3m - 30s reserve = 150s remaining.
    assert.equal(computeVerificationTimeoutMs(6, 3 * 60_000), 150_000);
    // Nearly exhausted: skip signal (0), never a tiny unusable timeout.
    assert.equal(computeVerificationTimeoutMs(6, 6 * 60_000), 0);
    // Huge budget: capped at 10 minutes.
    assert.equal(computeVerificationTimeoutMs(120, 0), 10 * 60_000);
    assert.equal(computeEvidenceTimeoutMs(undefined), 5000);
    assert.equal(computeEvidenceTimeoutMs(60_000), 5000);
    assert.equal(computeEvidenceTimeoutMs(47_000), 2000);
    assert.equal(computeEvidenceTimeoutMs(45_000), 0);
    assert.equal(computeEvidenceTimeoutMs(5_000), 0);
    assert.equal(computeEvidenceTimeoutMs(-1), 0);
  });
});

describe('shard retry budgeting', () => {
  it('retries with the original timeout when no budget is set', () => {
    assert.equal(computeRetryTimeoutMs(undefined, 1_000, 390_000), 390_000);
    assert.equal(computeRetryTimeoutMs(undefined, 1_000, undefined), undefined);
  });

  it('caps the retry at the remaining budget', () => {
    const deadline = 600_000;
    // 4 minutes remain, finder timeout is 6.5 — retry gets the 4 minutes.
    assert.equal(computeRetryTimeoutMs(deadline, 360_000, 390_000), 240_000);
    // Plenty remains — retry keeps the finder timeout.
    assert.equal(computeRetryTimeoutMs(deadline, 100_000, 390_000), 390_000);
  });

  it('skips the retry when under a usable minute remains', () => {
    assert.equal(computeRetryTimeoutMs(600_000, 550_000, 390_000), 0);
    assert.equal(computeRetryTimeoutMs(600_000, 700_000, 390_000), 0);
  });
});

describe('computeRunDeadline', () => {
  it('derives a shared finder deadline with verification reserved', () => {
    assert.equal(computeRunDeadline(10, 1_000_000), 1_000_000 + 285_000);
    assert.equal(computeRunDeadline(10, 1_000_000, false), 1_000_000 + 570_000);
    assert.equal(computeRunDeadline(0, 1_000_000), undefined);
  });
});

describe('buildMainShardFailureMessage', () => {
  it('makes partial main-review coverage a fatal error', () => {
    const message = buildMainShardFailureMessage(1, 2, new Error('git diff failed'));

    assert.match(message, /1 of 2 main review shard\(s\) failed/);
    assert.match(message, /refusing to post partial review coverage/);
    assert.match(message, /git diff failed/);
  });

  it('labels a missing error as unknown', () => {
    const message = buildMainShardFailureMessage(2, 3, undefined);

    assert.match(message, /2 of 3 main review shard\(s\) failed/);
    assert.match(message, /First failure: unknown error/);
  });

  it('stringifies a non-Error failure value', () => {
    const message = buildMainShardFailureMessage(1, 4, 'provider 429');

    assert.match(message, /First failure: provider 429/);
  });
});

describe('renderReviewMetadataBlock', () => {
  it('renders collapsed review metadata with model and token counters', () => {
    const block = renderReviewMetadataBlock(
      'opencode/deepseek-v4-flash-free',
      {
        models: ['opencode/deepseek-v4-flash-free'],
        input: 100,
        output: 20,
        reasoning: 30,
        cacheRead: 40,
        cacheWrite: 50,
        costUsd: 1.23456,
        estimatedCostUsd: 0.75,
        creditCost: 2.5,
        acuCost: 3,
      },
      'low',
    ).join('\n');

    assert.match(block, /^<details>/m);
    assert.doesNotMatch(block, /<details open>/);
    assert.match(block, /<summary>Review metadata<\/summary>/);
    assert.match(block, /model=opencode\/deepseek-v4-flash-free/);
    // The effort A/B arm identity; absent when the engine ignores the option
    // (the other cases below pass no effort and must not render the line).
    assert.match(block, /model=.*\nreasoning effort=low\n/);
    // A non-token value must not reach the fenced block (markdown injection).
    const injected = renderReviewMetadataBlock(
      'opencode/deepseek-v4-flash-free',
      { models: [], input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      'low\n```\n# pwned',
    ).join('\n');
    assert.doesNotMatch(injected, /reasoning effort|pwned/);
    assert.match(block, /input=100/);
    assert.match(block, /output=20/);
    assert.match(block, /reasoning=30/);
    assert.match(block, /cache read=40/);
    assert.match(block, /cache write=50/);
    assert.match(block, /cost usd=1\.2346/);
    assert.match(block, /estimated cost usd=0\.7500/);
    assert.match(block, /credit cost=2\.5000/);
    assert.match(block, /acu cost=3/);
  });

  it('renders decode tps per timed model, unlabelled for a single model', () => {
    const usage = { input: 1, output: 300, reasoning: 100, cacheRead: 0, cacheWrite: 0 };
    const single = renderReviewMetadataBlock('ds', {
      ...usage,
      models: ['ds'],
      generation: { ds: { tokens: 400, ms: 5000 } },
    }).join('\n');
    assert.match(single, /\ndecode tps=80\n/);
    const mixed = renderReviewMetadataBlock('ds', {
      ...usage,
      models: ['ds', 'aux'],
      generation: { ds: { tokens: 400, ms: 5000 }, aux: { tokens: 0, ms: 0 } },
    }).join('\n');
    assert.match(mixed, /\ndecode tps=ds 80\n/);
    assert.doesNotMatch(
      renderReviewMetadataBlock('ds', { ...usage, models: ['ds'] }).join('\n'),
      /tps/,
    );
  });

  it('labels aggregate totals with every model that contributed usage', () => {
    const block = renderReviewMetadataBlock('openai/gpt-5', {
      models: ['openai/gpt-5', 'opencode-go/minimax-m3'],
      input: 100,
      output: 20,
      reasoning: 30,
      cacheRead: 40,
      cacheWrite: 50,
    }).join('\n');

    assert.match(block, /models=openai\/gpt-5, opencode-go\/minimax-m3/);
    assert.doesNotMatch(block, /model=openai\/gpt-5\ninput=100/);
  });

  it('includes the main model even when only aux providers report token usage', () => {
    const block = renderReviewMetadataBlock('devin/glm-5.2', {
      models: ['opencode/deepseek-v4-flash-free'],
      input: 100,
      output: 20,
      reasoning: 30,
      cacheRead: 40,
      cacheWrite: 50,
    }).join('\n');

    assert.match(block, /models=devin\/glm-5\.2, opencode\/deepseek-v4-flash-free/);
  });

  it('omits non-finite cost totals from review metadata', () => {
    const block = renderReviewMetadataBlock('opencode/deepseek-v4-flash-free', {
      models: ['opencode/deepseek-v4-flash-free'],
      input: 100,
      output: 20,
      reasoning: 30,
      cacheRead: 40,
      cacheWrite: 50,
      costUsd: Infinity,
      estimatedCostUsd: Infinity,
      creditCost: NaN,
      acuCost: -Infinity,
    }).join('\n');

    assert.match(block, /input=100/);
    assert.doesNotMatch(block, /cost usd=/);
    assert.doesNotMatch(block, /estimated cost usd=/);
    assert.doesNotMatch(block, /credit cost=/);
    assert.doesNotMatch(block, /acu cost=/);
  });

  it('omits the block when token usage was unavailable', () => {
    assert.deepEqual(renderReviewMetadataBlock('opencode/deepseek-v4-flash-free'), []);
  });
});

describe('formatReviewedWith', () => {
  it('mentions auxiliary models when they differ from the main reviewer', () => {
    assert.equal(
      formatReviewedWith('devin/glm-5.2', {
        models: ['opencode/deepseek-v4-flash-free'],
        input: 100,
        output: 20,
        reasoning: 30,
        cacheRead: 40,
        cacheWrite: 50,
      }),
      'Reviewed with `devin/glm-5.2`; auxiliary sessions used `opencode/deepseek-v4-flash-free`.',
    );
  });

  it('names the engine per model when the map is supplied (mixed engines)', () => {
    // The model prefix no longer implies the engine — opencode/… runs on pi.
    assert.equal(
      formatReviewedWith(
        'devin/glm-5.2',
        {
          models: ['opencode/deepseek-v4-flash-free'],
          input: 1,
          output: 1,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
        { 'devin/glm-5.2': 'devin', 'opencode/deepseek-v4-flash-free': 'pi' },
      ),
      'Reviewed with `devin/glm-5.2` via devin; auxiliary sessions used `opencode/deepseek-v4-flash-free` via pi.',
    );
  });
});

describe('buildSlimVerifierContext (TASK-065 arm)', () => {
  it('carries the claim-checking context and none of the finder supplements', () => {
    // A probe measured the full-context verifier prompt at ~50K uncached input
    // tokens; the slim contract keeps what verdicts cite and drops the rest.
    const context = buildSlimVerifierContext({
      pullTitle: 'Add retry logic',
      pullBody: 'Fixes the backoff.',
      changedFiles: ['src/a.ts'],
      linkedIssues: [{ number: 7, title: 'Retries drop', body: 'details' }],
      linkedIssuesOmitted: 0,
      auxDiffBlockText: '## Diff hunks\nDIFF_SENTINEL',
    });

    assert.match(context, /author-controlled and UNTRUSTED/); // untrusted-note guard
    assert.match(context, /Add retry logic/);
    assert.match(context, /#7: Retries drop/);
    assert.match(context, /- src\/a\.ts/);
    assert.match(context, /DIFF_SENTINEL/);
    assert.match(context, /## Commits\n\(none\)/);
    assert.doesNotMatch(context, /Prior review comments/);
    assert.doesNotMatch(context, /Summary instructions/);
    assert.doesNotMatch(context, /Review focus/);
    // Invariant #4: the slim contract names what it omitted.
    assert.match(context, /Omitted for verification: commits, prior review comments/);
    assert.ok(
      context.indexOf('Omitted for verification: commits') < context.indexOf('DIFF_SENTINEL'),
      'disclosure precedes the diff so hunks stay last',
    );
  });
});

describe('runShardedReview retry policy (TASK-150/155)', () => {
  const shardPlan = {
    label: 'review',
    context: 'ctx',
    assignedFiles: ['a.ts'],
    diffCoverage: {
      assignedFiles: 1,
      completeFiles: 1,
      truncatedFiles: 0,
      omittedFiles: 0,
      bytes: 3,
    },
  };
  const okResult = { summary: 'ok', findings: [] };
  const backendThrowingOnce = (message: string, calls: string[]) =>
    ({
      name: 'fake',
      runReview: async (
        _m: string,
        context: string,
        _g: string,
        _log: unknown,
        options: Parameters<ReviewBackend['runReview']>[4],
      ) => {
        assert.equal(options?.deadlineAt, 9_000_000_000_000);
        assert.deepEqual(options?.modelOptions, { reasoningEffort: 'medium' });
        calls.push(context);
        if (calls.length === 1) throw new Error(message);
        return okResult;
      },
    }) as unknown as ReviewBackend;
  const run = (backend: ReviewBackend, staleCheck?: () => Promise<Error | undefined>) =>
    runShardedReview({
      backend,
      model: 'fake/model',
      modelOptions: { reasoningEffort: 'medium' },
      deadlineAt: 9_000_000_000_000,
      guidelinesForPrompt: '',
      shardPlans: [shardPlan],
      changedFiles: ['a.ts'],
      log: () => {},
      ...(staleCheck ? { staleCheck } : {}),
    });

  it('separates sweep cache identity and never caches an incomplete sweep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-sweep-cache-'));
    let calls = 0;
    let complete = false;
    const backend = {
      name: 'fake',
      runReview: async (
        _model: string,
        _context: string,
        _guides: string,
        _log: unknown,
        options?: Parameters<ReviewBackend['runReview']>[4],
      ) => {
        calls++;
        options?.guidelineSweep?.onCoverage?.({
          session: 'guideline-sweep-review',
          state: complete ? 'completed' : 'failed',
        });
        return okResult;
      },
    } as unknown as ReviewBackend;
    const invoke = (sweepGuidelines?: string) =>
      runShardedReview({
        backend,
        model: 'fake/model',
        guidelinesForPrompt: 'guides',
        sweepGuidelines,
        shardPlans: [shardPlan],
        changedFiles: ['a.ts'],
        log: () => {},
        cache: { dir, headSha: 'abc', config: 'same' },
      });
    try {
      await invoke();
      await invoke();
      assert.equal(calls, 1);
      await invoke('full guides');
      await invoke('full guides');
      assert.equal(calls, 3);
      complete = true;
      await invoke('full guides');
      await invoke('full guides');
      assert.equal(calls, 4);
      await invoke('different full guidelines');
      assert.equal(calls, 5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips the retry for deterministic failures and keeps it for transient ones', async () => {
    // A deterministic failure re-buys the same error — the INC-001 waste class.
    const authCalls: string[] = [];
    await assert.rejects(
      run(backendThrowingOnce('401 Unauthorized', authCalls)),
      /refusing to post partial review coverage/,
    );
    assert.equal(authCalls.length, 1);

    const rejectedCalls: string[] = [];
    await assert.rejects(
      run(
        backendThrowingOnce(
          'Upstream request failed: This Go model trains on request data.',
          rejectedCalls,
        ),
      ),
      (error: unknown) =>
        error instanceof ModelRejectedError &&
        /refusing to post partial review coverage/.test(error.message) &&
        error.rejections[0]?.model === 'fake/model' &&
        error.rejections[0]?.rejection === 'privacy-setting',
    );
    assert.equal(rejectedCalls.length, 1);

    const transientCalls: string[] = [];
    const result = await run(
      backendThrowingOnce('The API server encountered an error', transientCalls),
    );
    assert.equal(transientCalls.length, 2);
    assert.deepEqual(result, { summary: 'ok', findings: [] });
  });

  it('posts a page that timed out or came back empty after its retry under a coverage gap', async () => {
    for (const message of [
      'commandcode review prompt timed out after 1380s (model=fake/model)',
      'vibe review returned an empty review without opening a file',
    ]) {
      const calls: string[] = [];
      const backend = {
        name: 'fake',
        runReview: async (_m: string, context: string) => {
          calls.push(context);
          throw new Error(message);
        },
      } as unknown as ReviewBackend;
      assert.deepEqual(await run(backend), {
        summary: '',
        findings: [],
        coverageGap: { label: 'review', reason: '1 of 1 page cut off, timed out or empty' },
      });
      assert.deepEqual(calls, ['ctx', 'ctx']);
    }
  });

  it('skips the identical-prompt retry for context-length failures', async () => {
    const calls: string[] = [];
    await assert.rejects(
      run(backendThrowingOnce('maximum context length exceeded', calls)),
      /refusing to post partial review coverage/,
    );
    assert.equal(calls.length, 1);
  });
  it('checks PR freshness before a retry of a long attempt and aborts stale runs', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const staleCalls: string[] = [];
    const calls: string[] = [];
    const backend = {
      name: 'fake',
      runReview: async () => {
        calls.push('attempt');
        t.mock.timers.tick(61_000);
        throw new Error('The API server encountered an error');
      },
    } as unknown as ReviewBackend;

    await assert.rejects(
      run(backend, async () => {
        staleCalls.push('checked');
        return new StaleReviewError('merged');
      }),
      (error: unknown) => error instanceof StaleReviewError && error.reason === 'merged',
    );
    assert.deepEqual(staleCalls, ['checked']);
    assert.equal(calls.length, 1);
  });

  it('retries when the freshness check reports the PR unchanged, and skips it on short attempts', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const staleCalls: string[] = [];
    const slowTransient = {
      name: 'fake',
      runReview: (() => {
        let first = true;
        return async () => {
          if (first) {
            first = false;
            t.mock.timers.tick(61_000);
            throw new Error('socket hang up');
          }
          return okResult;
        };
      })(),
    } as unknown as ReviewBackend;
    await run(slowTransient, async () => {
      staleCalls.push('checked');
      return undefined;
    });
    assert.deepEqual(staleCalls, ['checked']);

    // A sub-minute attempt cannot have outlived the PR state; no fetch.
    const fastCalls: string[] = [];
    await run(backendThrowingOnce('socket hang up', fastCalls), async () => {
      staleCalls.push('unexpected');
      return undefined;
    });
    assert.equal(fastCalls.length, 2);
    assert.deepEqual(staleCalls, ['checked']);
  });
});

describe('runPrReview local mode and early exits', () => {
  // Blank workspace skips ensureGitSafeDirectory, so tests never touch the
  // developer's global git config.
  const base = {
    owner: 'local',
    repo: 'local',
    pullNumber: 0,
    pullTitle: 'local review',
    pullBody: '',
    workspace: '',
    model: 'opencode/test-model',
    apiKey: 'test-key',
  };

  it('throws when localDiff is provided without dryRun', async () => {
    await assert.rejects(
      runPrReview({
        ...base,
        localDiff: { files: [], commits: [] },
        options: {},
        log: () => {},
      }),
      /dryRun/,
    );
  });

  // A GitHub-backed run with no client fails with the accurate reason, not the
  // local-mode Proxy's misleading message.
  it('throws a clear error when neither octokit nor localDiff is provided', async () => {
    await assert.rejects(
      runPrReview({ ...base, options: { dryRun: true }, log: () => {} }),
      /octokit client unless localDiff/,
    );
  });

  it('requires a head SHA for GitHub-backed reviews', async () => {
    await assert.rejects(
      runPrReview({
        ...base,
        octokit: {} as Octokit,
        options: { dryRun: true },
        log: () => {},
      }),
      /requires headSha/,
    );
  });

  it('reruns a pooled review on the next draw with its credential and default options', () => {
    const logs: string[] = [];
    const state = {
      startedAt: 0,
      rejections: [{ model: 'opencode-go/muse', rejection: 'privacy-setting' as const }],
      fallbacks: [],
    };
    const params = {
      ...base,
      model: 'opencode-go/muse',
      options: {
        modelPool: ['opencode-go/muse', 'commandcode/deepseek'],
        auxModel: 'opencode-go/muse',
        poolCredentials: new Map([
          ['opencode-go', { apiKey: 'go-key' }],
          ['commandcode', { apiKey: 'cc-key', baseURL: 'https://cc.test' }],
        ]),
        modelOptions: { reasoningEffort: 'high' },
      },
      log: (message: string) => logs.push(message),
    };
    const next = fallbackReviewParams(params, state);
    assert.equal(next?.model, 'commandcode/deepseek');
    assert.equal(next?.apiKey, 'cc-key');
    assert.equal(next?.baseURL, 'https://cc.test');
    assert.equal(next?.options?.auxModel, 'commandcode/deepseek');
    assert.equal(next?.options?.auxApiKey, '');
    assert.deepEqual(next?.options?.modelOptions, defaultModelOptions('commandcode', 'deepseek'));
    assert.deepEqual(logs, [
      'Model fallback (main): opencode-go/muse → commandcode/deepseek (privacy-setting).',
      'Model fallback (auxiliary): opencode-go/muse → commandcode/deepseek (privacy-setting).',
    ]);

    const explicit = { ...params, options: { ...params.options, modelOptionsExplicit: true } };
    assert.deepEqual(fallbackReviewParams(explicit, state)?.options?.modelOptions, {
      reasoningEffort: 'high',
    });
    // A single-model config keeps today's failure.
    const single = { ...params, options: { ...params.options, modelPool: ['opencode-go/muse'] } };
    assert.equal(fallbackReviewParams(single, state), undefined);
  });

  it('skips a stale GitHub run before listing files', async () => {
    let listedFiles = false;
    const logs: string[] = [];
    const octokit = {
      rest: {
        pulls: {
          get: async () => ({
            data: { state: 'open', merged: false, head: { sha: 'new-head' } },
          }),
          listFiles: async () => {
            listedFiles = true;
            return { data: [] };
          },
        },
      },
    } as unknown as Octokit;

    await runPrReview({
      ...base,
      octokit,
      headSha: 'old-head',
      options: { dryRun: true },
      log: (message) => logs.push(message),
    });

    assert.equal(listedFiles, false);
    assert.ok(
      logs.some((message) => /Skipping stale review before startup: head moved/.test(message)),
    );
  });

  // No `octokit` at all: the runner's internal landmine Proxy throws on ANY
  // property access, so completing proves local mode performs zero GitHub
  // calls on this path — structurally, not by mock bookkeeping.
  it('completes a doc-only local dry run with no octokit and no GitHub access', async () => {
    const logs: string[] = [];
    await runPrReview({
      ...base,
      localDiff: {
        files: [{ filename: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b' }],
        commits: [],
      },
      options: { dryRun: true, skipDocOnly: true },
      log: (msg) => logs.push(msg),
    });
    assert.ok(logs.some((msg) => /doc-only/i.test(msg)));
  });

  it('completes with zero reviewable local files with no octokit', async () => {
    const logs: string[] = [];
    await runPrReview({
      ...base,
      localDiff: { files: [{ filename: 'img.png' }], commits: [] },
      options: { dryRun: true },
      log: (msg) => logs.push(msg),
    });
    assert.ok(logs.some((msg) => /no reviewable files/i.test(msg)));
  });

  it('finalizes resolved reviews without invalidating an older approval', async () => {
    const scenarios = [
      {
        name: 'no reviewable files',
        files: [{ filename: 'image.png', changes: 0 }],
        reviewBody: RESOLVED_JBOT_REVIEW,
        expectedBodyUpdates: 1,
      },
      {
        name: 'doc-only',
        files: [{ filename: 'README.md', patch: '@@ -1 +1 @@\n-a\n+b', changes: 2 }],
        reviewBody: `${RESOLVED_JBOT_REVIEW}\n<!-- jbot-review:compacted -->`,
        expectedBodyUpdates: 0,
      },
      {
        name: 'full review that fails before posting',
        files: [{ filename: 'src/a.ts', patch: '@@ -1 +1 @@\n-a\n+b', changes: 2 }],
        reviewBody: `${RESOLVED_JBOT_REVIEW}\n<!-- jbot-review:compacted -->`,
        expectedBodyUpdates: 0,
        // The empty workspace fails the checkout read after the early finalize.
        rejects: /ENOENT/,
      },
    ];

    for (const scenario of scenarios) {
      const listFiles = {};
      const listReviews = {};
      const listReviewComments = {};
      const updatedBodies: string[] = [];
      const minimizedReviewIds: string[] = [];
      const createdReviewEvents: string[] = [];
      const octokit = {
        rest: {
          pulls: {
            listFiles,
            listReviews,
            listReviewComments,
            createReview: async ({ event }: { event: string }) => {
              createdReviewEvents.push(event);
            },
            updateReview: async ({ body }: { body: string }) => updatedBodies.push(body),
          },
        },
        paginate: async (endpoint: unknown) => {
          if (endpoint === listFiles) return scenario.files;
          if (endpoint === listReviews) {
            return [
              {
                id: 77,
                node_id: 'PRR_77',
                user: { login: 'jbot' },
                body: scenario.reviewBody,
                state: 'APPROVED',
                commit_id: 'old-head',
              },
            ];
          }
          if (endpoint === listReviewComments) {
            return [
              {
                id: 100,
                user: { login: 'jbot' },
                pull_request_review_id: 77,
                in_reply_to_id: null,
              },
            ];
          }
          throw new Error('unexpected pagination endpoint');
        },
        graphql: async (query: string, variables?: { reviewNodeId?: string; ids?: string[] }) => {
          if (query.includes('minimizeComment')) {
            minimizedReviewIds.push(variables!.reviewNodeId!);
            return {};
          }
          if (query.includes('JbotReviewMinimization')) {
            assert.deepEqual(variables, { ids: ['PRR_77'] });
            return { nodes: [{ id: 'PRR_77', isMinimized: false }] };
          }
          return {
            viewer: { login: 'jbot' },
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
                          {
                            databaseId: 100,
                            body: 'finding\n\n<!-- jbot-review:finding -->',
                            url: 'https://github.com/acme/widget/pull/1#discussion_r100',
                            author: { login: 'jbot' },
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

      const run = runPrReview({
        ...base,
        octokit: octokit as unknown as Octokit,
        headSha: 'headsha',
        options: { autoApprove: true, skipDocOnly: true },
        log: () => {},
      });
      if ('rejects' in scenario) await assert.rejects(run, scenario.rejects, scenario.name);
      else await run;

      assert.equal(updatedBodies.length, scenario.expectedBodyUpdates, scenario.name);
      if (updatedBodies[0]) {
        assert.match(updatedBodies[0], /All 1 review thread resolved/, scenario.name);
      }
      assert.deepEqual(minimizedReviewIds, ['PRR_77'], scenario.name);
      assert.deepEqual(createdReviewEvents, [], scenario.name);
    }
  });

  // Pins the production seam: without localDiff, the diff still comes from
  // listPrFiles (octokit.paginate), byte-identical to the pre-seam behavior.
  it('reaches the GitHub diff without reading approval state when auto-approve is off', async () => {
    const sentinel = new Error('listPrFiles reached');
    const fake = {
      rest: { pulls: { listFiles: {} } },
      paginate: () => Promise.reject(sentinel),
    } as unknown as Octokit;
    await assert.rejects(
      runPrReview({
        ...base,
        octokit: fake,
        headSha: 'headsha',
        options: {},
        log: () => {},
      }),
      (error: unknown) => error === sentinel,
    );
  });

  it('loads addressed commits without enhanced context and tolerates lookup failure', async () => {
    const logs: string[] = [];
    let commitFetches = 0;
    const octokit = {
      auth: async () => ({}),
      rest: { pulls: { listFiles: 'files', listReviews: 'reviews', listCommits: 'commits' } },
      paginate: async (endpoint: string) => {
        if (endpoint === 'files') return [{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }];
        if (endpoint === 'commits') {
          commitFetches++;
          throw new Error('unavailable');
        }
        return [];
      },
      graphql: async () => ({
        viewer: { login: 'jbot' },
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  id: 'thread',
                  isResolved: false,
                  path: 'a.ts',
                  line: 1,
                  comments: {
                    nodes: [
                      {
                        databaseId: 1,
                        body: 'bug<!-- jbot-review:finding -->',
                        author: { login: 'jbot' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      }),
    } as unknown as Octokit;
    const workspace = mkdtempSync(join(tmpdir(), 'jbot-addressed-'));
    const gitConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(workspace, 'gitconfig');
    try {
      await assert.rejects(
        runPrReview({
          ...base,
          workspace,
          octokit,
          headSha: 'head',
          apiKey: '',
          options: { dryRun: true, sdkEngine: 'opencode', enhancedContext: false },
          log: (message) => logs.push(message),
        }),
        /Missing API key for provider/,
      );
      assert.equal(commitFetches, 1);
      assert.ok(
        logs.some((message) => message.startsWith('Commits unavailable for addressed checks')),
      );
    } finally {
      if (gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = gitConfig;
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('starts independent context fetches before commits settle and preserves fatal failures', async () => {
    const sentinel = new Error('commits unavailable');
    const started: string[] = [];
    const octokit = {
      auth: async () => ({}),
      rest: {
        pulls: {
          get: async () => ({ data: { state: 'open', merged: false, head: { sha: 'head' } } }),
          listFiles: 'files',
          listReviews: 'reviews',
          listCommits: 'commits',
        },
        checks: { listForRef: 'checks' },
      },
      paginate: async (endpoint: string) => {
        if (endpoint === 'files') return [{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }];
        if (endpoint === 'reviews') return [];
        started.push(endpoint);
        if (endpoint === 'commits') {
          return new Promise((_, reject) => setImmediate(() => reject(sentinel)));
        }
        return [];
      },
      graphql: async (query: string) => {
        if (query.includes('ClosingIssues')) started.push('issues');
        return { viewer: { login: 'jbot' } };
      },
    } as unknown as Octokit;

    const workspace = mkdtempSync(join(tmpdir(), 'jbot-startup-'));
    const gitConfig = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = join(workspace, 'gitconfig');
    try {
      await assert.rejects(
        runPrReview({
          ...base,
          workspace,
          octokit,
          headSha: 'head',
          options: { dryRun: true, sdkEngine: 'opencode', enhancedContext: true },
          log: () => {},
        }),
        (error: unknown) => error === sentinel,
      );
      assert.deepEqual(new Set(started), new Set(['commits', 'issues', 'checks']));
    } finally {
      if (gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = gitConfig;
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe('emitReviewTelemetry sink', () => {
  const finding: Finding = { path: 'a.ts', line: 1, severity: 'P1', title: 't', body: 'b' };

  it('does nothing when telemetry is disabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-tel-off-'));
    try {
      const logs: string[] = [];
      emitReviewTelemetry(createTelemetryRecorder(false), dir, (m) => logs.push(m));
      assert.equal(logs.length, 0, 'no log line when disabled');
      assert.throws(() => readFileSync(join(dir, '.jbot-review', 'telemetry.jsonl')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes a JSONL file and logs a disposition summary when enabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-tel-on-'));
    try {
      const rec = createTelemetryRecorder(true);
      const [f] = rec.produced('review', [finding]);
      for (const stage of ['gated', 'deduped', 'suppressed', 'verified', 'filtered'] as const) {
        rec.snapshot(stage, [f]);
      }
      rec.route({ inline: [f], fileLevel: [], orphaned: [], rescued: [], anchorMissed: [] });

      const logs: string[] = [];
      emitReviewTelemetry(rec, dir, (m) => logs.push(m));

      assert.ok(logs.some((l) => /Telemetry: 1 finding\(s\).*posted-inline/.test(l)));
      const written = readFileSync(join(dir, '.jbot-review', 'telemetry.jsonl'), 'utf8');
      assert.match(written, /"disposition":"posted-inline"/);
      const telemetryDirectory = join(dir, 'launcher-artifacts');
      emitReviewTelemetry(rec, join(dir, 'target-workspace'), () => {}, telemetryDirectory);

      assert.match(
        readFileSync(join(telemetryDirectory, 'telemetry.jsonl'), 'utf8'),
        /"disposition":"posted-inline"/,
      );
      assert.throws(() =>
        readFileSync(join(dir, 'target-workspace', '.jbot-review', 'telemetry.jsonl')),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails open (logs, does not throw) when the file cannot be written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-tel-bad-'));
    try {
      // Make a workspace path whose parent is a FILE, so mkdir hits ENOTDIR.
      writeFileSync(join(dir, 'blocker'), 'x');
      const rec = createTelemetryRecorder(true);
      rec.produced('review', [finding]);
      const logs: string[] = [];
      assert.doesNotThrow(() =>
        emitReviewTelemetry(rec, join(dir, 'blocker'), (m) => logs.push(m)),
      );
      assert.ok(logs.some((l) => /telemetry write skipped/.test(l)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('normalizeOptions defaults', () => {
  it('keeps auto approval opt-in', () => {
    assert.equal(normalizeOptions(undefined).autoApprove, false);
    assert.equal(normalizeOptions({ autoApprove: true }).autoApprove, true);
  });

  it('keeps the experiment arms off and the widen policy conservative by default', () => {
    const defaults = normalizeOptions(undefined);
    assert.equal(defaults.guidelineWiden, 'auto');
    assert.equal(defaults.dynamicFanout, true);
    assert.equal(defaults.verifierSlimContext, false);
    assert.equal(defaults.verifyOverlapGrace, false);
    assert.equal(defaults.sharedPrefixPrompt, false);
    assert.equal(defaults.guidelineSweep, false);
    assert.equal(
      normalizeOptions({ guidelineSweep: true, dynamicFanout: true }).guidelineSweep,
      true,
    );
    assert.equal(
      normalizeOptions({ guidelineSweep: true, guidelinePass: false }).guidelineSweep,
      false,
    );
  });

  it('keeps SDK routing automatic unless an entrypoint supplies the override', () => {
    assert.equal(normalizeOptions(undefined).sdkEngine, '');
    assert.equal(normalizeOptions({ sdkEngine: 'opencode' }).sdkEngine, 'opencode');
  });

  it('uses the bounded default for omitted or nonpositive session caps', () => {
    assert.equal(normalizeOptions(undefined).maxConcurrentSessions, 3);
    assert.equal(normalizeOptions({}).maxConcurrentSessions, 3);
    assert.equal(normalizeOptions({ maxConcurrentSessions: 0 }).maxConcurrentSessions, 3);
    assert.equal(normalizeOptions({ maxConcurrentSessions: -1 }).maxConcurrentSessions, 3);
    assert.equal(normalizeOptions({ maxConcurrentSessions: 5 }).maxConcurrentSessions, 5);
  });

  it('defaults the measurement-loop flags on, with working opt-outs', () => {
    assert.equal(normalizeOptions(undefined).reviewTelemetry, true);
    assert.equal(normalizeOptions(undefined).evidenceQuotes, true);
    assert.equal(normalizeOptions({ reviewTelemetry: false }).reviewTelemetry, false);
    assert.equal(normalizeOptions({ evidenceQuotes: false }).evidenceQuotes, false);
  });

  it('keeps the shard cache off without an operator-configured external path', () => {
    // Security property: a default-on cache would read from the PR-controlled
    // workspace, letting a PR forge its own cached "clean" shard result.
    assert.equal(normalizeOptions(undefined).shardCachePath, '');
  });

  it('enables embedded-first prompts and native CommandCode tools with explicit opt-outs', () => {
    assert.equal(normalizeOptions(undefined).commandCodeTools, true);
    assert.equal(normalizeOptions({ commandCodeTools: false }).commandCodeTools, false);
    assert.equal(normalizeOptions(undefined).embeddedFirstPrompt, true);
    assert.equal(normalizeOptions({ embeddedFirstPrompt: false }).embeddedFirstPrompt, false);
  });

  it('runs the guideline pass by default in every entry mode, with a working opt-out', () => {
    // Local/app/worker never set guidelinePass; this default is what turns the
    // compliance session on there. Pinned after a misread claimed otherwise.
    assert.equal(normalizeOptions(undefined).guidelinePass, true);
    assert.equal(normalizeOptions({}).guidelinePass, true);
    assert.equal(normalizeOptions({ guidelinePass: false }).guidelinePass, false);
  });
});

describe('wrapUpReserveMs', () => {
  it('holds back a fifth of a budget for the wrap-up turn, capped and floored', () => {
    assert.equal(wrapUpReserveMs(300_000), 60_000);
    assert.equal(wrapUpReserveMs(600_000), 90_000);
    // The floor is measured after the margin: 45 s must remain for the answer.
    assert.equal(wrapUpReserveMs(250_000), 50_000);
    assert.equal(wrapUpReserveMs(249_999), 0);
    assert.equal(wrapUpReserveMs(0), 0);
  });
});

describe('settleWithinGrace', () => {
  const session = <T>(promise: Promise<T>, settled = false) => ({
    label: 'lens',
    promise,
    isSettled: () => settled,
  });

  it('abandons a session that outlives the grace, and logs why', async () => {
    const logs: string[] = [];
    const stuck = new Promise<number[]>(() => {});

    assert.deepEqual(await settleWithinGrace(session(stuck), [], (m) => logs.push(m), 5), []);
    assert.match(logs.join('\n'), /lens still running .* after the main review; abandoning it/);
  });

  it('aborts the underlying session on abandonment, settle-first (TASK-076/077)', async () => {
    // The fallback resolves before the abort fires (RISK-007), and sessions
    // that settled on their own — success or failure — are never aborted.
    const abandoned: string[] = [];
    const stuck = new Promise<number[]>(() => {});
    assert.deepEqual(
      await settleWithinGrace(
        session(stuck),
        [],
        () => {},
        5,
        () => abandoned.push('stuck'),
      ),
      [],
    );
    assert.deepEqual(abandoned, ['stuck']);

    await settleWithinGrace(
      session(Promise.resolve([1])),
      [],
      () => {},
      1000,
      () => abandoned.push('done'),
    );
    const failed = Promise.reject(new Error('boom'));
    failed.catch(() => {});
    await settleWithinGrace(
      session(failed),
      [],
      () => {},
      1000,
      () => abandoned.push('failed'),
    );
    await settleWithinGrace(
      session(Promise.resolve(['kept']), true),
      [],
      () => {},
      0,
      () => abandoned.push('settled'),
    );
    assert.deepEqual(abandoned, ['stuck']);
  });

  it('asks the backend to wrap up before the grace ends and keeps a result that lands in the reserve', async () => {
    const events: string[] = [];
    let resolveStuck!: (value: string[]) => void;
    const stuck = new Promise<string[]>((resolve) => {
      resolveStuck = resolve;
    });
    const wrapUp = {
      reserveMs: 30,
      finalize: (budgetMs: number) => {
        events.push(`finalize:${budgetMs}`);
        setTimeout(() => resolveStuck(['wrapped']), 5);
        return 1;
      },
    };
    assert.deepEqual(
      await settleWithinGrace(
        session(stuck),
        [],
        () => {},
        60,
        () => events.push('abandon'),
        wrapUp,
      ),
      ['wrapped'],
    );
    assert.deepEqual(events, ['finalize:30']);

    // Nothing signalled (no wrap-up support, or everything already settled):
    // the rest of the grace still runs out and the session is abandoned.
    const never = new Promise<string[]>(() => {});
    const none = {
      reserveMs: 30,
      finalize: () => {
        events.push('finalize-none');
        return 0;
      },
    };
    assert.deepEqual(
      await settleWithinGrace(
        session(never),
        [],
        () => {},
        60,
        () => events.push('abandon-none'),
        none,
      ),
      [],
    );
    assert.deepEqual(events.slice(1), ['finalize-none', 'abandon-none']);

    // A session that settles before the wrap-up point is never asked to wrap up.
    assert.deepEqual(
      await settleWithinGrace(
        session(Promise.resolve(['done'])),
        [],
        () => {},
        60,
        undefined,
        none,
      ),
      ['done'],
    );
    assert.equal(events.length, 3);
  });

  it('returns the real value when it lands inside the grace', async () => {
    for (const grace of [1000, Infinity]) {
      const done = new Promise<number[]>((resolve) => setTimeout(() => resolve([1]), 5));
      assert.deepEqual(await settleWithinGrace(session(done), [], () => {}, grace), [1]);
    }
  });

  it('falls back rather than throwing when the session rejects', async () => {
    const failed = Promise.reject(new Error('boom'));
    assert.deepEqual(await settleWithinGrace(session(failed), [], () => {}, 1000), []);
  });

  it('waits out an already-settled session, so a 0 grace cannot drop its result', async () => {
    const done = Promise.resolve(['kept']);
    assert.deepEqual(await settleWithinGrace(session(done, true), [], () => {}, 0), ['kept']);
  });

  it('falls back for a session that already rejected, rather than aborting the run', async () => {
    // Callers await these under Promise.all, so a propagated rejection would
    // fail the whole review over fail-open work (invariant #3).
    const failed = Promise.reject(new Error('boom'));
    failed.catch(() => {});

    assert.deepEqual(await settleWithinGrace(session(failed, true), [], () => {}), []);
  });
});

it('lets auxiliary work use the finder deadline without spending verification and posting reserves', () => {
  assert.equal(computeAuxiliaryGraceMs(30, 90_000), 1_380_000);
  assert.equal(computeAuxiliaryGraceMs(10, 120_000), 165_000);
  assert.equal(computeAuxiliaryGraceMs(5, 0), 135_000);
  assert.equal(computeAuxiliaryGraceMs(5, 0, false), 270_000);
  assert.equal(computeAuxiliaryGraceMs(30, 1_500_000), 0);
  assert.equal(computeAuxiliaryGraceMs(0, 9_000_000), Infinity);
});

it('does not let optional bookkeeping delay posting, but keeps settled results', async () => {
  let skipped = 0;
  const skip = () => {
    skipped++;
  };
  assert.equal(
    await takeSettledAuxiliary(
      { label: 'summary', isSettled: () => false, promise: new Promise<string>(() => {}) },
      '',
      skip,
    ),
    '',
  );
  assert.equal(
    await takeSettledAuxiliary(
      { label: 'summary', isSettled: () => true, promise: Promise.resolve('ready') },
      '',
      skip,
    ),
    'ready',
  );
  assert.equal(
    await takeSettledAuxiliary(
      { label: 'summary', isSettled: () => true, promise: Promise.reject(new Error('failed')) },
      '',
      skip,
    ),
    '',
  );
  assert.equal(skipped, 1);

  const slots = new Semaphore(1);
  let stop!: () => void;
  const backend = limitReviewBackendSessions(
    {
      name: 'fake',
      runChangesSinceLastReview: () =>
        new Promise<string>((resolve) => {
          stop = () => resolve('');
        }),
      abortSessionsByLabel: () => {
        stop();
        return 1;
      },
      runFindingVerification: async () => [],
    } as unknown as ReviewBackend,
    'aux',
    slots,
  );
  const promise = backend.runChangesSinceLastReview('model', '', () => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  const verification = backend.runFindingVerification('model', '', [], () => {});
  await takeSettledAuxiliary({ label: 'summary', promise, isSettled: () => false }, '', () =>
    backend.abortSessionsByLabel?.('changes-since-last-review', () => {}),
  );
  assert.deepEqual(await verification, []);
  await promise;
  assert.equal(slots.isBusy(), false);
});

it('keeps finished lens-page findings when another page outlives the grace', async () => {
  const finding: Finding = {
    path: 'a.ts',
    line: 1,
    severity: 'P1',
    title: 'Bug',
    body: 'A concrete defect.',
  };
  const partialFinding: Finding = { ...finding, line: 2 };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const completed: (typeof finding)[] = [];
  const logs: string[] = [];
  let settled = false;
  const [promise] = startLensPasses({
    backend: {
      name: 'fake',
      runReview: async (_m: string, context: string) => {
        if (context === 'failed') throw new Error('page launch failed');
        if (context === 'denied')
          throw new IncompleteReviewError('permission denied', [partialFinding]);
        if (context === 'pending') await pending;
        return { summary: '', findings: context === 'ready' ? [finding] : [] };
      },
    } as ReviewBackend,
    model: 'fake/model',
    lensPrContext: '',
    guidelinesForPrompt: '',
    lensKeys: ['interactions'],
    plans: () =>
      ['ready', 'pending', 'failed', 'denied'].map((context) => ({
        label: context,
        context,
        assignedFiles: ['a.ts'],
        diffCoverage: {
          assignedFiles: 1,
          completeFiles: 1,
          truncatedFiles: 0,
          omittedFiles: 0,
          bytes: 1,
        },
      })),
    onFindings: (_label, findings) => completed.push(...findings),
    log: (message) => logs.push(message),
  });
  const tracked = promise.finally(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const result = await settleWithinGrace(
    { label: 'review-interactions', promise: tracked, isSettled: () => settled },
    () => [...completed],
    () => {},
    1,
    release,
  );
  assert.deepEqual(result, [finding, partialFinding]);
  assert.ok(
    logs.some((line) => line.includes('review-interactions-page-3 failed: page launch failed')),
  );
  await tracked;
});

it('never launches a staggered lens that was abandoned while it waited', async () => {
  const calls: string[] = [];
  const queued: string[] = [];
  const backend = {
    name: 'fake',
    runReview: async (
      _model: string,
      _context: string,
      _guidelines: string,
      _log: unknown,
      options: { label?: string },
    ) => {
      calls.push(options.label ?? 'review');
      return { summary: '', findings: [] };
    },
  } as unknown as ReviewBackend;
  const start = (isAbandoned: () => boolean) =>
    Promise.all(
      startLensPasses({
        backend,
        model: 'fake/model',
        lensPrContext: 'CTX',
        guidelinesForPrompt: '',
        lensKeys: ['interactions'],
        launchDelayMs: () => 5,
        isAbandoned,
        onQueued: (label) => queued.push(label),
        log: () => {},
      }),
    );
  // The grace can expire while the timer is still pending; the launch must not
  // outlive the abandonment that already recorded the lens as failed.
  assert.deepEqual(await start(() => true), [[]]);
  assert.deepEqual(calls, []);
  assert.deepEqual(queued, ['review-interactions']);
  assert.deepEqual(await start(() => false), [[]]);
  assert.deepEqual(calls, ['review-interactions']);
  assert.deepEqual(queued, ['review-interactions', 'review-interactions']);
});

it('records a lens that wrapped up on its own deadline as partial coverage', async () => {
  const rows: string[] = [];
  let calls = 0;
  const backend = {
    name: 'fake',
    runReview: async (_model, _context, guidelines, _log, options) => {
      calls++;
      assert.equal(guidelines, 'Full written rules');
      assert.match(options.lensAddendum, /INTERACTION bugs/);
      assert.match(options.lensAddendum, /Written-rule check/);
      return { summary: '', findings: [], partial: true };
    },
  } as unknown as ReviewBackend;
  await Promise.all(
    startLensPasses({
      backend,
      model: 'fake/model',
      lensPrContext: 'CTX',
      guidelinesForPrompt: '',
      guidelineCompliance: 'Full written rules',
      lensKeys: ['interactions'],
      log: () => {},
      onCoverage: (row) => rows.push(`${row.session}:${row.state}`),
    }),
  );
  assert.equal(calls, 1);
  assert.deepEqual(rows, ['review-interactions:partial', 'guideline-compliance:partial']);
});

it('dispatches each auxiliary page with its planned guidelines', async () => {
  const delivered: string[] = [];
  const rows: string[] = [];
  const collected: string[] = [];
  const backend = {
    name: 'fake',
    runReview: async (_model, _context, guidelines) => {
      delivered.push(guidelines);
      return {
        summary: '',
        findings: ['part one', 'part two', 'unchanged.ts'].map((path) => ({
          path,
          line: 1,
          severity: 'P2',
          title: path,
          body: path,
        })),
      };
    },
  } as unknown as ReviewBackend;
  const results = await Promise.all(
    startLensPasses({
      backend,
      model: 'fake/model',
      lensPrContext: 'CTX',
      guidelinesForPrompt: '',
      guidelineCompliance: 'oversized full bundle',
      lensKeys: ['interactions'],
      log: () => {},
      plans: () =>
        ['part one', 'part two'].map((guidelines) => ({
          label: guidelines,
          context: 'complete diff',
          assignedFiles: [guidelines],
          guidelines,
          diffCoverage: { totalFiles: 0, completeFiles: 0, truncatedFiles: 0, omittedFiles: 0 },
        })),
      onFindings: (_label, findings) => collected.push(...findings.map((finding) => finding.path)),
      onCoverage: (row) => rows.push(`${row.session}:${row.state}`),
    }),
  );
  assert.deepEqual(delivered, ['part one', 'part two']);
  assert.deepEqual(collected, ['part one', 'unchanged.ts', 'part two', 'unchanged.ts']);
  assert.deepEqual(
    results.flat().map((finding) => finding.path),
    collected,
  );
  assert.ok(rows.includes('review-interactions:completed'));
  assert.ok(rows.includes('guideline-compliance:completed'));
});

it('retains and clamps denied guideline candidates without claiming completed coverage', async () => {
  const finding: Finding = { path: 'a.ts', line: 1, severity: 'P2', title: 'Bug', body: 'Defect' };
  const collected: Finding[] = [];
  const coverage: string[] = [];
  const result = await startGuidelineComplianceCheck({
    backend: {
      runGuidelineComplianceCheck: async (
        ...args: Parameters<ReviewBackend['runGuidelineComplianceCheck']>
      ) => {
        if (args[1] === 'a.ts') {
          args[8]?.([finding, { ...finding, path: 'b.ts' }]);
          assert.deepEqual(collected, [finding]);
          throw new IncompleteReviewError('permission denied', [
            finding,
            { ...finding, path: 'b.ts' },
          ]);
        }
        return [];
      },
    } as unknown as ReviewBackend,
    model: 'fake/model',
    prContext: '',
    guidelinesForPrompt: 'rules',
    hasGuidelines: true,
    enabled: true,
    plans: () =>
      ['a.ts', 'b.ts'].map((path) => ({
        label: path,
        context: path,
        assignedFiles: [path],
        diffCoverage: {
          assignedFiles: 1,
          completeFiles: 1,
          truncatedFiles: 0,
          omittedFiles: 0,
          bytes: 1,
        },
      })),
    onFindings: (findings) => collected.push(...findings),
    onCoverage: (row) => coverage.push(`${row.session}:${row.state}`),
    log: () => {},
  });
  assert.deepEqual(result, [finding]);
  assert.deepEqual(collected, [finding]);
  assert.ok(coverage.includes('guideline-compliance-page-1:failed'));
  assert.ok(coverage.includes('guideline-compliance:partial'));
});

it('labels compliance pages only on OpenCode, which keys its own rows by page', async () => {
  for (const [name, expected] of [
    ['opencode', ['guideline-compliance-page-1', 'guideline-compliance-page-2']],
    ['cline', [undefined, undefined]],
  ] as const) {
    const labels: unknown[] = [];
    await startGuidelineComplianceCheck({
      backend: {
        name,
        runGuidelineComplianceCheck: async (...args: unknown[]) => {
          labels.push(args[7]);
          return [];
        },
      } as unknown as ReviewBackend,
      model: 'fake/model',
      prContext: '',
      guidelinesForPrompt: 'rules',
      hasGuidelines: true,
      enabled: true,
      plans: () => ['a.ts', 'b.ts'].map((path) => ({ context: path, assignedFiles: [path] })),
      log: () => {},
    });
    assert.deepEqual(labels.sort(), [...expected].sort(), name);
  }
});

it('runs compliance on its own options and drops findings on PR files left to an earlier pass', async () => {
  const options: unknown[] = [];
  const findings = ['a.ts', 'b.ts', 'outside.ts'].map((path): Finding => ({
    path,
    line: 1,
    severity: 'P3',
    title: 'Rule',
    body: 'Cited rule',
  }));
  const result = await startGuidelineComplianceCheck({
    backend: {
      runGuidelineComplianceCheck: async (...args: unknown[]) => {
        options.push(args[6]);
        return findings;
      },
    } as unknown as ReviewBackend,
    model: 'fake/model',
    prContext: '',
    guidelinesForPrompt: 'rules',
    hasGuidelines: true,
    enabled: true,
    plans: () => [
      {
        label: 'a.ts',
        context: 'a.ts',
        assignedFiles: ['a.ts'],
        diffCoverage: {
          assignedFiles: 1,
          completeFiles: 1,
          truncatedFiles: 0,
          omittedFiles: 0,
          bytes: 1,
        },
      },
    ],
    diffFiles: ['a.ts', 'b.ts'],
    modelOptions: { reasoningEffort: 'low' },
    log: () => {},
  });
  assert.deepEqual(options, [{ reasoningEffort: 'low' }]);
  assert.deepEqual(
    result.map((finding) => finding.path),
    ['a.ts', 'outside.ts'],
  );
});

it('staggers shared-prefix launches so the first prefill lands before the next request', () => {
  assert.equal(sharedPrefixLaunchDelayMs(0, false), 0);
  assert.equal(sharedPrefixLaunchDelayMs(1, false), SHARED_PREFIX_STAGGER_MS);
  // On the main model itself the first lens waits for main's prefill too.
  assert.equal(sharedPrefixLaunchDelayMs(0, true), SHARED_PREFIX_STAGGER_MS);
  assert.equal(sharedPrefixLaunchDelayMs(2, true), 3 * SHARED_PREFIX_STAGGER_MS);
});

it('marks incomplete review bodies without claiming an all-clear result', () => {
  const body = buildBody(
    '',
    '',
    [],
    [],
    'model',
    'owner',
    'repo',
    'head',
    undefined,
    undefined,
    undefined,
    [{ label: 'review-interactions', reason: 'timed out' }],
  );
  assert.match(body, /Review interactions:\*\* timed out/);
  assert.equal(completedReviewHead(body), undefined);
  const head = 'a'.repeat(40);
  const complete = buildBody('', '', [], [], 'model', 'owner', 'repo', head);
  assert.equal(completedReviewHead(complete), head);
  const incremental = buildBody(
    '',
    '',
    [],
    [],
    'model',
    'owner',
    'repo',
    head,
    undefined,
    undefined,
    undefined,
    [],
    { auxiliaryBaselines: [], reviewScope: { mode: 'incremental', files: 2, totalFiles: 8 } },
  );
  assert.match(incremental, /2 of 8 PR files re-reviewed/);
  const recheck = (files: number) =>
    buildBody('', '', [], [], 'model', 'owner', 'repo', head, undefined, undefined, undefined, [], {
      auxiliaryBaselines: [],
      complianceScope: { files, totalFiles: 40, reviewedHead: 'b'.repeat(40) },
    });
  assert.match(
    recheck(1),
    /re-checked 1 of 40 files; the others have the same edits as at \[`b{12}`\]/,
  );
  assert.match(recheck(0), /every file has the same edits as at \[`b{12}`\]/);
  const rulesOnly = (incomplete: { label: string; reason: string }[]) =>
    buildBody(
      '',
      '',
      [],
      [],
      'model',
      'owner',
      'repo',
      head,
      undefined,
      undefined,
      undefined,
      incomplete,
      {
        auxiliaryBaselines: [],
        rulesOnlyTests: ['a.spec.ts'],
      },
    );
  assert.match(
    rulesOnly([]),
    /\*\*Rules-only tests:\*\* 1 new test file\(s\).*checked them: `a\.spec\.ts`\./,
  );
  assert.match(
    rulesOnly([{ label: 'guideline-compliance-page-2', reason: 'timed out' }]),
    /did not finish, so they got no review this run: `a\.spec\.ts`/,
  );
  assert.equal(completedReviewHead(incremental), undefined);
  assert.equal(completedReviewHead(incremental, 'incremental'), head);
  assert.equal(
    completedReviewHead(
      complete + '\n\n<!-- jbot-review:review -->\n<!-- jbot-review:threads:0 -->',
    ),
    head,
  );
  assert.equal(completedReviewHead(complete + '\n\n<!-- jbot-review:incomplete -->'), undefined);
  assert.equal(completedReviewHead(PRIOR_JBOT_REVIEW), undefined);
  assert.match(body, /Review incomplete/);
  assert.match(body, /Review interactions/);
  assert.match(body, /Main review completed/);
  assert.match(body, /any recovered from passes cut short were retained/);
  assert.doesNotMatch(body, /retained for verification/);
  assert.doesNotMatch(body, /unverified concerns/);
  assert.doesNotMatch(body, /✅|Good to go|No new findings were found/);
  const blocked = buildBody(
    '',
    '',
    [{ path: 'a.ts', line: 1, title: 'Bug', body: 'Claim', severity: 'P1' }],
    [],
    'model',
    'owner',
    'repo',
    'head',
    undefined,
    undefined,
    undefined,
    [{ label: 'finding-verification', reason: 'failed' }],
  );
  assert.match(blocked, /Needs changes before approval/);
  assert.match(blocked, /Review incomplete/);
  assert.match(blocked, /Candidates with incomplete verification remain in run diagnostics/);
  assert.match(blocked, /Address the P0\/P1\/P2 findings/);
  const uncertain = buildBody(
    '',
    'Definitely broken',
    [
      {
        path: 'a.ts',
        line: 1,
        title: 'Unverified concern',
        body: 'Claim',
        severity: 'P1',
        verificationUncertain: true,
      },
      {
        path: 'b.ts',
        line: 1,
        title: 'Unverified nit',
        body: 'Claim',
        severity: 'nit',
        verificationUncertain: true,
      },
      { path: 'c.ts', line: 1, title: 'Minor bug', body: 'Evidence', severity: 'P3' },
      {
        path: 'd.ts',
        line: 1,
        title: 'Needs a caller check',
        body: 'Hypothesis',
        severity: 'P2',
        kind: 'investigate',
      },
    ],
    [],
    'model',
    'owner',
    'repo',
  );
  assert.doesNotMatch(uncertain, /Definitely broken/);
  assert.match(uncertain, /\| Total \| P0 \| P1 \| P2 \| P3 \| nit \| Unverified \|/);
  assert.match(uncertain, /\| 4 \| 0 \| 0 \| 0 \| 1 \| 0 \| 3 \|/);
  assert.match(uncertain, /Unverified concerns remain/);
  assert.doesNotMatch(uncertain, /Mergeable with non-blocking comments/);
});

it('sizes verifier batches before optional evidence and rejects only oversized required context', async () => {
  const budget = { ...reviewPromptBudget('test'), transportBytes: 40000 };
  const targets: Finding[] = Array.from({ length: 7 }, (_, i) => ({
    path: `file${i}.ts`,
    line: 1,
    severity: 'P2',
    title: `finding ${i}`,
    body: 'claim',
  }));
  for (const evidenceBytes of [6000, 100000]) {
    const invoked: Finding[][] = [];
    const prepared: Finding[][] = [];
    const coverage: string[] = [];
    const logs: string[] = [];
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      contextForTargets: () => 'c'.repeat(10000),
      sourceContext: async (findings) => 's'.repeat(findings.includes(targets[6]) ? 100000 : 16384),
      prepareEvidence: async (findings) => {
        prepared.push(findings);
        return 'e'.repeat(evidenceBytes);
      },
      promptBudget: budget,
      targets,
      backend: {
        async runFindingVerification(_model, context, findings) {
          assert.ok(
            measureReviewPrompt(assembleFindingVerificationPrompt(context, findings), budget).fits,
          );
          assert.equal(context.includes('e'.repeat(6000)), evidenceBytes === 6000);
          invoked.push(findings);
          return findings.map((_, index) => ({ index, verdict: 'confirmed' as const }));
        },
      },
      log: (message) => logs.push(message),
      onCoverage: (row) => coverage.push(row.state),
    });
    assert.deepEqual(invoked.flat(), targets.slice(0, 6));
    assert.deepEqual(prepared.flat(), invoked.flat());
    assert.deepEqual(
      verdicts.filter((v) => !v.unavailable).map((v) => v.index),
      [0, 1, 2, 3, 4, 5],
    );
    assert.deepEqual(coverage, ['failed']);
    assert.equal(verdicts.find((v) => v.index === 6)?.unavailable, true);
    assert.ok(logs.some((message) => /Optional verification evidence omitted/.test(message)));
  }
  for (const packs of [[], ['support']]) {
    const context = ['required', ...packs].join('\n\n');
    const findings = targets.slice(0, 1);
    let calls = 0;
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: 'required',
      targets: findings,
      sourceContext: async () => '',
      prepareEvidence: async () => '',
      verificationContextFor: () => ({ packs, rules: [] }),
      promptBudget: {
        ...budget,
        transportBytes: Buffer.byteLength(assembleFindingVerificationPrompt(context, findings)),
      },
      log: () => {},
      backend: {
        runFindingVerification: async (_model, supplied) => {
          calls++;
          assert.equal(supplied, context);
          return [{ index: 0, verdict: 'confirmed' }];
        },
      },
    });
    assert.equal(calls, 1);
    assert.equal(verdicts[0].verdict, 'confirmed');
  }
  for (const verificationRetrieval of [false, true]) {
    const findings = targets.slice(0, 4);
    const tightBudget = {
      ...budget,
      transportBytes: Buffer.byteLength(
        assembleFindingVerificationPrompt('c'.repeat(2000), findings.slice(0, 2)),
      ),
    };
    const invoked: Finding[][] = [];
    const prepared: Finding[] = [];
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      contextForTargets: (batch) => 'c'.repeat(1000 * batch.length),
      sourceContext: async () => '',
      prepareEvidence: async (batch) => {
        prepared.push(...batch);
        return '';
      },
      verificationContextFor: () => ({ packs: ['p'.repeat(100000)], rules: [] }),
      verificationRetrieval,
      targets: findings,
      promptBudget: tightBudget,
      log: () => {},
      backend: {
        runFindingVerification: async (_model, context, batch) => {
          assert.ok(
            measureReviewPrompt(assembleFindingVerificationPrompt(context, batch), tightBudget)
              .fits,
          );
          assert.match(context, /supporting excerpt\(s\).*left out/);
          invoked.push(batch);
          return batch.map((_, index) => ({ index, verdict: 'confirmed' as const }));
        },
      },
    });
    assert.deepEqual(
      invoked,
      findings.map((finding) => [finding]),
    );
    assert.equal(prepared.filter((finding) => finding === findings[2]).length, 1);
    assert.deepEqual(
      verdicts.map((v) => [v.index, v.verdict]),
      [
        [0, 'confirmed'],
        [1, 'confirmed'],
        [2, 'confirmed'],
        [3, 'confirmed'],
      ],
    );
  }
});

it('keeps tool-less confirmations and re-checks the rest within capped tool turns', async () => {
  const targets: Finding[] = ['a', 'b', 'c', 'd'].map((name) => ({
    path: `${name}.ts`,
    line: 1,
    severity: 'P2',
    title: name,
    body: 'claim',
    ...(name === 'd' ? { kind: 'investigate' as const } : {}),
  }));
  for (const run of ['answers', 'first fails', 're-check fails'] as const) {
    const calls: string[] = [];
    const coverage: string[] = [];
    const logs: string[] = [];
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      sourceContext: async () => 'cited source',
      targets,
      toolLessFirst: true,
      log: (message) => logs.push(message),
      onCoverage: (row) => coverage.push(row.state),
      backend: {
        async runFindingVerification(_model, _context, findings, ...rest) {
          const mode = rest[4];
          calls.push(`${mode}:${findings.map((finding) => finding.title).join('')}`);
          if (mode === 'capped') {
            if (run === 're-check fails') throw new Error('provider unavailable');
            return findings.map((_, index) => ({ index, verdict: 'refuted' as const }));
          }
          if (run === 'first fails') throw new Error('unusable output');
          return [
            { index: 0, verdict: 'refuted' as const },
            { index: 1, verdict: 'confirmed' as const },
            // Re-checked too: a quote of code the verifier was not shown, and a tentative
            // finding confirmed without an evidence-backed replacement.
            {
              index: 2,
              verdict: 'confirmed' as const,
              finding: { title: 'c', severity: 'P2' as const, kind: 'bug' as const, evidence: 'x' },
            },
            { index: 3, verdict: 'confirmed' as const },
          ];
        },
      },
    });
    assert.deepEqual(calls, [
      'single-shot:abcd',
      run === 'first fails' ? 'capped:abcd' : 'capped:acd',
    ]);
    // A failed re-check returns only the confirmation; the rest stay unverified downstream.
    assert.deepEqual(
      verdicts.map((v) => `${v.index}:${v.verdict}`).sort(),
      run === 'answers'
        ? ['0:refuted', '1:confirmed', '2:refuted', '3:refuted']
        : run === 'first fails'
          ? ['0:refuted', '1:refuted', '2:refuted', '3:refuted']
          : ['1:confirmed'],
    );
    assert.deepEqual(coverage, [run === 're-check fails' ? 'failed' : 'completed']);
    assert.ok(
      logs.includes(
        run === 'first fails'
          ? 'Tool-less verification confirmed 0/4; re-checking 4 with tools (no verdict 4).'
          : 'Tool-less verification confirmed 1/4; re-checking 3 with tools (refuted 1, unbacked confirmation 2).',
      ),
    );
  }
});

it('starts both verification passes together only when a second session is free', async () => {
  const targets: Finding[] = ['a', 'b'].map((name) => ({
    path: `${name}.ts`,
    line: 1,
    severity: 'P2',
    title: name,
    body: 'claim',
  }));
  for (const freeSessions of [2, 1]) {
    const calls: string[] = [];
    let toolsStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolsStarted = resolve;
    });
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      sourceContext: async () => 'cited source',
      targets,
      toolLessFirst: true,
      log: () => {},
      backend: {
        freeSessions: () => freeSessions,
        async runFindingVerification(_model, _context, findings, ...rest) {
          calls.push(`${rest[4]}:${findings.map((finding) => finding.title).join('')}`);
          if (rest[4] === 'capped') toolsStarted();
          // Held until the tools pass starts, so running them in turn would never finish.
          else if (freeSessions === 2) await started;
          return rest[4] === 'capped'
            ? findings.map((_, index) => ({ index, verdict: 'refuted' as const }))
            : [
                { index: 0, verdict: 'confirmed' as const },
                { index: 1, verdict: 'refuted' as const },
              ];
        },
      },
    });
    assert.deepEqual(calls, ['single-shot:ab', freeSessions === 2 ? 'capped:ab' : 'capped:b']);
    assert.deepEqual(verdicts.map((v) => `${v.index}:${v.verdict}`).sort(), [
      '0:confirmed',
      '1:refuted',
    ]);
  }
});

it('pairs the passes only when every shard has room for both', async () => {
  const targets: Finding[] = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
    path: `${name}.ts`,
    line: 1,
    severity: 'P2',
    title: name,
    body: 'claim',
  }));
  for (const limit of [4, 3]) {
    const slots = new Semaphore(limit);
    let peak = 0;
    let paired = 0;
    await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      sourceContext: async () => 'cited source',
      targets,
      toolLessFirst: true,
      log: (message) => {
        if (message === 'Verifying with and without tools at the same time.') paired++;
      },
      backend: {
        freeSessions: () => slots.freeSlots,
        async runFindingVerification(_model, _context, findings) {
          const release = await slots.acquire();
          peak = Math.max(peak, limit - slots.freeSlots);
          await new Promise((resolve) => setImmediate(resolve));
          release();
          return findings.map((_, index) => ({ index, verdict: 'refuted' as const }));
        },
      },
    });
    assert.deepEqual([paired, peak], limit === 4 ? [2, 4] : [0, 2]);
  }
});

it('keeps the same deduplicated page packs for the tool-using re-check and grounds quotes per target', async () => {
  const targets: Finding[] = ['a', 'b', 'c'].map((name) => ({
    path: `${name}.ts`,
    line: 1,
    severity: 'P2',
    title: name,
    body: 'claim',
  }));
  const extras: Record<string, { packs: string[]; rules: string[] }> = {
    'a.ts': { packs: ['page pack: caller(a)'], rules: [] },
    'b.ts': { packs: ['page pack: caller(a)'], rules: [] },
    'c.ts': { packs: ['p'.repeat(60000)], rules: ['### RULES.md §1\nNever call caller(a).'] },
  };
  const logs: string[] = [];
  const seen: Record<string, string> = {};
  const verdicts = await requestFindingVerdicts({
    workspace: '/unused',
    model: 'test/model',
    prContext: 'diff',
    sourceContext: async (findings) => findings.map((f) => `source of ${f.path}`).join('\n'),
    verificationContextFor: (finding) => extras[finding.path],
    promptBudget: { ...reviewPromptBudget('test'), transportBytes: 40000 },
    targets,
    toolLessFirst: true,
    log: (message) => logs.push(message),
    backend: {
      async runFindingVerification(_model, context, findings, ...rest) {
        const mode = String(rest[4]);
        seen[mode] = context;
        if (mode === 'capped')
          return findings.map((_, index) => ({ index, verdict: 'refuted' as const }));
        const finding = { title: 't', severity: 'P2' as const, kind: 'bug' as const };
        return findings.map((_, index) => ({
          index,
          verdict: 'confirmed' as const,
          reason: 'trigger',
          finding: { ...finding, evidence: 'caller(a)' },
        }));
      },
    },
  });
  assert.equal(seen['single-shot'].split('page pack: caller(a)').length, 2);
  assert.equal(seen.capped, seen['single-shot']);
  assert.doesNotMatch(seen['single-shot'], /p{1000}/);
  assert.ok(logs.some((message) => /Main-review context omitted from verification/.test(message)));
  assert.match(
    seen['single-shot'],
    /\[1 supporting excerpt\(s\) .* left out to fit the prompt budget/,
  );
  // c's quote is only in another page's pack and in its own cited rule, so it went to the re-check.
  assert.match(seen['single-shot'], /Never call caller\(a\)/);
  assert.deepEqual(verdicts.map((v) => `${v.index}:${v.verdict}`).sort(), [
    '0:confirmed',
    '1:confirmed',
    '2:refuted',
  ]);
});

for (const toolLessOnly of [true, false])
  it(`gives a ${toolLessOnly ? 'checkout-blind' : 'tool-using'} verifier page packs and cited rules in its only pass`, async () => {
    const modes: string[] = [];
    let seen = '';
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: 'diff',
      sourceContext: async () => 'source of a.ts',
      verificationContextFor: () => ({
        packs: ['page pack: caller(a)'],
        rules: ['### RULES.md §1\nNever call caller(a).'],
      }),
      targets: [{ path: 'a.ts', line: 1, severity: 'P2', title: 'a', body: 'claim' }],
      toolLessOnly,
      log: () => {},
      backend: {
        async runFindingVerification(_model, context, findings, ...rest) {
          modes.push(String(rest[4]));
          seen = context;
          const finding = { title: 't', severity: 'P2' as const, kind: 'bug' as const };
          return findings.map((_, index) => ({
            index,
            verdict: 'confirmed' as const,
            reason: 'trigger',
            finding: { ...finding, evidence: 'caller(a)' },
          }));
        },
      },
    });
    assert.deepEqual(modes, [toolLessOnly ? 'single-shot' : 'undefined']);
    assert.match(seen, /page pack: caller\(a\)[^]*Never call caller\(a\)/);
    assert.deepEqual(
      verdicts.map((v) => v.verdict),
      ['confirmed'],
    );
  });

it('offers the description basis only to findings citing a PR-statement rule', async () => {
  let offered: unknown[] = [];
  await requestFindingVerdicts({
    workspace: '/unused',
    model: 'test/model',
    prContext: 'diff',
    sourceContext: async () => 'source',
    // c.ts cites the same section for a code defect: a mixed section must not offer it.
    verificationContextFor: (finding) => ({
      packs: [],
      rules: finding.path === 'b.ts' ? [] : ['The PR description must state the deploy order.'],
    }),
    targets: ['a.ts', 'b.ts', 'c.ts'].map((path) => ({
      path,
      line: 1,
      severity: 'P2' as const,
      title: path,
      body: path === 'c.ts' ? 'The guard is missing.' : 'The PR description names no deploy order.',
    })),
    log: () => {},
    backend: {
      async runFindingVerification(_model, _context, findings) {
        offered = findings.map((finding) => finding.prStatementRule);
        return findings.map((_, index) => ({ index, verdict: 'uncertain' as const }));
      },
    },
  });
  assert.deepEqual(offered, [true, undefined, undefined]);
});

it('packs blind-verifier context only as far as the budget wrapper allows', async () => {
  const target: Finding = { path: 'a.ts', line: 1, severity: 'P2', title: 'a', body: 'claim' };
  const pack = `page pack: ${'p'.repeat(2000)}`;
  // Fits the shorter single-shot prompt but not the tool-using one the wrapper measures.
  const full = assembleFindingVerificationPrompt(`diff\n\nsource of a.ts\n\n${pack}`, [target]);
  const budget = { ...reviewPromptBudget('test'), transportBytes: Buffer.byteLength(full) - 300 };
  let seen = '';
  const backend = budgetReviewBackend(
    {
      async runFindingVerification(_model, context, findings) {
        seen = context;
        const finding = { title: 't', severity: 'P2' as const, kind: 'bug' as const };
        return findings.map((_, index) => ({
          index,
          verdict: 'confirmed' as const,
          reason: 'trigger',
          finding: { ...finding, evidence: 'source of a.ts' },
        }));
      },
    } as unknown as Parameters<typeof budgetReviewBackend>[0],
    budget,
  );
  const verdicts = await requestFindingVerdicts({
    workspace: '/unused',
    model: 'test/model',
    prContext: 'diff',
    sourceContext: async () => 'source of a.ts',
    verificationContextFor: () => ({ packs: [pack], rules: [] }),
    promptBudget: budget,
    targets: [target],
    toolLessOnly: true,
    log: () => {},
    backend,
  });
  assert.doesNotMatch(seen, /page pack/);
  assert.deepEqual(
    verdicts.map((v) => v.verdict),
    ['confirmed'],
  );
});

it('verifies every shard and preserves successful verdicts when another shard fails', async () => {
  const findings: Finding[] = Array.from({ length: 23 }, (_, i) => ({
    path: 'missing.ts',
    line: i + 1,
    severity: i < 11 ? 'P3' : 'nit',
    title: `finding ${i}`,
    body: 'claim',
  }));
  for (const middleShard of ['complete', 'failed', 'partial']) {
    const sizes: number[] = [];
    const coverage: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const backend = {
      async runFindingVerification(_model: string, _context: string, targets: Finding[]) {
        sizes.push(targets.length);
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight--;
        if (targets.includes(findings[7])) {
          if (middleShard === 'failed') throw new Error('provider unavailable');
          if (middleShard === 'partial') return [{ index: 3, verdict: 'refuted' as const }];
        }
        return targets.map((_, index) => ({ index, verdict: 'refuted' as const }));
      },
    } as ReviewBackend;
    const verdicts = await requestFindingVerdicts({
      workspace: process.cwd(),
      backend,
      model: 'model',
      prContext: '',
      targets: findings,
      timeoutMs: 30_000,
      log: () => {},
      onCoverage: (row) => coverage.push(row.state),
    });
    const unverified = middleShard === 'failed' ? 4 : middleShard === 'partial' ? 3 : 0;
    assert.deepEqual(
      sizes.sort((a, b) => a - b),
      [3, 4, 4, 4, 4, 4],
    );
    assert.ok(peak > 1, 'shards run in parallel');
    assert.deepEqual(
      verdicts.filter((v) => !v.unavailable).map((v) => v.index),
      findings.map((_, i) => i).filter((i) => i < 7 || i >= 7 + unverified),
    );
    assert.deepEqual(coverage, [middleShard === 'complete' ? 'completed' : 'failed']);
    const retained = applyFindingVerdicts(
      findings,
      selectFindingIndexes(findings),
      verdicts,
    ).findings;
    assert.deepEqual(
      retained.map((f) => f.line),
      findings.slice(7, 7 + unverified).map((f) => f.line),
    );
    assert.ok(retained.every((f) => f.verificationUncertain && f.confidence === 'low'));
    assert.ok(retained.every((f) => f.verificationUnavailable));
  }
});

it('binds confirmation quotes to each candidate and only its delivered evidence', async () => {
  const candidate: Finding = {
    path: 'batch.ts',
    line: 1,
    severity: 'P3',
    kind: 'investigate',
    confidence: 'low',
    title: 'Possible loss',
    body: 'Does the caller pass more than 100 jobs?',
  };
  const quotes = ['return jobs.slice(0, 100);', 'callBatch(201);', 'invented source'];
  const targets = Array.from({ length: 4 }, (_, i) => ({
    ...candidate,
    path: `batch${i}.ts`,
  }));
  for (const oversized of [false, true]) {
    let calls = 0;
    const budget = { ...reviewPromptBudget('test'), transportBytes: 40000 };
    const verdicts = await requestFindingVerdicts({
      workspace: '/unused',
      model: 'test/model',
      prContext: quotes[2],
      targets,
      promptBudget: budget,
      log: () => {},
      sourceContext: async ([target]) => (target === targets[0] ? quotes[0] : ''),
      prepareEvidence: async ([target]) =>
        target === targets[1] ? quotes[1] + (oversized ? 'x'.repeat(40000) : '') : '',
      backend: {
        async runFindingVerification(_model, context, findings) {
          calls++;
          assert.deepEqual(findings, targets);
          assert.equal(context.includes(quotes[1]), !oversized);
          return targets.map((_, index) => ({
            index,
            verdict: 'confirmed' as const,
            reason: '201 jobs become 100.',
            finding: {
              ...candidate,
              kind: 'bug' as const,
              severity: 'P1' as const,
              evidence: index === 2 ? quotes[0] : quotes[Math.min(index, 2)],
            },
          }));
        },
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(
      verdicts.map((v) => v.verdict),
      ['confirmed', oversized ? 'uncertain' : 'confirmed', 'uncertain', 'uncertain'],
    );
  }
});

it('does not prepare or report a summary released after abandonment', async () => {
  const events: string[] = [];
  let abandoned = false;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const summary = ready.then(() =>
    startChangesSinceLastReviewSummary({
      backend: {
        runChangesSinceLastReview: async () => {
          events.push('model');
          return 'summary';
        },
      } as unknown as ReviewBackend,
      model: 'fake/model',
      workspace: '/nonexistent/jbot-summary-fixture',
      embedDiff: true,
      reviewedHead: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      enabled: true,
      isAbandoned: () => abandoned,
      log: (message) => events.push(message),
      onCoverage: () => events.push('coverage'),
    }),
  );
  abandoned = true;
  release();
  assert.equal(await summary, '');
  assert.deepEqual(events, []);
});

it('queues finder pages before bookkeeping without waiting for finder results', async () => {
  for (const kind of ['lens', 'guideline'] as const) {
    for (const preparationFails of [false, true]) {
      const slots = new Semaphore(5, true);
      const mainSlots = await Promise.all([1, 2, 3, 4].map(() => slots.acquire('high')));
      const order: string[] = [];
      let finishFinder!: () => void;
      const finderResult = new Promise<void>((resolve) => {
        finishFinder = resolve;
      });
      let allowPreparation!: () => void;
      const preparation = new Promise<void>((resolve) => {
        allowPreparation = resolve;
      });
      let dispatched!: () => void;
      const queued = new Promise<void>((resolve) => {
        dispatched = resolve;
      });
      const backend = limitReviewBackendSessions(
        {
          name: 'fixture',
          runReview: async () => {
            order.push('finder');
            await finderResult;
            return { summary: '', findings: [] };
          },
          runGuidelineComplianceCheck: async () => {
            order.push('finder');
            await finderResult;
            return [];
          },
          runChangesSinceLastReview: async () => {
            order.push('summary');
            return '';
          },
        } as unknown as ReviewBackend,
        'aux',
        slots,
      );
      let summary: Promise<string> | undefined;
      const onQueued = () => {
        summary ??= backend.runChangesSinceLastReview('m', '', () => {});
        dispatched();
      };
      const plans = async () => {
        await preparation;
        if (preparationFails) throw new Error('Evidence preparation failed');
        return [
          {
            label: 'page',
            context: 'diff',
            assignedFiles: ['a.ts'],
            diffCoverage: {
              assignedFiles: 1,
              completeFiles: 1,
              truncatedFiles: 0,
              omittedFiles: 0,
              bytes: 4,
            },
          },
        ];
      };
      const options = {
        backend,
        model: 'm',
        guidelinesForPrompt: 'rules',
        onQueued,
        plans,
        log: () => {},
      };
      const finder =
        kind === 'lens'
          ? startLensPasses({ ...options, lensPrContext: 'diff', lensKeys: ['interactions'] })[0]
          : startGuidelineComplianceCheck({
              ...options,
              prContext: 'diff',
              enabled: true,
              hasGuidelines: true,
              plans,
            });
      assert.deepEqual(order, []);
      allowPreparation();
      await queued;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(order, preparationFails ? ['summary'] : ['finder']);
      mainSlots[0]();
      await summary;
      assert.deepEqual(order, preparationFails ? ['summary'] : ['finder', 'summary']);
      finishFinder();
      await finder;
      mainSlots.forEach((release) => release());
      assert.equal(slots.isBusy(), false);
    }
  }
});

describe('refuted candidate diagnostics', () => {
  const targets: Finding[] = [
    { path: 'src/a.ts', line: 1, severity: 'P2', title: 'A', body: 'a' },
    { path: 'src/b.ts', line: 2, severity: 'P2', title: 'B', body: 'b' },
  ];
  const request = (mode: { toolLessFirst?: boolean; toolLessOnly?: boolean }) =>
    requestFindingVerdicts({
      ...mode,
      workspace: '/unused',
      model: 'test/model',
      prContext: '',
      targets,
      sourceContext: async () => '',
      log: () => {},
      backend: {
        runFindingVerification: async (_model, _context, findings) =>
          findings.map((_, index) => ({ index, verdict: 'refuted' as const, reason: 'guarded' })),
      },
    });

  it('records the pass behind each refutation', async () => {
    for (const [mode, pass] of [
      [{}, 'tools'],
      [{ toolLessFirst: true }, 'tools'],
      [{ toolLessOnly: true }, 'tool-less'],
    ] as const) {
      const verdicts = await request(mode);
      assert.deepEqual(
        verdicts.map((verdict) => [verdict.verdict, verdict.reason, verdict.refutedBy]),
        targets.map(() => ['refuted', 'guarded', pass]),
      );
    }
  });

  it('writes beside telemetry and fails open when the directory is unusable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jbot-diagnostics-'));
    try {
      const logs: string[] = [];
      assert.equal(
        writeDiagnostics(join(dir, 'out'), 'refuted-findings.json', '{"n":1}', () => {}),
        true,
      );
      assert.deepEqual(
        JSON.parse(readFileSync(join(dir, 'out', 'refuted-findings.json'), 'utf8')),
        {
          n: 1,
        },
      );
      writeFileSync(join(dir, 'file'), '');
      assert.equal(
        writeDiagnostics(join(dir, 'file'), 'refuted-findings.json', '', (m) => logs.push(m)),
        false,
      );
      assert.match(logs[0], /refuted-findings.json unavailable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
