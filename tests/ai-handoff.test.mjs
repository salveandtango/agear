import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { loadConfig, saveConfig } from '../src/core/config.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';
import { resolveRealGit } from './_helpers/platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN_PATH = resolve(HERE, '..', 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

function makeEnv(home, extra = {}) {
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
    NO_COLOR: '1',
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

function createUpstreamRepo(root, name, files) {
  const bare = join(root, `${name}.git`);
  const work = join(root, `${name}-work`);
  runGit(['init', '--bare', '-b', 'main', bare], { cwd: root });
  runGit(['clone', bare, work], { cwd: root });
  runGit(['config', 'user.name', 'Upstream Author'], { cwd: work });
  runGit(['config', 'user.email', 'up@example.com'], { cwd: work });
  for (const [rel, spec] of Object.entries(files)) {
    const content = typeof spec === 'string' ? spec : spec.content;
    const mode = typeof spec === 'object' ? spec.mode : undefined;
    const full = join(work, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
    if (mode) chmodSync(full, mode);
  }
  runGit(['add', '-A'], { cwd: work });
  runGit(['commit', '-m', 'upstream v1'], { cwd: work });
  runGit(['push', '-u', 'origin', 'main'], { cwd: work });
  const commitV1 = runGit(['rev-parse', 'HEAD'], { cwd: work }).stdout.trim();
  return { bare, work, commitV1 };
}

test('secret interception exposes real physical path, env extraction guidance first, and Manual/Ask AI prompts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-secret-handoff-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(join(home, '.claude', 'skills', 'api-tool'), { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const cfg = loadConfig();
  const globalTarget = join(home, '.agents', 'skills');
  const claudeTarget = join(home, '.claude', 'skills');
  saveConfig({ ...cfg, skillTargets: [globalTarget, claudeTarget] });

  // 1. Unadopted global skill containing hardcoded AWS key (not yet copied into repo)
  const localGlobalFile = join(home, '.claude', 'skills', 'api-tool', 'run.py');
  writeFileSync(join(home, '.claude', 'skills', 'api-tool', 'SKILL.md'), '---\nname: api-tool\n---\n');
  writeFileSync(localGlobalFile, 'AWS_KEY = "AKIA1234567890ABCDEF"\n', 'utf8');

  const globalJsonRes = runBin(['sync', '-j'], env);
  assert.equal(globalJsonRes.status, EXIT_CODES.SECRET_BLOCKED);
  const globalPayload = JSON.parse(globalJsonRes.stdout);
  assert.equal(globalPayload.code, 'SECRET_DETECTED');
  assert.equal(globalPayload.details.findings[0].file, 'skills/api-tool/run.py');
  assert.equal(globalPayload.details.findings[0].path, realpathSync(localGlobalFile));
  assert.ok(globalPayload.next_actions.some(a => a.command.includes('agear env add api-tool')));
  assert.ok(globalPayload.next_actions.some(a => a.command.includes('agear env setup api-tool')));

  // Remove leaked global skill and test a modified bound-project skill
  rmSync(join(home, '.claude', 'skills', 'api-tool'), { recursive: true, force: true });

  const projDir = join(root, 'my-proj');
  mkdirSync(join(projDir, '.agents', 'skills', 'proj-tool'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'proj-tool', 'SKILL.md'), '---\nname: proj-tool\n---\n');
  writeFileSync(join(projDir, '.agents', 'skills', 'proj-tool', 'run.js'), 'export const ok = true;\n');
  await runCli(['project', 'add', projDir, '--name', 'myproj']);
  await runCli(['sync']);

  const projLeakFile = join(projDir, '.agents', 'skills', 'proj-tool', 'leak.js');
  writeFileSync(projLeakFile, 'export const token = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz12";\n', 'utf8');

  const projJsonRes = runBin(['sync', '-j'], env);
  assert.equal(projJsonRes.status, EXIT_CODES.SECRET_BLOCKED);
  const projPayload = JSON.parse(projJsonRes.stdout);
  assert.equal(projPayload.details.findings[0].file, 'projects/myproj/skills/proj-tool/leak.js');
  assert.equal(projPayload.details.findings[0].path, realpathSync(projLeakFile));
  assert.ok(projPayload.next_actions.some(a => a.command.includes('agear env add proj-tool --project myproj')));

  const humanRes = runBin(['sync'], env);
  assert.equal(humanRes.status, EXIT_CODES.SECRET_BLOCKED);
  const errOut = humanRes.stderr;
  assert.match(errOut, /If this is a real credential/);
  assert.match(errOut, /agear env add proj-tool --project myproj/);
  assert.match(errOut, /Manual:/);
  assert.match(errOut, /Ask AI:/);
  assert.ok(
    errOut.indexOf('agear env add') < errOut.indexOf('allowSecrets'),
    'real-credential env guidance must appear before false-positive allowSecrets guidance',
  );
});

test('Git modify/delete conflicts, unmanaged conflicts, and sync+apply status emit subkind and Manual/Ask AI prompts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-conflict-prompts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'home-a');
  const homeB = join(root, 'home-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const envA = makeEnv(homeA);
  const envB = makeEnv(homeB);

  withIsolatedEnv(t, envA);
  await runCli(['init', remote]);
  const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repoA, 'skills', 'alpha'), { recursive: true });
  mkdirSync(join(repoA, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(repoA, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nbase\n');
  writeFileSync(join(repoA, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\nbase\n');
  await runCli(['sync']);

  withIsolatedEnv(t, envB);
  await runCli(['init', remote]);

  // Machine A modifies alpha and deletes beta
  withIsolatedEnv(t, envA);
  writeFileSync(join(homeA, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nremote-edit\n');
  rmSync(join(homeA, '.agents', 'skills', 'beta'), { recursive: true, force: true });
  await runCli(['sync', '--delete-removed']);

  // Machine B modifies both alpha and beta locally
  withIsolatedEnv(t, envB);
  writeFileSync(join(homeB, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nlocal-edit\n');
  writeFileSync(join(homeB, '.agents', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\nlocal-kept-edit\n');

  const syncConflictHuman = runBin(['sync'], envB);
  assert.equal(syncConflictHuman.status, EXIT_CODES.ACTION_REQUIRED);
  assert.match(syncConflictHuman.stdout, /Manual:/);
  assert.match(syncConflictHuman.stdout, /Ask AI:/);

  const resolveListJson = runBin(['resolve', '-j'], envB);
  assert.equal(resolveListJson.status, EXIT_CODES.ACTION_REQUIRED);
  const parsed = JSON.parse(resolveListJson.stdout);
  const alpha = parsed.conflicts.find(c => c.id === 'git:skills/alpha/SKILL.md');
  const beta = parsed.conflicts.find(c => c.id === 'git:skills/beta/SKILL.md');
  assert.equal(alpha?.subkind, 'content');
  assert.equal(beta?.subkind, 'deleted-remotely');
  assert.match(beta?.diff ?? '', /deleted on remote/);

  const resolveShowHuman = runBin(['resolve', 'git:skills/beta/SKILL.md'], envB);
  assert.match(resolveShowHuman.stdout, /Ask AI:/);

  const statusHuman = runBin(['status', '--no-fetch'], envB);
  assert.match(statusHuman.stdout, /Manual:/);
  assert.match(statusHuman.stdout, /Ask AI:/);

  // Abort merge, create an unmanaged local skill conflict, and verify non-JSON runSync status === 'conflicts'
  await runCli(['sync', '--abort']);
  const repoB = join(homeB, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repoB, 'skills', 'unmanaged-demo'), { recursive: true });
  writeFileSync(join(repoB, 'skills', 'unmanaged-demo', 'SKILL.md'), '---\nname: unmanaged-demo\n---\nrepo\n');
  mkdirSync(join(homeB, '.agents', 'skills', 'unmanaged-demo'), { recursive: true });
  writeFileSync(join(homeB, '.agents', 'skills', 'unmanaged-demo', 'SKILL.md'), '---\nname: unmanaged-demo\n---\nlocal\n');

  const syncRes = await runCliResult(['sync', '--no-push']);
  assert.equal(syncRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(syncRes.data.status, 'conflicts');
  assert.match(syncRes.text, /Manual:/);
  assert.match(syncRes.text, /Ask AI:/);
});

test('resolve protects differing auxiliary scripts via DIRECTORY_MERGE_REQUIRED and merges clean <merged-dir>', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-dir-merge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // 1. Global skill with differing auxiliary scripts in repo vs local
  const repoSkill = join(repo, 'skills', 'script-skill');
  mkdirSync(join(repoSkill, 'scripts'), { recursive: true });
  writeFileSync(join(repoSkill, 'SKILL.md'), '---\nname: script-skill\n---\nrepo md\n');
  writeFileSync(join(repoSkill, 'scripts', 'helper.sh'), '#!/bin/sh\necho repo\n', { mode: 0o755 });

  const localSkill = join(home, '.agents', 'skills', 'script-skill');
  mkdirSync(join(localSkill, 'scripts'), { recursive: true });
  writeFileSync(join(localSkill, 'SKILL.md'), '---\nname: script-skill\n---\nlocal md\n');
  writeFileSync(join(localSkill, 'scripts', 'helper.sh'), '#!/bin/sh\necho local\n', { mode: 0o755 });
  writeFileSync(join(localSkill, 'scripts', 'extra.sh'), '#!/bin/sh\necho extra\n', { mode: 0o755 });

  const singleFileOnly = join(root, 'single.md');
  writeFileSync(singleFileOnly, '---\nname: script-skill\n---\nmerged md only\n');

  const blockedRes = runBin(['resolve', 'skill:script-skill', singleFileOnly, '-j'], env);
  assert.equal(blockedRes.status, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(blockedRes.stdout).code, 'DIRECTORY_MERGE_REQUIRED');
  assert.equal(existsSync(join(localSkill, 'scripts', 'extra.sh')), true, 'local auxiliary script must remain intact');
  assert.match(readFileSync(join(repoSkill, 'scripts', 'helper.sh'), 'utf8'), /echo repo/);

  // Assemble clean merged directory preserving scripts & executable bit
  const mergedDir = join(root, 'merged-script-skill');
  mkdirSync(join(mergedDir, 'scripts'), { recursive: true });
  writeFileSync(join(mergedDir, 'SKILL.md'), '---\nname: script-skill\n---\nmerged md\n');
  writeFileSync(join(mergedDir, 'scripts', 'helper.sh'), '#!/bin/sh\necho merged\n', { mode: 0o755 });
  writeFileSync(join(mergedDir, 'scripts', 'extra.sh'), '#!/bin/sh\necho extra\n', { mode: 0o755 });

  const okRes = runBin(['resolve', 'skill:script-skill', mergedDir, '-j'], env);
  assert.equal(okRes.status, EXIT_CODES.OK, okRes.stderr);
  assert.match(readFileSync(join(repoSkill, 'SKILL.md'), 'utf8'), /merged md/);
  assert.match(readFileSync(join(repoSkill, 'scripts', 'helper.sh'), 'utf8'), /echo merged/);
  assert.match(readFileSync(join(localSkill, 'scripts', 'extra.sh'), 'utf8'), /echo extra/);
  if (process.platform !== 'win32') {
    assert.notEqual(statSync(join(repoSkill, 'scripts', 'helper.sh')).mode & 0o100, 0);
  }

  // 2. Same DIRECTORY_MERGE_REQUIRED guard applies to bound project skill directories
  const projDir = join(root, 'app');
  mkdirSync(projDir, { recursive: true });
  const repoProjSkill = join(repo, 'projects', 'app', 'skills', 'p-script');
  mkdirSync(join(repoProjSkill, 'scripts'), { recursive: true });
  writeFileSync(join(repoProjSkill, 'SKILL.md'), '---\nname: p-script\n---\nrepo\n');
  writeFileSync(join(repoProjSkill, 'scripts', 'run.sh'), '#!/bin/sh\necho repo\n', { mode: 0o755 });
  await runCli(['project', 'bind', 'app', projDir]);

  const localProjSkill = join(projDir, '.agents', 'skills', 'p-script');
  mkdirSync(join(localProjSkill, 'scripts'), { recursive: true });
  writeFileSync(join(localProjSkill, 'SKILL.md'), '---\nname: p-script\n---\nlocal\n');
  writeFileSync(join(localProjSkill, 'scripts', 'run.sh'), '#!/bin/sh\necho local\n', { mode: 0o755 });

  const projBlocked = runBin(['resolve', 'project:app/skill/p-script', singleFileOnly, '-j'], env);
  assert.equal(projBlocked.status, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(projBlocked.stdout).code, 'DIRECTORY_MERGE_REQUIRED');
  assert.match(readFileSync(join(localProjSkill, 'scripts', 'run.sh'), 'utf8'), /echo local/);
});

test('adopt_conflicts and bound-project multi-target conflicts emit Manual/Ask AI prompts cleanly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-multi-target-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const cfg = loadConfig();
  const agentsTarget = join(home, '.agents', 'skills');
  const claudeTarget = join(home, '.claude', 'skills');
  saveConfig({ ...cfg, skillTargets: [agentsTarget, claudeTarget] });

  // Divergent global copies across ~/.agents/skills and ~/.claude/skills -> adopt_conflicts
  mkdirSync(join(agentsTarget, 'twin'), { recursive: true });
  mkdirSync(join(claudeTarget, 'twin'), { recursive: true });
  writeFileSync(join(agentsTarget, 'twin', 'SKILL.md'), '---\nname: twin\n---\nagents copy\n');
  writeFileSync(join(claudeTarget, 'twin', 'SKILL.md'), '---\nname: twin\n---\nclaude copy\n');

  const syncAdoptOut = await runCli(['sync']);
  assert.match(syncAdoptOut, /Not adopted — different local copies of the same skill \(1\): twin/);
  assert.match(syncAdoptOut, /Manual:/);
  assert.match(syncAdoptOut, /Ask AI:/);

  const statusOut = await runCli(['status', '--no-fetch']);
  assert.match(statusOut, /Manual:/);
  assert.match(statusOut, /Ask AI:/);

  // Bound project multi-target local divergence -> PROJECT_TARGET_CONFLICT (exit 2)
  rmSync(join(agentsTarget, 'twin'), { recursive: true, force: true });
  rmSync(join(claudeTarget, 'twin'), { recursive: true, force: true });

  const projDir = join(root, 'App');
  mkdirSync(join(projDir, '.agents', 'skills', 'pskill'), { recursive: true });
  mkdirSync(join(projDir, '.claude', 'skills'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'pskill', 'SKILL.md'), '---\nname: pskill\n---\nv1\n');
  await runCli(['project', 'add', projDir, '--name', 'App', '--targets', '.agents/skills,.claude/skills']);
  await runCli(['sync']);

  writeFileSync(join(projDir, '.agents', 'skills', 'pskill', 'SKILL.md'), '---\nname: pskill\n---\nedit-agents\n');
  writeFileSync(join(projDir, '.claude', 'skills', 'pskill', 'SKILL.md'), '---\nname: pskill\n---\nedit-claude\n');

  const projConflictJson = runBin(['sync', '-j'], env);
  assert.equal(projConflictJson.status, EXIT_CODES.ACTION_REQUIRED);
  const payload = JSON.parse(projConflictJson.stdout);
  assert.equal(payload.code, 'PROJECT_TARGET_CONFLICT');
  assert.equal(payload.details.paths.length, 2);

  const projConflictHuman = runBin(['sync'], env);
  assert.equal(projConflictHuman.status, EXIT_CODES.ACTION_REQUIRED);
  assert.match(projConflictHuman.stderr, /Manual:/);
  assert.match(projConflictHuman.stderr, /Ask AI:/);
});

test('agear update protects locally customized upstream skills, pin marks merged edits current, and --force overwrites', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-up-custom-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);

  const up = createUpstreamRepo(root, 'multi-up', {
    'skills/custom-skill/SKILL.md': '---\nname: custom-skill\n---\n# v1\n',
    'skills/custom-skill/scripts/run.sh': { content: '#!/bin/sh\necho v1\n', mode: 0o755 },
    'skills/sibling-clean/SKILL.md': '---\nname: sibling-clean\n---\n# v1\n',
  });

  await runCli(['init']);
  await runCli(['add', up.bare, '--no-apply']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Customize auxiliary script locally in custom-skill; leave sibling-clean untouched
  writeFileSync(join(repo, 'skills', 'custom-skill', 'scripts', 'run.sh'), '#!/bin/sh\necho custom-local\n', { mode: 0o755 });

  // Upstream publishes v2 for both skills
  writeFileSync(join(up.work, 'skills', 'custom-skill', 'SKILL.md'), '---\nname: custom-skill\n---\n# v2 upstream\n');
  writeFileSync(join(up.work, 'skills', 'custom-skill', 'scripts', 'run.sh'), '#!/bin/sh\necho v2 upstream\n');
  writeFileSync(join(up.work, 'skills', 'sibling-clean', 'SKILL.md'), '---\nname: sibling-clean\n---\n# v2 sibling\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'upstream v2'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });
  const commitV2 = runGit(['rev-parse', 'HEAD'], { cwd: up.work }).stdout.trim();

  // `agear update -j` updates sibling-clean cleanly while skipping & protecting custom-skill (exit 2)
  const upJsonRes = runBin(['update', '-j'], env);
  assert.equal(upJsonRes.status, EXIT_CODES.ACTION_REQUIRED);
  const upPayload = JSON.parse(upJsonRes.stdout);
  assert.equal(upPayload.code, 'UPSTREAM_LOCAL_MODIFIED');
  assert.equal(upPayload.updated.map(u => u.id).includes('sibling-clean'), true);
  assert.equal(upPayload.skippedModified.length, 1);
  assert.equal(upPayload.skippedModified[0].id, 'custom-skill');
  assert.equal(upPayload.skippedModified[0].toCommit, commitV2);
  assert.ok(upPayload.next_actions.some(a => a.command.includes('agear update custom-skill --force')));
  assert.ok(upPayload.next_actions.some(a => a.command.includes('agear upstream pin custom-skill')));

  assert.match(readFileSync(join(repo, 'skills', 'custom-skill', 'scripts', 'run.sh'), 'utf8'), /echo custom-local/);
  assert.match(readFileSync(join(repo, 'skills', 'sibling-clean', 'SKILL.md'), 'utf8'), /# v2 sibling/);

  // Re-running plain human `agear update` emits Manual and Ask AI guidance cleanly
  const upHumanRes = runBin(['update'], env);
  assert.equal(upHumanRes.status, EXIT_CODES.ACTION_REQUIRED);
  assert.match(upHumanRes.stdout, /Skipped locally customized skill/);
  assert.match(upHumanRes.stdout, /Manual:/);
  assert.match(upHumanRes.stdout, /Ask AI:/);

  // Simulate AI merging upstream v2 docs while preserving custom-local script, then running `agear upstream pin`
  writeFileSync(join(repo, 'skills', 'custom-skill', 'SKILL.md'), '---\nname: custom-skill\n---\n# v2 upstream merged\n');
  const pinRes = runBin(['upstream', 'pin', 'custom-skill', commitV2, '-j'], env);
  assert.equal(pinRes.status, EXIT_CODES.OK, pinRes.stderr);
  const pinPayload = JSON.parse(pinRes.stdout);
  assert.equal(pinPayload.commit, commitV2);

  const checkAfterPin = await runCliResult(['update', '--check', '-j']);
  assert.equal(checkAfterPin.exitCode, EXIT_CODES.OK);
  assert.equal(JSON.parse(checkAfterPin.text).available.length, 0);

  const statusAfterPin = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(JSON.parse(statusAfterPin.text).upstreamUpdates.length, 0);

  // `--force` overwrites local customization when explicitly requested
  writeFileSync(join(repo, 'skills', 'custom-skill', 'scripts', 'run.sh'), '#!/bin/sh\necho local-again\n');
  writeFileSync(join(up.work, 'skills', 'custom-skill', 'SKILL.md'), '---\nname: custom-skill\n---\n# v3 upstream\n');
  writeFileSync(join(up.work, 'skills', 'custom-skill', 'scripts', 'run.sh'), '#!/bin/sh\necho v3 upstream\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'upstream v3'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });

  const forceRes = runBin(['update', 'custom-skill', '--force', '-j'], env);
  assert.equal(forceRes.status, EXIT_CODES.OK, forceRes.stderr);
  assert.match(readFileSync(join(repo, 'skills', 'custom-skill', 'SKILL.md'), 'utf8'), /# v3 upstream/);
  assert.match(readFileSync(join(repo, 'skills', 'custom-skill', 'scripts', 'run.sh'), 'utf8'), /echo v3 upstream/);
});
