import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { loadConfig, saveConfig } from '../src/core/config.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';

function setupEnv(t, prefix = 'agear-del-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg-config');
  const xdgState = join(root, 'xdg-state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AGEAR_SKILLS_DIR: process.env.AGEAR_SKILLS_DIR,
    OMP_BIN: process.env.OMP_BIN,
    PI_BIN: process.env.PI_BIN,
    DSH_BIN: process.env.DSH_BIN,
    CODEX_BIN: process.env.CODEX_BIN,
    OPENCODE_BIN: process.env.OPENCODE_BIN,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  delete process.env.AGEAR_SKILLS_DIR;
  process.env.OMP_BIN = '/nonexistent/omp';
  process.env.PI_BIN = '/nonexistent/pi';
  process.env.DSH_BIN = '/nonexistent/dsh';
  process.env.CODEX_BIN = '/nonexistent/codex';
  process.env.OPENCODE_BIN = '/nonexistent/opencode';

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    home,
    repo: join(xdgState, 'agear', 'repo'),
    agentsSkills: join(home, '.agents', 'skills'),
    claudeSkills: join(home, '.claude', 'skills'),
  };
}

function writeSkill(dir, id, body = 'hello') {
  const skillDir = join(dir, id);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${id} skill\n---\n${body}\n`);
  return skillDir;
}

test('locally deleted global skill pauses sync instead of resurrecting, and supports --restore-removed / --delete-removed', async t => {
  const { root, repo, agentsSkills, claudeSkills } = setupEnv(t);
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', remote], { cwd: root });

  await runCli(['init', remote]);
  const cfg = loadConfig();
  saveConfig({ ...cfg, skillTargets: [agentsSkills, claudeSkills] });

  writeSkill(join(repo, 'skills'), 'alpha-skill');
  writeSkill(join(repo, 'skills'), 'beta-skill');
  await runCli(['sync']);
  assert.ok(lstatSync(join(agentsSkills, 'alpha-skill')).isSymbolicLink());
  assert.ok(lstatSync(join(claudeSkills, 'alpha-skill')).isSymbolicLink());

  // User deletes alpha-skill from ~/.claude/skills (e.g. rm -rf or AI tool removal)
  rmSync(join(claudeSkills, 'alpha-skill'), { force: true });

  // status -j surfaces locallyDeleted
  const statusRes = await runCliResult(['status', '-j', '--no-fetch']);

  const statusJson = JSON.parse(statusRes.text);
  assert.equal(statusJson.locallyDeleted.length, 1);
  assert.equal(statusJson.locallyDeleted[0].id, 'alpha-skill');

  // Non-interactive sync without flags pauses (exit 2) and does NOT resurrect alpha-skill
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const pausedJson = JSON.parse(paused.text);
  assert.equal(pausedJson.code, 'LOCAL_DELETIONS_DETECTED');
  assert.equal(pausedJson.locallyDeleted.length, 1);
  assert.ok(!existsSync(join(claudeSkills, 'alpha-skill')), 'must not silently resurrect');
  assert.ok(existsSync(join(repo, 'skills', 'alpha-skill')), 'must not delete without confirmation');

  // --restore-removed restores the missing symlink
  const restored = await runCliResult(['sync', '--restore-removed', '-j']);
  assert.equal(restored.exitCode, EXIT_CODES.OK);
  assert.ok(lstatSync(join(claudeSkills, 'alpha-skill')).isSymbolicLink(), 'symlink restored');
  assert.ok(existsSync(join(repo, 'skills', 'alpha-skill')));

  // Delete alpha-skill again, then confirm removal with --delete-removed
  rmSync(join(agentsSkills, 'alpha-skill'), { force: true });
  const deleted = await runCliResult(['sync', '--delete-removed', '-j']);
  assert.equal(deleted.exitCode, EXIT_CODES.OK);
  const deletedJson = JSON.parse(deleted.text);
  assert.equal(deletedJson.deletedFromRepo.length, 1);
  assert.equal(deletedJson.deletedFromRepo[0].id, 'alpha-skill');
  assert.ok(!existsSync(join(repo, 'skills', 'alpha-skill')), 'removed from repo');
  assert.ok(!existsSync(join(agentsSkills, 'alpha-skill')), 'not resurrected in agents');
  assert.ok(!existsSync(join(claudeSkills, 'alpha-skill')), 'remaining managed link cleaned in claude');
  assert.ok(existsSync(join(repo, 'skills', 'beta-skill')), 'other skills untouched');
});

test('locally deleted project skill pauses sync and removes from repo on --delete-removed', async t => {
  const { root, repo } = setupEnv(t, 'agear-del-proj-');
  await runCli(['init']);

  const projDir = join(root, 'my-app');
  mkdirSync(join(projDir, '.agents', 'skills'), { recursive: true });
  writeSkill(join(projDir, '.agents', 'skills'), 'proj-tool');

  await runCli(['project', 'add', projDir]);
  await runCli(['sync']);
  assert.ok(existsSync(join(repo, 'projects', 'my-app', 'skills', 'proj-tool', 'SKILL.md')));
  assert.ok(existsSync(join(projDir, '.agents', 'skills', 'proj-tool', 'SKILL.md')));

  // Delete locally in project
  rmSync(join(projDir, '.agents', 'skills', 'proj-tool'), { recursive: true, force: true });

  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const pausedJson = JSON.parse(paused.text);
  assert.equal(pausedJson.code, 'LOCAL_DELETIONS_DETECTED');
  assert.equal(pausedJson.locallyDeleted[0].label, 'project/my-app/proj-tool');
  assert.ok(!existsSync(join(projDir, '.agents', 'skills', 'proj-tool')), 'not resurrected');

  const deleted = await runCliResult(['sync', '--delete-removed', '-j']);
  assert.equal(deleted.exitCode, EXIT_CODES.OK);
  assert.ok(!existsSync(join(repo, 'projects', 'my-app', 'skills', 'proj-tool')));
  assert.ok(!existsSync(join(projDir, '.agents', 'skills', 'proj-tool')));
});

test('newly added repo skill never applied yet is NOT treated as locally deleted, and missing whole target dir is safe', async t => {
  const { repo, agentsSkills, claudeSkills } = setupEnv(t, 'agear-del-safe-');
  await runCli(['init']);
  const cfg = loadConfig();
  saveConfig({ ...cfg, skillTargets: [agentsSkills, claudeSkills] });

  writeSkill(join(repo, 'skills'), 'fresh-skill');
  const res = await runCliResult(['sync', '-j']);
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.ok(lstatSync(join(agentsSkills, 'fresh-skill')).isSymbolicLink());
  assert.ok(lstatSync(join(claudeSkills, 'fresh-skill')).isSymbolicLink());

  // Removing the entire claude skills directory should NOT be treated as deleting every skill
  rmSync(claudeSkills, { recursive: true, force: true });
  const statusJson = JSON.parse((await runCliResult(['status', '-j', '--no-fetch'])).text);
  assert.equal(statusJson.locallyDeleted.length, 0);
});

test('interactive confirmDeletionsPrompt callback controls delete vs restore', async t => {
  const { repo, agentsSkills } = setupEnv(t, 'agear-del-prompt-');
  await runCli(['init']);
  writeSkill(join(repo, 'skills'), 'gamma-skill');
  await runCli(['sync']);

  rmSync(join(agentsSkills, 'gamma-skill'), { force: true });
  // Answer "No" -> restore
  const restoreRes = await runSync({ confirmDeletionsPrompt: async () => false });
  assert.equal(restoreRes.exitCode, EXIT_CODES.OK);
  assert.ok(lstatSync(join(agentsSkills, 'gamma-skill')).isSymbolicLink());

  // Delete again and answer "Yes" -> remove from repo
  rmSync(join(agentsSkills, 'gamma-skill'), { force: true });
  const deleteRes = await runSync({ confirmDeletionsPrompt: async () => true });
  assert.equal(deleteRes.exitCode, EXIT_CODES.OK);
  assert.ok(!existsSync(join(repo, 'skills', 'gamma-skill')));
  assert.ok(!existsSync(join(agentsSkills, 'gamma-skill')));
});
