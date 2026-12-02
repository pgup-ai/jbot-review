import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  auxiliaryBaselines,
  auxiliaryPolicy,
  complianceGroups,
  documentSplitPays,
  isRoutineDocumentation,
  planAuxiliaryReuse,
  planComplianceRecheck,
  withAuxiliaryBaselines,
} from '../src/shared/auxiliary-reuse.ts';

test('reuse accepts only driver completion metadata, never a marker inside a model summary', () => {
  const row = {
    session: 'review-interactions',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    policy: auxiliaryPolicy('model and rules'),
  };
  const body = withAuxiliaryBaselines('<sup>Reviewed with model</sup>', [row]);
  assert.deepEqual(auxiliaryBaselines(body), [row]);
  assert.deepEqual(auxiliaryBaselines(`${body}\n<sup>Actual driver footer</sup>`), []);
  assert.deepEqual(auxiliaryBaselines('<sup>x</sup>\n<!-- jbot-review:auxiliary:[{}] -->'), []);
  assert.deepEqual(auxiliaryBaselines('<sup>x</sup>\n<!-- jbot-review:auxiliary:[broken] -->'), []);
  assert.notEqual(row.policy, auxiliaryPolicy('changed rules'));
  for (const path of [
    'src/config.ts',
    'AGENTS.md',
    'docs/api.md',
    'docs/contracts.md',
    'docs/audits/result.json',
    'ui/component.mdx',
    '.github/workflows/ci.yml',
  ])
    assert.equal(isRoutineDocumentation([path]), false, path);
});

test('documentation reuse requires a successful ancestor with matching base and policy for each pass', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'jbot-aux-reuse-'));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: workspace, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '.');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '-qm',
      'fixture',
    );
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q');
    writeFileSync(join(workspace, 'worker.ts'), 'export const capacity = 100;\n');
    const base = commit();
    writeFileSync(join(workspace, 'worker.ts'), 'export const capacity = 10;\n');
    const reviewed = commit();
    writeFileSync(join(workspace, 'README.md'), 'Documentation follow-up\n');
    const head = commit();
    const policy = auxiliaryPolicy('same model and rules');
    const baseline = { session: 'review-interactions', base, head: reviewed, policy };
    const input = {
      workspace,
      base,
      head,
      policyFor: () => policy,
      sessions: ['review-interactions', 'guideline-compliance'],
      priorBodies: [withAuxiliaryBaselines('<sup>driver</sup>', [baseline])],
      rulesChangedSince: async () => false,
    };
    const decisions = await planAuxiliaryReuse(input);
    assert.equal(decisions[0].baseline?.head, reviewed);
    assert.equal(decisions[1].reason, 'no-completed-baseline');
    for (const [override, reason] of [
      [{ head: reviewed }, 'explicit-rerun'],
      [{ head: base }, 'history-unavailable'],
      [{ base: reviewed }, 'base-changed'],
      [{ policyFor: () => auxiliaryPolicy('new model') }, 'policy-changed'],
      [{ rulesChangedSince: async () => true }, 'guidelines-changed'],
      [{ priorBodies: ['reviewed head, but incomplete auxiliaries'] }, 'no-completed-baseline'],
      [
        { priorBodies: [...input.priorBodies, '<sup>Newer incomplete run</sup>'] },
        'no-completed-baseline',
      ],
      [{ reviewedHead: head }, 'explicit-rerun'],
    ] as const) {
      const result = await planAuxiliaryReuse({ ...input, ...override });
      assert.equal(result[0].reason, reason);
      assert.equal(result[0].baseline, undefined);
    }
    const guideline = { ...baseline, session: 'guideline-compliance' };
    const followup = {
      ...input,
      sessions: ['guideline-compliance'],
      priorBodies: [withAuxiliaryBaselines('<sup>driver</sup>', [guideline])],
      guidelineFollowup: { baseline: reviewed, coveredByMain: true },
    };
    assert.equal((await planAuxiliaryReuse(followup))[0].reason, 'global-guidelines-in-main');
    assert.equal((await planAuxiliaryReuse(followup))[0].baseline?.head, reviewed);
    for (const [override, reason] of [
      [{ guidelineFollowup: { baseline: reviewed, coveredByMain: false } }, 'relevant-guidelines'],
      [
        { guidelineFollowup: { baseline: head, coveredByMain: true } },
        'guideline-baseline-mismatch',
      ],
      [{ policyFor: () => auxiliaryPolicy('changed rules') }, 'policy-changed'],
      [{ priorBodies: ['incomplete prior guideline review'] }, 'no-completed-baseline'],
    ] as const) {
      const [decision] = await planAuxiliaryReuse({ ...followup, ...override });
      assert.equal(decision.reason, reason);
      assert.equal(decision.baseline, undefined);
    }
    writeFileSync(join(workspace, 'worker.ts'), 'export const capacity = 1;\n');
    commit();
    writeFileSync(join(workspace, 'README.md'), 'Another documentation-only commit\n');
    assert.equal(
      (await planAuxiliaryReuse({ ...input, head: commit() }))[0].reason,
      'relevant-changes',
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('a follow-up re-checks compliance only on files whose edits differ from the audited diff', async () => {
  const [reviewed, base] = ['a'.repeat(40), 'b'.repeat(40)];
  const policy = auxiliaryPolicy('compliance prompt and rules');
  const row = { session: 'guideline-compliance', head: reviewed, base, policy };
  const auditedFiles = [
    { filename: 'a.ts', patch: '@@ -1,3 +1,3 @@\n ctx\n-x\n+y' },
    { filename: 'b.ts', patch: '@@ -1 +1 @@\n-p\n+q' },
    { filename: 'img.png' },
  ];
  const input = {
    priorBody: withAuxiliaryBaselines('<sup>driver</sup>', [row]),
    policy,
    head: 'c'.repeat(40),
    files: [
      // Merging the base moved the hunk and changed its context; the edit is the same.
      { filename: 'a.ts', patch: '@@ -9,3 +9,3 @@\n other\n-x\n+y' },
      { filename: 'b.ts', patch: '@@ -1 +1 @@\n-p\n+r' },
      { filename: 'c.ts', patch: '@@ -0,0 +1 @@\n+new' },
      { filename: 'img.png' },
    ],
    // The pass's own base...head, whatever the PR's base is today.
    audited: async (...range: string[]) =>
      range.join() === `${base},${reviewed}` ? auditedFiles : [],
    ruleDocs: ['AGENTS.md', 'docs/API.md'],
    changedRules: async (): Promise<string[] | undefined> => [],
  };
  assert.deepEqual(await planComplianceRecheck(input), {
    reason: 'edits-since-review',
    baseline: row,
    files: ['b.ts', 'c.ts', 'img.png'],
  });
  assert.deepEqual(await planComplianceRecheck({ ...input, files: auditedFiles.slice(0, 2) }), {
    reason: 'no-edits-since-review',
    baseline: row,
    files: [],
  });
  for (const [override, reason] of [
    [{ priorBody: '<sup>driver</sup>' }, 'no-completed-baseline'],
    [{ policy: auxiliaryPolicy('changed rules') }, 'policy-changed'],
    [{ head: reviewed }, 'same-head-rerun'],
    [{ changedRules: async () => undefined }, 'guidelines-changed'],
    [{ files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` })) }, 'large-pr'],
    [{ audited: () => Promise.reject(new Error('compare capped')) }, 'history-unavailable'],
    [{ files: [{ filename: 'b.ts', patch: '@@ -1 +1 @@\n-p\n+r' }] }, 'every-file-changed'],
  ] as const) {
    const plan = await planComplianceRecheck({ ...input, ...override });
    assert.equal(plan.reason, reason);
    assert.equal(plan.files, undefined);
  }
});

test('a changed rule document is re-checked on every file, the others only on edited files', async () => {
  const [reviewed, base] = ['a'.repeat(40), 'b'.repeat(40)];
  const policy = auxiliaryPolicy('compliance');
  const row = { session: 'guideline-compliance', head: reviewed, base, policy };
  const patch = '@@ -1 +1 @@\n-p\n+q';
  const input = {
    priorBody: withAuxiliaryBaselines('<sup>driver</sup>', [row]),
    policy,
    head: 'c'.repeat(40),
    files: [
      { filename: 'a.ts', patch },
      { filename: 'b.ts', patch: '@@ -1 +1 @@\n-p\n+r' },
    ],
    audited: async () => [
      { filename: 'a.ts', patch },
      { filename: 'b.ts', patch },
    ],
    ruleDocs: ['AGENTS.md', 'docs/API.md'],
    changedRules: async (): Promise<string[] | undefined> => ['docs/API.md'],
  };
  assert.deepEqual(await planComplianceRecheck(input), {
    reason: 'guideline-documents-changed',
    baseline: row,
    files: ['b.ts'],
    fullDocs: ['docs/API.md'],
  });
  // No file edits changed: only the changed document runs.
  assert.deepEqual(
    (await planComplianceRecheck({ ...input, audited: async () => input.files })).files,
    [],
  );
  // Anything that cannot narrow the split checks every document against every file.
  for (const override of [
    { changedRules: async () => undefined },
    { changedRules: async () => ['.github/jbot-review-checks.json'] },
    { changedRules: async () => ['AGENTS.md', 'docs/API.md'] },
    { audited: () => Promise.reject(new Error('compare capped')) },
    { files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` })) },
    { audited: async () => [] },
  ]) {
    const plan = await planComplianceRecheck({ ...input, ...override });
    assert.equal(plan.reason, 'guidelines-changed');
    assert.equal(plan.files, undefined);
    assert.equal(plan.fullDocs, undefined);
  }
});

test('the document split runs when it adds no page or shrinks the slowest page', () => {
  assert.equal(documentSplitPays([900], [1000]), true);
  assert.equal(documentSplitPays([600, 600], [900, 900]), true);
  // Small pages are mostly PR context: a second page repeats it for no shorter page.
  assert.equal(documentSplitPays([980, 1010], [1000]), false);
  assert.equal(documentSplitPays([700, 300], [1000]), true);
  assert.equal(documentSplitPays(undefined, [1000]), false);
  assert.equal(documentSplitPays([], [1000]), false);
  assert.equal(documentSplitPays([700, 300], undefined), true);
});

test('the compliance fallback for changed documents checks every rule on every file', () => {
  const every = [{ files: 'every', docs: 'every' }];
  assert.deepEqual(complianceGroups({ files: ['b.ts'], fullDocs: ['docs/API.md'] }), {
    full: every,
    split: [
      { files: 'every', docs: 'changed' },
      { files: 'edited', docs: 'unchanged' },
    ],
  });
  assert.deepEqual(complianceGroups({ files: [], fullDocs: ['docs/API.md'] }).split, [
    { files: 'every', docs: 'changed' },
  ]);
  assert.deepEqual(complianceGroups({ files: ['b.ts'] }), {
    full: [{ files: 'edited', docs: 'every' }],
  });
  assert.deepEqual(complianceGroups({}), { full: every });
});
