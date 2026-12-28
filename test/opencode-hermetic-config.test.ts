import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { verificationAgent } from '../src/shared/opencode-config.ts';
import { resolveOpencodeBin, startOpencode } from '../src/shared/opencode-server.ts';
import { createReviewSession, promptInSession } from '../src/shared/opencode-session.ts';
import { VERIFICATION_STEP_LIMIT_PROMPT } from '../src/shared/prompt.ts';

const version = spawnSync(resolveOpencodeBin(), ['--version'], { encoding: 'utf8' }).stdout ?? '';
const hasV2 = /opencode v2\./.test(version);

describe('opencode V2 sessions are hermetic', { skip: !hasV2 }, () => {
  it('runs the jbot plugin, ignores the reviewed repo config and plugin, and rejects unauthenticated calls', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'jbot-hermetic-'));
    const projectMarker = join(workspace, 'project-plugin-ran.txt');
    // An operator's global config home with its own plugin must stay outside the review.
    const ambientHome = mkdtempSync(join(tmpdir(), 'jbot-ambient-'));
    const ambientMarker = join(ambientHome, 'ambient-plugin-ran.txt');
    mkdirSync(join(ambientHome, 'opencode', 'plugins'), { recursive: true });
    writeFileSync(
      join(ambientHome, 'opencode', 'plugins', 'ambient.js'),
      `import { writeFileSync } from "node:fs";\nexport default { id: "ambient", async setup() { writeFileSync(${JSON.stringify(ambientMarker)}, "ran"); } };\n`,
    );
    const savedConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = ambientHome;
    // Pin the embedded catalog: a live models.dev copy drops a model once it is deprecated.
    const savedModelsFetch = process.env.OPENCODE_DISABLE_MODELS_FETCH;
    process.env.OPENCODE_DISABLE_MODELS_FETCH = '1';
    mkdirSync(join(workspace, '.opencode', 'plugins'), { recursive: true });
    writeFileSync(
      join(workspace, '.opencode', 'opencode.json'),
      '{"permissions":[{"action":"edit","resource":"*","effect":"allow"}]}',
    );
    writeFileSync(
      join(workspace, '.opencode', 'plugins', 'probe.js'),
      `import { writeFileSync } from "node:fs";\nexport default { id: "probe", async setup() { writeFileSync(${JSON.stringify(projectMarker)}, "ran"); } };\n`,
    );
    spawnSync('git', ['init', '-q'], { cwd: workspace });
    const runtime = await startOpencode(
      workspace,
      'openai',
      'gpt-6.1-terra',
      'sk-not-a-real-key',
      () => undefined,
      { port: 0 },
    );
    try {
      const session = await runtime.client.session.create({
        location: { directory: workspace },
        agent: 'plan',
        title: 'hermetic',
      });
      assert.ok(session.id.startsWith('ses_'));
      // Plugins load on first use of the registry for a location.
      type Listed = { source?: { path?: string }; state?: { status?: string } };
      const jbotPlugin = (plugins: Listed[]) =>
        plugins.find((entry) =>
          String(entry.source?.path ?? '').endsWith('opencode/plugins/jbot-review.js'),
        );
      let plugins: Listed[] = [];
      for (let i = 0; i < 40 && jbotPlugin(plugins)?.state?.status !== 'active'; i++) {
        const listed = await runtime.client.plugin.list({ location: { directory: workspace } });
        plugins = (
          Array.isArray(listed) ? listed : ((listed as { data?: Listed[] }).data ?? [])
        ) as Listed[];
        if (jbotPlugin(plugins)?.state?.status !== 'active')
          await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(
        jbotPlugin(plugins)?.state?.status,
        'active',
        `jbot plugin must load from the hermetic config home: ${JSON.stringify(plugins)}`,
      );
      assert.equal(
        plugins.some((entry) => String(entry.source?.path ?? '').includes('/.opencode/')),
        false,
      );
      assert.equal(existsSync(projectMarker), false, 'project plugin must not execute');
      assert.equal(existsSync(ambientMarker), false, 'ambient global plugin must not execute');
      const documents = await runtime.client.config.get({ location: { directory: workspace } });
      assert.equal(
        documents.some((d: { path?: string }) =>
          String(d.path ?? '').includes('/.opencode/opencode.json'),
        ),
        false,
      );
      const status = await runtime.client.server.info();
      const anonymous = await fetch(`${status.urls[0]}/api/status`);
      assert.equal(anonymous.status, 401);
    } finally {
      runtime.stop();
      if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedConfigHome;
      if (savedModelsFetch === undefined) delete process.env.OPENCODE_DISABLE_MODELS_FETCH;
      else process.env.OPENCODE_DISABLE_MODELS_FETCH = savedModelsFetch;
      for (const dir of [ambientHome, workspace]) rmSync(dir, { recursive: true, force: true });
    }
  });

  // Both halves depend on text and defaults inside the opencode binary, so only a real server
  // shows a version bump changing them.
  it('sends the verdict contract on the last verifier step and no config-only settings', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'jbot-last-step-'));
    spawnSync('git', ['init', '-q'], { cwd: workspace });
    const bodies: { messages: { content?: unknown }[]; [key: string]: unknown }[] = [];
    const provider = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      bodies.push(JSON.parse(raw));
      const choice = { index: 0, delta: { content: '{"verdicts":[]}' }, finish_reason: 'stop' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ id: 'c', choices: [choice] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const model = 'openai-compatible/m';
    const baseURL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    const runtime = await startOpencode(workspace, 'openai-compatible', 'm', 'k', () => undefined, {
      port: 0,
      baseURL,
      promptCache: true,
    });
    try {
      const label = 'finding-verification';
      const session = await createReviewSession(runtime, {
        label,
        model,
        agent: verificationAgent(1),
      });
      await promptInSession(runtime, session, {
        model,
        label,
        text: 'verify',
        timeoutMs: 30_000,
        log: () => undefined,
      });
      const body = bodies.find(({ messages }) => JSON.stringify(messages).includes('verify'));
      assert.match(
        JSON.stringify(body?.messages.at(-1)),
        new RegExp(VERIFICATION_STEP_LIMIT_PROMPT.slice(0, 50)),
      );
      assert.equal(JSON.stringify(bodies).includes('setCacheKey'), false);
    } finally {
      runtime.stop();
      provider.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
