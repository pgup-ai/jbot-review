import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  buildDevinReadOnlyConfig,
  devinCredentialsPath,
  isDevinProvider,
  writeDevinCredentials,
} from '@symma/protocol';
import {
  buildDevinCliArgs,
  buildDevinCliConfig,
  buildDevinStopHookScript,
  createDevinCliBackend,
  devinEnvForHome,
  parseDevinCliOutput,
} from '../src/shared/devin-cli.ts';
import { CONTINUATION_NUDGE_PROMPT, truncateUtf8WithNotice } from '../src/shared/prompt.ts';

describe('Devin CLI provider helpers', () => {
  it('matches only the explicit devin provider id', () => {
    assert.equal(isDevinProvider('devin'), true);
    assert.equal(isDevinProvider(' openai '), false);
    assert.equal(isDevinProvider(' devin '), false);
  });

  it('writes the static credentials file with only the API key injected', () => {
    const home = mkdtempSync(join(tmpdir(), 'jbot-devin-home-'));
    try {
      const path = writeDevinCredentials('test-key', home);

      assert.equal(path, devinCredentialsPath(home));
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.equal(
        readFileSync(path, 'utf8'),
        [
          'windsurf_api_key = "test-key"',
          'api_server_url = "https://server.codeium.com"',
          'devin_webapp_host = "https://app.devin.ai"',
          'devin_api_url = "https://api.devin.ai"',
          '',
        ].join('\n'),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('pins Devin sessions to read-only review permissions', () => {
    assert.deepEqual(buildDevinReadOnlyConfig(), {
      permissions: {
        allow: [
          'read',
          'grep',
          'glob',
          'Read(**)',
          'Exec(git status)',
          'Exec(git diff)',
          'Exec(git log)',
          'Exec(git show)',
          'Exec(git grep)',
          'Exec(git ls-files)',
          'Exec(git rev-parse)',
          'Exec(git merge-base)',
        ],
        deny: ['edit', 'write', 'Write(**)', 'Write(/**)'],
      },
    });
  });

  it('runs Devin headlessly with the selected model', () => {
    assert.deepEqual(buildDevinCliArgs('devin/swe-1.7', '/tmp/prompt', '/tmp/config'), [
      '--respect-workspace-trust',
      'false',
      '--permission-mode',
      'dangerous',
      '--config',
      '/tmp/config',
      '--prompt-file',
      '/tmp/prompt',
      '--model',
      'swe-1.7',
      '-p',
    ]);
    assert.equal(
      buildDevinCliArgs('devin/default', '/tmp/prompt', '/tmp/config').includes('--model'),
      false,
    );
    assert.deepEqual(
      buildDevinCliArgs('devin/default', '/tmp/prompt', '/tmp/config', true).slice(-2),
      ['-c', '-p'],
    );

    assert.deepEqual(
      parseDevinCliOutput(
        "\u001b[1mWelcome to Devin CLI!\u001b[0m\nLogged in.\nYou're all set. Run devin.\nOK",
      ),
      { response: 'OK', setupOnly: false },
    );
    assert.deepEqual(
      parseDevinCliOutput("Welcome to Devin CLI!\nLogged in.\nYou're all set. Run devin."),
      { response: '', setupOnly: true },
    );
    assert.deepEqual(parseDevinCliOutput('\u001b[32m{"summary":"ok"}\u001b[0m'), {
      response: '{"summary":"ok"}',
      setupOnly: false,
    });
  });

  it('isolates the Devin child environment and disables background updates', () => {
    const config = buildDevinCliConfig(
      '/tmp/devin-home',
      '/tmp/devin-home/session-1/stop-hook.mjs',
    );
    assert.equal(config.auto_update, false);
    assert.deepEqual(config.hooks, {
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command: `'${process.execPath}' '/tmp/devin-home/session-1/stop-hook.mjs'`,
              timeout: 10,
            },
          ],
        },
      ],
    });
    assert.equal(
      buildDevinCliConfig('/h', "/h/it's.mjs").hooks.Stop[0].hooks[0].command,
      `'${process.execPath}' '/h/it'\\''s.mjs'`,
    );
    assert.deepEqual(config.permissions.deny, [
      'edit',
      'write',
      'Write(**)',
      'Write(/**)',
      'Read(/tmp/devin-home/**)',
    ]);
    assert.deepEqual(Object.values(config.read_config_from), Array(7).fill(false));
    const saved = process.env;
    process.env = { ...saved };
    try {
      process.env.DEVIN_TEST_TOKEN = 'secret';
      process.env.INPUT_DEVIN_TEST = 'secret';
      process.env.DEVIN_TEST_SAFE = 'kept';
      process.env.XDG_CONFIG_HOME = '/tmp/ambient-config';
      process.env.XDG_DATA_HOME = '/tmp/ambient-data';
      process.env.XDG_CACHE_HOME = '/tmp/ambient-cache';
      process.env.XDG_RUNTIME_DIR = '/tmp/ambient-runtime';
      process.env.GIT_CONFIG_GLOBAL = '/tmp/ambient-gitconfig';
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_DIR = '/tmp/elsewhere/.git';
      const env = devinEnvForHome('/tmp/devin-home');
      assert.equal(env.HOME, '/tmp/devin-home');
      assert.equal(env.GIT_CONFIG_GLOBAL, '/tmp/devin-home/.gitconfig');
      assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(env.GIT_CONFIG_COUNT, undefined);
      assert.equal(env.GIT_DIR, undefined);
      assert.equal(env.DEVIN_TEST_TOKEN, undefined);
      assert.equal(env.INPUT_DEVIN_TEST, undefined);
      assert.equal(env.DEVIN_TEST_SAFE, 'kept');
      assert.equal(env.XDG_CONFIG_HOME, undefined);
      assert.equal(env.XDG_DATA_HOME, undefined);
      assert.equal(env.XDG_CACHE_HOME, undefined);
      assert.equal(env.XDG_RUNTIME_DIR, undefined);
    } finally {
      process.env = saved;
    }
  });

  function fakeDevin(script: string) {
    const root = mkdtempSync(join(tmpdir(), 'jbot-devin-test-'));
    const home = join(root, 'home');
    // Git-config-sensitive characters: the safe.directory entry must survive them.
    const workspace = join(root, 'ws #1;"\\x');
    const previousPath = process.env.PATH!;
    mkdirSync(home);
    writeDevinCredentials('test-key', home);
    mkdirSync(workspace);
    writeFileSync(
      join(root, 'devin'),
      `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.GIT_OPTIONAL_LOCKS !== '0') process.exit(2);
const config = JSON.parse(
  fs.readFileSync(process.argv[process.argv.indexOf('--config') + 1], 'utf8'),
);
const stamp = ${JSON.stringify(join(root, 'onboarded'))};
const banner = "Welcome to Devin CLI!\\nYou're all set. Run devin.\\n";
${script}
`,
      { mode: 0o700 },
    );
    process.env.PATH = `${root}:${previousPath}`;
    const logs: string[] = [];
    const backend = createDevinCliBackend(workspace, home);
    return {
      root,
      home,
      workspace,
      backend,
      logs,
      log: (message: string) => logs.push(message),
      async restore() {
        await backend.stop();
        process.env.PATH = previousPath;
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it('skips Devin first-run onboarding via the pre-seeded config', async () => {
    const fake = fakeDevin(`
if (config.shell?.setup_complete) process.stdout.write('{"summary":"ok","findings":[]}');
else process.stdout.write(banner);
`);
    try {
      const review = await fake.backend.runReview('devin/default', 'context', '', fake.log);

      assert.equal(review.summary, 'ok');
      assert.equal(
        fake.logs.some((message) => message.includes('first-run setup')),
        false,
      );
    } finally {
      await fake.restore();
    }
  });

  it('still retries once if Devin onboards despite the seeded config', async () => {
    const fake = fakeDevin(`
if (fs.existsSync(stamp)) process.stdout.write('{"summary":"ok","findings":[]}');
else {
  fs.writeFileSync(stamp, '');
  process.stdout.write(banner);
}
`);
    try {
      const review = await fake.backend.runReview('devin/default', 'context', '', fake.log);

      assert.equal(review.summary, 'ok');
      assert.equal(fake.logs.filter((message) => message.includes('first-run setup')).length, 1);
    } finally {
      await fake.restore();
    }
  });

  it('retries an empty model catalog once but preserves an unsupported-model error', async () => {
    for (const [available, recovers, acp] of [
      ['', true, false],
      ['', false, false],
      ['swe-1', false, false],
      ['', true, true],
      ['', false, true],
      ['swe-1', false, true],
    ] as const) {
      const error = acp
        ? 'Error: session/set_config_option (model) failed: Resource not found: ' +
          JSON.stringify(
            { uri: 'Model not found: swe-2-high. Available models: ' + available },
            null,
            2,
          )
        : "Error: Unknown model: 'swe-2'\nAvailable: " + available + '\n';
      const fake = fakeDevin(`
const attempt = fs.existsSync(stamp) ? Number(fs.readFileSync(stamp, 'utf8')) + 1 : 1;
fs.writeFileSync(stamp, String(attempt));
if (${acp && recovers} && attempt === 1) process.stdout.write('');
else if (${recovers} && attempt > ${acp ? 2 : 1}) process.stdout.write('{"summary":"recovered","findings":[]}');
else {
  process.stderr.write(${JSON.stringify(error)});
  process.exitCode = 1;
}
`);
      try {
        const review = fake.backend.runReview('devin/swe-2', 'context', '', fake.log, {
          timeoutMs: 3000,
        });
        if (recovers) assert.equal((await review).summary, 'recovered');
        else await assert.rejects(review, /Unknown model|Model not found/);
        assert.equal(
          readFileSync(join(fake.root, 'onboarded'), 'utf8'),
          acp && recovers ? '3' : available ? '1' : '2',
        );
        assert.equal(
          fake.logs.some((line) => line.includes('empty model catalog')),
          !available,
        );
      } finally {
        await fake.restore();
      }
    }
  });

  it('allows onboarding and catalog recovery once each within one invocation', async () => {
    for (const sequence of [
      ['setup', 'catalog'],
      ['catalog', 'setup'],
    ]) {
      const fake = fakeDevin(`
const attempt = fs.existsSync(stamp) ? Number(fs.readFileSync(stamp, 'utf8')) : 0;
fs.writeFileSync(stamp, String(attempt + 1));
const result = ${JSON.stringify(sequence)}[attempt];
if (result === 'setup') process.stdout.write(banner);
else if (result === 'catalog') {
  process.stderr.write("Error: Unknown model: 'swe-2'\\nAvailable: ");
  process.exitCode = 1;
} else process.stdout.write('{"summary":"recovered","findings":[]}');
`);
      try {
        const result = await fake.backend.runReview('devin/swe-2', 'context', '', fake.log, {
          timeoutMs: 10000,
        });
        assert.equal(result.summary, 'recovered');
        assert.equal(readFileSync(join(fake.root, 'onboarded'), 'utf8'), '3');
      } finally {
        await fake.restore();
      }
    }
  });

  it('cancels only the selected Devin session and reaps remaining sessions before cleanup', async () => {
    const fake = fakeDevin(`
const prompt = fs.readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8');
const label = prompt.includes('LENS_MARKER') ? 'lens' : 'main';
fs.writeFileSync(stamp + '-' + label, JSON.stringify({ home: process.env.HOME, pid: process.pid }));
setInterval(() => {}, 1000);
`);
    const lens = fake.backend.runReview('devin/default', 'LENS_MARKER', '', fake.log, {
      label: 'review-interactions',
      timeoutMs: 60000,
    });
    const main = fake.backend.runReview('devin/default', 'MAIN_MARKER', '', fake.log, {
      timeoutMs: 60000,
    });
    const lensRejected = assert.rejects(lens, /aborted/);
    const mainRejected = assert.rejects(main, /runtime stopped/);
    try {
      const records = ['lens', 'main'].map((label) => join(fake.root, 'onboarded-' + label));
      const deadline = Date.now() + 5000;
      while (!records.every(existsSync) && Date.now() < deadline) await delay(10);
      assert.ok(records.every(existsSync));
      const [a, b] = records.map((path) => JSON.parse(readFileSync(path, 'utf8')));
      assert.notEqual(a.home, b.home);
      for (const session of [a, b]) {
        assert.equal(dirname(session.home), fake.home);
        const config = JSON.parse(readFileSync(join(session.home, 'config.json'), 'utf8'));
        assert.ok(config.permissions.deny.includes(`Read(${fake.home}/**)`));
        assert.equal(
          execFileSync('git', ['config', '--get', 'safe.directory'], {
            env: devinEnvForHome(session.home),
            encoding: 'utf8',
          }).trim(),
          fake.workspace,
        );
        assert.equal(statSync(devinCredentialsPath(session.home)).mode & 0o777, 0o600);
        assert.equal(
          readFileSync(devinCredentialsPath(session.home), 'utf8'),
          readFileSync(devinCredentialsPath(fake.home), 'utf8'),
        );
      }
      assert.equal(fake.backend.abortSessionsByLabel!('review-interactions', fake.log), 1);
      await lensRejected;
      assert.equal(existsSync(a.home), false);
      assert.throws(() => process.kill(a.pid, 0));
      process.kill(b.pid, 0);
      assert.equal(existsSync(b.home), true);
      await fake.backend.stop();
      await mainRejected;
      assert.equal(existsSync(b.home), false);
      assert.throws(() => process.kill(b.pid, 0));
      assert.equal(existsSync(devinCredentialsPath(fake.home)), true);
    } finally {
      await fake.backend.stop();
      await Promise.allSettled([lensRejected, mainRejected]);
      await fake.restore();
    }
  });

  it('relaunches once and surfaces the CLI log when Devin exits 0 without output', async () => {
    for (const [logLines, stderr, expected, exitCode, stdout] of [
      [
        [
          'INFO chisel: CLI init complete',
          'ERROR handoff: session/new failed: 429 Too Many Requests',
        ],
        '',
        /exited 0 with no output[\s\S]*429 Too Many Requests/,
      ],
      [
        ['INFO chisel: CLI init complete', 'INFO repl_mode: close time.idle=21s'],
        '',
        /close time\.idle=21s/,
      ],
      [
        [],
        'warning: bridge closed',
        /exited 0 with no output[\s\S]*stderr: warning: bridge closed/,
      ],
      [
        ['INFO chisel: CLI init complete', 'ERROR bridge: handshake failed'],
        '',
        /exited 3: [\s\S]*handshake failed/,
        3,
      ],
      [
        ['ERROR bridge: handshake failed'],
        '',
        /exited 3: partial[\s\S]*handshake failed/,
        3,
        'partial'.padEnd(1200, 'x'),
      ],
    ] as const) {
      const fake = fakeDevin(`
fs.appendFileSync(stamp, 'launch\\n');
const logs = process.env.HOME + '/.local/share/devin/cli/logs';
fs.mkdirSync(logs, { recursive: true });
fs.writeFileSync(logs + '/devin_20260911-000000_1.log', ${JSON.stringify(logLines.map((line) => `2026-09-11T00:00:00Z  ${line}`).join('\n'))});
process.stdout.write(${JSON.stringify(stdout ?? '')});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${exitCode ?? 0};
`);
      try {
        await assert.rejects(
          fake.backend.runReview('devin/default', 'context', '', fake.log, { timeoutMs: 5000 }),
          expected,
        );
        await assert.rejects(
          fake.backend.runGuidelineComplianceCheck('devin/default', 'context', '', fake.log, 5000),
          expected,
        );
        // A nonzero exit is final; only a silent exit 0 earns the relaunch.
        assert.equal(
          readFileSync(join(fake.root, 'onboarded'), 'utf8'),
          'launch\n'.repeat(exitCode ? 2 : 4),
        );
        assert.equal(
          fake.logs.filter((line) => line.includes('no output; retrying once')).length,
          exitCode ? 0 : 2,
        );
        assert.equal(
          fake.logs.some((line) => line.includes('continuation')),
          false,
        );
        assert.deepEqual(
          readdirSync(fake.home).filter((entry) => entry.startsWith('session-')),
          [],
        );
      } finally {
        await fake.restore();
      }
    }
  });

  it('rejects incomplete auxiliary replies while accepting explicit empty results', async () => {
    for (const response of [
      "I'll audit this PR. Let me regenerate the complete current diff.",
      '{}',
      '[]',
      '{"findings":[]}',
      '{"addressedPriorComments":[]}',
    ]) {
      const fake = fakeDevin('process.stdout.write(' + JSON.stringify(response) + ');');
      try {
        const guideline = fake.backend.runGuidelineComplianceCheck(
          'devin/default',
          'context',
          'guidelines',
          fake.log,
          60000,
        );
        if (response === '{"findings":[]}') assert.deepEqual(await guideline, []);
        else
          await assert.rejects(
            guideline,
            /unparseable JSON|non-object|findings array|twice ended its turn/,
          );

        const addressed = fake.backend.runAddressedPriorCommentsCheck(
          'devin/default',
          'context',
          fake.log,
          60000,
        );
        if (response === '{"addressedPriorComments":[]}') assert.deepEqual(await addressed, []);
        else
          await assert.rejects(
            addressed,
            /unparseable JSON|non-object|addressedPriorComments array|twice ended its turn/,
          );
      } finally {
        await fake.restore();
      }
    }
  });

  it('shares the review deadline with continuation and JSON repair', async () => {
    for (const response of ['I will inspect the code.', '{"summary":']) {
      const fake = fakeDevin(
        "fs.appendFileSync(stamp, 'launch\\n'); process.stdout.write(" +
          JSON.stringify(response) +
          ');',
      );
      const now = Date.now;
      let elapsed = 0;
      Date.now = () => now() + elapsed;
      try {
        await assert.rejects(
          fake.backend.runReview(
            'devin/default',
            'context',
            '',
            (message) => {
              fake.log(message);
              if (message.includes('prompt complete via devin')) elapsed = 120000;
            },
            { timeoutMs: 60000 },
          ),
          /deadline expired/,
        );
        assert.equal(readFileSync(join(fake.root, 'onboarded'), 'utf8'), 'launch\n');
      } finally {
        Date.now = now;
        await fake.restore();
      }
    }
  });

  it('reaps the CLI before fatal-signal credential cleanup', async () => {
    const fake = fakeDevin(`
process.on('SIGTERM', () => {
  setTimeout(() => {
    fs.writeFileSync(stamp + '-terminated', String(fs.existsSync(process.env.HOME)));
    process.exit(0);
  }, 50);
});
fs.writeFileSync(stamp, JSON.stringify({ pid: process.pid, home: process.env.HOME }));
setInterval(() => {}, 1000);
`);
    const driver = join(fake.root, 'driver.mjs');
    writeFileSync(
      driver,
      `
import { rmSync } from 'node:fs';
import { createDevinCliBackend } from ${JSON.stringify(new URL('../src/shared/devin-cli.ts', import.meta.url).href)};
import { onCliFatalSignal } from ${JSON.stringify(new URL('../src/shared/cli-process.ts', import.meta.url).href)};
const backend = createDevinCliBackend(${JSON.stringify(fake.workspace)}, ${JSON.stringify(fake.home)});
onCliFatalSignal(async () => {
  await backend.stop();
  rmSync(${JSON.stringify(fake.home)}, { recursive: true, force: true });
});
backend.runReview('devin/default', 'context', '', () => {}, { timeoutMs: 60000 }).catch(() => {});
setInterval(() => {}, 1000);
`,
    );
    const child = spawn(process.execPath, ['--import', 'tsx', driver], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      killSignal: 'SIGKILL',
    });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    let record: { pid: number; home: string } | undefined;
    try {
      const limit = Date.now() + 10000;
      while (!existsSync(join(fake.root, 'onboarded')) && Date.now() < limit) await delay(10);
      assert.ok(existsSync(join(fake.root, 'onboarded')), stderr);
      record = JSON.parse(readFileSync(join(fake.root, 'onboarded'), 'utf8'));
      child.kill('SIGTERM');
      const [code, signal] = await closed;
      assert.equal(code, null, stderr);
      assert.equal(signal, 'SIGTERM', stderr);
      assert.equal(readFileSync(join(fake.root, 'onboarded-terminated'), 'utf8'), 'true');
      assert.equal(existsSync(fake.home), false);
      assert.throws(() => process.kill(record!.pid, 0));
    } finally {
      child.kill('SIGKILL');
      if (record) {
        try {
          process.kill(-record.pid, 'SIGKILL');
        } catch {}
      }
      await closed;
      await fake.restore();
    }
  });

  it('nudges an announced-then-stopped turn from the Stop hook and never blocks twice', () => {
    const root = mkdtempSync(join(tmpdir(), 'jbot-devin-hook-'));
    const marker = join(root, 'nudged');
    const script = join(root, 'stop-hook.mjs');
    writeFileSync(script, buildDevinStopHookScript(marker));
    const stop = (payload: unknown) =>
      execFileSync(process.execPath, [script], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        encoding: 'utf8',
      });
    try {
      assert.deepEqual(
        JSON.parse(
          stop({ stop_hook_active: false, last_assistant_message: 'I will inspect the code.' }),
        ),
        { decision: 'block', reason: CONTINUATION_NUDGE_PROMPT },
      );
      assert.equal(existsSync(marker), true);
      rmSync(marker);
      // The CLI's own loop guard: the second stop of a nudged turn is final.
      assert.equal(
        stop({ stop_hook_active: true, last_assistant_message: 'I will inspect the code.' }),
        '',
      );
      assert.equal(
        stop({ stop_hook_active: false, last_assistant_message: '{"summary":"ok","findings":[]}' }),
        '',
      );
      assert.equal(stop('not json'), '');
      // Older CLIs omit last_assistant_message: no evidence, no nudge.
      assert.equal(stop({ stop_hook_active: false }), '');
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('continues an announced-then-stopped turn in-session via the Stop hook and repairs with -c', async () => {
    const fake = fakeDevin(`
const { execSync } = require('node:child_process');
const promptText = fs.readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8');
if (process.argv.includes('-c')) {
  fs.appendFileSync(stamp, 'continue:' + promptText.split('\\n')[0] + '\\n');
  process.stdout.write('{"summary":"ok","findings":[]}');
} else {
  fs.appendFileSync(stamp, 'launch\\n');
  const plan = 'I will inspect the code.';
  process.stdout.write(plan);
  const verdict = execSync(config.hooks.Stop[0].hooks[0].command, {
    input: JSON.stringify({ stop_hook_active: false, last_assistant_message: plan }),
    encoding: 'utf8',
  });
  if (JSON.parse(verdict).decision === 'block') process.stdout.write('{"summary": "ok", "findings": [');
}
`);
    try {
      const review = await fake.backend.runReview('devin/default', 'context', '', fake.log, {
        timeoutMs: 5000,
      });
      assert.equal(review.summary, 'ok');
      assert.equal(
        readFileSync(join(fake.root, 'onboarded'), 'utf8'),
        'launch\ncontinue:Your previous response could not be parsed as JSON.\n',
      );
      assert.equal(
        fake.logs.some((line) => line.includes('Stop hook continued')),
        true,
      );
      assert.deepEqual(
        readdirSync(fake.home).filter((entry) => entry.startsWith('session-')),
        [],
      );
    } finally {
      await fake.restore();
    }
  });

  it('falls back to a -c continuation when the hook did not fire and stops after a second announcement', async () => {
    for (const hooked of [false, true]) {
      const fake = fakeDevin(`
const { execSync } = require('node:child_process');
const promptText = fs.readFileSync(process.argv[process.argv.indexOf('--prompt-file') + 1], 'utf8');
if (process.argv.includes('-c')) {
  fs.appendFileSync(stamp, 'continue:' + promptText + '\\n');
  process.stdout.write('{"summary":"ok","findings":[]}');
} else {
  fs.appendFileSync(stamp, 'launch\\n');
  const plan = 'I will inspect the code.';
  process.stdout.write(plan);
  if (${hooked}) {
    execSync(config.hooks.Stop[0].hooks[0].command, {
      input: JSON.stringify({ stop_hook_active: false, last_assistant_message: plan }),
      encoding: 'utf8',
    });
    process.stdout.write(' Then I will report.');
  }
}
`);
      try {
        const run = fake.backend.runReview('devin/default', 'context', '', fake.log, {
          timeoutMs: 5000,
        });
        if (hooked) {
          await assert.rejects(run, /twice ended its turn/);
          assert.equal(readFileSync(join(fake.root, 'onboarded'), 'utf8'), 'launch\n');
        } else {
          assert.equal((await run).summary, 'ok');
          assert.equal(
            readFileSync(join(fake.root, 'onboarded'), 'utf8'),
            `launch\ncontinue:${CONTINUATION_NUDGE_PROMPT}\n`,
          );
        }
      } finally {
        await fake.restore();
      }
    }
  });

  it('recovers auxiliary replies in the same session like the main review', async () => {
    type Fake = ReturnType<typeof fakeDevin>;
    const finding = { path: 'a.ts', line: 1, severity: 'P1', title: 't', body: 'b' };
    const guideline = (fake: Fake) =>
      fake.backend.runGuidelineComplianceCheck('devin/default', 'context', '', fake.log, 5000);
    const cases: {
      first: string;
      repaired: string;
      run: (fake: Fake) => Promise<unknown>;
      expected: unknown;
    }[] = [
      { first: '{"guidelines": []}', repaired: '{"findings":[]}', run: guideline, expected: [] },
      {
        first: 'I will audit the guidelines first.',
        repaired: '{"findings":[]}',
        run: guideline,
        expected: [],
      },
      {
        first: '{"verdicts": "none"}',
        repaired: '{"verdicts":[{"index":0,"verdict":"refuted"}]}',
        run: (fake) =>
          fake.backend.runFindingVerification(
            'devin/default',
            'context',
            [finding],
            fake.log,
            5000,
          ),
        expected: [{ index: 0, verdict: 'refuted', reason: undefined }],
      },
      {
        first: '{"summary": 5}',
        repaired: '{"summary":"Renamed the helper."}',
        run: (fake) =>
          fake.backend.runChangesSinceLastReview('devin/default', 'delta', fake.log, 5000),
        expected: 'Renamed the helper.',
      },
    ];
    for (const { first, repaired, run, expected } of cases) {
      const fake = fakeDevin(`
fs.appendFileSync(stamp, process.argv.includes('-c') ? 'continue\\n' : 'launch\\n');
process.stdout.write(process.argv.includes('-c') ? ${JSON.stringify(repaired)} : ${JSON.stringify(first)});
`);
      try {
        assert.deepEqual(await run(fake), expected);
        assert.equal(readFileSync(join(fake.root, 'onboarded'), 'utf8'), 'launch\ncontinue\n');
      } finally {
        await fake.restore();
      }
    }
  });

  it('removes the session root when setup fails before the first launch', async () => {
    const fake = fakeDevin('');
    try {
      rmSync(devinCredentialsPath(fake.home));
      await assert.rejects(
        fake.backend.runReview('devin/default', 'context', '', fake.log, { timeoutMs: 5000 }),
        /ENOENT/,
      );
      assert.deepEqual(
        readdirSync(fake.home).filter((entry) => entry.startsWith('session-')),
        [],
      );
    } finally {
      await fake.restore();
    }
  });

  it('clears the nudge marker per CLI attempt so a relaunch cannot inherit it', async () => {
    const fake = fakeDevin(`
const { execSync } = require('node:child_process');
const launches = fs.existsSync(stamp) ? fs.readFileSync(stamp, 'utf8').split('\\n').filter(Boolean).length : 0;
fs.appendFileSync(stamp, process.argv.includes('-c') ? 'continue\\n' : 'launch\\n');
if (process.argv.includes('-c')) {
  process.stdout.write('{"summary":"ok","findings":[]}');
} else if (launches === 0) {
  // An empty final message is nudged too, then the CLI exits with nothing on stdout.
  execSync(config.hooks.Stop[0].hooks[0].command, {
    input: JSON.stringify({ stop_hook_active: false, last_assistant_message: '' }),
    encoding: 'utf8',
  });
} else {
  process.stdout.write('I will inspect the code.');
}
`);
    try {
      const review = await fake.backend.runReview('devin/default', 'context', '', fake.log, {
        timeoutMs: 5000,
      });
      assert.equal(review.summary, 'ok');
      assert.equal(
        readFileSync(join(fake.root, 'onboarded'), 'utf8'),
        'launch\nlaunch\ncontinue\n',
      );
    } finally {
      await fake.restore();
    }
  });

  it('truncates repair context by bytes with an omission notice', () => {
    const value = 'abc😃def';
    const truncated = truncateUtf8WithNotice(value, 6, 'Context');

    assert.equal(Buffer.byteLength(truncated.split('\n\n')[0]!, 'utf8') <= 6, true);
    assert.match(truncated, /\[Context truncated to \d+ bytes; omitted \d+ bytes\.\]/);
  });
});
