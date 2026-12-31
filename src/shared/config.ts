import { parseModelName } from '@symma/protocol';
import { gatewayRoutedModels, remoteAcpConfigFromEnv } from './acp-remote.ts';

export interface ProviderConfig {
  defaultModel?: string;
  keyEnv: string;
  keyInput: string;
  fallbackKey?: { env: string; input: string };
  custom?: {
    name: string;
    baseURL: { env: string; input: string; default?: string };
  };
  promptCache?: boolean;
  sessionConcurrency?: number;
  models?: Record<string, ModelConfig>;
}

export interface ProviderCredentialSource {
  env: string;
  input: string;
}

// A key list's individual keys, not just the raw value. Exact-match redaction
// (`::add-mask::`, replaceAll) never matches the one key a run actually uses
// otherwise. JSON auth blobs hold commas too, so a split only counts when every
// part is a bare key — masking a `"type"` fragment would redact ordinary text.
const BARE_CREDENTIAL_KEY = /^[A-Za-z0-9._-]{16,}$/;

export function credentialSecretValues(value: string): string[] {
  // Empty segments drop here exactly as the key splitters drop them, so neither
  // a trailing comma nor surrounding space leaves the key itself unregistered.
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.every((part) => BARE_CREDENTIAL_KEY.test(part))) return [value];
  return [value, ...parts.filter((part) => part !== value)];
}

export function providerCredentialSources(config: ProviderConfig): ProviderCredentialSource[] {
  return [
    { env: config.keyEnv, input: config.keyInput },
    ...(config.fallbackKey ? [config.fallbackKey] : []),
  ];
}

export function resolveProviderCredential(
  config: ProviderConfig,
  read: (source: ProviderCredentialSource) => string | undefined,
): string {
  for (const source of providerCredentialSources(config)) {
    const value = read(source)?.trim();
    if (value) return value;
  }
  return '';
}

export interface ProviderCredential {
  apiKey: string;
  baseURL?: string;
}

/** Resolve the whole pool before selection so a missing local key cannot fail
 * only on runs that draw that provider. Gateway agents own their credentials. */
export function resolvePoolCredentials(
  pool: string[],
  read: (source: ProviderCredentialSource) => string | undefined,
  missingKeyHint = '',
): Map<string, ProviderCredential> {
  const credentials = new Map<string, ProviderCredential>();
  for (const model of pool) {
    const { providerID } = parseModelName(model);
    if (credentials.has(providerID)) continue;
    const config = providerConfig(providerID, model);
    if (gatewayRoutedModels([model]) && remoteAcpConfigFromEnv()) {
      credentials.set(providerID, { apiKey: '' });
      continue;
    }
    const apiKey = resolveProviderCredential(config, read);
    if (!apiKey) {
      const sources = providerCredentialSources(config)
        .map(({ input, env }) => `"${input}" or ${env}`)
        .join(', then fallback to ');
      throw new Error(
        `Missing key for provider "${providerID}", required by pooled model "${model}". ` +
          `Pass ${sources}.${missingKeyHint}`,
      );
    }
    credentials.set(providerID, {
      apiKey,
      baseURL: resolveProviderBaseURL(providerID, config, read),
    });
  }
  return credentials;
}

/**
 * Looks a provider up by id. `source` names the model ref the id was derived
 * from, so a run that dropped its provider input but kept an unqualified model
 * gets told where the unknown id came from.
 */
export function providerConfig(providerID: string, source?: string): ProviderConfig {
  const config = PROVIDERS[providerID];
  if (!config) {
    throw new Error(
      `Unknown provider "${providerID}"${source ? ` derived from model "${source}"` : ''}. ` +
        `Supported: ${Object.keys(PROVIDERS).join(', ')}.`,
    );
  }
  return config;
}

function reasoningOptions(providerID: string, effort: string): Record<string, unknown> {
  // Poolside manages reasoning itself, and a custom endpoint with no declared
  // catalog (openai-compatible) may reject provider-specific options.
  if (providerID === 'poolside') return { reasoningEffort: 'default' };
  const provider = PROVIDERS[providerID];
  return provider?.custom && !provider.defaultModel ? {} : { reasoningEffort: effort };
}

const LARGE_DIFF_PATCH_BYTES = 20 * 1024;

export function defaultModelOptions(
  providerID: string,
  modelID: string,
  patchBytes = 0,
): Record<string, unknown> {
  const config = modelConfigFor(providerID, modelID);
  return reasoningOptions(
    providerID,
    (patchBytes > LARGE_DIFF_PATCH_BYTES && config?.largeDiffReasoningEffort) ||
      (config?.defaultReasoningEffort ?? 'low'),
  );
}

const MAIN_REVIEW_REASONING = new Map([
  ['opencode-go/muse-spark-1.3-contributor', 'high'],
  ['commandcode/meta/muse-spark-1.3-contributor', 'high'],
  // A 2-PR screen found one more known issue per PR at high, for 1.3–1.7x wall.
  ['opencode-go/hy4-flash-free', 'high'],
  ['opencode-go/hy4-flash', 'high'],
]);

export function mainReviewModelOptions(
  model: string,
  modelOptions: Record<string, unknown>,
  explicit: boolean | undefined,
): Record<string, unknown> {
  const reasoningEffort = !explicit && MAIN_REVIEW_REASONING.get(model);
  return reasoningEffort ? { ...modelOptions, reasoningEffort } : modelOptions;
}

/**
 * A pin lets its compliance effort through by value, so every other session's
 * options (explicit main, a verifier derived below `high`) are re-pinned here.
 */
export function pinnedModelOptions<T extends Record<string, unknown> | undefined>(
  providerID: string,
  modelID: string,
  modelOptions: T,
): T {
  const config = modelConfigFor(providerID, modelID);
  return modelOptions &&
    config?.complianceReasoningEffort !== undefined &&
    modelOptions.reasoningEffort === config.complianceReasoningEffort
    ? { ...modelOptions, reasoningEffort: config.reasoningEfforts?.[0] }
    : modelOptions;
}

/** The main options once the diff size is known; an explicit model-options input stands, re-pinned. */
export function sizedModelOptions(
  providerID: string,
  modelID: string,
  patchBytes: number,
  modelOptions: Record<string, unknown>,
  explicit: boolean | undefined,
): Record<string, unknown> {
  if (explicit) return pinnedModelOptions(providerID, modelID, modelOptions);
  const sized = defaultModelOptions(providerID, modelID, patchBytes);
  return sized.reasoningEffort === modelOptions.reasoningEffort ? modelOptions : sized;
}

/**
 * Options are scoped per model id: auxiliary sessions using the main model
 * share its effort, including explicit overrides.
 */
/**
 * The aux model's options, or undefined when it shares the main model's entry
 * and therefore its effort. Identity is provider-scoped: two providers can
 * serve the same model id, and the aux one is routed separately.
 */
export function auxModelOptionsFor(
  providerID: string,
  modelID: string,
  auxProviderID: string,
  auxModelID: string,
  patchBytes = 0,
): Record<string, unknown> | undefined {
  if (auxProviderID === providerID && auxModelID === modelID) return undefined;
  return defaultModelOptions(auxProviderID, auxModelID, patchBytes);
}

export function needsAuxOpencodeConfig(
  providerID: string,
  modelID: string,
  auxProviderID: string,
  auxModelID: string,
): boolean {
  return (
    auxProviderID !== providerID ||
    (auxModelID !== modelID && Boolean(PROVIDERS[providerID]?.custom))
  );
}

export function resolveProviderBaseURL(
  providerID: string,
  config: ProviderConfig,
  read: (source: { env: string; input: string }) => string | undefined,
): string | undefined {
  const source = config.custom?.baseURL;
  if (!source) return undefined;
  const value = read(source)?.trim() || source.default;
  if (!value) {
    throw new Error(
      `Missing base URL for provider "${providerID}". Pass "${source.input}" or ${source.env}.`,
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid base URL for provider "${providerID}": expected an absolute URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid base URL for provider "${providerID}": expected http:// or https://.`);
  }
  return value;
}

export interface ModelConfig {
  /**
   * Whether opencode should send promptCacheKey for this model. Defaults true
   * when omitted; false entries are seeded from Models.dev family metadata.
   */
  promptCache?: boolean;
  /**
   * Reasoning efforts this model accepts. Omitted means every effort is fine;
   * a request outside the list is clamped to the nearest supported tier
   * (ties upward) so the provider never rejects the call (TASK-157).
   */
  reasoningEfforts?: readonly string[];
  /**
   * False when the provider accepts no `tool_choice` but "auto". opencode sends
   * "none" on a step-capped agent's last step, so these models run uncapped.
   */
  forcedToolChoice?: boolean;
  /** Sends the lowest tier for an omitted effort or `none`, instead of the provider's own default. */
  effortRequired?: boolean;
  /** Effort when no model-options input is given, for a model that barely reasons at `low`. */
  defaultReasoningEffort?: string;
  /** The one effort a single-tier ladder lets through, so guideline compliance can stay cheap. */
  complianceReasoningEffort?: string;
  /** The default for diffs over LARGE_DIFF_PATCH_BYTES, when the usual one runs past the finder cap. */
  largeDiffReasoningEffort?: string;
}

const GLM_PROMPT_CACHE_UNSUPPORTED_MODELS = {
  'glm-5.1': { promptCache: false },
  'glm-5.2': { promptCache: false },
  'glm-5': { promptCache: false },
} satisfies Record<string, ModelConfig>;

// GLM 5.3 runs at `high` on every route and in every role but guideline compliance
// (`low`): two paired runs on one PR found 4–5 known issues at high vs 1–2 at low,
// and Mistral rejects `medium` for it.
const GLM_5_3 = {
  reasoningEfforts: ['high'],
  defaultReasoningEffort: 'high',
  complianceReasoningEffort: 'low',
} satisfies ModelConfig;

// In 8 paired reviews on Vibe, `high` found 9 known issues vs 5 at the default `low`, for ~10%
// more main time. No `medium`: dsh's pi-ai catalog rejects it, so a `high` main's verifier runs at `low`.
const DEEPSEEK_V4_1_FLASH = {
  reasoningEfforts: ['low', 'high'],
  effortRequired: true,
} satisfies ModelConfig;

/**
 * Models whose declared efforts are the only ones that work. The Zen stealth
 * models hard-400 on anything else ("[1210] This model always engages in
 * thinking and cannot be disabled; please use low, high, or max"), which no
 * retry recovers. mimo accepts `low` but silently collapses there (probed
 * 2026-08-22: empty or wrong output; correct at medium/high).
 */
const EFFORT_RESTRICTED_MODELS = {
  'x-preview-f': { reasoningEfforts: ['low', 'high', 'max'] },
  'ox-alpha': { reasoningEfforts: ['low', 'high', 'max'] },
  'omen-alpha': { reasoningEfforts: ['low', 'high', 'max'] },
  'mimo-v2.5': { reasoningEfforts: ['medium', 'high'] },
  'deepseek-v4.1-flash': DEEPSEEK_V4_1_FLASH,
  'deepseek-v4.1-flash-fast': DEEPSEEK_V4_1_FLASH,
  'deepseek-v4.1-flash-ultra-fast': DEEPSEEK_V4_1_FLASH,
  // Older DeepSeek models run at `low` in every role.
  'deepseek-v4-flash': { reasoningEfforts: ['low'] },
  'deepseek-v4-pro': { reasoningEfforts: ['low'] },
  // hy4 reasons the same at every effort but `none`, so the verifier rounds down to `low`.
  'hy4-flash': { reasoningEfforts: ['none', 'low', 'high'] },
  'glm-5.3': GLM_5_3,
  'glm-5.3-flash': GLM_5_3,
} satisfies Record<string, ModelConfig>;

// "only `"auto"` is supported for `tool_choice`" (opencode-go and Zen free, 2026-09-24; 1.2 on opencode-go, 2026-09-25; ember on Zen free, 2026-12-08).
const AUTO_TOOL_CHOICE_MODELS = {
  'muse-spark-1.2': { forcedToolChoice: false },
  'muse-spark-1.2-contributor': { forcedToolChoice: false },
  'muse-spark-1.3': { forcedToolChoice: false },
  'muse-spark-1.3-contributor': { forcedToolChoice: false },
  // High found 4/12 known issues in two 2-PR runs vs 3/12 at low, for ~20 s more per PR.
  'muse-ember-1.1': { forcedToolChoice: false, defaultReasoningEffort: 'high' },
} satisfies Record<string, ModelConfig>;

// Paired recall trials found more known defects at high effort, at greater latency.
const DEEP_DEFAULT_MODELS = {
  'space-bunny': { defaultReasoningEffort: 'high' },
} satisfies Record<string, ModelConfig>;

/**
 * Both Zen routes front one catalog, so a per-model quirk found on either
 * applies to both.
 */
const OPENCODE_ZEN_MODELS = {
  ...GLM_PROMPT_CACHE_UNSUPPORTED_MODELS,
  ...EFFORT_RESTRICTED_MODELS,
  ...AUTO_TOOL_CHOICE_MODELS,
  ...DEEP_DEFAULT_MODELS,
} satisfies Record<string, ModelConfig>;

// See https://models.dev/ for opencode-backed model catalogs. CLI backends
// such as Devin, CommandCode, and Cursor expose their own model lists.
export const PROVIDERS: Record<string, ProviderConfig> = {
  opencode: {
    defaultModel: 'opencode/deepseek-v4.1-flash',
    keyEnv: 'OPENCODE_API_KEY',
    keyInput: 'opencode-api-key',
    models: OPENCODE_ZEN_MODELS,
  },
  'opencode-go': {
    defaultModel: 'opencode-go/deepseek-v4.1-flash',
    keyEnv: 'OPENCODE_API_KEY',
    keyInput: 'opencode-api-key',
    models: OPENCODE_ZEN_MODELS,
  },
  deepseek: {
    defaultModel: 'deepseek/deepseek-flash',
    keyEnv: 'DEEPSEEK_API_KEY',
    keyInput: 'deepseek-api-key',
  },
  openai: {
    defaultModel: 'openai/gpt-6-luna',
    keyEnv: 'OPENAI_API_KEY',
    keyInput: 'openai-api-key',
    // A 1-PR screen found one more real bug at high than at medium, for 14% more cost.
    models: { 'gpt-6.1-terra': { defaultReasoningEffort: 'high' } },
  },
  'openai-compatible': {
    keyEnv: 'JBOT_OPENAI_COMPATIBLE_API_KEY',
    keyInput: 'openai-compatible-api-key',
    custom: {
      name: 'OpenAI Compatible',
      baseURL: {
        env: 'JBOT_OPENAI_COMPATIBLE_BASE_URL',
        input: 'openai-compatible-base-url',
      },
    },
    // Arbitrary OpenAI-compatible endpoints may reject opencode's promptCacheKey.
    promptCache: false,
  },
  anthropic: {
    defaultModel: 'anthropic/claude-sonnet-4-6',
    keyEnv: 'ANTHROPIC_API_KEY',
    keyInput: 'anthropic-api-key',
  },
  google: {
    defaultModel: 'google/gemini-3.8-flash',
    keyEnv: 'GEMINI_API_KEY',
    keyInput: 'gemini-api-key',
  },
  openrouter: {
    defaultModel: 'openrouter/openai/gpt-4o-mini',
    keyEnv: 'OPENROUTER_API_KEY',
    keyInput: 'openrouter-api-key',
    models: {
      'z-ai/glm-5.3': GLM_5_3,
      'z-ai/glm-5.3-flash': GLM_5_3,
      'z-ai/glm-5.3-flashx': GLM_5_3,
    },
  },
  nvidia: {
    defaultModel: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
    keyEnv: 'NVIDIA_API_KEY',
    keyInput: 'nvidia-api-key',
    // NIM rejects promptCacheKey and the hosted tier 429s concurrent sessions;
    // Kimi K3 accepts only low/high/max effort. Nemotron 3 Ultra accepts none/medium/high;
    // `none` is left out so a verifier below `medium` still reasons.
    promptCache: false,
    sessionConcurrency: 1,
    models: {
      'moonshotai/kimi-k3': { reasoningEfforts: ['low', 'high', 'max'] },
      'nvidia/nemotron-3-ultra-550b-a55b': { reasoningEfforts: ['medium', 'high'] },
      'z-ai/glm-5.3': GLM_5_3,
      'z-ai/glm-5.3-flash': GLM_5_3,
    },
  },
  'zai-coding-plan': {
    defaultModel: 'zai-coding-plan/glm-5.3',
    keyEnv: 'ZAI_API_KEY',
    keyInput: 'zai-api-key',
    models: {
      ...GLM_PROMPT_CACHE_UNSUPPORTED_MODELS,
      'glm-5.3': GLM_5_3,
      'glm-5.3-flash': GLM_5_3,
      'glm-5.3-highspeed': GLM_5_3,
    },
  },
  // Models.dev split Kimi For Coding by sign-up domain — global is kimi.ai, cn
  // is kimi.com — and a key works only on the domain that issued it. Neither
  // advertises opencode's promptCacheKey.
  'kimi-code-plan-global': {
    defaultModel: 'kimi-code-plan-global/k3.2-flash',
    keyEnv: 'KIMI_API_KEY',
    keyInput: 'kimi-api-key',
    promptCache: false,
  },
  'kimi-code-plan-cn': {
    defaultModel: 'kimi-code-plan-cn/k3.2-flash',
    keyEnv: 'KIMI_API_KEY',
    keyInput: 'kimi-api-key',
    promptCache: false,
  },
  xai: {
    defaultModel: 'xai/grok-4.3',
    keyEnv: 'XAI_API_KEY',
    keyInput: 'xai-api-key',
  },
  // Xiaomi MiMo Token Plan (Singapore). Models.dev defines this provider —
  // baseURL, model catalog, and the reasoning-model metadata opencode needs to
  // drive its reasoning models — so it needs only the key, no custom def. Keys are
  // region-locked: cn/sgp/ams are separate Models.dev providers.
  // promptCache off: the endpoint is unverified for opencode's promptCacheKey.
  'xiaomi-token-plan-sgp': {
    defaultModel: 'xiaomi-token-plan-sgp/mimo-v2.6-pro',
    keyEnv: 'MIMO_API_KEY',
    keyInput: 'mimo-api-key',
    promptCache: false,
  },
  'fireworks-ai': {
    defaultModel: 'fireworks-ai/accounts/fireworks/models/deepseek-v4p1-flash-1214',
    keyEnv: 'FIREWORKS_API_KEY',
    keyInput: 'fireworks-api-key',
    // Fireworks rejects opencode's promptCacheKey with a non-retryable 400 for every model.
    promptCache: false,
    models: {
      'accounts/fireworks/models/glm-5p3': GLM_5_3,
      'accounts/fireworks/models/glm-5p3-flash': GLM_5_3,
      'accounts/fireworks/routers/glm-5p3-fast': GLM_5_3,
    },
  },
  // promptCache off: the endpoint is unverified for opencode's promptCacheKey.
  mistral: {
    defaultModel: 'mistral/mistral-large-4',
    keyEnv: 'MISTRAL_API_KEY',
    keyInput: 'mistral-api-key',
    promptCache: false,
    models: { 'zai-glm-5-3': GLM_5_3, 'zai-glm-5-3-flash': GLM_5_3 },
  },
  vercel: {
    defaultModel: 'vercel/deepseek/deepseek-v4.1-flash',
    keyEnv: 'AI_GATEWAY_API_KEY',
    keyInput: 'ai-gateway-api-key',
    models: {
      'deepseek/deepseek-v4.1-flash': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-fast': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1017': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1017-fast': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1017-ultrafast': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1214': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1214-fast': DEEPSEEK_V4_1_FLASH,
      'deepseek/deepseek-v4.1-flash-1214-ultrafast': DEEPSEEK_V4_1_FLASH,
      'zai/glm-5.3': GLM_5_3,
      'zai/glm-5.3-fast': GLM_5_3,
      'zai/glm-5.3-flash': GLM_5_3,
      'zai/glm-5.3-flashx': GLM_5_3,
      'zai/glm-5.3-flashx-legal': GLM_5_3,
    },
  },
  // TokenRouter (openai-compatible router). Models.dev defines the provider —
  // baseURL and catalog — so it needs only the key.
  // promptCache off: the router is unverified for opencode's promptCacheKey.
  tokenrouter: {
    defaultModel: 'tokenrouter/z-ai/glm-5.3-free',
    keyEnv: 'TOKENROUTER_API_KEY',
    keyInput: 'tokenrouter-api-key',
    // V2's catalog has no tokenrouter entry, so it is served as a custom endpoint.
    custom: {
      name: 'TokenRouter',
      baseURL: {
        env: 'JBOT_TOKENROUTER_BASE_URL',
        input: 'tokenrouter-base-url',
        default: 'https://api.tokenrouter.com/v1',
      },
    },
    promptCache: false,
    models: { 'z-ai/glm-5.3': GLM_5_3 },
  },
  devin: {
    defaultModel: 'devin/default',
    keyEnv: 'DEVIN_WINDSURF_API_KEY',
    keyInput: 'devin-windsurf-api-key',
    models: {
      // Devin CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  commandcode: {
    defaultModel: 'commandcode/default',
    keyEnv: 'COMMANDCODE_ACCESS_KEY',
    keyInput: 'commandcode-access-key',
    models: {
      // CommandCode CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
      'z-ai/glm-5.3-flash': GLM_5_3,
      'z-ai/glm-5.3-flashx': GLM_5_3,
      'zai-org/glm-5.3': GLM_5_3,
      // The same model as opencode's space-bunny; see DEEP_DEFAULT_MODELS. At high, a
      // 10 KB diff took 8 min and a 31 KB one ran past the 24.5-min finder cap.
      'stealth/space-bunny-alpha': {
        defaultReasoningEffort: 'high',
        largeDiffReasoningEffort: 'medium',
      },
    },
  },
  cursor: {
    defaultModel: 'cursor/default',
    keyEnv: 'CURSOR_API_KEY',
    keyInput: 'cursor-api-key',
    models: {
      // Cursor CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  qoder: {
    defaultModel: 'qoder/auto',
    keyEnv: 'QODER_PERSONAL_ACCESS_TOKEN',
    keyInput: 'qoder-token',
    models: {
      // Qoder sessions run through its CLI/Agent SDK, not an opencode provider.
      auto: { promptCache: false },
    },
  },
  codex: {
    defaultModel: 'codex/default',
    keyEnv: 'CODEX_AUTH_JSON',
    keyInput: 'codex-auth',
    models: {
      // Codex CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  // Grok Build CLI. Kept separate from xai, which remains the direct API
  // provider routed through the SDK engines with XAI_API_KEY.
  grok: {
    defaultModel: 'grok/default',
    keyEnv: 'GROK_AUTH_JSON',
    keyInput: 'grok-auth',
    fallbackKey: { env: 'XAI_API_KEY', input: 'xai-api-key' },
    models: {
      default: { promptCache: false },
    },
  },
  // Cline pay-as-you-go. JBOT_REVIEW_MODEL: `cline/default`, or `cline/<type>/<model>`
  // (cline models carry their own type), e.g. `cline/deepseek/deepseek-v4-flash`.
  cline: {
    defaultModel: 'cline/default',
    keyEnv: 'CLINE_AUTH_JSON',
    keyInput: 'cline-auth',
    models: {
      // Cline CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  // Cline subscription (same CLINE_AUTH_JSON, runs `--provider cline-pass`). JBOT_REVIEW_MODEL:
  // `cline-pass/default`, or `cline-pass/<model>` (namespaced under the mode), e.g. `cline-pass/glm-5.2`.
  'cline-pass': {
    defaultModel: 'cline-pass/default',
    keyEnv: 'CLINE_AUTH_JSON',
    keyInput: 'cline-auth',
    models: {
      default: { promptCache: false },
    },
  },
  // Kilo CLI (opencode fork). Auth via KILO_AUTH_CONTENT; default is the free gateway
  // smart-router. JBOT_REVIEW_MODEL: `kilo/kilo-auto/free` or `kilo/<vendor>/<model>`.
  kilo: {
    defaultModel: 'kilo/kilo-auto/free',
    keyEnv: 'KILO_AUTH_CONTENT',
    keyInput: 'kilo-auth',
    models: {
      // Kilo CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  // DimAgent CLI. Auth via DIM_AUTH_BUNDLE from `npm run dim:bundle`; its own plan
  // has no API key. JBOT_REVIEW_MODEL: `dim/<dimProvider>/<model>` — run
  // `dim model list` for the catalog.
  dim: {
    defaultModel: 'dim/dimcode-api-oauth/deepseek-v4-flash',
    keyEnv: 'DIM_AUTH_BUNDLE',
    keyInput: 'dim-auth',
    models: {
      // dim CLI is not driven through opencode, so prompt-cache options do not apply.
      default: { promptCache: false },
    },
  },
  // Mistral Vibe CLI on the Mistral API key; runs bill the account's Vibe allowance.
  // JBOT_REVIEW_MODEL: `vibe/<id>` from Vibe's catalog, e.g. `vibe/deepseek-v4-1-flash-1017`.
  vibe: {
    defaultModel: 'vibe/deepseek-v4-1-flash-1017',
    keyEnv: 'MISTRAL_API_KEY',
    keyInput: 'mistral-api-key',
    // `-free` normalizes away, so the vibe-free SKU keys as `…-vibe`.
    models: {
      'deepseek-v4-1-flash-1017': DEEPSEEK_V4_1_FLASH,
      'zai-glm-5-3': GLM_5_3,
      'zai-glm-5-3-flash': GLM_5_3,
      'zai-glm-5-3-flash-vibe': GLM_5_3,
    },
  },
  // Laguna S 2.1 works through Poolside's chat-completions endpoint when
  // named explicitly, despite being absent from its advertised model catalog.
  poolside: {
    defaultModel: 'poolside/laguna-s-2.1',
    keyEnv: 'POOLSIDE_API_KEY',
    keyInput: 'poolside-api-key',
    promptCache: false,
    models: {
      'laguna-s-2.1': { promptCache: false },
    },
  },
};

/**
 * `-free` marks a billing tier, not a different model, and the routes serve
 * both id shapes — so the tables are keyed bare and the query is normalized
 * rather than every id listed twice.
 */
function modelConfigFor(providerID: string, modelID: string): ModelConfig | undefined {
  return (
    PROVIDERS[providerID]?.models?.[modelID.replace(/-free$/, '')] ??
    (OPENCODE_CLAUDE_PROVIDERS.has(providerID) ? claudeModelConfig(modelID) : undefined)
  );
}

/** Providers whose `claude-*` models OpenCode serves over Anthropic Messages, where effort is `output_config.effort`. */
export const OPENCODE_CLAUDE_PROVIDERS = new Set(['anthropic', 'opencode', 'opencode-go']);

/**
 * Effort ladders by Claude generation, keyed by family pattern so dated
 * snapshots and every route share them: Haiku/Sonnet 4.5 and older reject
 * `effort` outright, Opus 4.5 stops at `high`, 4.6 lacks `xhigh`. Ids outside
 * the family-first scheme are the legacy generation-first ones
 * (`claude-3-5-sonnet-…`), so they send no effort.
 */
function claudeModelConfig(modelID: string): ModelConfig | undefined {
  if (!modelID.startsWith('claude-')) return undefined;
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d))?(?:-\d{8})?(?:-free)?$/.exec(modelID);
  if (!match) return { reasoningEfforts: [] };
  const [, family, major, minor = '0'] = match;
  const version = Number(major) * 10 + Number(minor);
  if (version < 45 || (version === 45 && family !== 'opus')) return { reasoningEfforts: [] };
  if (version === 45) return { reasoningEfforts: ['low', 'medium', 'high'] };
  if (version === 46) return { reasoningEfforts: ['low', 'medium', 'high', 'max'] };
  return {
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    // Operator default: Haiku reviews at high unless model-options says otherwise.
    ...(family === 'haiku' ? { defaultReasoningEffort: 'high' } : {}),
  };
}

export function modelAcceptsForcedToolChoice(providerID: string, modelID: string): boolean {
  return modelConfigFor(providerID, modelID)?.forcedToolChoice !== false;
}

export function modelSupportsPromptCache(providerID: string, modelID: string): boolean {
  if (
    providerID === 'devin' ||
    providerID === 'commandcode' ||
    providerID === 'cursor' ||
    providerID === 'qoder' ||
    providerID === 'codex' ||
    providerID === 'cline' ||
    providerID === 'cline-pass' ||
    providerID === 'grok' ||
    providerID === 'kilo' ||
    providerID === 'dim' ||
    providerID === 'vibe'
  )
    return false;
  if (PROVIDERS[providerID]?.promptCache === false) return false;
  return modelConfigFor(providerID, modelID)?.promptCache !== false;
}

export function providerSessionConcurrency(providerID: string): number | undefined {
  return PROVIDERS[providerID]?.sessionConcurrency;
}

/**
 * Whether a model can drive a multi-turn tool loop through opencode's
 * OpenAI-compatible chat/completions path. Two families can't, and fall back to
 * a zero-tool single-shot review (judged from the embedded diff, reasoning
 * kept):
 *   - Gemini: the adapter drops the `thought_signature` Gemini requires echoed
 *     back on the next turn, so any second tool turn 400s.
 *   - gpt-5: opencode injects `reasoning_effort`, which chat/completions proxies
 *     (GMI, …) reject alongside function tools — "set reasoning_effort to none".
 * The native `google`/`openai` providers use their own adapters, and `vercel`
 * serves Gemini over Messages and GPT over Responses, not the OpenAI-compatible
 * proxy path these limits are specific to, so their models are left agentic.
 * Both families are matched by a model-id substring; a proxy that renamed the
 * model would be missed and 400.
 */
export function modelSupportsAgenticTools(providerID: string, modelID: string): boolean {
  if (providerID === 'google' || providerID === 'openai' || providerID === 'vercel') return true;
  return !/gemini|gpt-5/i.test(modelID);
}

/** Whether a main or compliance page is offered report_finding (and told to use it): OpenCode, agentic models. */
export function reportsFindings(backendName: string, model: string): boolean {
  if (backendName !== 'opencode') return false;
  const { providerID, modelID } = parseModelName(model);
  return modelSupportsAgenticTools(providerID, modelID);
}

// Provider-managed values (poolside's 'default') stay outside this order.
const REASONING_EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function effortRank(effort: string): number {
  return REASONING_EFFORT_ORDER.indexOf(effort as (typeof REASONING_EFFORT_ORDER)[number]);
}

/**
 * Nearest supported tier for a requested effort. Ties resolve UPWARD by
 * default so a ladder without `medium` cannot quietly reinstate a lower tier
 * (TASK-157); a caller that needs less reasoning than requested (the
 * CommandCode verifier) asks for `down`. Out-of-range requests clamp to the
 * ladder's end; efforts outside the rank order (provider-managed values)
 * return undefined — the caller drops them.
 */
export function clampReasoningEffort(
  requested: string,
  supported: readonly string[],
  ties: 'up' | 'down' = 'up',
): string | undefined {
  const want = effortRank(requested);
  if (want < 0) return undefined;
  return supported
    .filter((effort) => effortRank(effort) >= 0)
    .reduce<string | undefined>((best, effort) => {
      if (best === undefined) return effort;
      const distance = Math.abs(effortRank(effort) - want);
      const bestDistance = Math.abs(effortRank(best) - want);
      if (distance < bestDistance) return effort;
      if (distance > bestDistance) return best;
      const higher = effortRank(effort) > effortRank(best);
      return higher === (ties === 'up') ? effort : best;
    }, undefined);
}

/**
 * Clamps a `reasoningEffort` the model would reject to its nearest supported
 * tier (the provider 400s on unsupported efforts, non-retryably), dropping it
 * only when no tier is rankable. Model options are resolved per provider
 * before a pool entry is chosen, so this is the first point that knows both
 * the model and the effort.
 */
export function supportedModelOptions(
  providerID: string,
  modelID: string,
  modelOptions?: Record<string, unknown>,
  ties: 'up' | 'down' = 'up',
): Record<string, unknown> | undefined {
  const config = modelConfigFor(providerID, modelID);
  const supported = config?.reasoningEfforts;
  if (!supported || !modelOptions) return modelOptions;
  const effort = modelOptions.reasoningEffort;
  // A single-tier ladder pins the effort, `none` and an omitted one included.
  if (supported.length === 1)
    return effort === supported[0] ||
      (effort !== undefined && effort === config.complianceReasoningEffort)
      ? modelOptions
      : { ...modelOptions, reasoningEffort: supported[0] };
  if (config.effortRequired && (typeof effort !== 'string' || effortRank(effort) < 0))
    return { ...modelOptions, reasoningEffort: supported[0] };
  if (typeof effort !== 'string' || supported.includes(effort)) return modelOptions;
  const clamped = clampReasoningEffort(effort, supported, ties);
  const { reasoningEffort: _dropped, ...rest } = modelOptions;
  return clamped ? { ...rest, reasoningEffort: clamped } : rest;
}

/**
 * The verifier's model options: one effort tier below the finder, not below
 * `low` unless the finder already sits lower. Verification re-checks evidence
 * the finder already produced, so it needs less reasoning than finding (this
 * supersedes TASK-157's parity floor).
 * Returns the aux options themselves when they already sit on that tier, so
 * no alias entry is built; `undefined` aux options (the verifier shares the
 * main entry) yield its own lowered copy of the main options. Efforts outside
 * the rank order (provider-managed) and effort-less entries stay as-is.
 */
export function verificationModelOptions(
  mainOptions: Record<string, unknown> | undefined,
  auxOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const mainEffort = mainOptions?.reasoningEffort;
  if (typeof mainEffort !== 'string' || effortRank(mainEffort) < 0) return auxOptions;
  const base = auxOptions ?? mainOptions!;
  const baseEffort = base.reasoningEffort;
  if (auxOptions && (typeof baseEffort !== 'string' || effortRank(baseEffort) < 0))
    return auxOptions;
  const rank = effortRank(mainEffort);
  const target = REASONING_EFFORT_ORDER[Math.max(Math.min(effortRank('low'), rank), rank - 1)];
  return baseEffort === target ? auxOptions : { ...base, reasoningEffort: target };
}

/**
 * Compliance runs at `low` on every model: space-bunny's `high` made it 8–57× slower in
 * production without more findings. Undefined when the options need no change.
 */
export function complianceModelOptions(
  mainOptions: Record<string, unknown> | undefined,
  auxOptions: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const base = auxOptions ?? mainOptions;
  const effort = base?.reasoningEffort;
  return typeof effort === 'string' &&
    effort !== 'low' &&
    (effort === 'none' || effortRank(effort) >= 0)
    ? { ...base, reasoningEffort: 'low' }
    : undefined;
}

export interface PromptCachePolicyInput {
  promptCache?: boolean;
  mainModel: string;
  mainProviderID: string;
  mainModelID: string;
  auxModel: string;
  auxProviderID: string;
  auxModelID: string;
  /** The policy drives opencode's promptCacheKey; a role the server does not run never sees it. */
  servedByOpencode?: (role: 'main' | 'aux') => boolean;
}

export interface PromptCachePolicy {
  providerPromptCache: boolean;
  auxProviderPromptCache: boolean;
  disabledPromptCacheModels: string[];
  sharedProviderCacheDisabled: boolean;
}

export function resolvePromptCachePolicy(input: PromptCachePolicyInput): PromptCachePolicy {
  const promptCache = input.promptCache ?? true;
  const mainSupportsPromptCache = modelSupportsPromptCache(input.mainProviderID, input.mainModelID);
  const auxSupportsPromptCache = modelSupportsPromptCache(input.auxProviderID, input.auxModelID);
  const sameProvider = input.auxProviderID === input.mainProviderID;
  const disabledPromptCacheModels: string[] = [];
  const served = input.servedByOpencode ?? (() => true);
  const auxServed = served('aux');

  if (promptCache && !mainSupportsPromptCache && served('main')) {
    disabledPromptCacheModels.push(input.mainModel);
  }
  if (promptCache && input.auxModel !== input.mainModel && !auxSupportsPromptCache && auxServed) {
    disabledPromptCacheModels.push(input.auxModel);
  }

  return {
    providerPromptCache:
      promptCache &&
      mainSupportsPromptCache &&
      (!sameProvider || !auxServed || auxSupportsPromptCache),
    auxProviderPromptCache: promptCache && auxSupportsPromptCache,
    disabledPromptCacheModels,
    sharedProviderCacheDisabled:
      promptCache &&
      sameProvider &&
      auxServed &&
      mainSupportsPromptCache &&
      !auxSupportsPromptCache &&
      input.auxModel !== input.mainModel,
  };
}

/**
 * Boolean env knob, shared by every entry point so a flag cannot mean different
 * things in each. Only the exact lowercased `'false'` disables; unset or
 * anything else keeps the default, mirroring the workflow's parseBooleanInput.
 */
export function parseEnvBoolean(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return defaultValue;
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return defaultValue;
}

/** JBOT_GUIDELINE_WIDEN: only the exact 'full' restores widen-everywhere. */
export function parseEnvGuidelineWiden(name: string): 'auto' | 'full' {
  return process.env[name]?.trim().toLowerCase() === 'full' ? 'full' : 'auto';
}
