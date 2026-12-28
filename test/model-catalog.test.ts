import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { PROVIDERS } from '../src/shared/config.ts';
import {
  assertModelsDevDefaultListed,
  assertRuntimeDefaultListed,
  parseClineRecommendedModels,
} from '../scripts/update-model-catalog.ts';

const catalog = readFileSync(new URL('../MODEL_CATALOG.md', import.meta.url), 'utf8');
const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');

describe('model catalog', () => {
  it('keeps Cline free-menu IDs separate from ClinePass IDs', () => {
    assert.deepEqual(
      parseClineRecommendedModels({
        clinePass: [{ id: 'cline-pass/glm-5.3' }],
        free: [{ id: 'cline-free/longcat-2.0' }, { id: 'z-ai/glm-5.3-flash' }],
      }),
      {
        clinePass: ['cline-pass/glm-5.3'],
        free: ['cline-free/longcat-2.0', 'z-ai/glm-5.3-flash'],
      },
    );
    assert.deepEqual(
      parseClineRecommendedModels({
        clinePass: [],
        free: [null, {}, { id: 1 }, { id: 'z-ai/glm-5.3-flash' }],
      }),
      { clinePass: [], free: ['z-ai/glm-5.3-flash'] },
    );
  });

  it('rejects Cline free catalogs without a valid model ID', () => {
    assert.throws(
      () => parseClineRecommendedModels({ clinePass: [], free: [null, {}, { id: 1 }] }),
      /free catalog returned no model IDs/,
    );
  });

  it('covers every centralized provider exactly once', () => {
    const headings = [...catalog.matchAll(/^### `([^`]+)`$/gm)].map((match) => match[1]);
    assert.deepEqual(headings.sort(), Object.keys(PROVIDERS).sort());
  });

  it('includes every configured default and keeps the custom provider explicit', () => {
    for (const [providerID, provider] of Object.entries(PROVIDERS)) {
      if (!provider.defaultModel) continue;
      const section = catalog.split(`### \`${providerID}\``)[1]?.split('\n### ')[0];
      const entries = [...(section?.matchAll(/^- `([^`]+)`/gm) ?? [])].map((match) => match[1]);
      assert.ok(
        entries.includes(provider.defaultModel),
        `${providerID} default must be a model entry`,
      );
    }
    assert.match(catalog, /`openai-compatible\/<endpoint-model-id>`/);
    assert.match(catalog, /does not invent or probe a default/);
    assert.doesNotMatch(catalog, /`poolside\/poolside\//);
  });

  it('rejects Models.dev defaults that are missing or deprecated', () => {
    assertModelsDevDefaultListed('nvidia', 'nvidia/nvidia/x', { 'nvidia/x': {} });
    assert.throws(
      () => assertModelsDevDefaultListed('nvidia', 'nvidia/x', { 'nvidia/x': {} }),
      /missing from Models\.dev/,
    );
    // Poolside's Models.dev keys already carry the provider prefix.
    for (const [providerID, modelID] of [
      ['deepseek', 'x'],
      ['poolside', 'poolside/x'],
    ]) {
      assert.throws(
        () =>
          assertModelsDevDefaultListed(providerID, `${providerID}/x`, {
            [modelID]: { status: 'deprecated' },
          }),
        /deprecated on Models\.dev/,
      );
    }
  });

  it('rejects runtime defaults absent from their discovered snapshot', () => {
    assertRuntimeDefaultListed('cline', 'cline/x', ['cline/x']);
    assert.throws(
      () => assertRuntimeDefaultListed('cline', 'cline/missing', ['cline/x']),
      /Default model "cline\/missing" is missing from runtime provider "cline"/,
    );
  });

  it('publishes sourced CLI snapshots with copyable J-Bot values', () => {
    for (const providerID of [
      'commandcode',
      'opencode',
      'opencode-go',
      'cursor',
      'qoder',
      'codex',
      'cline',
      'cline-pass',
      'grok',
      'dim',
      'kilo',
    ]) {
      const section = catalog.split(`### \`${providerID}\``)[1]?.split('\n### ')[0];
      assert.ok(section, `missing ${providerID} catalog section`);
      assert.match(section, /- Source:/);
      assert.ok(section.includes(`- \`${providerID}/`));
    }

    assert.match(catalog, /`codex debug models`/);
    assert.match(catalog, /`grok models`/);
    assert.match(catalog, /authenticated remote catalog/);
    // Cline's free list is live upstream data; pin the marker, not model IDs.
    assert.match(catalog, /^- `cline\/[^`]+` \*\*\(free\)\*\*$/m);
    assert.doesNotMatch(catalog, /`kilo\/kilo\/[^`]+`/);
  });

  // Nothing but a text match links the catalog's claimed pins to the Dockerfile:
  // #100 swapped `@openai/codex` for the ACP adapter, and the generator threw on
  // every run after that while the stale file kept looking fine.
  it('sources every CLI snapshot from a package the Dockerfile still pins', () => {
    // Scoped names carry their own `@`, so the version is whatever follows the last one.
    const splitPin = (token: string): [string, string] => {
      const at = token.lastIndexOf('@');
      return [token.slice(0, at), token.slice(at + 1)];
    };
    const pins = new Map(
      [...dockerfile.matchAll(/npm install -g (.*)/g)]
        .flatMap((match) => match[1].split(/\s+/))
        .filter((token) => token.lastIndexOf('@') > 0)
        .map(splitPin),
    );
    const claims = [...catalog.matchAll(/Docker-pinned npm package \[`([^`]+)`\]/g)].map((match) =>
      splitPin(match[1]),
    );

    // Enumerated so a provider cannot quietly drop its source line. Deduped
    // because cline-pass is served by Cline's package and claims it too.
    assert.deepEqual([...new Set(claims.map(([pkg]) => pkg))].sort(), [
      '@agentclientprotocol/codex-acp',
      '@kilocode/cli',
      '@opencode/cli',
      '@qoder-ai/qodercli',
      '@xai-official/grok',
      'cline',
      'command-code',
      'dimcode',
    ]);
    for (const [pkg, version] of claims) {
      assert.equal(pins.get(pkg), version, `${pkg} claims ${version}`);
    }
  });

  it('documents the one non-enumerable CLI boundary', () => {
    const devin = catalog.split('### `devin`')[1]?.split('\n### ')[0];
    assert.ok(devin);
    assert.match(devin, /no machine-readable or non-interactive list/);
    assert.match(devin, /`devin\/default`/);
  });
});
