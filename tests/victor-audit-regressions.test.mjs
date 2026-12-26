import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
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
import { loadApplied, loadConfig, saveApplied } from '../src/core/config.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { commit, redactGitCredentials, runGit, stageAll } from '../src/core/git.mjs';
import { FileSecretStore } from '../src/core/secret-store.mjs';
import { loadUpstreams } from '../src/core/upstream.mjs';
import { runTui } from '../src/tui/index.mjs';
import { runOnboardWizard } from '../src/tui/onboard.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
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
    AGEAR_GH_BIN: '/nonexistent/gh',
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

function runBin(args, envOverrides, { input } = {}) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function makeTempSandbox(t, prefix = 'agear-reg-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeEnv(home);
  withIsolatedEnv(t, env);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    home,
    env,
    repo: join(home, '.local', 'state', 'agear', 'repo'),
    secretsFile: join(home, '.config', 'agear', 'secrets.env'),
    agentsSkills: join(home, '.agents', 'skills'),
  };
}

test('P0-01 & P2-09: scoped env remove preserves cross-scope and unshadowed frontmatter secrets and guards shared profiles', async t => {
  const { repo, secretsFile } = makeTempSandbox(t, 'agear-p0-01-');
  await runCli(['init']);

  mkdirSync(join(repo, 'skills', 'skill-a'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'skill-a', 'SKILL.md'), '---\nname: skill-a\n---\n');
  mkdirSync(join(repo, 'skills', 'skill-b'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'skill-b', 'SKILL.md'), '---\nname: skill-b\nenv: [SHARED_FM_KEY]\n---\n');
  mkdirSync(join(repo, 'projects', 'web', 'skills', 'helper'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'web', 'skills', 'helper', 'SKILL.md'), '---\nname: helper\nenv: [PROJ_FM_KEY]\n---\n');
  mkdirSync(join(repo, 'skills', 'helper'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'helper', 'SKILL.md'), '---\nname: helper\nenv: [GLOBAL_FM_KEY]\n---\n');

  await runCli(['env', 'add', 'skill-a', 'SHARED_FM_KEY', '-p', 'prof-a']);
  await runCli(['env', 'add', 'skill-b', 'OTHER_KEY', '-p', 'prof-b']);
  await runCli(['env', 'add', 'skill-a', 'GLOBAL_API_KEY', '-p', 'api']);
  await runCli(['env', 'add', 'helper', 'PROJ_API_KEY', '-p', 'api', '--project', 'web']);

  for (const [k, v] of [
    ['SHARED_FM_KEY', 'fm-secret'],
    ['OTHER_KEY', 'other-secret'],
    ['GLOBAL_API_KEY', 'global-api-secret'],
    ['PROJ_API_KEY', 'proj-api-secret'],
    ['ORPHAN_FM_KEY', 'orphan-secret'],
  ]) {
    await runCli(['env', 'set', k, '--stdin'], { stdinText: v });
  }

  // Deleting prof-a MUST NOT delete SHARED_FM_KEY still used by skill-b/SKILL.md frontmatter
  await runCli(['env', 'remove', 'prof-a', '-j']);
  const afterA = readFileSync(secretsFile, 'utf8');
  assert.match(afterA, /SHARED_FM_KEY=/);

  // Ambiguous bare profile `api` exists in both global and project/web
  await assert.rejects(
    () => runCliResult(['env', 'remove', 'api', '-j']),
    err => err.code === 'AMBIGUOUS_PROFILE',
  );

  // Scoped removal deletes ONLY project/web:api and keeps global:api + GLOBAL_API_KEY
  await runCli(['env', 'remove', 'api', '--project', 'web', '-j']);
  const afterWebApi = readFileSync(secretsFile, 'utf8');
  assert.doesNotMatch(afterWebApi, /PROJ_API_KEY=/);
  assert.match(afterWebApi, /GLOBAL_API_KEY=/);

  // Active shared multi-skill profile cannot be removed without --force
  mkdirSync(join(repo, 'skills', 's-one'), { recursive: true });
  writeFileSync(join(repo, 'skills', 's-one', 'SKILL.md'), '---\nname: s-one\n---\n');
  mkdirSync(join(repo, 'skills', 's-two'), { recursive: true });
  writeFileSync(join(repo, 'skills', 's-two', 'SKILL.md'), '---\nname: s-two\n---\n');
  await runCli(['env', 'add', 's-one', 'SHARED_ACTIVE_KEY', '-p', 'shared-live']);
  await runCli(['env', 'add', 's-two', 'SHARED_ACTIVE_KEY', '-p', 'shared-live']);
  await assert.rejects(
    () => runCliResult(['env', 'remove', 'shared-live', '-j']),
    err => err.code === 'SHARED_PROFILE_ACTIVE',
  );
  await runCli(['env', 'remove', 'shared-live', '--force', '-j']);

  // Deleting a frontmatter-only skill cleans up orphan secrets
  mkdirSync(join(repo, 'skills', 'fm-only'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'fm-only', 'SKILL.md'), '---\nname: fm-only\nenv: [ORPHAN_FM_KEY, SHARED_FM_KEY]\n---\n');
  await runCli(['remove', 'skill', 'fm-only', '-j']);
  const afterFmRemove = readFileSync(secretsFile, 'utf8');
  assert.doesNotMatch(afterFmRemove, /ORPHAN_FM_KEY=/);
  assert.match(afterFmRemove, /SHARED_FM_KEY=/);
});

test('P0-02: SKILL.md BOM, YAML inline comments, profile ref, and invalid env syntax never crash CLI', async t => {
  const { repo } = makeTempSandbox(t, 'agear-p0-02-');
  await runCli(['init']);

  mkdirSync(join(repo, 'skills', 'bom-skill'), { recursive: true });
  writeFileSync(
    join(repo, 'skills', 'bom-skill', 'SKILL.md'),
    '\uFEFF---\nname: bom-skill\nenv: [API_TOKEN, OPT_TOKEN?] # inline YAML comment\n---\n# Bom\n',
  );
  mkdirSync(join(repo, 'skills', 'third-party-node'), { recursive: true });
  writeFileSync(
    join(repo, 'skills', 'third-party-node', 'SKILL.md'),
    '---\nname: third-party-node\nenv: production # third-party metadata, not an env var\n---\n# 3p\n',
  );

  const statusRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(statusRes.exitCode, 0);
  const envListRes = await runCliResult(['env', 'list', '-j']);
  assert.equal(envListRes.exitCode, 0);
  const envPayload = JSON.parse(envListRes.text);
  assert.ok(envPayload.profiles.some(p => p.profile === 'bom-skill'));
  assert.ok(Array.isArray(envPayload.warnings) && envPayload.warnings.length > 0);
  const checkBom = await runCliResult(['env', 'check', '--skill', 'bom-skill', '-j']);
  assert.equal(checkBom.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.deepEqual(JSON.parse(checkBom.text).missingRequired, ['API_TOKEN']);
});

test('P0-03: sync blocks inconsistent project target edits, defers ledger updates on secret failure, and scopes confirmDeletions', async t => {
  const { root, repo, agentsSkills, home } = makeTempSandbox(t, 'agear-p0-03-');
  await runCli(['init']);
  await runCli(['config', 'set', 'skillTargets', 'agents,claude']);

  const claudeSkills = join(home, '.claude', 'skills');
  mkdirSync(agentsSkills, { recursive: true });
  mkdirSync(claudeSkills, { recursive: true });

  const projDir = join(root, 'my-proj');
  mkdirSync(join(projDir, '.agents', 'skills', 's1'), { recursive: true });
  mkdirSync(join(projDir, '.claude', 'skills', 's1'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv1\n');
  writeFileSync(join(projDir, '.claude', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv1\n');

  await runCli(['project', 'add', projDir, '--name', 'p1', '--targets', 'agents,claude']);
  await runCli(['sync']);

  // Modify .agents/skills/s1 -> v2 while deleting .claude/skills/s1; sync --delete-removed must refuse instead of losing v2
  writeFileSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv2-precious\n');
  rmSync(join(projDir, '.claude', 'skills', 's1'), { recursive: true, force: true });
  await assert.rejects(
    () => runCliResult(['sync', '--delete-removed', '-j']),
    err => err.code === 'PROJECT_TARGET_CONFLICT' && err.exitCode === EXIT_CODES.ACTION_REQUIRED,
  );
  assert.match(readFileSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md'), 'utf8'), /v2-precious/);

  // Re-sync cleanly across both targets
  mkdirSync(join(projDir, '.claude', 'skills', 's1'), { recursive: true });
  writeFileSync(join(projDir, '.claude', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv2-precious\n');
  await runCli(['sync']);

  // Now edit project copy -> v3 WHILE adding a repo dirty secret that blocks Step 1 exit 3
  const v2LedgerHash = loadApplied().projects.p1.skills[`${join(projDir, '.agents', 'skills')}:s1`].hash;
  writeFileSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv3-uncommitted\n');
  writeFileSync(join(projDir, '.claude', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nv3-uncommitted\n');
  mkdirSync(join(repo, 'skills', 'leak'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'leak', 'SKILL.md'), '---\nname: leak\n---\nAKIAIOSFODNN7EXAMPLE\n');
  await assert.rejects(
    () => runCliResult(['sync', '-j']),
    err => err.exitCode === EXIT_CODES.SECRET_BLOCKED,
  );
  // Ledger must still be at v2 hash so checking out repo and running apply never clobbers v3!
  const afterFailHash = loadApplied().projects.p1.skills[`${join(projDir, '.agents', 'skills')}:s1`].hash;
  assert.equal(afterFailHash, v2LedgerHash);
  rmSync(join(repo, 'skills', 'leak'), { recursive: true, force: true });
  runGit(['checkout', '--', '.'], { cwd: repo });
  await runCli(['apply']);
  assert.match(readFileSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md'), 'utf8'), /v3-uncommitted/);

  // Sync v3 cleanly, then test scoped confirmDeletions when both global `same` and `project/p1/same` are deleted locally
  await runCli(['sync']);
  mkdirSync(join(repo, 'skills', 'same'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'same', 'SKILL.md'), '---\nname: same\n---\nglobal\n');
  mkdirSync(join(repo, 'projects', 'p1', 'skills', 'same'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'p1', 'skills', 'same', 'SKILL.md'), '---\nname: same\n---\nproj\n');
  await runCli(['sync']);

  rmSync(join(agentsSkills, 'same'), { recursive: true, force: true });
  rmSync(join(projDir, '.agents', 'skills', 'same'), { recursive: true, force: true });
  rmSync(join(projDir, '.claude', 'skills', 'same'), { recursive: true, force: true });

  const { runSync } = await import('../src/commands/sync.mjs');
  const scopedDel = await runSync({ confirmDeletions: ['same'] });
  assert.deepEqual(scopedDel.deletedFromRepo.map(d => d.label), ['same']);
  assert.deepEqual(scopedDel.restoredLocally.map(d => d.label), ['project/p1/same']);
  assert.equal(existsSync(join(repo, 'skills', 'same')), false);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'same', 'SKILL.md')), true);
});

test('P0-04: agear resolve does not write through worktree symlink during git-merge conflict', async t => {
  const { root, repo } = makeTempSandbox(t, 'agear-p0-04-');
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);
  await runCli(['init', remote]);

  mkdirSync(join(repo, 'skills', 'sym-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'sym-skill', 'SKILL.md'), '---\nname: sym-skill\n---\nbase\n');
  await runCli(['sync']);

  const clone2 = join(root, 'clone2');
  runGit(['clone', remote, clone2]);
  runGit(['config', 'user.email', 'test@example.com'], { cwd: clone2 });
  runGit(['config', 'user.name', 'Test'], { cwd: clone2 });
  writeFileSync(join(clone2, 'skills', 'sym-skill', 'SKILL.md'), '---\nname: sym-skill\n---\nremote-change\n');
  stageAll(clone2);
  commit(clone2, 'remote change');
  runGit(['push'], { cwd: clone2 });

  const outsideTarget = join(root, 'outside-secret.txt');
  writeFileSync(outsideTarget, 'DO_NOT_OVERWRITE');
  rmSync(join(repo, 'skills', 'sym-skill', 'SKILL.md'));
  symlinkSync(outsideTarget, join(repo, 'skills', 'sym-skill', 'SKILL.md'));
  stageAll(repo);
  commit(repo, 'local symlink typechange');

  const syncRes = await runCliResult(['sync']);
  assert.equal(syncRes.exitCode, EXIT_CODES.ACTION_REQUIRED);

  const resolved = await runCliResult(['resolve', 'git:skills/sym-skill/SKILL.md', '-', '-j'], {
    stdinText: '---\nname: sym-skill\n---\nsafe-merged\n',
  });
  assert.equal(resolved.exitCode, 0);
  assert.equal(readFileSync(outsideTarget, 'utf8'), 'DO_NOT_OVERWRITE');
  assert.equal(lstatSync(join(repo, 'skills', 'sym-skill', 'SKILL.md')).isSymbolicLink(), false);
  assert.match(readFileSync(join(repo, 'skills', 'sym-skill', 'SKILL.md'), 'utf8'), /safe-merged/);
});

test('P0-05: single-token PAT and SSH URL credentials are redacted everywhere and never stored in upstreams.json or TUI onboard', async t => {
  const { repo, root } = makeTempSandbox(t, 'agear-p0-05-');

  const patUrl = 'https://ghp_TokenOnlySecret1234567890123456789012@github.com/org/repo.git';
  const emptyUserUrl = 'https://:glpat_SecretPass123@gitlab.com/org/repo.git';
  const sshPassUrl = 'ssh://alice:SshSecretPass@git.example.com/org/repo.git';
  for (const raw of [patUrl, emptyUserUrl, sshPassUrl]) {
    const masked = redactGitCredentials(raw);
    assert.doesNotMatch(masked, /TokenOnlySecret|glpat_SecretPass|SshSecretPass/);
    assert.match(masked, /\*\*\*@/);
  }
  // Normal git@host and ssh://git@host URLs keep username intact
  assert.equal(redactGitCredentials('ssh://git@github.com/org/repo.git'), 'ssh://git@github.com/org/repo.git');

  // Uninitialized `config set remote` redacts PAT
  await assert.rejects(
    () => runCliResult(['config', 'set', 'remote', patUrl]),
    err => err.code === 'NOT_INITIALIZED' && !err.message.includes('TokenOnlySecret'),
  );

  await runCli(['init']);
  runGit(['remote', 'add', 'origin', patUrl], { cwd: repo });

  const statusJson = await runCli(['status', '--no-fetch', '-j']);
  assert.doesNotMatch(statusJson, /TokenOnlySecret/);
  assert.equal(await runCli(['config', 'get', 'remote']).then(s => s.includes('TokenOnlySecret')), false);
  assert.equal(await runCli(['doctor', '--no-fetch', '-j']).then(s => s.includes('TokenOnlySecret')), false);

  // `agear add` from auth-embedded git URL does NOT persist token in upstreams.json
  const up = join(root, 'up.git');
  runGit(['init', up]);
  runGit(['config', 'user.email', 't@e.com'], { cwd: up });
  runGit(['config', 'user.name', 'T'], { cwd: up });
  mkdirSync(join(up, 'skills', 's-clean'), { recursive: true });
  writeFileSync(join(up, 'skills', 's-clean', 'SKILL.md'), '---\nname: s-clean\n---\n');
  stageAll(up);
  commit(up, 'v1');
  const { normalizeRepoSpec } = await import('../src/core/upstream.mjs');
  const norm = normalizeRepoSpec(patUrl);
  assert.doesNotMatch(norm.url, /TokenOnlySecret/);
  assert.doesNotMatch(norm.source, /TokenOnlySecret/);
  assert.equal(norm.fetchUrl, patUrl);

  // TUI onboarding wizard never displays raw password in frames
  const io = createScriptedTuiIO(['enter', 'escape']);
  await runOnboardWizard({ io, autoInstallBuiltin: false });
  assert.equal(io.frames.join('\n').includes('TokenOnlySecret'), false);
});

test('P1-01: local add .env, UTF-16 secrets, staged blobs, and unpushed HEAD commits are blocked with exit 3', async t => {
  const { root, repo } = makeTempSandbox(t, 'agear-p1-01-');
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);
  await runCli(['init', remote]);

  // 1) add ./sneaky with .env (would be ignored by repo .gitignore if copied first)
  const sneaky = join(root, 'sneaky');
  mkdirSync(sneaky, { recursive: true });
  writeFileSync(join(sneaky, 'SKILL.md'), '---\nname: sneaky\n---\n# Sneaky\n');
  writeFileSync(join(sneaky, '.env'), 'SECRET_TOKEN=12345\n');
  await assert.rejects(
    () => runCliResult(['add', sneaky]),
    err => err.code === 'SECRET_DETECTED' && err.exitCode === EXIT_CODES.SECRET_BLOCKED,
  );
  assert.equal(existsSync(join(repo, 'skills', 'sneaky')), false);

  // 2) UTF-16 encoded secret in local add
  const utf16Skill = join(root, 'utf16-skill');
  mkdirSync(utf16Skill, { recursive: true });
  writeFileSync(join(utf16Skill, 'SKILL.md'), '---\nname: utf16-skill\n---\n');
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from('const key = "AKIAIOSFODNN7EXAMPLE";\n', 'utf16le');
  writeFileSync(join(utf16Skill, 'script.js'), Buffer.concat([bom, body]));
  await assert.rejects(
    () => runCliResult(['add', utf16Skill]),
    err => err.code === 'SECRET_DETECTED' && err.exitCode === EXIT_CODES.SECRET_BLOCKED,
  );

  // 3) Manual git commit in <repo> with secret cannot slip through agear sync before push
  mkdirSync(join(repo, 'skills', 'committed-leak'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'committed-leak', 'SKILL.md'), '---\nname: committed-leak\n---\nAKIAIOSFODNN7EXAMPLE\n');
  stageAll(repo);
  commit(repo, 'manual secret commit');
  await assert.rejects(
    () => runCliResult(['sync']),
    err => err.code === 'SECRET_DETECTED' && err.exitCode === EXIT_CODES.SECRET_BLOCKED,
  );
});

test('P1-02, P1-03, P1-07, P1-08, P1-09 & P2-10: extensions ledger preservation, upstreams rename/cleanup, aliasSymlinks, unbind, symlink-escape & target dedupe', async t => {
  const { root, repo, agentsSkills, home } = makeTempSandbox(t, 'agear-p1-multi-');
  const claudeSkills = join(home, '.claude', 'skills');

  // Create broken ~/.claude/skills -> ~/.agents/skills before init/apply (`P2-10`)
  mkdirSync(join(home, '.claude'), { recursive: true });
  symlinkSync('../.agents/skills', claudeSkills);
  await runCli(['init']);
  await runCli(['config', 'set', 'skillTargets', `${agentsSkills},${claudeSkills}`]);
  mkdirSync(join(repo, 'skills', 'g1'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'g1', 'SKILL.md'), '---\nname: g1\n---\n');
  const applyFirst = await runCliResult(['apply']);
  assert.equal(applyFirst.exitCode, 0);

  // P1-02: Preserve ledger.extensions across sync --delete-removed
  const led = loadApplied();
  led.extensions = { opencode: { 'my-ext': { hash: 'abc' } } };
  saveApplied(led);
  rmSync(join(agentsSkills, 'g1'), { recursive: true, force: true });
  await runCli(['sync', '--delete-removed']);
  assert.deepEqual(loadApplied().extensions, { opencode: { 'my-ext': { hash: 'abc' } } });

  // Reset targets to two distinct dirs for aliasSymlinks test (`P1-07`)
  rmSync(claudeSkills, { force: true });
  mkdirSync(claudeSkills, { recursive: true });
  await runCli(['config', 'set', 'skillTargets', `${agentsSkills},${claudeSkills}`]);
  mkdirSync(join(agentsSkills, 'aliased'), { recursive: true });
  writeFileSync(join(agentsSkills, 'aliased', 'SKILL.md'), '---\nname: aliased\n---\n');
  symlinkSync('../../.agents/skills/aliased', join(claudeSkills, 'aliased'));
  await runCli(['sync']);
  // Both targets must now point straight to repo, NOT chain via ~/.agents/skills
  assert.equal(readlinkSync(join(claudeSkills, 'aliased')), join(repo, 'skills', 'aliased'));
  await runCli(['remove', 'skill', 'aliased']);
  assert.throws(() => lstatSync(join(claudeSkills, 'aliased')), { code: 'ENOENT' });

  // P1-03 & P1-08: project upstreams rename/cleanup & unbind ledger safety
  const upstreamRepo = join(root, 'up-proj.git');
  runGit(['init', upstreamRepo]);
  runGit(['config', 'user.email', 't@e.com'], { cwd: upstreamRepo });
  runGit(['config', 'user.name', 'T'], { cwd: upstreamRepo });
  mkdirSync(join(upstreamRepo, 'skills', 'up-ps'), { recursive: true });
  writeFileSync(join(upstreamRepo, 'skills', 'up-ps', 'SKILL.md'), '---\nname: up-ps\n---\n');
  stageAll(upstreamRepo);
  commit(upstreamRepo, 'v1');

  const projDir = join(root, 'OldProj');
  mkdirSync(join(projDir, '.agents', 'skills'), { recursive: true });
  await runCli(['project', 'add', projDir, '--name', 'OldProj']);
  await runCli(['add', upstreamRepo, '--project', 'OldProj']);
  assert.ok(loadUpstreams(repo).skills['project/OldProj/up-ps']);

  await runCli(['project', 'rename', 'OldProj', 'NewProj']);
  assert.equal(Boolean(loadUpstreams(repo).skills['project/OldProj/up-ps']), false);
  assert.equal(loadUpstreams(repo).skills['project/NewProj/up-ps']?.project, 'NewProj');

  // Unbind clears ledger so remove project leaves old bound dir untouched
  await runCli(['project', 'unbind', 'NewProj']);
  assert.equal(Boolean(loadApplied().projects?.NewProj), false);
  await runCli(['remove', 'project', 'NewProj', 'up-ps']);
  assert.equal(Boolean(loadUpstreams(repo).skills['project/NewProj/up-ps']), false);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'up-ps', 'SKILL.md')), true);

  // Removing whole project cleans config + upstreams + repo folder cleanly
  await runCli(['project', 'remove', 'NewProj']);
  assert.equal(existsSync(join(repo, 'projects', 'NewProj')), false);

  // P1-09: inspectProjects surfaces intermediate symlink escape in apply -j conflicts[]
  const escProj = join(root, 'EscProj');
  mkdirSync(join(escProj, '.agents', 'skills', 'es'), { recursive: true });
  writeFileSync(join(escProj, '.agents', 'skills', 'es', 'SKILL.md'), '---\nname: es\n---\n');
  await runCli(['project', 'add', escProj, '--name', 'EscProj', '--targets', 'agents,claude']);
  rmSync(join(escProj, '.claude'), { recursive: true, force: true });
  symlinkSync(join(root, 'outside-dir'), join(escProj, '.claude'));
  const applyEsc = await runCliResult(['apply', '-j']);
  assert.equal(applyEsc.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const escJson = JSON.parse(applyEsc.text);
  assert.equal(escJson.code, 'CONFLICTS_FOUND');
  assert.ok(escJson.conflicts.some(c => c.kind === 'project-symlink-escape'));
});

test('P1-04, P1-05, P1-06, P2-01, P2-04, P2-11, P2-13: exit codes, JSON purity, symlinked secrets.env refusal, upstream pin, and narrow TUI', async t => {
  const { root, repo, secretsFile } = makeTempSandbox(t, 'agear-p1p2-');

  // P2-01 & P1-06: uninitialized commands return exit 4 without mutating repo dir
  for (const args of [
    ['env', 'add', 'foo', 'KEY'],
    ['add', 'org/repo'],
    ['update'],
    ['upstream', 'list'],
    ['remove', 'foo'],
    ['project', 'list'],
    ['import', 'skills'],
  ]) {
    await assert.rejects(
      () => runCliResult(args),
      err => err.code === 'NOT_INITIALIZED' && err.exitCode === EXIT_CODES.NOT_INITIALIZED,
    );
  }
  assert.equal(existsSync(join(repo, 'env-profiles.json')), false);

  // Non-empty non-Git repoPath refuses remote clone cleanly instead of creating fresh local git init
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'stray.txt'), 'keep');
  const seed = join(root, 'seed.git');
  runGit(['init', '--bare', '-b', 'main', seed]);
  await assert.rejects(
    () => runCliResult(['init', seed]),
    err => err.code === 'TARGET_NOT_EMPTY',
  );
  rmSync(repo, { recursive: true, force: true });

  await runCli(['init']);

  // P1-05 & P3-05: config set -j purity, missing value error, invalid branch check
  const cfgOut = await runCliResult(['config', 'set', 'branch', 'main', '-j']);
  assert.equal(cfgOut.exitCode, 0);
  assert.equal(JSON.parse(cfgOut.text).ok, true);
  await assert.rejects(() => runCliResult(['config', 'set', 'tools', '-j']));
  await assert.rejects(() => runCliResult(['config', 'set', 'branch', 'bad..ref']));
  await assert.rejects(() => runCliResult(['env', 'set', 'SOME_KEY', '-j']));

  // P1-04 & P2-11: upstream error exits 1 + short SHA pin resolution
  const up = join(root, 'up-pin.git');
  runGit(['init', up]);
  runGit(['config', 'user.email', 't@e.com'], { cwd: up });
  runGit(['config', 'user.name', 'T'], { cwd: up });
  mkdirSync(join(up, 'skills', 'pinnable'), { recursive: true });
  writeFileSync(join(up, 'skills', 'pinnable', 'SKILL.md'), '---\nname: pinnable\n---\n');
  stageAll(up);
  commit(up, 'v1');
  const head40 = runGit(['rev-parse', 'HEAD'], { cwd: up }).stdout.trim();
  await runCli(['add', up]);
  // Short SHA matching remote HEAD expands cleanly to full 40-char SHA
  await runCli(['upstream', 'pin', 'pinnable', head40.slice(0, 8)]);
  assert.equal(loadUpstreams(repo).skills.pinnable.commit, head40);
  // Non-matching short SHA fails cleanly
  await assert.rejects(
    () => runCliResult(['upstream', 'pin', 'pinnable', 'deadbeef']),
    err => err.code === 'INVALID_COMMIT_SHA',
  );
  // Broken upstream causes exit 1 on update
  const ups = loadUpstreams(repo);
  ups.skills.pinnable.url = join(root, 'nonexistent-remote.git');
  writeFileSync(join(repo, 'upstreams.json'), JSON.stringify(ups, null, 2));
  const upFail = await runCliResult(['update', 'pinnable', '-j']);
  assert.equal(upFail.exitCode, EXIT_CODES.ERROR);
  assert.equal(JSON.parse(upFail.text).ok, false);

  // P2-04: FileSecretStore rejects symlinked secrets.env
  const decoy = join(root, 'decoy.env');
  writeFileSync(decoy, 'LEAK=should_not_read\n');
  mkdirSync(join(root, 'home', '.config', 'agear'), { recursive: true });
  symlinkSync(decoy, secretsFile);
  const store = new FileSecretStore({ filePath: secretsFile, stderr: { write() {} } });
  assert.deepEqual(store.getAll(), {});
  assert.throws(() => store.set('K', 'v'), /symlink/i);
  assert.throws(() => store.unset('K'), /symlink/i);

  // P2-13: Narrow/short TUI viewport (48x14) renders cleanly without RangeError
  const narrowIO = createScriptedTuiIO(['down', 'down', 'enter', 'escape', 'escape'], { columns: 48, rows: 14 });
  await runTui({ io: narrowIO, autoSetup: false });
  assert.ok(narrowIO.frames.length >= 2);
});
