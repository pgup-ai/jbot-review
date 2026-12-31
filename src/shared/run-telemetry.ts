import { reviewExperiment } from './review-experiment.ts';
import { createHash } from 'node:crypto';
import { parseModelName } from '@symma/protocol';
import { backendCanReadWorkspace, cliBackendForProvider } from './backend-selection.ts';
import { modelSupportsAgenticTools } from './config.ts';
import type { ReviewBackend } from './session-concurrency.ts';
import { commandCodeSessionEffort } from './commandcode.ts';
import { dshReasoningEffort } from './dsh.ts';
import { poolsideReasoningEffort } from './poolside.ts';
import type { ReviewRunOptions } from './runner.ts';

declare const __JBOT_REVIEWER_REVISION__: string;

const POLICY_KEYS = [
  'enhancedContext',
  'scrubSessionEnv',
  'dryRun',
  'autoApprove',
  'maxFindings',
  'minSeverity',
  'includePriorComments',
  'guidelinePass',
  'guidelineSweep',
  'contextTrim',
  'embeddedFirstPrompt',
  'guidelineWiden',
  'verifierSlimContext',
  'commandCodeTools',
  'verifyOverlapGrace',
  'sharedPrefixPrompt',
  'reviewPasses',
  'verifyFindings',
  'timeBudgetMinutes',
  'reviewShards',
  'modelOptionsExplicit',
  'promptCache',
  'skipDocOnly',
  'skipUnchanged',
  'dynamicFanout',
  'maxConcurrentSessions',
  'evidenceQuotes',
] as const satisfies readonly (keyof ReviewRunOptions)[];

export function runConfiguration(
  options: ReviewRunOptions,
  model: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const experiment = options.experiment ?? reviewExperiment(env);
  const { cacheDir, ...reuse } = experiment.reuse;
  const configuration = {
    ...Object.fromEntries(POLICY_KEYS.map((key) => [key, options[key]])),
    // Absent when off, so an opted-out run keeps the hash it had before the arm existed.
    ...(options.verifyOverlapGrace && options.verifyAuxReady ? { verifyAuxReady: true } : {}),
    ...(options.rulesOnlyTests ? { rulesOnlyTests: true } : {}),
    sdkEngine: ['auto', 'dsh', 'opencode'].includes(options.sdkEngine ?? '')
      ? options.sdkEngine
      : 'unrecognized',
    shardCacheEnabled: Boolean(options.shardCachePath),
    reviewExperiment: experiment.preset,
    jevPrefetch: experiment.jevPrefetch,
    explorationEvidence: experiment.explorationEvidence,
    verificationEvidence: experiment.verificationEvidence,
    evidenceDocsEnabled: Boolean(experiment.docsPath),
    evidenceReuse: { ...reuse, persistent: Boolean(cacheDir) },
    explorationExperiment: experiment.exploration,
    modelPool: options.modelPool?.length ? options.modelPool : [model],
    // Before diff sizing, main-only defaults and provider clamping; roles record effective effort.
    requestedReasoningEffort: knownEffort(options.modelOptions?.reasoningEffort),
  };
  return {
    configuration,
    configurationHash: createHash('sha256').update(JSON.stringify(configuration)).digest('hex'),
  };
}

/**
 * A pool's members, its draw and the provider defaults it brings are not policy.
 * Baselines store the severity floor beside this hash, where a stricter one still matches.
 */
export function modelPolicy(
  options: ReviewRunOptions,
  draw: { model: string; auxModel: string; baseURL?: string; auxBackend?: string },
) {
  const pooled = (options.modelPool?.length ?? 0) > 1;
  const policy = pooled
    ? {
        ...options,
        modelPool: ['pool'],
        ...(options.modelOptionsExplicit ? {} : { modelOptions: undefined }),
      }
    : options;
  return {
    ...(pooled ? {} : { ...draw, auxBaseURL: options.auxBaseURL }),
    modelOptions: policy.modelOptions,
    configuration: runConfiguration({ ...policy, minSeverity: undefined }, draw.model)
      .configurationHash,
  };
}

/** An auxiliary pass's model policy: explicit options count, defaults sized to a diff don't. */
export function auxiliaryModelPolicy(
  options: ReviewRunOptions,
  draw: { model: string; auxModel: string; baseURL?: string; auxBackend: string },
) {
  return modelPolicy(
    options.modelOptionsExplicit ? options : { ...options, modelOptions: undefined },
    draw,
  );
}

export function runIdentity(env: NodeJS.ProcessEnv) {
  return {
    reviewerRevision:
      typeof __JBOT_REVIEWER_REVISION__ === 'string' ? __JBOT_REVIEWER_REVISION__ : 'unbundled',
    ...(/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '') ? { workflowRunId: env.GITHUB_RUN_ID } : {}),
    ...(/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '')
      ? { workflowRunAttempt: Number(env.GITHUB_RUN_ATTEMPT) }
      : {}),
    ...(/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(env.GITHUB_JOB ?? '')
      ? { workflowJob: env.GITHUB_JOB }
      : {}),
    ...(env.JBOT_IMAGE_VARIANT === 'full' ||
    env.JBOT_IMAGE_VARIANT === 'slim' ||
    env.JBOT_IMAGE_VARIANT === 'opencode'
      ? { imageVariant: env.JBOT_IMAGE_VARIANT }
      : {}),
  };
}

function knownEffort(value: unknown): string | undefined {
  return typeof value === 'string' &&
    /^(none|off|minimal|low|medium|high|xhigh|max|ultra|default)$/.test(value)
    ? value
    : undefined;
}

export function effectiveReasoningEffort(
  backend: string,
  model: string,
  modelOptions: Record<string, unknown> | undefined,
  commandCodeContext: Parameters<typeof commandCodeSessionEffort>[2],
  override?: Record<string, unknown>,
): string | undefined {
  if (backend === 'commandcode')
    return commandCodeSessionEffort(model, override, commandCodeContext);
  if (backend === 'dsh') return dshReasoningEffort(model, modelOptions);
  if (!['opencode', 'poolside', 'vibe'].includes(backend)) return undefined;
  const effort = knownEffort(
    backend === 'poolside' ? poolsideReasoningEffort(modelOptions) : modelOptions?.reasoningEffort,
  );
  return effort === 'default' ? undefined : effort;
}

export function roleTelemetry(
  backend:
    | Pick<ReviewBackend, 'name' | 'observability' | 'canReadWorkspace' | 'writesWorkspace'>
    | undefined,
  model: string,
  reasoningEffort?: string,
) {
  const { providerID, modelID } = parseModelName(model);
  const canReadWorkspace =
    backend &&
    (backend.canReadWorkspace ??
      backendCanReadWorkspace(providerID, cliBackendForProvider(providerID))) &&
    (backend.name !== 'opencode' || modelSupportsAgenticTools(providerID, modelID));
  return {
    model,
    backend: backend?.name ?? 'unavailable',
    capability: backend?.observability ?? 'opaque',
    workspaceAccess: !backend
      ? ('unavailable' as const)
      : canReadWorkspace
        ? backend.writesWorkspace
          ? ('read-write' as const)
          : ('read-only' as const)
        : ('embedded-only' as const),
    reasoningEffort: backend ? reasoningEffort : undefined,
  };
}
