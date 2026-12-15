import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AI_PROVIDERS, detectAiProvider, invokeAiProviderAsync } from '../src/ai/resolver.mjs';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { createProgress } from '../src/core/ui.mjs';

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

function setupIsolatedBinDir(dir) {
  mkdirSync(dir, { recursive: true });
  symlinkSync(REAL_GIT, join(dir, 'git'));
  return dir;
}

function createFakeClaude(binDir, { delayMs = 0, logFile, responseText, exitCode = 0, stderrText = '' } = {}) {
  const workerPath = join(binDir, 'claude-mock.mjs');
  const script = `
import { readFileSync, writeFileSync } from 'node:fs';
const stdinText = readFileSync(0, 'utf8');
if (${JSON.stringify(logFile)}) {
  writeFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    argv: process.argv.slice(2),
    stdin: stdinText,
  }, null, 2));
}
if (${delayMs} > 0) {
  await new Promise(resolve => setTimeout(resolve, ${delayMs}));
}
if (${JSON.stringify(stderrText)}) {
  process.stderr.write(${JSON.stringify(stderrText)});
}
if (${JSON.stringify(responseText)}) {
  process.stdout.write(${JSON.stringify(responseText)});
}
process.exit(${exitCode});
`;
  writeFileSync(workerPath, script, 'utf8');
  const binPath = join(binDir, 'claude');
  writeFileSync(binPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(workerPath)} "$@"\n`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function makeMachineEnv(home, binDir) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PATH: binDir ? `${binDir}:/usr/bin:/bin` : '/usr/bin:/bin',
    AGEAR_GIT_BIN: REAL_GIT,
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: undefined,
    AGENT_SYNC_REPO: undefined,
    AGENT_SYNC_SKILLS_DIR: undefined,
    AGENT_SYNC_SECRETS_FILE: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
}

async function withEnv(t, envOverrides) {
  const keys = Object.keys(envOverrides);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('claude is supported in AI_PROVIDERS, auto/explicit detection, config, CLI help, and non-blocking stdin invocation', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-claude-ai-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = setupIsolatedBinDir(join(root, 'bin'));
  const callLog = join(root, 'claude-call.json');
  mkdirSync(home, { recursive: true });

  await withEnv(t, makeMachineEnv(home, binDir));

  // Verify AI_PROVIDERS and CLI help / config guides expose claude
  assert.ok(AI_PROVIDERS.includes('claude'));
  assert.match(await runCli(['sync', '-h']), /--ai <omp\|pi\|codex\|claude>/);
  assert.match(await runCli(['config', 'set', 'ai.provider', '-h']), /claude/);

  // Configure ai.provider = claude
  const setOut = await runCli(['config', 'set', 'ai.provider', 'claude']);
  assert.match(setOut, /Saved ai\.provider = claude/);
  assert.equal(await runCli(['config', 'get', 'ai.provider']), 'claude');

  // Missing claude on PATH throws a clear error for explicit provider and returns null for auto
  assert.equal(detectAiProvider({ provider: 'auto' }), null);
  assert.throws(() => detectAiProvider({ provider: 'claude' }), /not installed on PATH/);

  // Install fake claude CLI on PATH with an async delay to prove non-blocking execution
  const expectedResponse = 'Resolved with claude.\n<<<AGEAR_MERGED_START>>>\nmerged line\n<<<AGEAR_MERGED_END>>>\n';
  createFakeClaude(binDir, {
    delayMs: 220,
    logFile: callLog,
    responseText: expectedResponse,
  });

  assert.deepEqual(detectAiProvider({ provider: 'auto' }), { provider: 'claude', model: null });
  assert.deepEqual(detectAiProvider({ provider: 'claude', model: 'sonnet' }), { provider: 'claude', model: 'sonnet' });

  let timerTicks = 0;
  const ticker = setInterval(() => {
    timerTicks += 1;
  }, 40);
  let output;
  try {
    output = await invokeAiProviderAsync({ provider: 'claude', model: 'sonnet' }, 'MERGE_PROMPT_BODY');
  } finally {
    clearInterval(ticker);
  }

  assert.equal(output, expectedResponse);
  assert.ok(timerTicks >= 2, `expected event loop timer ticks during async claude invocation, got ${timerTicks}`);

  const recorded = JSON.parse(readFileSync(callLog, 'utf8'));
  assert.equal(recorded.stdin, 'MERGE_PROMPT_BODY');
  assert.ok(recorded.argv.includes('-p'));
  assert.ok(recorded.argv.includes('--output-format'));
  assert.equal(recorded.argv[recorded.argv.indexOf('--output-format') + 1], 'text');
  assert.ok(recorded.argv.includes('--no-session-persistence'));
  assert.ok(recorded.argv.includes('--tools'));
  assert.equal(recorded.argv[recorded.argv.indexOf('--tools') + 1], '');
  assert.ok(recorded.argv.includes('--model'));
  assert.equal(recorded.argv[recorded.argv.indexOf('--model') + 1], 'sonnet');
  assert.ok(!recorded.argv.includes('MERGE_PROMPT_BODY'), 'prompt must be passed via stdin, not argv');
});

async function asMachine(envOverrides, fn) {
  const keys = Object.keys(envOverrides);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function setupOverlappingConflict(root, { binDir } = {}) {
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const envA = makeMachineEnv(homeA, binDir);
  const envB = makeMachineEnv(homeB, binDir);

  await asMachine(envA, async () => {
    await runCli(['init', remote]);
    const skillDir = join(homeA, '.local', 'state', 'agear', 'repo', 'skills', 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\n---\n# Demo\nShared line\n');
    await runCli(['sync']);
  });

  await asMachine(envB, async () => {
    await runCli(['init', remote]);
    await runCli(['apply']);
  });

  const makeConflict = async (suffix) => {
    await asMachine(envA, async () => {
      const pullOut = await runCli(['sync']);
      assert.doesNotMatch(pullOut, /Unresolved conflicts remain/);
      const target = join(homeA, '.agents', 'skills', 'demo-skill', 'SKILL.md');
      writeFileSync(target, `---\nname: demo-skill\n---\n# Demo\nRemote edit ${suffix}\n`);
      const pushOut = await runCli(['sync']);
      assert.match(pushOut, /Pushed main to origin/);
    });
    await asMachine(envB, async () => {
      const target = join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md');
      writeFileSync(target, `---\nname: demo-skill\n---\n# Demo\nLocal edit ${suffix}\n`);
    });
  };

  return { homeA, homeB, envA, envB, makeConflict };
}

test('fast-choice prompt resolves [o], [t], [s], and non-interactive immediately without calling detectAi or invokeAi', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-fast-choice-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const binDir = setupIsolatedBinDir(join(root, 'bin'));
  const { homeB, envB, makeConflict } = await setupOverlappingConflict(root, { binDir });

  // 1. [o] keep local
  await makeConflict('v1');
  await asMachine(envB, async () => {
    let detectCalls = 0;
    let invokeCalls = 0;
    const logs = [];
    const prompts = [];
    const out = await runCli(['sync'], {
      detectAi: () => { detectCalls += 1; throw new Error('detectAi should not be called'); },
      invokeAi: async () => { invokeCalls += 1; throw new Error('invokeAi should not be called'); },
      io: {
        interactive: true,
        log: line => logs.push(line),
        ask: async q => { prompts.push(q); return 'o'; },
      },
    });
    assert.equal(detectCalls, 0);
    assert.equal(invokeCalls, 0);
    assert.match(logs.join('\n'), /local\/skills\/demo-skill\/SKILL\.md/);
    assert.match(logs.join('\n'), /remote\/skills\/demo-skill\/SKILL\.md/);
    assert.match(prompts[0], /\[Enter\/a\] AI auto-merge \/ \[o\] keep local \/ \[t\] take remote \/ \[s\] skip/);
    assert.match(out, /Resolved 1 file\(s\):.*\(ours\)/);
    assert.match(readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /Local edit v1/);
  });

  // 2. [t] take remote
  await makeConflict('v2');
  await asMachine(envB, async () => {
    let detectCalls = 0;
    let invokeCalls = 0;
    const out = await runCli(['sync'], {
      detectAi: () => { detectCalls += 1; return { provider: 'claude', model: null }; },
      invokeAi: async () => { invokeCalls += 1; return ''; },
      io: {
        interactive: true,
        log: () => {},
        ask: async () => 't',
      },
    });
    assert.equal(detectCalls, 0);
    assert.equal(invokeCalls, 0);
    assert.match(out, /Resolved 1 file\(s\):.*\(theirs\)/);
    assert.match(readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /Remote edit v2/);
  });

  // 3. [s] skip
  await makeConflict('v3');
  await asMachine(envB, async () => {
    let detectCalls = 0;
    let invokeCalls = 0;
    const out = await runCli(['sync'], {
      detectAi: () => { detectCalls += 1; return { provider: 'claude', model: null }; },
      invokeAi: async () => { invokeCalls += 1; return ''; },
      io: {
        interactive: true,
        log: () => {},
        ask: async () => 's',
      },
    });
    assert.equal(detectCalls, 0);
    assert.equal(invokeCalls, 0);
    assert.match(out, /Unresolved conflicts remain/);
    await runCli(['sync', '--abort']);
  });

  // 4. non-interactive (ask returns null)
  await asMachine(envB, async () => {
    let detectCalls = 0;
    let invokeCalls = 0;
    const out = await runCli(['sync'], {
      detectAi: () => { detectCalls += 1; return { provider: 'claude', model: null }; },
      invokeAi: async () => { invokeCalls += 1; return ''; },
      io: {
        interactive: false,
        log: () => {},
        ask: async () => null,
      },
    });
    assert.equal(detectCalls, 0);
    assert.equal(invokeCalls, 0);
    assert.match(out, /Unresolved conflicts remain/);
    await runCli(['sync', '--abort']);
  });
});

test('Enter or [a] triggers async AI merge with live 80ms spinner via claude CLI, plus failure fallback', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-ai-spinner-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const binDir = setupIsolatedBinDir(join(root, 'bin'));
  const callLog = join(root, 'claude-sync-call.json');
  const { homeB, envB, makeConflict } = await setupOverlappingConflict(root, { binDir });

  createFakeClaude(binDir, {
    delayMs: 320,
    logFile: callLog,
    responseText: [
      'Merged local and remote edits cleanly.',
      '<<<AGEAR_MERGED_START>>>',
      '---',
      'name: demo-skill',
      '---',
      '# Demo',
      'Merged v1 (A + B)',
      '',
      '<<<AGEAR_MERGED_END>>>',
    ].join('\n'),
  });

  // 1. Press Enter ('') -> auto-detects claude, ticks spinner during async delay, confirms with 'y'
  await makeConflict('ai1');
  await asMachine(envB, async () => {
    const streamChunks = [];
    const progressEvents = [];
    const logs = [];
    let spinnerClearedBeforeConfirm = false;

    const fakeStream = {
      isTTY: true,
      columns: 100,
      write(chunk) {
        streamChunks.push(chunk);
      },
    };
    const progress = createProgress({
      stream: fakeStream,
      enabled: true,
      onUpdate: msg => progressEvents.push(msg),
    });

    const answers = ['', 'y'];
    const out = await runCli(['sync'], {
      progress,
      io: {
        interactive: true,
        log: line => logs.push(line),
        ask: async question => {
          if (/Apply this AI merge/.test(question)) {
            spinnerClearedBeforeConfirm = streamChunks.join('').endsWith('\r\x1b[2K');
          }
          return answers.shift() ?? 'n';
        },
      },
    });
    progress.stop();

    assert.match(out, /Resolved 1 file\(s\):.*\(ai:claude\)/);
    assert.match(out, /Pushed main to origin/);
    assert.match(readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /Merged v1 \(A \+ B\)/);

    assert.ok(
      progressEvents.some(m => m === 'Resolving conflict in skills/demo-skill/SKILL.md using claude...'),
      `expected spinner status event, got: ${progressEvents.join(' | ')}`
    );
    const rendered = streamChunks.join('');
    assert.match(rendered, /⠋.*Resolving conflict in skills\/demo-skill\/SKILL\.md using claude\.\.\./);
    assert.match(rendered, /⠙.*Resolving conflict in skills\/demo-skill\/SKILL\.md using claude\.\.\./);
    assert.match(rendered, /⠹.*Resolving conflict in skills\/demo-skill\/SKILL\.md using claude\.\.\./);
    assert.equal(spinnerClearedBeforeConfirm, true, 'spinner must clear before confirmation prompt');
    assert.match(logs.join('\n'), /AI rationale:\nMerged local and remote edits cleanly\./);
  });

  // 2. Press 'a' with --ai claude --model opus, then reject AI proposal with 'o' to keep local
  await makeConflict('ai2');
  await asMachine(envB, async () => {
    const answers = ['a', 'o'];
    const out = await runCli(['sync', '--ai', 'claude', '--model', 'opus'], {
      onProgress: () => {},
      io: {
        interactive: true,
        log: () => {},
        ask: async () => answers.shift() ?? 'n',
      },
    });
    assert.match(out, /Resolved 1 file\(s\):.*\(ours\)/);
    assert.match(readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /Local edit ai2/);
    const recorded = JSON.parse(readFileSync(callLog, 'utf8'));
    assert.equal(recorded.argv[recorded.argv.indexOf('--model') + 1], 'opus');
  });

  // 3. When AI CLI fails, spinner stops cleanly and fallback [t] resolves
  createFakeClaude(binDir, {
    delayMs: 120,
    logFile: callLog,
    exitCode: 1,
    stderrText: 'mock claude error',
  });
  await makeConflict('ai-err');
  await asMachine(envB, async () => {
    const streamChunks = [];
    const logs = [];
    let clearedBeforeFallback = false;
    const progress = createProgress({
      stream: {
        isTTY: true,
        columns: 100,
        write(chunk) { streamChunks.push(chunk); },
      },
      enabled: true,
    });
    const answers = ['', 't'];
    const out = await runCli(['sync'], {
      progress,
      io: {
        interactive: true,
        log: line => logs.push(line),
        ask: async q => {
          if (/Fallback:/.test(q)) {
            clearedBeforeFallback = streamChunks.join('').endsWith('\r\x1b[2K');
          }
          return answers.shift() ?? 's';
        },
      },
    });
    progress.stop();

    assert.equal(clearedBeforeFallback, true, 'spinner must clear before failure fallback prompt');
    assert.match(logs.join('\n'), /AI merge failed for skills\/demo-skill\/SKILL\.md:.*mock claude error/);
    assert.match(out, /Resolved 1 file\(s\):.*\(theirs\)/);
    assert.match(readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /Remote edit ai-err/);
  });
});

test('sync secret-block error documents inline allow-secret and sync.json allowSecrets, and allowSecrets unblocks sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-secret-json-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = setupIsolatedBinDir(join(root, 'bin'));
  mkdirSync(home, { recursive: true });
  await withEnv(t, makeMachineEnv(home, binDir));

  await runCli(['init']);
  const repoDir = join(home, '.local', 'state', 'agear', 'repo');
  const skillDir = join(repoDir, 'skills', 'json-fixture-skill');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: json-fixture-skill\n---\n# Fixture\n');
  writeFileSync(join(skillDir, 'config.json'), '{\n  "awsKey": "AKIA1234567890ABCDEF"\n}\n');
  writeFileSync(join(skillDir, 'id_rsa'), 'dummy-key-fixture\n');

  let errMsg = '';
  await assert.rejects(
    () => runCli(['sync']),
    err => {
      errMsg = err.message;
      return true;
    }
  );
  assert.match(errMsg, /Sync blocked:/);
  assert.match(errMsg, /skills\/json-fixture-skill\/config\.json:2 \[aws-access-key\]/);
  assert.match(errMsg, /skills\/json-fixture-skill\/id_rsa \[sensitive-filename\]/);
  assert.match(errMsg, /agear:allow-secret/);
  assert.match(errMsg, /allowSecrets/);
  assert.match(errMsg, /sync\.json/);

  writeFileSync(join(repoDir, 'sync.json'), JSON.stringify({
    allowSecrets: [
      { file: 'skills/json-fixture-skill/config.json', rule: 'aws-access-key' },
      { file: 'skills/json-fixture-skill/id_rsa', rule: 'sensitive-filename' },
    ],
  }, null, 2) + '\n');

  const okOut = await runCli(['sync']);
  assert.match(okOut, /Committed local changes:/);
});
