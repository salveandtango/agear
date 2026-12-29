import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import {
  checkForStartupUpdate,
  DEFAULT_INSTALL_ROOT,
  DEFAULT_UPDATE_CHECK_TTL_MS,
  fetchAndSaveUpdateCheckCache,
  formatCliUpdateNotice,
  getCachedUpdate,
  isUpdateCacheFresh,
  readUpdateCheckCache,
  runCliUpdateCheck,
  shouldSkipUpdateCheck,
  spawnBackgroundUpdateRefresh,
  updateCheckCacheFile,
  writeUpdateCheckCache,
} from '../src/core/update-check.mjs';
import { buildDashboardState, renderDashboardHeader } from '../src/tui/dashboard.mjs';
import { runTui } from '../src/tui/index.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'agear-update-check-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeStderr(isTTY = true) {
  let buf = '';
  return {
    isTTY,
    write(chunk) {
      buf += String(chunk);
      return true;
    },
    output() {
      return buf;
    },
  };
}

function makeNonGitInstallRoot(t) {
  const dir = makeTempDir(t, 'agear-install-root-');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@salveandtango/agear', version: '0.1.3' }), 'utf8');
  return dir;
}

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'CI', 'AGEAR_NO_UPDATE_CHECK',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'FORCE_COLOR', 'NO_COLOR', 'TERM',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

async function startLocalServer(t, handler) {
  const server = createServer(handler);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(resolveClose));
  });
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/latest`;
}

async function waitForFile(filePath, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        const text = readFileSync(filePath, 'utf8');
        if (text.trim()) return JSON.parse(text);
      } catch {
        // retry until atomic write finishes
      }
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return null;
}

test('cache hit displays concise notice on stderr only and does not trigger refresh while fresh', t => {
  const home = makeTempDir(t);
  const installRoot = makeNonGitInstallRoot(t);
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  const cacheFile = updateCheckCacheFile(env);
  assert.equal(cacheFile, join(home, '.local', 'state', 'agear', 'update-check.json'));

  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const wrote = writeUpdateCheckCache({
    checkedAt: new Date(now - 60_000).toISOString(),
    latestVersion: '0.1.4',
    currentVersion: '0.1.3',
  }, { env });
  assert.equal(wrote, true);

  const stderr = makeFakeStderr(true);
  let refreshCalls = 0;
  const res = runCliUpdateCheck(['status'], {
    currentVersion: '0.1.3',
    env,
    stderr,
    installRoot,
    now,
    onRefresh: () => { refreshCalls += 1; },
  });

  assert.equal(res.skipped, false);
  assert.equal(res.notified, true);
  assert.equal(res.refreshTriggered, false);
  assert.equal(refreshCalls, 0);

  const plainLines = stripAnsi(stderr.output()).trimEnd().split('\n');
  assert.equal(plainLines.length, 1);
  assert.equal(plainLines[0], 'Update available: v0.1.3 → v0.1.4 · run agear self-update');
  assert.equal(
    stripAnsi(formatCliUpdateNotice({ currentVersion: '0.1.3', latestVersion: '0.1.4' })),
    'Update available: v0.1.3 → v0.1.4 · run agear self-update',
  );
});

test('already-upgraded currentVersion >= latestVersion suppresses stale cache notice immediately', t => {
  const home = makeTempDir(t);
  const installRoot = makeNonGitInstallRoot(t);
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);

  writeUpdateCheckCache({
    checkedAt: new Date(now - 10_000).toISOString(),
    latestVersion: '0.1.4',
    currentVersion: '0.1.3',
  }, { env });

  for (const currentVersion of ['0.1.4', '0.1.5', '0.2.0', '1.0.0']) {
    const stderr = makeFakeStderr(true);
    const res = runCliUpdateCheck(['status'], {
      currentVersion,
      env,
      stderr,
      installRoot,
      now,
      onRefresh: () => assert.fail('should not refresh fresh cache'),
    });
    assert.equal(res.skipped, false);
    assert.equal(res.update, null);
    assert.equal(res.notified, false);
    assert.equal(stderr.output(), '');
  }

  // Semver prerelease ordering matches compareSemver
  const cache = { latestVersion: '0.1.4', checkedAt: new Date(now).toISOString(), checkedAtMs: now };
  assert.deepEqual(getCachedUpdate(cache, '0.1.4-rc.1'), {
    currentVersion: '0.1.4-rc.1',
    latestVersion: '0.1.4',
    checkedAt: cache.checkedAt,
  });
  assert.equal(
    getCachedUpdate({ latestVersion: '0.1.4-rc.1', checkedAt: new Date(now).toISOString(), checkedAtMs: now }, '0.1.4'),
    null,
  );
});

test('corrupt or unreadable cache file is handled silently and triggers background self-heal', t => {
  const home = makeTempDir(t);
  const installRoot = makeNonGitInstallRoot(t);
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  const cacheFile = updateCheckCacheFile(env);
  mkdirSync(dirname(cacheFile), { recursive: true });

  const corruptInputs = [
    '{not valid json',
    '[]',
    'null',
    JSON.stringify({ checkedAt: 'not-a-date', latestVersion: '0.1.4', currentVersion: '0.1.3' }),
    JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: 'not-semver', currentVersion: '0.1.3' }),
    JSON.stringify({ checkedAt: new Date().toISOString() }),
  ];

  for (const content of corruptInputs) {
    writeFileSync(cacheFile, content, 'utf8');
    assert.equal(readUpdateCheckCache({ cacheFile }), null);

    const stderr = makeFakeStderr(true);
    let refreshed = 0;
    const res = runCliUpdateCheck(['status'], {
      currentVersion: '0.1.3',
      env,
      cacheFile,
      stderr,
      installRoot,
      onRefresh: () => { refreshed += 1; },
    });
    assert.equal(res.skipped, false);
    assert.equal(res.update, null);
    assert.equal(res.notified, false);
    assert.equal(res.refreshTriggered, true);
    assert.equal(refreshed, 1);
    assert.equal(stderr.output(), '');
  }

  // Unreadable path (directory where file expected) never throws on read or write
  const dirAsFile = join(home, 'cache-as-dir');
  mkdirSync(dirAsFile, { recursive: true });
  assert.equal(readUpdateCheckCache({ cacheFile: dirAsFile }), null);
  assert.equal(
    writeUpdateCheckCache({ latestVersion: '0.1.4', currentVersion: '0.1.3' }, { cacheFile: dirAsFile }),
    false,
  );
});

test('skip matrix silently skips BOTH display AND background refresh for every forbidden mode/flag/env', t => {
  const home = makeTempDir(t);
  const installRoot = makeNonGitInstallRoot(t);
  const gitDirInstall = makeTempDir(t, 'agear-git-dir-');
  mkdirSync(join(gitDirInstall, '.git'), { recursive: true });
  const gitWorktreeInstall = makeTempDir(t, 'agear-git-file-');
  writeFileSync(join(gitWorktreeInstall, '.git'), 'gitdir: /tmp/fake\n', 'utf8');

  const baseEnv = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  // Stale cache WITH newer version: if skip fails, BOTH notice and refresh would fire.
  const staleAt = new Date(Date.UTC(2026, 0, 1)).toISOString();
  writeUpdateCheckCache({ checkedAt: staleAt, latestVersion: '9.9.9', currentVersion: '0.1.3' }, { env: baseEnv });
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);

  const cases = [
    { name: '-j after command', argv: ['status', '-j'] },
    { name: '-j before command', argv: ['-j', 'status'] },
    { name: '--json flag', argv: ['status', '--json'] },
    { name: 'agear run', argv: ['run', '--skill', 'demo', '--', 'echo', 'hi'] },
    { name: 'agear path', argv: ['path'] },
    { name: 'agear self-update', argv: ['self-update'] },
    { name: 'agear self-update --check', argv: ['self-update', '--check'] },
    { name: 'agear upgrade alias', argv: ['upgrade'] },
    { name: 'agear doctor', argv: ['doctor'] },
    { name: 'agear doctor --no-fetch', argv: ['doctor', '--no-fetch'] },
    { name: 'agear completion zsh', argv: ['completion', 'zsh'] },
    { name: 'agear completion bash', argv: ['completion', 'bash'] },
    { name: 'agear __complete status', argv: ['__complete', 'status'] },
    { name: '--version', argv: ['--version'] },
    { name: '-v', argv: ['-v'] },
    { name: '--help', argv: ['--help'] },
    { name: '-h', argv: ['-h'] },
    { name: 'subcommand -h', argv: ['status', '-h'] },
    { name: 'help command', argv: ['help', 'status'] },
    { name: 'non-TTY stderr', argv: ['status'], isTTY: false },
    { name: 'CI=1', argv: ['status'], env: { ...baseEnv, CI: '1' } },
    { name: 'CI=true', argv: ['status'], env: { ...baseEnv, CI: 'true' } },
    { name: 'CI=TRUE', argv: ['status'], env: { ...baseEnv, CI: 'TRUE' } },
    { name: 'CI=True', argv: ['status'], env: { ...baseEnv, CI: 'True' } },
    { name: 'AGEAR_NO_UPDATE_CHECK=1', argv: ['status'], env: { ...baseEnv, AGEAR_NO_UPDATE_CHECK: '1' } },
    { name: 'AGEAR_NO_UPDATE_CHECK=true', argv: ['status'], env: { ...baseEnv, AGEAR_NO_UPDATE_CHECK: 'true' } },
    { name: 'AGEAR_NO_UPDATE_CHECK=TRUE', argv: ['status'], env: { ...baseEnv, AGEAR_NO_UPDATE_CHECK: 'TRUE' } },
    { name: '.git directory checkout', argv: ['status'], installRoot: gitDirInstall },
    { name: '.git worktree file checkout', argv: ['status'], installRoot: gitWorktreeInstall },
    { name: 'repo DEFAULT_INSTALL_ROOT checkout', argv: ['status'], installRoot: DEFAULT_INSTALL_ROOT },
  ];

  for (const tc of cases) {
    const stderr = makeFakeStderr(tc.isTTY ?? true);
    let refreshCount = 0;
    const res = runCliUpdateCheck(tc.argv, {
      currentVersion: '0.1.3',
      env: tc.env ?? baseEnv,
      stderr,
      installRoot: tc.installRoot ?? installRoot,
      now,
      onRefresh: () => { refreshCount += 1; },
    });
    assert.equal(res.skipped, true, `${tc.name}: expected skipped=true`);
    assert.equal(res.notified, false, `${tc.name}: expected notified=false`);
    assert.equal(res.refreshTriggered, false, `${tc.name}: expected refreshTriggered=false`);
    assert.equal(refreshCount, 0, `${tc.name}: must not spawn background refresh`);
    assert.equal(stderr.output(), '', `${tc.name}: must not write to stderr`);
  }

  for (const cmd of ['doctor', 'completion', '__complete']) {
    const res = shouldSkipUpdateCheck({
      argv: [cmd],
      env: baseEnv,
      stderr: makeFakeStderr(true),
      installRoot,
    });
    assert.deepEqual(res, { skip: true, reason: `command:${cmd}` });
  }

  // Non-truthy CI / opt-out values must NOT skip
  for (const envExtra of [{ CI: '0' }, { CI: 'false' }, { AGEAR_NO_UPDATE_CHECK: '0' }, { AGEAR_NO_UPDATE_CHECK: 'false' }]) {
    const gate = shouldSkipUpdateCheck({
      argv: ['status'],
      env: { ...baseEnv, ...envExtra },
      stderr: makeFakeStderr(true),
      installRoot,
    });
    assert.equal(gate.skip, false, `expected skip=false for ${JSON.stringify(envExtra)}`);
  }

  // Value flag carrying `-j` as message text must NOT be misclassified as JSON mode
  const msgGate = shouldSkipUpdateCheck({
    argv: ['sync', '-m', '-j'],
    env: baseEnv,
    stderr: makeFakeStderr(true),
    installRoot,
  });
  assert.equal(msgGate.skip, false);
});

test('background refresh triggers on missing/expired cache with detached+unref child, skips on fresh cache', t => {
  const home = makeTempDir(t);
  const installRoot = makeNonGitInstallRoot(t);
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);

  const spawnCalls = [];
  const fakeSpawn = (execPath, args, options) => {
    let unrefCalled = false;
    let errorHandlerAttached = false;
    const record = { execPath, args, options, unrefCalled: () => unrefCalled, errorHandlerAttached: () => errorHandlerAttached };
    spawnCalls.push(record);
    return {
      on(event, fn) {
        if (event === 'error' && typeof fn === 'function') errorHandlerAttached = true;
      },
      unref() {
        unrefCalled = true;
      },
    };
  };

  // 1. Missing cache -> triggers refresh with detached: true, stdio: 'ignore', unref()
  const missingRes = checkForStartupUpdate({
    argv: ['status'],
    currentVersion: '0.1.3',
    env,
    stderr: makeFakeStderr(true),
    installRoot,
    now,
    spawnImpl: fakeSpawn,
  });
  assert.equal(missingRes.skipped, false);
  assert.equal(missingRes.update, null);
  assert.equal(missingRes.refreshTriggered, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].options.detached, true);
  assert.equal(spawnCalls[0].options.stdio, 'ignore');
  assert.equal(spawnCalls[0].unrefCalled(), true);
  assert.equal(spawnCalls[0].errorHandlerAttached(), true);

  // 2. Fresh cache (23h old) -> does NOT trigger refresh
  writeUpdateCheckCache({
    checkedAt: new Date(now - (DEFAULT_UPDATE_CHECK_TTL_MS - 3_600_000)).toISOString(),
    latestVersion: '0.1.3',
    currentVersion: '0.1.3',
  }, { env });
  const freshRes = checkForStartupUpdate({
    argv: ['status'],
    currentVersion: '0.1.3',
    env,
    stderr: makeFakeStderr(true),
    installRoot,
    now,
    spawnImpl: fakeSpawn,
  });
  assert.equal(freshRes.refreshTriggered, false);
  assert.equal(spawnCalls.length, 1);

  // 3. Expired cache (exact 24h old) -> triggers refresh
  writeUpdateCheckCache({
    checkedAt: new Date(now - DEFAULT_UPDATE_CHECK_TTL_MS).toISOString(),
    latestVersion: '0.1.4',
    currentVersion: '0.1.3',
  }, { env });
  assert.equal(isUpdateCacheFresh(readUpdateCheckCache({ env }), { now }), false);
  const expiredRes = checkForStartupUpdate({
    argv: ['status'],
    currentVersion: '0.1.3',
    env,
    stderr: makeFakeStderr(true),
    installRoot,
    now,
    spawnImpl: fakeSpawn,
  });
  assert.equal(expiredRes.refreshTriggered, true);
  assert.equal(expiredRes.update?.latestVersion, '0.1.4');
  assert.equal(spawnCalls.length, 2);
});

test('fetchAndSaveUpdateCheckCache handles success, short timeout, HTTP errors, and network failures silently', async t => {
  const home = makeTempDir(t);
  const cacheFile = join(home, 'state', 'update-check.json');

  // 1. Success against local mock npm registry
  const okUrl = await startLocalServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: '@salveandtango/agear', version: '0.1.4' }));
  });
  const saved = await fetchAndSaveUpdateCheckCache({
    cacheFile,
    currentVersion: '0.1.3',
    registryUrl: okUrl,
    timeoutMs: 1500,
  });
  assert.equal(saved?.latestVersion, '0.1.4');
  assert.equal(saved?.currentVersion, '0.1.3');
  const onDisk = readUpdateCheckCache({ cacheFile });
  assert.equal(onDisk?.latestVersion, '0.1.4');
  assert.equal(onDisk?.currentVersion, '0.1.3');

  // 2. Short timeout against hanging server aborts quickly and preserves existing cache
  const hangUrl = await startLocalServer(t, () => {
    // intentionally never respond
  });
  const started = Date.now();
  const timedOut = await fetchAndSaveUpdateCheckCache({
    cacheFile,
    currentVersion: '0.1.3',
    registryUrl: hangUrl,
    timeoutMs: 120,
  });
  const elapsed = Date.now() - started;
  assert.equal(timedOut, null);
  assert.ok(elapsed < 1500, `expected timeout to abort quickly, took ${elapsed}ms`);
  assert.equal(readUpdateCheckCache({ cacheFile })?.latestVersion, '0.1.4');

  // 3. HTTP 500 and malformed JSON fail silently and preserve existing cache
  const errUrl = await startLocalServer(t, (_req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('registry down');
  });
  assert.equal(await fetchAndSaveUpdateCheckCache({ cacheFile, currentVersion: '0.1.3', registryUrl: errUrl, timeoutMs: 1000 }), null);

  const badJsonUrl = await startLocalServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{bad');
  });
  assert.equal(await fetchAndSaveUpdateCheckCache({ cacheFile, currentVersion: '0.1.3', registryUrl: badJsonUrl, timeoutMs: 1000 }), null);

  // 4. Network error (rejected fetch) fails silently
  assert.equal(await fetchAndSaveUpdateCheckCache({
    cacheFile,
    currentVersion: '0.1.3',
    registryUrl: 'http://127.0.0.1:1/unreachable',
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  }), null);
  assert.equal(readUpdateCheckCache({ cacheFile })?.latestVersion, '0.1.4');
});

test('detached background worker updates cache atomically against local HTTP registry without blocking parent', async t => {
  const home = makeTempDir(t);
  const cacheFile = join(home, 'state', 'agear', 'update-check.json');
  const registryUrl = await startLocalServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: '@salveandtango/agear', version: '0.1.9' }));
  });

  const started = Date.now();
  const spawned = spawnBackgroundUpdateRefresh({
    cacheFile,
    currentVersion: '0.1.3',
    registryUrl,
    timeoutMs: 2000,
    env: { ...process.env, HOME: home },
  });
  assert.equal(spawned, true);
  assert.ok(Date.now() - started < 1000, 'spawnBackgroundUpdateRefresh must return immediately');

  const written = await waitForFile(cacheFile, { timeoutMs: 5000 });
  assert.ok(written, 'detached worker should write update-check.json');
  assert.equal(written.latestVersion, '0.1.9');
  assert.equal(written.currentVersion, '0.1.3');
  assert.ok(Number.isFinite(Date.parse(written.checkedAt)));
});

test('bin/agear.mjs in a non-git install emits stderr notice only, preserves stdout & exit code, and honors skips', t => {
  const root = makeTempDir(t, 'agear-packed-cli-');
  const installDir = join(root, 'pkg');
  const home = join(root, 'home');
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(home, '.local', 'state', 'agear'), { recursive: true });

  // Copy minimal runtime files (no `.git`) so import.meta.url resolves inside installDir
  for (const rel of ['package.json', 'bin', 'src', 'skills']) {
    cpSync(join(ROOT, rel), join(installDir, rel), { recursive: true });
  }
  const pkg = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
  writeFileSync(join(home, '.local', 'state', 'agear', 'update-check.json'), JSON.stringify({
    checkedAt: new Date().toISOString(),
    latestVersion: '99.0.0',
    currentVersion: pkg.version,
  }, null, 2), 'utf8');

  const binFile = join(installDir, 'bin', 'agear.mjs');
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };

  const runForcedTty = (cliArgs, extraEnv = {}) => {
    const harness = [
      "Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });",
      `process.argv = [process.execPath, ${JSON.stringify(binFile)}, ...${JSON.stringify(cliArgs)}];`,
      `await import(${JSON.stringify(pathToFileURL(binFile).href)});`,
    ].join('\n');
    return spawnSync(process.execPath, ['--input-type=module', '-e', harness], {
      cwd: installDir,
      encoding: 'utf8',
      env: { ...baseEnv, ...extraEnv },
    });
  };

  // 1. Non-TTY piped execution stays completely silent on stderr
  const pipedRes = spawnSync(process.execPath, [binFile, 'config', 'list'], {
    cwd: installDir,
    encoding: 'utf8',
    env: baseEnv,
  });
  assert.equal(pipedRes.status, 0);
  assert.doesNotMatch(pipedRes.stdout, /Update available/);
  assert.doesNotMatch(pipedRes.stderr, /Update available/);

  // 2. TTY execution: notice goes to stderr only; stdout and exit code 0 stay untouched
  const okRes = runForcedTty(['config', 'list']);
  assert.equal(okRes.status, 0);
  assert.doesNotMatch(okRes.stdout, /Update available/);
  assert.equal(
    stripAnsi(okRes.stderr).trim(),
    `Update available: v${pkg.version} → v99.0.0 · run agear self-update`,
  );

  // 3. Non-zero exit code (status --no-fetch returns exit 4 when workspace is not initialized) is preserved
  const statusRes = runForcedTty(['status', '--no-fetch']);
  assert.equal(statusRes.status, 4);
  assert.doesNotMatch(statusRes.stdout, /Update available/);
  assert.equal(
    stripAnsi(statusRes.stderr).trim(),
    `Update available: v${pkg.version} → v99.0.0 · run agear self-update`,
  );

  // 3b. doctor --no-fetch under a completely empty HOME writes zero files and emits no update notice
  const emptyHome = makeTempDir(t, 'agear-doctor-empty-home-');
  const emptyEnv = {
    PATH: process.env.PATH,
    HOME: emptyHome,
    XDG_CONFIG_HOME: join(emptyHome, '.config'),
    XDG_STATE_HOME: join(emptyHome, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
  const doctorHarness = [
    "Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });",
    `process.argv = [process.execPath, ${JSON.stringify(binFile)}, 'doctor', '--no-fetch'];`,
    `await import(${JSON.stringify(pathToFileURL(binFile).href)});`,
  ].join('\n');
  const doctorRes = spawnSync(process.execPath, ['--input-type=module', '-e', doctorHarness], {
    cwd: installDir,
    encoding: 'utf8',
    env: emptyEnv,
  });
  assert.equal(doctorRes.status, 1);
  assert.equal(doctorRes.stderr, '');
  assert.equal(existsSync(join(emptyHome, '.local', 'state', 'agear')), false);
  assert.equal(existsSync(join(emptyHome, '.config', 'agear')), false);
  const repoDir = join(home, '.local', 'state', 'agear', 'repo');
  // 4. Opt-out / CI / JSON / path / --version suppress stderr notice completely
  const optOutRes = runForcedTty(['config', 'list'], { AGEAR_NO_UPDATE_CHECK: '1' });
  assert.equal(optOutRes.status, 0);
  assert.equal(optOutRes.stderr, '');

  const ciRes = runForcedTty(['config', 'list'], { CI: 'true' });
  assert.equal(ciRes.status, 0);
  assert.equal(ciRes.stderr, '');

  const jsonRes = runForcedTty(['config', 'list', '-j']);
  assert.equal(jsonRes.status, 0);
  assert.equal(JSON.parse(jsonRes.stdout).ok, true);
  assert.equal(jsonRes.stderr, '');

  const pathRes = runForcedTty(['path']);
  assert.equal(pathRes.status, 0);
  assert.equal(pathRes.stdout.trim(), repoDir);
  assert.equal(pathRes.stderr, '');

  const verRes = runForcedTty(['--version']);
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), `agear ${pkg.version}`);
  assert.equal(verRes.stderr, '');

  // 5. Git checkout (`.git` present in installDir) suppresses stderr notice completely
  mkdirSync(join(installDir, '.git'), { recursive: true });
  const gitCheckoutRes = runForcedTty(['config', 'list']);
  assert.equal(gitCheckoutRes.status, 0);
  assert.equal(gitCheckoutRes.stderr, '');
});

test('doctor, completion, and __complete perform zero HTTP requests and zero disk writes in subprocess', async t => {
  const home = makeTempDir(t, 'agear-zero-write-sub-');
  const installRoot = makeNonGitInstallRoot(t);
  let requestCount = 0;
  const registryUrl = await startLocalServer(t, (_req, res) => {
    requestCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: '@salveandtango/agear', version: '99.0.0' }));
  });
  const moduleUrl = pathToFileURL(join(ROOT, 'src', 'core', 'update-check.mjs')).href;
  for (const argv of [['doctor'], ['doctor', '--no-fetch'], ['completion', 'zsh'], ['__complete', 'status']]) {
    const script = [
      `import { runCliUpdateCheck } from ${JSON.stringify(moduleUrl)};`,
      `const res = runCliUpdateCheck(${JSON.stringify(argv)}, {`,
      `  currentVersion: '0.1.6',`,
      `  installRoot: ${JSON.stringify(installRoot)},`,
      `  registryUrl: ${JSON.stringify(registryUrl)},`,
      `  isTTY: true,`,
      `});`,
      `console.log(JSON.stringify(res));`,
    ].join('\n');
    const sub = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
      },
    });
    assert.equal(sub.status, 0, sub.stderr);
    const parsed = JSON.parse(sub.stdout);
    assert.equal(parsed.skipped, true);
    assert.equal(parsed.reason, `command:${argv[0]}`);
    assert.equal(parsed.refreshTriggered, false);
    assert.equal(parsed.notified, false);
    assert.equal(sub.stderr, '');
  }
  await new Promise(r => setTimeout(r, 100));
  assert.equal(requestCount, 0);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear')), false);
  assert.equal(existsSync(join(home, '.config', 'agear')), false);
});

test('TUI header renders subtle single-line update indicator only when cached update is available', async t => {
  const root = makeTempDir(t, 'agear-tui-update-');
  const home = join(root, 'home');
  const installRoot = makeNonGitInstallRoot(t);
  const bareRemote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', bareRemote]);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  // Direct renderDashboardHeader unit check (uninitialized + narrow 56 cols)
  const state = buildDashboardState();
  const withoutUpdate = renderDashboardHeader(state, '0.1.3', { columns: 80 }).map(stripAnsi);
  assert.equal(withoutUpdate.some(line => /Update/.test(line)), false);

  const withUpdate = renderDashboardHeader(state, '0.1.3', {
    columns: 56,
    updateInfo: { currentVersion: '0.1.3', latestVersion: '0.1.4' },
  }).map(stripAnsi);
  const updateLines = withUpdate.filter(line => /Update/.test(line));
  assert.equal(updateLines.length, 1);
  assert.match(updateLines[0], /v0\.1\.3 → v0\.1\.4 · run agear self-update/);
  assert.ok(updateLines[0].length <= 56, `TUI update indicator should fit 56 cols, got ${updateLines[0].length}`);

  // End-to-end runTui with cached newer version -> renders indicator in dashboard frame
  const env = { HOME: home, XDG_STATE_HOME: join(home, '.local', 'state') };
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  writeUpdateCheckCache({
    checkedAt: new Date(now - 60_000).toISOString(),
    latestVersion: '0.1.4',
    currentVersion: '0.1.3',
  }, { env });

  const ioWithUpdate = createScriptedTuiIO(['escape']);
  let refreshCount = 0;
  await runTui({
    io: ioWithUpdate,
    autoSetup: false,
    env,
    stderr: makeFakeStderr(true),
    updateCheck: {
      currentVersion: '0.1.3',
      installRoot,
      now,
      onRefresh: () => { refreshCount += 1; },
    },
  });
  const combinedWithUpdate = stripAnsi(ioWithUpdate.frames.join('\n'));
  assert.match(combinedWithUpdate, /Update\s+v0\.1\.3 → v0\.1\.4 · run agear self-update/);
  assert.equal(refreshCount, 0);

  // End-to-end runTui when already up-to-date -> NO update indicator
  const ioNoUpdate = createScriptedTuiIO(['escape']);
  await runTui({
    io: ioNoUpdate,
    autoSetup: false,
    env,
    stderr: makeFakeStderr(true),
    updateCheck: {
      currentVersion: '0.1.4',
      installRoot,
      now,
      onRefresh: () => { refreshCount += 1; },
    },
  });
  const combinedNoUpdate = stripAnsi(ioNoUpdate.frames.join('\n'));
  assert.doesNotMatch(combinedNoUpdate, /v0\.1\.3 → v0\.1\.4/);
  assert.doesNotMatch(combinedNoUpdate, /\bUpdate\s+v/);

  // End-to-end runTui when opted out via AGEAR_NO_UPDATE_CHECK=1 -> NO update indicator, NO refresh
  const ioOptOut = createScriptedTuiIO(['escape']);
  await runTui({
    io: ioOptOut,
    autoSetup: false,
    env: { ...env, AGEAR_NO_UPDATE_CHECK: '1' },
    stderr: makeFakeStderr(true),
    updateCheck: {
      currentVersion: '0.1.3',
      installRoot,
      now: now + DEFAULT_UPDATE_CHECK_TTL_MS * 2,
      onRefresh: () => { refreshCount += 1; },
    },
  });
  assert.doesNotMatch(stripAnsi(ioOptOut.frames.join('\n')), /v0\.1\.3 → v0\.1\.4/);
  assert.equal(refreshCount, 0);

  // End-to-end runTui when uninitialized and cache is missing -> zero-write invariant skips background refresh
  rmSync(updateCheckCacheFile(env), { force: true });
  const ioMissingCache = createScriptedTuiIO(['escape']);
  await runTui({
    io: ioMissingCache,
    autoSetup: false,
    env,
    stderr: makeFakeStderr(true),
    updateCheck: {
      currentVersion: '0.1.3',
      installRoot,
      now,
      onRefresh: () => { refreshCount += 1; },
    },
  });
  assert.doesNotMatch(stripAnsi(ioMissingCache.frames.join('\n')), /\bUpdate\s+v/);
  assert.equal(refreshCount, 0);

  // Once initialized, missing cache triggers 1 background refresh cleanly
  const { saveConfig } = await import('../src/core/config.mjs');
  const repoDir = join(env.HOME, '.local', 'state', 'agear', 'repo');
  mkdirSync(repoDir, { recursive: true });
  runGit(['init', '-b', 'main'], { cwd: repoDir });
  saveConfig({ repoPath: repoDir, remote: 'origin', tools: ['claude'], skillTargets: [], hosts: [], projects: {} });
  const ioInitMissingCache = createScriptedTuiIO(['escape']);
  await runTui({
    io: ioInitMissingCache,
    autoSetup: false,
    env,
    stderr: makeFakeStderr(true),
    updateCheck: {
      currentVersion: '0.1.3',
      installRoot,
      now,
      onRefresh: () => { refreshCount += 1; },
    },
  });
  assert.doesNotMatch(stripAnsi(ioInitMissingCache.frames.join('\n')), /\bUpdate\s+v/);
  assert.equal(refreshCount, 1);
});
