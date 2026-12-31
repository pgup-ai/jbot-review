import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EvidenceStore } from '../src/shared/evidence.ts';
import type { ContextPack } from '../src/shared/context-pack.ts';
import { parseAddedLines } from '../src/shared/patch.ts';
import assert from 'node:assert/strict';
import { Semaphore } from '../src/shared/opencode.ts';
import { test } from 'node:test';
import {
  addContextPack,
  buildShardPlans,
  buildAuxiliaryPlans,
  diffUnits,
  offPageFiles,
  prioritizeAuxiliaryPlans,
  addReviewEvidence,
  targetedDiff,
  measureReviewPrompt,
  reviewDelivery,
  reviewPromptBudget,
  auxiliaryPlanBudget,
  uncoveredFiles,
} from '../src/shared/review-plan.ts';
import {
  assembleReviewPrompt,
  assembleGuidelineCompliancePrompt,
  GUIDELINE_REVIEW_LENS,
  REVIEW_LENSES,
  UNTRUSTED_PR_CONTENT_NOTE,
} from '../src/shared/prompt.ts';
import { CLINE_MAX_ARGV_BYTES, CLINE_MODEL_LIMITS } from '../src/shared/cline.ts';
import { COMMANDCODE_MODEL_LIMITS } from '../src/shared/commandcode.ts';
import { VIBE_MODEL_LIMITS } from '../src/shared/vibe.ts';
import { runShardedReview } from '../src/shared/runner.ts';
import { budgetReviewBackend } from '../src/shared/prompt-budget.ts';
import {
  boundedPromptContext,
  withNoToolsReviewDirective,
  compactReviewPageContext,
} from '../src/shared/prompt.ts';
import { formatGuidelines } from '../src/shared/review-context.ts';
import {
  limitReviewBackendSessions,
  type ReviewBackend,
} from '../src/shared/session-concurrency.ts';
import type { ReviewResult } from '../src/shared/types.ts';

const renderPrompt = (context: string) => assembleReviewPrompt(context, 'Repository rules.');
const budget = reviewPromptBudget('cline');
const base = {
  coreContext: `${UNTRUSTED_PR_CONTENT_NOTE}\n\nCORE`,
  renderPrompt,
  budget,
};

test('pages from byte arithmetic exactly as rendering every candidate would', () => {
  const hunk = (at: number, text: string) =>
    `@@ -${at},2 +${at},3 @@\n ctx\n-  ${text};\n+${text};\n+added ${text} 東京;`;
  const files: { filename: string; patch?: string }[] = Array.from({ length: 40 }, (_, i) => ({
    filename: `src/m${i}/f${i}.ts`,
    patch: Array.from({ length: 8 }, (_, h) => hunk(h * 20 + 1, `call${i}_${h}()`)).join('\n'),
  }));
  // A binary file has no patch, yet stays on the modeled path.
  files.push({ filename: 'assets/logo.png' });
  files.push({
    filename: 'src/huge.ts',
    patch: `@@ -0,0 +1,3000 @@\n${Array.from({ length: 3000 }, (_, n) => `+const v${n} = ${n};`).join('\n')}`,
  });
  let calls = 0;
  // Counts candidate renders, not the frame checks' NUL probe and empty context.
  const counted = (render: (context: string) => string) => (context: string) => {
    if (context && !context.includes('\u0000')) calls++;
    return render(context);
  };
  // Answering the NUL-bearing frame probe differently forces a render per candidate.
  const exact = (render: (context: string) => string) => (context: string) =>
    context.includes('\u0000') ? '' : counted(render)(context);
  const options = {
    ...base,
    budget: { ...budget, transportBytes: 40_000 },
    shards: [files],
    numberedDiff: true,
    batchDiffScope: { baseRef: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
  };
  const plan = (render: (context: string) => string) => {
    calls = 0;
    return { plans: buildShardPlans({ ...options, renderPrompt: render }), calls };
  };
  const modeled = plan(counted(renderPrompt));
  const reference = plan(exact(renderPrompt));
  assert.deepEqual(modeled.plans, reference.plans);
  assert.ok(modeled.plans.length > 2);
  assert.ok(
    modeled.calls * 4 < reference.calls,
    `${modeled.calls} modeled, ${reference.calls} exact`,
  );
  // Renders the byte model can't use: the context twice, lone surrogates at its seams and a
  // different empty render. Each pages with the same renders as the exact planner.
  for (const render of [
    (context: string) => renderPrompt(context) + context,
    (context: string) => renderPrompt(`\uD800${context}\uDC00`),
    (context: string) => (context ? renderPrompt(context) : ''),
  ])
    assert.deepEqual(plan(counted(render)), plan(exact(render)));
});

test('one requested shard pages a huge hunk without losing late changes or exceeding Cline argv', () => {
  const lines = Array.from({ length: 14000 }, (_, n) => `+const value${n} = '東京-${n}';`);
  const files = [{ filename: 'src/huge.ts', patch: `@@ -0,0 +1,14000 @@\n${lines.join('\n')}` }];
  const plans = buildShardPlans({ ...base, shards: [files] });
  assert.ok(plans.length > 4, 'page count must not be capped by the initial shard limit');
  assert.deepEqual(
    plans.flatMap((p) => p.units!.flatMap((u) => u.file.patch!.split('\n').slice(1))),
    lines,
  );
  assert.deepEqual(
    plans.flatMap((p) => p.units!.flatMap((u) => [...parseAddedLines(u.file.patch)])),
    Array.from({ length: 14000 }, (_, i) => i + 1),
  );
  for (const plan of plans) {
    assert.ok(Buffer.byteLength(renderPrompt(plan.context)) <= CLINE_MAX_ARGV_BYTES);
    assert.ok(plan.context.startsWith(UNTRUSTED_PR_CONTENT_NOTE));
    assert.equal(plan.diffCoverage.omittedFiles + plan.diffCoverage.truncatedFiles, 0);
  }
  assert.equal(reviewDelivery(plans, new Set(plans.map((p) => p.label))).deliveredHunks, 1);
  assert.equal(
    reviewDelivery(plans, new Set(plans.slice(1).map((p) => p.label))).deliveredHunks,
    0,
  );
  const verification = targetedDiff(plans, [{ path: 'src/huge.ts', line: 0, body: '' }]);
  assert.ok(Buffer.byteLength(verification) <= 36 * 1024 + 2);
  assert.match(verification, /Hunks truncated for src\/huge.ts/);
});

test('uses known free-model capacity for fewer complete pages and ranks auxiliary risk', () => {
  const files = [
    {
      filename: 'docs/notes.md',
      patch: '@@ -0,0 +1,4000 @@\n' + '+docs text content\n'.repeat(4000),
    },
    { filename: 'src/api/orders.ts', patch: '@@ -1 +1 @@\n-old()\n+new()' },
  ];
  const small = buildShardPlans({ ...base, shards: [files] });
  const larger = reviewPromptBudget(
    'cline',
    CLINE_MODEL_LIMITS['cline-free/muse-spark-1.3-contributor'],
  );
  const plans = buildShardPlans({ ...base, budget: larger, shards: [files] });
  for (const limits of Object.values(CLINE_MODEL_LIMITS))
    assert.ok(
      plans.every(
        (plan) =>
          measureReviewPrompt(renderPrompt(plan.context), reviewPromptBudget('cline', limits)).fits,
      ),
    );
  assert.ok(plans.length < small.length);
  for (const plan of plans)
    assert.ok(Buffer.byteLength(renderPrompt(plan.context)) <= CLINE_MAX_ARGV_BYTES);
  assert.equal(reviewDelivery(plans, new Set(plans.map((p) => p.label))).deliveredHunks, 2);
  for (const [backend, table] of [
    ['commandcode', COMMANDCODE_MODEL_LIMITS],
    ['vibe', VIBE_MODEL_LIMITS],
  ] as const) {
    const fallback = buildShardPlans({
      ...base,
      budget: reviewPromptBudget(backend),
      shards: [files],
    });
    for (const limits of Object.values(table)) {
      const nativeBudget = reviewPromptBudget(backend, limits);
      const nativePlans = buildShardPlans({ ...base, budget: nativeBudget, shards: [files] });
      assert.ok(nativePlans.length < fallback.length);
      assert.ok(
        nativePlans.every(
          (plan) => measureReviewPrompt(renderPrompt(plan.context), nativeBudget).fits,
        ),
      );
      assert.equal(
        reviewDelivery(nativePlans, new Set(nativePlans.map((p) => p.label))).deliveredHunks,
        2,
      );
    }
  }
  const ranked = prioritizeAuxiliaryPlans(small);
  assert.ok(ranked[0].assignedFiles.includes('src/api/orders.ts'));
  assert.deepEqual(new Set(ranked), new Set(small));
});

test('budgets instructions, guidelines, context and output separately from transport bytes', async () => {
  assert.ok(
    measureReviewPrompt(
      'x'.repeat(150000),
      reviewPromptBudget('opencode', { contextTokens: 256000 }),
    ).fits,
  );
  assert.equal(
    measureReviewPrompt('x'.repeat(150000), reviewPromptBudget('cline', { contextTokens: 256000 }))
      .fits,
    false,
  );
  assert.equal(measureReviewPrompt('x'.repeat(150000), reviewPromptBudget('opencode')).fits, false);
  const tokenLimited = {
    ...budget,
    contextTokens: 100,
    outputTokens: 20,
    harnessTokens: 10,
    transportBytes: 1000,
  };
  assert.equal(measureReviewPrompt('a'.repeat(71), tokenLimited).fits, false);
  assert.equal(measureReviewPrompt('東'.repeat(23), tokenLimited).fits, true);
  assert.equal(
    measureReviewPrompt('a'.repeat(40), { ...tokenLimited, transportBytes: 39 }).fits,
    false,
  );
  assert.throws(
    () =>
      buildShardPlans({
        ...base,
        renderPrompt: (context) => assembleReviewPrompt(context, 'x'.repeat(130000)),
        shards: [[{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-a\n+b' }]],
      }),
    /before any diff/,
  );
  assert.throws(
    () =>
      buildShardPlans({
        ...base,
        shards: [[{ filename: 'a.ts', patch: `@@ -1 +1 @@\n+${'x'.repeat(150000)}` }]],
      }),
    /one diff line/,
  );
  const plans = buildShardPlans({
    ...base,
    coreContext: 'old review context '.repeat(8000),
    shards: [[{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-old\n+new' }]],
  });
  assert.match(plans[0].context, /PR metadata and prior-review context truncated/);
  assert.match(plans[0].context, /\+new/);
  assert.ok(measureReviewPrompt(renderPrompt(plans[0].context), budget).fits);
  assert.ok(Buffer.byteLength(boundedPromptContext('東京'.repeat(1000), 256, 'Source')) <= 256);
  assert.ok(Buffer.byteLength(withNoToolsReviewDirective('')) < budget.harnessTokens);
  const compact = compactReviewPageContext(
    'old comments '.repeat(5000),
    'PR intent and linked issue contract',
    'summary scope',
    'review focus',
    'Ranked caller evidence',
  );
  assert.equal(compactReviewPageContext('small context', 'scope', '', '', ''), 'small context');
  const largeContext = 'context '.repeat(3000);
  assert.equal(compactReviewPageContext(largeContext, largeContext, '', '', ''), largeContext);
  assert.ok(compact.startsWith(UNTRUSTED_PR_CONTENT_NOTE));
  assert.match(compact, /PR intent and linked issue contract/);
  assert.match(compact, /Ranked caller evidence/);
  assert.match(compact, /prior review comments are omitted/);
  const paged = buildShardPlans({
    ...base,
    coreContext: compact,
    shards: [[{ filename: 'a.ts', patch: '@@ -1 +1 @@\n-old\n+new' }]],
  });
  assert.match(paged[0].context, /\+new/);
  assert.equal(reviewDelivery(paged, new Set(paged.map((p) => p.label))).deliveredHunks, 1);

  let calls = 0;
  const backend = budgetReviewBackend(
    {
      name: 'test',
      runReview: async () => {
        calls++;
        return { summary: '', findings: [] };
      },
      runGuidelineComplianceCheck: async () => {
        calls++;
        return [];
      },
      runFindingVerification: async () => {
        calls++;
        return [];
      },
      runAddressedPriorCommentsCheck: async () => {
        calls++;
        return [];
      },
      runChangesSinceLastReview: async () => {
        calls++;
        return '';
      },
    } as ReviewBackend,
    budget,
  );
  const operations = [
    (context: string) => backend.runReview('test/model', context, '', () => {}),
    (context: string) => backend.runGuidelineComplianceCheck('test/model', context, '', () => {}),
    (context: string) => backend.runFindingVerification('test/model', context, [], () => {}),
    (context: string) => backend.runAddressedPriorCommentsCheck('test/model', context, () => {}),
    (context: string) => backend.runChangesSinceLastReview('test/model', context, () => {}),
  ];
  for (const operation of operations) {
    await operation('context');
    const before = calls;
    await assert.rejects(operation('x'.repeat(100000)), /assembled prompt/);
    assert.equal(calls, before);
  }
  assert.equal(calls, operations.length);
});

test('a trailing no-newline marker stays with its line when a large replacement splits', () => {
  const body = [`-${'a'.repeat(50000)}`, `+${'b'.repeat(50000)}`, '\\ No newline at end of file'];
  const plans = buildShardPlans({
    ...base,
    shards: [[{ filename: 'a.ts', patch: `@@ -1 +1 @@\n${body.join('\n')}` }]],
  });
  assert.equal(plans.length, 2);
  assert.match(plans[0].units![0].file.patch!, /^@@ -1,1 \+0,0 @@/);
  assert.match(plans[1].units![0].file.patch!, /^@@ -1,0 \+1,1 @@/);
  assert.match(targetedDiff(plans, [{ path: 'a.ts', line: 1, body: '' }]), /-aaaaa/);
  assert.deepEqual(
    plans.flatMap((p) => p.units!.flatMap((u) => u.file.patch!.split('\n').slice(1))),
    body,
  );
  for (const plan of plans) assert.ok(measureReviewPrompt(renderPrompt(plan.context), budget).fits);
});

test('all assigned hunks are embedded; batched reads are supporting cross-shard context only', () => {
  const shards = ['a', 'b'].map((name) => [
    {
      filename: `src/${name}.ts`,
      patch: `@@ -1 +1 @@\n-old${name}\n+new${name}\n@@ -10 +10 @@\n-oldTail${name}\n+newTail${name}`,
    },
  ]);
  const plans = buildShardPlans({
    ...base,
    shards,
    batchDiffScope: { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
  });
  assert.equal(plans.length, 2);
  for (const [i, plan] of plans.entries()) {
    assert.ok(plan.context.includes(shards[i][0].patch));
    assert.ok(plan.context.includes(`'${shards[1 - i][0].filename}'`));
    assert.match(plan.context, /Shared change map/);
  }
  assert.equal(reviewDelivery(plans, new Set(plans.map((p) => p.label))).expectedHunks, 4);
});

test('single-page diff-first keeps the trust boundary before author-controlled content', () => {
  const shards = ['a.ts', 'b.ts'].map((filename) => [
    { filename, patch: '@@ -1 +1 @@\n-old\n+new' },
  ]);
  const plans = buildShardPlans({
    ...base,
    diffFirst: true,
    shards: shards.slice(0, 1),
  });
  const { context } = plans[0];
  assert.ok(context.startsWith(UNTRUSTED_PR_CONTENT_NOTE));
  assert.equal(context.split(UNTRUSTED_PR_CONTENT_NOTE).length, 2);
  assert.ok(context.indexOf('## Diff hunks') < context.indexOf('CORE'));
  const paged = buildShardPlans({ ...base, diffFirst: true, shards });
  assert.equal(
    paged[0].context.split('## Your assigned files')[0],
    paged[1].context.split('## Your assigned files')[0],
  );
  const prefix = paged[0].context.split('## Your assigned files')[0];
  assert.ok(prefix.includes('CORE'));
  assert.ok(paged[0].context.indexOf('CORE') < paged[0].context.indexOf('## Diff hunks'));
  assert.doesNotMatch(prefix, /reviewer [12]\b/);
});

test('queued pages respect session concurrency and only a cut-off page posts short of complete delivery', async () => {
  const shards = Array.from({ length: 6 }, (_, i) => [
    { filename: `a${i}.ts`, patch: '@@ -1 +1 @@\n-old\n+new' },
  ]);
  const plans = buildShardPlans({ ...base, shards });
  const recovered = { path: 'a5.ts', line: 1, severity: 'P2', title: 'Leak', body: 'R.' } as const;
  for (const failure of ['throw', 'partial']) {
    let active = 0,
      maximum = 0;
    const backend = limitReviewBackendSessions(
      {
        name: 'fake',
        async runReview(_model, _context, _guidelines, _log, options) {
          maximum = Math.max(maximum, ++active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
          if (options?.label === 'review-shard-6') {
            if (failure === 'throw') throw new Error('context length exceeded');
            return { summary: '', findings: [recovered], partial: true };
          }
          return { summary: '', findings: [] };
        },
      } as ReviewBackend,
      'main',
      new Semaphore(2),
    );
    const rows: Parameters<NonNullable<Parameters<typeof runShardedReview>[0]['onCoverage']>>[0][] =
      [];
    const review = runShardedReview({
      backend,
      model: 'test/model',
      guidelinesForPrompt: '',
      shardPlans: plans,
      changedFiles: shards.flat().map((f) => f.filename),
      log: () => {},
      onCoverage: (row) => rows.push(row),
    });
    if (failure === 'throw') await assert.rejects(review, /refusing to post partial/);
    else
      assert.deepEqual(await review, {
        summary: '',
        findings: [recovered],
        coverageGap: {
          label: 'review',
          reason: '1 of 6 pages cut off, timed out or empty; not fully reviewed: `a5.ts`',
        },
      });
    assert.equal(maximum, 2);
    assert.deepEqual(rows.find((row) => row.delivery)?.delivery, {
      expectedHunks: 6,
      deliveredHunks: 5,
      expectedTasks: 6,
      completedTasks: 5,
      incompleteTasks: 1,
    });
  }
});

test('a hunk split across pages counts as unreviewed until every part completed', () => {
  const file = (filename: string) => ({ filename, patch: '' });
  const unit = (id: string, hunk: string, filename: string) => ({ id, hunk, file: file(filename) });
  const plans = [
    { label: 'p1', units: [unit('h1#0', 'h1', 'a.ts'), unit('h2', 'h2', 'a.ts')] },
    { label: 'p2', units: [unit('h1#1', 'h1', 'a.ts'), unit('h3', 'h3', 'b.ts')] },
  ];
  assert.deepEqual(uncoveredFiles(plans, new Set(['p1'])), [
    { path: 'a.ts', hunks: 1, totalHunks: 2 },
    { path: 'b.ts', hunks: 1, totalHunks: 1 },
  ]);
  assert.deepEqual(uncoveredFiles(plans, new Set(['p1', 'p2'])), []);
});

test('late diff pages receive actual unchanged caller code and verifier selection includes citations and file-level findings', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'review-page-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', workspace]);
  await writeFile(
    join(workspace, 'money.ts'),
    'export function total(n: number) {\nreturn n * 100;\n}\n',
  );
  await writeFile(
    join(workspace, 'consumer.ts'),
    "import { total as amount } from './money.js';\nexport const charge = amount(1) * 100;\n",
  );
  execFileSync('git', ['add', '.'], { cwd: workspace });
  const filler = Array.from({ length: 22 }, (_, i) => ({
    filename: `f${i}.ts`,
    patch: '@@ -1 +1 @@\n-a\n+b',
  }));
  const file = {
    filename: 'money.ts',
    patch: '@@ -1,3 +1,3 @@\n export function total(n: number) {\n-return n;\n+return n * 100;\n }',
  };
  const all = [...filler, file];
  const plans = buildShardPlans({ ...base, shards: [[file]], evidenceReserveBytes: 8192 });
  const usage = '## Changed symbol usage\n- `total` — referenced by unchanged: consumer.ts';
  const store = new EvidenceStore(workspace, all);
  await addReviewEvidence(plans, store, renderPrompt, budget, () => {}, usage);
  assert.match(plans[0].context, /charge = amount\(1\) \* 100/);
  assert.ok(plans[0].context.endsWith(usage));
  assert.ok(measureReviewPrompt(renderPrompt(plans[0].context), budget).fits);
  const other = buildShardPlans({ ...base, shards: [filler] });
  assert.match(
    targetedDiff([...other, ...plans], [{ path: 'f0.ts', line: 1, body: 'See `money.ts:2`.' }]),
    /return n \* 100/,
  );
  assert.match(
    targetedDiff(plans, [{ path: 'money.ts', line: 0, body: 'file-level concern' }]),
    /return n \* 100/,
  );
  // Rules-only test files sit on no page, so their hunks come in as bare units.
  const test = { filename: 't.spec.ts', patch: '@@ -0,0 +1 @@\n+it()' };
  assert.match(
    targetedDiff(
      [...plans, { units: diffUnits(test) }],
      [{ path: 't.spec.ts', line: 1, body: '' }],
    ),
    /\+it\(\)/,
  );
});

test('off-page files are rules-only tests and open threads outside the scope', () => {
  const files = ['a.ts', 'b.spec.ts', 'c.ts', 'd.ts'].map((filename) => ({ filename, patch: '' }));
  const picked = offPageFiles(
    files,
    new Set(['a.ts', 'b.spec.ts']),
    new Set(['b.spec.ts']),
    // a.ts is on a main page already; d.ts has no open thread.
    new Set(['a.ts', 'c.ts']),
  );
  assert.deepEqual(
    picked.map((file) => file.filename),
    ['b.spec.ts', 'c.ts'],
  );
});

test('large auxiliary guidelines preserve every rule and hunk within the assembled budget', () => {
  const labels = ['.cursorrules', '.windsurfrules', '.coderabbit.yaml', 'greptile.json'];
  const docs = Array.from({ length: 32 }, (_, i) => ({
    label: i < labels.length ? labels[i] : `rule-${i}.md`,
    text: `### Internal section\n${'東京 rule. '.repeat(240)}`,
    relevance: 1 as const,
  }));
  const guidelineLabels = docs.map((doc) => doc.label);
  const guidelines = formatGuidelines({ docs, referenced: [], budgetExhausted: false });
  const files = Array.from({ length: 7 }, (_, i) => ({
    filename: `src/file-${i}.ts`,
    patch: '@@ -1 +1 @@\n-old()\n+new()',
  }));
  for (const renderPrompt of [
    (context: string, rules: string) =>
      assembleReviewPrompt(
        context,
        rules,
        `${REVIEW_LENSES.interactions}\n${GUIDELINE_REVIEW_LENS}`,
      ),
    assembleGuidelineCompliancePrompt,
  ]) {
    assert.throws(
      () =>
        buildShardPlans({
          ...base,
          shards: [files],
          renderPrompt: (context) => renderPrompt(context, guidelines),
        }),
      /before any diff/,
    );
    const plans = buildAuxiliaryPlans({
      ...base,
      shards: [files],
      guidelines,
      guidelineLabels,
      renderPrompt,
      evidenceReserveBytes: 8192,
    });
    assert.ok(plans.length > 1);
    assert.equal(plans.map((plan) => plan.guidelines).join(''), guidelines);
    assert.equal(new Set(plans.map((plan) => plan.label)).size, plans.length);
    for (const plan of plans) {
      assert.ok(
        guidelineLabels.some(
          (label) =>
            plan.guidelines!.startsWith(`### ${label}\n`) ||
            plan.guidelines!.startsWith(`### ${label} [part `),
        ),
      );
      assert.equal(plan.units!.length, 7);
      assert.ok(
        measureReviewPrompt(renderPrompt(plan.context, plan.guidelines!), budget, 8192).fits,
      );
      assert.equal(plan.diffCoverage.omittedFiles + plan.diffCoverage.truncatedFiles, 0);
    }
    const rootRules = formatGuidelines({
      docs: labels.map((label) => ({
        label,
        text: 'Preserve the public contract.\n'.repeat(1000),
        relevance: 1,
      })),
      referenced: [],
      budgetExhausted: false,
    });
    const rootPlans = buildAuxiliaryPlans({
      ...base,
      shards: [files],
      guidelines: rootRules,
      guidelineLabels: labels,
      renderPrompt,
    });
    assert.ok(rootPlans.length > 1);
    assert.equal(rootPlans.map((plan) => plan.guidelines).join(''), rootRules);
    const small = buildAuxiliaryPlans({
      ...base,
      shards: [files],
      guidelineLabels,
      guidelines: 'Global rules',
      renderPrompt,
    });
    assert.equal(small.length, 1);
    assert.equal(small[0].guidelines, 'Global rules');
    assert.throws(
      () =>
        buildAuxiliaryPlans({
          ...base,
          shards: [files],
          guidelineLabels,
          guidelines: 'x'.repeat(130000),
          renderPrompt,
        }),
      /before any diff/,
    );
  }
});

test('auxiliary planning frees guideline space for a long changed line without dropping it', () => {
  const guidelines = `### a.md\n${'rule '.repeat(4000)}\n\n### b.md\n${'rule '.repeat(4000)}`;
  const patch = `@@ -0,0 +1 @@\n+${'x'.repeat(30000)}`;
  const shards = [[{ filename: 'src/long.ts', patch }]];
  const renderPrompt = (context: string, rules: string) => assembleReviewPrompt(context, rules);
  assert.throws(
    () =>
      buildShardPlans({
        ...base,
        shards,
        evidenceReserveBytes: 8192,
        renderPrompt: (context) => renderPrompt(context, guidelines),
      }),
    /one diff line/,
  );
  const options = {
    ...base,
    shards,
    guidelines,
    guidelineLabels: ['a.md', 'b.md'],
    renderPrompt,
    evidenceReserveBytes: 8192,
  };
  const plans = buildAuxiliaryPlans(options);
  assert.equal(plans.length, 2);
  assert.equal(plans.map((plan) => plan.guidelines).join(''), guidelines);
  for (const plan of plans) {
    assert.equal(plan.units![0].file.patch, patch);
    assert.ok(measureReviewPrompt(renderPrompt(plan.context, plan.guidelines!), budget, 8192).fits);
  }
  assert.throws(
    () =>
      buildAuxiliaryPlans({
        ...options,
        shards: [[{ filename: 'src/long.ts', patch: `@@ -0,0 +1 @@\n+${'x'.repeat(200000)}` }]],
      }),
    /one diff line/,
  );
});

test('the context pack sits before the page diff, and pages it cannot serve fall back', async () => {
  const budget = reviewPromptBudget('opencode', { contextTokens: 200_000 });
  const file = {
    filename: 'money.ts',
    patch:
      '@@ -1,3 +1,3 @@\n export function total(n: number) {\n-  return n;\n+  return n * 100;\n }',
  };
  const page = () =>
    buildShardPlans({
      coreContext: '## Pull request\nTitle: money',
      shards: [[file]],
      renderPrompt: (context) => assembleReviewPrompt(context, '', '', false, true),
      budget,
      evidenceReserveBytes: 8192,
      numberedDiff: true,
    })[0];
  const pack = {
    text: '## Context pack\nPACKED',
    supplied: {
      ranges: new Map(),
      lines: new Map(),
      symbols: new Set<string>(),
      directories: new Set<string>(),
    },
    state: 'complete' as const,
    omitted: 0,
    uncollected: 0,
    slices: { surrounding: { items: 1, bytes: 1 } },
  };
  const plans = [page(), page(), page(), page(), page()];
  const before = plans[3].context;
  const signals = new Set<AbortSignal>();
  const results = await addContextPack({
    plans,
    build: async (plan, _budgetBytes, signal) => {
      signals.add(signal);
      if (plan === plans[1])
        return { ...pack, uncollected: 2, slices: { directories: { items: 1, bytes: 10 } } };
      if (plan === plans[2]) throw new Error('boom');
      if (plan === plans[3]) return { ...pack, text: '## Context pack\n' + 'x'.repeat(300_000) };
      if (plan === plans[4]) return { ...pack, state: 'partial' as const };
      return pack;
    },
    renderPrompt: (context) =>
      assembleReviewPrompt(context, '', '', false, true, { contextPack: true }),
    budget,
    log: () => {},
  });
  assert.deepEqual(
    results.map(({ row }) => [row.state, row.reason]),
    [
      ['complete', undefined],
      ['fallback', 'empty'],
      ['fallback', 'error'],
      ['fallback', 'overflow'],
      ['fallback', 'partial'],
    ],
  );
  assert.equal(results[1].row.uncollected, 2);
  assert.equal(signals.size, plans.length);
  assert.match(plans[0].context, /PACKED\n\n## Diff hunks\n[\s\S]*\n2 \+  return n \* 100;\n/);
  assert.ok(!plans[1].context.includes('PACKED'));
  assert.equal(plans[3].context, before);
  assert.deepEqual(
    plans.map((plan) => plan.contextPack),
    [true, undefined, undefined, undefined, undefined],
  );
});

test('a page whose pack deadline expired keeps collected code and logs only deadline fallbacks as timeout', async (t) => {
  t.mock.method(AbortSignal, 'timeout', () =>
    AbortSignal.abort(new DOMException('expired', 'TimeoutError')),
  );
  const budget = reviewPromptBudget('opencode', { contextTokens: 200_000 });
  const file = { filename: 'money.ts', patch: '@@ -1 +1 @@\n-old\n+new' };
  const plans = [0, 1, 2, 3].map(
    () =>
      buildShardPlans({
        coreContext: '## Pull request',
        shards: [[file]],
        renderPrompt: (context) => assembleReviewPrompt(context, '', '', false, true),
        budget,
        evidenceReserveBytes: 8192,
      })[0],
  );
  const pack = (slices: ContextPack['slices']): ContextPack => ({
    text: '## Context pack\nPACKED',
    supplied: { ranges: new Map(), lines: new Map(), symbols: new Set(), directories: new Set() },
    state: 'complete',
    omitted: 0,
    uncollected: 3,
    slices,
  });
  const results = await addContextPack({
    plans,
    build: async (plan, _budgetBytes, signal) => {
      if (plan === plans[0]) return pack({ surrounding: { items: 1, bytes: 1 } });
      if (plan === plans[2]) throw signal.reason;
      if (plan === plans[3]) throw new Error('boom');
      return pack({});
    },
    renderPrompt: (context) =>
      assembleReviewPrompt(context, '', '', false, true, { contextPack: true }),
    budget,
    log: () => {},
  });
  assert.deepEqual(
    results.map(({ row }) => [row.state, row.reason]),
    [
      ['complete', undefined],
      ['fallback', 'timeout'],
      ['fallback', 'timeout'],
      ['fallback', 'error'],
    ],
  );
});

test('only the page that got a context pack asks its backend for the pack prompt', async () => {
  const shards = ['a.ts', 'b.ts'].map((filename) => [
    { filename, patch: '@@ -1 +1 @@\n-old\n+new' },
  ]);
  const plans = buildShardPlans({ ...base, shards });
  plans[0].contextPack = true;
  const received = new Map<string | undefined, boolean | undefined>();
  await runShardedReview({
    backend: {
      name: 'fake',
      async runReview(_model, _context, _guidelines, _log, options): Promise<ReviewResult> {
        received.set(options?.label, options?.contextPack);
        if (options?.label === 'review-shard-1') throw new Error('Upstream idle timeout exceeded');
        return { summary: '', findings: [], addressedPriorComments: [] };
      },
    } as ReviewBackend,
    model: 'test/model',
    guidelinesForPrompt: '',
    shardPlans: plans,
    changedFiles: shards.flat().map((f) => f.filename),
    log: () => {},
  });
  assert.deepEqual(
    [...received.keys()],
    ['review-shard-1', 'review-shard-2', 'review-shard-1-retry'],
  );
  assert.equal(received.get('review-shard-1'), true);
  assert.equal(received.get('review-shard-1-retry'), true);
  assert.ok(!received.get('review-shard-2'));
});

test('plans auxiliary pages that the main model can rerun on fallback', () => {
  const listed = reviewPromptBudget('vibe', VIBE_MODEL_LIMITS['deepseek-v4-1-flash-1017']);
  const unlisted = reviewPromptBudget('vibe');
  const files = Array.from({ length: 30 }, (_, i) => ({
    filename: `src/f${i}.ts`,
    patch: `@@ -1 +1,200 @@\n${'+const value = compute(input);\n'.repeat(200)}`,
  }));
  const plan = (mainFallback: boolean) =>
    buildAuxiliaryPlans({
      coreContext: '',
      shards: [files],
      budget: auxiliaryPlanBudget(listed, unlisted, mainFallback),
      guidelines: 'Global rules',
      guidelineLabels: [],
      renderPrompt: assembleGuidelineCompliancePrompt,
    }).map((page) => assembleGuidelineCompliancePrompt(page.context, page.guidelines!));
  const fitsUnlisted = (prompt: string) => measureReviewPrompt(prompt, unlisted).fits;
  assert.ok(
    plan(true).every((prompt) => fitsUnlisted(prompt) && measureReviewPrompt(prompt, listed).fits),
  );
  assert.ok(!plan(false).every(fitsUnlisted));
});
