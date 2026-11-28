import { parseModelName } from '@symma/protocol';

import { gatewayRoutedModels } from './acp-remote.ts';

import { CLINE_PROVIDER_ID, isClineProvider } from './cline.ts';
import { modelSupportsAgenticTools } from './config.ts';
import { DIM_PROVIDER_ID, isDimProvider } from './dim.ts';
import { CODEX_PROVIDER_ID, isCodexProvider } from '@symma/protocol';
import { COMMANDCODE_PROVIDER_ID, isCommandCodeProvider } from './commandcode.ts';
import {
  CURSOR_PROVIDER_ID,
  DEVIN_PROVIDER_ID,
  isCursorProvider,
  isDevinProvider,
} from '@symma/protocol';
import { GROK_PROVIDER_ID, isGrokProvider } from './grok.ts';
import { KILO_PROVIDER_ID, isKiloProvider } from '@symma/protocol';
import { dshServesModel, type DshCatalog } from './dsh.ts';
import { isPoolsideProvider } from './poolside.ts';
import { QODER_PROVIDER_ID, isQoderProvider } from './qoder.ts';
import { VIBE_PROVIDER_ID, isVibeProvider } from './vibe.ts';

export type CliBackendID =
  | typeof DEVIN_PROVIDER_ID
  | typeof COMMANDCODE_PROVIDER_ID
  | typeof CURSOR_PROVIDER_ID
  | typeof CODEX_PROVIDER_ID
  | typeof CLINE_PROVIDER_ID
  | typeof GROK_PROVIDER_ID
  | typeof KILO_PROVIDER_ID
  | typeof QODER_PROVIDER_ID
  | typeof DIM_PROVIDER_ID
  | typeof VIBE_PROVIDER_ID;

export interface ReviewBackendSelectionInput {
  providerID: string;
  modelID: string;
  apiKey: string;
  auxProviderID: string;
  auxModelID: string;
  auxApiKey: string;
  /** dsh's model catalog when the engine is usable (see resolveSdkEngine). */
  dshCatalog?: DshCatalog;
}

export function backendRequiresCompleteEmbeddedDiff(
  providerID: string,
  cliBackend: CliBackendID | undefined,
  opencodeModelID?: string,
): boolean {
  return (
    isPoolsideProvider(providerID) ||
    cliBackend === CLINE_PROVIDER_ID ||
    cliBackend === COMMANDCODE_PROVIDER_ID ||
    cliBackend === GROK_PROVIDER_ID ||
    cliBackend === QODER_PROVIDER_ID ||
    (opencodeModelID !== undefined && !modelSupportsAgenticTools(providerID, opencodeModelID))
  );
}

/** Default access; configured backend capabilities override this at runtime. */
export function backendCanReadWorkspace(
  providerID: string,
  cliBackend: CliBackendID | undefined,
): boolean {
  return !backendRequiresCompleteEmbeddedDiff(providerID, cliBackend);
}

export interface ReviewBackendSelection {
  mainCliBackend?: CliBackendID;
  auxCliBackend?: CliBackendID;
  /** Present only when the role bypasses the OpenCode server. */
  mainSdkEngine?: 'dsh' | 'poolside';
  auxSdkEngine?: 'dsh' | 'poolside';
  needsOpencode: boolean;
  devinApiKey: string;
  commandCodeAccessKey: string;
  cursorApiKey: string;
  codexAuth: string;
  clineAuth: string;
  grokAuth: string;
  kiloAuth: string;
  dimAuth: string;
  vibeApiKey: string;
  qoderToken?: string;
  opencodeProviderID: string;
  opencodeModelID: string;
  opencodeApiKey: string;
  /** dsh engine init config (main role wins), present only when a role runs on dsh. */
  dsh?: { providerID: string; modelID: string; apiKey: string };
}

export function selectReviewBackends(input: ReviewBackendSelectionInput): ReviewBackendSelection {
  const mainCliBackend = cliBackendForProvider(input.providerID);
  const auxCliBackend = cliBackendForProvider(input.auxProviderID);
  const mainPoolside = !mainCliBackend && isPoolsideProvider(input.providerID);
  const auxPoolside = !auxCliBackend && isPoolsideProvider(input.auxProviderID);
  const mainDsh =
    !mainCliBackend && dshServesModel(input.dshCatalog, input.providerID, input.modelID);
  const auxDsh =
    !auxCliBackend && dshServesModel(input.dshCatalog, input.auxProviderID, input.auxModelID);
  const mainOpencode = !mainCliBackend && !mainPoolside && !mainDsh;
  const auxOpencode = !auxCliBackend && !auxPoolside && !auxDsh;
  const needsOpencode = mainOpencode || auxOpencode;
  const opencodeApiKey = mainOpencode
    ? input.apiKey
    : input.auxApiKey ||
      (needsOpencode && input.auxProviderID === input.providerID ? input.apiKey : '');
  // A CLI backend's key is whichever role selected it: main wins, else aux,
  // else empty. One closure keeps that rule in a single place as backends grow.
  const keyFor = (backendID: CliBackendID): string => {
    if (mainCliBackend === backendID) return input.apiKey;
    if (auxCliBackend === backendID) return input.auxApiKey;
    return '';
  };
  return {
    ...(mainCliBackend ? { mainCliBackend } : {}),
    ...(auxCliBackend ? { auxCliBackend } : {}),
    ...(mainPoolside ? { mainSdkEngine: 'poolside' as const } : {}),
    ...(mainDsh ? { mainSdkEngine: 'dsh' as const } : {}),
    ...(auxPoolside ? { auxSdkEngine: 'poolside' as const } : {}),
    ...(auxDsh ? { auxSdkEngine: 'dsh' as const } : {}),
    needsOpencode,
    devinApiKey: keyFor(DEVIN_PROVIDER_ID),
    commandCodeAccessKey: keyFor(COMMANDCODE_PROVIDER_ID),
    cursorApiKey: keyFor(CURSOR_PROVIDER_ID),
    codexAuth: keyFor(CODEX_PROVIDER_ID),
    clineAuth: keyFor(CLINE_PROVIDER_ID),
    grokAuth: keyFor(GROK_PROVIDER_ID),
    kiloAuth: keyFor(KILO_PROVIDER_ID),
    dimAuth: keyFor(DIM_PROVIDER_ID),
    vibeApiKey: keyFor(VIBE_PROVIDER_ID),
    ...(mainCliBackend === QODER_PROVIDER_ID || auxCliBackend === QODER_PROVIDER_ID
      ? { qoderToken: keyFor(QODER_PROVIDER_ID) }
      : {}),
    // The opencode server boots with the config of the role it serves: main
    // when main is on opencode, else aux (a CLI, Poolside or dsh main defers to aux).
    opencodeProviderID: mainOpencode ? input.providerID : input.auxProviderID,
    opencodeModelID: mainOpencode ? input.modelID : input.auxModelID,
    opencodeApiKey,
    ...(mainDsh || auxDsh
      ? {
          dsh: {
            providerID: mainDsh ? input.providerID : input.auxProviderID,
            modelID: mainDsh ? input.modelID : input.auxModelID,
            apiKey: mainDsh
              ? input.apiKey
              : input.auxApiKey || (input.auxProviderID === input.providerID ? input.apiKey : ''),
          },
        }
      : {}),
  };
}

export function cliBackendForProvider(providerID: string): CliBackendID | undefined {
  if (isDevinProvider(providerID)) return DEVIN_PROVIDER_ID;
  if (isCommandCodeProvider(providerID)) return COMMANDCODE_PROVIDER_ID;
  if (isCursorProvider(providerID)) return CURSOR_PROVIDER_ID;
  if (isCodexProvider(providerID)) return CODEX_PROVIDER_ID;
  if (isClineProvider(providerID)) return CLINE_PROVIDER_ID;
  if (isGrokProvider(providerID)) return GROK_PROVIDER_ID;
  if (isKiloProvider(providerID)) return KILO_PROVIDER_ID;
  if (isQoderProvider(providerID)) return QODER_PROVIDER_ID;
  if (isDimProvider(providerID)) return DIM_PROVIDER_ID;
  if (isVibeProvider(providerID)) return VIBE_PROVIDER_ID;
  return undefined;
}

/**
 * Flags candidates whose model id leads with a CLI-backend provider that a
 * pinned provider swallowed — `provider: opencode` + `model: devin/glm-5.2`
 * resolves to `opencode/devin/glm-5.2` and is sent to opencode as the model id
 * `devin/glm-5.2`, which fails only once the session reaches the endpoint.
 *
 * Reachable without a pin — an explicit `opencode/devin/glm-5.2` resolves the
 * same way — so the message states the routing and the remedy without assuming
 * a provider input exists to drop.
 *
 * Two things keep this quiet on correct configs. Only CLI-backend ids qualify:
 * they name tools, so no catalog nests models under them, whereas vendor names
 * legitimately do (OpenRouter's own default is `openrouter/openai/gpt-4o-mini`).
 * And a CLI backend's own catalog may name another tool — `devin/codex` is a
 * real model — so only a non-CLI provider swallowing one is a misconfiguration.
 */
export function swallowedProviderWarnings(pool: string[]): string[] {
  return pool.flatMap((model) => {
    const { providerID, modelID } = parseModelName(model);
    if (cliBackendForProvider(providerID)) return [];
    const slash = modelID.indexOf('/');
    const prefix = slash < 0 ? modelID : modelID.slice(0, slash);
    if (!cliBackendForProvider(prefix)) return [];
    return [
      `"${model}" sends model id "${modelID}" to provider "${providerID}", but "${prefix}" is ` +
        `itself a provider. To review on "${prefix}", name the model under it instead — and drop ` +
        `provider if it is set, since a pin absorbs the prefix.`,
    ];
  });
}

/** Validate the whole pool before the draw so missing local CLIs never fail randomly. */
export function assertImageSupportsModels(pool: string[], env: NodeJS.ProcessEnv): void {
  const variant = env.JBOT_IMAGE_VARIANT;
  if (variant === 'opencode') {
    const unsupported = pool.filter((model) => {
      const { providerID } = parseModelName(model);
      return Boolean(cliBackendForProvider(providerID)) || isPoolsideProvider(providerID);
    });
    if (unsupported.length) {
      throw new Error(
        `The opencode image supports only models routed through the OpenCode integration. ` +
          `Unsupported models: ${unsupported.join(', ')}. Use ghcr.io/pgup-ai/jbot-review:latest (full). No models were removed from the pool.`,
      );
    }
    return;
  }
  if (variant !== 'slim') return;
  const missing = new Set<string>();
  for (const model of pool) {
    const backend = cliBackendForProvider(parseModelName(model).providerID);
    if (!backend || backend === COMMANDCODE_PROVIDER_ID || backend === DEVIN_PROVIDER_ID) continue;
    if (env.JBOT_ACP_GATEWAY_URL?.trim() && gatewayRoutedModels([model])) continue;
    missing.add(backend);
  }
  if (missing.size) {
    throw new Error(
      `The slim image does not include these local runtimes: ${[...missing].join(', ')}. ` +
        'Use ghcr.io/pgup-ai/jbot-review:latest (full), or configure a pool supported by :latest-slim. No models were removed from the pool.',
    );
  }
}
