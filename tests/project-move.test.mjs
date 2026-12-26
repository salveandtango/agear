import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { appliedFile, loadApplied, loadConfig, saveApplied, saveConfig } from '../src/core/config.mjs';
import { AgearError, EXIT_CODES } from '../src/core/errors.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { loadUpstreams, saveUpstreams } from '../src/core/upstream.mjs';
import { removeLinkSync } from '../src/hosts/links.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
import { resolveRealGit } from './_helpers/platform.mjs';

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

function createFixtureDirLink(target, linkPath) {
  if (process.platform === 'win32') {
    symlinkSync(resolve(target), linkPath, 'junction');
  } else {
    symlinkSync(target, linkPath);
  }
}

function makeEnv(home, extra = {}) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: REAL_GIT,
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: join(home, '.config', 'agear', 'secrets.env'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
    AGEAR_NO_UPDATE_CHECK: '1',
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

function runBin(args, envOverrides) {
  const env = { ...process.env, NO_COLOR: '1', AGEAR_NO_UPDATE_CHECK: '1' };
  delete env.FORCE_COLOR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env,
  });
}

async function setupWorkspace(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);
  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const agentsSkills = join(home, '.agents', 'skills');
  const claudeSkills = join(home, '.claude', 'skills');
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  return { root, home, env, repo, agentsSkills, claudeSkills, secretsFile };
}

function writeSkill(baseDir, id, { body = `# ${id}\n`, description = `Desc for ${id}`, env = null, extraFiles = {} } = {}) {
  const dir = join(baseDir, id);
  mkdirSync(dir, { recursive: true });
  const envLine = env ? `env: [${env.join(', ')}]\n` : '';
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${description}\n${envLine}---\n${body}`,
    'utf8',
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function assertValidMovePayload(payload) {
  assert.equal(payload.schema_version, 1);
  assert.equal(typeof payload.ok, 'boolean');
  assert.equal(typeof payload.code, 'string');
  assert.equal(typeof payload.status, 'string');
  assert.equal(typeof payload.dry_run, 'boolean');
  assert.ok(['global-to-project', 'project-to-global'].includes(payload.direction));
  assert.equal(typeof payload.project, 'string');
  assert.equal(typeof payload.project_bound, 'boolean');
  assert.ok(payload.project_dir === null || typeof payload.project_dir === 'string');
  assert.ok(Array.isArray(payload.moved));
  assert.ok(Array.isArray(payload.failed));
  assert.ok(Array.isArray(payload.warnings));
  assert.ok(Array.isArray(payload.next_actions));
  for (const m of payload.moved) {
    assert.equal(typeof m.id, 'string');
    assert.equal(typeof m.from_repo_rel, 'string');
    assert.equal(typeof m.to_repo_rel, 'string');
    assert.equal(typeof m.upstream_migrated, 'boolean');
    assert.ok(Array.isArray(m.env_migrated));
    assert.ok(Array.isArray(m.unlinked_targets));
    assert.ok(Array.isArray(m.projected_paths));
  }
  for (const f of payload.failed) {
    assert.equal(typeof f.id, 'string');
    assert.equal(typeof f.code, 'string');
    assert.equal(typeof f.reason, 'string');
    assert.equal(typeof f.fix, 'string');
  }
}

test('1. global -> project single & batch move migrates dirs, upstreams, exclusive/shared env profiles, links, copies, and ledger', async t => {
  const { root, repo, agentsSkills, claudeSkills, secretsFile } = await setupWorkspace(t, 'agear-move-g2p-');
  const projDir = join(root, 'MyApp');
  mkdirSync(join(projDir, '.claude'), { recursive: true });
  mkdirSync(claudeSkills, { recursive: true });
  saveConfig({ ...loadConfig(), skillTargets: [agentsSkills, claudeSkills] });

  // Global skills: alpha (exclusive env + upstream), beta (shared env with gamma + frontmatter), gamma (stays global), delta (shared with MCP)
  writeSkill(join(repo, 'skills'), 'alpha', { env: ['ALPHA_TOKEN'] });
  writeSkill(join(repo, 'skills'), 'beta');
  writeSkill(join(repo, 'skills'), 'gamma');
  writeSkill(join(repo, 'skills'), 'delta');

  saveUpstreams(repo, {
    version: 1,
    skills: {
      alpha: { source: 'owner/alpha', url: 'https://github.com/owner/alpha.git', subpath: '.', ref: 'main', commit: 'abc123' },
    },
    extensions: {},
  });

  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      alpha: { description: 'Alpha creds', skills: ['alpha'], keys: ['ALPHA_TOKEN'] },
      shared: { description: 'Shared creds', skills: ['beta', 'gamma'], keys: ['SHARED_KEY', { name: 'OPT_KEY', required: false }] },
      'mcp-shared': { description: 'MCP + skill', skills: ['delta'], mcp: ['github'], keys: ['GH_TOKEN'] },
    },
  }, null, 2));

  mkdirSync(dirname(secretsFile), { recursive: true, mode: 0o700 });
  writeFileSync(secretsFile, 'ALPHA_TOKEN=keep-alpha\nSHARED_KEY=keep-shared\nGH_TOKEN=keep-gh\n', { encoding: 'utf8', mode: 0o600 });
  const secretsBefore = readFileSync(secretsFile, 'utf8');

  await runCli(['project', 'bind', 'MyApp', projDir]);
  // Seed .gitkeep in project skills dir to confirm cleanup on move in
  mkdirSync(join(repo, 'projects', 'MyApp', 'skills'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'MyApp', 'skills', '.gitkeep'), '', 'utf8');
  await runCli(['apply']);

  // Also test chained symlink on claudeSkills for alpha (claude -> agents -> repo)
  if (process.platform !== 'win32') {
    rmSync(join(claudeSkills, 'alpha'), { force: true });
    symlinkSync(join(agentsSkills, 'alpha'), join(claudeSkills, 'alpha'));
  }

  const res = await runCliResult(['project', 'move', 'MyApp', 'alpha', 'beta', 'delta', '-j']);
  assert.equal(res.exitCode, EXIT_CODES.OK);
  const json = JSON.parse(res.text);
  assertValidMovePayload(json);
  assert.equal(json.ok, true);
  assert.equal(json.status, 'moved');
  assert.equal(json.direction, 'global-to-project');
  assert.equal(json.project_bound, true);
  assert.equal(json.project_dir, projDir);
  assert.equal(json.moved.length, 3);

  // Repo directories & .gitkeep
  for (const id of ['alpha', 'beta', 'delta']) {
    assert.equal(existsSync(join(repo, 'skills', id)), false);
    assert.equal(existsSync(join(repo, 'projects', 'MyApp', 'skills', id, 'SKILL.md')), true);
  }
  assert.equal(existsSync(join(repo, 'skills', 'gamma', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'MyApp', 'skills', '.gitkeep')), false);

  // Frontmatter preserved with moved SKILL.md
  assert.match(readFileSync(join(repo, 'projects', 'MyApp', 'skills', 'alpha', 'SKILL.md'), 'utf8'), /env: \[ALPHA_TOKEN\]/);

  // upstreams.json migrated
  const up = loadUpstreams(repo);
  assert.equal(up.skills.alpha, undefined);
  assert.equal(up.skills['project/MyApp/alpha'].project, 'MyApp');
  assert.equal(up.skills['project/MyApp/alpha'].skillId, 'alpha');
  assert.equal(up.skills['project/MyApp/alpha'].commit, 'abc123');

  // env-profiles.json: exclusive moved, shared split (including MCP-referenced)
  const gEnv = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8')).profiles;
  const pEnv = JSON.parse(readFileSync(join(repo, 'projects', 'MyApp', 'env-profiles.json'), 'utf8')).profiles;
  assert.equal(gEnv.alpha, undefined);
  assert.deepEqual(pEnv.alpha.skills, ['alpha']);
  assert.deepEqual(gEnv.shared.skills, ['gamma']);
  assert.deepEqual(pEnv.shared.skills, ['beta']);
  assert.equal(pEnv.shared.keys.length, 2);
  assert.deepEqual(gEnv['mcp-shared'].skills, []);
  assert.deepEqual(gEnv['mcp-shared'].mcp, ['github']);
  assert.deepEqual(pEnv['mcp-shared'].skills, ['delta']);
  assert.equal(pEnv['mcp-shared'].mcp, undefined);

  // secrets.env completely untouched
  assert.equal(readFileSync(secretsFile, 'utf8'), secretsBefore);

  // Global links cleaned & project copies projected
  for (const id of ['alpha', 'beta', 'delta']) {
    assert.equal(existsSync(join(agentsSkills, id)), false);
    assert.equal(existsSync(join(claudeSkills, id)), false);
    assert.equal(existsSync(join(projDir, '.agents', 'skills', id, 'SKILL.md')), true);
    assert.equal(existsSync(join(projDir, '.claude', 'skills', id, 'SKILL.md')), true);
  }
  assert.equal(existsSync(join(agentsSkills, 'gamma')), true);

  // v2-applied.json updated cleanly
  const ledger = loadApplied();
  assert.equal(ledger.skills[agentsSkills]?.alpha, undefined);
  assert.equal(ledger.skills[claudeSkills]?.alpha, undefined);
  assert.equal(ledger.skills[agentsSkills]?.gamma?.target !== undefined, true);
  assert.equal(ledger.projects.MyApp.skills[`${join(projDir, '.agents', 'skills')}:alpha`].mode, 'copy');
  assert.equal(ledger.projects.MyApp.skills[`${join(projDir, '.claude', 'skills')}:alpha`].mode, 'copy');

  // Verify moved[] metadata details
  const alphaEntry = json.moved.find(m => m.id === 'alpha');
  assert.equal(alphaEntry.from_repo_rel, 'skills/alpha');
  assert.equal(alphaEntry.to_repo_rel, 'projects/MyApp/skills/alpha');
  assert.equal(alphaEntry.upstream_migrated, true);
  assert.equal(alphaEntry.env_migrated[0].action, 'moved-exclusive');
  assert.ok(alphaEntry.unlinked_targets.includes(join(agentsSkills, 'alpha')));
  assert.ok(alphaEntry.unlinked_targets.includes(join(claudeSkills, 'alpha')));
  assert.ok(alphaEntry.projected_paths.includes(join(projDir, '.agents', 'skills', 'alpha')));

  const betaEntry = json.moved.find(m => m.id === 'beta');
  assert.equal(betaEntry.env_migrated[0].action, 'split-shared');

  // Unbound project + --no-apply
  writeSkill(join(repo, 'skills'), 'solo');
  mkdirSync(join(repo, 'projects', 'RepoOnly', 'skills'), { recursive: true });
  await runCli(['apply']);
  const unboundRes = await runCliResult(['project', 'move', 'RepoOnly', 'solo', '-j']);
  assert.equal(unboundRes.exitCode, EXIT_CODES.OK);
  const unboundJson = JSON.parse(unboundRes.text);
  assert.equal(unboundJson.project_bound, false);
  assert.deepEqual(unboundJson.moved[0].projected_paths, []);
  assert.equal(existsSync(join(agentsSkills, 'solo')), false);
  assert.equal(existsSync(join(repo, 'projects', 'RepoOnly', 'skills', 'solo', 'SKILL.md')), true);

  writeSkill(join(repo, 'skills'), 'noapply-skill');
  await runCli(['apply']);
  const noApplyRes = await runCliResult(['project', 'move', 'MyApp', 'noapply-skill', '--no-apply', '-j']);
  assert.equal(noApplyRes.exitCode, EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(noApplyRes.text).moved[0].projected_paths, []);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'noapply-skill')), false);
  assert.equal(existsSync(join(repo, 'projects', 'MyApp', 'skills', 'noapply-skill', 'SKILL.md')), true);
});

test('2. project -> global (--to-global) harvests local-modified, blocks SECRET_DETECTED exit 3, migrates state back, and restores .gitkeep', async t => {
  const { root, env, repo, agentsSkills, secretsFile } = await setupWorkspace(t, 'agear-move-p2g-');
  const projDir = join(root, 'WebApp');
  mkdirSync(projDir, { recursive: true });

  writeSkill(join(repo, 'projects', 'WebApp', 'skills'), 'only-one', { body: '# v1\n' });
  saveUpstreams(repo, {
    version: 1,
    skills: {
      'project/WebApp/only-one': {
        source: 'owner/only-one',
        url: 'https://github.com/owner/only-one.git',
        subpath: '.',
        ref: 'main',
        commit: 'deadbeef',
        project: 'WebApp',
        skillId: 'only-one',
      },
    },
    extensions: {},
  });
  writeFileSync(join(repo, 'projects', 'WebApp', 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'only-one': { skills: ['only-one'], keys: ['ONLY_KEY'] },
      'shared-p': { skills: ['only-one', 'other-proj-skill'], keys: ['SH_P_KEY'] },
    },
  }, null, 2));
  mkdirSync(dirname(secretsFile), { recursive: true, mode: 0o700 });
  writeFileSync(secretsFile, 'ONLY_KEY=val\nSH_P_KEY=val2\n', { encoding: 'utf8', mode: 0o600 });

  await runCli(['project', 'bind', 'WebApp', projDir]);
  await runCli(['apply']);

  const localSkillMd = join(projDir, '.agents', 'skills', 'only-one', 'SKILL.md');
  assert.equal(existsSync(localSkillMd), true);

  // Inject secret into un-synced local-modified project skill -> must block with exit 3 and zero mutations
  writeFileSync(join(projDir, '.agents', 'skills', 'only-one', 'leak.txt'), 'key = "AKIA1234567890ABCDEF"\n', 'utf8');
  const secBin = runBin(['project', 'move', 'WebApp', 'only-one', '--to-global', '-j'], env);
  assert.equal(secBin.status, EXIT_CODES.SECRET_BLOCKED);
  const secJson = JSON.parse(secBin.stdout);
  assert.equal(secJson.schema_version, 1);
  assert.equal(secJson.ok, false);
  assert.equal(secJson.code, 'SECRET_DETECTED');
  assert.equal(existsSync(join(repo, 'skills', 'only-one')), false);
  assert.equal(existsSync(join(repo, 'projects', 'WebApp', 'skills', 'only-one', 'SKILL.md')), true);

  // Replace secret with clean local edit -> must harvest first and move to global
  rmSync(join(projDir, '.agents', 'skills', 'only-one', 'leak.txt'));
  writeFileSync(localSkillMd, '---\nname: only-one\ndescription: Desc\n---\n# v2 harvested edit\n', 'utf8');

  const res = await runCliResult(['project', 'move', 'WebApp', 'only-one', '--to-global', '-j']);
  assert.equal(res.exitCode, EXIT_CODES.OK);
  const json = JSON.parse(res.text);
  assertValidMovePayload(json);
  assert.equal(json.direction, 'project-to-global');
  assert.equal(json.moved[0].from_repo_rel, 'projects/WebApp/skills/only-one');
  assert.equal(json.moved[0].to_repo_rel, 'skills/only-one');
  assert.equal(json.moved[0].upstream_migrated, true);

  // Harvested content landed in global repo skill
  assert.match(readFileSync(join(repo, 'skills', 'only-one', 'SKILL.md'), 'utf8'), /v2 harvested edit/);
  assert.equal(existsSync(join(repo, 'projects', 'WebApp', 'skills', 'only-one')), false);
  // .gitkeep restored when last skill moved out
  assert.equal(existsSync(join(repo, 'projects', 'WebApp', 'skills', '.gitkeep')), true);

  // upstreams.json stripped project & skillId
  const up = loadUpstreams(repo);
  assert.equal(up.skills['project/WebApp/only-one'], undefined);
  assert.equal(up.skills['only-one'].commit, 'deadbeef');
  assert.equal(up.skills['only-one'].project, undefined);
  assert.equal(up.skills['only-one'].skillId, undefined);

  // env-profiles.json migrated back
  const pEnv = JSON.parse(readFileSync(join(repo, 'projects', 'WebApp', 'env-profiles.json'), 'utf8')).profiles;
  const gEnv = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8')).profiles;
  assert.equal(pEnv['only-one'], undefined);
  assert.deepEqual(gEnv['only-one'].skills, ['only-one']);
  assert.deepEqual(pEnv['shared-p'].skills, ['other-proj-skill']);
  assert.deepEqual(gEnv['shared-p'].skills, ['only-one']);

  // Project local copy removed and global link projected
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'only-one')), false);
  assert.equal(lstatSync(join(agentsSkills, 'only-one')).isSymbolicLink(), true);
  assert.equal(loadApplied().projects.WebApp?.skills[`${join(projDir, '.agents', 'skills')}:only-one`], undefined);
  assert.ok(loadApplied().skills[agentsSkills]?.['only-one']);
});

test('3. --dry-run makes strictly zero disk writes and existing project -j commands keep schema_version: 1', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-dry-');
  const projDir = join(root, 'DryProj');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(repo, 'skills'), 'dry-skill', { env: ['DRY_KEY'] });
  saveUpstreams(repo, {
    version: 1,
    skills: { 'dry-skill': { source: 'owner/dry', url: 'https://github.com/owner/dry.git', subpath: '.', ref: 'main', commit: '111' } },
    extensions: {},
  });
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: { 'dry-skill': { skills: ['dry-skill'], keys: ['DRY_KEY'] } },
  }, null, 2));

  const bindJson = JSON.parse((await runCliResult(['project', 'bind', 'DryProj', projDir, '-j'])).text);
  assert.equal(bindJson.schema_version, 1);
  assert.equal(bindJson.ok, true);
  const listJson = JSON.parse((await runCliResult(['project', 'list', '-j'])).text);
  assert.equal(listJson.schema_version, 1);
  assert.equal(listJson.ok, true);
  await runCli(['apply']);

  const snap = () => ({
    globalExists: existsSync(join(repo, 'skills', 'dry-skill')),
    projExists: existsSync(join(repo, 'projects', 'DryProj', 'skills', 'dry-skill')),
    upstreams: readFileSync(join(repo, 'upstreams.json'), 'utf8'),
    globalEnv: readFileSync(join(repo, 'env-profiles.json'), 'utf8'),
    projEnvExists: existsSync(join(repo, 'projects', 'DryProj', 'env-profiles.json')),
    ledger: readFileSync(appliedFile(), 'utf8'),
    linkExists: existsSync(join(agentsSkills, 'dry-skill')),
    projCopyExists: existsSync(join(projDir, '.agents', 'skills', 'dry-skill')),
  });
  const before = snap();

  const dryRes = await runCliResult(['project', 'move', 'DryProj', 'dry-skill', '--dry-run', '-j']);
  assert.equal(dryRes.exitCode, EXIT_CODES.OK);
  const json = JSON.parse(dryRes.text);
  assertValidMovePayload(json);
  assert.equal(json.dry_run, true);
  assert.equal(json.status, 'dry-run');
  assert.equal(json.moved[0].upstream_migrated, true);
  assert.equal(json.moved[0].env_migrated[0].action, 'moved-exclusive');
  assert.deepEqual(snap(), before);

  // Also test project add -j compatibility
  const addDir = join(root, 'AddedProj');
  mkdirSync(addDir, { recursive: true });
  const addJson = JSON.parse((await runCliResult(['project', 'add', addDir, '-j'])).text);
  assert.equal(addJson.schema_version, 1);
  assert.equal(addJson.ok, true);
});

test('4. PARTIAL_MOVE exit 2, --force overwrite, LOCAL_CONFLICT guard, and per-item rollback on failure', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-partial-');
  const projDir = join(root, 'PartProj');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(repo, 'skills'), 'ok-skill', { body: '# ok\n' });
  writeSkill(join(repo, 'skills'), 'dup-skill', { body: '# from-global\n' });
  writeSkill(join(repo, 'projects', 'PartProj', 'skills'), 'dup-skill', { body: '# existing-proj\n' });

  await runCli(['project', 'bind', 'PartProj', projDir]);
  await runCli(['apply']);

  // Batch: 1 succeeds, 1 hits DESTINATION_EXISTS -> PARTIAL_MOVE exit 2
  const partRes = await runCliResult(['project', 'move', 'PartProj', 'ok-skill', 'dup-skill', '-j']);
  assert.equal(partRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const partJson = JSON.parse(partRes.text);
  assertValidMovePayload(partJson);
  assert.equal(partJson.ok, false);
  assert.equal(partJson.code, 'PARTIAL_MOVE');
  assert.equal(partJson.status, 'partial');
  assert.deepEqual(partJson.moved.map(m => m.id), ['ok-skill']);
  assert.equal(partJson.failed[0].id, 'dup-skill');
  assert.equal(partJson.failed[0].code, 'DESTINATION_EXISTS');

  // Single DESTINATION_EXISTS -> exit 2, status failed
  const singleDup = await runCliResult(['project', 'move', 'PartProj', 'dup-skill', '-j']);
  assert.equal(singleDup.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(JSON.parse(singleDup.text).status, 'failed');
  assert.equal(JSON.parse(singleDup.text).code, 'DESTINATION_EXISTS');

  // --force overwrites destination cleanly
  const forceRes = await runCliResult(['project', 'move', 'PartProj', 'dup-skill', '--force', '-j']);
  assert.equal(forceRes.exitCode, EXIT_CODES.OK);
  assert.match(readFileSync(join(repo, 'projects', 'PartProj', 'skills', 'dup-skill', 'SKILL.md'), 'utf8'), /from-global/);
  assert.equal(existsSync(join(repo, 'skills', 'dup-skill')), false);

  // LOCAL_CONFLICT guard on unmanaged global conflict
  writeSkill(join(repo, 'skills'), 'conf-skill', { body: '# repo\n' });
  writeSkill(agentsSkills, 'conf-skill', { body: '# local-unmanaged\n' });
  const confRes = await runCliResult(['project', 'move', 'PartProj', 'conf-skill', '-j']);
  assert.equal(confRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(JSON.parse(confRes.text).code, 'LOCAL_CONFLICT');
  assert.equal(existsSync(join(repo, 'skills', 'conf-skill')), true);

  // Per-item rollback when projection fails mid-move (--to-global with failing createLink)
  saveUpstreams(repo, {
    version: 1,
    skills: { 'project/PartProj/ok-skill': { source: 'o/ok', url: 'https://github.com/o/ok.git', subpath: '.', ref: 'main', commit: 'aaa', project: 'PartProj', skillId: 'ok-skill' } },
    extensions: {},
  });
  writeFileSync(join(repo, 'projects', 'PartProj', 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: { 'ok-skill': { skills: ['ok-skill'], keys: ['OK_KEY'] } },
  }, null, 2));
  const upBefore = readFileSync(join(repo, 'upstreams.json'), 'utf8');
  const envBefore = readFileSync(join(repo, 'projects', 'PartProj', 'env-profiles.json'), 'utf8');
  const ledgerBefore = readFileSync(appliedFile(), 'utf8');

  const rbRes = await runCliResult(['project', 'move', 'PartProj', 'ok-skill', '--to-global', '-j'], {
    linkOps: {
      createLink() {
        const err = new Error('Simulated disk I/O failure');
        err.code = 'EIO';
        throw err;
      },
    },
  });
  assert.equal(rbRes.exitCode, EXIT_CODES.ERROR);
  const rbJson = JSON.parse(rbRes.text);
  assert.equal(rbJson.ok, false);
  assert.equal(rbJson.moved.length, 0);
  assert.equal(rbJson.failed[0].code, 'EIO');
  // Everything rolled back cleanly
  assert.equal(existsSync(join(repo, 'projects', 'PartProj', 'skills', 'ok-skill', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'skills', 'ok-skill')), false);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'ok-skill', 'SKILL.md')), true);
  assert.equal(existsSync(join(agentsSkills, 'ok-skill')), false);
  assert.equal(readFileSync(join(repo, 'upstreams.json'), 'utf8'), upBefore);
  assert.equal(readFileSync(join(repo, 'projects', 'PartProj', 'env-profiles.json'), 'utf8'), envBefore);
  assert.equal(readFileSync(appliedFile(), 'utf8'), ledgerBefore);
});

test('5. pre-flight guards: NOT_INITIALIZED exit 4, READ_ONLY_MODE exit 2 (dry-run allowed), MERGE_IN_PROGRESS exit 2', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-move-guards-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);

  // Uninitialized -> exit 4
  const uninitBin = runBin(['project', 'move', 'App', 'foo', '-j'], env);
  assert.equal(uninitBin.status, EXIT_CODES.NOT_INITIALIZED);
  assert.equal(JSON.parse(uninitBin.stdout).code, 'NOT_INITIALIZED');

  // Init & seed
  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  writeSkill(join(repo, 'skills'), 'foo');
  mkdirSync(join(repo, 'projects', 'App', 'skills'), { recursive: true });

  // read-only blocks real move, allows --dry-run
  saveConfig({ ...loadConfig(), syncMode: 'read-only' });
  const roBin = runBin(['project', 'move', 'App', 'foo', '-j'], env);
  assert.equal(roBin.status, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(JSON.parse(roBin.stdout).code, 'READ_ONLY_MODE');
  const roDry = await runCliResult(['project', 'move', 'App', 'foo', '--dry-run', '-j']);
  assert.equal(roDry.exitCode, EXIT_CODES.OK);
  saveConfig({ ...loadConfig(), syncMode: 'read-write' });

  // MERGE_IN_PROGRESS
  writeFileSync(join(repo, '.git', 'MERGE_HEAD'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8');
  const mergeBin = runBin(['project', 'move', 'App', 'foo', '-j'], env);
  assert.equal(mergeBin.status, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(JSON.parse(mergeBin.stdout).code, 'MERGE_IN_PROGRESS');
});

test('6. non-interactive missing args and fuzzy Did you mean suggestions', async t => {
  const { env, repo } = await setupWorkspace(t, 'agear-move-fuzzy-');

  // No projects at all -> NO_PROJECTS_FOUND exit 2
  const noProjBin = runBin(['project', 'move', '-j'], env);
  assert.equal(noProjBin.status, EXIT_CODES.ACTION_REQUIRED);
  assert.equal(JSON.parse(noProjBin.stdout).code, 'NO_PROJECTS_FOUND');

  mkdirSync(join(repo, 'projects', 'my-webapp', 'skills'), { recursive: true });
  mkdirSync(join(repo, 'projects', 'analytics', 'skills'), { recursive: true });
  writeSkill(join(repo, 'skills'), 'deploy-prod');
  writeSkill(join(repo, 'skills'), 'lint-check');

  // Missing <project> -> MISSING_ARGUMENT with available_projects
  const missProj = runBin(['project', 'move', '-j'], env);
  assert.equal(missProj.status, EXIT_CODES.ERROR);
  const missProjJson = JSON.parse(missProj.stdout);
  assert.equal(missProjJson.code, 'MISSING_ARGUMENT');
  assert.deepEqual(missProjJson.details.available_projects, ['analytics', 'my-webapp']);

  // Missing <skill-id> -> MISSING_ARGUMENT with available_skills
  const missSkill = runBin(['project', 'move', 'my-webapp', '-j'], env);
  assert.equal(missSkill.status, EXIT_CODES.ERROR);
  const missSkillJson = JSON.parse(missSkill.stdout);
  assert.equal(missSkillJson.code, 'MISSING_ARGUMENT');
  assert.deepEqual(missSkillJson.details.available_skills, ['deploy-prod', 'lint-check']);

  // Typo project name -> PROJECT_NOT_FOUND + Did you mean
  const badProjBin = runBin(['project', 'move', 'my-webap', 'deploy-prod', '-j'], env);
  assert.equal(badProjBin.status, EXIT_CODES.ERROR);
  const badProjJson = JSON.parse(badProjBin.stdout);
  assert.equal(badProjJson.code, 'PROJECT_NOT_FOUND');
  assert.deepEqual(badProjJson.details.suggestions, ['my-webapp']);
  assert.match(badProjJson.error, /Did you mean: my-webapp\?/);

  // Typo skill ID -> SKILL_NOT_FOUND + Did you mean (human & JSON)
  await assert.rejects(
    () => runCliResult(['project', 'move', 'my-webapp', 'deploy-prd']),
    err => err instanceof AgearError
      && err.code === 'SKILL_NOT_FOUND'
      && err.exitCode === EXIT_CODES.ERROR
      && /Did you mean: deploy-prod\?/.test(err.message),
  );
  const badSkillBin = runBin(['project', 'move', 'my-webapp', 'deploy-prd', '-j'], env);
  assert.equal(badSkillBin.status, EXIT_CODES.ERROR);
  const badSkillJson = JSON.parse(badSkillBin.stdout);
  assert.equal(badSkillJson.code, 'SKILL_NOT_FOUND');
  assert.equal(badSkillJson.details.unknown, 'deploy-prd');
  assert.deepEqual(badSkillJson.details.suggestions, ['deploy-prod']);
});

test('7. TTY interactive flow via injected tuiIO: search, multi-select, [exists in target], Esc cancel, confirm, and -y', async t => {
  const { root, repo } = await setupWorkspace(t, 'agear-move-tty-');
  const projDir = join(root, 'AlphaApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'AlphaApp', projDir]);
  mkdirSync(join(repo, 'projects', 'BetaApp', 'skills'), { recursive: true });

  writeSkill(join(repo, 'skills'), 'alpha-deploy', { description: 'Deploys alpha' });
  writeSkill(join(repo, 'skills'), 'alpha-lint', { description: 'Lints alpha' });
  writeSkill(join(repo, 'skills'), 'dup-target', { description: 'Already in AlphaApp' });
  writeSkill(join(repo, 'projects', 'AlphaApp', 'skills'), 'dup-target', { description: 'Target copy' });
  saveUpstreams(repo, {
    version: 1,
    skills: { 'alpha-deploy': { source: 'org/deploy', url: 'https://github.com/org/deploy.git', subpath: '.', ref: 'main', commit: '1' } },
    extensions: {},
  });

  // Cancel on confirmation with Esc -> exit 0, zero writes
  const cancelIO = createScriptedTuiIO([
    // Pick AlphaApp (first item)
    'enter',
    // Search "alpha", confirm focus on filtered list, mark alpha-deploy, down, mark alpha-lint, enter to submit marked
    '/', 'a', 'l', 'p', 'h', 'a', 'enter', 'space', 'down', 'space', 'enter',
    // Esc on confirmAction
    'escape',
  ]);
  const cancelRes = await runCliResult(['project', 'move'], { tuiIO: cancelIO });
  assert.equal(cancelRes.exitCode, EXIT_CODES.OK);
  assert.equal(cancelRes.data.cancelled, true);
  assert.equal(existsSync(join(repo, 'skills', 'alpha-deploy')), true);
  assert.equal(existsSync(join(repo, 'skills', 'alpha-lint')), true);
  const allCancelFrames = stripAnsi(cancelIO.frames.join('\n'));
  assert.match(allCancelFrames, /repo-only/);
  assert.match(allCancelFrames, /\[exists in target\]/);
  assert.match(allCancelFrames, /\[upstream: org\/deploy\]/);
  assert.match(allCancelFrames, /Deploys alpha/);

  // Confirm with Enter -> moves both selected skills
  const confirmIO = createScriptedTuiIO([
    'enter',
    '/', 'a', 'l', 'p', 'h', 'a', 'enter', 'space', 'down', 'space', 'enter',
    'enter',
  ]);
  const okRes = await runCliResult(['project', 'move'], { tuiIO: confirmIO });
  assert.equal(okRes.exitCode, EXIT_CODES.OK);
  assert.equal(existsSync(join(repo, 'projects', 'AlphaApp', 'skills', 'alpha-deploy', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'AlphaApp', 'skills', 'alpha-lint', 'SKILL.md')), true);

  // -y skips confirmation prompt entirely
  writeSkill(join(repo, 'skills'), 'quick-move');
  const yesIO = createScriptedTuiIO(['enter', '/', 'q', 'u', 'i', 'c', 'k', 'enter', 'enter']);
  const yesRes = await runCliResult(['project', 'move', '-y'], { tuiIO: yesIO });
  assert.equal(yesRes.exitCode, EXIT_CODES.OK);
  assert.equal(existsSync(join(repo, 'projects', 'AlphaApp', 'skills', 'quick-move', 'SKILL.md')), true);
});

test('8. project mv <proj> <skill> preserves rename semantics and adds Did you mean: agear project move hint', async t => {
  const { root, repo } = await setupWorkspace(t, 'agear-move-mv-alias-');
  const projDir = join(root, 'Demo');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'Demo', projDir]);
  writeSkill(join(repo, 'skills'), 'my-skill');
  writeSkill(join(repo, 'skills'), 'existing-proj');
  mkdirSync(join(repo, 'projects', 'existing-proj', 'skills'), { recursive: true });

  // Colliding rename -> error includes Did you mean: agear project move
  await assert.rejects(
    () => runCliResult(['project', 'mv', 'Demo', 'existing-proj']),
    /Project "existing-proj" already exists.*Did you mean: agear project move Demo existing-proj\?/,
  );

  // Non-colliding rename -> still actually renames AND appends helpful move hint
  const renameRes = await runCliResult(['project', 'mv', 'Demo', 'my-skill']);
  assert.equal(renameRes.exitCode, EXIT_CODES.OK);
  assert.match(renameRes.text, /Renamed project "Demo" → "my-skill"/);
  assert.match(renameRes.text, /Did you mean: agear project move Demo my-skill\?/);
  assert.ok(loadConfig().projects['my-skill']);
  assert.equal(loadConfig().projects.Demo, undefined);
});

test('9. Windows path & NTFS junction/copy compatibility (removeLink, copy fallback, drive-letter ledger keys)', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-win32-');
  const projDir = join(root, 'WinApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'WinApp', projDir]);
  writeSkill(join(repo, 'skills'), 'win-skill');

  // Create fixture link representing a Windows NTFS junction
  const linkPath = join(agentsSkills, 'win-skill');
  mkdirSync(agentsSkills, { recursive: true });
  createFixtureDirLink(join(repo, 'skills', 'win-skill'), linkPath);
  saveApplied({
    ...loadApplied(),
    skills: {
      [agentsSkills]: {
        'win-skill': { target: join(repo, 'skills', 'win-skill'), treeHash: directoryHash(join(repo, 'skills', 'win-skill')) },
      },
    },
  });

  const calls = { removeLink: 0, removeEntry: 0, createLink: 0 };
  const g2p = await runCliResult(['project', 'move', 'WinApp', 'win-skill', '-j'], {
    platform: 'win32',
    linkOps: {
      removeLink(p, ops) {
        calls.removeLink += 1;
        removeLinkSync(p, { platform: process.platform });
        return ops;
      },
      removeEntry(p) {
        calls.removeEntry += 1;
        rmSync(p, { recursive: true, force: true });
      },
      createLink(target, lp) {
        calls.createLink += 1;
        createFixtureDirLink(target, lp);
      },
    },
  });
  assert.equal(g2p.exitCode, EXIT_CODES.OK);
  assert.equal(calls.removeLink, 1);
  assert.equal(existsSync(join(repo, 'projects', 'WinApp', 'skills', 'win-skill', 'SKILL.md')), true);
  assert.equal(JSON.parse(g2p.text).moved[0].from_repo_rel, 'skills/win-skill');
  assert.equal(JSON.parse(g2p.text).moved[0].to_repo_rel, 'projects/WinApp/skills/win-skill');

  // Seed a Windows drive-letter ledger key to verify lastIndexOf(':') parsing & cleanup
  const winLedgerKey = 'C:\\Users\\me\\WinApp\\.agents\\skills:win-skill';
  const curLedger = loadApplied();
  saveApplied({
    ...curLedger,
    projects: {
      ...curLedger.projects,
      WinApp: {
        ...curLedger.projects.WinApp,
        skills: {
          ...curLedger.projects.WinApp.skills,
          [winLedgerKey]: { target: 'C:\\repo\\projects\\WinApp\\skills\\win-skill', hash: 'abc', mode: 'copy' },
        },
      },
    },
  });

  // Test reverse move with EPERM junction fallback -> managed copy recorded in ledger
  const p2g = await runCliResult(['project', 'move', 'WinApp', 'win-skill', '--to-global', '-j'], {
    platform: 'win32',
    linkOps: {
      createLink() {
        const err = new Error('Operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
    },
  });
  assert.equal(p2g.exitCode, EXIT_CODES.OK);
  assert.equal(lstatSync(linkPath).isSymbolicLink(), false);
  assert.equal(existsSync(join(linkPath, 'SKILL.md')), true);
  assert.equal(loadApplied().skills[agentsSkills]['win-skill'].mode, 'copy');
  assert.equal(loadApplied().projects.WinApp.skills[winLedgerKey], undefined);
});

test('10. [P1-1] runProject enforces subcommand-level flag allowlists with UNSUPPORTED_OPTION and zero writes', async t => {
  const { root, env, repo } = await setupWorkspace(t, 'agear-move-p1-1-');
  const projDir = join(root, 'MyApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'MyApp', projDir]);
  mkdirSync(join(repo, 'projects', 'MyApp', 'skills'), { recursive: true });

  await assert.rejects(
    () => runCliResult(['project', 'rename', 'MyApp', 'NewApp', '--dry-run']),
    err => err instanceof AgearError && err.code === 'UNSUPPORTED_OPTION' && err.exitCode === EXIT_CODES.ERROR,
  );
  const renameBin = runBin(['project', 'rename', 'MyApp', 'NewApp', '--dry-run', '-j'], env);
  assert.equal(renameBin.status, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(renameBin.stdout).code, 'UNSUPPORTED_OPTION');
  assert.ok(loadConfig().projects.MyApp);
  assert.equal(loadConfig().projects.NewApp, undefined);

  await assert.rejects(
    () => runCliResult(['project', 'remove', 'MyApp', '--to-global']),
    err => err instanceof AgearError && err.code === 'UNSUPPORTED_OPTION' && err.exitCode === EXIT_CODES.ERROR,
  );
  const rmBin = runBin(['project', 'remove', 'MyApp', '--to-global', '-j'], env);
  assert.equal(rmBin.status, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(rmBin.stdout).code, 'UNSUPPORTED_OPTION');
  assert.equal(existsSync(join(repo, 'projects', 'MyApp')), true);
});

test('11. [P1-2] --force overwrite prunes old target env-profiles before migrating source profile and rolls back cleanly', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-p1-2-');
  const projDir = join(root, 'ForceApp');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(repo, 'skills'), 'dup-env', { body: '# new-global\n' });
  writeSkill(join(repo, 'projects', 'ForceApp', 'skills'), 'dup-env', { body: '# old-proj\n' });
  writeSkill(join(repo, 'projects', 'ForceApp', 'skills'), 'keep-proj', { body: '# keep\n' });

  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'dup-env': { skills: ['dup-env'], keys: ['NEW_KEY'] },
    },
  }, null, 2));
  writeFileSync(join(repo, 'projects', 'ForceApp', 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'dup-env': { skills: ['dup-env'], keys: ['OLD_LEGACY_KEY'] },
      'old-only-alias': { skills: ['dup-env'], keys: ['OLD_ALIAS_KEY'] },
      'dst-shared': { skills: ['dup-env', 'keep-proj'], keys: ['SHARED_DST_KEY'] },
    },
  }, null, 2));

  await runCli(['project', 'bind', 'ForceApp', projDir]);
  await runCli(['apply']);

  // Simulated mid-tx failure on --force overwrite must restore target env-profiles.json intact
  const projEnvBefore = readFileSync(join(repo, 'projects', 'ForceApp', 'env-profiles.json'), 'utf8');
  const globalEnvBefore = readFileSync(join(repo, 'env-profiles.json'), 'utf8');
  const rb = await runCliResult(['project', 'move', 'ForceApp', 'dup-env', '--force', '-j'], {
    linkOps: {
      removeLink() {
        const err = new Error('Simulated unlink failure');
        err.code = 'EIO';
        throw err;
      },
    },
  });
  assert.equal(rb.exitCode, EXIT_CODES.ERROR);
  assert.equal(readFileSync(join(repo, 'projects', 'ForceApp', 'env-profiles.json'), 'utf8'), projEnvBefore);
  assert.equal(readFileSync(join(repo, 'env-profiles.json'), 'utf8'), globalEnvBefore);

  // Real --force overwrite prunes OLD_LEGACY_KEY and old-only-alias, strips dup-env from dst-shared, migrates NEW_KEY
  const res = await runCliResult(['project', 'move', 'ForceApp', 'dup-env', '--force', '-j']);
  assert.equal(res.exitCode, EXIT_CODES.OK);
  const gEnv = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8')).profiles;
  const pEnv = JSON.parse(readFileSync(join(repo, 'projects', 'ForceApp', 'env-profiles.json'), 'utf8')).profiles;
  assert.equal(gEnv['dup-env'], undefined);
  assert.deepEqual(pEnv['dup-env'].skills, ['dup-env']);
  assert.deepEqual(pEnv['dup-env'].keys, ['NEW_KEY']);
  assert.equal(pEnv['old-only-alias'], undefined);
  assert.deepEqual(pEnv['dst-shared'].skills, ['keep-proj']);
  assert.equal(existsSync(join(agentsSkills, 'dup-env')), false);
  assert.match(readFileSync(join(repo, 'projects', 'ForceApp', 'skills', 'dup-env', 'SKILL.md'), 'utf8'), /new-global/);
});

test('12. [P1-3] ignoredSkills protection on --force, warning on global leftover, and stale project ignore cleanup', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-p1-3-');
  const projDir = join(root, 'IgnApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'IgnApp', projDir]);

  // (a) Global -> Project: cleans stale project/<p>/<id>, warns on unmanaged global dir without adding bare <id>
  writeSkill(join(repo, 'skills'), 're-moved', { body: '# repo-global\n' });
  writeSkill(agentsSkills, 're-moved', { body: '# unmanaged-global\n' });
  saveConfig({ ...loadConfig(), ignoredSkills: ['project/IgnApp/re-moved'] });

  const g2p = await runCliResult(['project', 'move', 'IgnApp', 're-moved', '--force', '-j']);
  assert.equal(g2p.exitCode, EXIT_CODES.OK);
  const g2pJson = JSON.parse(g2p.text);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('re-moved'), false);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('project/IgnApp/re-moved'), false);
  assert.ok(g2pJson.warnings.some(w => /agear sync --no-adopt-new/.test(w)));

  // (b) Project -> Global: protecting unmanaged project dir adds project/<p>/<id> to ignoredSkills & rolls back on failure
  writeSkill(join(projDir, '.agents', 'skills'), 'keep-local-proj', { body: '# unmanaged-proj\n' });
  writeSkill(join(repo, 'projects', 'IgnApp', 'skills'), 'keep-local-proj', { body: '# repo-proj\n' });
  const cfgBeforeFail = readFileSync(join(root, 'home', '.config', 'agear', 'v2-config.json'), 'utf8');

  const p2gFail = await runCliResult(['project', 'move', 'IgnApp', 'keep-local-proj', '--to-global', '--force', '-j'], {
    linkOps: {
      createLink() {
        const err = new Error('Simulated link failure');
        err.code = 'EIO';
        throw err;
      },
    },
  });
  assert.equal(p2gFail.exitCode, EXIT_CODES.ERROR);
  assert.equal(readFileSync(join(root, 'home', '.config', 'agear', 'v2-config.json'), 'utf8'), cfgBeforeFail);

  const p2gOk = await runCliResult(['project', 'move', 'IgnApp', 'keep-local-proj', '--to-global', '--force', '-j']);
  assert.equal(p2gOk.exitCode, EXIT_CODES.OK);
  const p2gJson = JSON.parse(p2gOk.text);
  assert.ok((loadConfig().ignoredSkills ?? []).includes('project/IgnApp/keep-local-proj'));
  assert.ok(p2gJson.warnings.some(w => w.includes('project/IgnApp/keep-local-proj') && /ignoredSkills/.test(w)));
});

test('13. [P1-4] win32 junction rollback normalizes \\??\\ prefix and moveDirectorySync rejects EBUSY without deleting source', async t => {
  const { root, repo, agentsSkills } = await setupWorkspace(t, 'agear-move-p1-4-');
  const projDir = join(root, 'WinRbApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'WinRbApp', projDir]);

  // (a) EBUSY during renameSync must NOT delete or corrupt srcRepoDir
  writeSkill(join(repo, 'skills'), 'busy-skill', { body: '# intact\n' });
  const busyRes = await runCliResult(['project', 'move', 'WinRbApp', 'busy-skill', '-j'], {
    platform: 'win32',
    linkOps: {
      renameSync() {
        const err = new Error('Resource busy');
        err.code = 'EBUSY';
        throw err;
      },
    },
  });
  assert.equal(busyRes.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(busyRes.text).failed[0].code, 'EBUSY');
  assert.match(readFileSync(join(repo, 'skills', 'busy-skill', 'SKILL.md'), 'utf8'), /intact/);
  assert.equal(existsSync(join(repo, 'projects', 'WinRbApp', 'skills', 'busy-skill')), false);

  // (b) win32 \??\C:\... junction rollback passes normalized C:\... to createLink
  writeSkill(join(repo, 'skills'), 'win-rb', { body: '# win-rb\n' });
  // Seed identical project copy so recordLocalBackup invokes ops.copyTree after unlinking global junction
  writeSkill(join(projDir, '.agents', 'skills'), 'win-rb', { body: '# win-rb\n' });
  const linkPath = join(agentsSkills, 'win-rb');
  mkdirSync(agentsSkills, { recursive: true });
  createFixtureDirLink(join(repo, 'skills', 'win-rb'), linkPath);
  const winTargetClean = 'C:\\Users\\me\\repo\\skills\\win-rb';
  const winTargetNt = `\\??\\${winTargetClean}`;
  saveApplied({
    ...loadApplied(),
    skills: {
      [agentsSkills]: {
        'win-rb': { target: winTargetClean, treeHash: directoryHash(join(repo, 'skills', 'win-rb')) },
      },
    },
  });

  const restoredTargets = [];
  let copyCalls = 0;
  const rbRes = await runCliResult(['project', 'move', 'WinRbApp', 'win-rb', '-j'], {
    platform: 'win32',
    linkOps: {
      readlinkSync() {
        return winTargetNt;
      },
      removeLink(p) {
        removeLinkSync(p, { platform: process.platform });
      },
      copyTree(src, dst) {
        copyCalls += 1;
        // Call 1 = src-repo backup; Call 2 = recordLocalBackup(p-dst-0) after unlinking global junction
        if (copyCalls === 2) {
          const err = new Error('Simulated projection backup failure');
          err.code = 'EIO';
          throw err;
        }
        mkdirSync(dst, { recursive: true });
        writeFileSync(join(dst, 'SKILL.md'), readFileSync(join(src, 'SKILL.md'), 'utf8'), 'utf8');
      },
      createLink(target, lp) {
        restoredTargets.push(target);
        // Validate normalized target without writing invalid Windows path on POSIX
        createFixtureDirLink(join(repo, 'skills', 'win-rb'), lp);
      },
    },
  });
  assert.equal(rbRes.exitCode, EXIT_CODES.ERROR);
  assert.deepEqual(restoredTargets, [winTargetClean]);
  assert.equal(existsSync(join(repo, 'skills', 'win-rb', 'SKILL.md')), true);
});

test('14. [P2-1] next_actions accurately handles dry-run, --to-global, --no-apply, all-failed, and --force retries', async t => {
  const { root, repo } = await setupWorkspace(t, 'agear-move-p2-1-');
  const projDir = join(root, 'ActApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'ActApp', projDir]);
  writeSkill(join(repo, 'skills'), 'ok-a');
  writeSkill(join(repo, 'skills'), 'dup-b');
  writeSkill(join(repo, 'projects', 'ActApp', 'skills'), 'dup-b');

  // All failed in --dry-run: NO execute-without-dry-run action, only targeted --force retry
  const allFailDry = JSON.parse((await runCliResult(['project', 'move', 'ActApp', 'dup-b', '--dry-run', '-j'])).text);
  assert.equal(allFailDry.moved.length, 0);
  assert.equal(allFailDry.next_actions.length, 1);
  assert.equal(allFailDry.next_actions[0].command, 'agear project move ActApp dup-b --force');

  // Dry-run with mixed ok + dup + --no-apply: uses moved ids + forwards --no-apply, plus targeted --force retry
  const mixDry = JSON.parse((await runCliResult(['project', 'move', 'ActApp', 'ok-a', 'dup-b', '--dry-run', '--no-apply', '-j'])).text);
  assert.equal(mixDry.next_actions[0].command, 'agear project move ActApp ok-a --no-apply');
  assert.equal(mixDry.next_actions[1].command, 'agear project move ActApp dup-b --force --no-apply');

  // Dry-run --to-global --no-apply preserves both flags on clean move
  writeSkill(join(repo, 'projects', 'ActApp', 'skills'), 'proj-only');
  const revDry = JSON.parse((await runCliResult(['project', 'move', 'ActApp', 'proj-only', '--to-global', '--dry-run', '--no-apply', '-j'])).text);
  assert.equal(revDry.next_actions[0].command, 'agear project move ActApp proj-only --to-global --no-apply');
});

test('15. [P2-2] batch shared env-profiles preview and --dry-run match real split-shared -> moved-exclusive execution', async t => {
  const { root, repo } = await setupWorkspace(t, 'agear-move-p2-2-');
  const projDir = join(root, 'BatchEnvApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'BatchEnvApp', projDir]);
  writeSkill(join(repo, 'skills'), 'sh-1');
  writeSkill(join(repo, 'skills'), 'sh-2');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      combo: { skills: ['sh-1', 'sh-2'], keys: ['COMBO_KEY'] },
    },
  }, null, 2));

  const dryJson = JSON.parse((await runCliResult(['project', 'move', 'BatchEnvApp', 'sh-1', 'sh-2', '--dry-run', '-j'])).text);
  assert.equal(dryJson.moved[0].env_migrated[0].action, 'split-shared');
  assert.equal(dryJson.moved[1].env_migrated[0].action, 'moved-exclusive');

  const ttyIO = createScriptedTuiIO(['escape']);
  await runCliResult(['project', 'move', 'BatchEnvApp', 'sh-1', 'sh-2'], { tuiIO: ttyIO });
  const frames = stripAnsi(ttyIO.frames.join('\n'));
  assert.match(frames, /combo \(split-shared: global → project\/BatchEnvApp\)/);
  assert.match(frames, /combo \(moved-exclusive: global → project\/BatchEnvApp\)/);

  const realJson = JSON.parse((await runCliResult(['project', 'move', 'BatchEnvApp', 'sh-1', 'sh-2', '-j'])).text);
  assert.equal(realJson.moved[0].env_migrated[0].action, 'split-shared');
  assert.equal(realJson.moved[1].env_migrated[0].action, 'moved-exclusive');
});

test('16. [P2-3] TTY calls io.clear() after interactive run and confirmAction surfaces skipped unknown skill notices', async t => {
  const { root, repo } = await setupWorkspace(t, 'agear-move-p2-3-');
  const projDir = join(root, 'TtyNoticeApp');
  mkdirSync(projDir, { recursive: true });
  await runCli(['project', 'bind', 'TtyNoticeApp', projDir]);
  writeSkill(join(repo, 'skills'), 'real-one');

  let clearCount = 0;
  const io = createScriptedTuiIO(['escape']);
  const origClear = io.clear;
  io.clear = () => {
    clearCount += 1;
    origClear();
  };

  const res = await runCliResult(['project', 'move', 'TtyNoticeApp', 'real-one', 'typo-id'], { tuiIO: io });
  assert.equal(res.exitCode, EXIT_CODES.OK);
  assert.equal(res.data.cancelled, true);
  assert.equal(clearCount, 1);
  assert.match(stripAnsi(io.frames.join('\n')), /Skipping 1 unknown skill\(s\) \(will report as failed\): typo-id/);

  // Explicit args with -y never enters TUI and never calls io.clear()
  let yesClearCount = 0;
  const yesIO = createScriptedTuiIO([]);
  yesIO.clear = () => { yesClearCount += 1; };
  const yesRes = await runCliResult(['project', 'move', 'TtyNoticeApp', 'real-one', '-y'], { tuiIO: yesIO });
  assert.equal(yesRes.exitCode, EXIT_CODES.OK);
  assert.equal(yesClearCount, 0);
});
