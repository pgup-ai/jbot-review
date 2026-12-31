import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { codexAcpSpec, cursorAcpSpec, kiloAcpSpec, truncateForLog } from '@symma/protocol';
import { parseModelName } from '@symma/protocol';
import { DEVIN_PROVIDER_ID, writeDevinCredentials } from '@symma/protocol';
import { CODEX_PROVIDER_ID, CURSOR_PROVIDER_ID, writeCodexAuth } from '@symma/protocol';
import { assertValidKiloAuth, KILO_PROVIDER_ID } from '@symma/protocol';

import {
  ACP_GATEWAY_PROVIDERS,
  checkAuxGatewayEndpointReady,
  checkGatewayEndpointReady,
  createRemoteAcpBackend,
  remoteAcpConfigFromEnv,
} from './acp-remote.ts';
import { createAcpBackend } from './acp.ts';
import { isDefinitiveApprovalRejection, type AutoApprovalDecision } from './approval.ts';
import {
  auxiliaryPolicy,
  planAuxiliaryReuse,
  complianceRuleSources,
  planComplianceRecheck,
  withAuxiliaryBaselines,
  type AuxiliaryBaseline,
} from './auxiliary-reuse.ts';
import { planCarryForward, withCarryMarker, type CarryPlan } from './carried-candidates.ts';
import {
  backendRequiresCompleteEmbeddedDiff,
  selectReviewBackends,
  type CliBackendID,
} from './backend-selection.ts';
import { buildBlastRadiusBlock } from './blast-radius.ts';
import { collectChangesSinceContext } from './changes-since.ts';
import { createCliProcessScope, markFatalSignals, onCliFatalSignal } from './cli-process.ts';
import {
  CLINE_PROVIDER_ID,
  CLINE_TELEMETRY_CAPABILITY,
  runClineAddressedPriorCommentsCheck,
  runClineChangesSinceLastReview,
  runClineFindingVerification,
  runClineGuidelineComplianceCheck,
  runClineReview,
  runClineSdkFindingVerification,
  withClineSdkFallback,
  CLINE_MODEL_LIMITS,
  isClineProvider,
  writeClineAuth,
  type ClineRuntime,
} from './cline.ts';
import {
  COMMANDCODE_PROVIDER_ID,
  COMMANDCODE_MODEL_LIMITS,
  COMMANDCODE_TELEMETRY_CAPABILITY,
  commandCodeReasoningEffort,
  commandCodeSessionEffort,
  fetchCommandCodePlanUsageLine,
  selectCommandCodeAccessKey,
  runCommandCodeAddressedPriorCommentsCheck,
  runCommandCodeFindingVerification,
  runCommandCodeGuidelineComplianceCheck,
  runCommandCodeChangesSinceLastReview,
  runCommandCodeReview,
  writeCommandCodeAuth,
  writeCommandCodeReadOnlySettings,
  type CommandCodeRuntime,
} from './commandcode.ts';
import {
  auxModelOptionsFor,
  mainReviewModelOptions,
  complianceModelOptions,
  pinnedModelOptions,
  reportsFindings,
  defaultModelOptions,
  modelSupportsAgenticTools,
  needsAuxOpencodeConfig,
  parseEnvBoolean,
  providerSessionConcurrency,
  resolvePromptCachePolicy,
  sizedModelOptions,
  supportedModelOptions,
  verificationModelOptions,
  type ProviderCredential,
} from './config.ts';
import { buildContextPack } from './context-pack.ts';
import { buildSupplementaryBlocks, trimContextBlocks } from './context-trim.ts';
import type { ContextBlock } from './context-trim.ts';
import { createDevinCliBackend } from './devin-cli.ts';
import {
  buildDiffHunksBlockWithMetadata,
  classifyChangeShape,
  isDocOnlyChange,
  samePatchSet,
  shardFilesForReview,
} from './diff-context.ts';
import {
  DIM_PROVIDER_ID,
  DIM_TELEMETRY_CAPABILITY,
  decodeDimBundle,
  runDimAddressedPriorCommentsCheck,
  runDimChangesSinceLastReview,
  runDimFindingVerification,
  runDimGuidelineComplianceCheck,
  runDimReview,
  type DimRuntime,
} from './dim.ts';
import {
  VIBE_MODEL_LIMITS,
  VIBE_PROVIDER_ID,
  VIBE_TELEMETRY_CAPABILITY,
  firstVibeKey,
  removeVibeHome,
  runVibeAddressedPriorCommentsCheck,
  runVibeChangesSinceLastReview,
  runVibeFindingVerification,
  runVibeGuidelineComplianceCheck,
  runVibeReview,
  type VibeRuntime,
} from './vibe.ts';
import {
  createDshBackend,
  dshCandidate,
  resolveSdkEngine,
  sdkEngineName,
  startDsh,
} from './dsh.ts';
import { EvidenceStore } from './evidence.ts';
import { planReviewFanout } from './fanout.ts';
import {
  applyFindingVerdicts,
  type VerdictApplication,
  checkConfirmationEvidence,
  checkDescriptionVerdict,
  allegesPrStatement,
  markPrStatementFindings,
  filterFindings,
  filterReviewNoise,
  collapseRepeatedFindings,
  clampFindingsToFiles,
  anchorFindings,
  dedupeFindings,
  demoteLowConfidenceBlockingFindings,
  resolveFindingAnchors,
  resolvesFinding,
  isNoiseFile,
  isUnresolvedFinding,
  isPrCleanAfterRun,
  openFindingThreadIds,
  recheckReasons,
  selectFindingIndexes,
  isBelowSeverityFloor,
  splitForVerification,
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
} from './filter.ts';
import { buildFindingSourceContext } from './finding-context.ts';
import { ensureGitSafeDirectory, hydratePrFilePatches } from './git.ts';
import {
  completedReviewHead,
  withReviewCoverage,
  listPrFiles,
  compareCommitFiles,
  listPrComments,
  listPrCommits,
  listClosingIssues,
  getCheckStatusSummary,
  formatFindingLabel,
  formatFindingLocation,
  getPullFreshness,
  postFileLevelComment,
  addPrReaction,
  removeOwnPrReaction,
  postReview,
  checkAutoApprovalEligibility,
  postApprovalReview,
  decideVerdict,
  listPriorJbotThreads,
  formatPriorJbotThreadsForPrompt,
  postAddressedThreadReply,
  resolveReviewThread,
  minimizePullRequestReview,
  isJbotReviewBody,
  selectResolvedJbotReviewsToFinalize,
  selectSupersededCleanJbotReviews,
  compactJbotReviewBody,
  updateReviewBody,
  type JbotReviewGroup,
  type Octokit,
  type PrFile,
  type PriorJbotThread,
  type PriorJbotThreads,
} from './github.ts';
import {
  GROK_PROVIDER_ID,
  GROK_TELEMETRY_CAPABILITY,
  assertGrokAuthenticated,
  configureGrokHome,
  runGrokAddressedPriorCommentsCheck,
  runGrokChangesSinceLastReview,
  runGrokFindingVerification,
  runGrokGuidelineComplianceCheck,
  runGrokReview,
  type GrokRuntime,
} from './grok.ts';
import {
  GuidelineVerifierShadow,
  guidelinePreviewPolicy,
  observesGuidelineVerifier,
} from './guideline-verifier-shadow.ts';
import {
  BASELINE_REFRESH_REASONS,
  fetchMissingCommit,
  guidanceChangedSince,
  planIncrementalReview,
  reviewBaseline,
  ruleDocsChanged,
  withReviewBaseline,
  type ReviewBaseline,
} from './incremental-review.ts';
import { JevVerifierShadow } from './jev-verifier-shadow.ts';
import {
  classifyProviderRejection,
  ModelRejectedError,
  planModelFallback,
  withModelFallback,
  type ModelFallback,
  type ModelRejection,
} from './model-fallback.ts';
import { NativeEvidenceStore } from './native-evidence.ts';
import { closeObserver, reportRun, setRunName } from './observer.ts';
import { withMistralRetry } from './mistral-retry.ts';
import type { StartOpencodeOptions } from './opencode-server.ts';
import { resolveApiKeyLists } from './mistral-usage.ts';
import {
  abortOpencodeSessionsByLabel,
  finalizeOpencodeSessionsByLabel,
  startOpencode,
  withTimeout,
  configureSessionConcurrency,
  runReview as runOpencodeReview,
  runAddressedPriorCommentsCheck as runOpencodeAddressedPriorCommentsCheck,
  runFindingVerification as runOpencodeFindingVerification,
  runGuidelineComplianceCheck as runOpencodeGuidelineComplianceCheck,
  runChangesSinceLastReview as runOpencodeChangesSinceLastReview,
  Semaphore,
  OPENCODE_TELEMETRY_CAPABILITY,
  configureOpencodeTelemetry,
} from './opencode.ts';
import type { PromptTokenUsage, TokenUsageRecorder } from './opencode.ts';
import { parseAddedLines } from './patch.ts';
import {
  assertPoolsideApiKey,
  poolsideReasoningEffort,
  runPoolsideAddressedPriorCommentsCheck,
  runPoolsideChangesSinceLastReview,
  runPoolsideFindingVerification,
  runPoolsideGuidelineComplianceCheck,
  runPoolsideReview,
  POOLSIDE_TELEMETRY_CAPABILITY,
} from './poolside.ts';
import { budgetReviewBackend } from './prompt-budget.ts';
import {
  buildIncrementalReviewContext,
  buildRulesOnlyTestsContext,
  COUNTED_LENS_KEYS,
  REVIEW_LENSES,
  GUIDELINE_REVIEW_LENS,
  LENS_CONTEXT_NOTE,
  SUPPLEMENTARY_BLOCK_NAMES,
  UNTRUSTED_PR_CONTENT_NOTE,
  buildAddressedPriorCommentsContext,
  buildContextTrimNotice,
  compactReviewPageContexts,
  buildReviewFocusBlock,
  assembleReviewPrompt,
  assembleGuidelineCompliancePrompt,
  withEnforcedRuleChecks,
  assembleFindingVerificationPrompt,
  buildVerifierSeverityRules,
  verifierOmissionNote,
  COMPLIANCE_PACK_NOTE,
  COMPLIANCE_RECHECK_NOTE,
  selectLensKeys,
  STATE_EVIDENCE_OMISSION,
  VERIFICATION_SUPPORT_PROMPT,
} from './prompt.ts';
import {
  QODER_PROVIDER_ID,
  QODER_TELEMETRY_CAPABILITY,
  runQoderAddressedPriorCommentsCheck,
  runQoderChangesSinceLastReview,
  runQoderFindingVerification,
  runQoderGuidelineComplianceCheck,
  runQoderReview,
} from './qoder.ts';
import {
  getMergeGuidance,
  buildSeverityTable,
  condenseSummary,
  describeIncompleteReason,
  describeMainCoverageGap,
  formatIncompleteCoverage,
  type IncompleteSession,
  isMainReviewLabel,
  PARTIAL_COVERAGE_REASON,
  formatSummaryMarkdown,
  candidateDiagnostics,
  refutedDiagnostics,
  ORPHANED_FINDINGS_HEADING,
  ADVISORY_FINDINGS_HEADING,
  reviewCoverageSessions,
  renderOrphanedSection,
  renderWithinBodyLimit,
  renderUnverifiedSection,
} from './report.ts';
import {
  classifyReviewStaleness,
  classifyMainShardFailure,
  STALE_CHECK_MIN_ATTEMPT_MS,
  StaleReviewError,
} from './retry-policy.ts';
import {
  buildReviewContext,
  buildReviewScopeContext,
  discoverBaseGuidelineDocs,
  discoverGuidelineDocs,
  GUIDELINE_CONTROL_FILES,
  applicableGuidelines,
  canCheckGlobalGuidelinesInMain,
  citedGuidelineSections,
  deliveredGuidelinePaths,
  withoutBudgetNote,
  formatGuidelines,
  formatRankedGuidelines,
  formatSeverityRules,
  formatFinderGuidelines,
  formatDiffScope,
  formatPriorComments,
  formatReviewCommits,
  formatContextBudget,
  rankGuidelineSections,
  selectFinderGuidelineText,
  truncatePrBody,
  type DiscoveredGuidelines,
  type LinkedIssue,
  type ReviewCommit,
} from './review-context.ts';
import { reviewExperiment, toolLessAuxiliary, type ReviewExperiment } from './review-experiment.ts';
import {
  buildShardPlans,
  buildAuxiliaryPlans,
  prioritizeAuxiliaryPlans,
  addContextPack,
  addReviewEvidence,
  planPageFiles,
  diffUnits,
  offPageFiles,
  targetedVerifierContext,
  targetedDiff,
  measureReviewPrompt,
  reviewPromptBudget,
  auxiliaryPlanBudget,
  reviewDelivery,
  uncoveredFiles,
  REVIEW_EVIDENCE_BYTES,
  COMPLETE_DIFF_OPTIONS,
  type ReviewPromptBudget,
  type ShardPlan,
} from './review-plan.ts';
import { mergeSuppliedContexts, type SuppliedContext } from './review-read-locations.ts';
import {
  loadRuleChecks,
  RULE_CHECKS_PATH,
  ruleCheckAgreement,
  ruleCheckFinding,
  runRuleChecks,
} from './rule-checks.ts';
import {
  auxiliaryModelPolicy,
  modelPolicy,
  runConfiguration,
  runIdentity,
  effectiveReasoningEffort,
  roleTelemetry,
} from './run-telemetry.ts';
import {
  createProviderSessionLimiters,
  limitReviewBackendSessions,
  type ReviewBackend,
} from './session-concurrency.ts';
import {
  loadCachedShardResult,
  resolveShardCacheDir,
  saveShardResult,
  shardFingerprint,
} from './shard-cache.ts';
import {
  ASSEMBLED_CONTEXT_WARN_BYTES,
  assembledContextWarning,
  createPhaseTelemetryTracker,
  createTelemetryRecorder,
  runPhaseStopReason,
  type RunTerminalState,
  type SessionCoverageRecorder,
  type TelemetryRecorder,
} from './telemetry.ts';
import { rulesOnlyTestFiles } from './test-tiers.ts';
import { formatFileList, formatUsageCost, isFiniteNumber, neutralizeMarkers } from './text.ts';
import {
  computeFinderTimeoutMs,
  computeRunDeadline,
  computeRetryTimeoutMs,
  computeVerificationTimeoutMs,
  computeEvidenceTimeoutMs,
  computeAuxiliaryGraceMs,
  sharedPrefixLaunchDelayMs,
  wrapUpReserveMs,
} from './time-budget.ts';
import { decodeTps } from './token-usage.ts';
import { createToolTelemetryAccumulator, type ToolTelemetryAccumulator } from './tool-telemetry.ts';
import type { AddressedPriorComment, Finding, FindingVerdict, Severity } from './types.ts';
import { IncompleteReviewError } from './types.ts';
import { VerificationEvidence } from './verification-evidence.ts';
import { opencodeTask } from './opencode-session.ts';
import { runVerificationPasses } from './verification-passes.ts';
import { finishVerificationWaves } from './verification-waves.ts';

// One verifier session works serially; shards of this size run in parallel so verify time tracks the slowest shard.
const VERIFICATION_SHARD_SIZE = 4;

function createOpencodeBackend(
  runtime: Awaited<ReturnType<typeof startOpencode>>,
  toolTelemetry?: ToolTelemetryAccumulator,
): ReviewBackend {
  if (toolTelemetry) configureOpencodeTelemetry(runtime.client, toolTelemetry);
  return {
    name: 'opencode',
    supportsGuidelineSweep: true,
    observability: OPENCODE_TELEMETRY_CAPABILITY,
    abortSessionsByLabel: (label, log) => abortOpencodeSessionsByLabel(runtime.client, label, log),
    finalizeSessionsByLabel: (label, log, budgetMs) =>
      finalizeOpencodeSessionsByLabel(runtime.client, label, log, budgetMs),
    runReview: (model, prContext, guidelines, log, options) =>
      runOpencodeReview(runtime, model, prContext, guidelines, log, options),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      runOpencodeAddressedPriorCommentsCheck(
        runtime,
        model,
        prContext,
        log,
        timeoutMs,
        onTokenUsage,
      ),
    runGuidelineComplianceCheck: (
      model,
      prContext,
      guidelines,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
      label,
    ) =>
      runOpencodeGuidelineComplianceCheck(
        runtime,
        model,
        prContext,
        guidelines,
        log,
        timeoutMs,
        onTokenUsage,
        modelOptions,
        label,
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
      mode,
      proof,
    ) =>
      runOpencodeFindingVerification(
        runtime,
        model,
        prContext,
        findings,
        log,
        timeoutMs,
        onTokenUsage,
        modelOptions,
        mode,
        proof,
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      runOpencodeChangesSinceLastReview(runtime, model, deltaContext, log, timeoutMs, onTokenUsage),
  };
}

function createPoolsideBackend(
  apiKey: string,
  modelOptions?: Record<string, unknown>,
): ReviewBackend {
  const key = assertPoolsideApiKey(apiKey);
  const reasoningEffort = poolsideReasoningEffort(modelOptions);
  return {
    name: 'poolside',
    observability: POOLSIDE_TELEMETRY_CAPABILITY,
    runReview: (model, prContext, guidelines, log, options) =>
      runPoolsideReview(key, reasoningEffort, model, prContext, guidelines, log, options),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      runPoolsideAddressedPriorCommentsCheck(
        key,
        reasoningEffort,
        model,
        prContext,
        log,
        timeoutMs,
        onTokenUsage,
      ),
    runGuidelineComplianceCheck: (model, prContext, guidelines, log, timeoutMs, onTokenUsage) =>
      runPoolsideGuidelineComplianceCheck(
        key,
        reasoningEffort,
        model,
        prContext,
        guidelines,
        log,
        timeoutMs,
        onTokenUsage,
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      _options,
      _mode,
      proof,
    ) =>
      runPoolsideFindingVerification(
        key,
        reasoningEffort,
        model,
        prContext,
        findings,
        log,
        timeoutMs,
        onTokenUsage,
        proof,
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      runPoolsideChangesSinceLastReview(
        key,
        reasoningEffort,
        model,
        deltaContext,
        log,
        timeoutMs,
        onTokenUsage,
      ),
  };
}

function createCommandCodeBackend(
  workspace: string,
  runtime: CommandCodeRuntime,
  effortFor: (model: string, override?: Record<string, unknown>) => string | undefined,
): ReviewBackend & { stop(): Promise<void> } {
  const processes = createCliProcessScope();
  return {
    name: COMMANDCODE_PROVIDER_ID,
    supportsGuidelineSweep: true,
    stop: processes.stop,
    abortSessionsByLabel: (label) => processes.abort(label),
    observability: COMMANDCODE_TELEMETRY_CAPABILITY,
    canReadWorkspace: runtime.tools,
    runReview: (model, prContext, guidelines, log, options) =>
      processes.run(options?.label ?? 'review', () =>
        runCommandCodeReview(workspace, model, prContext, guidelines, log, {
          ...options,
          runtime,
          effort: effortFor(model),
        }),
      ),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      processes.run('addressed-prior-comments', () =>
        runCommandCodeAddressedPriorCommentsCheck(
          workspace,
          model,
          prContext,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
          effortFor(model),
        ),
      ),
    runGuidelineComplianceCheck: (
      model,
      prContext,
      guidelines,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
    ) =>
      processes.run('guideline-compliance', () =>
        runCommandCodeGuidelineComplianceCheck(
          workspace,
          model,
          prContext,
          guidelines,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
          modelOptions ? commandCodeReasoningEffort(model, modelOptions, true) : effortFor(model),
        ),
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
      _mode,
      proof,
    ) =>
      processes.run('finding-verification', () =>
        runCommandCodeFindingVerification(
          workspace,
          model,
          prContext,
          findings,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
          effortFor(model, modelOptions),
          proof,
        ),
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      processes.run('changes-since-last-review', () =>
        runCommandCodeChangesSinceLastReview(
          workspace,
          model,
          deltaContext,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
          effortFor(model),
        ),
      ),
  };
}

/** `sdkVerifier` opts verification into the Cline SDK with read-only checkout tools. */
function createClineBackend(
  runtime: ClineRuntime,
  sdkVerifier: boolean,
): ReviewBackend & { stop(): Promise<void> } {
  const processes = createCliProcessScope();
  return {
    name: CLINE_PROVIDER_ID,
    stop: processes.stop,
    abortSessionsByLabel: (label) => processes.abort(label),
    observability: CLINE_TELEMETRY_CAPABILITY,
    canReadWorkspace: true,
    // Plan mode, but Cline approves its shell and write tools too.
    writesWorkspace: true,
    runReview: (model, prContext, guidelines, log, options) =>
      processes.run(options?.label ?? 'review', () =>
        runClineReview(model, prContext, guidelines, log, { ...options, runtime }),
      ),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      processes.run('addressed-prior-comments', () =>
        runClineAddressedPriorCommentsCheck(
          model,
          prContext,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
        ),
      ),
    runGuidelineComplianceCheck: (model, prContext, guidelines, log, timeoutMs, onTokenUsage) =>
      processes.run('guideline-compliance', () =>
        runClineGuidelineComplianceCheck(
          model,
          prContext,
          guidelines,
          log,
          timeoutMs,
          onTokenUsage,
          runtime,
        ),
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      _options,
      _mode,
      proof,
    ) =>
      processes.run('finding-verification', () => {
        const cli = (ms?: number) =>
          runClineFindingVerification(
            model,
            prContext,
            findings,
            log,
            ms,
            onTokenUsage,
            runtime,
            proof,
          );
        return sdkVerifier
          ? withClineSdkFallback(
              (ms) =>
                runClineSdkFindingVerification(model, prContext, findings, log, runtime, ms, proof),
              cli,
              timeoutMs,
              log,
            )
          : cli(timeoutMs);
      }),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      processes.run('changes-since-last-review', () =>
        runClineChangesSinceLastReview(model, deltaContext, log, timeoutMs, onTokenUsage, runtime),
      ),
  };
}

function createGrokBackend(runtime: GrokRuntime): ReviewBackend {
  return {
    name: GROK_PROVIDER_ID,
    observability: GROK_TELEMETRY_CAPABILITY,
    runReview: (model, prContext, guidelines, log, options) =>
      runGrokReview(model, prContext, guidelines, log, {
        ...options,
        runtime,
      }),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      runGrokAddressedPriorCommentsCheck(model, prContext, log, timeoutMs, onTokenUsage, runtime),
    runGuidelineComplianceCheck: (model, prContext, guidelines, log, timeoutMs, onTokenUsage) =>
      runGrokGuidelineComplianceCheck(
        model,
        prContext,
        guidelines,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      _options,
      _mode,
      proof,
    ) =>
      runGrokFindingVerification(
        model,
        prContext,
        findings,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
        proof,
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      runGrokChangesSinceLastReview(model, deltaContext, log, timeoutMs, onTokenUsage, runtime),
  };
}

function createDimBackend(
  workspace: string,
  runtime: DimRuntime,
  toolTelemetry?: ToolTelemetryAccumulator,
): ReviewBackend {
  if (toolTelemetry) runtime.toolTelemetry = toolTelemetry;
  return {
    name: DIM_PROVIDER_ID,
    observability: DIM_TELEMETRY_CAPABILITY,
    runReview: (model, prContext, guidelines, log, options) =>
      runDimReview(workspace, model, prContext, guidelines, log, { ...options, runtime }),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      runDimAddressedPriorCommentsCheck(
        workspace,
        model,
        prContext,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
      ),
    runGuidelineComplianceCheck: (model, prContext, guidelines, log, timeoutMs, onTokenUsage) =>
      runDimGuidelineComplianceCheck(
        workspace,
        model,
        prContext,
        guidelines,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      _options,
      _mode,
      proof,
    ) =>
      runDimFindingVerification(
        workspace,
        model,
        prContext,
        findings,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
        proof,
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      runDimChangesSinceLastReview(
        workspace,
        model,
        deltaContext,
        log,
        timeoutMs,
        onTokenUsage,
        runtime,
      ),
  };
}

function createVibeBackend(
  workspace: string,
  runtime: VibeRuntime,
): ReviewBackend & { stop(): Promise<void> } {
  const processes = createCliProcessScope();
  return {
    name: VIBE_PROVIDER_ID,
    observability: VIBE_TELEMETRY_CAPABILITY,
    writesWorkspace: true,
    stop: processes.stop,
    abortSessionsByLabel: (label) => processes.abort(label),
    runReview: (model, prContext, guidelines, log, options) =>
      processes.run(options?.label ?? 'review', () =>
        runVibeReview(workspace, model, prContext, guidelines, log, { ...options, runtime }),
      ),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      processes.run('addressed-prior-comments', () =>
        runVibeAddressedPriorCommentsCheck(workspace, model, prContext, log, {
          timeoutMs,
          onTokenUsage,
          runtime,
        }),
      ),
    runGuidelineComplianceCheck: (
      model,
      prContext,
      guidelines,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
    ) =>
      processes.run('guideline-compliance', () =>
        runVibeGuidelineComplianceCheck(workspace, model, prContext, guidelines, log, {
          modelOptions,
          timeoutMs,
          onTokenUsage,
          runtime,
        }),
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      modelOptions,
      _mode,
      proof,
    ) =>
      processes.run('finding-verification', () =>
        runVibeFindingVerification(
          workspace,
          model,
          prContext,
          findings,
          log,
          { modelOptions, timeoutMs, onTokenUsage, runtime },
          proof,
        ),
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      processes.run('changes-since-last-review', () =>
        runVibeChangesSinceLastReview(workspace, model, deltaContext, log, {
          timeoutMs,
          onTokenUsage,
          runtime,
        }),
      ),
  };
}

function createQoderBackend(
  workspace: string,
  token: string,
  toolTelemetry?: ToolTelemetryAccumulator,
): ReviewBackend {
  return {
    name: QODER_PROVIDER_ID,
    observability: QODER_TELEMETRY_CAPABILITY,
    runReview: (model, prContext, guidelines, log, options) =>
      runQoderReview(workspace, model, prContext, guidelines, log, {
        ...options,
        token,
        toolTelemetry,
      }),
    runAddressedPriorCommentsCheck: (model, prContext, log, timeoutMs, onTokenUsage) =>
      runQoderAddressedPriorCommentsCheck(
        workspace,
        model,
        prContext,
        log,
        timeoutMs,
        onTokenUsage,
        token,
        toolTelemetry,
      ),
    runGuidelineComplianceCheck: (model, prContext, guidelines, log, timeoutMs, onTokenUsage) =>
      runQoderGuidelineComplianceCheck(
        workspace,
        model,
        prContext,
        guidelines,
        log,
        timeoutMs,
        onTokenUsage,
        token,
        toolTelemetry,
      ),
    runFindingVerification: (
      model,
      prContext,
      findings,
      log,
      timeoutMs,
      onTokenUsage,
      _options,
      _mode,
      proof,
    ) =>
      runQoderFindingVerification(
        workspace,
        model,
        prContext,
        findings,
        log,
        timeoutMs,
        onTokenUsage,
        token,
        toolTelemetry,
        proof,
      ),
    runChangesSinceLastReview: (model, deltaContext, log, timeoutMs, onTokenUsage) =>
      runQoderChangesSinceLastReview(
        workspace,
        model,
        deltaContext,
        log,
        timeoutMs,
        onTokenUsage,
        token,
        toolTelemetry,
      ),
  };
}

function requireCliBackend(
  backends: Record<CliBackendID, ReviewBackend | undefined>,
  backendID: CliBackendID,
): ReviewBackend {
  const backend = backends[backendID];
  if (!backend) {
    throw new Error(`CLI backend "${backendID}" was selected but was not initialized.`);
  }
  return backend;
}

function requireSdkBackend(
  backend: ReviewBackend | undefined,
  engine: 'opencode' | 'dsh' | 'poolside',
  role: 'main' | 'aux',
): ReviewBackend {
  if (!backend) {
    throw new Error(`${engine} backend was selected for ${role} sessions but was not initialized.`);
  }
  return backend;
}

/**
 * Stand-in client for local mode (no token, no Octokit): any property access
 * throws. Reads are short-circuited on `localDiff`, writes are unreachable
 * (localDiff forces dryRun), so a throw here means a GitHub call site the
 * local-mode seam missed — fail loudly rather than corrupt the run.
 */
function missingOctokit(): Octokit {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(`GitHub client not available in local mode (octokit.${String(prop)})`);
      },
    },
  ) as unknown as Octokit;
}

export interface ReviewRunOptions {
  experiment?: ReviewExperiment;
  enhancedContext?: boolean;
  /** Withhold credential env vars from the opencode child (default on); the env is composed per spawn, so concurrent runs never race it. */
  scrubSessionEnv?: boolean;
  /** Environment scoped to the opencode child process. */
  opencodeProxyEnv?: NodeJS.ProcessEnv;
  /** SDK routing override; blank defers to JBOT_SDK_ENGINE, then opencode. */
  sdkEngine?: string;
  dryRun?: boolean;
  /** Approve an exact reviewed head when no new or open jbot findings remain. */
  autoApprove?: boolean;
  maxFindings?: number;
  minSeverity?: Severity;
  includePriorComments?: boolean;
  guidelinePass?: boolean;
  guidelineSweep?: boolean;
  /**
   * Directory for content-addressed reuse of completed shard results across
   * same-content re-runs. Must live OUTSIDE the reviewed checkout (the
   * workspace is the PR author's tree — a cache inside it is forgeable) and
   * is therefore off ('') unless an operator configures a path.
   */
  shardCachePath?: string;
  /** Drop prior-thread hints above the soft cap; retain scope, focus and caller evidence. */
  contextTrim?: boolean;
  /** Treat embedded diff hunks as already read. On; JBOT_EMBEDDED_FIRST_PROMPT=false opts out. */
  embeddedFirstPrompt?: boolean;
  /**
   * Finder guideline text when the compliance pass is skipped: 'auto' keeps
   * the relevance slice for tool-capable finders (omitted docs named for
   * on-demand reads); 'full' restores the old widen-everywhere behavior
   * (JBOT_GUIDELINE_WIDEN=full). Checkout-blind finders always widen.
   */
  guidelineWiden?: 'auto' | 'full';
  /**
   * TASK-079 arm: verify the main-settle finding snapshot concurrently with
   * the aux settle grace (tail becomes max(grace, verify), not grace +
   * verify). Late aux findings post unverified and are counted (TASK-080).
   * Off by default. Not the rejected overlap-with-the-main-pass.
   */
  verifyOverlapGrace?: boolean;
  verifyAuxReady?: boolean;
  /**
   * JBOT_SHARED_PREFIX_PROMPT arm: main and lens prompts lead with the diff
   * block and lens launches are staggered, so sessions on one provider can
   * share its prefix cache. Off by default pending benchmark evidence.
   */
  sharedPrefixPrompt?: boolean;
  /** JBOT_RULES_ONLY_TESTS arm: new test files get only the guideline pass. On by default. */
  rulesOnlyTests?: boolean;
  /**
   * TASK-065 arm: verification judges from a slim claim-checking context
   * (title/body/diff scope, linked issues, changed files, full diff) instead
   * of the whole finder context. Off by default — the verifier is a precision
   * gate, so the flip waits on adjudicated benchmark evidence.
   */
  verifierSlimContext?: boolean;
  commandCodeTools?: boolean;
  /**
   * Model for the auxiliary sessions (addressed-check, guideline compliance,
   * finding verification). Lets the main review run on a stronger tier while
   * the mechanical checks stay on a cheap one. Empty = use the main model.
   */
  auxModel?: string;
  modelPool?: string[];
  /** Every pool provider's credential: a provider rejecting the drawn main model reruns on another draw. */
  poolCredentials?: ReadonlyMap<string, ProviderCredential>;
  /**
   * Optional API key for the auxiliary model provider when it differs from the
   * main model provider. Empty = reuse the main review API key.
   */
  auxApiKey?: string;
  /** Base URL for an auxiliary custom provider when it differs from the main provider. */
  auxBaseURL?: string;
  /**
   * Total review passes: 1 = the general pass only; each extra pass adds the
   * next count-rationed recall lens (interactions, then integrity) in parallel.
   * The frontend lens is content-triggered, not passes-rationed: a PR that
   * touches frontend files runs it IN ADDITION (when passes >= 2), so a frontend
   * PR runs one more aux session than `passes` implies. Findings are merged and
   * deduped, so extra passes raise recall at roughly one session each.
   */
  reviewPasses?: number;
  /** Adversarially verify blocking findings before posting (precision gate). */
  verifyFindings?: boolean;
  /**
   * Wall-clock target in minutes (0 = no budget). Finder sessions get the
   * shared deadline with posting and enabled verification time reserved.
   * Retries share that deadline; auxiliary failures preserve main findings.
   */
  timeBudgetMinutes?: number;
  /**
   * Parallel shards for the main review. 1 = no sharding, a single full-diff
   * session (default). 0 = auto from diff size. N = pin N shards. Each shard
   * deep-reviews a subset of files with the full checkout available; the union
   * covers the complete diff and wall clock ≈ the slowest shard. Only a win on
   * providers that serve concurrent sessions; free/throttled tiers serialize
   * the shards on one key, so single-session is the better default there.
   */
  reviewShards?: number;
  /**
   * Base provider options, shared with auxiliary sessions on the same model.
   * Main-only defaults are applied separately unless these options are explicit.
   * A distinct auxiliary model gets its own defaults.
   */
  modelOptions?: Record<string, unknown>;
  /**
   * True when `modelOptions` came from user input rather than the built-in
   * defaults; only explicit efforts may clamp to a restricted model's tiers.
   */
  modelOptionsExplicit?: boolean;
  /**
   * Enable opencode prompt caching (the adapter's `prompt_cache_key`). Default true:
   * parallel shards and re-reviews share a byte-identical prompt prefix, so
   * caching cuts input-token cost on models that honor it. Models marked
   * unsupported omit the cache key entirely. Per-session cache hits are
   * logged via `formatTokenUsage`.
   */
  promptCache?: boolean;
  /**
   * Skip the full LLM review when every REVIEWABLE changed file is a
   * doc/prose/diagram asset (deterministic, see `isDocOnlyChange`). Evaluated
   * on the reviewable set — noise files (lockfiles, generated) and
   * patchless/binary files are already excluded, and the bot never reviews
   * those regardless, so the skip never suppresses content a full review
   * would have covered. Any reviewable code/config file forces a full review.
   * Default true: a docs-only PR is skipped with no review session (saving
   * the whole model cost) and leaves the review reaction unchanged.
   */
  skipDocOnly?: boolean;
  /**
   * Skip the run when the merge-base-relative patch set is byte-identical to
   * the one the last POSTED review covered — the common "Update branch" merge
   * from main. Deterministic and fail-open: no reviewed head, a same-head
   * rerun, an auto-approve run (the newest head must get re-approved), a
   * compare failure or cap, or any patchless file forces the full review.
   * Entries
   * disable it for comment-triggered and manual runs so an explicit ask
   * always reviews.
   */
  skipUnchanged?: boolean;
  /** Scale recall-supplement fan-out down for low-risk diffs (see `fanout.ts`); default true. Never gates the main review or verify; false forces full fan-out. */
  dynamicFanout?: boolean;
  /** Maximum simultaneous model sessions; 0 uses the bounded default of 3. */
  maxConcurrentSessions?: number;
  /**
   * Override opencode server port for this run. Local benchmark workers use
   * this to run isolated snapshots concurrently.
   */
  opencodePort?: number;
  /** Emit per-finding disposition + per-session telemetry. Default true; off is fully inert. */
  reviewTelemetry?: boolean;
  /**
   * Ask each finding for a verbatim `evidence` quote of the flagged line:
   * grounds verification and enables orphan re-anchoring. Default true; off
   * keeps the prompt byte-identical to the pre-evidence review.
   */
  evidenceQuotes?: boolean;
  /**
   * Fires when a review completes (dry-run OR a real post) with the final filtered
   * findings + summary. Used by the dry-run harness and by the worker (to forward
   * per-severity counts to the control plane). Not a GitHub Action input.
   */
  onReviewResult?: (result: {
    summary: string;
    findings: Finding[];
    /** Findings no prior J-Bot review reported: what this run posts. */
    newFindings: number;
    addressedPriorComments: AddressedPriorComment[];
    /** JSONL telemetry (finding + session rows); present when reviewTelemetry is on. */
    telemetry?: string;
    /** Passes that were cut short or failed; empty means full coverage. */
    incompleteSessions: IncompleteSession[];
  }) => void;
}

async function runReviewPipeline(params: {
  /** Required for the GitHub-backed paths; optional when `localDiff` is provided. */
  octokit?: Octokit;
  /**
   * Deliberately NOT proxy-defaulted like `octokit`: its undefined-ness is
   * load-bearing. Its consumers fall back `?? octokit` (in local mode
   * that IS the landmine proxy, so no bare-undefined access exists), and the
   * missing-token error hint keys off `!threadResolutionOctokit` — a proxy
   * default would break both on GitHub runs without a resolution token.
   */
  threadResolutionOctokit?: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  pullTitle: string;
  pullBody: string;
  workspace: string;
  telemetryDirectory?: string;
  model: string;
  apiKey: string;
  /** Base URL for a custom main provider. Native Models.dev providers leave this unset. */
  baseURL?: string;
  /** Required for GitHub-backed reviews; local worktree reviews omit it. */
  headSha?: string;
  baseRef?: string;
  /** With baseRef: a PR into any other branch is stacked on a parent PR. */
  defaultBranch?: string;
  baseSha?: string;
  preparePatchRecovery?: () => Promise<void> | void;
  /**
   * Local-mode diff source (`npm run review:local`): the COMPLETE
   * merge-base-relative diff (invariant #1) plus the local commit log.
   * Replaces every GitHub read and forces dryRun, so a run with it set
   * performs no GitHub API call at all.
   */
  localDiff?: { files: PrFile[]; commits: ReviewCommit[]; priorReview?: string };
  options?: ReviewRunOptions;
  /**
   * Internal: runPrReview installs the pipeline's failure finalizer here so a
   * throw anywhere after the recorder exists — setup, sessions, or posting —
   * still emits the run's terminal telemetry.
   */
  telemetryLifecycle?: { onFailure?: (state: RunTerminalState) => void };
  /** Internal: runPrReview's state across reruns after a provider rejects a pool model. */
  fallbackState?: ModelFallbackState;
  log: (msg: string) => void;
}): Promise<void> {
  const {
    owner,
    repo,
    pullNumber,
    pullTitle,
    pullBody,
    workspace,
    telemetryDirectory,
    model,
    apiKey: rawApiKey,
    baseURL,
    headSha,
    baseRef,
    defaultBranch,
    baseSha,
    localDiff,
    log,
  } = params;
  // Local mode passes no client; the landmine default keeps the write sites
  // type-clean and turns any GitHub call the localDiff short-circuits missed
  // into a loud failure instead of a silent one.
  const octokit = params.octokit ?? missingOctokit();
  const options = normalizeOptions(params.options);
  log(`Review experiment preset: ${options.experiment.preset}.`);
  // Trust boundary in code (invariant #2): a local diff must never reach the
  // posting paths, so local mode is only usable as a dry run.
  if (localDiff && !options.dryRun) {
    throw new Error('localDiff requires dryRun: true; local mode must never post to GitHub.');
  }
  // A GitHub-backed run needs a real client; fail with the accurate reason
  // rather than letting a later read hit the local-mode Proxy and mislead.
  if (!localDiff && !params.octokit) {
    throw new Error('runPrReview requires an octokit client unless localDiff is provided.');
  }
  if (!localDiff && !headSha) {
    throw new Error('runPrReview requires headSha for GitHub-backed reviews.');
  }
  // A rerun on another pool model keeps the first draw's time budget.
  const runStartedAt = params.fallbackState?.startedAt ?? Date.now();

  const { providerID, modelID } = parseModelName(model);
  const auxModel = options.auxModel || model;
  const { providerID: auxProviderID, modelID: auxModelID } = parseModelName(auxModel);
  const tokenUsage = createReviewTokenUsageAccumulator();
  const telemetry = createTelemetryRecorder(options.reviewTelemetry);
  const phases = createPhaseTelemetryTracker(telemetry);
  const backendToolTelemetry = telemetry.enabled
    ? createToolTelemetryAccumulator(telemetry, randomUUID())
    : undefined;
  const sessionTelemetry = backendToolTelemetry
    ? { phases, tools: backendToolTelemetry }
    : undefined;
  const contextAssemblyDone = phases.start({ phase: 'context-assembly', scope: 'run' });
  const recordTokenUsage: TokenUsageRecorder = (usage, usageModel, label) => {
    const identity = { session: label ?? usageModel, model: usageModel };
    if (!('input' in usage)) {
      telemetry.recordSession({ ...identity, promptBytes: usage.promptBytes });
      return;
    }
    tokenUsage.add(usage, usageModel);
    telemetry.recordSession({
      ...identity,
      inputTokens: usage.input,
      outputTokens: usage.output,
      reasoningTokens: usage.reasoning,
      cacheReadTokens: usage.cacheRead,
      cacheWriteTokens: usage.cacheWrite,
      ...(usage.promptBytes !== undefined ? { promptBytes: usage.promptBytes } : {}),
      ...(usage.generationMs !== undefined
        ? { generationMs: usage.generationMs, decodeTps: decodeTps(usage) }
        : {}),
      ...(isFiniteNumber(usage.costUsd) ? { costUsd: usage.costUsd } : {}),
      ...(isFiniteNumber(usage.estimatedCostUsd)
        ? { estimatedCostUsd: usage.estimatedCostUsd }
        : {}),
    });
  };
  if (telemetry.enabled)
    telemetry.beginRun({
      runId: randomUUID(),
      repository: `${owner}/${repo}`,
      identity: runIdentity(process.env),
      policy: runConfiguration(
        {
          ...options,
          sdkEngine: sdkEngineName(options.sdkEngine || process.env.JBOT_SDK_ENGINE),
        },
        model,
      ),
      ...(baseSha ? { baseSha } : {}),
      ...(headSha ? { headSha } : {}),
      model,
      ...(auxModel !== model ? { auxModel } : {}),
    });
  for (const fallback of params.fallbackState?.fallbacks ?? [])
    telemetry.recordModelFallback(fallback);
  // Once a label is abandoned at grace expiry, its eager coverage row owns the
  // terminal state: the abort settles the underlying promise promptly, whose
  // own catch handler would otherwise append a second, conflicting row.
  const abandonedAuxLabels = new Set<string>();
  let auxiliaryStopped = false;
  const completedAuxFindings = new Map<string, Finding[]>();
  const collectAuxFindings = (label: string, findings: Finding[]) => {
    if (abandonedAuxLabels.has(label)) return;
    const completed = completedAuxFindings.get(label) ?? [];
    completed.push(...findings);
    completedAuxFindings.set(label, completed);
  };
  const auxCoverage = new Map<string, { complete: boolean; error?: unknown }>();
  // Sessions asked to wrap up at grace expiry, or main shards that wrapped up
  // on their own deadline: their findings cover only part of the scope.
  const partialSessions = new Set<string>();
  const recordCoverage: SessionCoverageRecorder = (coverage) => {
    if (abandonedAuxLabels.has(coverage.session)) return;
    const state =
      coverage.state === 'completed' && partialSessions.has(coverage.session)
        ? 'partial'
        : coverage.state;
    if (state === 'partial') partialSessions.add(coverage.session);
    if (!isMainReviewLabel(coverage.session)) {
      if (state === 'failed' || state === 'completed' || state === 'partial')
        auxCoverage.set(coverage.session, { complete: state !== 'failed', error: coverage.error });
    }
    telemetry.recordCoverage({ ...coverage, state });
  };
  const trackedAux: AuxiliarySession<unknown>[] = [];
  const trackAux = <T>(label: string, promise: Promise<T>): AuxiliarySession<T> => {
    const session = trackAuxiliarySession(label, promise);
    trackedAux.push(session as AuxiliarySession<unknown>);
    return session;
  };
  let telemetryDone = false;
  let telemetryTerminalState: RunTerminalState | undefined;
  let telemetryEmitted = false;
  let teardownPending = false;
  const emitTelemetry = () => {
    if (telemetryEmitted) return;
    telemetryEmitted = true;
    emitReviewTelemetry(telemetry, workspace, log, telemetryDirectory);
  };
  const finishTelemetry = (state: RunTerminalState) => {
    if (telemetryDone) return;
    telemetryDone = true;
    telemetryTerminalState = state;
    if (!teardownPending) phases.finishOpen(runPhaseStopReason(state));
    telemetry.finishRun(state, Date.now() - runStartedAt);
    if (!teardownPending) emitTelemetry();
  };
  if (params.telemetryLifecycle) {
    // Installed AFTER the recorder exists so runPrReview's catch can finalize
    // any later throw — setup, sessions, or posting. Aux sessions still in
    // flight when the run dies are recorded as aborted: an absent row would
    // read as "never ran".
    params.telemetryLifecycle.onFailure = (state) => {
      for (const session of trackedAux) {
        if (!session.isSettled()) {
          recordCoverage({
            session: session.label,
            state: 'failed',
            error: new Error('aborted: the run failed while this session was in flight'),
          });
        }
      }
      finishTelemetry(state);
    };
  }

  if (!localDiff && headSha) {
    try {
      const fresh = await getPullFreshness(octokit, owner, repo, pullNumber);
      const staleReason = classifyReviewStaleness(fresh, headSha);
      if (staleReason) {
        const detail =
          staleReason === 'head-moved'
            ? `head moved from ${headSha} to ${fresh.headSha}`
            : `PR ${staleReason}`;
        log(`Skipping stale review before startup: ${detail}.`);
        finishTelemetry('skipped');
        return;
      }
    } catch (error) {
      log(
        `Could not verify PR freshness before startup; continuing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Local checkouts are owned by the invoking user — dubious-ownership can't
  // trigger — so never touch the developer's global gitconfig from local mode.
  if (!localDiff) {
    await ensureGitSafeDirectory(workspace, log);
  }

  log(
    localDiff
      ? `Using local diff for ${owner}/${repo} (${localDiff.files.length} files)`
      : `Listing PR files for ${owner}/${repo}#${pullNumber}`,
  );
  let rawFiles = localDiff ? localDiff.files : await listPrFiles(octokit, owner, repo, pullNumber);
  log(`Files in PR: ${rawFiles.length} total`);
  if (!localDiff) {
    await params.preparePatchRecovery?.();
    const hydrated = await hydratePrFilePatches(
      rawFiles.filter((file) => !isNoiseFile(file.filename)),
      {
        workspace,
        baseSha,
        headSha,
      },
    );
    const hydratedByPath = new Map(hydrated.files.map((file) => [file.filename, file]));
    rawFiles = rawFiles.map((file) => hydratedByPath.get(file.filename) ?? file);
    if (hydrated.recovered.length > 0) {
      log(
        `Recovered ${hydrated.recovered.length} GitHub-omitted text patch(es) from the checkout diff: ${formatFileList(hydrated.recovered)}`,
      );
    }
  }
  // Fetch before the skip gates so a lightweight follow-up run can still
  // finalize manually resolved reviews. Full runs also need every open thread
  // for the review-done reaction, regardless of includePriorComments.
  const {
    threads: allPriorJbotThreads,
    reviewGroups: priorJbotReviewGroups,
    unresolvedAddressedThreadIds,
    outcomes: priorThreadOutcomes,
    lookupSucceeded: priorThreadStateKnown,
  } = localDiff
    ? {
        threads: [],
        reviewGroups: [],
        unresolvedAddressedThreadIds: [],
        outcomes: [],
        lookupSucceeded: true,
      }
    : await safeListPriorJbotThreads(octokit, owner, repo, pullNumber, log);
  if (telemetry.enabled && priorThreadOutcomes.length > 0) {
    // rawFiles (pre noise-filter) is the full current PR diff membership set.
    const inDiff = new Set(rawFiles.map((file) => file.filename));
    for (const outcome of priorThreadOutcomes) {
      telemetry.recordOutcome({ ...outcome, fileInDiff: inDiff.has(outcome.path) });
    }
    log(`Outcome telemetry: recorded ${priorThreadOutcomes.length} prior finding thread(s).`);
  }
  const finalizePriorResolvedReviews = async (
    resolvedThisRun: readonly string[],
    done: ReadonlySet<number> = new Set(),
  ): Promise<number[]> =>
    options.dryRun
      ? []
      : finalizeResolvedReviews({
          octokit,
          threadResolutionOctokit: params.threadResolutionOctokit,
          owner,
          repo,
          pullNumber,
          reviews: priorJbotReviewGroups.filter((review) => !done.has(review.id)),
          resolvedThisRun,
          log,
        });
  // Started before any skip gate or model session, so a run cancelled by a
  // newer push still collapses reviews whose threads were all resolved by hand.
  // Not awaited here: its GitHub writes must not eat the review's time budget.
  // Model-fallback attempts share the first attempt's pass.
  const earlyFinalize = params.fallbackState
    ? (params.fallbackState.earlyFinalize ??= finalizePriorResolvedReviews([]))
    : finalizePriorResolvedReviews([]);
  let files = rawFiles.filter((f) => f.patch && !isNoiseFile(f.filename));
  // The "review done" 🚀 reaction means "the PR has no open jbot findings".
  // Skip paths below do NOT touch it: a no-reviewable-files or docs-only push
  // doesn't change the review verdict, so leaving the reaction as-is keeps it
  // honest (a prior clean 🚀 stays; a PR with open findings stays 🚀-less).
  if (files.length === 0) {
    log('No reviewable files after filtering; leaving the review reaction unchanged.');
    await earlyFinalize;
    finishTelemetry('skipped');
    return;
  }
  const noiseCount = rawFiles.filter((file) => isNoiseFile(file.filename)).length;
  const patchlessCount = rawFiles.filter(
    (file) => !file.patch && !isNoiseFile(file.filename),
  ).length;
  log(
    `Reviewable files: ${files.length} (noise filtered: ${noiseCount}, patchless excluded: ${patchlessCount})`,
  );

  const addable = new Map<string, Set<number>>();
  const patchByPath = new Map<string, string>();
  const changedFiles: string[] = [];
  for (const f of files) {
    addable.set(f.filename, parseAddedLines(f.patch));
    if (f.patch) patchByPath.set(f.filename, f.patch);
    changedFiles.push(f.filename);
  }

  // Deterministic doc-only gate: when every REVIEWABLE file is prose, there
  // is nothing the model would review, so skip before any server boot or LLM
  // session. `changedFiles` is the reviewable set — noise files (lockfiles,
  // generated) and patchless binaries were already filtered out above and are
  // never reviewed regardless, so only never-reviewed files can be absent
  // here; a real code/config change always keeps a non-doc entry and forces a
  // full review.
  if (options.skipDocOnly && isDocOnlyChange(changedFiles)) {
    log(`Doc-only PR (${changedFiles.length} file(s)); skipping the full review.`);
    await earlyFinalize;
    finishTelemetry('skipped');
    return;
  }

  const discoverGuidelines = (files: string[]) =>
    baseSha
      ? discoverBaseGuidelineDocs(workspace, baseSha, files)
      : discoverGuidelineDocs(workspace, files);
  const guidelineFiles = [...changedFiles];
  const loadedGuidelines = await discoverGuidelines(guidelineFiles);
  const guidelineSnapshotError =
    'snapshotError' in loadedGuidelines ? loadedGuidelines.snapshotError : undefined;
  if (guidelineSnapshotError)
    log(
      `Base guideline snapshot failed; reviewing without repository guidance: ${String(guidelineSnapshotError)}`,
    );
  const skippedGuidelines: string[] =
    ('snapshotSkipped' in loadedGuidelines && (loadedGuidelines.snapshotSkipped as string[])) || [];
  if (skippedGuidelines.length)
    log(`Guideline files not loadable at the base: ${skippedGuidelines.join(', ')}`);
  const guidelinesIncomplete = Boolean(guidelineSnapshotError) || skippedGuidelines.length > 0;
  const applicable = applicableGuidelines(loadedGuidelines, changedFiles);
  log(
    `Guideline scope: ${applicable.docs.length}/${loadedGuidelines.docs.length} documents apply to the full PR; ${loadedGuidelines.docs.length - applicable.docs.length} explicitly scoped documents excluded.`,
  );
  // Discovery follows the diff, so policies leave rule text out; a rule doc the PR does not
  // edit changing since the baseline (a base-branch merge) is checked on its own.
  // Every PR file, noise and patchless ones included: the PR's own edits and deletions are not base changes.
  const prPaths = new Set(rawFiles.map((file) => file.filename));
  const ruleSources = [
    ...new Set([
      ...applicable.docs.map((doc) => doc.label.replace(/ \(.*\)$/, '')),
      ...GUIDELINE_CONTROL_FILES,
      RULE_CHECKS_PATH,
    ]),
  ];
  const rules = {
    paths: ruleSources.filter((path) => !prPaths.has(path)),
    prEdited: ruleSources.filter((path) => prPaths.has(path)),
    prPaths,
    base: baseSha,
    complete: !loadedGuidelines.budgetExhausted && !guidelinesIncomplete,
  };
  const ruleChanges = new Map<string, Promise<boolean>>();
  const rulesChangedSince = (reviewed: string) => {
    if (!ruleChanges.has(reviewed))
      ruleChanges.set(reviewed, ruleDocsChanged(workspace, rules, reviewed, headSha ?? 'HEAD'));
    return ruleChanges.get(reviewed)!;
  };
  // A force-push leaves the reviewed head out of the checkout, and without it every check against
  // that head reads as changed and the follow-up runs in full.
  const reviewedHeads = new Set(
    [
      completedReviewHead(priorJbotReviewGroups.at(-1)?.body ?? ''),
      priorJbotReviewGroups
        .map((group) => reviewBaseline(group.body))
        .reverse()
        .find(Boolean)?.head,
    ].filter((sha) => sha !== undefined),
  );
  if (!localDiff && reviewedHeads.size) {
    // Fails open like the fetch: without the old head the follow-up is reviewed in full.
    const { token } = (await octokit.auth({ type: 'installation' }).catch((error: unknown) => {
      log(
        `Reviewed-head fetch skipped: no git token (${error instanceof Error ? error.message : String(error)}).`,
      );
      return {};
    })) as {
      token?: string;
    };
    const url = `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${owner}/${repo}.git`;
    if (token)
      for (const sha of reviewedHeads) await fetchMissingCommit(workspace, sha, url, token);
  }

  // Unchanged-diff gate (contract on `skipUnchanged`): nothing new for the
  // model at this exact content, so skip before any server boot or LLM session.
  // Auto-approve runs never skip: approval must re-attest the latest pushed
  // head, and a skipped run would leave the prior approval stranded on the old
  // head — blocking PRs behind stale-approval-dismissing branch protection.
  // Without the base rules the gate cannot tell whether they changed.
  if (
    !localDiff &&
    options.skipUnchanged &&
    !options.autoApprove &&
    !guidelinesIncomplete &&
    headSha &&
    baseRef
  ) {
    const reviewedHead = completedReviewHead(priorJbotReviewGroups.at(-1)?.body ?? '');
    // Same-head reruns are never assumed unchanged: the base may have advanced
    // since that review, and a same-head compare would only test today's diff
    // against itself — only a different head has a meaningful comparison.
    if (reviewedHead && reviewedHead !== headSha) {
      const priorFiles = await compareCommitFiles(
        octokit,
        owner,
        repo,
        baseRef,
        reviewedHead,
      ).catch((error) => {
        log(
          `Unchanged-diff check unavailable; running the full review: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      // Identical patches still need a review when the base changed the rules they answer to.
      if (
        priorFiles !== null &&
        samePatchSet(rawFiles, priorFiles) &&
        !(await rulesChangedSince(reviewedHead))
      ) {
        log(
          `Diff unchanged since the last posted review (head ${reviewedHead.slice(0, 7)}); skipping the full review.`,
        );
        await earlyFinalize;
        finishTelemetry('skipped');
        return;
      }
    }
  }

  const sdkEngine =
    dshCandidate(providerID, modelID) || dshCandidate(auxProviderID, auxModelID)
      ? resolveSdkEngine(options.sdkEngine ? { JBOT_SDK_ENGINE: options.sdkEngine } : process.env)
      : { reason: '' };
  if (sdkEngine.reason) log(`dsh engine disabled: ${sdkEngine.reason}`);
  // A comma-separated opencode or Mistral key list resolves to the account with
  // the most plan allowance left. Resolved before backend selection so the
  // opencode server, dsh, and both roles receive the same single key.
  // Every key a provider's list holds being out of credits rejects that
  // provider's roles, so a model pool moves on instead of failing the run.
  const rejectProvider =
    (rejectedProviderID: string) =>
    (error: unknown): never => {
      const rejection = classifyProviderRejection(error);
      if (!rejection) throw error;
      const drawn = [...new Set([model, auxModel])].filter(
        (role) => parseModelName(role).providerID === rejectedProviderID,
      );
      // Credits are the account's, so they take the provider's every drawn model;
      // a plan, region or privacy refusal names only the model that was probed.
      const rejected = rejection === 'credits' ? drawn : drawn.slice(0, 1);
      throw new ModelRejectedError(
        (error as Error).message,
        rejected.map((role) => ({ model: role, rejection })),
      );
    };
  // Only the main role's pick can throw (an auxiliary one fails open), so a
  // rejection here names the main provider.
  const { apiKey, auxApiKey, nextMistralKey, vibePicks } = await resolveApiKeyLists(
    {
      providerID,
      apiKey: rawApiKey,
      auxProviderID,
      // A shared provider's workflow passes no aux list; the aux role still
      // needs its own pick when its model differs (Vibe plans gate models).
      auxApiKey: options.auxApiKey || (auxProviderID === providerID ? rawApiKey : ''),
      modelID,
      auxModelID,
    },
    log,
  ).catch(rejectProvider(providerID));
  const backendSelection = selectReviewBackends({
    providerID,
    modelID,
    apiKey,
    auxProviderID,
    auxModelID,
    auxApiKey,
    dshCatalog: sdkEngine.catalog,
  });
  const { mainCliBackend, auxCliBackend, needsOpencode } = backendSelection;
  // Backend selection owns the main-wins key policy; empty when no role
  // routed to commandcode, so skipped and non-commandcode runs stay silent.
  // Resolve once so main and auxiliary sessions use the same account.
  const commandCodeSelection = backendSelection.commandCodeAccessKey
    ? await selectCommandCodeAccessKey(backendSelection.commandCodeAccessKey, log).catch(
        rejectProvider(COMMANDCODE_PROVIDER_ID),
      )
    : { key: '', usageLogged: false };
  const commandCodeAccessKey = commandCodeSelection.key;
  // Live plan meters (what the CLI's /usage view shows), logged up front so
  // the remaining allowance is visible before the run spends into it. The
  // multi-key selector already logged every key's meters.
  if (commandCodeAccessKey && !commandCodeSelection.usageLogged) {
    const planUsage = await fetchCommandCodePlanUsageLine(commandCodeAccessKey);
    // The absence line keeps alpha-API drift visible instead of silent.
    log(planUsage ?? 'CommandCode plan usage unavailable.');
  }
  const mainOnDsh = backendSelection.mainSdkEngine === 'dsh';
  const auxOnDsh = backendSelection.auxSdkEngine === 'dsh';
  const mainOnPoolside = backendSelection.mainSdkEngine === 'poolside';
  const auxOnPoolside = backendSelection.auxSdkEngine === 'poolside';
  const mainOnOpencode = !mainCliBackend && !mainOnDsh && !mainOnPoolside;
  const auxOnOpencode = !auxCliBackend && !auxOnDsh && !auxOnPoolside;
  const promptCachePolicy = resolvePromptCachePolicy({
    promptCache: options.promptCache,
    mainModel: model,
    mainProviderID: providerID,
    mainModelID: modelID,
    auxModel,
    auxProviderID,
    auxModelID,
    servedByOpencode: (role) => (role === 'main' ? mainOnOpencode : auxOnOpencode),
  });
  if (promptCachePolicy.disabledPromptCacheModels.length > 0) {
    log(
      `Prompt cache disabled for unsupported model(s): ${promptCachePolicy.disabledPromptCacheModels.join(', ')}.`,
    );
  }
  if (promptCachePolicy.sharedProviderCacheDisabled) {
    log(
      `Prompt cache disabled for provider ${providerID} because aux model ${auxModel} does not support it; main model ${model} shares that provider config.`,
    );
  }
  if (mainOnDsh || auxOnDsh || mainOnPoolside || auxOnPoolside) {
    log(
      `Backend routing: main=${mainCliBackend ?? backendSelection.mainSdkEngine ?? 'opencode'} aux=${auxCliBackend ?? backendSelection.auxSdkEngine ?? 'opencode'}`,
    );
  }
  // The entry points chose default options before the diff size was known.
  const patchBytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.patch ?? ''), 0);
  const sizedOptions = sizedModelOptions(
    providerID,
    modelID,
    patchBytes,
    options.modelOptions,
    options.modelOptionsExplicit,
  );
  if (sizedOptions !== options.modelOptions) {
    log(
      `Model options for a ${Math.round(patchBytes / 1024)} KB diff: ${JSON.stringify(sizedOptions)}`,
    );
    options.modelOptions = sizedOptions;
  }
  const mainPoolsideBackend = mainOnPoolside
    ? createPoolsideBackend(apiKey, options.modelOptions)
    : undefined;
  const auxPoolsideKey = auxApiKey || (auxProviderID === providerID ? apiKey : '');
  const auxPoolsideBackend = auxOnPoolside ? createPoolsideBackend(auxPoolsideKey) : undefined;

  const auxModelOptions = auxModelOptionsFor(
    providerID,
    modelID,
    auxProviderID,
    auxModelID,
    patchBytes,
  );
  const mainReviewOptions = mainReviewModelOptions(
    model,
    options.modelOptions,
    options.modelOptionsExplicit,
  );
  const resolvedMainOptions = supportedModelOptions(providerID, modelID, mainReviewOptions);
  // The verifier runs one effort tier below the finder. An identity return
  // means the aux entry already delivers it, so no per-session override (and
  // no opencode alias entry) is needed; the verifier's own tier rounds down
  // on ladders that lack it.
  const verifyModelOptions = pinnedModelOptions(
    auxProviderID,
    auxModelID,
    verificationModelOptions(resolvedMainOptions, auxModelOptions),
  );
  const verifierNeedsOwnOptions =
    verifyModelOptions !== undefined && verifyModelOptions !== auxModelOptions;
  const verifierSessionOptions = verifierNeedsOwnOptions
    ? supportedModelOptions(auxProviderID, auxModelID, verifyModelOptions, 'down')
    : undefined;
  // Undefined aux options mean the aux role shares the main entry, so a
  // verifier alias there hangs off the main (root) entry.
  const verifierOnMainEntry = verifierNeedsOwnOptions && auxModelOptions === undefined;
  const complianceSessionOptions = supportedModelOptions(
    auxProviderID,
    auxModelID,
    complianceModelOptions(resolvedMainOptions, auxModelOptions),
  );
  if (complianceSessionOptions)
    log(`Guideline-compliance options: ${JSON.stringify(complianceSessionOptions)}`);
  // Stamped into the posted review's metadata: the arm identity for effort
  // A/Bs. Undefined wherever the main engine does not consume the option.
  const commandCodeEffortContext = {
    auxModel,
    auxModelOptions,
    mainModelOptions: options.modelOptions,
    mainReviewOptions,
    explicit: options.modelOptionsExplicit,
  };
  const mainReasoningEffort = effectiveReasoningEffort(
    mainCliBackend ?? backendSelection.mainSdkEngine ?? 'opencode',
    model,
    mainOnPoolside ? options.modelOptions : resolvedMainOptions,
    {
      auxModel,
      mainModelOptions: mainReviewOptions,
      explicit: options.modelOptionsExplicit,
    },
  );

  const ruleChecks = baseSha
    ? await loadRuleChecks(workspace, baseSha, headSha ?? 'HEAD').catch((error: unknown) => {
        log(`Rule checks skipped: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      })
    : undefined;
  if (ruleChecks)
    log(
      `Rule checks: ${JSON.stringify({
        shadow: ruleChecks.checks.filter((check) => check.mode === 'shadow').length,
        enforce: ruleChecks.checks.filter((check) => check.mode === 'enforce').length,
        rejected: ruleChecks.rejected,
      })}`,
    );
  const fullReviewFiles = files;
  // The jbot build stays out, as in the auxiliary policy: releases ship daily.
  const scopePolicy = auxiliaryPolicy({
    version: 1,
    ...modelPolicy(options, { model, auxModel, baseURL }),
  });
  const openThreadPaths = new Set(
    allPriorJbotThreads.filter((thread) => !thread.isResolved).map((thread) => thread.path),
  );
  const scopeStartedAt = Date.now();
  const reviewScope = await planIncrementalReview({
    workspace,
    files,
    head: headSha,
    base: baseSha,
    policy: scopePolicy,
    minSeverity: options.minSeverity,
    priorBodies: localDiff?.priorReview
      ? [localDiff.priorReview]
      : priorJbotReviewGroups.map((group) => group.body),
    forceFull:
      !options.skipUnchanged ||
      !priorThreadStateKnown ||
      (mainCliBackend === 'commandcode'
        ? !options.commandCodeTools
        : backendRequiresCompleteEmbeddedDiff(
            providerID,
            mainCliBackend,
            mainOnOpencode ? modelID : undefined,
          )),
    worktree: !!localDiff,
    guidance: {
      current: applicable,
      ruleSources,
      changedFiles,
      discover: discoverGuidelines,
    },
    rulesChangedSince,
  });
  const shadowScope = reviewScope.shadow;
  const totalPatchBytes = fullReviewFiles.reduce(
    (sum, file) => sum + Buffer.byteLength(file.patch ?? ''),
    0,
  );
  const scopeStats = {
    mode: reviewScope.mode,
    reason: reviewScope.reason,
    ...(reviewScope.reasonPath && { reasonPath: reviewScope.reasonPath }),
    files: reviewScope.files.length,
    totalFiles: fullReviewFiles.length,
    patchBytes: reviewScope.files.reduce(
      (sum, file) => sum + Buffer.byteLength(file.patch ?? ''),
      0,
    ),
    totalPatchBytes,
    planningMs: Date.now() - scopeStartedAt,
    baseline: reviewScope.baseline,
    ...(shadowScope
      ? {
          shadow: {
            mode: shadowScope.mode,
            reason: shadowScope.reason,
            ...(shadowScope.mode === 'full'
              ? { files: fullReviewFiles.length, patchBytes: totalPatchBytes }
              : {
                  files: shadowScope.files.length,
                  patchBytes: fullReviewFiles
                    .filter((file) => shadowScope.files.includes(file.filename))
                    .reduce((sum, file) => sum + Buffer.byteLength(file.patch ?? ''), 0),
                }),
            planningMs: shadowScope.planningMs,
          },
        }
      : {}),
  };
  files = reviewScope.files;
  const incrementalContext = buildIncrementalReviewContext(reviewScope, fullReviewFiles);
  const reviewedFiles = files.map((file) => file.filename);
  // Rank by the files this review covers, which an incremental follow-up narrows.
  const discoveredGuidelines = rankGuidelineSections(applicable, reviewedFiles);
  // JBOT_GUIDELINE_RANK=legacy restores the per-file round-robin guideline budget.
  const rankedGuidelines = process.env.JBOT_GUIDELINE_RANK !== 'legacy';
  const formatRuleText = (found: DiscoveredGuidelines) =>
    rankedGuidelines
      ? formatRankedGuidelines(applicableGuidelines(found, reviewedFiles), files)
      : formatGuidelines(rankGuidelineSections(found, reviewedFiles));
  const guidelines = formatRuleText(applicable);
  if (guidelines) {
    const finderGuidelines = formatFinderGuidelines(discoveredGuidelines, {
      forFiles: reviewedFiles,
    });
    log(
      `Guidelines loaded (${Buffer.byteLength(guidelines)} bytes; finder slice ${Buffer.byteLength(finderGuidelines)} bytes).`,
    );
  }
  const followupGuidelines =
    reviewScope.mode === 'incremental'
      ? applicableGuidelines(discoveredGuidelines, reviewedFiles)
      : undefined;
  changedFiles.splice(0, changedFiles.length, ...reviewedFiles);
  log(
    `Review scope: ${reviewScope.mode}; reason=${reviewScope.reason}${reviewScope.reasonPath ? `; path=${JSON.stringify(reviewScope.reasonPath)}` : ''}; files=${files.length}/${fullReviewFiles.length}; patchBytes=${scopeStats.patchBytes}/${scopeStats.totalPatchBytes}${reviewScope.baseline ? `; baseline=${reviewScope.baseline}` : ''}.`,
  );
  // Logged so posted findings can be judged against the scope a follow-up would get.
  if (shadowScope) {
    const paths = shadowScope.files;
    log(
      `Incremental shadow: ${JSON.stringify({
        ...scopeStats.shadow,
        totalFiles: fullReviewFiles.length,
        // A full shadow covers every PR file, so only an incremental one lists paths.
        ...(paths.length ? { paths: paths.slice(0, 100) } : {}),
        ...(paths.length > 100 ? { omittedPaths: paths.length - 100 } : {}),
      })}`,
    );
  }

  // A real review is about to run: clear the prior 🚀 so it only reappears if
  // this run leaves the PR with zero open findings. A removed reaction means
  // "review in flight"; a thrown/aborted run leaves it absent.
  if (!options.dryRun) {
    await safeRemoveReviewReaction(octokit, owner, repo, pullNumber, log);
  }

  // Always fetch prior reviews: whether the bot has reviewed this PR before
  // (the first-run decision) is independent of whether prior comments are
  // injected into the review CONTEXT. includePriorComments gates the context
  // use below; it must NOT gate the count, or quiet-clean re-runs break for
  // include-prior-comments: false (every run would look like a first run).
  // Local mode has no PR, so no prior bot output; the empty list also keeps
  // the incremental-delta compare below unreachable (no reviewedHead marker).
  const allPriorReviewComments = localDiff
    ? []
    : await listPrComments(octokit, owner, repo, pullNumber);
  const priorJbotReviewCount = allPriorReviewComments.filter(isJbotReviewBody).length;
  // jbot's own review bodies stay out of the flat context block — the
  // structured prior-threads block already carries the inline findings —
  // EXCEPT bodies with an outside-the-diff section: orphaned findings exist
  // only in the review body, and dropping their sole carrier would re-post
  // the same orphan on every re-review.
  const priorComments = options.includePriorComments
    ? allPriorReviewComments.filter(
        (comment) =>
          !isJbotReviewBody(comment) ||
          comment.includes(ORPHANED_FINDINGS_HEADING) ||
          comment.includes(ADVISORY_FINDINGS_HEADING),
      )
    : [];
  if (!options.includePriorComments) {
    log('Prior review comments excluded from review context by configuration.');
  }
  const priorJbotThreads = options.includePriorComments ? allPriorJbotThreads : [];
  log(`Prior jbot-review threads available for addressed checks: ${priorJbotThreads.length}`);
  const priorJbotThreadBlock = formatPriorJbotThreadsForPrompt(priorJbotThreads);
  const summaryScopeBlock = buildSummaryScopeBlock();
  const changeShape = classifyChangeShape(files);
  const reviewFocusBlock = buildReviewFocusBlock(changedFiles, changeShape);
  const fanout = options.dynamicFanout
    ? planReviewFanout({
        requestedPasses: options.reviewPasses,
        requestedGuidelinePass: options.guidelinePass,
        followup: Boolean(localDiff?.priorReview || priorJbotReviewGroups.length),
        files,
        shape: changeShape,
      })
    : null;
  const effectiveReviewPasses = fanout?.reviewPasses ?? options.reviewPasses;
  const effectiveGuidelinePass = fanout?.guidelinePass ?? options.guidelinePass;
  if (fanout?.tier === 'minimal') {
    log(
      `Dynamic fan-out: ${fanout.reason}; reviewPasses ${options.reviewPasses}→${effectiveReviewPasses}, guidelinePass ${options.guidelinePass}→${effectiveGuidelinePass} (main review + verify unchanged).`,
    );
  }
  const diffHunks = buildDiffHunksBlockWithMetadata(files);
  const diffHunksBlock = diffHunks.text;
  if (diffHunksBlock) log(`Embedded diff hunks block: ${diffHunksBlock.length} chars.`);
  const mainRequiresCompleteEmbeddedDiff = backendRequiresCompleteEmbeddedDiff(
    providerID,
    mainCliBackend,
    mainOnOpencode ? modelID : undefined,
  );
  const auxRequiresCompleteEmbeddedDiff = backendRequiresCompleteEmbeddedDiff(
    auxProviderID,
    auxCliBackend,
    auxOnOpencode ? auxModelID : undefined,
  );
  const evidence = new EvidenceStore(
    workspace,
    files,
    options.experiment.docsPath,
    options.experiment.reuse,
  );
  const packSupplied = new Map<string, SuppliedContext>();
  // Served main-page packs by changed file, so verification sees what the finders saw.
  const verifierPacks = new Map<string, string[]>();
  const verificationContextFor = (finding: Finding) => ({
    packs: verifierPacks.get(finding.path) ?? [],
    rules: citedGuidelineSections(
      [finding.title, finding.body, finding.evidence ?? ''].join('\n'),
      applicable.docs,
    ),
  });
  const findingSources =
    evidence.reuse.shared || options.experiment.verificationEvidence !== 'off'
      ? (targets: Finding[]) => evidence.sourceContext(targets)
      : undefined;
  const verifierSourceContext = findingSources;
  const prepareEvidence = (
    scope: 'exploration' | 'verification',
    findings: Finding[],
    timeoutMs: number,
  ) =>
    evidence.prepare(
      scope,
      findings,
      scope === 'exploration'
        ? options.experiment.explorationEvidence
        : options.experiment.verificationEvidence,
      {
        timeoutMs,
        apiKey: process.env.TYPESAFE_API_KEY,
        log,
        onStats: (stats) => telemetry.recordJevPrefetch(stats),
        ...(scope === 'verification'
          ? {
              selectCandidates: (candidates) =>
                candidates.filter((c) => c.kind !== 'cited context'),
            }
          : {}),
      },
    );
  const blastRadiusBlock = options.enhancedContext
    ? await buildBlastRadiusBlock(workspace, files, undefined, {
        mode:
          options.experiment.explorationEvidence === 'off' ? options.experiment.jevPrefetch : 'off',
        apiKey: process.env.TYPESAFE_API_KEY,
        timeoutMs:
          options.timeBudgetMinutes > 0
            ? Math.max(0, options.timeBudgetMinutes * 60_000 - (Date.now() - runStartedAt))
            : 5000,
        log,
        onStats: (stats) => telemetry.recordJevPrefetch(stats),
      })
    : '';
  if (blastRadiusBlock) log('Embedded changed-symbol usage block.');
  const explorationEvidence = options.enhancedContext
    ? await prepareEvidence(
        'exploration',
        [],
        options.timeBudgetMinutes > 0
          ? Math.max(
              0,
              Math.min(5000, options.timeBudgetMinutes * 60_000 - (Date.now() - runStartedAt)),
            )
          : 5000,
      )
    : '';

  const diffScope = {
    baseRef,
    baseSha,
    headSha,
    worktree: !!localDiff,
    embedded: options.embeddedFirstPrompt,
  };

  // The diff hunks deliberately stay OUT of the core context: each main
  // review shard appends its own slice, and the lens/aux sessions append the
  // full block. Hunks always go last — closest to the output reminder, where
  // small models attend most.
  let coreContext: string;
  let addressedCommits = '';
  // Populated on the enhanced path only; the basic branch has no droppable set.
  let baseCoreContext = '';
  let supplementaryBlocks: ContextBlock[] = [];
  let linkedIssueContext: { linkedIssues: LinkedIssue[]; linkedIssuesOmitted: number } | undefined;
  if (options.enhancedContext) {
    const [commits, { issues: linkedIssues, omitted: linkedIssuesOmitted }, checkSummary] =
      await Promise.all([
        localDiff ? localDiff.commits : listPrCommits(octokit, owner, repo, pullNumber),
        localDiff
          ? { issues: [], omitted: 0 }
          : safeListClosingIssues(octokit, owner, repo, pullNumber, log),
        headSha && !localDiff
          ? getCheckStatusSummary(octokit, owner, repo, headSha)
          : 'Check status unavailable: PR head SHA was not provided.',
      ]);
    if (priorJbotThreads.length > 0) addressedCommits = formatReviewCommits(commits);
    coreContext = buildReviewContext({
      pullTitle,
      pullBody,
      changedFiles,
      priorComments,
      commits,
      checkSummary,
      // Guidelines are injected per pass via guidelinesForPrompt (defined just
      // before dispatch: the capped finder slice while the compliance pass
      // carries the full set, else the full set), kept out of the shared
      // context so they land in the early prompt slot (invariant #5) instead
      // of being buried mid-context.
      guidelines: '',
      diffScope,
      linkedIssues,
      linkedIssuesOmitted,
    });
    // Kept separate so the trim can rebuild without them once the real guideline
    // slice is known; this full form is what aux sessions get.
    supplementaryBlocks = buildSupplementaryBlocks({
      summaryScope: summaryScopeBlock,
      reviewFocus: reviewFocusBlock,
      priorJbotThreads: priorJbotThreadBlock,
      blastRadius: joinContext(blastRadiusBlock, explorationEvidence),
    });
    baseCoreContext = coreContext;
    coreContext = joinContext(coreContext, ...supplementaryBlocks.map((block) => block.text));
    linkedIssueContext = { linkedIssues, linkedIssuesOmitted };
  } else {
    if (priorJbotThreads.length > 0) {
      try {
        addressedCommits = formatReviewCommits(
          await listPrCommits(octokit, owner, repo, pullNumber),
        );
      } catch {
        log('Commits unavailable for addressed checks; continuing with existing evidence.');
      }
    }
    const commentsBlock = formatPriorComments(priorComments);
    coreContext = [
      '## Pull request',
      pullTitle && `Title: ${pullTitle}`,
      pullBody && `Description:\n${truncatePrBody(pullBody)}`,
      formatDiffScope(diffScope),
      `Changed files: ${changedFiles.join(', ')}`,
      summaryScopeBlock,
      reviewFocusBlock,
      commentsBlock,
      priorJbotThreadBlock,
    ]
      .filter(Boolean)
      .join('\n');
  }
  // PR-author prose (title/description/commits/prior comments) is untrusted;
  // mark it once here so every session derived from coreContext (main + aux)
  // carries the guard. Static text, so it stays in the cache-stable prefix.
  coreContext = joinContext(UNTRUSTED_PR_CONTENT_NOTE, coreContext);
  const auxDiffBlockText = diffHunksBlock;
  const auxPrContext = joinContext(coreContext, incrementalContext, auxDiffBlockText);
  const lensContextBlocks = [
    buildReviewScopeContext({
      pullTitle,
      pullBody,
      changedFiles,
      diffScope,
      ...linkedIssueContext,
    }),
    blastRadiusBlock,
    explorationEvidence,
    LENS_CONTEXT_NOTE,
    incrementalContext,
  ];
  // The trust boundary leads either way; the shared-prefix arm moves only the diff.
  const lensPrContext = options.sharedPrefixPrompt
    ? joinContext(UNTRUSTED_PR_CONTENT_NOTE, auxDiffBlockText, ...lensContextBlocks)
    : joinContext(UNTRUSTED_PR_CONTENT_NOTE, ...lensContextBlocks, auxDiffBlockText);
  const verifierSeverityRules = buildVerifierSeverityRules(
    formatSeverityRules(discoveredGuidelines),
  );
  // TASK-065 arm (JBOT_VERIFIER_SLIM_CONTEXT): the verifier judges a handful
  // of findings against the diff; the finder supplements around it are pure
  // prefill. Same diff block as the aux path, so a slim verifier never judges
  // from a diff the full context would have carried whole.
  const verifierPrContext = joinContext(
    verifierSeverityRules,
    (options.verifierSlimContext || options.experiment.contextPack) && linkedIssueContext
      ? buildSlimVerifierContext({
          pullTitle,
          pullBody,
          changedFiles,
          diffScope,
          ...linkedIssueContext,
          auxDiffBlockText,
        })
      : auxPrContext,
  );

  // Use a per-run limiter around every backend so mixed Devin/OpenCode runs
  // honor one global cap. Disable opencode's older process-global limiter to
  // avoid double-limiting OpenCode sessions inside this runner path.
  configureSessionConcurrency(0);
  // Only the selected providers the gateway actually serves; a gateway
  // configured alongside an opencode/other-CLI run must not touch it.
  const routedAgents = [...new Set([mainCliBackend, auxCliBackend])].filter(
    (id): id is CliBackendID =>
      Boolean(id) && (ACP_GATEWAY_PROVIDERS as readonly string[]).includes(id as string),
  );
  const remoteAcp = routedAgents.length > 0 ? remoteAcpConfigFromEnv() : undefined;
  // A missing main endpoint is fatal; an auxiliary-only endpoint fails open.
  // Cap sessions at the companion's available capacity.
  let sessionCap = options.maxConcurrentSessions;
  let auxGatewayPreflightError: unknown;
  if (remoteAcp && routedAgents.length > 0) {
    const mainGatewayAgent =
      mainCliBackend && routedAgents.includes(mainCliBackend) ? mainCliBackend : undefined;
    const auxGatewayAgent =
      auxCliBackend && routedAgents.includes(auxCliBackend) ? auxCliBackend : undefined;
    if (mainGatewayAgent) {
      const { freeSessions } = await checkGatewayEndpointReady(remoteAcp, mainGatewayAgent);
      if (freeSessions < sessionCap) sessionCap = freeSessions;
    }
    if (auxGatewayAgent && auxGatewayAgent !== mainGatewayAgent) {
      const ready = await checkAuxGatewayEndpointReady(remoteAcp, auxGatewayAgent);
      if ('error' in ready) {
        auxGatewayPreflightError = ready.error;
        recordCoverage({ session: 'aux-gateway-preflight', state: 'failed', error: ready.error });
        log(
          `Auxiliary ACP gateway backend unavailable; auxiliary sessions are disabled for this run (fail-open): ${
            ready.error instanceof Error ? ready.error.message : String(ready.error)
          }`,
        );
      } else if (ready.freeSessions < sessionCap) {
        sessionCap = ready.freeSessions;
      }
    }
    log(
      `ACP gateway: routing ${routedAgents.join(', ')} to ${remoteAcp.endpoint} via ${remoteAcp.gateway}`,
    );
  }
  const sessionSlots = new Semaphore(sessionCap, true);
  log(
    `Model session concurrency capped at ${sessionCap}; auxiliary work leaves ${sessionCap > 1 ? 1 : 0} slot for main review and verification.`,
  );
  const providerLimiters = createProviderSessionLimiters(
    [providerID, auxProviderID],
    providerSessionConcurrency,
  );
  for (const { providerID: id, limit } of providerLimiters.configured) {
    log(`Provider session concurrency capped at ${limit} for ${id}.`);
  }

  let opencodeRuntime: Awaited<ReturnType<typeof startOpencode>> | undefined;
  let opencodeBackend: ReviewBackend | undefined;
  const extraServers: Array<() => void> = [];
  const rotation = new AbortController();
  // With a gateway configured, these providers run on a remote companion's
  // agent instead of a local CLI — so their local setup (credentials, temp
  // homes) is skipped entirely.
  let devinBackend: ReturnType<typeof createDevinCliBackend> | undefined;
  let commandCodeBackend: ReturnType<typeof createCommandCodeBackend> | undefined;
  let cursorBackend: ReviewBackend | undefined;
  let codexBackend: ReviewBackend | undefined;
  let clineBackend: ReturnType<typeof createClineBackend> | undefined;
  let grokBackend: ReviewBackend | undefined;
  const serializedBackends = new Map<ReviewBackend, Semaphore>();
  let kiloBackend: ReviewBackend | undefined;
  let qoderBackend: ReviewBackend | undefined;
  let dimBackend: ReviewBackend | undefined;
  let vibeBackend: ReturnType<typeof createVibeBackend> | undefined;
  let devinHome: string | undefined;
  const cleanupDevinHome = (): void => {
    if (!devinHome) return;
    rmSync(devinHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    devinHome = undefined;
  };
  let commandCodeHome: string | undefined;
  const cleanupCommandCodeHome = (): void => {
    if (!commandCodeHome) return;
    rmSync(commandCodeHome, { recursive: true, force: true });
    commandCodeHome = undefined;
  };
  let codexHome: string | undefined;
  const cleanupCodexHome = (): void => {
    if (!codexHome) return;
    rmSync(codexHome, { recursive: true, force: true });
    codexHome = undefined;
  };
  // Cleaned like a credential home: symma links the auth in, and the link
  // becomes a copy where the filesystem has no symlinks.
  let codexRunHome: string | undefined;
  const cleanupCodexRunHome = (): void => {
    if (!codexRunHome) return;
    rmSync(codexRunHome, { recursive: true, force: true });
    codexRunHome = undefined;
  };
  let clineHome: string | undefined;
  const cleanupClineHome = (): void => {
    if (!clineHome) return;
    rmSync(clineHome, { recursive: true, force: true });
    clineHome = undefined;
  };
  let grokHome: string | undefined;
  const cleanupGrokHome = (): void => {
    if (!grokHome) return;
    rmSync(grokHome, { recursive: true, force: true });
    grokHome = undefined;
  };
  let dimHome: string | undefined;
  const cleanupDimHome = (): void => {
    if (!dimHome) return;
    rmSync(dimHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    dimHome = undefined;
  };
  let vibeHome: string | undefined;
  const cleanupVibeHome = (): void => {
    if (!vibeHome) return;
    removeVibeHome(vibeHome);
    vibeHome = undefined;
  };
  // Multiple CLI homes can be live at once (e.g. main=codex, aux=commandcode), so
  // clean every one at every downstream failure/exit point.
  const cleanupCliHomes = async (): Promise<void> => {
    await Promise.all([
      commandCodeBackend?.stop(),
      devinBackend?.stop(),
      clineBackend?.stop(),
      vibeBackend?.stop(),
    ]);
    // Independently: force only suppresses a missing path, so one failed
    // removal would otherwise leave the remaining credential homes on disk.
    for (const cleanup of [
      cleanupDevinHome,
      cleanupCommandCodeHome,
      cleanupCodexHome,
      cleanupCodexRunHome,
      cleanupClineHome,
      cleanupGrokHome,
      cleanupDimHome,
      cleanupVibeHome,
    ]) {
      try {
        cleanup();
      } catch (error) {
        log(`CLI home teardown failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Also where the registration is dropped: the try that would otherwise
    // release it starts below the backend setup's own throws.
    unregisterCliHomes?.();
    unregisterCliHomes = undefined;
  };
  // Armed only once a home exists, so the setup throws above it — which reach
  // no cleanup of their own — cannot strand a registration. The homes hold
  // materialized provider credentials and must not outlive an interrupted run.
  let unregisterCliHomes: (() => void) | undefined;
  const guardCliHomes = (): void => {
    unregisterCliHomes ??= onCliFatalSignal(cleanupCliHomes);
  };

  if (!remoteAcp && (mainCliBackend === DEVIN_PROVIDER_ID || auxCliBackend === DEVIN_PROVIDER_ID)) {
    const devinApiKey = backendSelection.devinApiKey;
    if (!devinApiKey) {
      await cleanupCliHomes();
      throw new Error(`Missing API key for ${DEVIN_PROVIDER_ID} provider.`);
    }
    let credentialsPath: string;
    try {
      devinHome = mkdtempSync(join(tmpdir(), 'jbot-devin-home-'));
      guardCliHomes();
      credentialsPath = writeDevinCredentials(devinApiKey, devinHome);
      devinBackend = createDevinCliBackend(workspace, devinHome);
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(`Devin CLI credentials configured at ${credentialsPath}.`);
    log('Devin CLI token usage is unavailable for these sessions.');
  }

  if (
    !remoteAcp &&
    (mainCliBackend === CURSOR_PROVIDER_ID || auxCliBackend === CURSOR_PROVIDER_ID)
  ) {
    const cursorApiKey = backendSelection.cursorApiKey;
    if (!cursorApiKey) {
      await cleanupCliHomes();
      throw new Error(`Missing API key for ${CURSOR_PROVIDER_ID} provider.`);
    }
    // Cursor authenticates from CURSOR_API_KEY in each spawn's env — no
    // credential file and no temp HOME to write or clean up.
    log(
      'Cursor CLI authenticated via CURSOR_API_KEY; token usage is unavailable for those sessions.',
    );
    cursorBackend = createAcpBackend(cursorAcpSpec(cursorApiKey), workspace, backendToolTelemetry);
  }

  if (mainCliBackend === COMMANDCODE_PROVIDER_ID || auxCliBackend === COMMANDCODE_PROVIDER_ID) {
    if (!commandCodeAccessKey) {
      await cleanupCliHomes();
      throw new Error(`Missing access key for ${COMMANDCODE_PROVIDER_ID} provider.`);
    }
    let authPath: string;
    try {
      commandCodeHome = mkdtempSync(join(tmpdir(), 'jbot-commandcode-home-'));
      guardCliHomes();
      authPath = writeCommandCodeAuth(commandCodeAccessKey, commandCodeHome);
      writeCommandCodeReadOnlySettings(
        commandCodeHome,
        options.commandCodeTools ? workspace : undefined,
      );
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(`CommandCode CLI auth configured at ${authPath}.`);
    log('CommandCode CLI reports token usage; USD cost is a local estimate, not billed usage.');
    log(
      options.commandCodeTools
        ? 'CommandCode native tools enabled in plan mode; launch configuration isolated.'
        : 'CommandCode reviews run with skills and tools disabled.',
    );
    commandCodeBackend = createCommandCodeBackend(
      workspace,
      {
        home: commandCodeHome,
        evidence:
          options.commandCodeTools && process.env.JBOT_PACKED_HANDOFF?.trim() !== 'false'
            ? new NativeEvidenceStore(workspace, headSha ?? 'working tree')
            : undefined,
        tools: options.commandCodeTools,
        onProgress: (session, model, commandCodeProgress) =>
          telemetry.recordProgress({
            kind: 'commandcode-progress',
            session,
            model,
            ...commandCodeProgress,
          }),
      },
      (m, override) =>
        commandCodeSessionEffort(m, override, {
          auxModel,
          auxModelOptions,
          mainModelOptions: options.modelOptions,
          mainReviewOptions,
          explicit: options.modelOptionsExplicit ?? false,
        }),
    );
  }

  if (!remoteAcp && (mainCliBackend === CODEX_PROVIDER_ID || auxCliBackend === CODEX_PROVIDER_ID)) {
    const codexAuth = backendSelection.codexAuth;
    if (!codexAuth) {
      await cleanupCliHomes();
      throw new Error(`Missing auth for ${CODEX_PROVIDER_ID} provider.`);
    }
    let authPath: string;
    try {
      codexHome = mkdtempSync(join(tmpdir(), 'jbot-codex-home-'));
      codexRunHome = mkdtempSync(join(tmpdir(), 'jbot-codex-run-'));
      guardCliHomes();
      authPath = writeCodexAuth(codexAuth, codexHome);
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(`Codex CLI auth configured at ${authPath}.`);
    log('Codex CLI token usage is unavailable; review metadata may omit those sessions.');
    codexBackend = createAcpBackend(
      codexAcpSpec(codexHome, codexRunHome),
      workspace,
      backendToolTelemetry,
    );
  }

  if (mainCliBackend === CLINE_PROVIDER_ID || auxCliBackend === CLINE_PROVIDER_ID) {
    const clineAuth = backendSelection.clineAuth;
    if (!clineAuth) {
      await cleanupCliHomes();
      throw new Error(`Missing auth for ${CLINE_PROVIDER_ID} provider.`);
    }
    let authPath: string;
    try {
      clineHome = mkdtempSync(join(tmpdir(), 'jbot-cline-home-'));
      guardCliHomes();
      authPath = writeClineAuth(clineAuth, clineHome);
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(`Cline CLI auth configured at ${authPath}.`);
    log('Cline CLI token usage is unavailable; review metadata may omit those sessions.');
    clineBackend = createClineBackend(
      { home: clineHome, workspace },
      parseEnvBoolean('JBOT_CLINE_SDK_VERIFIER', false),
    );
  }

  if (mainCliBackend === GROK_PROVIDER_ID || auxCliBackend === GROK_PROVIDER_ID) {
    const grokCredential = backendSelection.grokAuth;
    if (!grokCredential) {
      await cleanupCliHomes();
      throw new Error(`Missing credential for ${GROK_PROVIDER_ID} provider.`);
    }
    let runtime: GrokRuntime;
    try {
      grokHome = mkdtempSync(join(tmpdir(), 'jbot-grok-home-'));
      guardCliHomes();
      runtime = configureGrokHome(grokCredential, grokHome);
      await assertGrokAuthenticated(runtime);
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(
      runtime.authMode === 'account'
        ? `Grok Build CLI account auth configured at ${runtime.authPath}.`
        : 'Grok Build CLI API-key auth configured.',
    );
    log(
      'Grok Build CLI runs against an empty read-only workspace; token usage is unavailable for those sessions.',
    );
    grokBackend = createGrokBackend(runtime);
    // Grok mutates shared auth state, so its sessions cannot overlap.
    serializedBackends.set(grokBackend, new Semaphore(1, true));
  }

  if (!remoteAcp && (mainCliBackend === KILO_PROVIDER_ID || auxCliBackend === KILO_PROVIDER_ID)) {
    const kiloAuth = backendSelection.kiloAuth;
    if (!kiloAuth) {
      await cleanupCliHomes();
      throw new Error(`Missing auth for ${KILO_PROVIDER_ID} provider.`);
    }
    try {
      assertValidKiloAuth(kiloAuth); // fail fast on a malformed secret
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    // No credential file/home to allocate: KILO_AUTH_CONTENT is env-injected and each
    // session self-manages a temp HOME/XDG for kilo's SQLite data dir.
    log('Kilo CLI auth configured via KILO_AUTH_CONTENT (env-injected; per-session temp HOME).');
    log('Kilo CLI token usage is unavailable; review metadata may omit those sessions.');
    kiloBackend = createAcpBackend(kiloAcpSpec(kiloAuth), workspace, backendToolTelemetry);
  }

  if (mainCliBackend === QODER_PROVIDER_ID || auxCliBackend === QODER_PROVIDER_ID) {
    const qoderToken = backendSelection.qoderToken;
    if (!qoderToken) {
      await cleanupCliHomes();
      throw new Error(`Missing personal access token for ${QODER_PROVIDER_ID} provider.`);
    }
    log(
      'Qoder CLI authenticated via a per-session PAT payload; user/project settings, hooks, MCP, writes, shell, web, and subagents are disabled.',
    );
    qoderBackend = createQoderBackend(workspace, qoderToken, backendToolTelemetry);
  }

  if (mainCliBackend === DIM_PROVIDER_ID || auxCliBackend === DIM_PROVIDER_ID) {
    const dimAuth = backendSelection.dimAuth;
    if (!dimAuth) {
      await cleanupCliHomes();
      throw new Error(`Missing auth for ${DIM_PROVIDER_ID} provider.`);
    }
    let runtime: DimRuntime;
    try {
      const bundle = decodeDimBundle(dimAuth); // fail fast on a malformed secret
      dimHome = mkdtempSync(join(tmpdir(), 'jbot-dim-home-'));
      guardCliHomes();
      runtime = { parent: dimHome, bundle };
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(
      `dim CLI sessions get a per-spawn home under ${dimHome} (its SQLite store cannot be shared).`,
    );
    log('dim reviews run in plan mode with read/glob/grep/exec only; writes and skills are off.');
    dimBackend = createDimBackend(workspace, runtime, backendToolTelemetry);
  }

  if (mainCliBackend === VIBE_PROVIDER_ID || auxCliBackend === VIBE_PROVIDER_ID) {
    let runtime: VibeRuntime;
    try {
      // Each Vibe role runs on its own model's pick; a fallback model takes the main key.
      const keys = new Map<string, string>();
      if (auxCliBackend === VIBE_PROVIDER_ID) keys.set(auxModel, firstVibeKey(auxApiKey));
      if (mainCliBackend === VIBE_PROVIDER_ID) keys.set(model, firstVibeKey(apiKey));
      const fallbackKey = keys.get(model) ?? [...keys.values()][0];
      vibeHome = mkdtempSync(join(tmpdir(), 'jbot-vibe-home-'));
      guardCliHomes();
      runtime = {
        parent: vibeHome,
        apiKeyFor: (role) => vibePicks.get(role)?.current() ?? keys.get(role) ?? fallbackKey,
        rejectKey: (role, key) => vibePicks.get(role)?.reject(key),
      };
    } catch (error) {
      await cleanupCliHomes();
      throw error;
    }
    log(
      'Vibe CLI sessions run with auto-approved bash/read_file in an untrusted checkout (repo AGENTS.md and .vibe config ignored); usage bills the Vibe allowance.',
    );
    vibeBackend = createVibeBackend(workspace, runtime);
  }

  // Both SDK roles on one engine but different providers: the aux provider gets
  // its own entry in that engine's credential map, so it MUST have its own key.
  // Falling back to the main key would hand the main provider's secret to a
  // different vendor's endpoint (and fail auth there anyway).
  const auxNeedsOwnKey =
    auxProviderID !== providerID && ((mainOnDsh && auxOnDsh) || (mainOnOpencode && auxOnOpencode));
  const auxNeedsOpencodeConfig =
    mainOnOpencode &&
    auxOnOpencode &&
    (needsAuxOpencodeConfig(providerID, modelID, auxProviderID, auxModelID) ||
      Boolean(auxModelOptions && Object.keys(auxModelOptions).length > 0) ||
      (verifierNeedsOwnOptions && !verifierOnMainEntry));
  if (auxNeedsOwnKey && !auxApiKey) {
    await cleanupCliHomes();
    throw new Error(`Missing API key for auxiliary provider "${auxProviderID}".`);
  }

  let auxBootError: unknown;
  let dshRuntime: Awaited<ReturnType<typeof startDsh>> | undefined;
  let dshBackend: ReviewBackend | undefined;
  if (backendSelection.dsh && sdkEngine.dshBin) {
    const {
      providerID: dshProviderID,
      modelID: dshModelID,
      apiKey: dshApiKey,
    } = backendSelection.dsh;
    try {
      // Inside the try, as for opencode below: an aux-only dsh fails open on a missing key too.
      if (!dshApiKey) throw new Error(`Missing API key for provider "${dshProviderID}".`);
      log('Starting dsh engine');
      dshRuntime = await startDsh(
        workspace,
        dshProviderID,
        dshModelID,
        dshApiKey,
        log,
        sdkEngine.dshBin,
        {
          modelOptions: mainOnDsh ? options.modelOptions : auxModelOptions,
          auxModelOptions,
          reviewDiff: buildDiffHunksBlockWithMetadata(files, COMPLETE_DIFF_OPTIONS).text,
          toolTelemetry: backendToolTelemetry,
          catalog: sdkEngine.catalog,
          ...(mainOnDsh && auxOnDsh ? { auxKey: auxApiKey || dshApiKey } : {}),
        },
      );
      dshBackend = createDshBackend(dshRuntime.runtime);
    } catch (error) {
      if (mainOnDsh) {
        await cleanupCliHomes();
        throw error;
      }
      // Invariant #3, as for an aux-only opencode boot below.
      auxBootError = error;
      recordCoverage({ session: 'aux-dsh-boot', state: 'failed', error });
      log(
        `Auxiliary dsh backend unavailable; auxiliary sessions are disabled for this run (fail-open): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  void evidence.warm({
    log,
    onStats: (row) => telemetry.recordJevPrefetch(row),
  });
  if (needsOpencode) {
    const { opencodeProviderID, opencodeModelID, opencodeApiKey } = backendSelection;
    try {
      if (!opencodeApiKey) {
        throw new Error(`Missing API key for provider "${opencodeProviderID}".`);
      }
      log('Starting opencode server');
      const serverOptions: StartOpencodeOptions = {
        // When main is not on opencode the root model IS the aux model, so it
        // carries the aux options — and the verifier alias, since
        // verification runs on the aux model.
        modelOptions: mainOnOpencode ? options.modelOptions : auxModelOptions,
        ...((!mainOnOpencode && verifierNeedsOwnOptions) || verifierOnMainEntry
          ? { verificationModelOptions: verifyModelOptions }
          : {}),
        baseURL: mainOnOpencode ? baseURL : options.auxBaseURL,
        promptCache: mainOnOpencode
          ? promptCachePolicy.providerPromptCache
          : promptCachePolicy.auxProviderPromptCache,
        port: options.opencodePort > 0 ? options.opencodePort : undefined,
        scrubEnv: options.scrubSessionEnv !== false,
        proxyEnv: options.opencodeProxyEnv,
        transcriptDir: process.env.JBOT_TRANSCRIPT_DIR?.trim() || undefined,
        verifyFork: process.env.JBOT_VERIFY_FORK === '1',
        onSourceRead: evidence.reuse.handoff
          ? (tool, input) => evidence.observe(tool, input)
          : undefined,
        suppliedContext: (session: string) => packSupplied.get(session),
        reviewerAgent: process.env.JBOT_REVIEWER_AGENT === '1',
        runStats: process.env.JBOT_RUN_STATS === '1',
        explorationExperiment: options.experiment.exploration,
        additionalProviderKeys: auxNeedsOpencodeConfig
          ? [
              {
                providerID: auxProviderID,
                apiKey: auxNeedsOwnKey ? auxApiKey : opencodeApiKey,
                modelID: auxModelID,
                baseURL: auxNeedsOwnKey ? options.auxBaseURL : baseURL,
                promptCache: promptCachePolicy.auxProviderPromptCache,
                ...(auxModelOptions ? { modelOptions: auxModelOptions } : {}),
                ...(verifierNeedsOwnOptions
                  ? { verificationModelOptions: verifyModelOptions }
                  : {}),
              },
            ]
          : undefined,
      };
      const start = (replacement?: string) =>
        startOpencode(
          workspace,
          opencodeProviderID,
          opencodeModelID,
          replacement && opencodeProviderID === 'mistral' ? replacement : opencodeApiKey,
          log,
          replacement
            ? {
                ...serverOptions,
                startupSignal: rotation.signal,
                port: 0,
                additionalProviderKeys: serverOptions.additionalProviderKeys?.map((entry) =>
                  entry.providerID === 'mistral' ? { ...entry, apiKey: replacement } : entry,
                ),
              }
            : serverOptions,
        );
      opencodeRuntime = await start();
      opencodeBackend = createOpencodeBackend(opencodeRuntime, backendToolTelemetry);
      if (nextMistralKey) {
        opencodeBackend = withMistralRetry(
          opencodeBackend,
          nextMistralKey,
          async (key) => {
            const runtime = await start(key);
            if (rotation.signal.aborted) {
              runtime.stop();
              throw new Error('Review stopped during Mistral key rotation.');
            }
            extraServers.push(runtime.stop);
            return createOpencodeBackend(runtime, backendToolTelemetry);
          },
          log,
        );
      }
    } catch (error) {
      if (mainOnOpencode) {
        await dshRuntime
          ?.stop()
          .catch((stopError: unknown) =>
            log(
              `dsh teardown failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`,
            ),
          );
        await cleanupCliHomes();
        throw error;
      }
      // Opencode serves only aux roles here — invariant #3: a broken aux
      // backend must never fail the run. The auxSessionsEnabled gate below
      // keeps every aux session off; main review continues.
      auxBootError = error;
      recordCoverage({ session: 'aux-opencode-boot', state: 'failed', error });
      log(
        `Auxiliary opencode backend unavailable; lens/guideline/addressed/changes-since/verification sessions are disabled for this run (fail-open): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  const cliBackends: Record<CliBackendID, ReviewBackend | undefined> = {
    [DEVIN_PROVIDER_ID]: devinBackend,
    [COMMANDCODE_PROVIDER_ID]: commandCodeBackend,
    [CURSOR_PROVIDER_ID]: cursorBackend,
    [CODEX_PROVIDER_ID]: codexBackend,
    [CLINE_PROVIDER_ID]: clineBackend,
    [GROK_PROVIDER_ID]: grokBackend,
    [KILO_PROVIDER_ID]: kiloBackend,
    [QODER_PROVIDER_ID]: qoderBackend,
    [DIM_PROVIDER_ID]: dimBackend,
    [VIBE_PROVIDER_ID]: vibeBackend,
  };
  // The gateway serves these providers instead of a local CLI; their local
  // construction above is skipped for the same reason.
  if (remoteAcp) {
    for (const agent of ACP_GATEWAY_PROVIDERS) {
      cliBackends[agent] = createRemoteAcpBackend({ ...remoteAcp, agent });
    }
  }
  const mainBaseBackend = mainCliBackend
    ? requireCliBackend(cliBackends, mainCliBackend)
    : mainOnDsh
      ? requireSdkBackend(dshBackend, 'dsh', 'main')
      : mainOnPoolside
        ? requireSdkBackend(mainPoolsideBackend, 'poolside', 'main')
        : requireSdkBackend(opencodeBackend, 'opencode', 'main');
  const auxBaseBackend = auxCliBackend
    ? requireCliBackend(cliBackends, auxCliBackend)
    : auxOnPoolside
      ? requireSdkBackend(auxPoolsideBackend, 'poolside', 'aux')
      : auxBootError
        ? // Fail-open stand-in only: auxSessionsEnabled keeps it undispatched.
          mainBaseBackend
        : auxOnDsh
          ? requireSdkBackend(dshBackend, 'dsh', 'aux')
          : requireSdkBackend(opencodeBackend, 'opencode', 'aux');
  const mainPromptBudget = reviewPromptBudget(
    mainBaseBackend.name,
    (mainBaseBackend.name === 'opencode'
      ? opencodeRuntime?.modelLimits[`${providerID}/${modelID}`]
      : mainBaseBackend.name === 'dsh'
        ? sdkEngine.catalog?.[providerID]?.[modelID]
        : undefined) ??
      (isClineProvider(providerID) ? CLINE_MODEL_LIMITS[modelID] : undefined) ??
      (providerID === COMMANDCODE_PROVIDER_ID
        ? COMMANDCODE_MODEL_LIMITS[modelID.toLowerCase()]
        : undefined) ??
      (providerID === VIBE_PROVIDER_ID ? VIBE_MODEL_LIMITS[modelID] : undefined),
  );
  const auxModelBudget = reviewPromptBudget(
    auxBaseBackend.name,
    (auxBaseBackend.name === 'opencode'
      ? opencodeRuntime?.modelLimits[`${auxProviderID}/${auxModelID}`]
      : auxBaseBackend.name === 'dsh'
        ? sdkEngine.catalog?.[auxProviderID]?.[auxModelID]
        : undefined) ??
      (isClineProvider(auxProviderID) ? CLINE_MODEL_LIMITS[auxModelID] : undefined) ??
      (auxProviderID === COMMANDCODE_PROVIDER_ID
        ? COMMANDCODE_MODEL_LIMITS[auxModelID.toLowerCase()]
        : undefined) ??
      (auxProviderID === VIBE_PROVIDER_ID ? VIBE_MODEL_LIMITS[auxModelID] : undefined),
  );
  const mainCanReadWorkspace =
    mainBaseBackend.canReadWorkspace ?? !mainRequiresCompleteEmbeddedDiff;
  const auxCanReadWorkspace = auxBaseBackend.canReadWorkspace ?? !auxRequiresCompleteEmbeddedDiff;
  const limitBackend = (
    base: ReviewBackend,
    role: 'main' | 'aux',
    roleProviderID: string,
    canReadWorkspace: boolean,
    budget: ReviewPromptBudget,
  ) =>
    budgetReviewBackend(
      limitReviewBackendSessions(
        { ...base, canReadWorkspace },
        role,
        sessionSlots,
        providerLimiters.forProvider(roleProviderID) ?? serializedBackends.get(base),
        sessionTelemetry,
      ),
      budget,
    );
  const mainBackend = limitBackend(
    mainBaseBackend,
    'main',
    providerID,
    mainCanReadWorkspace,
    mainPromptBudget,
  );
  const auxRoleBackend = limitBackend(
    auxBaseBackend,
    'aux',
    auxProviderID,
    auxCanReadWorkspace,
    auxModelBudget,
  );
  // Aux prompts are built for the aux backend's tools, so only a main model
  // that reads them the same way can take its sessions over.
  const auxFallbackReady =
    options.modelPool.length > 1 &&
    auxModel !== model &&
    mainBaseBackend.name === auxBaseBackend.name &&
    mainCanReadWorkspace === auxCanReadWorkspace &&
    modelSupportsAgenticTools(providerID, modelID) ===
      modelSupportsAgenticTools(auxProviderID, auxModelID);
  const auxPromptBudget = auxiliaryPlanBudget(auxModelBudget, mainPromptBudget, auxFallbackReady);
  const auxBackend = auxFallbackReady
    ? withModelFallback(
        auxRoleBackend,
        auxModel,
        {
          backend: limitBackend(
            mainBaseBackend,
            'aux',
            providerID,
            mainCanReadWorkspace,
            mainPromptBudget,
          ),
          model,
          options: (modelOptions) =>
            supportedModelOptions(providerID, modelID, modelOptions, 'down'),
        },
        (rejection) => {
          const fallback: ModelFallback = { ...rejection, role: 'auxiliary', to: model };
          log(formatModelFallback(fallback));
          params.fallbackState?.rejections.push(rejection);
          params.fallbackState?.fallbacks.push(fallback);
          telemetry.recordModelFallback(fallback);
        },
      )
    : auxRoleBackend;
  const auxSessionsEnabled = !auxBootError && !auxGatewayPreflightError;
  const verificationEnabled = options.verifyFindings && auxSessionsEnabled;
  const jevKey = process.env.TYPESAFE_API_KEY?.trim();
  const jevShadowEnabled = process.env.JBOT_JEV_VERIFIER_SHADOW === 'true';
  const jevShadow = jevShadowEnabled && jevKey ? new JevVerifierShadow(jevKey, log) : undefined;
  if (jevShadowEnabled && !jevKey)
    log('Jev verifier shadow disabled: TYPESAFE_API_KEY is missing.');

  const finderTimeoutMs = computeFinderTimeoutMs(options.timeBudgetMinutes, verificationEnabled);
  if (finderTimeoutMs) {
    log(
      `Time budget ${options.timeBudgetMinutes}m: finder sessions capped at ${Math.round(finderTimeoutMs / 1000)}s.`,
    );
  }
  // Which engine each model ran on, for the review footer (main wins on
  // collision — same model ⇒ same engine anyway).
  const engineByModel: Record<string, string> = {
    [auxModel]: auxBackend.name,
    [model]: mainBackend.name,
  };
  // Best-effort teardown: stop() runs inside a finally, so it must never throw
  // (that would mask the real error and skip cleanupCliHomes). Each cleanup is
  // independent — a fault in one neither strands the other's temp dir nor hides
  // its error.
  const stop = () => {
    rotation.abort();
    for (const close of [opencodeRuntime?.stop, ...extraServers]) {
      try {
        close?.();
      } catch (error) {
        log(`opencode teardown failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
  teardownPending = true;
  try {
    const reviewedHead = findLatestReviewedHead(allPriorReviewComments.filter(isJbotReviewBody));
    // A reviewed-head marker does not prove that any prior auxiliary pass completed.
    let guidelineCandidate = effectiveGuidelinePass && auxSessionsEnabled;
    // Matched before any guideline prompt is built: a timed-out run leaves every rule to the pass.
    const ruleCheckHits = ruleChecks && runRuleChecks(ruleChecks.checks, files);
    if (ruleChecks && !ruleCheckHits)
      log('Rule checks skipped: matching exceeded its time budget.');
    const enforcedRules =
      (ruleCheckHits && ruleChecks?.checks.filter((check) => check.mode === 'enforce')) ?? [];
    const complianceGuidelines = withEnforcedRuleChecks(
      rankedGuidelines || !followupGuidelines ? guidelines : formatGuidelines(followupGuidelines),
      enforcedRules,
    );
    let candidateLensKeys = selectLensKeys(
      auxSessionsEnabled ? effectiveReviewPasses : 1,
      changedFiles,
      changeShape,
    );
    const auxiliarySessions = [
      ...candidateLensKeys.map((key) => `review-${key}`),
      ...(guidelineCandidate && guidelines && !options.guidelineSweep
        ? ['guideline-compliance']
        : []),
    ];
    // PR text, the jbot build (so a stock preset, not flags a release adds) and the pool's
    // per-head draw stay out: bots edit PR descriptions after pushes, releases ship daily,
    // and each head draws its own member. Customized experiments hash every flag.
    const auxPolicy = {
      ...auxiliaryModelPolicy(options, { model, auxModel, baseURL, auxBackend: auxBackend.name }),
      context: options.enhancedContext,
      experiment: isDeepStrictEqual(
        options.experiment,
        reviewExperiment({ JBOT_REVIEW_EXPERIMENT: options.experiment.preset }),
      )
        ? options.experiment.preset
        : options.experiment,
      jointGuidelineLens: GUIDELINE_REVIEW_LENS,
    };
    const complianceReportTool = reportsFindings(auxBackend.name, auxModel);
    const policyFor = (session: string) =>
      auxiliaryPolicy({
        ...auxPolicy,
        prompt:
          session === 'guideline-compliance'
            ? // How findings come back follows the aux draw, which a pool varies per head; the rules
              // audited do not, and an unpooled run hashes the draw itself.
              assembleGuidelineCompliancePrompt('', '', false)
            : assembleReviewPrompt(
                '',
                '',
                REVIEW_LENSES[session.slice(7)],
                options.evidenceQuotes,
                options.embeddedFirstPrompt,
                {
                  toolsAvailable: auxBackend.canReadWorkspace,
                  contextFirst: options.sharedPrefixPrompt,
                },
              ),
      });
    const adaptiveReuse =
      options.experiment.preset === 'adaptive' && options.dynamicFanout && !localDiff;
    const auxiliaryDecisions =
      adaptiveReuse || reviewScope.mode === 'incremental'
        ? await planAuxiliaryReuse({
            workspace,
            base: baseSha,
            head: headSha,
            reviewedHead,
            policyFor,
            minSeverity: options.minSeverity,
            sessions: adaptiveReuse
              ? auxiliarySessions
              : auxiliarySessions.filter((session) => session === 'guideline-compliance'),
            priorBodies: localDiff?.priorReview
              ? [localDiff.priorReview]
              : priorJbotReviewGroups.map((review) => review.body),
            ...(followupGuidelines && reviewScope.baseline
              ? {
                  guidelineFollowup: {
                    baseline: reviewScope.baseline,
                    coveredByMain: canCheckGlobalGuidelinesInMain(followupGuidelines),
                  },
                }
              : {}),
            rulesChangedSince,
          })
        : [];
    const reusedAux = new Map(
      auxiliaryDecisions.flatMap((decision) =>
        decision.baseline ? [[decision.session, decision.baseline] as const] : [],
      ),
    );
    for (const decision of auxiliaryDecisions) {
      log(
        `Auxiliary scheduling: ${JSON.stringify({
          session: decision.session,
          action: decision.baseline ? 'reuse' : 'run',
          reason: decision.reason,
          ...(decision.baseline ? { reviewedHead: decision.baseline.head } : {}),
        })}`,
      );
      if (decision.baseline)
        recordCoverage({
          session: decision.session,
          state: 'reused',
          reusedFrom: decision.baseline.head,
        });
    }
    candidateLensKeys = candidateLensKeys.filter((key) => !reusedAux.has(`review-${key}`));
    guidelineCandidate &&= !reusedAux.has('guideline-compliance');
    const toolLessAux = toolLessAuxiliary(
      options.experiment,
      auxBackend.name,
      modelSupportsAgenticTools(auxProviderID, auxModelID),
    );
    const sweepGuidelines =
      options.guidelineSweep && mainBackend.supportsGuidelineSweep
        ? withEnforcedRuleChecks(guidelines, enforcedRules)
        : undefined;
    if (sweepGuidelines)
      log(
        'Guideline checking will continue in each main review session; verification remains separate.',
      );
    // Compliance rides the first lens when one runs with tools.
    const complianceInLens = candidateLensKeys.length > 0 && !toolLessAux;
    const complianceDecided = auxiliaryDecisions.some(
      (decision) => decision.session === 'guideline-compliance',
    );
    // A recheck applies only the rule text its prompt delivers, so changes to other documents
    // leave the earlier audit of unchanged edits standing.
    const complianceRules = complianceRuleSources(
      rules,
      deliveredGuidelinePaths(
        complianceGuidelines,
        applicable.docs.map((doc) => doc.label),
      ),
      [...GUIDELINE_CONTROL_FILES, RULE_CHECKS_PATH],
    );
    // Compliance folded into main review (sweep) or a lens (joint) keeps its full scope.
    // Explicit reruns re-attest every file.
    const complianceRecheck =
      !complianceDecided &&
      guidelineCandidate &&
      complianceGuidelines &&
      !localDiff &&
      options.skipUnchanged &&
      headSha &&
      baseSha &&
      reviewScope.mode === 'full' &&
      !sweepGuidelines &&
      !complianceInLens
        ? await planComplianceRecheck({
            priorBody: priorJbotReviewGroups.at(-1)?.body ?? '',
            policy: policyFor('guideline-compliance'),
            minSeverity: options.minSeverity,
            head: headSha,
            files,
            audited: (base, head) => compareCommitFiles(octokit, owner, repo, base, head),
            // A change outside the prompt can still reshuffle what the ranked prompt delivers.
            rulesChangedSince: async (reviewed) =>
              (await rulesChangedSince(reviewed)) &&
              ((await ruleDocsChanged(workspace, complianceRules, reviewed, headSha)) ||
                (await guidanceChangedSince(
                  workspace,
                  baseSha,
                  reviewed,
                  guidelineFiles,
                  (found) => withoutBudgetNote(formatRuleText(found)),
                  withoutBudgetNote(guidelines),
                ))),
          })
        : undefined;
    const recheckFiles = complianceRecheck?.files;
    const auditedHead = complianceRecheck?.baseline?.head;
    const complianceScope = complianceRecheck && {
      reason: complianceRecheck.reason,
      files: recheckFiles?.length ?? files.length,
      totalFiles: files.length,
      ...(auditedHead ? { reviewedHead: auditedHead } : {}),
      ...(recheckFiles && auditedHead && (await rulesChangedSince(auditedHead))
        ? { rulesChangedOutsidePrompt: true }
        : {}),
    };
    if (!complianceDecided)
      log(
        `Auxiliary scheduling: ${JSON.stringify({
          session: 'guideline-compliance',
          action:
            recheckFiles?.length === 0
              ? 'reuse'
              : guidelineCandidate && complianceGuidelines
                ? 'run'
                : 'skip',
          reason: !guidelineCandidate
            ? 'disabled-or-fanout'
            : !complianceGuidelines
              ? 'no-guidelines'
              : 'full-review',
          ...complianceScope,
        })}`,
      );
    if (recheckFiles?.length === 0 && auditedHead && headSha && baseSha) {
      reusedAux.set('guideline-compliance', {
        session: 'guideline-compliance',
        head: headSha,
        base: baseSha,
        policy: policyFor('guideline-compliance'),
        minSeverity: options.minSeverity,
      });
      recordCoverage({
        session: 'guideline-compliance',
        state: 'reused',
        reusedFrom: auditedHead,
      });
      guidelineCandidate = false;
    }
    // Cline and other checkout-blind verifiers cannot open the code a finding depends on.
    const auxCheckoutBlind = !(auxBackend.canReadWorkspace ?? !auxRequiresCompleteEmbeddedDiff);
    const guidelineSelection = {
      discovered: discoveredGuidelines,
      forFiles: changedFiles,
      complianceRuns: guidelineCandidate || reusedAux.has('guideline-compliance'),
      mainCanReadWorkspace: mainBackend.canReadWorkspace ?? !mainRequiresCompleteEmbeddedDiff,
      widen: options.guidelineWiden,
      full: guidelines,
      contextPack: options.experiment.contextPack,
      ...(baseSha ? { baseRevision: baseSha } : {}),
    };
    const guidelinesInMain = auxiliaryDecisions.some(
      (decision) => decision.reason === 'global-guidelines-in-main',
    );
    const guidelinesForPrompt = guidelinesInMain
      ? complianceGuidelines
      : selectFinderGuidelineText(guidelineSelection);

    // Keep room for a useful diff page; the planner checks the final assembled prompt.
    const trimBudget = options.contextTrim
      ? ASSEMBLED_CONTEXT_WARN_BYTES -
        Buffer.byteLength(guidelinesForPrompt, 'utf8') -
        Buffer.byteLength(UNTRUSTED_PR_CONTENT_NOTE, 'utf8') -
        // The notice at its widest, so the reserve holds whatever gets dropped.
        Buffer.byteLength(
          buildContextTrimNotice(supplementaryBlocks.map((block) => block.name)),
          'utf8',
        ) -
        Buffer.byteLength(baseCoreContext, 'utf8') -
        24 * 1024
      : Infinity;
    const { kept, dropped } = trimContextBlocks(supplementaryBlocks, trimBudget);
    if (dropped.length > 0) log(`Context trim dropped: ${dropped.join(', ')}`);
    const trimmedCoreContext =
      dropped.length === 0
        ? coreContext
        : joinContext(
            UNTRUSTED_PR_CONTENT_NOTE,
            baseCoreContext,
            ...kept.map((block) => block.text),
            buildContextTrimNotice(dropped),
          );

    // The pack's import-linked callers stand in for the usage list; compliance pages keep it.
    const usageBlock = options.experiment.contextPack
      ? kept.find((block) => block.name === SUPPLEMENTARY_BLOCK_NAMES.blastRadius)
      : undefined;
    const pageCores = compactReviewPageContexts({
      core: trimmedCoreContext,
      mainCore:
        usageBlock &&
        joinContext(
          UNTRUSTED_PR_CONTENT_NOTE,
          baseCoreContext,
          ...kept.map((block) => (block === usageBlock ? explorationEvidence : block.text)),
          buildContextTrimNotice(dropped),
        ),
      scope: buildReviewScopeContext(
        { pullTitle, pullBody, changedFiles, diffScope, ...linkedIssueContext },
        false,
      ),
      summary: summaryScopeBlock,
      focus: reviewFocusBlock,
      usage: blastRadiusBlock,
      exploration: explorationEvidence,
    });
    const standaloneCompliance =
      guidelineCandidate && Boolean(complianceGuidelines) && !sweepGuidelines && !complianceInLens;
    const rulesOnly = rulesOnlyTestFiles(files, {
      enabled: options.rulesOnlyTests,
      autoApprove: options.autoApprove,
      standaloneCompliance,
    });
    const rulesOnlyFiles = files.filter((file) => rulesOnly.has(file.filename));
    const rulesOnlyBytes = rulesOnlyFiles.reduce(
      (sum, file) => sum + Buffer.byteLength(file.patch ?? ''),
      0,
    );
    const rulesOnlyContext = buildRulesOnlyTestsContext([...rulesOnly]);
    if (rulesOnly.size)
      log(
        `Rules-only tests: ${rulesOnly.size} file(s), ${rulesOnlyBytes} patch bytes; the guideline pass covers them: ${formatFileList([...rulesOnly])}.`,
      );
    const fullCoreContext = joinContext(pageCores.full, incrementalContext);
    const mainCoreContext = joinContext(pageCores.main, incrementalContext, rulesOnlyContext);
    if (pageCores.compacted)
      log(
        `Finder context: ${Buffer.byteLength(trimmedCoreContext)} → ${Buffer.byteLength(mainCoreContext)} bytes per page; metadata omitted, mandatory diff unchanged.`,
      );

    const shards = shardFilesForReview(
      files.filter((file) => !rulesOnly.has(file.filename)),
      { requestedShards: options.reviewShards },
    );
    const recheck = new Set(recheckFiles);
    const complianceShards = recheck.size
      ? shardFilesForReview(
          files.filter((file) => recheck.has(file.filename)),
          { requestedShards: options.reviewShards },
        )
      : rulesOnly.size
        ? shardFilesForReview(files, { requestedShards: options.reviewShards })
        : shards;
    const buildPagePack = async (plan: ShardPlan, budgetBytes: number, signal: AbortSignal) =>
      buildContextPack(
        planPageFiles(plan.units ?? []),
        fullReviewFiles,
        await evidence.packProvider(signal),
        budgetBytes,
      );

    const verifierContextForTargets = (targets: Finding[]) => {
      const fits = measureReviewPrompt(
        assembleFindingVerificationPrompt(
          verifierPrContext,
          markPrStatementFindings(targets, (target) => verificationContextFor(target).rules),
          false,
          options.experiment.verificationProof,
        ),
        auxPromptBudget,
        REVIEW_EVIDENCE_BYTES,
      ).fits;
      return fits && diffHunks.truncatedFiles.length === 0 && diffHunks.omittedFiles.length === 0
        ? verifierPrContext
        : targetedVerifierContext(
            targetPlans,
            targets,
            joinContext(verifierSeverityRules, UNTRUSTED_PR_CONTENT_NOTE, ...lensContextBlocks),
          );
    };
    const mainPromptRenderer = (contextPack?: boolean) => (context: string) =>
      assembleReviewPrompt(
        context,
        guidelinesForPrompt,
        '',
        options.evidenceQuotes,
        options.embeddedFirstPrompt,
        {
          toolsAvailable: guidelineSelection.mainCanReadWorkspace,
          contextFirst: options.sharedPrefixPrompt,
          contextPack,
          reportTool: reportsFindings(mainBackend.name, model),
        },
      );
    const renderMainPrompt = mainPromptRenderer();
    // Only a usage list that mainCore swapped out comes back, on pages the pack cannot serve.
    const usageTrailer = usageBlock ? blastRadiusBlock : '';
    log(
      `Main prompt budget: ${JSON.stringify(mainPromptBudget)}; input tokens conservatively bounded by UTF-8 bytes.`,
    );
    const shardPlans = buildShardPlans({
      coreContext: mainCoreContext,
      shards,
      renderPrompt: renderMainPrompt,
      budget: mainPromptBudget,
      evidenceReserveBytes:
        REVIEW_EVIDENCE_BYTES + (usageTrailer ? Buffer.byteLength(usageTrailer) + 2 : 0),
      embeddedFirstPrompt: options.embeddedFirstPrompt,
      diffFirst: options.sharedPrefixPrompt,
      numberedDiff: options.experiment.contextPack,
      batchDiffScope:
        options.experiment.exploration.batchDiffRecovery &&
        guidelineSelection.mainCanReadWorkspace &&
        mainBackend.name !== 'commandcode'
          ? diffScope
          : undefined,
    });
    // Verification and the addressed check still need hunks that sit on no main page.
    const offPage = offPageFiles(
      fullReviewFiles,
      new Set(files.map((file) => file.filename)),
      rulesOnly,
      openThreadPaths,
    );
    const targetPlans = [...shardPlans, { units: offPage.flatMap(diffUnits) }];

    if (options.experiment.contextPack) {
      const packs = await addContextPack({
        plans: shardPlans,
        build: buildPagePack,
        renderPrompt: mainPromptRenderer(true),
        budget: mainPromptBudget,
        log,
      });
      await addReviewEvidence(
        shardPlans.filter((plan) => !plan.contextPack),
        evidence,
        renderMainPrompt,
        mainPromptBudget,
        log,
        usageTrailer,
      );
      for (const [index, { row, supplied, text }] of packs.entries()) {
        if (supplied)
          for (const label of [row.session, `${row.session}-retry`])
            packSupplied.set(label, supplied);
        if (text)
          for (const file of shardPlans[index].assignedFiles)
            verifierPacks.set(file, [...(verifierPacks.get(file) ?? []), text]);
        telemetry.recordContextPack(row);
      }
    } else await addReviewEvidence(shardPlans, evidence, renderMainPrompt, mainPromptBudget, log);

    if (telemetry.enabled) {
      // Vibe's aux sessions run at the model's default, never at the main options.
      const sharedOptions =
        auxCliBackend === VIBE_PROVIDER_ID
          ? defaultModelOptions(auxProviderID, auxModelID)
          : options.modelOptions;
      const auxEffortOptions = auxOnPoolside
        ? undefined
        : supportedModelOptions(auxProviderID, auxModelID, auxModelOptions ?? sharedOptions);
      const auxiliary = roleTelemetry(
        auxSessionsEnabled ? auxBackend : undefined,
        auxModel,
        effectiveReasoningEffort(
          auxBackend.name,
          auxModel,
          auxEffortOptions,
          commandCodeEffortContext,
        ),
      );
      telemetry.recordExecution({
        reviewScope: scopeStats,
        ...(complianceScope ? { complianceScope } : {}),
        ...(rulesOnly.size
          ? { rulesOnlyTests: { files: rulesOnly.size, patchBytes: rulesOnlyBytes } }
          : {}),
        reviewPasses: effectiveReviewPasses,
        reviewShards: shardPlans.length,
        lensKeys: candidateLensKeys,
        guidelinePass: guidelineCandidate,
        auxSessionsEnabled,
        maxConcurrentSessions: sessionCap,
        providerConcurrency: providerLimiters.configured,
        serializedBackends: [...serializedBackends.keys()].map((backend) => backend.name),
        roles: {
          main: roleTelemetry(mainBackend, model, mainReasoningEffort),
          auxiliary,
          verification: roleTelemetry(
            auxSessionsEnabled ? auxBackend : undefined,
            auxModel,
            effectiveReasoningEffort(
              auxBackend.name,
              auxModel,
              auxOnPoolside ? undefined : (verifierSessionOptions ?? auxEffortOptions),
              commandCodeEffortContext,
              verifierSessionOptions,
            ),
          ),
        },
      });
    }

    for (const plan of shardPlans) {
      log(
        `Diff input (${plan.label}): ${JSON.stringify(plan.diffCoverage)}; requiresCompleteDiff=${mainRequiresCompleteEmbeddedDiff}.`,
      );
    }

    // Opt-in via an operator-configured directory, NEVER a path inside the
    // reviewed checkout: the workspace is the PR author's tree, so a cache
    // read from it would let a PR commit a forged "clean" result for its own
    // shard and skip review entirely — resolveShardCacheDir enforces that
    // even for a misconfigured path. Local mode also has no headSha (the
    // right side is a worktree), so exact content-addressing is off there.
    // Fingerprints hash the shard's full prompt payload.
    const shardCacheDir =
      headSha && options.shardCachePath
        ? resolveShardCacheDir(options.shardCachePath, workspace)
        : undefined;
    if (headSha && options.shardCachePath && !shardCacheDir) {
      log(
        'Shard cache disabled: the configured directory resolves inside the reviewed checkout (forgeable).',
      );
    }
    const shardCache =
      shardCacheDir && headSha
        ? {
            dir: shardCacheDir,
            headSha,
            // Provider-call config changes output without changing the prompt;
            // a re-run under different options or endpoint must never hit the
            // old entry.
            config: JSON.stringify({
              engine: mainBackend.name,
              explorationExperiment: options.experiment.exploration,
              modelOptions: mainReviewOptions,
              baseURL,
              ...(options.embeddedFirstPrompt ? { embeddedFirstPrompt: true } : {}),
              ...(options.sharedPrefixPrompt ? { sharedPrefixPrompt: true } : {}),
            }),
          }
        : undefined;

    log(
      formatContextBudget([
        { name: 'guidelines', text: guidelinesForPrompt },
        { name: 'core', text: mainCoreContext },
      ]),
    );
    log(`Running review (${shardPlans.length} shard(s))`);
    contextAssemblyDone();
    const mainExecutionDone = phases.start({
      phase: 'main-execution',
      scope: 'run',
      backend: mainBackend.name,
      ...(telemetry.enabled
        ? { inputBytes: shardPlans.reduce((sum, plan) => sum + (plan.promptBytes ?? 0), 0) }
        : {}),
    });
    // Submit every main shard before auxiliary work. Priority ordering also
    // keeps a later main-shard retry ahead of queued auxiliary sessions.
    const mainReview = runShardedReview({
      backend: mainBackend,
      model,
      // Vibe has no configured main entry to inherit, so it always takes the options here.
      modelOptions:
        mainCliBackend === VIBE_PROVIDER_ID || mainReviewOptions !== options.modelOptions
          ? mainReviewOptions
          : undefined,
      guidelinesForPrompt,
      shardPlans,
      // Main findings on rules-only files are kept, like incremental mode's earlier PR files.
      changedFiles: changedFiles.filter((path) => !rulesOnly.has(path)),
      timeoutMs: finderTimeoutMs,
      deadlineAt: computeRunDeadline(options.timeBudgetMinutes, runStartedAt, verificationEnabled),
      evidenceQuotes: options.evidenceQuotes,
      embeddedFirstPrompt: options.embeddedFirstPrompt,
      contextFirst: options.sharedPrefixPrompt,
      // Local mode has no PR to go stale; GitHub runs re-check before a retry
      // of a long attempt. Fetch failures fail open inside runShardedReview.
      ...(!localDiff && headSha
        ? {
            staleCheck: async () => {
              const fresh = await getPullFreshness(octokit, owner, repo, pullNumber);
              const staleReason = classifyReviewStaleness(fresh, headSha);
              return staleReason ? new StaleReviewError(staleReason) : undefined;
            },
          }
        : {}),
      log,
      onTokenUsage: recordTokenUsage,
      onCoverage: recordCoverage,
      cache: shardCache,
      sweepGuidelines,
    });

    // Only a single-shard main without a context pack leads with the diff, so only
    // then does a lens on the same model gain from waiting for main's prefill.
    const lensSharesMainPrefix =
      auxModel === model && shardPlans.length <= 1 && !shardPlans[0]?.contextPack;
    const jointGuidelines =
      guidelineCandidate && !sweepGuidelines && complianceInLens ? complianceGuidelines : '';
    const preparingFinders = new Set([
      ...candidateLensKeys.map((key) => `review-${key}`),
      ...(standaloneCompliance ? ['guideline-compliance'] : []),
    ]);
    let releaseBookkeeping!: () => void;
    const bookkeepingReady = new Promise<void>((resolve) => {
      releaseBookkeeping = resolve;
    });
    // A tool-less lens page is one turn, so it queues before compliance's tool loops take every aux slot.
    const lensesQueuing = new Set(
      toolLessAux ? candidateLensKeys.map((key) => `review-${key}`) : [],
    );
    let releaseCompliance!: () => void;
    const lensesQueued = new Promise<void>((resolve) => {
      releaseCompliance = resolve;
    });
    const finderQueued = (session: string) => {
      preparingFinders.delete(session);
      lensesQueuing.delete(session);
      if (lensesQueuing.size === 0) releaseCompliance();
      if (preparingFinders.size === 0) releaseBookkeeping();
    };
    if (lensesQueuing.size === 0) releaseCompliance();
    if (preparingFinders.size === 0) releaseBookkeeping();
    const addressedPriorCheck = trackAux(
      'addressed-prior-comments',
      bookkeepingReady.then(() =>
        auxiliaryStopped || abandonedAuxLabels.has('addressed-prior-comments')
          ? []
          : startAddressedPriorCommentsCheck({
              backend: auxBackend,
              model: auxModel,
              prContext:
                auxSessionsEnabled && priorJbotThreads.length > 0
                  ? buildAddressedPriorCommentsContext({
                      diffScope: formatDiffScope(diffScope),
                      commits: addressedCommits,
                      threads: priorJbotThreadBlock,
                      diff: targetedDiff(
                        targetPlans,
                        priorJbotThreads.map((thread) => ({
                          path: thread.path,
                          line: thread.line ?? 0,
                          body: thread.body,
                        })),
                      ),
                    })
                  : '',
              priorJbotThreads: auxSessionsEnabled ? priorJbotThreads : [],
              timeoutMs: finderTimeoutMs,
              log,
              onTokenUsage: recordTokenUsage,
              onCoverage: recordCoverage,
            }),
      ),
    );

    const lensGuidelines = selectFinderGuidelineText({
      ...guidelineSelection,
      mainCanReadWorkspace: auxBackend.canReadWorkspace ?? !auxRequiresCompleteEmbeddedDiff,
      lens: true,
    });
    const prepareAuxPlans = async (
      lens?: string,
      lensRules = lensGuidelines,
      session = 'guideline-compliance',
    ) => {
      const render = (context: string, rules = lens ? lensRules : complianceGuidelines) =>
        lens
          ? assembleReviewPrompt(
              context,
              rules,
              lens,
              options.evidenceQuotes,
              options.embeddedFirstPrompt,
              {
                toolsAvailable: auxBackend.canReadWorkspace && !toolLessAux,
                contextFirst: options.sharedPrefixPrompt,
              },
            )
          : assembleGuidelineCompliancePrompt(context, rules, complianceReportTool);
      const packPages = options.experiment.contextPack && (!lens || toolLessAux);
      // The pack's callers replace the usage list; pages it cannot serve get it back as a trailer.
      const usageTrailer = lens && packPages ? blastRadiusBlock : '';
      const plans = buildAuxiliaryPlans({
        coreContext: lens
          ? joinContext(
              UNTRUSTED_PR_CONTENT_NOTE,
              ...lensContextBlocks.filter((block) => block !== usageTrailer),
              rulesOnlyContext,
            )
          : joinContext(
              fullCoreContext,
              packPages ? COMPLIANCE_PACK_NOTE : '',
              recheckFiles?.length ? COMPLIANCE_RECHECK_NOTE : '',
            ),
        shards: lens ? shards : complianceShards,
        budget: auxPromptBudget,
        renderPrompt: render,
        guidelines: lens ? lensRules : complianceGuidelines,
        guidelineLabels: (followupGuidelines ?? discoveredGuidelines).docs.map((doc) => doc.label),
        evidenceReserveBytes:
          REVIEW_EVIDENCE_BYTES + (usageTrailer ? Buffer.byteLength(usageTrailer) + 2 : 0),
        embeddedFirstPrompt: packPages,
        numberedDiff: packPages,
      });
      const packs = packPages
        ? await addContextPack({
            plans,
            build: buildPagePack,
            renderPrompt: render,
            budget: auxPromptBudget,
            log,
          })
        : [];
      await addReviewEvidence(
        plans.filter((plan) => !plan.contextPack),
        evidence,
        render,
        auxPromptBudget,
        log,
        usageTrailer,
      );
      const ordered = prioritizeAuxiliaryPlans(plans);
      // Label pack rows the way the pages' sessions are labelled, after risk ordering.
      for (const [index, { row }] of packs.entries()) {
        const page = ordered.indexOf(plans[index]) + 1;
        telemetry.recordContextPack({
          ...row,
          session: ordered.length > 1 ? `${session}-page-${page}` : session,
        });
      }
      const supplied = packs.flatMap((pack) => (pack.supplied ? [pack.supplied] : []));
      if (supplied.length) packSupplied.set(session, mergeSuppliedContexts(supplied));
      return ordered;
    };

    const changesSinceLastReview = trackAux(
      'changes-since-last-review',
      bookkeepingReady.then(() =>
        startChangesSinceLastReviewSummary({
          backend: auxBackend,
          model: auxModel,
          workspace,
          embedDiff: auxOnDsh || auxRequiresCompleteEmbeddedDiff,
          // Summarize re-reviews even when finder prompts exclude prior comments.
          reviewedHead,
          headSha,
          baseSha,
          enabled:
            shouldSummarizeChangesSinceLastReview(allPriorReviewComments, headSha) &&
            auxSessionsEnabled,
          isAbandoned: () =>
            auxiliaryStopped || abandonedAuxLabels.has('changes-since-last-review'),
          timeoutMs: finderTimeoutMs,
          log,
          onTokenUsage: recordTokenUsage,
          onCoverage: recordCoverage,
        }),
      ),
    );

    if (jointGuidelines)
      log(`Guideline compliance shares review-${candidateLensKeys[0]} pages and evidence.`);
    // Lens passes run on the aux model (recall supplement, not the deep pass).
    const lensPasses = startLensPasses({
      backend: auxBackend,
      model: auxModel,
      lensPrContext,
      plans: prepareAuxPlans,
      toolLess: toolLessAux,
      onQueued: finderQueued,
      guidelinesForPrompt: lensGuidelines,
      guidelineCompliance: jointGuidelines,
      lensKeys: candidateLensKeys,
      timeoutMs: finderTimeoutMs,
      deadlineAt: computeRunDeadline(options.timeBudgetMinutes, runStartedAt, verificationEnabled),
      evidenceQuotes: options.evidenceQuotes,
      embeddedFirstPrompt: options.embeddedFirstPrompt,
      contextFirst: options.sharedPrefixPrompt,
      launchDelayMs: options.sharedPrefixPrompt
        ? (index) => sharedPrefixLaunchDelayMs(index, lensSharesMainPrefix)
        : undefined,
      isAbandoned: (label) => abandonedAuxLabels.has(label),
      log,
      onTokenUsage: recordTokenUsage,
      onCoverage: recordCoverage,
      onFindings: collectAuxFindings,
    }).map((promise, index) => trackAux(`review-${candidateLensKeys[index]}`, promise));

    const guidelineComplianceCheck = trackAux(
      'guideline-compliance',
      reusedAux.has('guideline-compliance')
        ? Promise.resolve([])
        : jointGuidelines
          ? lensPasses[0].promise.then(() => [])
          : lensesQueued.then(() =>
              startGuidelineComplianceCheck({
                backend: auxBackend,
                model: auxModel,
                prContext: coreContext,
                plans: () => prepareAuxPlans(),
                diffFiles: changedFiles,
                onQueued: finderQueued,
                guidelinesForPrompt: complianceGuidelines,
                hasGuidelines: Boolean(complianceGuidelines),
                enabled: guidelineCandidate && !sweepGuidelines,
                modelOptions: complianceSessionOptions,
                timeoutMs: finderTimeoutMs,
                log,
                onTokenUsage: recordTokenUsage,
                onCoverage: recordCoverage,
                onFindings: (findings) => collectAuxFindings('guideline-compliance', findings),
              }),
            ),
    );

    const diffLines = {
      addable,
      unchanged: unchangedLines(patchByPath),
      stacked: Boolean(baseRef && defaultBranch && baseRef !== defaultBranch),
      hasHeadSha: !!headSha,
    };
    let addressedSoFar: AddressedPriorComment[] = [];
    void addressedPriorCheck.promise.then(
      (addressed) => (addressedSoFar = addressed),
      () => {},
    );
    // Auto-approval also counts findings the floor hides, so there they are still verified.
    const verificationFloor = options.autoApprove ? 'nit' : options.minSeverity;
    const overlapTargets = (lists: Finding[][]) => {
      // Deep-ish copies: resolveFindingAnchors mutates `line` in place, and
      // these are the very objects the final pipeline re-anchors and counts —
      // a mutated pre-pass would empty the final `reanchored` telemetry.
      const gatedLists = lists.map(
        (list) =>
          demoteLowConfidenceBlockingFindings(list.map((finding) => ({ ...finding }))).findings,
      );
      for (const list of gatedLists) {
        resolveFindingAnchors(list, addable, patchByPath, options.evidenceQuotes);
      }
      const settled = splitForVerification(
        filterReviewNoise(
          suppressPreviouslyReported(
            dedupeFindings(...gatedLists),
            threadsLeftOpen(priorJbotThreads, addressedSoFar),
            headSha ? addable : undefined,
          ).findings,
        ).findings,
        verificationFloor,
      ).verifiable;
      return selectFindingIndexes(settled).map((index) => settled[index]);
    };
    const shadow =
      verificationEnabled &&
      observesGuidelineVerifier(model, auxModel, mainBackend.name, auxBackend.name, sessionCap) &&
      opencodeRuntime
        ? new GuidelineVerifierShadow()
        : undefined;
    let mainDoneAt: number | undefined;
    if (shadow && opencodeRuntime) {
      opencodeRuntime.onVerifierFirstPrompt = (prompt) => shadow.actualPrompt(prompt);
      const producer = jointGuidelines ? lensPasses[0] : guidelineComplianceCheck;
      void producer.promise
        .then(async (list) => {
          const policy = guidelinePreviewPolicy({
            mainFinished: mainDoneAt !== undefined,
            partial: partialSessions.has(producer.label),
            sharedSource: !!verifierSourceContext,
            verificationRetrieval: options.experiment.verificationRetrieval,
            verificationProof: options.experiment.verificationProof,
            fork: !!opencodeRuntime?.verifyFork,
          });
          if (policy === 'skip' || !list.length) return;
          const targets = overlapTargets([list]);
          if (!targets.length) return;
          shadow.begin(Date.now(), sessionSlots.freeSlots);
          if (policy === 'unavailable') {
            shadow.prepared(Date.now(), false);
            return;
          }
          const extras = new Map(targets.map((target) => [target, verificationContextFor(target)]));
          await requestFindingVerdicts({
            previewPrompt: (prompt) => shadow.earlyPrompt(prompt),
            workspace,
            model: auxModel,
            prContext: verifierPrContext,
            targets,
            contextForTargets: verifierContextForTargets,
            verificationContextFor: (target) => extras.get(target)!,
            generateVerificationSupport: options.experiment.generateVerificationSupport,
            promptBudget: auxPromptBudget,
            toolLessFirst: toolLessAux,
            toolLessOnly: auxCheckoutBlind,
            log: () => {},
            onCoverage: (row) => shadow.prepared(Date.now(), row.state === 'completed'),
          });
        })
        .catch(() => shadow.prepared(Date.now(), false));
    }

    let summary: string;
    let findings: Finding[];
    let mainCoverageGap: IncompleteSession | undefined;
    try {
      ({ summary, findings, coverageGap: mainCoverageGap } = await mainReview);
    } catch (error) {
      // TASK-155: the PR merged, closed, or moved mid-review — nothing this
      // run produces can post against the reviewed state. Not a failure: the
      // freshest-head run (or none) is the correct outcome.
      if (error instanceof StaleReviewError) {
        mainExecutionDone('failed');
        log(`Review abandoned before retry: ${error.message}. Posting nothing.`);
        recordCoverage({ session: 'stale-before-retry', state: 'skipped' });
        await earlyFinalize;
        finishTelemetry('skipped');
        return;
      }
      throw error;
    }
    if (shadow) mainDoneAt = Date.now();
    mainExecutionDone(
      'completed',
      telemetry.enabled
        ? Buffer.byteLength(summary) + Buffer.byteLength(JSON.stringify(findings))
        : undefined,
    );
    // Overlap only with auxiliary settling; the final pipeline owns telemetry and late arrivals.
    let firstWaveTargets: Finding[] = [];
    const startOverlapVerification = async (): Promise<
      { targets: Finding[]; verdicts: FindingVerdictList } | 'skipped'
    > => {
      const session = 'finding-verification';
      const lists: Finding[][] = [findings];
      for (const lens of lensPasses) {
        if (lens.isSettled()) lists.push(await lens.promise.catch(() => [] as Finding[]));
      }
      if (guidelineComplianceCheck.isSettled()) {
        lists.push(await guidelineComplianceCheck.promise.catch(() => [] as Finding[]));
      }
      const targets = overlapTargets(lists);
      if (targets.length === 0) {
        recordCoverage({ session, state: 'skipped' });
        return { targets: [], verdicts: [] };
      }
      const timeoutMs = computeVerificationTimeoutMs(
        options.timeBudgetMinutes,
        Date.now() - runStartedAt,
      );
      if (timeoutMs === 0) {
        log(
          'Skipping finding verification: time budget exhausted; retaining candidates without publishing them (fail-open).',
        );
        recordCoverage({
          session,
          state: 'failed',
          error: new Error('verification budget exhausted'),
        });
        return 'skipped';
      }
      firstWaveTargets = targets;
      log(`Verifying ${targets.length} finding(s) concurrently with the aux settle grace.`);
      const verdicts = await requestFindingVerdicts({
        jevShadow,
        sourceContext: verifierSourceContext,
        prepareEvidence: (targets, timeoutMs) =>
          prepareEvidence('verification', targets, timeoutMs),
        verificationContextFor,
        verificationRetrieval: options.experiment.verificationRetrieval,
        verificationProof: options.experiment.verificationProof,
        generateVerificationSupport: options.experiment.generateVerificationSupport,
        workspace,
        backend: auxBackend,
        model: auxModel,
        prContext: verifierPrContext,
        pullBody,
        contextForTargets: verifierContextForTargets,
        promptBudget: auxPromptBudget,
        targets,
        timeoutMs,
        modelOptions: verifierSessionOptions,
        toolLessFirst: toolLessAux,
        toolLessOnly: auxCheckoutBlind,
        log,
        onTokenUsage: recordTokenUsage,
        onCoverage: recordCoverage,
      });
      return { targets, verdicts };
    };
    const verifyOverlap = options.verifyOverlapGrace && verificationEnabled;
    // Optional bookkeeping runs while finders settle, except when overlap verification would
    // queue behind it on a single aux slot; what is still running is dropped.
    const optionalEarly =
      verifyOverlap &&
      (sessionCap === 1 ||
        providerSessionConcurrency(auxProviderID) === 1 ||
        serializedBackends.has(auxBaseBackend));
    const finishOptional = () => {
      const skip = (label: string) => () => {
        abandonedAuxLabels.add(label);
        auxBackend.abortSessionsByLabel?.(label, log);
        telemetry.recordCoverage({ session: label, state: 'skipped' });
        log(
          `Optional ${label} skipped: still running when ${optionalEarly ? 'main review completed' : 'the finders settled'}.`,
        );
      };
      return Promise.all([
        takeSettledAuxiliary(addressedPriorCheck, [], skip(addressedPriorCheck.label)),
        takeSettledAuxiliary(changesSinceLastReview, '', skip(changesSinceLastReview.label)),
      ]);
    };
    const optionalAtMainEnd = optionalEarly ? finishOptional() : undefined;
    const overlapVerification = verifyOverlap
      ? startOverlapVerification().catch(() => 'skipped' as const)
      : undefined;
    const releaseReservations = () => {
      sessionSlots.releaseReservation();
      providerLimiters.releaseReservations();
      for (const slots of serializedBackends.values()) slots.releaseReservation();
      log('Reserved session capacity released to auxiliary work.');
    };
    if (overlapVerification) void overlapVerification.then(releaseReservations);
    else releaseReservations();
    const auxiliaryWaitLabels = pendingAuxiliarySessionLabels([
      ...lensPasses,
      guidelineComplianceCheck,
    ]);
    if (auxiliaryWaitLabels.length > 0) {
      log(
        `Main review shards complete; waiting for auxiliary session(s) to settle: ${auxiliaryWaitLabels.join(', ')}.`,
      );
    }
    // Start all grace timers together so the waits cannot accumulate.
    const auxiliaryGraceMs = computeAuxiliaryGraceMs(
      options.timeBudgetMinutes,
      Date.now() - runStartedAt,
      verificationEnabled,
    );
    if (auxiliaryWaitLabels.length > 0)
      log(
        `Auxiliary finder budget remaining: ${Number.isFinite(auxiliaryGraceMs) ? `${Math.round(auxiliaryGraceMs / 1000)}s` : 'unlimited'}; queued pages remain eligible.`,
      );
    const graceDone = phases.start({ phase: 'grace-wait', scope: 'run' });
    const wrapUpAuxSession = (label: string, graceMs: number) => ({
      reserveMs: wrapUpReserveMs(graceMs),
      finalize: (budgetMs: number) => {
        const signalled = auxBackend.finalizeSessionsByLabel?.(label, log, budgetMs) ?? 0;
        if (signalled > 0) partialSessions.add(label);
        return signalled;
      },
    });
    const abandonAuxSession = (label: string, graceMs: number) => () => {
      const aborted = auxBackend.abortSessionsByLabel?.(label, log);
      // Zero registered processes can also mean queued work; only a terminal
      // coverage row proves the pass has already settled.
      if (auxCoverage.has(label)) return;
      recordCoverage({
        session: label,
        state: 'failed',
        error: new Error(
          `${aborted ? 'aborted' : 'abandoned'}-after-grace (${Math.round(graceMs / 1000)}s)`,
        ),
      });
      abandonedAuxLabels.add(label);
    };
    const [lensFindingLists, complianceFindings] = await Promise.all([
      Promise.all(
        lensPasses.map((lens) =>
          settleWithinGrace(
            lens,
            () => [...(completedAuxFindings.get(lens.label) ?? [])],
            log,
            auxiliaryGraceMs,
            abandonAuxSession(lens.label, auxiliaryGraceMs),
            wrapUpAuxSession(lens.label, auxiliaryGraceMs),
          ),
        ),
      ),
      settleWithinGrace(
        guidelineComplianceCheck,
        () => [...(completedAuxFindings.get('guideline-compliance') ?? [])],
        log,
        auxiliaryGraceMs,
        abandonAuxSession('guideline-compliance', auxiliaryGraceMs),
        wrapUpAuxSession('guideline-compliance', auxiliaryGraceMs),
      ),
    ]);
    graceDone();
    // Shadow checks earn promotion by matching what a completed guideline pass reported.
    if (
      guidelineCandidate &&
      auxCoverage.get('guideline-compliance')?.complete &&
      !partialSessions.has('guideline-compliance') &&
      ruleCheckHits &&
      ruleChecks?.checks.some((check) => check.mode === 'shadow')
    ) {
      const shadow = ruleChecks.checks.filter((check) => check.mode === 'shadow');
      log(
        `Rule checks (shadow): ${JSON.stringify(
          ruleCheckAgreement(
            shadow,
            ruleCheckHits.filter((hit) => hit.check.mode === 'shadow'),
            complianceFindings,
            new Set(recheckFiles ?? files.map((file) => file.filename)),
          ),
        )}`,
      );
    }
    const enforcedFindings = (ruleCheckHits ?? [])
      .filter((hit) => hit.check.mode === 'enforce')
      .map(ruleCheckFinding);
    const [verifiedAddressedPriorComments, changesSinceText] = await (optionalAtMainEnd ??
      finishOptional());
    const carry =
      !localDiff && headSha && baseRef
        ? await planCarryForward({
            priorBody: priorJbotReviewGroups.at(-1)?.body ?? '',
            head: headSha,
            files: fullReviewFiles,
            // Without a verifier a carried concern would only be listed again.
            enabled: verificationEnabled,
            reviewed: (head) => compareCommitFiles(octokit, owner, repo, baseRef, head),
          })
        : undefined;
    if (carry)
      log(
        `Carried candidates: ${JSON.stringify({ reason: carry.reason, candidates: carry.candidates.length })}`,
      );
    // Gate confidence BEFORE deduping so each finding carries its effective
    // severity into collision resolution; otherwise a low-confidence main
    // finding could win a path:line collision and then be demoted to P3,
    // dropping a stronger compliance finding at the same location.
    // Tag findings with telemetry ids per source session; a disabled recorder
    // returns the lists untouched.
    const initialFilteringDone = phases.start({ phase: 'filtering', scope: 'run' });
    const producedLists = [
      telemetry.produced('main-review', findings),
      ...lensFindingLists.map((list, i) =>
        telemetry.produced(`review-${candidateLensKeys[i]}`, list),
      ),
      telemetry.produced('guideline-compliance', complianceFindings),
      telemetry.produced('rule-checks', enforcedFindings),
      // Last: a fresh finding on the same line wins a tie.
      telemetry.produced('carried-candidate', carry?.candidates ?? []),
    ];
    const gatedLists = producedLists.map(demoteLowConfidenceBlockingFindings);
    telemetry.snapshot(
      'gated',
      gatedLists.flatMap((gated) => gated.findings),
    );
    const demotedCount = gatedLists.reduce((sum, gated) => sum + gated.demotedCount, 0);
    if (demotedCount > 0) {
      log(`Demoted ${demotedCount} low-confidence blocking finding(s) to P3.`);
    }
    // Must precede dedupe and suppression — both compare path:line.
    const reanchored = gatedLists.flatMap((gated) =>
      resolveFindingAnchors(gated.findings, addable, patchByPath, options.evidenceQuotes),
    );
    if (reanchored.length > 0) {
      log(`Re-anchored ${reanchored.length} finding(s) from their evidence quote.`);
    }
    // Main review first: on equal-strength path:line collisions its richer
    // general context wins over lens and compliance findings.
    const combinedFindings = dedupeFindings(...gatedLists.map((gated) => gated.findings));
    telemetry.snapshot('deduped', combinedFindings);
    const dedupeDropped =
      gatedLists.reduce((sum, gated) => sum + gated.findings.length, 0) - combinedFindings.length;
    if (dedupeDropped > 0) {
      log(`Deduped ${dedupeDropped} finding(s) that repeated another at the same path:line.`);
    }
    // Full-diff re-review means repeats are possible by design; this is the
    // in-code backstop that drops findings prior jbot threads already cover.
    const suppression = suppressPreviouslyReported(
      combinedFindings,
      threadsLeftOpen(priorJbotThreads, verifiedAddressedPriorComments),
      headSha ? addable : undefined,
    );
    if (suppression.suppressedCount > 0) {
      log(
        `Suppressed ${suppression.suppressedCount} finding(s) already covered by prior jbot-review threads.`,
      );
    }
    const noise = filterReviewNoise(suppression.findings);
    if (noise.dropped.length > 0)
      log(`Dropped ${noise.dropped.length} finding(s) on design notes and plans.`);
    telemetry.snapshot('suppressed', noise.findings);
    const { verifiable, belowFloor } = splitForVerification(noise.findings, verificationFloor);
    if (belowFloor.length > 0)
      log(`Skipping verification of ${belowFloor.length} finding(s) below ${options.minSeverity}.`);
    initialFilteringDone(
      'completed',
      telemetry.enabled ? Buffer.byteLength(JSON.stringify(noise.findings)) : undefined,
    );
    const verificationDone = phases.start({ phase: 'verification', scope: 'run' });
    const refuted: VerdictApplication['dropped'] = [];
    const checkedFindings = await finishVerificationWaves({
      findings: verifiable,
      firstWave: overlapVerification,
      pendingTargets: options.verifyAuxReady && !optionalEarly ? firstWaveTargets : [],
      logOutcomes: (application) => logVerdictOutcomes(application, log, refuted),
      verify: (findings, late) =>
        verifyFindings({
          jevShadow,
          sourceContext: verifierSourceContext,
          prepareEvidence: (targets, timeoutMs) =>
            prepareEvidence('verification', targets, timeoutMs),
          verificationContextFor,
          verificationRetrieval: options.experiment.verificationRetrieval,
          verificationProof: options.experiment.verificationProof,
          generateVerificationSupport: options.experiment.generateVerificationSupport,
          workspace,
          backend: auxBackend,
          model: auxModel,
          prContext: verifierPrContext,
          pullBody,
          contextForTargets: verifierContextForTargets,
          promptBudget: auxPromptBudget,
          findings,
          enabled: verificationEnabled,
          timeoutMs: computeVerificationTimeoutMs(
            options.timeBudgetMinutes,
            Date.now() - runStartedAt,
          ),
          modelOptions: verifierSessionOptions,
          toolLessFirst: toolLessAux,
          toolLessOnly: auxCheckoutBlind,
          log,
          refuted,
          onTokenUsage: recordTokenUsage,
          onCoverage: late
            ? (row) => recordCoverage({ ...row, session: 'late-finding-verification' })
            : recordCoverage,
        }),
    });
    if (shadow) {
      const failed = ['finding-verification', 'late-finding-verification'].some(
        (label) => auxCoverage.get(label)?.complete === false,
      );
      log(`Guideline verifier shadow: ${JSON.stringify(shadow.report(mainDoneAt!, failed))}`);
    }
    // Rejoined so telemetry records the skipped ones as severity-filtered.
    const verifiedFindings = [...checkedFindings, ...belowFloor];
    verificationDone(
      'completed',
      telemetry.enabled ? Buffer.byteLength(JSON.stringify(verifiedFindings)) : undefined,
    );
    telemetry.snapshot('verified', verifiedFindings);
    telemetry.recordEvidenceCache(evidence.stats());
    log(`Evidence cache: ${JSON.stringify(evidence.stats())}`);
    const finalFilteringDone = phases.start({ phase: 'filtering', scope: 'run' });
    const filteredFindings = filterFindings(
      // Floor first: a hidden site must not surface in a shown finding's list of sites.
      collapseRepeatedFindings(
        checkedFindings
          .map(capTestConvention)
          .filter((finding) => !isBelowSeverityFloor(finding, options.minSeverity)),
        (finding) => routeFinding(finding, diffLines),
      ),
      options,
    );
    const incompleteSessions = reviewCoverageSessions([
      ...(mainCoverageGap ? [mainCoverageGap] : []),
      ...(guidelinesIncomplete
        ? [
            {
              label: 'repository-guidelines',
              reason: guidelineSnapshotError
                ? 'not loaded from the base revision, so no repository rules were applied'
                : `${skippedGuidelines.length} file(s) could not be loaded from the base revision`,
            },
          ]
        : []),
      ...[...auxCoverage]
        .filter(([, row]) => !row.complete)
        .map(([label, row]) => ({ label, reason: describeIncompleteReason(row.error) })),
      // A wrap-up that itself failed is already listed above as a failure.
      ...[...partialSessions]
        .filter((label) => !isMainReviewLabel(label) && auxCoverage.get(label)?.complete !== false)
        .map((label) => ({ label, reason: PARTIAL_COVERAGE_REASON })),
    ]);
    const coverageNotice = formatIncompleteCoverage(incompleteSessions);
    const auxiliaryBaselines: AuxiliaryBaseline[] =
      headSha && baseSha
        ? auxiliarySessions
            .filter(
              (session) =>
                session === 'guideline-compliance' || options.experiment.preset === 'adaptive',
            )
            .flatMap((session) => {
              const prior = reusedAux.get(session);
              if (prior)
                return [
                  {
                    ...prior,
                    ...(guidelinesInMain && session === 'guideline-compliance'
                      ? { head: headSha, minSeverity: options.minSeverity }
                      : {}),
                  },
                ];
              return auxCoverage.get(session)?.complete && !partialSessions.has(session)
                ? [
                    {
                      session,
                      head: headSha,
                      base: baseSha,
                      policy: policyFor(session),
                      minSeverity: options.minSeverity,
                    },
                  ]
                : [];
            })
        : [];
    if (coverageNotice) log(coverageNotice);
    telemetry.snapshot('filtered', filteredFindings);
    log(
      `Review ${coverageNotice ? 'incomplete' : 'complete'}: ${findings.length} main + ${lensFindingLists.flat().length} lens + ${complianceFindings.length} compliance finding(s), ${filteredFindings.length} after filters, ${verifiedAddressedPriorComments.length} addressed prior comment(s)`,
    );

    const { inline, fileLevel, orphaned, anchorMissed, withheld } = anchorFindings(
      filteredFindings,
      diffLines,
    );
    if (withheld.length > 0) log(`Unpublished review candidates: ${JSON.stringify(withheld)}`);
    let diagnosticsUrl: string | undefined;
    const diagnosticsDir = telemetryDirectory ?? join(workspace, '.jbot-review');
    if (
      writeDiagnostics(
        diagnosticsDir,
        'unverified-findings.json',
        prettyJson(candidateDiagnostics(headSha, filteredFindings)),
        log,
      ) &&
      /^[1-9]\d*$/.test(process.env.GITHUB_RUN_ID ?? '') &&
      process.env.GITHUB_REPOSITORY === `${owner}/${repo}`
    )
      diagnosticsUrl = `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${owner}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}#artifacts`;
    try {
      const sessions = new Map(telemetry.findingRows().map((row) => [row.id, row.session]));
      if (refuted.length > 0)
        log(
          refutedDiagnostics(
            headSha,
            refuted,
            sessions,
            REFUTED_LOG_BYTES,
            (payload) => `Refuted review candidates: ${JSON.stringify(payload)}`,
          ),
        );
      writeDiagnostics(
        diagnosticsDir,
        'refuted-findings.json',
        refutedDiagnostics(headSha, refuted, sessions, REFUTED_FILE_BYTES, prettyJson),
        log,
      );
    } catch (error) {
      log(`Refuted candidate diagnostics unavailable: ${String(error)}`);
    }
    // Re-anchoring runs before dedupe/verify/filter, so some of it did not
    // survive; telemetry's rescued set must stay a subset of what was posted.
    const reanchoredIds = new Set(reanchored.map((f) => f.id));
    // Runs again after posting: a comment GitHub did not take moves to `orphaned`.
    const routeTelemetry = () => {
      const posted = (list: Finding[]) => list.filter((f) => !orphaned.includes(f));
      telemetry.route({
        inline: posted(inline),
        withheld,
        fileLevel: posted(fileLevel),
        orphaned,
        // Ids exist only while telemetry is on, and an undefined id matches every
        // other finding that lacks one — so never look one up.
        rescued: posted(inline).filter((f) => f.id !== undefined && reanchoredIds.has(f.id)),
        anchorMissed: posted(anchorMissed),
      });
    };
    routeTelemetry();
    const verdict = decideVerdict(filteredFindings);
    finalFilteringDone(
      'completed',
      telemetry.enabled ? Buffer.byteLength(JSON.stringify(filteredFindings)) : undefined,
    );
    const postingDone = phases.start({ phase: 'posting', scope: 'run' });

    // Report the final filtered findings + summary on EVERY completed review (dry-run or
    // real post), so a caller can forward per-severity counts (the worker → check-run gate).
    // Isolated: this is a side-channel hook and must not abort the actual review post below.
    // Terminal telemetry is NOT written here: 'completed' is only earned after
    // the posting/approval phase below succeeds.
    const findingCount = newFindingCount(filteredFindings, priorJbotReviewGroups);
    try {
      options.onReviewResult?.({
        summary: joinContext(coverageNotice, summary),
        findings: filteredFindings,
        newFindings: findingCount,
        addressedPriorComments: verifiedAddressedPriorComments,
        ...(telemetry.enabled ? { telemetry: telemetry.toJsonl() } : {}),
        incompleteSessions,
      });
    } catch (err) {
      log(`onReviewResult hook threw (ignored): ${String(err)}`);
    }

    // Model paths may carry a leading ./. A concern outside the PR names no PR file to select
    // again, so it keeps the earlier baseline and the follow-up covers every change since.
    const prPaths = new Set(fullReviewFiles.map((file) => file.filename));
    const unresolvedPaths = [
      ...new Set(
        verifiedFindings
          .filter(isUnresolvedFinding)
          .map((finding) => posix.normalize(finding.path)),
      ),
    ];
    const reviewMetadata = {
      auxiliaryBaselines,
      carry,
      diagnosticsUrl,
      reviewScope: scopeStats,
      ...(scopeStats.mode === 'incremental'
        ? { coveredFiles: files.map((file) => file.filename) }
        : {}),
      ...(recheckFiles && auditedHead
        ? {
            complianceScope: {
              files: recheckFiles.length,
              totalFiles: files.length,
              reviewedHead: auditedHead,
            },
          }
        : {}),
      ...(rulesOnly.size ? { rulesOnlyTests: [...rulesOnly] } : {}),
      baseline:
        verificationEnabled &&
        headSha &&
        baseSha &&
        incompleteSessions.length === 0 &&
        unresolvedPaths.every((path) => prPaths.has(path))
          ? {
              head: headSha,
              base: baseSha,
              policy: scopePolicy,
              minSeverity: options.minSeverity,
              ...(unresolvedPaths.length ? { recheck: unresolvedPaths } : {}),
            }
          : undefined,
    };

    if (options.dryRun) {
      const body = buildBody(
        changesSinceText,
        summary,
        filteredFindings,
        orphaned,
        model,
        owner,
        repo,
        headSha,
        tokenUsage.snapshot(),
        engineByModel,
        mainReasoningEffort,
        incompleteSessions,
        reviewMetadata,
      );
      log(
        `Dry run enabled; would post verdict=${verdict} inline=${inline.length} file-level=${fileLevel.length} orphaned=${orphaned.length}`,
      );
      log(`Dry run review body:\n${body}`);
      if (inline.length > 0) {
        log(`Dry run inline comments:\n${inline.map(formatInlineFinding).join('\n\n')}`);
      }
      if (fileLevel.length > 0) {
        log(`Dry run file-level comments:\n${fileLevel.map(formatInlineFinding).join('\n\n')}`);
      }
      if (verifiedAddressedPriorComments.length > 0) {
        log(
          `Dry run addressed prior comments:\n${verifiedAddressedPriorComments.map(formatAddressedPriorComment).join('\n')}`,
        );
      }
      postingDone();
      finishTelemetry('completed');
      return;
    }

    // Don't post a redundant "all clear" comment on a re-run.
    // `priorJbotReviewCount` is computed
    // up front (independent of includePriorComments). Addressed-thread replies
    // (below) still run regardless.
    const shouldPostComment = shouldPostReviewComment(
      priorJbotReviewCount,
      findingCount,
      incompleteSessions.length === 0,
      (Boolean(reviewMetadata.baseline) && BASELINE_REFRESH_REASONS.has(reviewScope.reason)) ||
        // Unposted, the last review's marker would have the same concerns carried on every push.
        Boolean(carry?.candidates.length),
    );
    const deferCleanComment = options.autoApprove && verifiedFindings.length === 0;
    const renderBody = (undelivered: Finding[]) =>
      buildBody(
        changesSinceText,
        summary,
        filteredFindings,
        [...orphaned, ...undelivered],
        model,
        owner,
        repo,
        headSha,
        tokenUsage.snapshot(),
        engineByModel,
        mainReasoningEffort,
        incompleteSessions,
        { ...reviewMetadata, undelivered: undelivered.length },
      );
    const buildCurrentBody = (undelivered: Finding[] = []) =>
      renderWithinBodyLimit(undelivered, renderBody);
    let posted = false;
    const postCurrentReviewIfNeeded = async (): Promise<void> => {
      if (!shouldPostComment) {
        log('No new findings on a re-run; skipping the review comment (reacting instead).');
        // Any finding left is one an earlier review's body already lists.
        orphaned.push(...inline, ...fileLevel);
        routeTelemetry();
        return;
      }

      // File-level comments go first so a posting failure can still fall back
      // into the review body, which is built afterwards.
      const fileLevelCommentIds: number[] = [];
      for (const finding of fileLevel) {
        try {
          fileLevelCommentIds.push(
            await postFileLevelComment(
              octokit,
              owner,
              repo,
              pullNumber,
              headSha as string,
              finding,
            ),
          );
          log(`Posted file-level comment for ${finding.path}.`);
        } catch (error) {
          log(
            `Failed to post file-level comment for ${finding.path}; folding into review body: ${error instanceof Error ? error.message : String(error)}`,
          );
          orphaned.push(finding);
        }
      }

      log(
        `Posting review: verdict=${verdict} inline=${inline.length} file-level=${fileLevel.length} orphaned=${orphaned.length}`,
      );
      const undelivered = await postReview(
        octokit,
        owner,
        repo,
        pullNumber,
        verdict,
        buildCurrentBody,
        inline,
        fileLevelCommentIds,
        headSha as string,
      );
      posted = true;
      orphaned.push(...undelivered);
      routeTelemetry();
      log(
        undelivered.length > 0
          ? `Review posted; ${undelivered.length} of ${inline.length} inline comment(s) not confirmed by GitHub, listed in the review body.`
          : 'Review posted.',
      );
    };

    if (!deferCleanComment) await postCurrentReviewIfNeeded();

    const resolvedThisRun = await acknowledgeAddressedPriorComments({
      octokit,
      threadResolutionOctokit: params.threadResolutionOctokit,
      owner,
      repo,
      pullNumber,
      headSha,
      priorJbotThreads,
      addressedPriorComments: verifiedAddressedPriorComments,
      log,
    });
    // Retry-close threads jbot already marked addressed whose resolve never
    // landed (e.g. a past run lacked the permission it now has).
    if (unresolvedAddressedThreadIds.length > 0) {
      const reResolved = await resolveUnresolvedAddressedThreads({
        octokit,
        threadResolutionOctokit: params.threadResolutionOctokit,
        threadIds: autoResolvableThreadIds(unresolvedAddressedThreadIds, allPriorJbotThreads),
        log,
      });
      resolvedThisRun.push(...reResolved);
    }
    await finalizePriorResolvedReviews(resolvedThisRun, new Set(await earlyFinalize));
    // React 🚀 only when the PR has NO open jbot findings after this run.
    // Open = threads that are not already resolved AND were not resolved this
    // run (a model-claimed "addressed" whose reply/resolve failed stays open,
    // and a human-resolved thread counts as closed). Uses allPriorJbotThreads,
    // not the includePriorComments-gated list, so the gate is honest even when
    // prior context is disabled. An addressed thread whose resolve retry failed
    // (permission/error) is still visibly open, so it counts too — else 🚀
    // would claim "clean" over an open thread.
    const failedAddressedResolves = unresolvedAddressedThreadIds.filter(
      (id) => !resolvedThisRun.includes(id),
    ).length;
    const openThreadCount =
      openFindingThreadIds(allPriorJbotThreads, resolvedThisRun).length + failedAddressedResolves;
    const approvalClean = isPrCleanAfterRun(
      verifiedFindings.length,
      openThreadCount,
      priorThreadStateKnown,
      incompleteSessions.length === 0,
    );
    let approved = false;
    if (options.autoApprove && approvalClean) {
      const reviewedHeadSha = headSha!;
      let decision: AutoApprovalDecision | undefined;
      try {
        decision = await checkAutoApprovalEligibility(
          octokit,
          owner,
          repo,
          pullNumber,
          reviewedHeadSha,
        );
      } catch (error) {
        log(
          `Could not verify auto-approval safety; leaving a comment instead: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (decision?.status === 'eligible') {
        try {
          await postApprovalReview(
            octokit,
            owner,
            repo,
            pullNumber,
            buildCurrentBody(),
            reviewedHeadSha,
          );
          approved = posted = true;
          log(`Approved reviewed head ${reviewedHeadSha}.`);
        } catch (error) {
          if (!isDefinitiveApprovalRejection(error)) throw error;
          log(
            `GitHub rejected auto-approval; leaving a comment instead: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else if (decision?.status === 'already-approved') {
        // After a carry the comment still posts: it records what the carry settled.
        approved = !carry?.candidates.length;
        log(`Reviewed head ${reviewedHeadSha} already has a jbot approval; skipping a duplicate.`);
      } else if (decision?.status === 'blocked') {
        log(`Auto-approval skipped: ${decision.reason}.`);
      }
    } else if (options.autoApprove && !priorThreadStateKnown) {
      log('Auto-approval skipped: prior jbot-review thread state is unavailable.');
    }

    if (deferCleanComment && !approved) await postCurrentReviewIfNeeded();
    // An incomplete run doesn't replace an earlier completed clean result.
    if (posted && incompleteSessions.length === 0) {
      await minimizeSupersededCleanReviews(
        params.threadResolutionOctokit ?? octokit,
        priorJbotReviewGroups,
        log,
      );
    }

    if (
      isPrCleanAfterRun(
        filteredFindings.length,
        openThreadCount,
        priorThreadStateKnown,
        incompleteSessions.length === 0,
      )
    ) {
      await safeAddReviewReaction(octokit, owner, repo, pullNumber, log);
    } else if (incompleteSessions.length > 0) {
      log('Review coverage incomplete; not adding the review-done reaction.');
    } else if (!priorThreadStateKnown) {
      log('Prior jbot-review thread state is unavailable; not adding the review-done reaction.');
    } else {
      log('Open findings remain; not adding the review-done reaction.');
    }

    postingDone();
    finishTelemetry('completed');
  } finally {
    auxiliaryStopped = true;
    const teardownDone = phases.start({ phase: 'teardown', scope: 'run' });
    let teardownCompleted = false;
    try {
      stop();
      await dshRuntime
        ?.stop()
        .catch((error: unknown) =>
          log(`dsh teardown failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      await cleanupCliHomes();
      teardownCompleted = true;
    } finally {
      jevShadow?.stop();
      teardownDone(teardownCompleted ? 'completed' : 'failed');
      phases.finishOpen(teardownCompleted ? 'aborted' : 'failed');
      if (!teardownCompleted) {
        telemetryDone = true;
        telemetryTerminalState = 'failed';
      }
      teardownPending = false;
      if (telemetryTerminalState) {
        telemetry.finishRun(telemetryTerminalState, Date.now() - runStartedAt);
        emitTelemetry();
      }
    }
  }
}

/**
 * Public entry: runs the review pipeline and, when the observer is enabled
 * (`JBOT_OBSERVER_URL`), reports the run's verdict and flushes the tee. All
 * observer calls are no-ops otherwise, so this wrapper is free for normal runs.
 *
 * Everything a run still needs must finish before this resolves: single-run
 * entries arm `exitOnLingeringHandles` on settle, and that is a kill clock.
 */
export async function runPrReview(params: Parameters<typeof runReviewPipeline>[0]): Promise<void> {
  setRunName(`pr-${params.owner}-${params.repo}-${params.pullNumber}`);
  // Announce the run as in-progress so live/mid-run viewers see "reviewing"
  // until the terminal verdict overwrites it.
  reportRun('reviewing');
  const signalled = markFatalSignals();
  const telemetryLifecycle: { onFailure?: (state: RunTerminalState) => void } = {};
  const fallbackState: ModelFallbackState = {
    startedAt: Date.now(),
    rejections: [],
    fallbacks: [],
  };
  try {
    for (let attempt = params; ;) {
      try {
        await runReviewPipeline({ ...attempt, telemetryLifecycle, fallbackState });
        break;
      } catch (error) {
        if (!(error instanceof ModelRejectedError) || signalled()) throw error;
        fallbackState.rejections.push(...error.rejections);
        const next = fallbackReviewParams(attempt, fallbackState);
        if (!next) throw error;
        // The abandoned draw's telemetry is not emitted: the rerun's run row carries the fallback.
        attempt = next;
      }
    }
    reportRun('completed');
  } catch (error) {
    const state = signalled() ? 'cancelled' : 'failed';
    telemetryLifecycle.onFailure?.(state);
    reportRun(state);
    throw error;
  } finally {
    // Settle before the entry arms its lingering-handle kill clock.
    await fallbackState.earlyFinalize;
    // The streaming tee holds the event loop open, so this explicit close is
    // what lets an observer-enabled process exit (beforeExit can't fire).
    await closeObserver();
  }
}

export interface ModelFallbackState {
  startedAt: number;
  rejections: ModelRejection[];
  fallbacks: ModelFallback[];
  /** The resolved-review pass every attempt shares: ids it finalized. */
  earlyFinalize?: Promise<number[]>;
}

function formatModelFallback({ role, model, to, rejection }: ModelFallback): string {
  return `Model fallback (${role}): ${model} → ${to} (${rejection}).`;
}

/**
 * Exported for tests. Pooled policy hashes neither the pool's members nor the draw, so a fallback
 * rerun keeps the policy and, when complete, may set a baseline like any draw.
 */
export function fallbackReviewParams(
  params: Parameters<typeof runReviewPipeline>[0],
  state: ModelFallbackState,
): Parameters<typeof runReviewPipeline>[0] | undefined {
  const options = params.options ?? {};
  const pool = options.modelPool ?? [];
  const credentials = options.poolCredentials;
  if (pool.length < 2 || !credentials) return undefined;
  const plan = planModelFallback(
    pool,
    { model: params.model, auxModel: options.auxModel || params.model },
    state.rejections,
  );
  if (!plan) return undefined;
  for (const fallback of plan.fallbacks) {
    params.log(formatModelFallback(fallback));
    state.fallbacks.push(fallback);
  }
  const { providerID, modelID } = parseModelName(plan.model);
  const auxProviderID = parseModelName(plan.auxModel).providerID;
  // Entry points resolve every pool provider's credential before the draw.
  const { apiKey, baseURL } = credentials.get(providerID)!;
  const auxCredential = auxProviderID === providerID ? undefined : credentials.get(auxProviderID)!;
  return {
    ...params,
    model: plan.model,
    apiKey,
    baseURL,
    options: {
      ...options,
      auxModel: plan.auxModel,
      auxApiKey: auxCredential?.apiKey ?? '',
      auxBaseURL: auxCredential?.baseURL,
      modelOptions: options.modelOptionsExplicit
        ? options.modelOptions
        : defaultModelOptions(providerID, modelID),
    },
  };
}

/**
 * The PR reaction jbot uses as a "current head reviewed, no comment needed"
 * marker. GitHub has no checkmark reaction; rocket is the closest "shipped".
 */
const REVIEW_DONE_REACTION = 'rocket' as const;

/** Best-effort: a reaction failure (e.g. missing permission) never fails the run. */
async function safeAddReviewReaction(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  log: (msg: string) => void,
): Promise<void> {
  try {
    await addPrReaction(octokit, owner, repo, pullNumber, REVIEW_DONE_REACTION);
  } catch (error) {
    log(`(could not add ${REVIEW_DONE_REACTION} reaction: ${describeReactionError(error)})`);
  }
}

async function safeRemoveReviewReaction(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  log: (msg: string) => void,
): Promise<void> {
  try {
    await removeOwnPrReaction(octokit, owner, repo, pullNumber, REVIEW_DONE_REACTION);
  } catch (error) {
    log(
      `(could not clear prior ${REVIEW_DONE_REACTION} reaction: ${describeReactionError(error)})`,
    );
  }
}

/**
 * Reaction failures are most often a missing permission: creating PR reactions
 * uses the issues API. Surface the fix in the log.
 */
function describeReactionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return isResourceNotAccessibleByIntegration(message)
    ? `${message} — grant the workflow \`issues: write\` so jbot can manage its review reaction`
    : message;
}

type NormalizedReviewRunOptions = Required<Omit<ReviewRunOptions, 'onReviewResult'>> &
  Pick<ReviewRunOptions, 'onReviewResult'>;

/** Exported for defaults tests; runPrReview is the only production caller. */
export function normalizeOptions(
  options: ReviewRunOptions | undefined,
): NormalizedReviewRunOptions {
  // Only the count-rationed lenses scale with passes; the frontend lens is
  // content-triggered and added on top (see selectLensKeys), so it does not
  // raise the useful pass ceiling.
  const maxPasses = 1 + COUNTED_LENS_KEYS.length;
  return {
    experiment: options?.experiment ?? reviewExperiment(),
    enhancedContext: options?.enhancedContext ?? false,
    scrubSessionEnv: options?.scrubSessionEnv ?? true,
    opencodeProxyEnv: options?.opencodeProxyEnv ?? {},
    sdkEngine: options?.sdkEngine ?? '',
    dryRun: options?.dryRun ?? false,
    autoApprove: options?.autoApprove ?? false,
    maxFindings: options?.maxFindings ?? 0,
    minSeverity: options?.minSeverity ?? 'nit',
    includePriorComments: options?.includePriorComments ?? true,
    guidelinePass: options?.guidelinePass ?? true,
    guidelineSweep: (options?.guidelineSweep ?? false) && (options?.guidelinePass ?? true),
    shardCachePath: options?.shardCachePath ?? '',
    contextTrim: options?.contextTrim ?? false,
    embeddedFirstPrompt: options?.embeddedFirstPrompt ?? true,
    guidelineWiden: options?.guidelineWiden ?? 'auto',
    verifierSlimContext: options?.verifierSlimContext ?? false,
    commandCodeTools: options?.commandCodeTools ?? true,
    verifyOverlapGrace: options?.verifyOverlapGrace ?? false,
    verifyAuxReady: options?.verifyAuxReady ?? false,
    sharedPrefixPrompt: options?.sharedPrefixPrompt ?? false,
    rulesOnlyTests: options?.rulesOnlyTests ?? true,
    auxModel: options?.auxModel ?? '',
    modelPool: options?.modelPool ?? [],
    poolCredentials: options?.poolCredentials ?? new Map(),
    auxApiKey: options?.auxApiKey ?? '',
    auxBaseURL: options?.auxBaseURL ?? '',
    reviewPasses: Math.min(Math.max(options?.reviewPasses ?? 1, 1), maxPasses),
    verifyFindings: options?.verifyFindings ?? true,
    timeBudgetMinutes: Math.max(options?.timeBudgetMinutes ?? 0, 0),
    reviewShards: Math.max(options?.reviewShards ?? 0, 0),
    modelOptions: options?.modelOptions ?? {},
    modelOptionsExplicit: options?.modelOptionsExplicit ?? false,
    promptCache: options?.promptCache ?? true,
    skipDocOnly: options?.skipDocOnly ?? false,
    skipUnchanged: options?.skipUnchanged ?? true,
    dynamicFanout: options?.dynamicFanout ?? true,
    // Throttled tiers serialize upstream; a cap keeps queued work out of session deadlines.
    maxConcurrentSessions: Math.max(options?.maxConcurrentSessions ?? 3, 0) || 3,
    opencodePort: Math.max(options?.opencodePort ?? 0, 0),
    reviewTelemetry: options?.reviewTelemetry ?? true,
    evidenceQuotes: options?.evidenceQuotes ?? true,
    onReviewResult: options?.onReviewResult,
  };
}

const REFUTED_LOG_BYTES = 32 * 1024;
const REFUTED_FILE_BYTES = 512 * 1024;
const prettyJson = (payload: unknown) => JSON.stringify(payload, null, 2) + '\n';

/** Fail-open diagnostics sink beside telemetry; false when the file could not be written. */
export function writeDiagnostics(
  dir: string,
  name: string,
  text: string,
  log: (msg: string) => void,
): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), text, { mode: 0o644 });
    // Docker creates this artifact as root; the host uploader runs as the runner user.
    chmodSync(join(dir, name), 0o644);
    return true;
  } catch (error) {
    log(`Candidate artifact ${name} unavailable; details remain in logs: ${String(error)}`);
    return false;
  }
}

/**
 * Post-review telemetry sink: disposition summary log line + JSONL under
 * `.jbot-review/` (CI uploads it). Fail-open; no-op when disabled.
 */
export function emitReviewTelemetry(
  telemetry: TelemetryRecorder,
  workspace: string,
  log: (msg: string) => void,
  telemetryDirectory?: string,
): void {
  if (!telemetry.enabled) return;
  const rows = telemetry.findingRows();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.disposition, (counts.get(row.disposition) ?? 0) + 1);
  const breakdown = [...counts.entries()]
    .map(([disposition, n]) => `${n} ${disposition}`)
    .join(', ');
  log(`Telemetry: ${rows.length} finding(s) produced${breakdown ? ` (${breakdown})` : ''}.`);
  const jsonl = telemetry.toJsonl();
  const measurements = jsonl
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (measurements.some((row) => row.kind === 'jev-prefetch')) {
    const run = measurements.find((row) => row.kind === 'run');
    if (run)
      log(
        `Review timing: ${JSON.stringify({ elapsedMs: run.elapsedMs, terminalState: run.terminalState })}`,
      );
    for (const row of measurements.filter(
      (row) => row.kind === 'session' || row.kind === 'exploration',
    ))
      log(`Review metrics: ${JSON.stringify(row)}`);
  }
  try {
    const dir = telemetryDirectory ?? join(workspace, '.jbot-review');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'telemetry.jsonl'), `${jsonl}\n`);
    log('Telemetry written to .jbot-review/telemetry.jsonl');
  } catch (err) {
    log(`(telemetry write skipped: ${err instanceof Error ? err.message : String(err)})`);
  }
}

/** Exported for the stagger tests; the pipeline is the only production caller. */
export function startLensPasses(params: {
  backend: ReviewBackend;
  model: string;
  lensPrContext: string;
  plans?: (lens: string, guidelines: string, session: string) => ShardPlan[] | Promise<ShardPlan[]>;
  toolLess?: boolean;
  guidelinesForPrompt: string;
  guidelineCompliance?: string;
  lensKeys: string[];
  timeoutMs?: number;
  deadlineAt?: number;
  evidenceQuotes?: boolean;
  embeddedFirstPrompt?: boolean;
  contextFirst?: boolean;
  /** Shared-prefix arm: per-lens launch delay so each request can hit the prefix the previous one built. */
  launchDelayMs?: (index: number) => number;
  /** The grace can expire during that delay; a launch must not outlive its abandonment. */
  isAbandoned?: (label: string) => boolean;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
  onFindings?: (label: string, findings: Finding[]) => void;
  onQueued?: (session: string) => void;
}): Promise<Finding[]>[] {
  const { lensKeys } = params;
  if (lensKeys.length === 0) return [];

  params.log(
    `Starting ${lensKeys.length} lens pass(es) in parallel: ${lensKeys.join(', ')}.${
      params.launchDelayMs ? ' Launches are staggered for prefix caching.' : ''
    }`,
  );
  return lensKeys.map((key, index) => {
    const jointGuidelines = index === 0 ? params.guidelineCompliance : undefined;
    const lens = [REVIEW_LENSES[key], jointGuidelines && GUIDELINE_REVIEW_LENS]
      .filter(Boolean)
      .join('\n\n');
    const guidelines = jointGuidelines || params.guidelinesForPrompt;
    const cover: SessionCoverageRecorder = (row) => {
      params.onCoverage?.(row);
      if (jointGuidelines && row.session === `review-${key}`)
        params.onCoverage?.({ ...row, session: 'guideline-compliance' });
    };
    const run = () => {
      const startedAt = Date.now();
      return Promise.resolve()
        .then(async () => {
          const plans: Array<Pick<ShardPlan, 'context'> & Partial<ShardPlan>> =
            await (params.plans?.(lens, guidelines, `review-${key}`) ?? [
              { context: params.lensPrContext },
            ]);
          params.log(
            `Auxiliary delivery (${key}): ${JSON.stringify({ pages: plans.length, jointGuidelines: !!jointGuidelines, guidelineParts: new Set(plans.map((plan) => plan.guidelines ?? guidelines)).size, promptBytes: plans.reduce((sum, plan) => sum + (plan.promptBytes ?? 0), 0) })}.`,
          );
          const changed = new Set(plans.flatMap((plan) => plan.assignedFiles ?? []));
          const pending = Promise.all(
            plans.map(async (plan, page) => {
              try {
                if (params.isAbandoned?.(`review-${key}`))
                  throw new Error('Lens page abandoned before dispatch.');
                const result = await params.backend.runReview(
                  params.model,
                  plan.context,
                  plan.guidelines ?? guidelines,
                  params.log,
                  {
                    lensAddendum: lens,
                    toolLess: params.toolLess,
                    label: `review-${key}`,
                    timeoutMs: params.timeoutMs,
                    deadlineAt: params.deadlineAt,
                    onTokenUsage: params.onTokenUsage,
                    evidenceQuotes: params.evidenceQuotes,
                    embeddedFirstPrompt: params.embeddedFirstPrompt,
                    contextFirst: params.contextFirst,
                  },
                );
                const findings = clampFindingsToFiles(result.findings, plan.assignedFiles, changed);
                params.onFindings?.(`review-${key}`, findings);
                if (plans.length > 1)
                  cover({
                    session: `review-${key}-page-${page + 1}`,
                    state: result.partial ? 'partial' : 'completed',
                    promptBytes: plan.promptBytes,
                    diff: plan.diffCoverage,
                  });
                return { ...result, findings };
              } catch (error) {
                params.log(
                  `review-${key}-page-${page + 1} failed: ${truncateForLog(error instanceof Error ? error.message : String(error), 1000)}`,
                );
                cover({
                  session: `review-${key}-page-${page + 1}`,
                  state: 'failed',
                  error,
                });
                const findings = clampFindingsToFiles(
                  error instanceof IncompleteReviewError ? error.findings : [],
                  plan.assignedFiles,
                  changed,
                );
                params.onFindings?.(`review-${key}`, findings);
                return { findings, partial: true };
              }
            }),
          );
          params.onQueued?.(`review-${key}`);
          const results = await pending;
          return {
            findings: results.flatMap((result) => result.findings),
            partial: results.some((result) => result.partial),
          };
        })
        .then((result) => {
          params.log(`${key} lens pass complete: ${result.findings.length} finding(s).`);
          cover({
            session: `review-${key}`,
            state: result.partial ? 'partial' : 'completed',
            durationMs: Date.now() - startedAt,
          });
          return result.findings;
        })
        .catch((error) => {
          params.onQueued?.(`review-${key}`);
          params.log(
            `(skipped ${key} lens pass: ${error instanceof Error ? error.message : String(error)})`,
          );
          cover({
            session: `review-${key}`,
            state: 'failed',
            error,
            durationMs: Date.now() - startedAt,
          });
          return [];
        });
    };
    const delayMs = params.launchDelayMs?.(index) ?? 0;
    if (delayMs <= 0) return run();
    return sleep(delayMs).then(() => {
      if (!params.isAbandoned?.(`review-${key}`)) return run();
      params.onQueued?.(`review-${key}`);
      return [];
    });
  });
}

interface AuxiliarySession<T> {
  label: string;
  promise: Promise<T>;
  isSettled: () => boolean;
}

function trackAuxiliarySession<T>(label: string, promise: Promise<T>): AuxiliarySession<T> {
  let settled = false;
  return {
    label,
    promise: promise.finally(() => {
      settled = true;
    }),
    isSettled: () => settled,
  };
}

function pendingAuxiliarySessionLabels(
  sessions: { label: string; isSettled: () => boolean }[],
): string[] {
  return sessions.filter((session) => !session.isSettled()).map((session) => session.label);
}

/** Distinguishes the grace expiring from the session failing on its own. */
const GRACE_EXPIRED = 'jbot: auxiliary settle grace expired';
const WRAP_UP_DUE = 'jbot: auxiliary wrap-up due';

/**
 * Resolves to the session's value, or to `fallback` if it has not settled
 * within the grace. Never rejects: aux work fails open (invariant #3), so a
 * session that already failed yields the fallback just like one that runs out
 * of grace — otherwise a settled rejection would abort the run through the
 * caller's Promise.all.
 *
 * Bounds the wait AND, where the backend supports it, the session: once the
 * fallback is settled, `onAbandon` fires so the caller can abort the
 * underlying prompt (TASK-076/077) — otherwise it runs on and keeps its
 * concurrency slot until teardown, and with every slot held the verifier can
 * still queue behind one. Settle-first ordering is deliberate (RISK-007): a
 * result racing the abort keeps the result, and aborting an
 * already-completed session is a backend no-op.
 */
export function settleWithinGrace<T>(
  session: AuxiliarySession<T>,
  fallback: T | (() => T),
  log: (msg: string) => void,
  graceMs = Infinity,
  onAbandon?: () => void,
  /** Asks the backend to wrap up reserveMs before the grace ends; finalize returns the sessions signalled. */
  wrapUp?: { reserveMs: number; finalize: (budgetMs: number) => number },
): Promise<T> {
  const value = () => (typeof fallback === 'function' ? (fallback as () => T)() : fallback);
  if (session.isSettled() || !Number.isFinite(graceMs)) return session.promise.catch(value);
  const settle = (error: unknown): T => {
    // Only the grace expiring is worth a line; a session that failed on its own
    // already logged why.
    if (error instanceof Error && error.message === GRACE_EXPIRED) {
      log(
        `${session.label} still running ${graceMs / 1000}s after the main review; abandoning it.`,
      );
      if (!session.isSettled()) onAbandon?.();
    }
    return value();
  };
  const plan = wrapUp && wrapUp.reserveMs > 0 && wrapUp.reserveMs < graceMs ? wrapUp : undefined;
  if (!plan) return withTimeout(session.promise, graceMs, GRACE_EXPIRED).catch(settle);
  return withTimeout(session.promise, graceMs - plan.reserveMs, WRAP_UP_DUE).catch(
    (error: unknown) => {
      if (!(error instanceof Error && error.message === WRAP_UP_DUE)) return settle(error);
      if (!session.isSettled()) plan.finalize(plan.reserveMs);
      return withTimeout(session.promise, plan.reserveMs, GRACE_EXPIRED).catch(settle);
    },
  );
}

export async function takeSettledAuxiliary<T>(
  session: AuxiliarySession<T>,
  fallback: T,
  onSkip: () => void,
): Promise<T> {
  if (session.isSettled()) return session.promise.catch(() => fallback);
  onSkip();
  return fallback;
}

async function verifyFindings(params: {
  jevShadow?: JevVerifierShadow;
  contextForTargets?: (targets: Finding[]) => string;
  promptBudget?: ReturnType<typeof reviewPromptBudget>;
  sourceContext?: (targets: Finding[]) => Promise<string>;
  prepareEvidence?: (targets: Finding[], timeoutMs: number) => Promise<string>;
  verificationContextFor?: (finding: Finding) => { packs: string[]; rules: string[] };
  verificationRetrieval?: boolean;
  verificationProof?: boolean;
  generateVerificationSupport?: boolean;
  workspace: string;
  backend: ReviewBackend;
  model: string;
  prContext: string;
  pullBody?: string;
  findings: Finding[];
  enabled: boolean;
  timeoutMs?: number;
  /** TASK-157: the verifier's floored options when the aux entry lacks them. */
  modelOptions?: Record<string, unknown>;
  toolLessFirst?: boolean;
  toolLessOnly?: boolean;
  log: (msg: string) => void;
  refuted: VerdictApplication['dropped'];
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
}): Promise<Finding[]> {
  const session = 'finding-verification';
  if (!params.enabled) {
    params.onCoverage?.({ session, state: 'skipped' });
    return params.findings;
  }
  const selectedIndexes = selectFindingIndexes(params.findings);
  if (selectedIndexes.length === 0) {
    params.onCoverage?.({ session, state: 'skipped' });
    return params.findings;
  }
  if (params.timeoutMs === 0) {
    params.log(
      'Skipping finding verification: time budget exhausted; retaining candidates without publishing them (fail-open).',
    );
    params.onCoverage?.({
      session,
      state: 'failed',
      error: new Error('verification budget exhausted'),
    });
    return applyFindingVerdicts(params.findings, selectedIndexes, []).findings;
  }

  const targets = selectedIndexes.map((index) => params.findings[index]);
  params.log(`Verifying ${targets.length} finding(s) before posting.`);

  const verdicts = await requestFindingVerdicts({ ...params, targets });

  const application = applyFindingVerdicts(params.findings, selectedIndexes, verdicts);
  logVerdictOutcomes(application, params.log, params.refuted);
  return application.findings;
}

/** A failed shard or batch must not discard verdicts from successful ones. */
export async function requestFindingVerdicts(
  params: VerificationRequest,
): Promise<FindingVerdictList> {
  const startedAt = Date.now();
  const total = params.targets.length;
  const count = Math.ceil(total / VERIFICATION_SHARD_SIZE);
  const bounds = Array.from({ length: count + 1 }, (_, i) => Math.floor((i * total) / count));
  if (count > 1) params.log(`Verifying ${total} finding(s) in ${count} parallel shard(s).`);
  // Room for every shard's second pass, or one shard's would queue another's first.
  const pairPasses = (params.backend?.freeSessions?.() ?? 0) >= 2 * count;
  const shards = await Promise.all(
    bounds
      .slice(0, -1)
      .map((start, i) =>
        verifyShard({ ...params, targets: params.targets.slice(start, bounds[i + 1]) }, pairPasses),
      ),
  );
  const failure = shards.find((shard) => shard.failure)?.failure;
  params.onCoverage?.({
    session: 'finding-verification',
    state: failure ? 'failed' : 'completed',
    ...(failure ? { error: failure } : {}),
    durationMs: Date.now() - startedAt,
  });
  return shards.flatMap((shard, i) =>
    shard.verdicts.map((verdict) => ({ ...verdict, index: verdict.index + bounds[i] })),
  );
}

type VerificationRequest = {
  jevShadow?: JevVerifierShadow;
  contextForTargets?: (targets: Finding[]) => string;
  promptBudget?: ReturnType<typeof reviewPromptBudget>;
  sourceContext?: (targets: Finding[]) => Promise<string>;
  prepareEvidence?: (targets: Finding[], timeoutMs: number) => Promise<string>;
  verificationContextFor?: (finding: Finding) => { packs: string[]; rules: string[] };
  verificationRetrieval?: boolean;
  verificationProof?: boolean;
  generateVerificationSupport?: boolean;
  workspace: string;
  model: string;
  prContext: string;
  /** Untruncated, to check a verdict the verifier based on the description. */
  pullBody?: string;
  targets: Finding[];
  timeoutMs?: number;
  modelOptions?: Record<string, unknown>;
  toolLessFirst?: boolean;
  /** A verifier that cannot open files: one tool-less pass, final like any other. */
  toolLessOnly?: boolean;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
} & (
  | {
      backend: Pick<ReviewBackend, 'runFindingVerification' | 'freeSessions'>;
      previewPrompt?: never;
    }
  | { previewPrompt: (prompt: string) => void; backend?: never }
);

async function verifyShard(
  params: VerificationRequest,
  pairPasses: boolean,
): Promise<{ verdicts: FindingVerdictList; failure?: Error }> {
  let evidence =
    params.verificationRetrieval || params.verificationProof
      ? new VerificationEvidence(params.workspace)
      : undefined;
  const startedAt = Date.now();
  const verdicts: FindingVerdictList = [];
  let failure: Error | undefined;
  let batchSize = params.targets.length;
  for (let offset = 0; offset < params.targets.length;) {
    let size = Math.min(batchSize, params.targets.length - offset);
    let targets = params.targets.slice(offset, offset + size);
    const firstPass = { model: params.model, elapsedMs: 0 };
    const secondPass = { model: params.model, elapsedMs: 0 };
    let attempted = false;
    let rechecked: Finding[] | undefined;
    try {
      let context: string;
      let sourceContext: string;
      const preparedSources = new Map<Finding, string>();
      let extras: { packs: string[]; rules: string[] }[];
      // The verifier is offered the description basis only where the verdict check accepts it.
      const marked = (list: Finding[]) =>
        markPrStatementFindings(list, (finding) => extras[targets.indexOf(finding)].rules);
      let optionalCount = 0;
      let reserveSupportingOmission = true;
      // Reserve the omission notice before optional context consumes the remaining room.
      const fits = (candidate: string, reserveOmission = true) =>
        !params.promptBudget ||
        measureReviewPrompt(
          assembleFindingVerificationPrompt(
            reserveOmission
              ? joinContext(
                  candidate,
                  optionalCount && reserveSupportingOmission
                    ? verifierOmissionNote(optionalCount)
                    : '',
                  params.verificationRetrieval ? STATE_EVIDENCE_OMISSION : '',
                )
              : candidate,
            marked(targets),
            false,
            params.verificationProof,
          ),
          params.promptBudget,
        ).fits;
      for (;;) {
        extras = targets.map(
          (target) => params.verificationContextFor?.(target) ?? { packs: [], rules: [] },
        );
        sourceContext = await (params.sourceContext?.(targets) ??
          buildFindingSourceContext(params.workspace, targets));
        context = [params.contextForTargets?.(targets) ?? params.prContext, sourceContext]
          .filter(Boolean)
          .join('\n\n');
        if (fits(context, false)) break;
        if (size === 1)
          throw new Error('Finding verification singleton exceeds the assembled prompt budget.');
        size = Math.ceil(size / 2);
        targets = params.targets.slice(offset, offset + size);
      }
      const evidenceTimeoutMs = computeEvidenceTimeoutMs(
        params.timeoutMs === undefined ? undefined : params.timeoutMs - (Date.now() - startedAt),
      );
      let omitted = 0;
      const prepared =
        params.prepareEvidence && evidenceTimeoutMs > 0
          ? await Promise.allSettled(
              targets.map((target) => params.prepareEvidence!([target], evidenceTimeoutMs)),
            )
          : [];
      const optional = [
        ...prepared.flatMap((result) =>
          result.status === 'fulfilled' && result.value ? [result.value] : [],
        ),
        ...new Set(extras.flatMap((extra) => [...extra.packs, ...extra.rules])),
      ];
      optionalCount = optional.length;
      reserveSupportingOmission = !fits(
        joinContext(
          context,
          ...optional,
          params.verificationRetrieval ? STATE_EVIDENCE_OMISSION : '',
        ),
        false,
      );
      if (prepared.length) {
        for (const [index, result] of prepared.entries()) {
          if (result.status === 'rejected') {
            params.log('Verification evidence unavailable; continuing with cited source.');
            continue;
          }
          if (!result.value) continue;
          const enriched = joinContext(context, result.value);
          if (fits(enriched)) {
            context = enriched;
            sourceContext = joinContext(sourceContext, result.value);
            preparedSources.set(targets[index], result.value);
          } else {
            omitted++;
            params.log('Optional verification evidence omitted: assembled prompt exceeds budget.');
          }
        }
      } else if (params.prepareEvidence) {
        params.log('Skipping optional evidence preparation to preserve verification time.');
      }
      const packed = new Set<string>();
      const rules = new Set(extras.flatMap((extra) => extra.rules));
      for (const item of new Set(extras.flatMap((extra) => [...extra.packs, ...extra.rules]))) {
        const enriched = joinContext(context, item);
        if (!fits(enriched)) {
          params.log(
            'Main-review context omitted from verification: assembled prompt exceeds budget.',
          );
          omitted++;
          continue;
        }
        context = enriched;
        // A quoted rule shows the rule exists, not that the code breaks it.
        if (!rules.has(item)) sourceContext = joinContext(sourceContext, item);
        packed.add(item);
      }
      if (omitted) context = joinContext(context, verifierOmissionNote(omitted));
      const targetSources = new Map<Finding, Promise<string>>();
      const sourceFor = (target: Finding) => {
        if (!targetSources.has(target))
          targetSources.set(
            target,
            (async () =>
              joinContext(
                await (params.sourceContext?.([target]) ??
                  buildFindingSourceContext(params.workspace, [target])),
                preparedSources.get(target) ?? '',
                ...extras[targets.indexOf(target)].packs.filter((item) => packed.has(item)),
              ))(),
          );
        return targetSources.get(target)!;
      };
      if (params.verificationRetrieval) {
        let omittedState = false;
        const packets = await Promise.all(
          targets.map(async (target) => {
            const supplied = await sourceFor(target).catch(() => undefined);
            const packet = await evidence!.prepare(
              [target],
              joinContext(params.contextForTargets?.([target]) ?? params.prContext, supplied ?? ''),
              computeEvidenceTimeoutMs(
                params.timeoutMs === undefined
                  ? undefined
                  : params.timeoutMs - (Date.now() - startedAt),
              ),
            );
            return { target, supplied, packet };
          }),
        );
        for (const { target, supplied, packet } of packets) {
          const enriched = joinContext(context, packet);
          if (fits(joinContext(enriched, STATE_EVIDENCE_OMISSION), false)) {
            context = enriched;
            sourceContext = joinContext(sourceContext, packet);
            if (supplied !== undefined)
              targetSources.set(target, Promise.resolve(joinContext(supplied, packet)));
          } else omittedState = true;
        }
        if (omittedState) {
          context = joinContext(context, STATE_EVIDENCE_OMISSION);
          params.log('State-producing source omitted: assembled prompt exceeds budget.');
        }
      }
      if (!fits(context, false)) {
        if (size > 1) {
          batchSize = Math.ceil(size / 2);
          continue;
        }
        throw new Error(
          'Finding verification context and required omission notices exceed the prompt budget.',
        );
      }
      if (params.generateVerificationSupport) {
        const enriched = joinContext(VERIFICATION_SUPPORT_PROMPT, context);
        if (fits(enriched, false)) context = enriched;
        else params.log('Optional verification support instructions omitted: prompt budget full.');
      }
      batchSize = size;
      const remaining = () =>
        params.timeoutMs === undefined
          ? undefined
          : Math.max(0, params.timeoutMs - (Date.now() - startedAt));
      if (remaining() === 0) throw new Error('Finding verification budget exhausted.');
      if (params.previewPrompt) {
        params.previewPrompt(
          assembleFindingVerificationPrompt(
            context,
            marked(targets),
            Boolean(params.toolLessFirst || params.toolLessOnly),
            params.verificationProof,
          ),
        );
        offset += size;
        continue;
      }
      const verify = (findings: Finding[], mode?: 'single-shot' | 'capped') => {
        attempted = true;
        const call = () =>
          params.backend.runFindingVerification(
            params.model,
            context,
            marked(findings),
            params.log,
            remaining(),
            params.onTokenUsage,
            params.modelOptions,
            mode,
            params.verificationProof,
          );
        return params.jevShadow
          ? params.jevShadow.time(mode === 'capped' ? secondPass : firstPass, call)
          : call();
      };
      const check = async (verdict: FindingVerdictList[number], suppliedOnly = false) => {
        const target = targets[verdict.index];
        let result = checkConfirmationEvidence(verdict, sourceContext);
        const body = params.pullBody ?? '';
        if (target)
          result = checkDescriptionVerdict(result, target, {
            body,
            truncated: truncatePrBody(body) !== body,
            statementRule: allegesPrStatement(target, extras[verdict.index].rules),
          });
        if (params.verificationProof)
          result = await evidence!.check(result, target, suppliedOnly ? sourceContext : undefined);
        if (result.verdict === 'confirmed' && result.finding && target) {
          try {
            result = checkConfirmationEvidence(result, await sourceFor(target));
          } catch {
            result = {
              index: verdict.index,
              verdict: 'uncertain',
              unavailable: true,
              reason: 'Target source validation did not complete.',
            };
          }
        }
        if (target && result.verdict === 'confirmed' && !result.unavailable && result.support) {
          evidence ??= new VerificationEvidence(params.workspace);
          result = await evidence.support(
            result,
            target,
            suppliedOnly || params.toolLessOnly ? sourceContext : undefined,
          );
        }
        return result;
      };
      let batch: FindingVerdictList | undefined;
      if (params.toolLessFirst) {
        // Another wave may have taken the slots since the shards were planned.
        const parallel = pairPasses && (params.backend.freeSessions?.() ?? 0) >= 2;
        if (parallel) params.log('Verifying with and without tools at the same time.');
        const passes = await runVerificationPasses({
          targets,
          parallel,
          confirm: async () => {
            const first = await verify(targets, 'single-shot').catch((error: unknown) => {
              params.log(
                `(tool-less verification failed: ${error instanceof Error ? error.message : String(error)})`,
              );
              return undefined;
            });
            // Only an accepted tool-less confirmation is final: a refutation without a lookup could drop a real bug.
            const confirmed = (
              await Promise.all((first ?? []).map((verdict) => check(verdict, true)))
            ).filter(
              (verdict) =>
                verdict.verdict === 'confirmed' && resolvesFinding(targets[verdict.index], verdict),
            );
            const rest = targets.filter((_, index) => !confirmed.some((v) => v.index === index));
            rechecked = rest;
            const why = recheckReasons(
              rest.map(
                (target) => first?.find((v) => v.index === targets.indexOf(target))?.verdict,
              ),
            );
            params.log(
              `Tool-less verification confirmed ${confirmed.length}/${targets.length}; re-checking ${rest.length} with tools${why ? ` (${why})` : ''}.`,
            );
            return confirmed;
          },
          recheck: (list, signal) =>
            signal
              ? opencodeTask.run({ signal }, () => verify(list, 'capped'))
              : verify(list, 'capped'),
        });
        failure ??= passes.failure;
        batch = [
          ...passes.confirmed,
          ...(await Promise.all(passes.rechecked.map((verdict) => check(verdict)))),
        ].map(refutedBy('tools'));
      } else {
        const result = await verify(targets, params.toolLessOnly ? 'single-shot' : undefined);
        batch =
          result &&
          (await Promise.all(result.map((v) => check(v, params.toolLessOnly)))).map(
            refutedBy(params.toolLessOnly ? 'tool-less' : 'tools'),
          );
      }
      if (!batch) throw new Error('Finding verification output unusable.');
      verdicts.push(...batch.map((verdict) => ({ ...verdict, index: verdict.index + offset })));
      if (batch.length < targets.length)
        failure ??= new Error('Finding verification returned incomplete verdicts.');
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      for (let index = offset; index < offset + size; index++)
        verdicts.push({
          index,
          verdict: 'uncertain',
          unavailable: true,
          reason: `Verification did not complete: ${error instanceof Error ? error.message : String(error)}`,
        });
      params.log(
        `(finding verification batch failed; keeping its findings unverified: ${error instanceof Error ? error.message : String(error)})`,
      );
      if (params.timeoutMs !== undefined && Date.now() - startedAt >= params.timeoutMs) break;
    } finally {
      if (attempted)
        void params.jevShadow?.record(targets, firstPass, secondPass, rechecked).catch(() => {});
    }
    offset += size;
  }
  return { verdicts, failure };
}

type FindingVerdictList = NonNullable<Awaited<ReturnType<ReviewBackend['runFindingVerification']>>>;

const refutedBy =
  (pass: NonNullable<FindingVerdict['refutedBy']>) =>
  (verdict: FindingVerdict): FindingVerdict =>
    verdict.verdict === 'refuted' ? { ...verdict, refutedBy: pass } : verdict;

function logVerdictOutcomes(
  application: Pick<VerdictApplication, 'dropped' | 'demoted'>,
  log: (msg: string) => void,
  refuted: VerdictApplication['dropped'],
): void {
  refuted.push(...application.dropped);
  for (const { finding, reason } of application.dropped) {
    log(
      `Dropped refuted finding ${formatFindingLocation(finding)} "${finding.title}".${reason ? ` Reason: ${reason}` : ''}`,
    );
  }
  for (const { finding, reason } of application.demoted) {
    log(
      `Marked uncertain finding ${formatFindingLocation(finding)} "${finding.title}" as unverified.${reason ? ` Reason: ${reason}` : ''}`,
    );
  }
}

function formatInlineFinding(finding: Finding): string {
  const indentedBody = finding.body.replace(/\n/g, '\n  ');
  return `- ${formatFindingLocation(finding)} ${formatFindingLabel(finding)} ${finding.title}\n  ${indentedBody}`;
}

function formatAddressedPriorComment(comment: AddressedPriorComment): string {
  const commit = comment.addressedByCommit ? ` (${comment.addressedByCommit})` : '';
  return `- ${comment.id}${commit}`;
}

function joinContext(...parts: string[]): string {
  return parts.filter(Boolean).join('\n\n');
}

/**
 * The verifier's slim context (TASK-065, JBOT_VERIFIER_SLIM_CONTEXT): the
 * claim-checking inputs — untrusted-input guard, PR title/body/diff scope,
 * linked issues, changed files, and the SAME full diff block the aux path
 * carries — without the commits, prior comments/threads, playbooks, and
 * summary instructions the verifier never cites. Exported for tests.
 */
export function buildSlimVerifierContext(params: {
  pullTitle: string;
  pullBody: string;
  changedFiles: string[];
  diffScope?: Parameters<typeof buildReviewContext>[0]['diffScope'];
  linkedIssues: LinkedIssue[];
  linkedIssuesOmitted: number;
  auxDiffBlockText: string;
}): string {
  return joinContext(
    UNTRUSTED_PR_CONTENT_NOTE,
    buildReviewContext({
      pullTitle: params.pullTitle,
      pullBody: params.pullBody,
      changedFiles: params.changedFiles,
      priorComments: [],
      commits: [],
      checkSummary: 'Omitted for verification.',
      guidelines: '',
      ...(params.diffScope ? { diffScope: params.diffScope } : {}),
      linkedIssues: params.linkedIssues,
      linkedIssuesOmitted: params.linkedIssuesOmitted,
    }),
    // Invariant #4: the slim contract names what it omitted.
    [
      '## Slim verification context',
      'Omitted for verification: commits, prior review comments, prior finding threads, review playbooks, and summary instructions. The findings under review were produced with that context.',
    ].join('\n'),
    params.auxDiffBlockText,
  );
}

/** Exported for retry-policy tests; runReviewPipeline is the only production caller. */
export async function runShardedReview(params: {
  backend: ReviewBackend;
  model: string;
  modelOptions?: Record<string, unknown>;
  guidelinesForPrompt: string;
  sweepGuidelines?: string;
  shardPlans: ShardPlan[];
  changedFiles: string[];
  timeoutMs?: number;
  /** Absolute run deadline (budget minus posting reserve); bounds retries. */
  deadlineAt?: number;
  evidenceQuotes?: boolean;
  embeddedFirstPrompt?: boolean;
  contextFirst?: boolean;
  /**
   * TASK-155: re-checks PR state before a retry of a long attempt; a returned
   * error aborts the run (thrown) instead of retrying against a stale head.
   * Absent in local mode.
   */
  staleCheck?: () => Promise<StaleReviewError | undefined>;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
  /** Content-addressed reuse of completed shard results. */
  cache?: { dir: string; headSha: string; config: string };
}): Promise<{ summary: string; findings: Finding[]; coverageGap?: IncompleteSession }> {
  const { backend, model, guidelinesForPrompt, shardPlans, timeoutMs, log } = params;
  const sharded = shardPlans.length > 1;
  const changed = new Set(params.changedFiles);

  // Simultaneous shard failures share one freshness fetch, but a LATER
  // failure re-checks: a head that moved after an earlier "fresh" answer must
  // still cancel the retry. A broken fetch fails open (never blocks a retry).
  let staleCheckInFlight: Promise<StaleReviewError | undefined> | undefined;
  const checkStale = (): Promise<StaleReviewError | undefined> => {
    if (!params.staleCheck) return Promise.resolve(undefined);
    staleCheckInFlight ??= params
      .staleCheck()
      .catch(() => undefined)
      .finally(() => {
        staleCheckInFlight = undefined;
      });
    return staleCheckInFlight;
  };

  const outcomes: ShardOutcome[] = await Promise.all(
    shardPlans.map(async (plan): Promise<ShardOutcome> => {
      const startedAt = Date.now();
      const promptBytes =
        plan.promptBytes ??
        Buffer.byteLength(
          assembleReviewPrompt(
            plan.context,
            guidelinesForPrompt,
            '',
            params.evidenceQuotes,
            params.embeddedFirstPrompt,
            {
              contextFirst: params.contextFirst,
              contextPack: plan.contextPack,
            },
          ),
        );
      const oversized = assembledContextWarning(plan.label, promptBytes);
      if (oversized) log(oversized);
      const cover = (state: 'completed' | 'partial' | 'failed', error?: unknown) =>
        params.onCoverage?.({
          session: plan.label,
          state,
          ...(error !== undefined ? { error } : {}),
          durationMs: Date.now() - startedAt,
          promptBytes,
          diff: plan.diffCoverage,
        });
      const fingerprint = params.cache
        ? shardFingerprint({
            headSha: params.cache.headSha,
            model,
            context: plan.context,
            guidelines: guidelinesForPrompt,
            evidenceQuotes: !!params.evidenceQuotes,
            config: params.sweepGuidelines
              ? JSON.stringify({
                  config: params.cache.config,
                  sweepGuidelines: params.sweepGuidelines,
                })
              : params.cache.config,
          })
        : undefined;
      if (params.cache && fingerprint) {
        const cached = loadCachedShardResult(params.cache.dir, fingerprint);
        if (cached) {
          log(`${plan.label}: reusing cached result for identical content (${fingerprint}).`);
          params.onCoverage?.({
            session: plan.label,
            state: 'reused',
            promptBytes,
            diff: plan.diffCoverage,
          });
          if (params.sweepGuidelines)
            params.onCoverage?.({ session: `guideline-sweep-${plan.label}`, state: 'reused' });
          return { plan, result: cached };
        }
      }
      let sweepComplete = !params.sweepGuidelines;
      const guidelineSweep = params.sweepGuidelines
        ? {
            guidelines: params.sweepGuidelines,
            onCoverage: (coverage: Parameters<SessionCoverageRecorder>[0]) => {
              sweepComplete = coverage.state === 'completed';
              params.onCoverage?.(coverage);
            },
          }
        : undefined;
      const persist = (result: ReviewResultLike, fingerprint: string | undefined) => {
        if (params.cache && fingerprint && sweepComplete) {
          saveShardResult(params.cache.dir, fingerprint, {
            summary: result.summary,
            findings: result.findings,
          });
        }
      };
      try {
        const result = await backend.runReview(model, plan.context, guidelinesForPrompt, log, {
          label: plan.label,
          skipUpstreamRetry: true,
          modelOptions: params.modelOptions,
          guidelineSweep,
          deadlineAt: params.deadlineAt,
          timeoutMs,
          onTokenUsage: params.onTokenUsage,
          evidenceQuotes: params.evidenceQuotes,
          embeddedFirstPrompt: params.embeddedFirstPrompt,
          contextFirst: params.contextFirst,
          contextPack: plan.contextPack,
        });
        if (!result.partial) persist(result, fingerprint);
        cover(result.partial ? 'partial' : 'completed');
        return { plan, result };
      } catch (error) {
        // One retry per shard in a fresh session, for ANY failure: upstream
        // streams drop ("Upstream idle timeout exceeded"), providers blip,
        // and a shard that died early still has budget left.
        // The failed primary attempt gets its row HERE, once for every
        // sub-path below — a later complete must not erase its trace.
        cover('failed', error);
        // TASK-150: a deterministic failure re-buys the identical error for up
        // to another finder window; only plausibly-transient classes retry.
        const { failureClass, retryable } = classifyMainShardFailure(error);
        if (!retryable) {
          log(
            `${plan.label} failed with a non-retryable ${failureClass} error; skipping the retry.`,
          );
          return { plan, error };
        }
        // TASK-155: a long attempt leaves room for the PR to merge, close, or
        // move; re-check before spending another window on a stale head.
        if (Date.now() - startedAt > STALE_CHECK_MIN_ATTEMPT_MS) {
          const stale = await checkStale();
          if (stale) throw stale;
        }
        const retryTimeoutMs = computeRetryTimeoutMs(params.deadlineAt, Date.now(), timeoutMs);
        if (retryTimeoutMs === 0) {
          log(
            `${plan.label} failed with no budget left for a retry: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { plan, error };
        }
        log(
          `${plan.label} failed; retrying once in a fresh session: ${error instanceof Error ? error.message : String(error)}`,
        );
        const retryStartedAt = Date.now();
        const coverRetry = (state: 'completed' | 'partial' | 'failed', retryError?: unknown) =>
          params.onCoverage?.({
            session: `${plan.label}-retry`,
            state,
            ...(retryError !== undefined ? { error: retryError } : {}),
            durationMs: Date.now() - retryStartedAt,
            promptBytes,
            diff: plan.diffCoverage,
          });
        try {
          const result = await backend.runReview(model, plan.context, guidelinesForPrompt, log, {
            label: `${plan.label}-retry`,
            modelOptions: params.modelOptions,
            guidelineSweep,
            deadlineAt: params.deadlineAt,
            timeoutMs: retryTimeoutMs,
            onTokenUsage: params.onTokenUsage,
            evidenceQuotes: params.evidenceQuotes,
            embeddedFirstPrompt: params.embeddedFirstPrompt,
            contextFirst: params.contextFirst,
            contextPack: plan.contextPack,
          });
          if (!result.partial) persist(result, fingerprint);
          coverRetry(result.partial ? 'partial' : 'completed');
          return { plan, result };
        } catch (retryError) {
          coverRetry('failed', retryError);
          return { plan, error: retryError };
        }
      }
    }),
  );

  const completed = new Set(
    outcomes.filter((o) => o.result && !o.result.partial).map((o) => o.plan.label),
  );
  const delivery = reviewDelivery(shardPlans, completed);
  if (delivery.expectedHunks) {
    log(`Diff delivery: ${JSON.stringify(delivery)}`);
    params.onCoverage?.({
      session: 'diff-delivery',
      state: delivery.incompleteTasks ? 'partial' : 'completed',
      delivery,
    });
  }
  const failures = outcomes.filter((outcome) => !completed.has(outcome.plan.label));
  // A page cut off, timed out or empty posts what the run recovered under a
  // coverage notice; any other failure still refuses partial coverage.
  const cutOff = (outcome: ShardOutcome) =>
    outcome.result !== undefined ||
    ['timeout', 'empty-review'].includes(classifyMainShardFailure(outcome.error).failureClass);
  for (const failure of failures) {
    log(
      failure.result
        ? `${failure.plan.label} was cut off; keeping its ${failure.result.findings.length} recovered finding(s).`
        : `${failure.plan.label} ${cutOff(failure) ? 'was cut off' : 'failed permanently'}: ${
            failure.error instanceof Error ? failure.error.message : String(failure.error)
          }`,
    );
  }
  const hardFailures = failures.filter((failure) => !cutOff(failure));
  if (hardFailures.length > 0) {
    const message = buildMainShardFailureMessage(
      hardFailures.length,
      shardPlans.length,
      hardFailures[0].error,
    );
    const rejection = hardFailures
      .map((failure) => classifyProviderRejection(failure.error ?? ''))
      .find(Boolean);
    throw rejection ? new ModelRejectedError(message, [{ model, rejection }]) : new Error(message);
  }

  const successes = outcomes.filter((outcome) => outcome.result !== undefined);
  const findings = successes.flatMap(({ plan, result }) => {
    if (!sharded) return result.findings;
    // Anchoring clamp: findings in another shard's changed file are that
    // shard's to report. Findings outside the changed set (orphaned notes)
    // pass through and dedupe by path:line.
    const kept = clampFindingsToFiles(result.findings, plan.assignedFiles, changed);
    const clamped = result.findings.length - kept.length;
    if (clamped > 0) {
      log(`${plan.label}: dropped ${clamped} finding(s) anchored outside its assigned files.`);
    }
    return kept;
  });

  const summaryParts = successes.map(({ result }) => result.summary).filter(Boolean);
  const summary = condenseSummary(summaryParts);
  if (!failures.length) return { summary, findings };
  const reason = describeMainCoverageGap(
    failures.length,
    shardPlans.length,
    uncoveredFiles(shardPlans, completed),
  );
  return { summary, findings, coverageGap: { label: 'review', reason } };
}

export function buildMainShardFailureMessage(
  failedCount: number,
  totalCount: number,
  firstError: unknown,
): string {
  const reason =
    firstError instanceof Error
      ? firstError.message
      : firstError === undefined
        ? 'unknown error'
        : String(firstError);
  return `${failedCount} of ${totalCount} main review shard(s) failed; refusing to post partial review coverage. First failure: ${reason}`;
}

interface ReviewResultLike {
  partial?: boolean;
  summary: string;
  findings: Finding[];
}

type ShardOutcome =
  | { plan: ShardPlan; result: ReviewResultLike; error?: undefined }
  | { plan: ShardPlan; error: unknown; result?: undefined };

export interface ReviewTokenUsage {
  models: string[];
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  /** Per model: decoded tokens and API time, from sessions that reported timing. */
  generation?: Record<string, { tokens: number; ms: number }>;
  costUsd?: number;
  estimatedCostUsd?: number;
  creditCost?: number;
  acuCost?: number;
}

function createReviewTokenUsageAccumulator(): {
  add: (usage: PromptTokenUsage, model: string) => void;
  snapshot: () => ReviewTokenUsage | undefined;
} {
  let total: ReviewTokenUsage | undefined;
  const models = new Set<string>();
  return {
    add: (usage: PromptTokenUsage, model: string) => {
      total ??= { models: [], input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
      models.add(model);
      total.input += usage.input;
      total.output += usage.output;
      total.reasoning += usage.reasoning;
      total.cacheRead += usage.cacheRead;
      total.cacheWrite += usage.cacheWrite;
      if (usage.generationMs && usage.generationMs > 0) {
        total.generation ??= {};
        const entry = (total.generation[model] ??= { tokens: 0, ms: 0 });
        entry.tokens += usage.output + usage.reasoning;
        entry.ms += usage.generationMs;
      }
      if (isFiniteNumber(usage.costUsd)) {
        total.costUsd = (total.costUsd ?? 0) + usage.costUsd;
      }
      if (isFiniteNumber(usage.estimatedCostUsd)) {
        total.estimatedCostUsd = (total.estimatedCostUsd ?? 0) + usage.estimatedCostUsd;
      }
      if (isFiniteNumber(usage.creditCost)) {
        total.creditCost = (total.creditCost ?? 0) + usage.creditCost;
      }
      if (isFiniteNumber(usage.acuCost)) total.acuCost = (total.acuCost ?? 0) + usage.acuCost;
    },
    snapshot: () => (total ? { ...total, models: [...models] } : undefined),
  };
}

/**
 * The changes-since-last-review pass runs only on a re-review with a real
 * delta: prior jbot reviews exist AND the latest reviewed head differs from the
 * current head. First review or unchanged head → skip (block omitted).
 */
export function shouldSummarizeChangesSinceLastReview(
  priorComments: string[],
  headSha?: string,
): boolean {
  const priorJbotReviews = priorComments.filter(isJbotReviewBody);
  if (priorJbotReviews.length === 0) return false;
  const latestReviewedHead = findLatestReviewedHead(priorJbotReviews);
  return Boolean(latestReviewedHead && headSha && latestReviewedHead !== headSha);
}

/**
 * Summary-field instructions ONLY. This block must never narrow review
 * scope: an earlier wording ("summarize only what changed since the latest
 * reviewed head... use git log/diff for prior..head") leaked into review
 * behavior on small models, which then reviewed only the delta and missed
 * cross-commit bugs — the single biggest recall gap versus competitor bots.
 */
export function buildSummaryScopeBlock(): string {
  return [
    '## Summary instructions',
    '- These instructions affect ONLY the text of the "summary" field. They never change what you review: findings always come from the complete PR diff.',
    '- Prefer concise Markdown bullet points in the "summary" field when they make the review easier to scan.',
    '- Summarize your review conclusions for the changes you examined. Do not restate the overall PR; a separate "Changes since last review" note covers what changed.',
  ].join('\n');
}

function findLatestReviewedHead(priorJbotReviews: string[]): string | undefined {
  for (const review of [...priorJbotReviews].reverse()) {
    const reviewedHeadLine = review.match(/\*\*Reviewed head:\*\*([^\n]+)/i);
    const reviewedHeadText = reviewedHeadLine?.[1] ?? '';
    const match =
      reviewedHeadText.match(/\/commit\/([0-9a-f]{40})\b/i) ??
      reviewedHeadText.match(/`([0-9a-f]{7,40})`/i);
    if (match) return match[1];
  }
  return undefined;
}

async function safeListPriorJbotThreads(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  log: (msg: string) => void,
): Promise<PriorJbotThreads & { lookupSucceeded: boolean }> {
  try {
    return {
      ...(await listPriorJbotThreads(octokit, owner, repo, pullNumber)),
      lookupSucceeded: true,
    };
  } catch (error) {
    log(
      `Prior jbot-review thread lookup skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      threads: [],
      reviewGroups: [],
      unresolvedAddressedThreadIds: [],
      outcomes: [],
      lookupSucceeded: false,
    };
  }
}

/** Intent context is a recall supplement — its lookup must never fail the run. */
async function safeListClosingIssues(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  log: (msg: string) => void,
): Promise<{ issues: LinkedIssue[]; omitted: number }> {
  try {
    const result = await listClosingIssues(octokit, owner, repo, pullNumber);
    if (result.issues.length > 0) {
      log(
        `Linked issues for intent context: ${result.issues
          .map((issue) => `#${issue.number}`)
          .join(', ')}${result.omitted > 0 ? ` (+${result.omitted} not embedded)` : ''}.`,
      );
    }
    return result;
  } catch (error) {
    log(`Linked-issue lookup skipped: ${error instanceof Error ? error.message : String(error)}`);
    return { issues: [], omitted: 0 };
  }
}

function startAddressedPriorCommentsCheck(params: {
  backend: ReviewBackend;
  model: string;
  prContext: string;
  priorJbotThreads: PriorJbotThread[];
  timeoutMs?: number;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
}): Promise<AddressedPriorComment[]> {
  const session = 'addressed-prior-comments';
  if (params.priorJbotThreads.length === 0) {
    params.onCoverage?.({ session, state: 'skipped' });
    return Promise.resolve([]);
  }

  const startedAt = Date.now();
  params.log('Starting addressed-prior-comments check in parallel.');
  return params.backend
    .runAddressedPriorCommentsCheck(
      params.model,
      params.prContext,
      params.log,
      params.timeoutMs,
      params.onTokenUsage,
    )
    .then((independentlyAddressed) => {
      params.log(
        `Addressed-prior-comments check complete: ${independentlyAddressed.length} addressed prior comment(s)`,
      );
      params.onCoverage?.({ session, state: 'completed', durationMs: Date.now() - startedAt });
      return independentlyAddressed;
    })
    .catch((error) => {
      params.log(
        `(skipped addressed-prior-comments check: ${error instanceof Error ? error.message : String(error)})`,
      );
      params.onCoverage?.({ session, state: 'failed', error, durationMs: Date.now() - startedAt });
      return [];
    });
}

/**
 * Summarizes the reviewed..head delta once for the whole PR (non-finder pass).
 * Fail-open: any failure (git, backend, parse) resolves to '' so the block is
 * simply omitted. Enabled only on a re-review with a real delta.
 */
export function startChangesSinceLastReviewSummary(params: {
  backend: ReviewBackend;
  model: string;
  workspace: string;
  embedDiff: boolean;
  reviewedHead?: string;
  headSha?: string;
  baseSha?: string;
  enabled: boolean;
  isAbandoned: () => boolean;
  timeoutMs?: number;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
}): Promise<string> {
  if (params.isAbandoned()) return Promise.resolve('');
  const session = 'changes-since-last-review';
  if (!params.enabled || !params.reviewedHead || !params.headSha) {
    params.onCoverage?.({ session, state: 'skipped' });
    return Promise.resolve('');
  }
  const reviewedHead = params.reviewedHead;
  const headSha = params.headSha;
  const startedAt = Date.now();
  let modelRan = false;
  params.log('Starting changes-since-last-review summary in parallel.');
  return (async () => {
    const deltaContext = await collectChangesSinceContext(
      params.workspace,
      reviewedHead,
      headSha,
      params.embedDiff,
      params.baseSha,
    );
    if (params.isAbandoned()) return '';
    if (deltaContext === undefined) {
      params.log('changes-since-last-review skipped: no commits since last reviewed head.');
      return '';
    }
    modelRan = true;
    return params.backend.runChangesSinceLastReview(
      params.model,
      deltaContext,
      params.log,
      params.timeoutMs,
      params.onTokenUsage,
    );
  })()
    .then((text) => {
      params.log(`changes-since-last-review summary complete: ${text.length} chars`);
      params.onCoverage?.(
        modelRan
          ? { session, state: 'completed', durationMs: Date.now() - startedAt }
          : { session, state: 'skipped' },
      );
      return text;
    })
    .catch((error) => {
      params.log(
        `(skipped changes-since-last-review summary: ${error instanceof Error ? error.message : String(error)})`,
      );
      // A git failure before any model session is a skip, not a failed model
      // session — that distinction is what modelRan exists for.
      params.onCoverage?.(
        modelRan
          ? { session, state: 'failed', error, durationMs: Date.now() - startedAt }
          : { session, state: 'skipped' },
      );
      return '';
    });
}

export function startGuidelineComplianceCheck(params: {
  backend: ReviewBackend;
  model: string;
  prContext: string;
  guidelinesForPrompt: string;
  plans?: () => ShardPlan[] | Promise<ShardPlan[]>;
  /** Every PR file; findings on one outside the pages are left to an earlier pass. */
  diffFiles?: string[];
  hasGuidelines: boolean;
  enabled: boolean;
  modelOptions?: Record<string, unknown>;
  timeoutMs?: number;
  log: (msg: string) => void;
  onTokenUsage?: TokenUsageRecorder;
  onCoverage?: SessionCoverageRecorder;
  onFindings?: (findings: Finding[]) => void;
  onQueued?: (session: string) => void;
}): Promise<Finding[]> {
  const session = 'guideline-compliance';
  if (!params.enabled) {
    params.onQueued?.(session);
    params.onCoverage?.({ session, state: 'skipped' });
    return Promise.resolve([]);
  }
  if (!params.hasGuidelines) {
    params.log('Guideline-compliance check skipped: no repository guidelines discovered.');
    params.onQueued?.(session);
    params.onCoverage?.({ session, state: 'skipped' });
    return Promise.resolve([]);
  }

  const startedAt = Date.now();
  params.log('Starting guideline-compliance check in parallel.');
  let partial = false;
  return Promise.resolve()
    .then(async () => {
      const plans: Array<Pick<ShardPlan, 'context'> & Partial<ShardPlan>> =
        await (params.plans?.() ?? [{ context: params.prContext }]);
      const changed = new Set(
        params.diffFiles ?? plans.flatMap((plan) => plan.assignedFiles ?? []),
      );
      const pending = Promise.all(
        plans.map(async (plan, page) => {
          const published = new Set<Finding>();
          const collect = (rows: Finding[]) => {
            const kept = clampFindingsToFiles(rows, plan.assignedFiles, changed);
            params.onFindings?.(kept.filter((row) => !published.has(row)));
            for (const row of kept) published.add(row);
            return [...published];
          };
          try {
            const findings = await params.backend.runGuidelineComplianceCheck(
              params.model,
              plan.context,
              plan.guidelines ?? params.guidelinesForPrompt,
              params.log,
              params.timeoutMs,
              params.onTokenUsage,
              params.modelOptions,
              // Only OpenCode keys its own rows by page; elsewhere a page label would split them.
              plans.length > 1 && params.backend.name === 'opencode'
                ? `${session}-page-${page + 1}`
                : undefined,
              collect,
            );
            const kept = collect(findings);
            if (plans.length > 1)
              params.onCoverage?.({
                session: `${session}-page-${page + 1}`,
                state: 'completed',
                promptBytes: plan.promptBytes,
                diff: plan.diffCoverage,
              });
            return kept;
          } catch (error) {
            partial = true;
            params.log(
              `${session}-page-${page + 1} failed: ${truncateForLog(error instanceof Error ? error.message : String(error), 1000)}`,
            );
            params.onCoverage?.({ session: `${session}-page-${page + 1}`, state: 'failed', error });
            return collect(error instanceof IncompleteReviewError ? error.findings : []);
          }
        }),
      );
      params.onQueued?.(session);
      const results = await pending;
      return results.flat();
    })
    .then((findings) => {
      params.log(`Guideline-compliance check complete: ${findings.length} finding(s)`);
      params.onCoverage?.({
        session,
        state: partial ? 'partial' : 'completed',
        durationMs: Date.now() - startedAt,
      });
      return findings;
    })
    .catch((error) => {
      params.onQueued?.(session);
      params.log(
        `(skipped guideline-compliance check: ${error instanceof Error ? error.message : String(error)})`,
      );
      params.onCoverage?.({ session, state: 'failed', error, durationMs: Date.now() - startedAt });
      return [];
    });
}

async function acknowledgeAddressedPriorComments(params: {
  octokit: Octokit;
  threadResolutionOctokit?: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha?: string;
  priorJbotThreads: PriorJbotThread[];
  addressedPriorComments: AddressedPriorComment[];
  log: (msg: string) => void;
}): Promise<string[]> {
  // Returns the thread ids actually resolved this run — only a successful
  // resolve counts, so the reaction gate never trusts a reply/resolve that
  // failed to post. An already-resolved thread is handled by the gate's
  // isResolved check, so it is not included here.
  const resolved: string[] = [];
  if (params.addressedPriorComments.length === 0 || params.priorJbotThreads.length === 0) {
    return resolved;
  }

  const threadsById = new Map(params.priorJbotThreads.map((thread) => [thread.id, thread]));
  const seen = new Set<string>();
  for (const addressed of params.addressedPriorComments) {
    if (seen.has(addressed.id)) continue;
    seen.add(addressed.id);

    const thread = threadsById.get(addressed.id);
    if (!thread) {
      params.log(`Skipping addressed prior comment with unknown thread id: ${addressed.id}`);
      continue;
    }
    if (autoResolvableThreadIds([thread.id], [thread]).length === 0) {
      params.log(`Leaving grouped thread ${addressed.id} open: its other sites were not checked`);
      continue;
    }

    const addressedByCommit = addressed.addressedByCommit || params.headSha || 'the latest commit';
    try {
      await postAddressedThreadReply({
        octokit: params.octokit,
        owner: params.owner,
        repo: params.repo,
        pullNumber: params.pullNumber,
        thread,
        addressedByCommit,
      });
      params.log(`Posted addressed reply for prior thread ${thread.id}`);
    } catch (error) {
      // The reply is a courtesy; a failure must not block the resolve — always
      // try to close an addressed thread.
      params.log(
        `Failed to reply to addressed prior thread ${thread.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (thread.isResolved) continue;
    if (await resolveThreadBestEffort(params, thread.id)) resolved.push(thread.id);
  }
  return resolved;
}

/**
 * Resolves threads jbot already replied to as addressed but that never closed
 * (e.g. a prior run's resolve failed). Reply-free — the addressed marker is
 * already on the thread — so it just retries the resolve. Best-effort; returns
 * the ids actually resolved this run.
 */
async function resolveUnresolvedAddressedThreads(params: {
  octokit: Octokit;
  threadResolutionOctokit?: Octokit;
  threadIds: string[];
  log: (msg: string) => void;
}): Promise<string[]> {
  const resolved: string[] = [];
  for (const threadId of params.threadIds) {
    if (await resolveThreadBestEffort(params, threadId)) resolved.push(threadId);
  }
  return resolved;
}

async function finalizeResolvedReviews(params: {
  octokit: Octokit;
  threadResolutionOctokit?: Octokit;
  owner: string;
  repo: string;
  pullNumber: number;
  reviews: readonly JbotReviewGroup[];
  resolvedThisRun: readonly string[];
  log: (msg: string) => void;
}): Promise<number[]> {
  const finalized: number[] = [];
  for (const review of selectResolvedJbotReviewsToFinalize(
    params.reviews,
    params.resolvedThisRun,
  )) {
    let failed = false;
    const body = compactJbotReviewBody(review.body, review.threads.length);
    if (body !== review.body) {
      try {
        await updateReviewBody(
          params.octokit,
          params.owner,
          params.repo,
          params.pullNumber,
          review.id,
          body,
        );
        params.log(`Compacted resolved jbot-review ${review.id}.`);
      } catch (error) {
        failed = true;
        params.log(
          `Failed to compact resolved jbot-review ${review.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!review.isMinimized) {
      try {
        await minimizePullRequestReview(
          params.threadResolutionOctokit ?? params.octokit,
          review.nodeId,
        );
        params.log(`Minimized resolved jbot-review ${review.id}.`);
      } catch (error) {
        failed = true;
        params.log(
          `Failed to minimize resolved jbot-review ${review.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (!failed) finalized.push(review.id);
  }
  return finalized;
}

/** Collapses earlier "no new findings" reviews so re-runs don't stack them. Best-effort. */
async function minimizeSupersededCleanReviews(
  octokit: Octokit,
  reviews: readonly JbotReviewGroup[],
  log: (msg: string) => void,
): Promise<void> {
  for (const review of selectSupersededCleanJbotReviews(
    reviews,
    (body) => (reviewBaseline(body)?.recheck?.length ?? 0) > 0,
  )) {
    try {
      await minimizePullRequestReview(octokit, review.nodeId, 'OUTDATED');
      log(`Minimized superseded clean jbot-review ${review.id}.`);
    } catch (error) {
      log(
        `Failed to minimize superseded clean jbot-review ${review.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Shared resolve with the permission hint. Returns whether it resolved. */
async function resolveThreadBestEffort(
  params: { octokit: Octokit; threadResolutionOctokit?: Octokit; log: (msg: string) => void },
  threadId: string,
): Promise<boolean> {
  try {
    await resolveReviewThread(params.threadResolutionOctokit ?? params.octokit, threadId);
    params.log(`Resolved prior jbot-review thread ${threadId}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint =
      !params.threadResolutionOctokit && isResourceNotAccessibleByIntegration(message)
        ? ' Set the thread-resolution-token input to a token that can resolve review threads.'
        : '';
    params.log(`Failed to resolve prior jbot-review thread ${threadId}: ${message}${hint}`);
    return false;
  }
}

function isResourceNotAccessibleByIntegration(message: string): boolean {
  return message.toLowerCase().includes('resource not accessible by integration');
}

export function buildBody(
  changesSinceLastReview: string,
  summary: string,
  all: Finding[],
  orphaned: Finding[],
  model: string,
  owner: string,
  repo: string,
  headSha?: string,
  tokenUsage?: ReviewTokenUsage,
  engineByModel?: Record<string, string>,
  reasoningEffort?: string,
  incompleteSessions: readonly IncompleteSession[] = [],
  experiment?: {
    auxiliaryBaselines: AuxiliaryBaseline[];
    diagnosticsUrl?: string;
    reviewScope?: { mode: 'full' | 'incremental'; files: number; totalFiles: number };
    complianceScope?: { files: number; totalFiles: number; reviewedHead: string };
    rulesOnlyTests?: string[];
    /** An incremental review's files, so a later run judges body-only repeats per file. */
    coveredFiles?: string[];
    baseline?: ReviewBaseline;
    carry?: CarryPlan;
    /** How many of the last `orphaned` findings GitHub did not confirm inline. */
    undelivered?: number;
  },
): string {
  const total = all.length;
  const lines = ['## J-Bot Code Review', ''];
  if (experiment?.reviewScope?.mode === 'incremental')
    lines.push(
      `**Scope:** Incremental follow-up; ${experiment.reviewScope.files} of ${experiment.reviewScope.totalFiles} PR files re-reviewed, including related earlier changes.`,
      '',
    );
  const recheck = experiment?.complianceScope;
  if (recheck) {
    const since = `[\`${recheck.reviewedHead.slice(0, 12)}\`](https://github.com/${owner}/${repo}/commit/${recheck.reviewedHead})`;
    lines.push(
      recheck.files
        ? `**Guideline compliance:** re-checked ${recheck.files} of ${recheck.totalFiles} files; the others have the same edits as at ${since} and keep that review's results.`
        : `**Guideline compliance:** every file has the same edits as at ${since}, so that review's results stand.`,
      '',
    );
  }
  const rulesOnlyTests = experiment?.rulesOnlyTests;
  if (rulesOnlyTests?.length) {
    const checked = !incompleteSessions.some(
      ({ label }) => label.replace(/-page-\d+$/, '') === 'guideline-compliance',
    );
    lines.push(
      `**Rules-only tests:** ${rulesOnlyTests.length} new test file(s) skipped the deep review; ${
        checked
          ? 'the guideline pass checked them'
          : 'the guideline pass did not finish, so they got no review this run'
      }: ${formatFileList(rulesOnlyTests.map((path) => `\`${path}\``))}.`,
      '',
    );
  }
  const coverageNotice = formatIncompleteCoverage(incompleteSessions);
  if (coverageNotice) lines.push(coverageNotice, '');
  if (changesSinceLastReview.trim()) {
    lines.push(
      '**Changes since last review**',
      '',
      neutralizeMarkers(changesSinceLastReview.trim()),
      '',
    );
  }
  // A clean review's per-shard verification narrative is low-value restatement:
  // the verdict lines and "No new findings" below already convey "clean", and on
  // multi-shard runs that narrative overlaps across shards (the dogfood verbosity
  // we are cutting). Render the grouped summary only when findings exist AND the
  // summary survives all-clear suppression — a single trivial finding must not
  // unlock a wall of "looks correct" prose, and an empty/fully-suppressed summary
  // renders nothing rather than a filler placeholder. The "Changes since last
  // review" block above is independent and still renders on re-reviews.
  const renderedSummary =
    !all.some(isUnresolvedFinding) && summary.trim()
      ? formatSummaryMarkdown(neutralizeMarkers(summary), { suppressNoFindingVerdicts: true })
      : '';
  if (total > 0 && renderedSummary.trim()) {
    lines.push(renderedSummary, '');
  }
  const guidance = getMergeGuidance(all, Boolean(coverageNotice));
  lines.push(`**Review state:** ${guidance.state}`, '');
  lines.push(`**Merge guidance:** ${guidance.mergeGuidance}`, '');
  if (headSha) {
    lines.push(
      `**Reviewed head:** [\`${headSha.slice(0, 12)}\`](https://github.com/${owner}/${repo}/commit/${headSha})`,
      '',
    );
  }
  if (total === 0) {
    lines.push(coverageNotice ? '_No findings from completed passes._' : '✅ _No new findings._');
  } else {
    lines.push('### Findings Summary', '', ...buildSeverityTable(all), '');
  }
  const orphanedSection = renderOrphanedSection(
    orphaned.filter((finding) => !isUnresolvedFinding(finding)),
    experiment?.undelivered,
  );
  if (orphanedSection.length > 0) lines.push(...orphanedSection);
  lines.push(
    ...renderUnverifiedSection(
      all.filter(isUnresolvedFinding),
      owner,
      repo,
      headSha,
      experiment?.diagnosticsUrl,
      process.env.GITHUB_SERVER_URL,
    ),
  );
  lines.push(...renderReviewMetadataBlock(model, tokenUsage, reasoningEffort));
  lines.push('', `<sup>${formatReviewedWith(model, tokenUsage, engineByModel)}</sup>`);
  // In the trailer, where newFindingCount reads it: every body-only and unverified site listed.
  const keys = bodyFindingMarker([
    ...orphaned.filter((finding) => !isUnresolvedFinding(finding)),
    ...all.filter(isUnresolvedFinding),
  ]);
  return withReviewCoverage(
    withReviewBaseline(
      withAuxiliaryBaselines(
        withCarryMarker(
          [
            lines.join('\n'),
            keys,
            experiment?.coveredFiles ? coveredFilesMarker(experiment.coveredFiles) : '',
          ]
            .filter(Boolean)
            .join('\n'),
          headSha,
          all.filter(isUnresolvedFinding),
          experiment?.carry,
        ),
        experiment?.auxiliaryBaselines ?? [],
      ),
      experiment?.baseline,
    ),
    headSha,
    incompleteSessions.length === 0,
    experiment?.reviewScope?.mode,
  );
}

export function renderReviewMetadataBlock(
  model: string,
  tokenUsage?: ReviewTokenUsage,
  reasoningEffort?: string,
): string[] {
  if (!tokenUsage) return [];
  // The stamp renders inside a fenced block; anything but a plain tier token
  // (an operator-supplied oddity) is dropped rather than risking the fence.
  const effort =
    reasoningEffort && /^[A-Za-z0-9._-]{1,32}$/.test(reasoningEffort) ? reasoningEffort : undefined;
  const models = uniqueModels(model, tokenUsage.models);
  const tps = Object.entries(tokenUsage.generation ?? {}).flatMap(([usageModel, entry]) => {
    const value = decodeTps({ output: entry.tokens, reasoning: 0, generationMs: entry.ms });
    return value === undefined ? [] : [models.length === 1 ? `${value}` : `${usageModel} ${value}`];
  });
  return [
    '',
    '<details>',
    '<summary>Review metadata</summary>',
    '',
    '```text',
    models.length === 1 ? `model=${models[0]}` : `models=${models.join(', ')}`,
    ...(effort ? [`reasoning effort=${effort}`] : []),
    `input=${tokenUsage.input}`,
    `output=${tokenUsage.output}`,
    `reasoning=${tokenUsage.reasoning}`,
    `cache read=${tokenUsage.cacheRead}`,
    `cache write=${tokenUsage.cacheWrite}`,
    ...(tps.length > 0 ? [`decode tps=${tps.join(', ')}`] : []),
    ...(isFiniteNumber(tokenUsage.costUsd) ? [`cost usd=${tokenUsage.costUsd.toFixed(4)}`] : []),
    ...(isFiniteNumber(tokenUsage.estimatedCostUsd)
      ? [`estimated cost usd=${tokenUsage.estimatedCostUsd.toFixed(4)}`]
      : []),
    ...(isFiniteNumber(tokenUsage.creditCost)
      ? [`credit cost=${formatUsageCost(tokenUsage.creditCost)}`]
      : []),
    ...(isFiniteNumber(tokenUsage.acuCost)
      ? [`acu cost=${formatUsageCost(tokenUsage.acuCost)}`]
      : []),
    '```',
    '',
    '</details>',
  ];
}

export function formatReviewedWith(
  model: string,
  tokenUsage?: ReviewTokenUsage,
  // Model → SDK engine / CLI ('opencode', 'poolside', 'kilo', …), named explicitly.
  engineByModel?: Record<string, string>,
): string {
  const withEngine = (usageModel: string): string => {
    const engine = engineByModel?.[usageModel];
    return engine ? `\`${usageModel}\` via ${engine}` : `\`${usageModel}\``;
  };
  const auxiliaryModels = uniqueModels(model, tokenUsage?.models ?? []).filter(
    (usageModel) => usageModel !== model,
  );
  if (auxiliaryModels.length === 0) return `Reviewed with ${withEngine(model)}.`;
  return `Reviewed with ${withEngine(model)}; auxiliary sessions used ${auxiliaryModels.map(withEngine).join(', ')}.`;
}

function uniqueModels(primary: string, others: string[]): string[] {
  return [...new Set([primary, ...others])];
}
