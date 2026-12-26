import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync as renameSyncFallback,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { appliedFile, configFile, loadApplied, loadConfig, saveApplied, saveConfig } from '../src/core/config.mjs';
import { AgearError, EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import { loadUpstreams, saveUpstreams } from '../src/core/upstream.mjs';
import { removeLinkSync, replaceLinkWithCopy, samePath } from '../src/hosts/links.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');

const ISOLATED_ENV_KEYS = [
  'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
  'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
  'PI_CODING_AGENT_DIR', 'DSH_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR',
  'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  'NO_COLOR', 'FORCE_COLOR',
];

function createFixtureDirLink(target, linkPath) {
  if (process.platform === 'win32') {
    symlinkSync(resolve(target), linkPath, 'junction');
  } else {
    symlinkSync(target, linkPath);
  }
}

function baseMachineEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    NO_COLOR: '1',
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
}

function withIsolatedEnv(t, overrides) {
  const prev = Object.fromEntries(ISOLATED_ENV_KEYS.map(k => [k, process.env[k]]));
  for (const k of ISOLATED_ENV_KEYS) {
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

function writeSkill(baseDir, id, content) {
  const dir = join(baseDir, id);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), content ?? `---\nname: ${id}\n---\n# ${id}\n`, 'utf8');
  writeFileSync(join(dir, 'scripts', 'helper.mjs'), `export const id = ${JSON.stringify(id)};\n`, 'utf8');
  return dir;
}

function writeRepoSkill(repoDir, id, content) {
  return writeSkill(join(repoDir, 'skills'), id, content);
}

test('replaceLinkWithCopy atomically swaps symlink/junction to real dir, never follows link on removal, and rolls back on failure', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-restore-helper-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const source = writeSkill(join(root, 'repo', 'skills'), 'alpha', '---\nname: alpha\n---\n# Alpha\n');
  const targetBase = join(root, 'targets', 'skills');
  mkdirSync(targetBase, { recursive: true });
  const linkPath = join(targetBase, 'alpha');
  createFixtureDirLink(source, linkPath);

  // Copy failure leaves original link completely intact and cleans up temp sibling.
  assert.throws(() => replaceLinkWithCopy(source, linkPath, {
    copyTree() {
      const err = new Error('simulated ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    },
  }), /ENOSPC/);
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(targetBase).filter(n => n.startsWith('.agear-')), []);

  // Swap rename failure rolls back the moved original link.
  let renameCount = 0;
  assert.throws(() => replaceLinkWithCopy(source, linkPath, {
    renameSync(from, to) {
      renameCount += 1;
      if (renameCount === 2) {
        const err = new Error('simulated EBUSY');
        err.code = 'EBUSY';
        throw err;
      }
      return renameSyncFallback(from, to);
    },
  }), /EBUSY/);
  assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(existsSync(join(source, 'SKILL.md')), true);
  assert.deepEqual(readdirSync(targetBase).filter(n => n.startsWith('.agear-')), []);

  // Success path uses removeLink (never rmSync on link) and leaves source untouched.
  const removedLinks = [];
  replaceLinkWithCopy(source, linkPath, {
    removeLink(p, opts) {
      removedLinks.push(p);
      return removeLinkSync(p, opts);
    },
  });
  assert.equal(removedLinks.length, 1);
  assert.equal(lstatSync(linkPath).isDirectory(), true);
  assert.equal(lstatSync(linkPath).isSymbolicLink(), false);
  assert.match(readFileSync(join(linkPath, 'SKILL.md'), 'utf8'), /# Alpha/);
  assert.match(readFileSync(join(linkPath, 'scripts', 'helper.mjs'), 'utf8'), /alpha/);
  assert.equal(existsSync(join(source, 'SKILL.md')), true);
  assert.equal(existsSync(join(source, 'scripts', 'helper.mjs')), true);
  assert.deepEqual(readdirSync(targetBase).filter(n => n.startsWith('.agear-')), []);

  // Mutating the restored local folder does not alter the source repo directory.
  writeFileSync(join(linkPath, 'SKILL.md'), '# Modified locally\n', 'utf8');
  assert.match(readFileSync(join(source, 'SKILL.md'), 'utf8'), /# Alpha/);

  // Rejects non-link paths, dangling links, and destination inside source directory.
  assert.throws(() => replaceLinkWithCopy(source, linkPath), /non-link/);

  const nestedBase = join(source, 'nested');
  mkdirSync(nestedBase, { recursive: true });
  const nestedLink = join(nestedBase, 'self-ref');
  createFixtureDirLink(source, nestedLink);
  assert.throws(() => replaceLinkWithCopy(source, nestedLink), /inside its own source directory/);
  removeLinkSync(nestedLink);

  const missingSrc = join(root, 'does-not-exist');
  const danglingLink = join(targetBase, 'dangling');
  createFixtureDirLink(missingSrc, danglingLink);
  assert.throws(() => replaceLinkWithCopy(missingSrc, danglingLink), /source directory does not exist/);
  removeLinkSync(danglingLink);
});

test('remove --keep-local previews in dry-run, restores multi-target and chain links, cleans repo/upstreams/ledger, ignores locally, and syncs deletion cleanly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-keep-local-global-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  const asMachine = async (home, fn) => {
    const env = baseMachineEnv(home);
    const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  let repoA;
  let agentsA;
  let claudeA;
  let extraA;

  await asMachine(homeA, async () => {
    await runCli(['init', remote, '--no-agear-skill']);
    repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    agentsA = join(homeA, '.agents', 'skills');
    claudeA = join(homeA, '.claude', 'skills');
    extraA = join(homeA, '.extra', 'skills');
    mkdirSync(extraA, { recursive: true });
    await runCli(['config', 'set', 'skillTargets', `${agentsA},${claudeA},${extraA}`]);

    writeRepoSkill(repoA, 'keep-me');
    writeRepoSkill(repoA, 'unprojected-keep');
    saveUpstreams(repoA, {
      version: 1,
      skills: {
        'keep-me': { source: 'owner/keep-me', url: 'https://github.com/owner/keep-me.git', subpath: '.', ref: null, commit: 'aaaa1111' },
      },
    });
    await runCli(['apply']);
    await runCli(['sync']);

    // Replace claude/keep-me with a chain link pointing through agents/keep-me -> repo/skills/keep-me.
    removeLinkSync(join(claudeA, 'keep-me'));
    createFixtureDirLink(join(agentsA, 'keep-me'), join(claudeA, 'keep-me'));

    // Simulate a skill present in repo with no local projection yet (remove links and ledger entries).
    removeLinkSync(join(agentsA, 'unprojected-keep'));
    removeLinkSync(join(claudeA, 'unprojected-keep'));
    removeLinkSync(join(extraA, 'unprojected-keep'));
    const preLedger = loadApplied();
    for (const target of [agentsA, claudeA, extraA]) {
      if (preLedger.skills[target]) delete preLedger.skills[target]['unprojected-keep'];
    }
    saveApplied(preLedger);

    // 1. Dry run with -j must NOT write anything to disk or config.
    const dryJson = JSON.parse(await runCli(['remove', 'keep-me', '--keep-local', '--dry-run', '-j']));
    assert.equal(dryJson.schema_version, 1);
    assert.equal(dryJson.ok, true);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.keepLocal, true);
    assert.equal(dryJson.ignoredEntry, 'keep-me');
    assert.deepEqual(dryJson.ignoredSkillsAdded, ['keep-me']);
    assert.equal(dryJson.removedUpstream, true);
    assert.equal(dryJson.restoredPaths.length, 3);
    assert.equal(lstatSync(join(agentsA, 'keep-me')).isSymbolicLink(), true);
    assert.equal(lstatSync(join(claudeA, 'keep-me')).isSymbolicLink(), true);
    assert.equal(lstatSync(join(extraA, 'keep-me')).isSymbolicLink(), true);
    assert.equal(existsSync(join(repoA, 'skills', 'keep-me')), true);
    assert.equal(Boolean(loadUpstreams(repoA).skills['keep-me']), true);
    assert.equal((loadConfig().ignoredSkills ?? []).includes('keep-me'), false);

    // 2. Real --keep-local run restores all 3 targets to independent folders, deletes repo/upstreams/ledger, adds ignoredSkills.
    const rmText = await runCli(['remove', 'keep-me', '--keep-local']);
    assert.match(rmText, /kept local copy/i);
    assert.match(rmText, /ignoredSkills/i);
    assert.match(rmText, /agear sync/);

    for (const target of [agentsA, claudeA, extraA]) {
      const p = join(target, 'keep-me');
      assert.equal(lstatSync(p).isDirectory(), true, `${p} must be a real directory`);
      assert.equal(lstatSync(p).isSymbolicLink(), false, `${p} must not remain a symlink/junction`);
      assert.match(readFileSync(join(p, 'SKILL.md'), 'utf8'), /# keep-me/);
      assert.match(readFileSync(join(p, 'scripts', 'helper.mjs'), 'utf8'), /keep-me/);
    }
    assert.equal(existsSync(join(repoA, 'skills', 'keep-me')), false);
    assert.equal(loadUpstreams(repoA).skills['keep-me'], undefined);
    assert.equal(loadApplied().skills[agentsA]?.['keep-me'], undefined);
    assert.equal(loadApplied().skills[claudeA]?.['keep-me'], undefined);
    assert.equal(loadApplied().skills[extraA]?.['keep-me'], undefined);
    assert.equal((loadConfig().ignoredSkills ?? []).includes('keep-me'), true);

    // 3. Skill with no local projection materializes into primary target rather than losing data.
    const unprojJson = JSON.parse(await runCli(['remove', 'skill', 'unprojected-keep', '--keep-local', '-j']));
    assert.equal(unprojJson.ok, true);
    assert.equal(unprojJson.keepLocal, true);
    assert.equal(lstatSync(join(agentsA, 'unprojected-keep')).isDirectory(), true);
    assert.equal(lstatSync(join(agentsA, 'unprojected-keep')).isSymbolicLink(), false);
    assert.equal(existsSync(join(repoA, 'skills', 'unprojected-keep')), false);
    assert.equal((loadConfig().ignoredSkills ?? []).includes('unprojected-keep'), true);
  });

  // Machine B clones before Machine A pushes the deletion.
  await asMachine(homeB, async () => {
    await runCli(['init', remote, '--no-agear-skill']);
    assert.equal(existsSync(join(homeB, '.agents', 'skills', 'keep-me', 'SKILL.md')), true);
  });

  // Machine A syncs: pushes deletion to remote, does NOT re-adopt keep-me or unprojected-keep.
  await asMachine(homeA, async () => {
    const syncOut = await runCli(['sync']);
    assert.doesNotMatch(syncOut, /Adopted/i);
    assert.equal(existsSync(join(repoA, 'skills', 'keep-me')), false);
    assert.equal(existsSync(join(agentsA, 'keep-me', 'SKILL.md')), true);
    assert.equal(existsSync(join(claudeA, 'keep-me', 'SKILL.md')), true);
    assert.equal(existsSync(join(extraA, 'keep-me', 'SKILL.md')), true);
    // ignoredSkills stays strictly in machine-local v2-config.json, never inside Git repo.
    assert.equal(existsSync(join(repoA, 'v2-config.json')), false);
    const tracked = runGit(['ls-files'], { cwd: repoA }).stdout;
    assert.doesNotMatch(tracked, /ignoredSkills|v2-config/);
  });

  // Machine B syncs: receives deletion cleanly.
  await asMachine(homeB, async () => {
    await runCli(['sync']);
    assert.equal(lstatSync(join(homeB, '.agents', 'skills', 'keep-me'), { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(homeB, '.agents', 'skills', 'unprojected-keep'), { throwIfNoEntry: false }), undefined);
  });
});

test('remove --keep-local keeps Windows managed copy fallback and deduplicates aliased skillTargets', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-keep-local-copy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const canonicalTarget = join(home, '.agents', 'skills');
  const aliasTarget = join(home, '.claude', 'skills');
  mkdirSync(canonicalTarget, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  createFixtureDirLink(canonicalTarget, aliasTarget);

  const copyRepo = writeRepoSkill(repo, 'win-copy-keep');
  const copyDest = join(canonicalTarget, 'win-copy-keep');
  writeSkill(canonicalTarget, 'win-copy-keep');
  const linkRepo = writeRepoSkill(repo, 'win-junc-keep');
  const linkDest = join(canonicalTarget, 'win-junc-keep');
  createFixtureDirLink(linkRepo, linkDest);

  const cfg = loadConfig();
  saveConfig({ ...cfg, skillTargets: [aliasTarget, canonicalTarget] });
  saveApplied({
    version: 1,
    skills: {
      [canonicalTarget]: {
        'win-copy-keep': { target: copyRepo, treeHash: directoryHash(copyRepo), mode: 'copy' },
        'win-junc-keep': { target: linkRepo, treeHash: directoryHash(linkRepo) },
      },
      [aliasTarget]: {
        'win-copy-keep': { target: copyRepo, treeHash: directoryHash(copyRepo), mode: 'copy' },
        'win-junc-keep': { target: linkRepo, treeHash: directoryHash(linkRepo) },
      },
    },
    extensions: {},
    projects: {},
  });

  const copyJson = JSON.parse(await runCli(['remove', 'win-copy-keep', '--keep-local', '-j']));
  assert.equal(copyJson.ok, true);
  assert.equal(copyJson.actions[0].action, 'keep-copy');
  assert.equal(lstatSync(copyDest).isDirectory(), true);
  assert.equal(existsSync(copyRepo), false);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('win-copy-keep'), true);

  const juncJson = JSON.parse(await runCli(['remove', 'win-junc-keep', '--keep-local', '-j']));
  assert.equal(juncJson.ok, true);
  assert.equal(juncJson.actions[0].action, 'restore-copy');
  assert.equal(lstatSync(linkDest).isDirectory(), true);
  assert.equal(lstatSync(linkDest).isSymbolicLink(), false);
  assert.equal(existsSync(linkRepo), false);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('win-junc-keep'), true);
});

test('remove project <proj>/<id> --keep-local restores/keeps local copies, updates ignoredSkills, validates bound project, and syncs deletion', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-keep-local-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const home = join(root, 'home');
  const projDir = join(root, 'MyApp');
  mkdirSync(home, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', remote, '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoProjSkillA = writeSkill(join(repo, 'projects', 'MyApp', 'skills'), 'proj-link');
  const repoProjSkillB = writeSkill(join(repo, 'projects', 'MyApp', 'skills'), 'proj-copy');
  writeSkill(join(repo, 'projects', 'UnboundProj', 'skills'), 'orphan-skill');

  // Unbound project with --keep-local fails fast without removing repo skill.
  await assert.rejects(
    () => runCliResult(['remove', 'project', 'UnboundProj/orphan-skill', '--keep-local']),
    err => err instanceof AgearError && err.code === 'PROJECT_NOT_BOUND' && err.exitCode === EXIT_CODES.ERROR,
  );
  assert.equal(existsSync(join(repo, 'projects', 'UnboundProj', 'skills', 'orphan-skill')), true);

  await runCli(['project', 'bind', 'MyApp', projDir, '--skill-dirs', 'agents,docs/skills']);
  await runCli(['apply']);

  // Convert .agents/skills/proj-link into a symlink/junction to verify restore-copy on project skill links too.
  const projAgentsLink = join(projDir, '.agents', 'skills', 'proj-link');
  rmSync(projAgentsLink, { recursive: true, force: true });
  createFixtureDirLink(repoProjSkillA, projAgentsLink);

  saveUpstreams(repo, {
    version: 1,
    skills: {
      'project/MyApp/proj-link': { source: 'owner/proj-link', url: 'https://github.com/owner/proj-link.git', subpath: '.' },
    },
  });

  const dryJson = JSON.parse(await runCli(['remove', 'project', 'MyApp/proj-link', '--keep-local', '--dry-run', '-j']));
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.ignoredEntry, 'project/MyApp/proj-link');
  assert.equal(lstatSync(projAgentsLink).isSymbolicLink(), true);
  assert.equal(existsSync(repoProjSkillA), true);

  const realJson = JSON.parse(await runCli(['remove', 'project', 'MyApp/proj-link', '--keep-local', '-j']));
  assert.equal(realJson.ok, true);
  assert.equal(realJson.keepLocal, true);
  assert.equal(lstatSync(projAgentsLink).isDirectory(), true);
  assert.equal(lstatSync(projAgentsLink).isSymbolicLink(), false);
  assert.equal(lstatSync(join(projDir, 'docs', 'skills', 'proj-link')).isDirectory(), true);
  assert.equal(existsSync(repoProjSkillA), false);
  assert.equal(loadUpstreams(repo).skills['project/MyApp/proj-link'], undefined);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('project/MyApp/proj-link'), true);

  // Also check `--project MyApp proj-copy --keep-local` syntax with existing real copy.
  const copyJson = JSON.parse(await runCli(['remove', '--project', 'MyApp', 'proj-copy', '--keep-local', '-j']));
  assert.equal(copyJson.ok, true);
  assert.equal(existsSync(repoProjSkillB), false);
  assert.equal(lstatSync(join(projDir, '.agents', 'skills', 'proj-copy')).isDirectory(), true);
  assert.equal((loadConfig().ignoredSkills ?? []).includes('project/MyApp/proj-copy'), true);

  // Subsequent sync must NOT re-adopt either ignored project skill.
  const syncOut = await runCli(['sync']);
  assert.doesNotMatch(syncOut, /Adopted/i);
  assert.equal(existsSync(repoProjSkillA), false);
  assert.equal(existsSync(repoProjSkillB), false);
  assert.equal(existsSync(join(projAgentsLink, 'SKILL.md')), true);
});

test('remove --keep-local rejects extension, env, whole-project, and mixed batch with UNSUPPORTED_OPTION', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-keep-local-unsupported-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const skillDir = writeRepoSkill(repo, 'alpha');
  const extDir = join(repo, 'extensions', 'omp', 'demo-ext');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, 'package.json'), JSON.stringify({ name: 'demo-ext', version: '1.0.0' }), 'utf8');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: { myprof: { vars: [{ key: 'MY_TOKEN', secret: true, required: true }] } },
  }), 'utf8');
  writeSkill(join(repo, 'projects', 'MyApp', 'skills'), 'p1');
  await runCli(['apply']);

  const unsupportedCases = [
    ['remove', 'extension', 'omp/demo-ext', '--keep-local'],
    ['remove', 'env', 'myprof', '--keep-local'],
    ['remove', 'project', 'MyApp', '--keep-local'],
    ['remove', 'skill/alpha', 'extension/omp/demo-ext', '--keep-local'],
  ];

  for (const argv of unsupportedCases) {
    await assert.rejects(
      () => runCliResult(argv),
      err => {
        assert.ok(err instanceof AgearError, `${argv.join(' ')} should throw AgearError`);
        assert.equal(err.code, 'UNSUPPORTED_OPTION');
        assert.equal(err.exitCode, EXIT_CODES.ERROR);
        return true;
      },
      `expected ${argv.join(' ')} to fail with UNSUPPORTED_OPTION`,
    );
  }

  // Verify spawned CLI binary returns non-zero exit code + schema_version: 1 JSON error envelope.
  const binRes = spawnSync(process.execPath, [BIN_PATH, 'remove', 'extension', 'omp/demo-ext', '--keep-local', '-j'], {
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(binRes.status, 1);
  const payload = JSON.parse(binRes.stdout);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'UNSUPPORTED_OPTION');

  // Nothing was modified.
  assert.equal(existsSync(skillDir), true);
  assert.equal(existsSync(extDir), true);
  assert.equal(existsSync(join(repo, 'env-profiles.json')), true);
  assert.equal(existsSync(join(repo, 'projects', 'MyApp')), true);
});

test('eject and unlink restore managed links/junctions to real dirs, keep copies and unmanaged entries, clear ledger, preserve repo, and stay safe on re-sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-eject-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const home = join(root, 'home');
  const projDir = join(root, 'DemoProj');
  const foreignDir = join(root, 'foreign-skill');
  mkdirSync(home, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  writeSkill(root, 'foreign-skill', '---\nname: foreign-skill\n---\n# Foreign\n');
  withIsolatedEnv(t, baseMachineEnv(home));

  // Help outputs
  assert.match(await runCli(['eject', '--help']), /Alias: unlink/);
  assert.match(await runCli(['unlink', '--help']), /--restore-copies/);

  await runCli(['init', remote, '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const agentsDir = join(home, '.agents', 'skills');

  writeRepoSkill(repo, 'skill-one');
  writeRepoSkill(repo, 'skill-two');
  const copyRepo = writeRepoSkill(repo, 'skill-copy');
  const projSkillRepo = writeSkill(join(repo, 'projects', 'DemoProj', 'skills'), 'proj-s1');

  await runCli(['project', 'bind', 'DemoProj', projDir]);
  await runCli(['apply']);
  await runCli(['sync', '--no-adopt-new']);

  // Turn skill-copy into a Windows-style managed copy fallback entry AFTER sync so applySkills doesn't upgrade it back to a junction on NTFS.
  removeLinkSync(join(agentsDir, 'skill-copy'));
  writeSkill(agentsDir, 'skill-copy');
  const preLedger = loadApplied();
  preLedger.skills[agentsDir]['skill-copy'] = {
    target: copyRepo,
    treeHash: directoryHash(copyRepo),
    mode: 'copy',
  };
  saveApplied(preLedger);

  // Convert project skill into a symlink/junction AFTER sync so applyProjects doesn't materialize it before eject.
  const projSkillDest = join(projDir, '.agents', 'skills', 'proj-s1');
  rmSync(projSkillDest, { recursive: true, force: true });
  createFixtureDirLink(projSkillRepo, projSkillDest);

  // Add an unmanaged local folder and a foreign symlink that must remain untouched.
  writeSkill(agentsDir, 'local-only', '---\nname: local-only\n---\n# Local only\n');
  createFixtureDirLink(foreignDir, join(agentsDir, 'foreign-link'));

  // 1. Dry run previews without touching disk.
  const dryJson = JSON.parse(await runCli(['eject', '--dry-run', '-j']));
  assert.equal(dryJson.schema_version, 1);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.repoPreserved, true);
  assert.equal(dryJson.wouldClearLedger, true);
  assert.equal(dryJson.ledgerCleared, false);
  assert.equal(dryJson.counts.restored, 3);
  assert.equal(dryJson.counts.keptCopies, 1);
  assert.equal(lstatSync(join(agentsDir, 'skill-one')).isSymbolicLink(), true);
  assert.equal(lstatSync(projSkillDest).isSymbolicLink(), true);
  assert.equal(existsSync(appliedFile()), true);

  // 2. Real eject restores links/junctions, keeps copy-mode dirs & unmanaged entries, clears v2-applied.json, preserves repo & config.
  const ejectJson = JSON.parse(await runCli(['eject', '--restore-copies', '-j']));
  assert.equal(ejectJson.schema_version, 1);
  assert.equal(ejectJson.ok, true);
  assert.equal(ejectJson.dryRun, false);
  assert.equal(ejectJson.repoPreserved, true);
  assert.equal(samePath(ejectJson.repoPath, repo), true);
  assert.equal(ejectJson.ledgerCleared, true);

  for (const p of [
    join(agentsDir, 'skill-one'),
    join(agentsDir, 'skill-two'),
    join(agentsDir, 'skill-copy'),
    projSkillDest,
  ]) {
    assert.equal(lstatSync(p).isDirectory(), true, `${p} must be a real directory`);
    assert.equal(lstatSync(p).isSymbolicLink(), false, `${p} must not be a symlink/junction`);
  }
  assert.equal(existsSync(join(agentsDir, 'local-only', 'SKILL.md')), true);
  assert.equal(lstatSync(join(agentsDir, 'foreign-link')).isSymbolicLink(), true);
  assert.equal(existsSync(appliedFile()), false);
  assert.equal(existsSync(repo), true);
  assert.equal(existsSync(configFile()), true);

  // 3. Repeat run via `unlink` alias is cleanly idempotent and preserves repo.
  const unlinkText = await runCli(['unlink']);
  assert.match(unlinkText, /Nothing to eject/i);
  assert.match(unlinkText, /Sync repository preserved/i);
  assert.equal(existsSync(repo), true);

  // 4. Re-sync scenario A: editing a restored skill protects local edits as a conflict instead of overwriting,
  // while unmodified restored skills are cleanly re-linked and v2-applied.json is rebuilt.
  writeFileSync(join(agentsDir, 'skill-two', 'SKILL.md'), '---\nname: skill-two\n---\n# User edited after eject\n', 'utf8');
  const syncRes = await runCliResult(['sync', '--no-adopt-new', '-j']);
  assert.equal(syncRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const syncPayload = JSON.parse(syncRes.text);
  assert.equal(syncPayload.ok, false);
  assert.equal(syncPayload.code, 'CONFLICTS_FOUND');
  assert.equal(lstatSync(join(agentsDir, 'skill-one')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(agentsDir, 'skill-two')).isSymbolicLink(), false);
  assert.match(readFileSync(join(agentsDir, 'skill-two', 'SKILL.md'), 'utf8'), /User edited after eject/);
  assert.equal(existsSync(appliedFile()), true);

  // 5. Re-sync scenario B: after restoring skill-two to match repo and ejecting again, sync re-links cleanly with exit 0.
  writeFileSync(join(agentsDir, 'skill-two', 'SKILL.md'), readFileSync(join(repo, 'skills', 'skill-two', 'SKILL.md'), 'utf8'), 'utf8');
  await runCli(['unlink']);
  assert.equal(existsSync(appliedFile()), false);
  const cleanSyncRes = await runCliResult(['sync', '--no-adopt-new', '-j']);
  assert.equal(cleanSyncRes.exitCode, EXIT_CODES.OK);
  assert.equal(lstatSync(join(agentsDir, 'skill-one')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(agentsDir, 'skill-two')).isSymbolicLink(), true);
  assert.equal(existsSync(appliedFile()), true);
});

test('P1-1: remove --keep-local preserves frontmatter secrets in secrets.env for global and project skills', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-keep-local-secrets-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const home = join(root, 'home');
  const projDir = join(root, 'SecretApp');
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(projDir, { recursive: true });
  withIsolatedEnv(t, { ...baseMachineEnv(home), AGEAR_SECRETS_FILE: secretsFile });

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  writeRepoSkill(
    repo,
    'keep-secret-global',
    '---\nname: keep-secret-global\nenv:\n  - KEEP_GLOBAL_TOKEN\n---\n# Keep Global\n',
  );
  writeRepoSkill(
    repo,
    'drop-secret-global',
    '---\nname: drop-secret-global\nenv:\n  - DROP_GLOBAL_TOKEN\n---\n# Drop Global\n',
  );
  writeSkill(
    join(repo, 'projects', 'SecretApp', 'skills'),
    'keep-secret-proj',
    '---\nname: keep-secret-proj\nenv:\n  - KEEP_PROJ_TOKEN\n---\n# Keep Proj\n',
  );
  await runCli(['project', 'bind', 'SecretApp', projDir]);
  await runCli(['apply']);

  writeFileSync(
    secretsFile,
    [
      'KEEP_GLOBAL_TOKEN=global-keep-val',
      'DROP_GLOBAL_TOKEN=global-drop-val',
      'KEEP_PROJ_TOKEN=proj-keep-val',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o600 },
  );

  // Global --keep-local retains its frontmatter secret in secrets.env.
  await runCli(['remove', 'keep-secret-global', '--keep-local'], { secretsFile });
  let envText = readFileSync(secretsFile, 'utf8');
  assert.match(envText, /^KEEP_GLOBAL_TOKEN=global-keep-val$/mu);
  assert.equal(existsSync(join(home, '.agents', 'skills', 'keep-secret-global', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'skills', 'keep-secret-global')), false);

  // Project skill --keep-local also retains its frontmatter secret in secrets.env.
  await runCli(['remove', 'project', 'SecretApp/keep-secret-proj', '--keep-local'], { secretsFile });
  envText = readFileSync(secretsFile, 'utf8');
  assert.match(envText, /^KEEP_PROJ_TOKEN=proj-keep-val$/mu);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'keep-secret-proj', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'SecretApp', 'skills', 'keep-secret-proj')), false);

  // Normal remove (without --keep-local) still cleans up orphan frontmatter secrets.
  await runCli(['remove', 'drop-secret-global'], { secretsFile });
  envText = readFileSync(secretsFile, 'utf8');
  assert.doesNotMatch(envText, /DROP_GLOBAL_TOKEN/u);
  assert.match(envText, /^(?:export\s+)?KEEP_GLOBAL_TOKEN='?global-keep-val'?$/mu);
  assert.match(envText, /^(?:export\s+)?KEEP_PROJ_TOKEN='?proj-keep-val'?$/mu);
});

test('P2-2: eject warns before deleting repoPath when recorded host extensions exist', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-eject-ext-warn-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const ledger = loadApplied();
  ledger.extensions = { omp: { 'demo-ext': { path: join(repo, 'extensions', 'omp', 'demo-ext') } } };
  saveApplied(ledger);

  const extOut = await runCli(['eject']);
  const extFlat = extOut.replace(/\n│\s+/gu, ' ');
  assert.doesNotMatch(extFlat, /rm -rf "/u);
  assert.match(extFlat, /Host extensions may still reference/u);
  assert.match(extFlat, /unregister them from your AI hosts before deleting/u);

  // Without recorded extensions, standard rm -rf guidance remains intact.
  await runCli(['apply']);
  const plainOut = await runCli(['eject']);
  const plainFlat = plainOut.replace(/\n│\s+/gu, ' ');
  assert.match(plainFlat, /To delete the preserved sync repository manually:\s+rm -rf "/u);
});
