import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { format } from 'prettier';

import {
  COMMANDCODE_MODEL_LIST_ARGS,
  parseCommandCodeModelList,
} from '../src/shared/commandcode.ts';
import { PROVIDERS } from '../src/shared/config.ts';
import { parseDimModelList } from '../src/shared/dim.ts';
import { VIBE_MODEL_CATALOG_URL } from '../src/shared/mistral-usage.ts';
import { splitKeyList } from '../src/shared/text.ts';
import { startOpencode, type OpencodeRuntime } from '../src/shared/opencode-server.ts';
import { parseCursorModelList, parseKiloModelList, parseModelName } from '@symma/protocol';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const CLINE_RECOMMENDED_MODELS_URL = 'https://api.cline.bot/api/v1/ai/cline/recommended-models';
const GROK_CATALOG_EXPLANATION_URL =
  'https://deepwiki.com/search/where-can-i-find-the-full-mode_fd2151c4-f7ba-489b-a56b-f5e01566e81c?mode=fast';
const OUTPUT_PATH = fileURLToPath(new URL('../MODEL_CATALOG.md', import.meta.url));
const DOCKERFILE_PATH = fileURLToPath(new URL('../Dockerfile', import.meta.url));
const COMMAND_TIMEOUT_MS = 2 * 60_000;

interface ModelsDevProvider {
  models: Record<string, { status?: string }>;
}

interface RuntimeCatalog {
  discovery: string;
  source: string;
  note: string;
  models: string[];
  defaultValidationModels?: string[];
  freeModels?: string[];
  enumerable?: boolean;
}

interface ClineRecommendedModels {
  clinePass?: unknown;
  free?: unknown;
}

function isModelsDevProvider(value: unknown): value is ModelsDevProvider {
  return (
    typeof value === 'object' &&
    value !== null &&
    'models' in value &&
    typeof value.models === 'object' &&
    value.models !== null
  );
}

function renderTableRow(values: string[]): string {
  return `| ${values.join(' | ')} |`;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function qualifyModel(providerID: string, modelID: string): string {
  // Poolside's direct backend accepts the fully qualified IDs returned by Models.dev.
  if (providerID === 'poolside' && modelID.startsWith('poolside/')) return modelID;
  return `${providerID}/${modelID}`;
}

function withDefault(providerID: string, models: string[]): string[] {
  const defaultModel = PROVIDERS[providerID]?.defaultModel;
  return uniqueSorted(defaultModel ? [defaultModel, ...models] : models);
}

function run(command: string, args: string[], label: string, env?: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env, // verbatim: callers that want the ambient env spread it themselves
    });
  } catch (cause) {
    throw new Error(
      `Failed to refresh ${label}. Install/authenticate that CLI, then rerun npm run models:update.`,
      { cause },
    );
  }
}

function dockerPackageVersion(packageName: string): string {
  const dockerfile = readFileSync(DOCKERFILE_PATH, 'utf8');
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = dockerfile.match(new RegExp(`${escaped}@([^\\s\\\\]+)`));
  if (!match?.[1]) throw new Error(`Missing ${packageName} version in Dockerfile.`);
  return match[1];
}

function npmCliOutput(
  packageName: string,
  bin: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): string {
  const version = dockerPackageVersion(packageName);
  return run(
    'npm',
    ['exec', '--yes', `--package=${packageName}@${version}`, '--', bin, ...args],
    `${packageName}@${version} model catalog`,
    env,
  );
}

function npmSource(packageName: string): string {
  const version = dockerPackageVersion(packageName);
  return `Docker-pinned npm package [\`${packageName}@${version}\`](https://www.npmjs.com/package/${packageName})`;
}

function parseQoderModels(output: string): string[] {
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line !== 'MODEL')
    .map((model) => (model === 'Auto' ? 'auto' : model));
}

function parseCodexModels(output: string): string[] {
  const parsed = JSON.parse(output) as { models?: Array<{ slug?: unknown }> };
  if (!Array.isArray(parsed.models)) throw new Error('Codex model output has no models array.');
  return parsed.models.flatMap((model) => (typeof model.slug === 'string' ? [model.slug] : []));
}

function parseGrokModels(output: string): string[] {
  return output.split('\n').flatMap((line) => {
    const match = line.match(/^\s*\*\s+(\S+)/);
    return match?.[1] ? [match[1]] : [];
  });
}

export function parseClineRecommendedModels(payload: ClineRecommendedModels): {
  clinePass: string[];
  free: string[];
} {
  if (!Array.isArray(payload.clinePass)) {
    throw new Error('Cline model response has no clinePass catalog.');
  }
  if (!Array.isArray(payload.free)) {
    throw new Error('Cline model response has no free catalog.');
  }
  const ids = (models: unknown[]): string[] =>
    models.flatMap((model) => {
      if (typeof model !== 'object' || model === null || !('id' in model)) return [];
      return typeof model.id === 'string' ? [model.id] : [];
    });
  const free = ids(payload.free);
  if (free.length === 0) throw new Error('Cline free catalog returned no model IDs.');
  return { clinePass: ids(payload.clinePass), free };
}

export function assertRuntimeDefaultListed(
  providerID: string,
  defaultModel: string | undefined,
  models: string[],
): void {
  if (defaultModel && !models.includes(defaultModel)) {
    throw new Error(
      `Default model "${defaultModel}" is missing from runtime provider "${providerID}".`,
    );
  }
}

export function assertModelsDevDefaultListed(
  providerID: string,
  defaultModel: string,
  models: ModelsDevProvider['models'],
): void {
  const entry = Object.entries(models).find(
    ([modelID]) => qualifyModel(providerID, modelID) === defaultModel,
  );
  if (!entry) {
    throw new Error(
      `Default model "${defaultModel}" is missing from Models.dev provider "${providerID}".`,
    );
  }
  // OpenCode does not list deprecated models, so such a default cannot start.
  if (entry[1].status === 'deprecated') {
    throw new Error(`Default model "${defaultModel}" is deprecated on Models.dev.`);
  }
}

async function loadClineModels(): Promise<{ models: string[]; llmsVersion: string }> {
  const clineVersion = dockerPackageVersion('cline');
  const llmsVersion = JSON.parse(
    run(
      'npm',
      ['view', `cline@${clineVersion}`, 'dependencies.@cline/llms', '--json'],
      `cline@${clineVersion} npm metadata`,
    ),
  ) as unknown;
  if (typeof llmsVersion !== 'string' || !llmsVersion) {
    throw new Error(`cline@${clineVersion} does not declare @cline/llms.`);
  }

  const installDir = mkdtempSync(join(tmpdir(), 'jbot-cline-model-catalog-'));
  try {
    run(
      'npm',
      [
        'install',
        '--silent',
        '--ignore-scripts',
        '--prefix',
        installDir,
        `@cline/llms@${llmsVersion}`,
      ],
      `@cline/llms@${llmsVersion} catalog package`,
    );
    const modulePath = pathToFileURL(
      join(installDir, 'node_modules', '@cline', 'llms', 'dist', 'index.js'),
    ).href;
    const llms = (await import(modulePath)) as {
      getModelsForProvider(providerID: string): Promise<Record<string, unknown>>;
    };
    return {
      models: Object.keys(await llms.getModelsForProvider('cline')),
      llmsVersion,
    };
  } finally {
    rmSync(installDir, { recursive: true, force: true });
  }
}

async function loadClineRecommendedModels(): Promise<{
  clinePass: string[];
  free: string[];
}> {
  const response = await fetch(CLINE_RECOMMENDED_MODELS_URL, {
    signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Cline model request failed: ${response.status} ${response.statusText}`);
  }
  const payload = (await response.json()) as ClineRecommendedModels;
  return parseClineRecommendedModels(payload);
}

/** V2's `opencode models` is interactive, so the catalog is read over a private server's API; OPENCODE_API_KEY (Zen) also unlocks opencode-go. */
async function listOpencodeModels(): Promise<Record<'opencode' | 'opencode-go', string[]>> {
  const workspace = mkdtempSync(join(tmpdir(), 'jbot-catalog-opencode-'));
  let runtime: OpencodeRuntime | undefined;
  try {
    runtime = await startOpencode(
      workspace,
      'opencode',
      parseModelName(PROVIDERS.opencode!.defaultModel!).modelID,
      process.env.OPENCODE_API_KEY?.trim() || 'unused',
      () => undefined,
      { port: 0 },
    );
    const listed =
      (
        await runtime.client.model.list(
          { location: { directory: workspace } },
          { signal: AbortSignal.timeout(30_000) },
        )
      ).data ?? [];
    const byProvider = (providerID: string) =>
      uniqueSorted(
        listed.filter((m) => m.providerID === providerID).map((m) => `${providerID}/${m.id}`),
      );
    return { opencode: byProvider('opencode'), 'opencode-go': byProvider('opencode-go') };
  } finally {
    runtime?.stop();
    rmSync(workspace, { recursive: true, force: true });
  }
}

// The catalog `vibe` itself loads; it is account-scoped, so it needs MISTRAL_API_KEY.
async function loadVibeModels(): Promise<string[]> {
  const [key] = splitKeyList(process.env.MISTRAL_API_KEY ?? '');
  if (!key) throw new Error('Export MISTRAL_API_KEY to refresh the vibe section.');
  const response = await fetch(VIBE_MODEL_CATALOG_URL, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Vibe model catalog returned HTTP ${response.status}.`);
  const { models } = (await response.json()) as { models?: Array<{ id?: unknown }> };
  return (models ?? []).flatMap((model) => (typeof model.id === 'string' ? [model.id] : []));
}

async function loadRuntimeCatalogs(): Promise<Record<string, RuntimeCatalog>> {
  const commandCodeModels = parseCommandCodeModelList(
    npmCliOutput('command-code', 'command-code', COMMANDCODE_MODEL_LIST_ARGS),
  );
  const cursorModels = parseCursorModelList(
    run('cursor-agent', ['models'], 'Cursor model catalog'),
  );
  const qoderModels = parseQoderModels(
    npmCliOutput('@qoder-ai/qodercli', 'qodercli', ['--list-models']),
  );
  const codexModels = parseCodexModels(
    npmCliOutput('@agentclientprotocol/codex-acp', 'codex', ['debug', 'models']),
  );
  const dimModels = parseDimModelList(
    // The CLI self-updates by default, which would drift from the pinned image.
    npmCliOutput('dimcode', 'dim', ['model', 'list'], {
      ...process.env,
      DIMCODE_DISABLE_AUTOUPDATE: '1',
    }),
  );
  const vibeModels = await loadVibeModels();
  const { opencode: opencodeModels, 'opencode-go': opencodeGoModels } = await listOpencodeModels();
  const { models: clineModels, llmsVersion } = await loadClineModels();
  const { clinePass: clinePassModels, free: clineFreeModels } = await loadClineRecommendedModels();
  const clineFreeValues = clineFreeModels.map((model) => `cline/${model}`);
  const grokModels = parseGrokModels(npmCliOutput('@xai-official/grok', 'grok', ['models']));
  const kiloModels = parseKiloModelList(
    // kilo auto-activates every provider whose key sits in its env and pads its list with those models
    npmCliOutput(
      '@kilocode/cli',
      'kilo',
      ['models', '--pure'],
      Object.fromEntries(
        Object.entries(process.env).filter(
          ([name]) => !/_API_KEY$|_TOKEN$|_SECRET$|_AUTH_JSON$/.test(name),
        ),
      ),
    ),
  );
  for (const [providerID, models] of Object.entries({
    opencode: opencodeModels,
    'opencode-go': opencodeGoModels,
    commandcode: commandCodeModels,
    cursor: cursorModels,
    qoder: qoderModels,
    codex: codexModels,
    cline: clineModels,
    'cline-pass': clinePassModels,
    grok: grokModels,
    kilo: kiloModels,
    dim: dimModels,
    vibe: vibeModels,
  })) {
    if (models.length === 0) throw new Error(`${providerID} returned no model IDs.`);
  }

  return {
    opencode: {
      discovery:
        '`npm run models:update` (read over a private V2 server’s API; export `OPENCODE_API_KEY`)',
      source: `${npmSource('@opencode/cli')} live provider catalog`,
      note: 'Exact model values exposed by the pinned OpenCode V2 runtime; the server refreshes its Models.dev catalog at boot.',
      models: opencodeModels,
      defaultValidationModels: opencodeModels,
    },
    'opencode-go': {
      discovery:
        '`npm run models:update` (read over a private V2 server’s API; needs `OPENCODE_API_KEY`)',
      source: `${npmSource('@opencode/cli')} live provider catalog`,
      note: 'Exact model values exposed by the pinned OpenCode V2 runtime; the server refreshes its Models.dev catalog at boot.',
      models: opencodeGoModels,
      defaultValidationModels: opencodeGoModels,
    },
    devin: {
      discovery: '`devin --help` and the interactive model picker',
      source: 'Vendor-installed Devin CLI (the Docker image does not install an npm package)',
      note: 'Devin exposes model selection but no machine-readable or non-interactive list. Only the supported `default` sentinel is cataloged; explicit IDs remain account/version dependent.',
      models: withDefault('devin', []),
      enumerable: false,
    },
    commandcode: {
      discovery: '`command-code --no-auto-update --list-models`',
      source: `${npmSource('command-code')} authenticated catalog`,
      note: 'CommandCode hard-codes selectable model IDs in the CLI package. If it rejects a new model, bump the Docker pin before refreshing this account-visible catalog.',
      models: withDefault(
        'commandcode',
        commandCodeModels.map((model) => `commandcode/${model}`),
      ),
    },
    cursor: {
      discovery: '`cursor-agent models`',
      source: 'Vendor-installed Cursor CLI (the Docker image does not install an npm package)',
      note: 'The command returns the current account catalog, including parameterized reasoning and fast variants.',
      models: withDefault(
        'cursor',
        cursorModels.map((model) => `cursor/${model}`),
      ),
    },
    qoder: {
      discovery: '`qodercli --list-models`',
      source: `${npmSource('@qoder-ai/qodercli')} model catalog`,
      note: 'Names are passed unchanged to the Qoder Agent SDK; `Auto` is normalized to the SDK value `auto`.',
      models: withDefault(
        'qoder',
        qoderModels.map((model) => `qoder/${model}`),
      ),
    },
    codex: {
      discovery: '`codex debug models`',
      source: `${npmSource('@agentclientprotocol/codex-acp')} authenticated catalog`,
      note: 'The image installs the ACP adapter, not `@openai/codex` itself; `codex` resolves from its dependency tree. The command returns model slugs available to the current Codex account.',
      models: withDefault(
        'codex',
        codexModels.map((model) => `codex/${model}`),
      ),
    },
    cline: {
      discovery: `the \`@cline/llms\` catalog bundled by \`cline@${dockerPackageVersion('cline')}\``,
      source: `${npmSource('cline')} → [\`@cline/llms@${llmsVersion}\`](https://www.npmjs.com/package/@cline/llms)`,
      note: "Pay-as-you-go IDs include the upstream model type; entries marked free come from Cline's live recommended-models endpoint.",
      models: withDefault('cline', [
        ...clineModels.map((model) => `cline/${model}`),
        ...clineFreeValues,
      ]),
      freeModels: clineFreeValues,
    },
    'cline-pass': {
      discovery: `[Cline's live recommended-models endpoint](${CLINE_RECOMMENDED_MODELS_URL})`,
      source: `${npmSource('cline')} live ClinePass catalog`,
      note: 'The endpoint already returns `cline-pass/…` IDs, which are the exact J-Bot values.',
      models: withDefault('cline-pass', clinePassModels),
    },
    grok: {
      discovery: '`grok models`',
      source: `${npmSource('@xai-official/grok')} authenticated remote catalog`,
      note: `Grok resolves user configuration, then its remote \`/v1/models\` response, then package defaults. The current command result is therefore the exact account-visible list, not a guessed static list; see the [Grok catalog trace](${GROK_CATALOG_EXPLANATION_URL}).`,
      models: withDefault(
        'grok',
        grokModels.map((model) => `grok/${model}`),
      ),
    },
    dim: {
      discovery: '`DIMCODE_DISABLE_AUTOUPDATE=1 dim model list`',
      source: `${npmSource('dimcode')} live catalog`,
      note: 'dim\'s own plan is OAuth-only (no API key). Authenticate with `dim auth login --device-login --provider dimcode-api-oauth`, then run `npm run dim:bundle` and carry its output as `DIM_AUTH_BUNDLE`. The bundle holds `auth.json` AND the pruned provider store — `auth.json` alone leaves dim with "No connected provider".',
      models: withDefault(
        'dim',
        dimModels.map((model) => `dim/${model}`),
      ),
    },
    vibe: {
      discovery: `\`GET ${VIBE_MODEL_CATALOG_URL}\` (export \`MISTRAL_API_KEY\`)`,
      source: 'Mistral Vibe model catalog, the list `vibe` itself loads',
      note: "Runs the Mistral Vibe CLI (`vibe -p`) on `MISTRAL_API_KEY`; usage bills the account's Vibe allowance, not its API allowance.",
      models: withDefault(
        'vibe',
        vibeModels.map((model) => `vibe/${model}`),
      ),
    },
    kilo: {
      discovery: '`kilo models --pure`',
      source: `${npmSource('@kilocode/cli')} live catalog`,
      note: 'Kilo already prints fully qualified J-Bot values such as `kilo/openai/gpt-5.4`; do not add another `kilo/` prefix.',
      models: withDefault('kilo', kiloModels),
    },
  };
}

async function main(): Promise<void> {
  const response = await fetch(MODELS_DEV_URL, {
    signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Models.dev request failed: ${response.status} ${response.statusText}`);
  }
  const modelsDev = (await response.json()) as Record<string, unknown>;
  const runtimeCatalogs = await loadRuntimeCatalogs();
  const generated = new Date().toISOString().slice(0, 10);
  const publicProviders: Array<{
    providerID: string;
    defaultModel?: string;
    models: string[];
  }> = [];
  const runtimeProviders: Array<{ providerID: string; catalog: RuntimeCatalog }> = [];
  const customProviders: Array<{ providerID: string; name: string }> = [];

  for (const [providerID, config] of Object.entries(PROVIDERS)) {
    // A custom endpoint with a default model (tokenrouter) is still catalogued on Models.dev.
    if (config.custom && !config.defaultModel) {
      customProviders.push({ providerID, name: config.custom.name });
      continue;
    }
    const runtime = runtimeCatalogs[providerID];
    if (runtime) {
      if (runtime.defaultValidationModels) {
        assertRuntimeDefaultListed(
          providerID,
          config.defaultModel,
          runtime.defaultValidationModels,
        );
      }
      runtimeProviders.push({ providerID, catalog: runtime });
      continue;
    }
    const provider = modelsDev[providerID];
    if (!isModelsDevProvider(provider)) {
      throw new Error(`Provider "${providerID}" is missing from Models.dev and runtime catalogs.`);
    }
    const models = uniqueSorted([
      ...Object.keys(provider.models).map((modelID) => qualifyModel(providerID, modelID)),
      ...Object.keys(config.models ?? {}).map((modelID) => qualifyModel(providerID, modelID)),
    ]);
    if (config.defaultModel) {
      assertModelsDevDefaultListed(providerID, config.defaultModel, provider.models);
    }
    publicProviders.push({
      providerID,
      defaultModel: config.defaultModel,
      models,
    });
  }

  const lines = [
    '<!-- Generated by npm run models:update; do not edit directly. -->',
    '',
    '# J-Bot model ID catalog',
    '',
    `Generated on **${generated}** from the live [Models.dev catalog](${MODELS_DEV_URL}), Docker-pinned CLI npm packages, and authenticated CLI catalogs by \`npm run models:update\`.`,
    '',
    'J-Bot model values use `provider/model-id`. You may pass either the full value shown here or the model-id portion when `provider` is configured separately. Provider access, region, account tier, and model retirement can change independently of this snapshot.',
    '',
    "The Models.dev sections contain every advertised model ID for J-Bot's public providers plus any explicitly configured unlisted IDs. Choose a text-capable model appropriate for code review. CLI sections are exact snapshots from the source named in each section: public/package catalogs where available and the authenticated account otherwise.",
    '',
    'Refreshing CLI sections requires the Docker-pinned npm packages plus valid local authentication for account-scoped CLIs; the vibe section instead reads the Mistral API from an exported MISTRAL_API_KEY. The script reads credentials through each CLI or that variable and never writes them to the catalog.',
    '',
    '## Provider index',
    '',
    renderTableRow(['Provider', 'Catalog', 'Models', 'J-Bot default']),
    renderTableRow(['---', '---', '---:', '---']),
    ...publicProviders.map(({ providerID, defaultModel, models }) =>
      renderTableRow([
        `\`${providerID}\``,
        'Models.dev',
        String(models.length),
        defaultModel ? `\`${defaultModel}\`` : 'required',
      ]),
    ),
    ...runtimeProviders.map(({ providerID, catalog }) =>
      renderTableRow([
        `\`${providerID}\``,
        catalog.enumerable === false ? 'CLI (not enumerable)' : 'CLI snapshot',
        catalog.enumerable === false ? '—' : String(catalog.models.length),
        PROVIDERS[providerID]?.defaultModel
          ? `\`${PROVIDERS[providerID].defaultModel}\``
          : 'required',
      ]),
    ),
    ...customProviders.map(({ providerID }) =>
      renderTableRow([`\`${providerID}\``, 'Custom endpoint', 'dynamic', 'required']),
    ),
    '',
    '## Models.dev providers',
    '',
  ];

  for (const { providerID, defaultModel, models } of publicProviders) {
    lines.push(
      `### \`${providerID}\``,
      '',
      `${models.length} model IDs. Default: ${defaultModel ? `\`${defaultModel}\`` : 'none'}.`,
      '',
      ...models.map((model) => `- \`${model}\`${model === defaultModel ? ' **(default)**' : ''}`),
      '',
    );
  }

  lines.push('## CLI providers', '');
  for (const { providerID, catalog } of runtimeProviders) {
    const defaultModel = PROVIDERS[providerID]?.defaultModel;
    lines.push(
      `### \`${providerID}\``,
      '',
      `- Source: ${catalog.source}.`,
      `- Refresh/list: ${catalog.discovery}.`,
      `- Note: ${catalog.note}`,
      '',
      catalog.enumerable === false
        ? 'The CLI does not expose a complete list.'
        : `${catalog.models.length} J-Bot model values:`,
      '',
      ...catalog.models.map((model) => {
        const labels = [
          model === defaultModel ? 'default' : undefined,
          catalog.freeModels?.includes(model) ? 'free' : undefined,
        ].filter(Boolean);
        return `- \`${model}\`${labels.length > 0 ? ` **(${labels.join(', ')})**` : ''}`;
      }),
      '',
    );
  }

  lines.push('## Custom providers', '');
  for (const { providerID, name } of customProviders) {
    lines.push(
      `### \`${providerID}\``,
      '',
      `${name} has no shared model catalog. Use \`${providerID}/<endpoint-model-id>\`, where \`<endpoint-model-id>\` is the exact ID exposed by that endpoint. J-Bot requires it explicitly and does not invent or probe a default.`,
      '',
    );
  }

  writeFileSync(OUTPUT_PATH, await format(`${lines.join('\n')}\n`, { parser: 'markdown' }));
  console.log(
    `Wrote ${OUTPUT_PATH} (${publicProviders.reduce((sum, provider) => sum + provider.models.length, 0)} Models.dev IDs; ${runtimeProviders.reduce((sum, provider) => sum + provider.catalog.models.length, 0)} CLI values).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
