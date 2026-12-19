import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  basicAuthHeader,
  childEnv,
  parsePortEnv,
  parseServerBanner,
  resolveOpencodeBin,
  startOpencode,
  waitForModels,
  waitForPlugin,
} from '../src/shared/opencode-server.ts';
import { OpenCode } from '@opencode/client';
import { fakeOpencodeServer } from './support/opencode-fake.ts';

describe('parseServerBanner', () => {
  it('needs both the listening and password lines', () => {
    assert.equal(parseServerBanner('server listening on http://127.0.0.1:4096\n'), undefined);
    assert.deepEqual(
      parseServerBanner(
        'noise\nserver listening on http://127.0.0.1:4096\nserver password abc-DEF_1\n',
      ),
      { url: 'http://127.0.0.1:4096', password: 'abc-DEF_1' },
    );
    assert.equal(basicAuthHeader('pw'), `Basic ${Buffer.from('opencode:pw').toString('base64')}`);
  });
});

describe('parsePortEnv', () => {
  it('falls back when unset or 0 (a fixed listener needs a real port) and takes a valid port', () => {
    delete process.env.JBOT_TEST_PORT;
    assert.equal(parsePortEnv('JBOT_TEST_PORT', 4096), 4096);
    process.env.JBOT_TEST_PORT = '4097';
    try {
      assert.equal(parsePortEnv('JBOT_TEST_PORT', 4096), 4097);
      process.env.JBOT_TEST_PORT = '0';
      assert.equal(parsePortEnv('JBOT_TEST_PORT', 4096), 4096);
    } finally {
      delete process.env.JBOT_TEST_PORT;
    }
  });
});

describe('resolveOpencodeBin', () => {
  it('prefers the env override, then the installed package launcher, then PATH', () => {
    assert.equal(
      resolveOpencodeBin({ JBOT_OPENCODE_BIN: '/x/opencode' }, () => '/x/pkg/package.json'),
      '/x/opencode',
    );
    assert.equal(
      resolveOpencodeBin({}, () => '/x/node_modules/@opencode/cli/package.json'),
      '/x/node_modules/@opencode/cli/bin/opencode.exe',
    );
    assert.equal(
      resolveOpencodeBin({}, () => {
        throw new Error('not installed');
      }),
      'opencode',
    );
    assert.ok(
      existsSync(resolveOpencodeBin({})),
      'the pinned package still ships bin/opencode.exe',
    );
  });
});

describe('childEnv', () => {
  const base = {
    PATH: '/bin',
    INPUT_GITHUB_TOKEN: 'gh',
    JBOT_OPENAI_API_KEY: 'jbot',
    STRIPE_SECRET: 's',
    LANG: 'C',
    OPENCODE_CONFIG_DIR: '/operator/config',
  };
  const common = {
    keys: { OPENAI_API_KEY: 'k' },
    config: { a: 1 },
    configHome: '/cfg',
    dataHome: '/data',
    sessionOptionsFile: '/data/jbot-session-options.json',
  };

  it('scrubs credentials, adds provider keys, and pins the hermetic V2 variables', () => {
    const env = childEnv({ base, scrub: true, ...common, proxyEnv: { HTTPS_PROXY: 'http://p' } });
    assert.deepEqual(env, {
      PATH: '/bin',
      LANG: 'C',
      HTTPS_PROXY: 'http://p',
      OPENAI_API_KEY: 'k',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      XDG_CONFIG_HOME: '/cfg',
      XDG_DATA_HOME: '/data',
      OPENCODE_CONFIG_CONTENT: '{"a":1}',
      JBOT_OPENCODE_SESSION_OPTIONS: '/data/jbot-session-options.json',
    });
    const kept = childEnv({ base, scrub: false, ...common });
    assert.equal(kept.INPUT_GITHUB_TOKEN, 'gh');
    assert.equal(kept.OPENAI_API_KEY, 'k');
  });
});

describe('startOpencode', () => {
  it('stops a replacement child before it announces readiness', { timeout: 5000 }, async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'jbot-boot-'));
    const bin = join(tmp, 'opencode');
    const saved = process.env.JBOT_OPENCODE_BIN;
    t.after(() => {
      if (saved === undefined) delete process.env.JBOT_OPENCODE_BIN;
      else process.env.JBOT_OPENCODE_BIN = saved;
      rmSync(tmp, { recursive: true, force: true });
    });
    writeFileSync(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
    process.env.JBOT_OPENCODE_BIN = bin;
    const controller = new AbortController();
    const pending = startOpencode('/ws', 'mistral', 'm', 'k', () => {}, {
      startupSignal: controller.signal,
    });
    controller.abort();
    await assert.rejects(pending, /server exited/);
  });

  it('removes the per-run data home when the server fails to boot', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'jbot-boot-'));
    const saved = { TMPDIR: process.env.TMPDIR, JBOT_OPENCODE_BIN: process.env.JBOT_OPENCODE_BIN };
    process.env.TMPDIR = tmp;
    process.env.JBOT_OPENCODE_BIN = join(tmp, 'missing-opencode');
    try {
      await assert.rejects(startOpencode('/ws', 'openai', 'gpt-5', 'k', () => undefined, {}));
      assert.deepEqual(
        readdirSync(tmp).filter((name) => name.startsWith('jbot-opencode-data-')),
        [],
      );
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe('waitForPlugin', () => {
  const listing = (status: string) =>
    new Response(
      JSON.stringify({
        data: [{ source: { path: '/cfg/opencode/plugins/jbot-review.js' }, state: { status } }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const client = (responses: Array<() => Response>) => {
    let calls = 0;
    return OpenCode.make({
      baseUrl: 'http://fake.local',
      fetch: async () => responses[Math.min(calls++, responses.length - 1)]!(),
    });
  };

  it('polls through errors and a pending plugin, fails fast on a failed one, and gives up at the deadline', async () => {
    await waitForPlugin(
      client([
        () => new Response('booting', { status: 503 }),
        () => listing('pending'),
        () => listing('active'),
      ]),
      '/ws',
      5_000,
    );
    await assert.rejects(
      waitForPlugin(client([() => listing('failed')]), '/ws', 5_000),
      /failed to load/,
    );
    await assert.rejects(
      waitForPlugin(client([() => listing('pending')]), '/ws', 600),
      /did not load/,
    );
  });
});

describe('waitForModels', () => {
  it('keeps polling through a server that is still booting', async () => {
    let calls = 0;
    const client = OpenCode.make({
      baseUrl: 'http://fake.local',
      fetch: async () =>
        ++calls === 1
          ? new Response('booting', { status: 503 })
          : new Response(
              JSON.stringify({
                data: [
                  { providerID: 'openai', id: 'gpt-5', limit: { context: 400000, output: 32768 } },
                ],
              }),
              {
                status: 200,
                headers: { 'content-type': 'application/json' },
              },
            ),
    });
    assert.deepEqual(await waitForModels(client, '/ws', ['openai/gpt-5'], 5_000), {
      'openai/gpt-5': { contextTokens: 400000, outputTokens: 32768 },
    });
    assert.equal(calls, 2);
  });

  it('resolves once every requested model is listed and names the missing ones otherwise', async () => {
    const fake = fakeOpencodeServer(() => ({ text: '' }), {
      models: [{ providerID: 'openai', id: 'gpt-5' }],
    });
    await waitForModels(fake.client, '/ws', ['openai/gpt-5'], 200);
    await assert.rejects(
      waitForModels(fake.client, '/ws', ['openai/gpt-5', 'anthropic/claude'], 50),
      /anthropic\/claude/,
    );
  });
});
