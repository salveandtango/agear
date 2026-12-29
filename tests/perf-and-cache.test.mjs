import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCliResult } from '../src/cli.mjs';
import { runConfig } from '../src/commands/config.mjs';
import { runDoctor, runDoctorAsync } from '../src/commands/doctor.mjs';
import { runStatus } from '../src/commands/status.mjs';
import { runSync } from '../src/commands/sync.mjs';
import {
  checkGitInstalled,
  currentBranch,
  getGitVersion,
  getRemoteUrl,
  hasHead,
  invalidateGitCache,
  isGitRepo,
  resetGitVersionCache,
  runGit,
  runWithGitCache,
} from '../src/core/git.mjs';
import { buildDashboardState } from '../src/tui/dashboard.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
import { createNodeScriptBin, resolveRealGit } from './_helpers/platform.mjs';

const REAL_GIT = resolveRealGit();

function makeCountingGit(dir) {
  const logFile = join(dir, 'git-calls.log');
  writeFileSync(logFile, '');
  const bin = createNodeScriptBin(
    dir,
    'counting-git',
    `import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, args.join(' ') + '\\n');
const res = spawnSync(${JSON.stringify(REAL_GIT)}, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`,
  );
  const readCalls = () => readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
  const resetCalls = () => writeFileSync(logFile, '');
  return { bin, logFile, readCalls, resetCalls };
}

function setupTempWorkspace(root) {
  const home = join(root, 'home');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const targets = [join(home, '.agents', 'skills'), join(home, '.claude', 'skills')];
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(join(repo, 'skills'), { recursive: true });
  for (const t of targets) mkdirSync(t, { recursive: true });

  const appliedSkills = Object.fromEntries(targets.map(t => [t, {}]));
  for (const id of ['alpha-skill', 'beta-skill', 'gamma-skill']) {
    const sdir = join(repo, 'skills', id);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, 'SKILL.md'), `---\nname: ${id}\ndescription: Test ${id}\n---\n# ${id}\n`);
    for (const t of targets) {
      symlinkSync(sdir, join(t, id));
      appliedSkills[t][id] = { target: sdir };
    }
  }

  const remoteBare = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remoteBare]);
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.name', 'test'], { cwd: repo });
  runGit(['config', 'user.email', 'test@local'], { cwd: repo });
  runGit(['remote', 'add', 'origin', remoteBare], { cwd: repo });
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  runGit(['push', '-u', 'origin', 'main'], { cwd: repo });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    skillTargets: targets,
    hosts: 'auto',
    projects: {},
  }, null, 2));
  writeFileSync(join(home, '.local', 'state', 'agear', 'v2-applied.json'), JSON.stringify({
    version: 1,
    skills: appliedSkills,
    extensions: {},
    projects: {},
  }, null, 2));

  return { home, repo, remoteBare, targets };
}

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGEAR_GIT_BIN', 'AGEAR_NO_UPDATE_CHECK',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'NO_COLOR',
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

test('runWithGitCache memoizes read-only queries and invalidates on mutating git commands', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gitcache-')));
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gitshim-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const { repo, remoteBare } = setupTempWorkspace(root);
  const remoteBare2 = join(root, 'remote2.git');
  runGit(['init', '--bare', '-b', 'main', remoteBare2]);

  const git = makeCountingGit(shimDir);
  const env = { ...process.env, AGEAR_GIT_BIN: git.bin };

  runWithGitCache(() => {
    git.resetCalls();
    assert.equal(isGitRepo(repo, { env }), true);
    assert.equal(isGitRepo(repo, { env }), true);
    assert.equal(getRemoteUrl(repo, 'origin', { env }), remoteBare);
    assert.equal(getRemoteUrl(repo, 'origin', { env }), remoteBare);
    assert.equal(currentBranch(repo, { env }), 'main');
    assert.equal(currentBranch(repo, { env }), 'main');
    assert.equal(hasHead(repo, { env }), true);
    assert.equal(hasHead(repo, { env }), true);
    assert.equal(git.readCalls().length, 4, `expected 4 cached git calls, got: ${git.readCalls().join(' | ')}`);

    // Mutating remote must invalidate getRemoteUrl cache immediately
    runGit(['remote', 'set-url', 'origin', remoteBare2], { cwd: repo, env });
    assert.equal(getRemoteUrl(repo, 'origin', { env }), remoteBare2);

    // Mutating branch via checkout must invalidate currentBranch cache immediately
    runGit(['checkout', '-b', 'feat-test'], { cwd: repo, env });
    assert.equal(currentBranch(repo, { env }), 'feat-test');
  });
});

test('getGitVersion and checkGitInstalled invoke git --version at most once per executable', t => {
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gitver-')));
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));

  resetGitVersionCache();
  const git = makeCountingGit(shimDir);
  const env = { ...process.env, AGEAR_GIT_BIN: git.bin };

  assert.equal(checkGitInstalled(env), true);
  const v1 = getGitVersion(env);
  const v2 = getGitVersion(env);
  assert.ok(v1 && v1.toLowerCase().includes('git'));
  assert.equal(v1, v2);
  assert.equal(git.readCalls().filter(c => c === '--version').length, 1);
});

test('doctor runs git --version once and uses single fetch without redundant ls-remote', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-docperf-')));
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-docshim-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const { home } = setupTempWorkspace(root);
  const git = makeCountingGit(shimDir);
  resetGitVersionCache();

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: git.bin,
    AGEAR_NO_UPDATE_CHECK: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
  });

  const syncDoc = runDoctor({ json: true, env: process.env });
  const syncCalls = git.readCalls();
  assert.equal(syncCalls.filter(c => c === '--version').length, 1);
  assert.equal(syncCalls.filter(c => c.startsWith('ls-remote')).length, 0);
  assert.equal(syncCalls.filter(c => c.startsWith('fetch ')).length, 1);

  git.resetCalls();
  const asyncDoc = await runDoctorAsync({ json: true, env: process.env });
  const asyncCalls = git.readCalls();
  assert.equal(asyncCalls.filter(c => c === '--version').length, 0, 'version should remain memoized');
  assert.equal(asyncCalls.filter(c => c.startsWith('ls-remote')).length, 0);
  assert.equal(asyncCalls.filter(c => c.startsWith('fetch ')).length, 1);

  assert.deepEqual(
    asyncDoc.checks.map(c => c.id),
    syncDoc.checks.map(c => c.id),
    'runDoctorAsync must preserve exact check ordering of runDoctor',
  );
  assert.deepEqual(asyncDoc.summary, syncDoc.summary);
});

test('non-git CLI commands spawn zero git subprocesses', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-nogit-')));
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-nogitshim-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const { home } = setupTempWorkspace(root);
  const git = makeCountingGit(shimDir);
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: git.bin,
    AGEAR_NO_UPDATE_CHECK: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
  });

  git.resetCalls();
  await runCliResult(['path'], { env: process.env });
  assert.equal(git.readCalls().length, 0, `path spawned git: ${git.readCalls().join(', ')}`);

  git.resetCalls();
  await runCliResult(['env', 'list'], { env: process.env });
  assert.equal(git.readCalls().length, 0, `env list spawned git: ${git.readCalls().join(', ')}`);

  git.resetCalls();
  await runCliResult(['--version'], { env: process.env });
  assert.equal(git.readCalls().length, 0, `--version spawned git: ${git.readCalls().join(', ')}`);
});

test('runSkillBrowser caches list scan across navigation and tab switches', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tuicache-')));
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tuishim-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const { home } = setupTempWorkspace(root);
  const git = makeCountingGit(shimDir);
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: git.bin,
    AGEAR_NO_UPDATE_CHECK: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
  });

  git.resetCalls();
  const io = createScriptedTuiIO([
    { name: 'down' },
    { name: 'down' },
    { name: 'tab' },
    { name: 'tab' },
    { name: 'left' },
    { name: 'escape' },
  ], { columns: 100, rows: 30 });
  const res = await runSkillBrowser({ io });
  assert.equal(res.quit, false);
  assert.equal(
    git.readCalls().length,
    1,
    `expected exactly 1 initial list git check across 6 keypresses, got: ${git.readCalls().join(' | ')}`,
  );
});

test('runWithGitCache({ fresh: true }) isolates from outer store and invalidateGitCache clears symlink aliases', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-freshcache-')));
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-freshshim-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  const { repo } = setupTempWorkspace(root);
  const aliasLink = join(root, 'repo-symlink');
  symlinkSync(repo, aliasLink);
  const git = makeCountingGit(shimDir);
  const env = { ...process.env, AGEAR_GIT_BIN: git.bin };

  runWithGitCache(() => {
    git.resetCalls();
    assert.equal(isGitRepo(aliasLink, { env }), true);
    assert.equal(currentBranch(aliasLink, { env }), 'main');
    assert.equal(git.readCalls().length, 2);

    // Clear via invalidateGitCache() (e.g. after cloneRepo hook or parent-dir init)
    invalidateGitCache();
    assert.equal(currentBranch(aliasLink, { env }), 'main');
    assert.equal(git.readCalls().length, 3, 'invalidateGitCache must clear symlink alias entries');

    // Fresh nested scope must not reuse outer cache entries
    runWithGitCache(() => {
      const before = git.readCalls().length;
      assert.equal(isGitRepo(aliasLink, { env }), true);
      assert.equal(git.readCalls().length, before + 1, 'fresh scope must query git instead of reusing outer store');
    }, { fresh: true });
  });
});

test('missing git degrades gracefully in config list and dashboard, and exits 1 (not 4) in status/sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-missinggit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const existingRepo = join(home, '.local', 'state', 'agear', 'repo');
  const missingRepo = join(home, '.local', 'state', 'agear', 'missing-repo');
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(existingRepo, { recursive: true });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: existingRepo,
    remote: 'origin',
    branch: 'main',
    skillTargets: [join(home, '.agents', 'skills')],
    hosts: 'auto',
    projects: {},
  }, null, 2));

  const missingGitEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: join(root, 'does-not-exist-git'),
    AGEAR_NO_UPDATE_CHECK: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
  };
  withIsolatedEnv(t, missingGitEnv);
  resetGitVersionCache();

  // Existing repoDir + missing git must not crash config list or dashboard
  const cfgRes = await runConfig(['list', '--json'], { json: true, env: process.env });
  const cfgData = JSON.parse(cfgRes.text);
  assert.equal(cfgData.ok, true);
  assert.equal(cfgData.config.remoteUrl, null);

  const dash = buildDashboardState({ env: process.env });
  assert.equal(dash.initialized, false);

  // Missing repoDir + missing git must exit 1 (GIT_NOT_INSTALLED), not exit 4 (NOT_INITIALIZED)
  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: missingRepo,
    remote: 'origin',
    branch: 'main',
    skillTargets: [join(home, '.agents', 'skills')],
    hosts: 'auto',
    projects: {},
  }, null, 2));

  await assert.rejects(
    () => runStatus({ noFetch: true, env: process.env }),
    err => err.code === 'GIT_NOT_INSTALLED' && err.exitCode === 1,
  );
  await assert.rejects(
    () => runSync({ noPush: true, env: process.env }),
    err => err.code === 'GIT_NOT_INSTALLED' && err.exitCode === 1,
  );
});

test('doctor handles unborn branch without falsely reporting unpushed remote branch', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-unborn-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const remoteBare = join(root, 'remote.git');
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', remoteBare]);
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['remote', 'add', 'origin', remoteBare], { cwd: repo });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    skillTargets: [join(home, '.agents', 'skills')],
    hosts: 'auto',
    projects: {},
  }, null, 2));
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_NO_UPDATE_CHECK: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
  });

  const doc = runDoctor({ noFetch: true, json: true, env: process.env });
  const syncCheck = doc.checks.find(c => c.id === 'workspace.sync');
  assert.ok(syncCheck);
  assert.doesNotMatch(syncCheck.detail, /not pushed yet/);
});

test('getGitVersion distinguishes Windows-style Path environment casing', t => {
  const shimDir = realpathSync(mkdtempSync(join(tmpdir(), 'agear-pathcase-')));
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));

  resetGitVersionCache();
  const git = makeCountingGit(shimDir);
  const v1 = getGitVersion({ AGEAR_GIT_BIN: git.bin, PATH: undefined, Path: '/dir-a' });
  const v2 = getGitVersion({ AGEAR_GIT_BIN: git.bin, PATH: undefined, Path: '/dir-b' });
  // On POSIX, spawnSync with PATH=undefined cannot find `node` for the shim shebang so
  // `getGitVersion` returns null; what matters is that different `Path` keys miss cache.
  if (v1 !== null && v2 !== null) {
    assert.equal(git.readCalls().filter(c => c === '--version').length, 2, 'different Path values must not share cache key');
  } else {
    resetGitVersionCache();
    const a = getGitVersion({ AGEAR_GIT_BIN: git.bin, PATH: `/dir-a:${process.env.PATH ?? ''}` });
    const b = getGitVersion({ AGEAR_GIT_BIN: git.bin, PATH: `/dir-b:${process.env.PATH ?? ''}` });
    assert.ok(a && b);
    assert.equal(git.readCalls().filter(c => c === '--version').length, 2, 'different PATH values must not share cache key');
  }
});
