import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { configFile, loadApplied, loadConfig, saveApplied } from '../src/core/config.mjs';
import { AgearError, EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import { buildDashboardState, computeRecommendation, renderDashboardHeader } from '../src/tui/dashboard.mjs';
import { buildSyncPreviewPlan } from '../src/tui/sync-preview.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
import { createNodeScriptBin, resolveRealGit } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

function withIsolatedEnv(t, overrides) {
  const keys = new Set([
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGEAR_GH_BIN', 'GH_BIN', 'AGEAR_GIT_BIN',
    'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'NO_COLOR', 'FORCE_COLOR', 'AGEAR_NO_UPDATE_CHECK',
    ...Object.keys(overrides),
  ]);
  const prev = Object.fromEntries([...keys].map(k => [k, process.env[k]]));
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

function baseMachineEnv(home, extra = {}) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    AGEAR_NO_UPDATE_CHECK: '1',
    ...extra,
  };
}

function runBin(args, envOverrides = {}, opts = {}) {
  const env = { ...process.env, NO_COLOR: '1', AGEAR_NO_UPDATE_CHECK: '1' };
  delete env.FORCE_COLOR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env,
    cwd: opts.cwd,
  });
}

function createFakeGit(dir, { remoteMap = {}, failFetch = null, failPush = null } = {}) {
  const script = `import { spawnSync } from 'node:child_process';

const REAL_GIT = ${JSON.stringify(REAL_GIT)};
const REMOTE_MAP = ${JSON.stringify(remoteMap)};
const FAIL_FETCH = ${JSON.stringify(failFetch)};
const FAIL_PUSH = ${JSON.stringify(failPush)};

const argv = process.argv.slice(2);
const globalConfigArgs = [];
let idx = 0;
while (idx < argv.length) {
  const a = argv[idx];
  if (a === '-c' && idx + 1 < argv.length) {
    globalConfigArgs.push(a, argv[idx + 1]);
    idx += 2;
  } else if ((a === '-C' || a === '--git-dir' || a === '--work-tree') && idx + 1 < argv.length) {
    globalConfigArgs.push(a, argv[idx + 1]);
    idx += 2;
  } else if (a.startsWith('-')) {
    globalConfigArgs.push(a);
    idx += 1;
  } else {
    break;
  }
}

const subcmd = argv[idx];
const rest = argv.slice(idx + 1);

if (subcmd === 'fetch' && FAIL_FETCH) {
  if (FAIL_FETCH.stderr) process.stderr.write(FAIL_FETCH.stderr);
  if (FAIL_FETCH.stdout) process.stdout.write(FAIL_FETCH.stdout);
  process.exit(FAIL_FETCH.status ?? 128);
}

if (subcmd === 'push' && FAIL_PUSH) {
  if (FAIL_PUSH.stderr) process.stderr.write(FAIL_PUSH.stderr);
  if (FAIL_PUSH.stdout) process.stdout.write(FAIL_PUSH.stdout);
  process.exit(FAIL_PUSH.status ?? 1);
}

if (['clone', 'ls-remote', 'fetch', 'push', 'pull'].includes(subcmd)) {
  const remotes = rest.filter(a => !a.startsWith('-'));
  let url = rest.find(a => Object.hasOwn(REMOTE_MAP, a)) ?? null;
  if (!url && ['fetch', 'push', 'pull'].includes(subcmd)) {
    const r = spawnSync(REAL_GIT, [...globalConfigArgs, 'remote', 'get-url', remotes[0] || 'origin'], { encoding: 'utf8' });
    if (r.status === 0 && Object.hasOwn(REMOTE_MAP, r.stdout.trim())) {
      url = r.stdout.trim();
    }
  }
  if (url) {
    const bareDir = REMOTE_MAP[url];
    if (subcmd === 'clone' || subcmd === 'ls-remote') {
      const cleanRest = rest.map(a => (a === url ? bareDir : a));
      const res = spawnSync(REAL_GIT, [...globalConfigArgs, subcmd, ...cleanRest], { stdio: 'inherit' });
      if (subcmd === 'clone' && res.status === 0) {
        spawnSync(REAL_GIT, ['-C', cleanRest.at(-1), 'remote', 'set-url', 'origin', url], { stdio: 'inherit' });
      }
      process.exit(res.status ?? 1);
    }
    const res = spawnSync(
      REAL_GIT,
      [...globalConfigArgs, '-c', \`url.\${bareDir}.insteadOf=\${url}\`, subcmd, ...rest],
      { stdio: 'inherit' },
    );
    process.exit(res.status ?? 1);
  }
}

const passthrough = spawnSync(REAL_GIT, argv, { stdio: 'inherit' });
process.exit(passthrough.status ?? 1);
`;
  return createNodeScriptBin(dir, 'git', script);
}

function seedRemoteWithSkill(root, skillId = 'shared-skill', body = '# v1\n') {
  const bare = join(root, `remote-${Math.random().toString(16).slice(2, 8)}.git`);
  const seed = join(root, `seed-${Math.random().toString(16).slice(2, 8)}`);
  runGit(['init', '--bare', '-b', 'main', bare], { env: { AGEAR_GIT_BIN: REAL_GIT } });
  runGit(['clone', bare, seed], { env: { AGEAR_GIT_BIN: REAL_GIT } });
  runGit(['config', 'user.name', 'owner'], { cwd: seed, env: { AGEAR_GIT_BIN: REAL_GIT } });
  runGit(['config', 'user.email', 'owner@example.com'], { cwd: seed, env: { AGEAR_GIT_BIN: REAL_GIT } });
  mkdirSync(join(seed, 'skills', skillId), { recursive: true });
  writeFileSync(join(seed, 'skills', skillId, 'SKILL.md'), `---\nname: ${skillId}\n---\n${body}`);
  runGit(['add', '-A'], { cwd: seed, env: { AGEAR_GIT_BIN: REAL_GIT } });
  runGit(['commit', '-m', `seed ${skillId}`], { cwd: seed, env: { AGEAR_GIT_BIN: REAL_GIT } });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed, env: { AGEAR_GIT_BIN: REAL_GIT } });
  return { bare, seed };
}

test('config syncMode defaults to read-write, toggles locally in v2-config.json, and rejects invalid values', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-cfg-syncmode-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoStatusBefore = runGit(['status', '--porcelain'], { cwd: repo }).stdout;
  assert.equal(loadConfig().syncMode, 'read-write');
  assert.equal((await runCli(['config', 'get', 'syncMode'])).trim(), 'read-write');

  const setRo = await runCli(['config', 'set', 'syncMode', 'read-only']);
  assert.equal(setRo, '✓ syncMode set to read-only (this machine only).');
  assert.equal(JSON.parse(readFileSync(configFile(), 'utf8')).syncMode, 'read-only');
  assert.equal(await runCli(['config', 'get', 'syncMode']), 'read-only');

  const listJson = JSON.parse(await runCli(['config', 'list', '-j']));
  assert.equal(listJson.config.syncMode, 'read-only');
  assert.match(await runCli(['config', 'list']), /syncMode:\s+read-only/);

  const setRw = await runCli(['config', 'set', 'syncMode', 'read-write']);
  assert.equal(setRw, '✓ syncMode set to read-write (this machine only).');

  // Ensure repo directory is untouched (syncMode never enters Git).
  assert.equal(runGit(['status', '--porcelain'], { cwd: repo }).stdout, repoStatusBefore);

  // Invalid value exits 1 with exact message (no double "agear:" prefix).
  const badSub = runBin(['config', 'set', 'syncMode', 'mirror'], env);
  assert.equal(badSub.status, 1);
  assert.equal(badSub.stderr.trim(), '× Invalid syncMode "mirror". Expected "read-write" or "read-only".');
});

test('init --read-only enables local read-only mode without mutating the cloned repo or remote', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-init-ro-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { bare } = seedRemoteWithSkill(root, 'team-skill', '# Team v1\n');
  const remoteHeadBefore = runGit(['rev-parse', 'refs/heads/main'], { cwd: bare }).stdout.trim();

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  assert.match(await runCli(['init', '-h']), /--read-only\s+Save this machine in read-only sync mode \(pull \+ apply only\)/);
  assert.match(await runCli(['sync', '-h']), /--pull-only\s+Fetch and apply remote changes only; no adopt, commit, or push \(one-shot\)/);

  const out = await runCli(['init', bare, '--read-only']);
  assert.match(out, /Read-only mode enabled for this machine: sync pulls and applies changes only\./);
  assert.equal(loadConfig().syncMode, 'read-only');

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(), remoteHeadBefore);
  assert.equal(runGit(['rev-parse', 'refs/heads/main'], { cwd: bare }).stdout.trim(), remoteHeadBefore);
  assert.equal(runGit(['status', '--porcelain'], { cwd: repo }).stdout.trim(), '');
  assert.equal(existsSync(join(home, '.agents', 'skills', 'team-skill', 'SKILL.md')), true);
});

test('sync --pull-only is one-shot, rejects write-only flags with UNSUPPORTED_OPTION, and skips adopt/commit/push', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-pull-only-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { bare, seed } = seedRemoteWithSkill(root, 'shared-skill', '# v1\n');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init', bare]);
  assert.equal(loadConfig().syncMode, 'read-write');

  // Conflicting write-only flags fail fast with UNSUPPORTED_OPTION.
  for (const flagArgs of [
    ['-m', 'msg'],
    ['--message=msg'],
    ['--with-updates'],
    ['--delete-removed'],
    ['--restore-removed'],
    ['--no-push'],
  ]) {
    const res = runBin(['sync', '--pull-only', ...flagArgs, '-j'], env);
    assert.equal(res.status, 1, `expected exit 1 for ${flagArgs.join(' ')}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.code, 'UNSUPPORTED_OPTION');
    assert.match(parsed.error, new RegExp(flagArgs[0].replace(/[-=]/gu, '\\$&')));
  }

  // Drop an untracked local skill in ~/.agents/skills and an untracked file in repo; pull-only must ignore both.
  const localOnlySkill = join(home, '.agents', 'skills', 'local-private');
  mkdirSync(localOnlySkill, { recursive: true });
  writeFileSync(join(localOnlySkill, 'SKILL.md'), '---\nname: local-private\n---\n# Private\n');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  writeFileSync(join(repo, 'notes.local.txt'), 'private note\n');

  // Remote publishes v2
  writeFileSync(join(seed, 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\n---\n# v2\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'v2'], { cwd: seed });
  runGit(['push'], { cwd: seed });

  const pullRes = await runCliResult(['sync', '--pull-only', '-j']);
  assert.equal(pullRes.exitCode, 0);
  const pullJson = JSON.parse(pullRes.text);
  assert.equal(pullJson.schema_version, 1);
  assert.equal(pullJson.sync_mode, 'read-only');
  assert.equal(pullJson.pull_only, true);
  assert.equal(pullJson.pulled, true);
  assert.match(readFileSync(join(home, '.agents', 'skills', 'shared-skill', 'SKILL.md'), 'utf8'), /# v2/);
  // Saved syncMode must remain read-write!
  assert.equal(loadConfig().syncMode, 'read-write');
  // Local private skill was NOT adopted into repo.
  assert.equal(existsSync(join(repo, 'skills', 'local-private')), false);
  assert.equal(existsSync(join(localOnlySkill, 'SKILL.md')), true);

  // Second run reports up to date (read-only).
  const idleOut = await runCli(['sync', '--pull-only']);
  assert.equal(idleOut, '✓ Up to date (read-only).');
});

test('read-only sync skips dirty managed files (exit 2, truncates >5, leaves untouched) and status/TUI display read-only mode', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-ro-dirty-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { bare, seed } = seedRemoteWithSkill(root, 'db-report', '# v1\n');
  // Seed 6 additional skills to test >5 truncation.
  for (let i = 1; i <= 6; i += 1) {
    mkdirSync(join(seed, 'skills', `extra-${i}`), { recursive: true });
    writeFileSync(join(seed, 'skills', `extra-${i}`, 'SKILL.md'), `---\nname: extra-${i}\n---\n# v1\n`);
  }
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'add extras'], { cwd: seed });
  runGit(['push'], { cwd: seed });

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init', bare, '--read-only']);

  // In clean read-only state: status displays Mode line; read-write does not.
  const cleanStatus = await runCli(['status', '--no-fetch']);
  assert.match(cleanStatus, /Mode: read-only — pulls and applies only; local edits are never pushed\./);
  const cleanStatusJson = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  assert.equal(cleanStatusJson.sync_mode, 'read-only');

  // TUI header & footer show read-only label and hint; sync preview describes pull + apply only.
  const roState = buildDashboardState();
  const roHeader = renderDashboardHeader(roState, '0.1.5', { columns: 100 }).join('\n');
  assert.match(roHeader, /read-only/);
  assert.equal(computeRecommendation(roState).action, 'sync');
  const roPreview = buildSyncPreviewPlan({
    deletedItems: [],
    adoptItems: [],
    adoptConflicts: [],
    localChangeUnits: [],
    projectLocalEdits: [],
    knownUpdates: [],
    diffPreviewText: '',
    hasDiff: false,
    hasRemote: true,
    remoteName: 'origin',
    unpushedCount: 0,
  }, { syncMode: 'read-only' });
  assert.match(roPreview.title, /Read-Only Sync/);
  const tuiIO = createScriptedTuiIO(['escape']);
  await runCli(['tui'], { tuiIO });
  assert.match(tuiIO.frames.join('\n'), /read-only: pull \+ apply only/);

  // Modify 1 managed file via symlink + 6 more tracked files, plus 1 untracked private file.
  writeFileSync(join(home, '.agents', 'skills', 'db-report', 'SKILL.md'), '---\nname: db-report\n---\n# local edit\n');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  for (let i = 1; i <= 6; i += 1) {
    writeFileSync(join(repo, 'skills', `extra-${i}`, 'SKILL.md'), `---\nname: extra-${i}\n---\n# dirty ${i}\n`);
  }
  writeFileSync(join(repo, 'local-untracked.tmp'), 'ignore me\n');

  // status -j adds warning without altering exit code 0.
  const dirtyStatusRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(dirtyStatusRes.exitCode, 0);
  const dirtyStatusJson = JSON.parse(dirtyStatusRes.text);
  assert.ok(dirtyStatusJson.warnings.some(w => /Local edits in 7 managed file\(s\) are not pushed in read-only mode\./.test(w)));

  // read-only sync exits 2, lists 5 files + "... and 2 more", never overwrites edits.
  const roSyncHuman = await runCliResult(['sync']);
  assert.equal(roSyncHuman.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.match(roSyncHuman.text, /! Read-only sync skipped: local edits in managed files are not pushed\./);
  assert.match(roSyncHuman.text, /Modified managed files:/);
  assert.match(roSyncHuman.text, /… and 2 more/);
  assert.match(roSyncHuman.text, /Nothing was overwritten\./);
  assert.match(readFileSync(join(home, '.agents', 'skills', 'db-report', 'SKILL.md'), 'utf8'), /# local edit/);

  const roSyncJsonRes = await runCliResult(['sync', '-j']);
  assert.equal(roSyncJsonRes.exitCode, 2);
  const roSyncJson = JSON.parse(roSyncJsonRes.text);
  assert.equal(roSyncJson.ok, false);
  assert.equal(roSyncJson.code, 'READ_ONLY_LOCAL_CHANGES');
  assert.equal(roSyncJson.sync_mode, 'read-only');
  assert.equal(roSyncJson.modifiedFiles.length, 7);
  assert.ok(!roSyncJson.modifiedFiles.includes('local-untracked.tmp'));

  // Also detect locally modified managed copy (Windows fallback mode: 'copy').
  for (let i = 1; i <= 6; i += 1) {
    runGit(['checkout', '--', `skills/extra-${i}/SKILL.md`], { cwd: repo });
  }
  runGit(['checkout', '--', 'skills/db-report/SKILL.md'], { cwd: repo });
  const copyTarget = join(home, '.cursor', 'skills');
  const copySkillDir = join(copyTarget, 'db-report');
  mkdirSync(copySkillDir, { recursive: true });
  const repoDbReport = join(repo, 'skills', 'db-report');
  writeFileSync(join(copySkillDir, 'SKILL.md'), readFileSync(join(repoDbReport, 'SKILL.md')));
  const origHash = directoryHash(repoDbReport);
  await runCli(['config', 'set', 'skillTargets', 'agents,cursor']);
  const ledger = loadApplied();
  ledger.skills[copyTarget] = { 'db-report': { target: repoDbReport, treeHash: origHash, mode: 'copy' } };
  saveApplied(ledger);
  // Edit managed copy only (repo stays clean).
  writeFileSync(join(copySkillDir, 'SKILL.md'), '---\nname: db-report\n---\n# copy edit\n');
  const copyDirtyRes = await runCliResult(['sync', '-j']);
  assert.equal(copyDirtyRes.exitCode, 2);
  const copyDirtyJson = JSON.parse(copyDirtyRes.text);
  assert.equal(copyDirtyJson.code, 'READ_ONLY_LOCAL_CHANGES');
  assert.deepEqual(copyDirtyJson.modifiedFiles, ['skills/db-report/SKILL.md']);
  assert.match(readFileSync(join(copySkillDir, 'SKILL.md'), 'utf8'), /# copy edit/);

  // Switching back to read-write removes Mode header line.
  await runCli(['config', 'set', 'syncMode', 'read-write']);
  const rwStatus = await runCli(['status', '--no-fetch']);
  assert.doesNotMatch(rwStatus, /^Mode: read-only/m);
  const rwHeader = renderDashboardHeader(buildDashboardState(), '0.1.5', { columns: 100 }).join('\n');
  assert.doesNotMatch(rwHeader, /read-only/);
});

test('remote push/fetch errors classify accurately, keep local commits, and never delete local skills', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remote-errors-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { bare } = seedRemoteWithSkill(root, 'keep-skill', '# Keep me\n');
  const httpsUrl = 'https://github.com/acme/shared-skills.git';

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home);
  withIsolatedEnv(t, env);

  // Clone using a fake git mapping httpsUrl -> bare.
  const initGit = createFakeGit(join(root, 'git-init'), { remoteMap: { [httpsUrl]: bare } });
  withIsolatedEnv(t, { ...env, AGEAR_GIT_BIN: initGit });
  await runCli(['init', httpsUrl]);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const localSkillMd = join(home, '.agents', 'skills', 'keep-skill', 'SKILL.md');
  assert.equal(existsSync(localSkillMd), true);

  // Make one local commit in read-write mode to verify push rejections preserve it.
  writeFileSync(localSkillMd, '---\nname: keep-skill\n---\n# Local edit committed\n');

  const pushCases = [
    {
      name: 'GH006',
      stderr: 'remote: error: GH006: Protected branch update failed for refs/heads/main.\n',
      expectedCode: 'PUSH_PROTECTED',
      match: /Push rejected: the remote branch "main" is protected\./,
    },
    {
      name: 'required-pr',
      stderr: 'remote: error: Changes must be made through a pull request.\n',
      expectedCode: 'PUSH_PROTECTED',
      match: /agear config set syncMode read-only/,
    },
    {
      name: 'required-status-check',
      stderr: 'remote: error: Required status check "ci" is expected.\n',
      expectedCode: 'PUSH_PROTECTED',
      match: /Repository permissions stay on your Git host/,
    },
    {
      name: 'push-403',
      stderr: `remote: Permission to acme/shared-skills.git denied to bob.\nfatal: unable to access '${httpsUrl}': The requested URL returned error: 403\n`,
      expectedCode: 'PUSH_FORBIDDEN',
      match: /Push rejected: your account cannot write to/,
    },
  ];

  let prevHead = runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  for (const [idx, tc] of pushCases.entries()) {
    const fakeGit = createFakeGit(join(root, `git-push-${idx}`), {
      remoteMap: { [httpsUrl]: bare },
      failPush: { status: 1, stderr: tc.stderr },
    });
    const sub = runBin(['sync', '-j'], { ...env, AGEAR_GIT_BIN: fakeGit });
    assert.equal(sub.status, 2, `${tc.name} expected exit 2, got ${sub.status}: ${sub.stdout}\n${sub.stderr}`);
    const payload = JSON.parse(sub.stdout);
    assert.equal(payload.schema_version, 1);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, tc.expectedCode);
    assert.match(payload.error, tc.match);
    assert.ok(payload.next_actions.some(a => a.command === 'agear config set syncMode read-only'));
    assert.match(payload.details.stderr, /error:|denied|GH006|status check|pull request/i);
    const curHead = runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    if (idx === 0) {
      assert.notEqual(curHead, prevHead, 'local commit must be created and kept');
      prevHead = curHead;
    } else {
      assert.equal(curHead, prevHead, 'local commit must remain intact');
    }
    assert.equal(existsSync(localSkillMd), true);
  }

  // Fetch error cases (401, 403, 404, network timeout): none may delete local skills!
  const fetchCases = [
    {
      name: '401-bad-creds',
      stderr: 'remote: Invalid username or token. Bad credentials.\nfatal: unable to access: The requested URL returned error: 401\n',
      expectedExit: 2,
      expectedCode: 'REMOTE_AUTH_FAILED',
      match: /This is a credentials problem, not a repository revocation\. Local skills were not changed\./,
    },
    {
      name: '403-denied',
      stderr: `fatal: unable to access '${httpsUrl}': The requested URL returned error: 403\n`,
      expectedExit: 2,
      expectedCode: 'REMOTE_ACCESS_DENIED',
      match: /gh repo view acme\/shared-skills/,
    },
    {
      name: '404-not-found',
      stderr: `remote: Repository not found.\nfatal: repository '${httpsUrl}' not found\n`,
      expectedExit: 2,
      expectedCode: 'REMOTE_NOT_FOUND',
      match: /Agear does not treat a failed fetch as a revocation; local skills were left untouched\./,
    },
    {
      name: 'network-timeout',
      stderr: `fatal: unable to access '${httpsUrl}': Failed to connect to github.com port 443: Operation timed out\n`,
      expectedExit: 1,
      expectedCode: 'REMOTE_NETWORK_ERROR',
      match: /Local skills were not changed\./,
    },
  ];

  for (const [idx, tc] of fetchCases.entries()) {
    const fakeGit = createFakeGit(join(root, `git-fetch-${idx}`), {
      remoteMap: { [httpsUrl]: bare },
      failFetch: { status: 128, stderr: tc.stderr },
    });
    const sub = runBin(['sync', '--pull-only', '-j'], { ...env, AGEAR_GIT_BIN: fakeGit });
    assert.equal(sub.status, tc.expectedExit, `${tc.name} exit mismatch: ${sub.stdout}\n${sub.stderr}`);
    const payload = JSON.parse(sub.stdout);
    assert.equal(payload.schema_version, 1);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, tc.expectedCode);
    assert.match(payload.error, tc.match);
    assert.doesNotMatch(payload.error, /^fatal:/m);
    assert.ok(payload.details.stderr.length > 0);
    assert.equal(existsSync(localSkillMd), true, `${tc.name} must never delete local skills`);
  }

  // Verify human mode omits redundant "agear:" prefix on classified errors.
  const human403 = runBin(['sync', '--pull-only'], {
    ...env,
    AGEAR_GIT_BIN: createFakeGit(join(root, 'git-fetch-human-403'), {
      remoteMap: { [httpsUrl]: bare },
      failFetch: { status: 128, stderr: `fatal: unable to access '${httpsUrl}': The requested URL returned error: 403\n` },
    }),
  });
  assert.equal(human403.status, 2);
  assert.match(human403.stderr, /^× Repository access denied \(403\):/);
  assert.doesNotMatch(human403.stderr, /× agear:/);

  // Confirm AgearError contract directly on invalid syncMode too.
  await assert.rejects(
    () => runCli(['config', 'set', 'syncMode', 'invalid']),
    err => err instanceof AgearError && err.code === 'INVALID_CONFIG_VALUE',
  );
});
