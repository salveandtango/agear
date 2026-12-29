import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCliResult } from '../src/cli.mjs';
import { runDoctor, runDoctorAsync } from '../src/commands/doctor.mjs';
import {
  checkGitInstalled,
  currentBranch,
  getGitVersion,
  getRemoteUrl,
  hasHead,
  isGitRepo,
  resetGitVersionCache,
  runGit,
  runWithGitCache,
} from '../src/core/git.mjs';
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
