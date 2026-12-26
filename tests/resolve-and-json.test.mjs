import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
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

function withIsolatedEnv(t, overrides) {
  const keys = Object.keys(overrides);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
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

test('subprocess exit codes (0, 1, 2, 3, 4), legacy ai config tolerance, and -j schema_version: 1 across commands', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-json-exit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home);
  withIsolatedEnv(t, env);

  // Exit 4 when uninitialized
  const uninitStatus = runBin(['status', '-j'], env);
  assert.equal(uninitStatus.status, 4);
  const uninitJson = JSON.parse(uninitStatus.stdout);
  assert.equal(uninitJson.schema_version, 1);
  assert.equal(uninitJson.ok, false);
  assert.equal(uninitJson.code, 'NOT_INITIALIZED');

  const uninitApply = runBin(['apply', '-j'], env);
  assert.equal(uninitApply.status, 4);
  assert.equal(JSON.parse(uninitApply.stdout).code, 'NOT_INITIALIZED');

  // Exit 1 on invalid flag / removed --ai
  const badFlag = runBin(['sync', '--ai', 'claude', '-j'], env);
  assert.equal(badFlag.status, 1);
  const badFlagJson = JSON.parse(badFlag.stdout);
  assert.equal(badFlagJson.schema_version, 1);
  assert.equal(badFlagJson.ok, false);

  // Initialize workspace and verify legacy `ai` config key is ignored cleanly
  await runCli(['init']);
  const cfgPath = join(home, '.config', 'agear', 'v2-config.json');
  const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  rawCfg.ai = { provider: 'claude', model: 'opus', command: 'legacy-cmd' };
  writeFileSync(cfgPath, JSON.stringify(rawCfg, null, 2));
  assert.equal(loadConfig().ai, undefined);

  // Verify schema_version: 1 across core -j commands with exit 0
  for (const cmdArgs of [
    ['status', '-j'],
    ['diff', '-j'],
    ['apply', '-j'],
    ['resolve', '-j'],
    ['list', '-j'],
    ['config', 'list', '-j'],
    ['env', '-j'],
    ['doctor', '--no-fetch', '-j'],
  ]) {
    const res = runBin(cmdArgs, env);
    assert.equal(res.status, 0, `${cmdArgs.join(' ')} failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.schema_version, 1, `missing schema_version in ${cmdArgs.join(' ')}`);
  }

  // Exit 3 on secret detection during sync -j
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'bad-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'bad-skill', 'SKILL.md'), '---\nname: bad-skill\n---\n');
  writeFileSync(join(repo, 'skills', 'bad-skill', 'leak.js'), 'const k = "AKIA1234567890ABCDEF";\n');

  const secretRes = runBin(['sync', '-j'], env);
  assert.equal(secretRes.status, 3);
  const secretJson = JSON.parse(secretRes.stdout);
  assert.equal(secretJson.schema_version, 1);
  assert.equal(secretJson.ok, false);
  assert.equal(secretJson.code, 'SECRET_DETECTED');
});

test('agear resolve unifies Git merge, global skill, and project unmanaged-conflict resolution plus idempotent sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-resolve-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'home-a');
  const homeB = join(root, 'home-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const envA = makeMachineEnv(homeA);
  const envB = makeMachineEnv(homeB);

  // Machine A seeds global skill + bound project
  withIsolatedEnv(t, envA);
  await runCli(['init', remote]);
  const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repoA, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(repoA, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nline1\nline2\n');
  await runCli(['sync']);

  // Machine B clones and syncs
  withIsolatedEnv(t, envB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  // Conflicting edits on A then B
  withIsolatedEnv(t, envA);
  writeFileSync(join(homeA, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nline1\nfrom-A\n');
  await runCli(['sync']);

  withIsolatedEnv(t, envB);
  writeFileSync(join(homeB, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nline1\nfrom-B\n');

  // 1. sync -j pauses with exit 2 and conflict details
  const pauseRes = runBin(['sync', '-j'], envB);
  assert.equal(pauseRes.status, 2);
  const pauseJson = JSON.parse(pauseRes.stdout);
  assert.equal(pauseJson.schema_version, 1);
  assert.equal(pauseJson.code, 'CONFLICTS_FOUND');
  assert.equal(pauseJson.conflicts[0].id, 'git:skills/alpha/SKILL.md');
  assert.equal(pauseJson.conflicts[0].hasMarkers, true);

  // 2. resolve list & show return exit 2
  const listRes = runBin(['resolve', '-j'], envB);
  assert.equal(listRes.status, 2);
  assert.equal(JSON.parse(listRes.stdout).conflicts[0].id, 'git:skills/alpha/SKILL.md');

  const showRes = runBin(['resolve', 'git:skills/alpha/SKILL.md', '-j'], envB);
  assert.equal(showRes.status, 2);
  assert.match(JSON.parse(showRes.stdout).conflict.stages.local, /from-B/);

  // 3. Reject resolution containing conflict markers or secrets
  const badMarkerFile = join(root, 'bad-markers.md');
  writeFileSync(badMarkerFile, '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n');
  const markerErr = runBin(['resolve', 'git:skills/alpha/SKILL.md', badMarkerFile, '-j'], envB);
  assert.equal(markerErr.status, 1);
  assert.equal(JSON.parse(markerErr.stdout).code, 'CONFLICT_MARKERS_PRESENT');

  const secretResFile = join(root, 'leak-merge.md');
  writeFileSync(secretResFile, 'token = "AKIA1234567890ABCDEF"\n');
  const leakErr = runBin(['resolve', 'git:skills/alpha/SKILL.md', secretResFile, '-j'], envB);
  assert.equal(leakErr.status, 3);
  assert.equal(JSON.parse(leakErr.stdout).code, 'SECRET_DETECTED');

  // 4. Manual edit removing conflict markers + plain `agear sync` (no --continue!) auto-stages and finishes
  const repoB = join(homeB, '.local', 'state', 'agear', 'repo');
  writeFileSync(join(repoB, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nline1\nfrom-A+B\n');
  const autoContRes = runBin(['sync', '-j'], envB);
  assert.equal(autoContRes.status, 0, autoContRes.stderr);
  const autoContJson = JSON.parse(autoContRes.stdout);
  assert.equal(autoContJson.schema_version, 1);
  assert.equal(autoContJson.status, 'synced');
  assert.match(readFileSync(join(homeB, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf8'), /from-A\+B/);

  // 5. Global skill unmanaged-conflict: `resolve skill:<id> local` and `repo`
  mkdirSync(join(repoB, 'skills', 'local-vs-repo'), { recursive: true });
  writeFileSync(join(repoB, 'skills', 'local-vs-repo', 'SKILL.md'), '---\nname: local-vs-repo\n---\nrepo-ver\n');
  const localUnmanagedSkill = join(homeB, '.agents', 'skills', 'local-vs-repo');
  mkdirSync(localUnmanagedSkill, { recursive: true });
  writeFileSync(join(localUnmanagedSkill, 'SKILL.md'), '---\nname: local-vs-repo\n---\nlocal-ver\n');

  const applyConflict = runBin(['apply', '-j'], envB);
  assert.equal(applyConflict.status, 2);
  assert.equal(JSON.parse(applyConflict.stdout).conflicts[0].id, 'skill:local-vs-repo');

  const resSkillLocal = await runCliResult(['resolve', 'skill:local-vs-repo', 'local', '-j']);
  assert.equal(resSkillLocal.exitCode, 0);
  assert.equal(lstatSync(localUnmanagedSkill).isSymbolicLink(), true);
  assert.equal(readlinkSync(localUnmanagedSkill), join(repoB, 'skills', 'local-vs-repo'));
  assert.match(readFileSync(join(repoB, 'skills', 'local-vs-repo', 'SKILL.md'), 'utf8'), /local-ver/);

  // Flip conflict again and keep `repo`
  rmSync(localUnmanagedSkill, { force: true });
  mkdirSync(localUnmanagedSkill, { recursive: true });
  writeFileSync(join(localUnmanagedSkill, 'SKILL.md'), '---\nname: local-vs-repo\n---\nthrowaway-local\n');
  const resSkillRepo = await runCliResult(['resolve', 'skill:local-vs-repo', 'repo', '-j']);
  assert.equal(resSkillRepo.exitCode, 0);
  assert.equal(lstatSync(localUnmanagedSkill).isSymbolicLink(), true);
  assert.match(readFileSync(join(localUnmanagedSkill, 'SKILL.md'), 'utf8'), /local-ver/);

  // 6. Bound project unmanaged-conflict (`project:<name>/skill/<id>`)
  const projDir = join(root, 'my-proj');
  const projSubDir = join(projDir, 'packages', 'web');
  mkdirSync(projSubDir, { recursive: true });
  mkdirSync(join(repoB, 'projects', 'my-proj', 'skills', 'proj-skill'), { recursive: true });
  writeFileSync(join(repoB, 'projects', 'my-proj', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\n---\nrepo-proj\n');
  await runCli(['project', 'bind', 'my-proj', projDir]);
  mkdirSync(join(projDir, '.agents', 'skills', 'proj-skill'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'proj-skill', 'SKILL.md'), '---\nname: proj-skill\n---\nlocal-proj\n');

  // Verify `status -j` detects `current_project` when cwd is inside bound project subdir
  const statusInProj = await runCliResult(['status', '--no-fetch', '-j'], { cwd: projSubDir });
  assert.equal(statusInProj.exitCode, 2);
  const statusProjJson = JSON.parse(statusInProj.text);
  assert.equal(statusProjJson.current_project.name, 'my-proj');
  assert.deepEqual(statusProjJson.current_project.conflicts, ['project-skill/proj-skill']);

  const resProjLocal = await runCliResult(['resolve', 'project:my-proj/skill/proj-skill', 'local', '-j']);
  assert.equal(resProjLocal.exitCode, 0);
  assert.match(readFileSync(join(repoB, 'projects', 'my-proj', 'skills', 'proj-skill', 'SKILL.md'), 'utf8'), /local-proj/);
  const cleanAfter = await runCliResult(['status', '--no-fetch', '-j'], { cwd: projSubDir });
  assert.equal(cleanAfter.exitCode, 0);
  assert.equal(JSON.parse(cleanAfter.text).current_project.conflicts.length, 0);
});

test('high-entropy sentinel values never leak across status, env, wide-permission stderr, or errors', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-sentinel-gate-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  const sentinelStore = 'AGEAR_SENTINEL_9f8e7d6c5b4a3210_STORE';
  const sentinelEnv = 'AGEAR_SENTINEL_0123456789abcdef_PARENT';
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home, { SENTINEL_ENV_KEY: sentinelEnv });
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'sec-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'sec-skill', 'SKILL.md'), '---\nname: sec-skill\n---\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      secprof: {
        skills: ['sec-skill', 'sec-skil'],
        keys: ['SENTINEL_STORE_KEY', 'SENTINEL_ENV_KEY', 'MISSING_KEY'],
      },
    },
  }), 'utf8');

  const setRes = runBin(['env', 'set', 'SENTINEL_STORE_KEY', '--stdin'], env, { input: `${sentinelStore}\n` });
  assert.equal(setRes.status, 0);
  assert.doesNotMatch(setRes.stdout + setRes.stderr, new RegExp(sentinelStore));

  // Make secrets.env intentionally wide (0644) to exercise permission warning across subprocesses
  chmodSync(secretsFile, 0o644);

  const checks = [
    ['status', '--no-fetch'],
    ['status', '--no-fetch', '-j'],
    ['env'],
    ['env', '-j'],
    ['env', 'check', 'secprof'],
    ['env', 'check', 'secprof', '-j'],
    ['env', 'check', '--skill', 'sec-skill', '-j'],
    ['env', 'set', 'MISSING_KEY', 'attempted-value'],
  ];

  for (const args of checks) {
    const res = runBin(args, env);
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.doesNotMatch(combined, new RegExp(sentinelStore), `Store sentinel leaked in: agear ${args.join(' ')}`);
    assert.doesNotMatch(combined, new RegExp(sentinelEnv), `Env sentinel leaked in: agear ${args.join(' ')}`);
  }

  // Verify status -j reported wide permissions warning (on POSIX) and dangling skill without modifying env-profiles.json
  const stRes = runBin(['status', '--no-fetch', '-j'], env);
  const stJson = JSON.parse(stRes.stdout);
  assert.equal(stJson.schema_version, 1);
  if (process.platform !== 'win32') {
    assert.match(stRes.stderr, /wider than 0600/);
    assert.match(stJson.permissions_warning, /wider than 0600/);
  } else {
    assert.equal(stJson.permissions_warning, null);
  }
  assert.equal(stJson.dangling_skills.length, 1);
  assert.equal(stJson.dangling_skills[0].skill_id, 'sec-skil');
  assert.ok(stJson.dangling_skills[0].candidates.includes('sec-skill'));
});

test('agear status -j resolves current_project using longest-prefix match for nested bound projects', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-nested-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Case 1: inner sorts before outer alphabetically in saved config
  const outerDir = join(root, 'outer');
  const innerDir = join(outerDir, 'inner');
  const innerSubDir = join(innerDir, 'sub', 'deep');
  const outerOnlySubDir = join(outerDir, 'other');
  mkdirSync(innerSubDir, { recursive: true });
  mkdirSync(outerOnlySubDir, { recursive: true });
  mkdirSync(join(repo, 'projects', 'outer', 'skills', 'outer-skill'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'outer', 'skills', 'outer-skill', 'SKILL.md'), '---\nname: outer-skill\n---\n');
  mkdirSync(join(repo, 'projects', 'inner', 'skills', 'inner-skill'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'inner', 'skills', 'inner-skill', 'SKILL.md'), '---\nname: inner-skill\n---\n');
  await runCli(['project', 'bind', 'outer', outerDir]);
  await runCli(['project', 'bind', 'inner', innerDir]);

  // Case 2: a-outer sorts before z-inner alphabetically in saved config
  const aOuterDir = join(root, 'a-outer');
  const zInnerDir = join(aOuterDir, 'z-inner');
  const zInnerSubDir = join(zInnerDir, 'pkg');
  mkdirSync(zInnerSubDir, { recursive: true });
  mkdirSync(join(repo, 'projects', 'a-outer', 'skills', 'ao-skill'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'a-outer', 'skills', 'ao-skill', 'SKILL.md'), '---\nname: ao-skill\n---\n');
  mkdirSync(join(repo, 'projects', 'z-inner', 'skills', 'zi-skill'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'z-inner', 'skills', 'zi-skill', 'SKILL.md'), '---\nname: zi-skill\n---\n');
  await runCli(['project', 'bind', 'a-outer', aOuterDir]);
  await runCli(['project', 'bind', 'z-inner', zInnerDir]);

  const insideInner = await runCliResult(['status', '--no-fetch', '-j'], { cwd: innerSubDir });
  assert.equal(insideInner.exitCode, 0);
  const insideInnerJson = JSON.parse(insideInner.text);
  assert.equal(insideInnerJson.schema_version, 1);
  assert.equal(insideInnerJson.current_project.name, 'inner');
  assert.equal(insideInnerJson.current_project.localDir, innerDir);

  const insideZInner = await runCliResult(['status', '--no-fetch', '-j'], { cwd: zInnerSubDir });
  assert.equal(insideZInner.exitCode, 0);
  const insideZInnerJson = JSON.parse(insideZInner.text);
  assert.equal(insideZInnerJson.current_project.name, 'z-inner');
  assert.equal(insideZInnerJson.current_project.localDir, zInnerDir);

  const insideOuterOnly = await runCliResult(['status', '--no-fetch', '-j'], { cwd: outerOnlySubDir });
  assert.equal(insideOuterOnly.exitCode, 0);
  assert.equal(JSON.parse(insideOuterOnly.text).current_project.name, 'outer');

  const outsideAll = await runCliResult(['status', '--no-fetch', '-j'], { cwd: root });
  assert.equal(outsideAll.exitCode, 0);
  assert.equal(JSON.parse(outsideAll.text).current_project, null);
});
