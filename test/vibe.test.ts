import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildVibeCliArgs,
  firstVibeKey,
  parseVibeStream,
  vibeExitError,
  VibeTimeLimitError,
  removeVibeHome,
  vibeEnv,
  vibeExportUsage,
} from '../src/shared/vibe.ts';
import { selectReviewBackends } from '../src/shared/backend-selection.ts';
import { modelSupportsPromptCache } from '../src/shared/config.ts';
import { classifyMainShardFailure } from '../src/shared/retry-policy.ts';

describe('vibe backend', () => {
  it('routes vibe models to the Vibe CLI with the Mistral key and no prompt cache', () => {
    const selection = selectReviewBackends({
      providerID: 'vibe',
      modelID: 'deepseek-v4-1-flash-1017',
      apiKey: 'mistral-key',
      auxProviderID: 'vibe',
      auxModelID: 'deepseek-v4-1-flash-1017',
      auxApiKey: '',
    });
    assert.equal(selection.mainCliBackend, 'vibe');
    assert.equal(selection.vibeApiKey, 'mistral-key');
    assert.equal(selection.needsOpencode, false);
    assert.equal(modelSupportsPromptCache('vibe', 'deepseek-v4-1-flash-1017'), false);
  });

  it('runs the catalog model headless with auto-approved bash/read_file only', () => {
    const args = buildVibeCliArgs({
      model: 'vibe/deepseek-v4-1-flash-1017',
      promptFile: '/t/prompt.md',
      outputDir: '/t/out',
      timeLimitSeconds: 600,
    });
    assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), [
      '--model',
      'deepseek-v4-1-flash-1017',
    ]);
    assert.ok(args.includes('--auto-approve'));
    const tools = args.flatMap((arg, i) => (args[i - 1] === '--enabled-tools' ? [arg] : []));
    assert.deepEqual(tools, ['bash', 'read_file']);
  });

  it('isolates VIBE_HOME so the checkout stays untrusted and no host env leaks', () => {
    const ambient = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'leak';
    let env: NodeJS.ProcessEnv;
    try {
      env = vibeEnv('/tmp/h', 'mistral-key');
    } finally {
      if (ambient === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = ambient;
    }
    assert.equal(env.VIBE_HOME, '/tmp/h/.vibe');
    assert.equal(env.MISTRAL_API_KEY, 'mistral-key');
    assert.equal(env.OPENAI_API_KEY, undefined);
  });

  it('takes the last assistant message from the streaming NDJSON', () => {
    const stdout = [
      JSON.stringify({ type: 'message', role: 'user', content: [{ type: 'text', text: 'q' }] }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'draft' }],
      }),
      JSON.stringify({ type: 'effect', title: 'bash' }),
      'not json',
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: '{"findings":' },
          { type: 'text', text: '[]}' },
        ],
      }),
    ].join('\n');
    assert.equal(parseVibeStream(stdout), '{"findings":[]}');
    const toolOnlyLast = JSON.stringify({ type: 'message', role: 'assistant', content: [] });
    assert.equal(parseVibeStream(`${stdout}\n${toolOnlyLast}`), '');
  });

  it('reports uncached input separately from cache reads', () => {
    const usage = vibeExportUsage(
      JSON.stringify({
        usage: { input_tokens: 15334, output_tokens: 60, cached_input_tokens: 8960 },
      }),
    );
    assert.deepEqual(usage, {
      input: 6374,
      output: 60,
      reasoning: 0,
      cacheRead: 8960,
      cacheWrite: 0,
    });
  });

  it('removes a home whose plugin files Vibe made read-only', () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-vibe-test-'));
    const plugin = join(home, '.vibe', 'plugins', 'p');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, 'plugin.json'), '{}');
    chmodSync(join(plugin, 'plugin.json'), 0o444);
    chmodSync(plugin, 0o555);
    removeVibeHome(home);
    assert.equal(existsSync(home), false);
  });

  it('keeps streamed text only when Vibe stops at its deadline, and reads that as a timeout', () => {
    const deadline = vibeExitError('review', 3, 'deadline', 'stderr', '{"findings":[]}');
    assert.ok(deadline instanceof VibeTimeLimitError);
    assert.equal(deadline.text, '{"findings":[]}');
    assert.equal(classifyMainShardFailure(deadline).failureClass, 'timeout');
    const refusal = vibeExitError('review', 3, 'refusal', 'declined', '');
    assert.ok(!(refusal instanceof VibeTimeLimitError));
    assert.match(refusal.message, /exited 3 \(refusal\): declined/);
  });

  it('uses the first key of a comma-separated pool and rejects an empty one', () => {
    assert.equal(firstVibeKey(' , k1, k2'), 'k1');
    assert.throws(() => firstVibeKey(' , '), /Missing Mistral API key/);
  });
});
