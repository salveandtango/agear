import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import {
  BUILTIN_AGEAR_ID,
  BUILTIN_AGEAR_SOURCE,
  getBuiltinAgearSkill,
  isBuiltinAgearSpec,
  isBuiltinSkillMeta,
} from '../src/core/builtin-skill.mjs';
import { dirtyPaths, hasHead, runGit } from '../src/core/git.mjs';
import { discoverSkillsInClone, loadUpstreams } from '../src/core/upstream.mjs';
import { runOnboardWizard } from '../src/tui/onboard.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'agear.mjs');

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGEAR_GIT_BIN', 'AGEAR_GH_BIN',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'NO_COLOR', 'FORCE_COLOR',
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

function baseEnv(home, extra = {}) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    ...extra,
  };
}

test('bundled skills/agear/SKILL.md covers JSON/conflict/credential workflows and is discoverable', () => {
  const builtin = getBuiltinAgearSkill();
  assert.equal(builtin.id, BUILTIN_AGEAR_ID);
  assert.equal(builtin.source, BUILTIN_AGEAR_SOURCE);
  assert.equal(builtin.subpath, 'skills/agear');

  const skillMdPath = join(builtin.dir, 'SKILL.md');
  assert.equal(existsSync(skillMdPath), true);
  const content = readFileSync(skillMdPath, 'utf8');

  // Frontmatter keeps model-invocation enabled (no disable-model-invocation)
  assert.match(content, /^---\r?\nname: agear\r?\ndescription: [^\r\n]+\r?\n---\r?\n/u);
  assert.doesNotMatch(content, /disable-model-invocation/u);

  // Covers key workflows and contracts
  for (const needle of [
    '-j',
    'schema_version',
    'agear resolve -j',
    'stages',
    'agear sync -j',
    'agear env check --skill',
    'agear env setup',
    'agear run --skill',
    'secrets.env',
  ]) {
    assert.ok(content.includes(needle), `skills/agear/SKILL.md must reference ${needle}`);
  }

  // Standard clone discovery finds `skills/agear` seamlessly
  const discovered = discoverSkillsInClone(ROOT);
  const found = discovered.find(d => d.id === 'agear');
  assert.ok(found, 'discoverSkillsInClone(ROOT) should discover built-in agear skill');
  assert.equal(found.subpath, 'skills/agear');
});

test('agear add agear installs built-in companion skill offline, projects symlinks, and tracks builtin metadata', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-builtin-add-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  // Point AGEAR_GH_BIN at nonexistent path to verify zero network/gh dependency
  withIsolatedEnv(t, baseEnv(home, { AGEAR_GH_BIN: '/nonexistent/gh' }));

  await runCli(['init']);
  const addRes = await runCliResult(['add', 'agear', '-j']);
  assert.equal(addRes.exitCode, 0);
  const parsed = JSON.parse(addRes.text);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.added.length, 1);
  assert.equal(parsed.added[0].id, 'agear');
  assert.equal(parsed.added[0].source, BUILTIN_AGEAR_SOURCE);

  const repoPath = join(home, '.local', 'state', 'agear', 'repo');
  const repoSkillMd = join(repoPath, 'skills', 'agear', 'SKILL.md');
  assert.equal(existsSync(repoSkillMd), true);
  assert.equal(readFileSync(repoSkillMd, 'utf8'), readFileSync(join(ROOT, 'skills', 'agear', 'SKILL.md'), 'utf8'));

  const targetLink = join(home, '.agents', 'skills', 'agear');
  assert.equal(lstatSync(targetLink).isSymbolicLink(), true);
  assert.equal(realpathSync(readlinkSync(targetLink)), realpathSync(join(repoPath, 'skills', 'agear')));

  const upstreams = loadUpstreams(repoPath);
  const meta = upstreams.skills.agear;
  assert.equal(isBuiltinSkillMeta(meta), true);
  assert.equal(meta.source, BUILTIN_AGEAR_SOURCE);
  assert.equal(meta.builtin, 'agear');

  const upstreamOut = await runCli(['upstream', 'list']);
  assert.match(upstreamOut, /builtin:agear/);
  assert.match(upstreamOut, /built-in CLI skill/);

  const listRes = await runCliResult(['list', 'skills', 'agear', '-j']);
  const listParsed = JSON.parse(listRes.text);
  assert.equal(listParsed.skills.length, 1);
  assert.equal(listParsed.skills[0].id, 'agear');
  assert.equal(listParsed.skills[0].status, 'synced');
  assert.equal(listParsed.skills[0].upstream, BUILTIN_AGEAR_SOURCE);
});

test('agear update --check and agear update agear detect and restore bundled skill edits offline', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-builtin-update-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  withIsolatedEnv(t, baseEnv(home, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  await runCli(['init']);
  await runCli(['add', 'agear']);

  // Initially up to date
  const cleanCheck = await runCli(['update', '--check']);
  assert.match(cleanCheck, /1 built-in skill\(s\)/);
  assert.match(cleanCheck, /All tracked upstream skills are up to date/);

  // Modify synced copy in workspace
  const repoPath = join(home, '.local', 'state', 'agear', 'repo');
  const repoSkillMd = join(repoPath, 'skills', 'agear', 'SKILL.md');
  writeFileSync(repoSkillMd, `${readFileSync(repoSkillMd, 'utf8')}\n# stale local edit\n`);

  const staleCheck = await runCli(['update', '--check']);
  assert.match(staleCheck, /Updates available \(1\)/);
  assert.match(staleCheck, /skill\/agear/);
  assert.match(staleCheck, /builtin:agear/);

  // Refresh offline
  const updateOut = await runCli(['update', 'agear']);
  assert.match(updateOut, /Updated \(1\)/);
  assert.match(updateOut, /skill\/agear\s+\(builtin:agear/);
  assert.equal(readFileSync(repoSkillMd, 'utf8'), readFileSync(join(ROOT, 'skills', 'agear', 'SKILL.md'), 'utf8'));
});

test('local ./agear directory in cwd takes precedence over agear shorthand while builtin:agear remains explicit', t => {
  assert.equal(isBuiltinAgearSpec('agear', { cwdExists: false }), true);
  assert.equal(isBuiltinAgearSpec('agear', { cwdExists: true }), false);
  assert.equal(isBuiltinAgearSpec('builtin:agear', { cwdExists: true }), true);
  assert.equal(isBuiltinAgearSpec('owner/agear', { cwdExists: false }), false);

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-local-cwd-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workCwd = join(root, 'cwd');
  const localAgearRepo = join(workCwd, 'agear');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(localAgearRepo, 'skills', 'local-only-skill'), { recursive: true });
  writeFileSync(
    join(localAgearRepo, 'skills', 'local-only-skill', 'SKILL.md'),
    '---\nname: local-only-skill\ndescription: local fixture repo\n---\n# Local\n',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: localAgearRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localAgearRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: localAgearRepo });
  execFileSync('git', ['add', '-A'], { cwd: localAgearRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: localAgearRepo });

  const env = baseEnv(home);
  const initRes = spawnSync(process.execPath, [BIN, 'init'], { cwd: workCwd, env, encoding: 'utf8' });
  assert.equal(initRes.status, 0, initRes.stderr);

  // `agear add agear` inside workCwd resolves `./agear` local git repo
  const addLocalRes = spawnSync(process.execPath, [BIN, 'add', 'agear'], { cwd: workCwd, env, encoding: 'utf8' });
  assert.equal(addLocalRes.status, 0, addLocalRes.stderr);
  assert.match(addLocalRes.stdout, /skill\/local-only-skill/);

  // `agear add builtin:agear` always selects the bundled companion skill even inside workCwd
  const addBuiltinRes = spawnSync(process.execPath, [BIN, 'add', 'builtin:agear'], { cwd: workCwd, env, encoding: 'utf8' });
  assert.equal(addBuiltinRes.status, 0, addBuiltinRes.stderr);
  assert.match(addBuiltinRes.stdout, /skill\/agear/);
  assert.match(addBuiltinRes.stdout, /builtin:agear/);
});

test('fresh init (initialized and cloned-empty) auto-installs builtin:agear with canonical metadata and clean commit', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-init-builtin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseEnv(home, { AGEAR_GH_BIN: '/nonexistent/gh' }));

  // 1. Fresh local `init -j` installs builtin:agear and creates an initial clean commit
  const initRes = await runCliResult(['init', '-j']);
  assert.equal(initRes.exitCode, 0);
  const initJson = JSON.parse(initRes.text);
  assert.equal(initJson.schema_version, 1);
  assert.equal(initJson.ok, true);
  assert.equal(initJson.action, 'initialized');
  assert.equal(initJson.companion_skill_installed, true);

  const repoPath = join(home, '.local', 'state', 'agear', 'repo');
  const repoSkillMd = join(repoPath, 'skills', 'agear', 'SKILL.md');
  const bundledSkillMd = join(ROOT, 'skills', 'agear', 'SKILL.md');
  assert.equal(existsSync(repoSkillMd), true);
  assert.equal(readFileSync(repoSkillMd, 'utf8'), readFileSync(bundledSkillMd, 'utf8'));
  assert.equal(hasHead(repoPath), true);
  assert.deepEqual(dirtyPaths(repoPath), []);

  // Verify upstreams.json matches exact `agear add agear` shape
  const upstreamsRawBefore = readFileSync(join(repoPath, 'upstreams.json'), 'utf8');
  const metaFromInit = loadUpstreams(repoPath).skills.agear;
  assert.equal(isBuiltinSkillMeta(metaFromInit), true);
  assert.deepEqual(Object.keys(metaFromInit).sort(), [
    'builtin',
    'exclude',
    'source',
    'subpath',
    'treeHash',
    'updatedAt',
    'version',
  ]);
  assert.equal(metaFromInit.source, BUILTIN_AGEAR_SOURCE);
  assert.equal(metaFromInit.builtin, BUILTIN_AGEAR_ID);
  assert.equal(metaFromInit.subpath, 'skills/agear');
  assert.deepEqual(metaFromInit.exclude, []);

  // Subsequent `update --check` and `update` must not spuriously rewrite upstreams.json
  const checkOut = await runCli(['update', '--check']);
  assert.match(checkOut, /All tracked upstream skills are up to date/);
  const updateOut = await runCli(['update']);
  assert.match(updateOut, /Unchanged \/ up to date \(1\)/);
  assert.equal(readFileSync(join(repoPath, 'upstreams.json'), 'utf8'), upstreamsRawBefore);
  assert.deepEqual(dirtyPaths(repoPath), []);

  // `apply` projects the installed skill symlink
  await runCli(['apply']);
  const targetLink = join(home, '.agents', 'skills', 'agear');
  assert.equal(lstatSync(targetLink).isSymbolicLink(), true);
  assert.equal(realpathSync(readlinkSync(targetLink)), realpathSync(join(repoPath, 'skills', 'agear')));

  // Compare key shape against manual `agear add agear`
  const homeManual = join(root, 'home-manual');
  mkdirSync(homeManual, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeManual, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  await runCli(['init', '--no-agear-skill']);
  await runCli(['add', 'agear']);
  const metaFromAdd = loadUpstreams(join(homeManual, '.local', 'state', 'agear', 'repo')).skills.agear;
  assert.deepEqual(Object.keys(metaFromInit).sort(), Object.keys(metaFromAdd).sort());
  assert.equal(metaFromInit.treeHash, metaFromAdd.treeHash);

  // 2. Fresh empty remote (`action === 'cloned-empty'`) also installs & commits builtin:agear
  const homeEmpty = join(root, 'home-empty');
  const emptyRemote = join(root, 'empty-remote.git');
  mkdirSync(homeEmpty, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', emptyRemote]);
  withIsolatedEnv(t, baseEnv(homeEmpty, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const emptyInitOut = await runCli(['init', emptyRemote]);
  assert.match(emptyInitOut, /Workspace cloned-empty/);
  assert.match(emptyInitOut, /Installed built-in companion skill:.*skill\/agear.*builtin:agear/);
  const emptyRepo = join(homeEmpty, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(emptyRepo, 'skills', 'agear', 'SKILL.md')), true);
  assert.equal(hasHead(emptyRepo), true);
  assert.deepEqual(dirtyPaths(emptyRepo), []);
});

test('init --no-agear-skill, ignored agear, and pre-existing skills/agear skip auto-install without resurrection', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-init-skip-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const helpOut = await runCli(['init', '-h']);
  assert.match(helpOut, /--no-agear-skill/);

  // 1. `--no-agear-skill` skips install in both JSON and human output
  const homeFlag = join(root, 'home-flag');
  mkdirSync(homeFlag, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeFlag, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const skipJsonRes = await runCliResult(['init', '--no-agear-skill', '-j']);
  assert.equal(skipJsonRes.exitCode, 0);
  const skipJson = JSON.parse(skipJsonRes.text);
  assert.equal(skipJson.schema_version, 1);
  assert.equal(skipJson.companion_skill_installed, false);
  const repoFlag = join(homeFlag, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repoFlag, 'skills', 'agear')), false);
  assert.equal(existsSync(join(repoFlag, 'upstreams.json')), false);

  const homeFlagHuman = join(root, 'home-flag-human');
  mkdirSync(homeFlagHuman, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeFlagHuman, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const skipHuman = await runCli(['init', '--no-agear-skill']);
  assert.match(skipHuman, /Skipped built-in companion skill \(--no-agear-skill\)/);
  assert.doesNotMatch(skipHuman, /Onboarding radar/);

  // 2. Pre-ignored `agear` skips install and never resurrects across sync/apply/re-init
  const homeIgnored = join(root, 'home-ignored');
  mkdirSync(homeIgnored, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeIgnored, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  await runCli(['ignore', 'agear']);
  const ignoredInit = await runCli(['init']);
  assert.match(ignoredInit, /Skipped built-in companion skill \(agear is ignored on this machine\)/);
  const repoIgnored = join(homeIgnored, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repoIgnored, 'skills', 'agear')), false);
  await runCli(['sync']);
  await runCli(['apply']);
  const reinitIgnored = JSON.parse((await runCliResult(['init', '-j'])).text);
  assert.equal(reinitIgnored.action, 'reused');
  assert.equal(reinitIgnored.companion_skill_installed, false);
  assert.equal(existsSync(join(repoIgnored, 'skills', 'agear')), false);

  // 3. Pre-existing skills/agear in non-git target dir is preserved without overwriting
  const homeExisting = join(root, 'home-existing');
  const existingTarget = join(root, 'existing-repo');
  mkdirSync(homeExisting, { recursive: true });
  mkdirSync(join(existingTarget, 'skills', 'agear'), { recursive: true });
  writeFileSync(join(existingTarget, 'skills', 'agear', 'SKILL.md'), '---\nname: agear\n---\n# custom\n');
  withIsolatedEnv(t, baseEnv(homeExisting, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const existingRes = JSON.parse((await runCliResult(['init', '--path', existingTarget, '-j'])).text);
  assert.equal(existingRes.action, 'initialized');
  assert.equal(existingRes.companion_skill_installed, false);
  assert.match(readFileSync(join(existingTarget, 'skills', 'agear', 'SKILL.md'), 'utf8'), /# custom/);

  // 4. Removing skill/agear after fresh init prevents resurrection across sync/apply/re-init
  const homeRemove = join(root, 'home-remove');
  mkdirSync(homeRemove, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeRemove, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  await runCli(['init']);
  await runCli(['apply']);
  const repoRemove = join(homeRemove, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repoRemove, 'skills', 'agear', 'SKILL.md')), true);
  assert.equal(lstatSync(join(homeRemove, '.agents', 'skills', 'agear')).isSymbolicLink(), true);

  await runCli(['remove', 'skill/agear']);
  assert.equal(existsSync(join(repoRemove, 'skills', 'agear')), false);
  assert.equal(existsSync(join(homeRemove, '.agents', 'skills', 'agear')), false);
  assert.equal(loadUpstreams(repoRemove).skills.agear, undefined);

  await runCli(['sync']);
  await runCli(['apply']);
  const reinitRemoved = JSON.parse((await runCliResult(['init', '-j'])).text);
  assert.equal(reinitRemoved.action, 'reused');
  assert.equal(reinitRemoved.companion_skill_installed, false);
  assert.equal(existsSync(join(repoRemove, 'skills', 'agear')), false);
  assert.equal(existsSync(join(homeRemove, '.agents', 'skills', 'agear')), false);
  assert.equal(loadUpstreams(repoRemove).skills.agear, undefined);
});

test('cloning a populated remote does not inject skills/agear or mutate remote HEAD', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-init-cloned-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  runGit(['init', '--bare', '-b', 'main', remote]);
  runGit(['clone', remote, seed]);
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 'tester@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'boot-skill'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'boot-skill', 'SKILL.md'), '---\nname: boot-skill\n---\n# Boot\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'seed'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });
  const remoteHeadBefore = runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim();

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseEnv(home, { AGEAR_GH_BIN: '/nonexistent/gh' }));

  const res = await runCliResult(['init', remote, '-j']);
  assert.equal(res.exitCode, 0);
  const parsed = JSON.parse(res.text);
  assert.equal(parsed.action, 'cloned');
  assert.equal(parsed.companion_skill_installed, false);

  const repoPath = join(home, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repoPath, 'skills', 'agear')), false);
  assert.equal(existsSync(join(repoPath, 'upstreams.json')), false);
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repoPath }).stdout.trim(), remoteHeadBefore);
  assert.equal(runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim(), remoteHeadBefore);
});

test('onboard wizard auto-installs builtin:agear once on fresh init, honors noAgearSkill, and never resurrects after remove', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-onboard-builtin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Fresh local onboard installs and projects skills/agear cleanly
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseEnv(home, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const io = createScriptedTuiIO(['enter', 'enter']);
  const res = await runOnboardWizard({ io });
  assert.equal(res.completed, true);
  assert.match(res.text, /Installed built-in companion skill: skill\/agear/);
  const repoPath = join(home, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repoPath, 'skills', 'agear', 'SKILL.md')), true);
  assert.equal(lstatSync(join(home, '.agents', 'skills', 'agear')).isSymbolicLink(), true);
  assert.equal(hasHead(repoPath), true);
  assert.deepEqual(dirtyPaths(repoPath), []);

  // Re-running onboard after `agear remove skill/agear` does NOT resurrect it
  await runCli(['remove', 'skill/agear']);
  const rerunRes = await runOnboardWizard({ io: createScriptedTuiIO(['enter', 'enter']) });
  assert.equal(rerunRes.completed, true);
  assert.equal(existsSync(join(repoPath, 'skills', 'agear')), false);
  assert.equal(existsSync(join(home, '.agents', 'skills', 'agear')), false);

  // 2. Fresh local onboard with noAgearSkill: true skips install
  const homeSkip = join(root, 'home-skip');
  mkdirSync(homeSkip, { recursive: true });
  withIsolatedEnv(t, baseEnv(homeSkip, { AGEAR_GH_BIN: '/nonexistent/gh' }));
  const skipRes = await runOnboardWizard({ io: createScriptedTuiIO(['enter', 'enter']), noAgearSkill: true });
  assert.equal(skipRes.completed, true);
  assert.doesNotMatch(skipRes.text, /Installed built-in companion skill/);
  assert.equal(existsSync(join(homeSkip, '.local', 'state', 'agear', 'repo', 'skills', 'agear')), false);
});
