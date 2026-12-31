import { reviewExperiment, type ReviewExperiment } from '../src/shared/review-experiment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeOptions } from '../src/shared/runner.ts';
import {
  auxiliaryModelPolicy,
  effectiveReasoningEffort,
  modelPolicy,
  runConfiguration,
  runIdentity,
  roleTelemetry,
} from '../src/shared/run-telemetry.ts';

test('configuration fingerprints policy changes while excluding credentials and arbitrary model options', () => {
  const options = normalizeOptions({
    modelOptions: { reasoningEffort: 'medium', secret: 'secret-value' },
    auxApiKey: 'secret-value',
    auxBaseURL: 'https://private.example',
    shardCachePath: '/private/cache',
  });
  const first = runConfiguration(options, 'opencode/a');
  assert.doesNotMatch(JSON.stringify(first), /secret-value|private/);
  assert.equal(
    first.configurationHash,
    runConfiguration(
      {
        ...options,
        auxApiKey: 'different',
        modelOptions: { reasoningEffort: 'medium', secret: 'different' },
      },
      'opencode/a',
    ).configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration({ ...options, scrubSessionEnv: false }, 'opencode/a').configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration(
      { ...options, modelPool: ['opencode/a', 'opencode/a', 'devin/b'] },
      'opencode/a',
    ).configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration({ ...options, commandCodeTools: false }, 'opencode/a').configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration({ ...options, guidelineSweep: true }, 'opencode/a').configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration({ ...options, sharedPrefixPrompt: true }, 'opencode/a').configurationHash,
  );
  assert.notEqual(
    first.configurationHash,
    runConfiguration({ ...options, rulesOnlyTests: false }, 'opencode/a').configurationHash,
  );
  assert.equal(
    first.configurationHash,
    runConfiguration({ ...options, rulesOnlyTests: true }, 'opencode/a').configurationHash,
  );
  const custom = { ...reviewExperiment({}), preset: 'custom' as const };
  const configuration = (experiment: ReviewExperiment) =>
    runConfiguration({ ...options, experiment }, 'opencode/a');
  const baseline = configuration(custom);
  const documented = configuration({ ...custom, docsPath: '/private/docs.json' });
  assert.notEqual(documented.configurationHash, baseline.configurationHash);
  assert.equal(documented.configuration.evidenceDocsEnabled, true);
  assert.doesNotMatch(JSON.stringify(documented), /private|docs\.json/);
  assert.equal(
    documented.configurationHash,
    configuration({ ...custom, docsPath: '/another/location.json' }).configurationHash,
  );
  for (const key of ['jevPrefetch', 'explorationEvidence', 'verificationEvidence'] as const)
    assert.notEqual(
      configuration({ ...custom, [key]: 'on' }).configurationHash,
      baseline.configurationHash,
    );
  const linked = {
    ...custom,
    exploration: { ...custom.exploration, readEvidence: 'linked' as const },
  };
  assert.notEqual(
    configuration(linked).configurationHash,
    configuration({ ...linked, exploration: { ...linked.exploration, readEvidence: true } })
      .configurationHash,
  );
  assert.notEqual(
    configuration({
      ...linked,
      exploration: { ...linked.exploration, readEvidencePhase: 'review' },
    }).configurationHash,
    configuration({
      ...linked,
      exploration: { ...linked.exploration, readEvidencePhase: 'verification' },
    }).configurationHash,
  );
  for (const key of ['checkpoints', 'readEvidence', 'batchDiffRecovery'] as const)
    assert.notEqual(
      configuration({
        ...custom,
        exploration: { ...custom.exploration, [key]: !custom.exploration[key] },
      }).configurationHash,
      baseline.configurationHash,
    );
  for (const key of ['shared', 'handoff', 'prefetch', 'cacheDir'] as const) {
    const changed = configuration({
      ...custom,
      reuse: { ...custom.reuse, [key]: key === 'cacheDir' ? '/private/operator/cache' : true },
      docsPath: '/private/operator/docs.json',
    });
    assert.notEqual(changed.configurationHash, baseline.configurationHash);
    assert.doesNotMatch(JSON.stringify(changed), /private|operator/);
  }
  assert.equal(
    runConfiguration({ ...options, sdkEngine: 'https://secret.example' }, 'opencode/a')
      .configuration.sdkEngine,
    'unrecognized',
  );
});

test('a pool draw or membership is not a policy change; explicit options and a single model are', () => {
  const pool = normalizeOptions({ modelPool: ['opencode/a', 'poolside/b'] });
  const policy = (options: typeof pool, model: string) =>
    JSON.stringify(modelPolicy(options, { model, auxModel: model }));
  // Provider defaults follow the draw: 'low' on most providers, 'default' on Poolside.
  assert.equal(
    policy({ ...pool, modelOptions: { reasoningEffort: 'low' } }, 'opencode/a'),
    policy({ ...pool, modelOptions: { reasoningEffort: 'default' } }, 'poolside/b'),
  );
  assert.equal(
    policy(pool, 'opencode/a'),
    policy({ ...pool, modelPool: ['opencode/a', 'commandcode/c', 'opencode/d'] }, 'opencode/a'),
  );
  const explicit = { ...pool, modelOptionsExplicit: true };
  assert.notEqual(
    policy({ ...explicit, modelOptions: { reasoningEffort: 'low' } }, 'opencode/a'),
    policy({ ...explicit, modelOptions: { reasoningEffort: 'high' } }, 'opencode/a'),
  );
  const single = normalizeOptions({});
  // Baselines compare the severity floor themselves; telemetry still records it.
  assert.equal(
    policy(single, 'opencode/a'),
    policy({ ...single, minSeverity: 'P2' }, 'opencode/a'),
  );
  assert.equal(runConfiguration(single, 'opencode/a').configuration.minSeverity, 'nit');
  assert.notEqual(
    policy(single, 'opencode/a'),
    policy({ ...single, maxFindings: 3 }, 'opencode/a'),
  );
  assert.notEqual(policy(single, 'opencode/a'), policy(single, 'opencode/b'));
  // Auxiliary baselines also ignore defaults sized to the diff, but not explicit options,
  // and key the aux backend unless it follows a pool's draw.
  const aux = (
    modelOptions: Record<string, unknown>,
    { explicit = false, auxBackend = 'opencode', options = single } = {},
  ) =>
    JSON.stringify(
      auxiliaryModelPolicy(
        { ...options, modelOptions, modelOptionsExplicit: explicit },
        { model: 'opencode/a', auxModel: 'opencode/a', auxBackend },
      ),
    );
  assert.equal(aux({ reasoningEffort: 'high' }), aux({ reasoningEffort: 'medium' }));
  assert.notEqual(aux({ topP: 1 }, { explicit: true }), aux({ topP: 0.5 }, { explicit: true }));
  assert.notEqual(aux({}), aux({}, { auxBackend: 'poolside' }));
  assert.equal(aux({}, { options: pool }), aux({}, { options: pool, auxBackend: 'commandcode' }));
});

test('attempt identity distinguishes reruns without confusing the reviewed SHA with the reviewer revision', () => {
  const identity = runIdentity({
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_JOB: 'review',
    GITHUB_SHA: 'reviewed-head',
    JBOT_IMAGE_VARIANT: 'slim',
    TOKEN: 'secret',
  });
  assert.deepEqual(identity, {
    reviewerRevision: 'unbundled',
    workflowRunId: '123',
    workflowRunAttempt: 2,
    workflowJob: 'review',
    imageVariant: 'slim',
  });
  assert.deepEqual(runIdentity({ JBOT_IMAGE_VARIANT: 'opencode' }), {
    reviewerRevision: 'unbundled',
    imageVariant: 'opencode',
  });
  assert.deepEqual(
    runIdentity({
      GITHUB_RUN_ID: 'https://private.example',
      GITHUB_RUN_ATTEMPT: 'token',
      GITHUB_JOB: 'secret/value',
      JBOT_IMAGE_VARIANT: 'unknown',
    }),
    { reviewerRevision: 'unbundled' },
  );
});

test('effective effort follows the backend contract rather than claiming every requested option was applied', () => {
  const ctx = {
    auxModel: 'commandcode/zai/glm-5.3-flash',
    mainModelOptions: { reasoningEffort: 'medium' },
    auxModelOptions: { reasoningEffort: 'low' },
    explicit: false,
  };
  assert.equal(
    effectiveReasoningEffort('commandcode', ctx.auxModel, ctx.auxModelOptions, ctx),
    undefined,
  );
  assert.equal(
    effectiveReasoningEffort('acp:devin', 'devin/a', ctx.mainModelOptions, ctx),
    undefined,
  );
  assert.equal(
    effectiveReasoningEffort('opencode', 'opencode/a', { reasoningEffort: 'default' }, ctx),
    undefined,
  );
  assert.equal(effectiveReasoningEffort('opencode', 'opencode/a', ctx.auxModelOptions, ctx), 'low');
  assert.equal(effectiveReasoningEffort('vibe', 'vibe/a', ctx.mainModelOptions, ctx), 'medium');
  assert.equal(
    effectiveReasoningEffort('poolside', 'poolside/laguna-s-2.1', ctx.auxModelOptions, ctx),
    'low',
  );
  assert.equal(
    roleTelemetry({ name: 'commandcode' }, 'commandcode/a').workspaceAccess,
    'embedded-only',
  );
  assert.equal(
    roleTelemetry({ name: 'commandcode', canReadWorkspace: true }, 'commandcode/a').workspaceAccess,
    'read-only',
  );
  assert.equal(
    roleTelemetry({ name: 'vibe', writesWorkspace: true }, 'vibe/a').workspaceAccess,
    'read-write',
  );
  assert.equal(
    roleTelemetry({ name: 'opencode', observability: 'enforceable' }, 'opencode/a').workspaceAccess,
    'read-only',
  );
  for (const model of ['openai-compatible/gemini-2.5-pro', 'openai-compatible/gpt-5']) {
    assert.equal(roleTelemetry({ name: 'opencode' }, model).workspaceAccess, 'embedded-only');
  }
  assert.equal(
    effectiveReasoningEffort('poolside', 'poolside/laguna-s-2.1', undefined, ctx),
    undefined,
  );
  assert.equal(roleTelemetry(undefined, 'opencode/a', 'low').reasoningEffort, undefined);
  assert.equal(roleTelemetry(undefined, 'opencode/a').workspaceAccess, 'unavailable');
  for (const backend of ['opencode', 'poolside']) {
    assert.equal(
      roleTelemetry({ name: backend }, 'opencode/a', 'high').workspaceAccess,
      'read-only',
    );
  }
});
