import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { resolveRealGit } from './_helpers/platform.mjs';

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

function makeMachineEnv(home, extra = {}) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: REAL_GIT,
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    ...extra,
  };
}

function buildSubprocessEnv(overrides) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runBin(args, env, opts = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env: buildSubprocessEnv(env),
    cwd: opts.cwd,
    input: opts.input,
  });
}

test('agear run validates -p / --skill exclusivity, missing --, zero/ambiguous skill, and multi-profile duplicate key collisions', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-run-validate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home);

  // Save/restore env only for in-process init
  const keys = Object.keys(env);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'shared-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\n---\n');
  mkdirSync(join(repo, 'skills', 'untracked-dir'), { recursive: true });

  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      profA: {
        skills: ['shared-skill'],
        keys: ['KEY_A', 'SHARED_COLLISION'],
      },
      profB: {
        skills: ['shared-skill'],
        keys: ['KEY_B', 'SHARED_COLLISION'],
      },
      profC: {
        skills: ['solo-skill'],
        keys: ['KEY_C'],
      },
    },
  }), 'utf8');

  // 1. Mutually exclusive -p and --skill
  const mixRes = runBin(['run', '-p', 'profA', '--skill', 'solo-skill', '--', 'node', '-e', '0'], env);
  assert.equal(mixRes.status, 1);
  assert.match(mixRes.stderr, /Cannot combine/);
  assert.equal(mixRes.stdout, '');

  // 2. Missing `--` separator
  const noDashRes = runBin(['run', '-p', 'profC', 'node'], env);
  assert.equal(noDashRes.status, 1);
  assert.equal(noDashRes.stdout, '');

  // 3. No cwd/command guessing even when running from a skill folder
  const guessRes = runBin(['run', '--', 'node', '-e', '0'], env, { cwd: join(repo, 'skills', 'shared-skill') });
  assert.equal(guessRes.status, 1);
  assert.equal(guessRes.stdout, '');

  // 4. --skill matching 0 or >1 profiles fails fast with candidates
  const zeroRes = runBin(['run', '--skill', 'missing-skill', '--', 'node', '-e', '0'], env);
  assert.equal(zeroRes.status, 1);
  assert.match(zeroRes.stderr, /No env profile declares skill/);
  assert.equal(zeroRes.stdout, '');

  const ambigRes = runBin(['run', '--skill', 'shared-skill', '--', 'node', '-e', '0'], env);
  assert.equal(ambigRes.status, 1);
  assert.match(ambigRes.stderr, /profA/);
  assert.match(ambigRes.stderr, /profB/);
  assert.equal(ambigRes.stdout, '');

  // 5. Multi `-p` duplicate key collision fails fast without --override
  const dupRes = runBin(['run', '-p', 'profA', '-p', 'profB', '--', 'node', '-e', '0'], env);
  assert.equal(dupRes.status, 1);
  assert.match(dupRes.stderr, /Duplicate key "SHARED_COLLISION"/);
  assert.equal(dupRes.stdout, '');
});

test('agear run enforces 4-tier env merge, pure stdout, exit-code passthrough, self-healing retry_prefix, and zero sentinel leak', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-run-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  const sentinelStore = 'AGEAR_RUN_SENTINEL_STORE_99887766';
  const sentinelInherited = 'AGEAR_RUN_SENTINEL_INHERIT_55443322';
  const sentinelOptional = 'AGEAR_RUN_SENTINEL_OPT_11223344';

  mkdirSync(home, { recursive: true });
  const baseEnv = makeMachineEnv(home, {
    REQ_STORE_KEY: 'stale-parent-value',
    REQ_INHERIT_KEY: sentinelInherited,
    OPT_KEEP_KEY: sentinelOptional,
  });

  const keys = Object.keys(baseEnv);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'ext-tool'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'ext-tool', 'SKILL.md'), '---\nname: ext-tool\n---\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      ext: {
        skills: ['ext-tool'],
        keys: [
          'REQ_STORE_KEY',
          'REQ_INHERIT_KEY',
          { name: 'OPT_KEEP_KEY', required: false },
          { name: 'OPT_ABSENT_KEY', required: false },
        ],
      },
      extra: {
        keys: ['EXTRA_KEY'],
      },
    },
  }), 'utf8');

  // Before REQ_STORE_KEY is configured: env check --skill returns retry_prefix: null & owner_guidance,
  // and agear run fails fast with exit 2 and zero stdout!
  const missingEnv = { ...baseEnv, REQ_STORE_KEY: undefined };
  const beforeCheck = runBin(['env', 'check', '--skill', 'ext-tool', '-j'], missingEnv);
  assert.equal(beforeCheck.status, 2);
  const beforeJson = JSON.parse(beforeCheck.stdout);
  assert.equal(beforeJson.schema_version, 1);
  assert.equal(beforeJson.ready, false);
  assert.equal(beforeJson.retry_prefix, null);
  assert.match(beforeJson.owner_guidance, /agear env set REQ_STORE_KEY/);
  assert.doesNotMatch(beforeCheck.stdout + beforeCheck.stderr, new RegExp(sentinelInherited));

  const failRun = runBin([
    'run', '--skill', 'ext-tool', '--',
    process.execPath, '-e', 'console.log("SHOULD_NOT_RUN")',
  ], missingEnv);
  assert.equal(failRun.status, 2);
  assert.equal(failRun.stdout, '');
  assert.match(failRun.stderr, /REQ_STORE_KEY/);
  assert.doesNotMatch(failRun.stderr, /SHOULD_NOT_RUN/);
  assert.doesNotMatch(failRun.stderr, new RegExp(sentinelInherited));

  // Configure REQ_STORE_KEY and EXTRA_KEY via --stdin (also test wide-mode stderr warning)
  assert.equal(runBin(['env', 'set', 'REQ_STORE_KEY', '--stdin'], baseEnv, { input: `${sentinelStore}\n` }).status, 0);
  assert.equal(runBin(['env', 'set', 'EXTRA_KEY', '--stdin'], baseEnv, { input: 'extra-ok\n' }).status, 0);
  chmodSync(secretsFile, 0o644);

  // Self-healing: env check --skill returns ready: true and retry_prefix
  const readyCheck = runBin(['env', 'check', '--skill', 'ext-tool', '-j'], baseEnv);
  assert.equal(readyCheck.status, 0);
  const readyJson = JSON.parse(readyCheck.stdout);
  assert.equal(readyJson.ready, true);
  assert.equal(readyJson.retry_prefix, 'agear run --skill ext-tool --');
  assert.doesNotMatch(readyCheck.stdout + readyCheck.stderr, new RegExp(`${sentinelStore}|${sentinelInherited}`));

  // Run child printing strictly JSON on stdout so any stderr pollution would break JSON.parse
  const childPath = join(root, 'child.mjs');
  writeFileSync(childPath, `
    console.log(JSON.stringify({
      store: process.env.REQ_STORE_KEY,
      inherited: process.env.REQ_INHERIT_KEY,
      optKeep: process.env.OPT_KEEP_KEY,
      optAbsent: Object.hasOwn(process.env, 'OPT_ABSENT_KEY'),
      argv: process.argv.slice(2)
    }));
  `);
  const runOk = runBin([
    'run', '--skill', 'ext-tool', '--',
    process.execPath, childPath, '--json', '-h',
  ], baseEnv);
  assert.equal(runOk.status, 0, runOk.stderr);

  // stdout is PURE child JSON (store overrides stale parent; inherited kept; optional preserved/absent; post-`--` flags forwarded)
  const out = JSON.parse(runOk.stdout);
  assert.equal(out.store, sentinelStore);
  assert.equal(out.inherited, sentinelInherited);
  assert.equal(out.optKeep, sentinelOptional);
  assert.equal(out.optAbsent, false);
  assert.deepEqual(out.argv, ['--json', '-h']);

  // stderr contains inherited (& wide-mode on POSIX) warnings, NEVER leaking sentinel values
  assert.match(runOk.stderr, /inherited required key\(s\).*REQ_INHERIT_KEY/);
  if (process.platform !== 'win32') {
    assert.match(runOk.stderr, /wider than 0600/);
  }
  assert.doesNotMatch(runOk.stderr, new RegExp(`${sentinelStore}|${sentinelInherited}|${sentinelOptional}`));

  // Multi `-p` with disjoint keys + exit code passthrough (42)
  const multiRun = runBin([
    'run', '-p', 'ext', '-p', 'extra', '--',
    process.execPath, '-e', 'process.stdout.write(process.env.EXTRA_KEY); process.exit(42);',
  ], baseEnv);
  assert.equal(multiRun.status, 42);
  assert.equal(multiRun.stdout, 'extra-ok');

  // ENOENT binary exits cleanly on stderr with empty stdout
  const missingBin = runBin(['run', '-p', 'extra', '--', 'nonexistent-agear-cmd-xyz'], baseEnv);
  assert.equal(missingBin.status, 127);
  assert.equal(missingBin.stdout, '');
  assert.match(missingBin.stderr, /failed to execute/);
});

test('agear run forwards SIGTERM to child process and exits 128 + sigNum without leaking sentinels', { skip: process.platform === 'win32' }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-run-signal-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  const sentinelStore = 'AGEAR_SIG_SENTINEL_STORE_99112233';
  const sentinelInherit = 'AGEAR_SIG_SENTINEL_INHERIT_44556677';
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home, { SIG_INHERIT_KEY: sentinelInherit });

  const initRes = runBin(['init'], env);
  assert.equal(initRes.status, 0, initRes.stderr);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'sig-tool'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'sig-tool', 'SKILL.md'), '---\nname: sig-tool\n---\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      sigprof: {
        skills: ['sig-tool'],
        keys: ['SIG_STORE_KEY', 'SIG_INHERIT_KEY'],
      },
    },
  }), 'utf8');

  const setRes = runBin(['env', 'set', 'SIG_STORE_KEY', '--stdin'], env, { input: `${sentinelStore}\n` });
  assert.equal(setRes.status, 0, setRes.stderr);
  chmodSync(secretsFile, 0o644);

  const markerFile = join(root, 'sig-marker.txt');
  const childScript = join(root, 'sig-child.mjs');
  writeFileSync(childScript, [
    "import { writeFileSync } from 'node:fs';",
    `const markerFile = ${JSON.stringify(markerFile)};`,
    "if (!process.env.SIG_STORE_KEY || !process.env.SIG_INHERIT_KEY) process.exit(99);",
    "process.once('SIGTERM', () => {",
    "  writeFileSync(markerFile, 'CHILD_GOT_SIGTERM', 'utf8');",
    "  process.kill(process.pid, 'SIGTERM');",
    "});",
    "const keepAlive = setInterval(() => {}, 1000);",
    "process.stdout.write('READY\\n');",
    "setTimeout(() => { clearInterval(keepAlive); process.exit(98); }, 10000);",
  ].join('\n'), 'utf8');

  const result = await new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(
      process.execPath,
      [BIN_PATH, 'run', '--skill', 'sig-tool', '--', process.execPath, childScript],
      {
        env: buildSubprocessEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    let sent = false;
    const safetyTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      rejectPromise(new Error(`Timed out waiting for SIGTERM exit.\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 10000);

    proc.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (!sent && stdout.includes('READY\n')) {
        sent = true;
        proc.kill('SIGTERM');
      }
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });
    proc.once('error', err => {
      clearTimeout(safetyTimer);
      rejectPromise(err);
    });
    proc.once('close', (code, signal) => {
      clearTimeout(safetyTimer);
      resolvePromise({ code, signal, stdout, stderr });
    });
  });

  const expectedExit = 128 + (osConstants.signals.SIGTERM ?? 15);
  assert.equal(expectedExit, 143);
  assert.equal(result.signal, null);
  assert.equal(result.code, expectedExit, `expected exit ${expectedExit}, got ${result.code}; stderr: ${result.stderr}`);
  assert.equal(readFileSync(markerFile, 'utf8'), 'CHILD_GOT_SIGTERM');
  assert.equal(result.stdout.trim(), 'READY');
  assert.match(result.stderr, /inherited required key\(s\).*SIG_INHERIT_KEY/);
  assert.match(result.stderr, /wider than 0600/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(`${sentinelStore}|${sentinelInherit}`));
});
