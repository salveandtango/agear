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
import { discoverSkillsInClone, loadUpstreams } from '../src/core/upstream.mjs';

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
  assert.match(content, /^---\nname: agear\ndescription: [^\n]+\n---\n/u);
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
