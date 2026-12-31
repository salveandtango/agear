import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadApplied, loadConfig, saveApplied, saveConfig, sourcesDir } from '../src/core/config.mjs';
import { planAdoption } from '../src/core/adopt.mjs';
import {
  canonicalSourceKey,
  computeSourceId,
  readProjectSourcePointer,
  readSourceManifest,
  removeGitInfoExclude,
  resolveGitExcludePath,
  sourceCacheDir,
  updateGitInfoExclude,
  writeSourceManifest,
} from '../src/core/sources.mjs';
import { runCliResult } from '../src/cli.mjs';
import { runApply } from '../src/commands/apply.mjs';
import { runDoctorAsync } from '../src/commands/doctor.mjs';
import { runEject } from '../src/commands/eject.mjs';
import { runList } from '../src/commands/list.mjs';
import { runJoin, runLeave, runProjectDetach } from '../src/commands/sources.mjs';
import { runStatus } from '../src/commands/status.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { runUpdateSkills } from '../src/commands/update.mjs';
import { auditLocalSkills } from '../src/hosts/skills.mjs';
import { auditProjectSkillsInDir, applyProjects } from '../src/hosts/projects.mjs';
import { buildDashboardMenuItems, buildDashboardState } from '../src/tui/dashboard.mjs';
import { getCompletions } from '../src/core/complete.mjs';

function makeEnv(root) {
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    GIT_AUTHOR_NAME: 'Agear Test',
    GIT_AUTHOR_EMAIL: 'test@agear.local',
    GIT_COMMITTER_NAME: 'Agear Test',
    GIT_COMMITTER_EMAIL: 'test@agear.local',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.autocrlf',
    GIT_CONFIG_VALUE_0: 'false',
    NO_COLOR: '1',
  };
}

function withEnv(env, fn) {
  const saved = {};
  const keys = [
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'AGEAR_REPO',
    'AGEAR_SKILLS_DIR',
    'AGEAR_CONFIG_DIR',
    'NO_COLOR',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_KEY_0',
    'GIT_CONFIG_VALUE_0',
  ];
  for (const k of keys) {
    saved[k] = process.env[k];
  }
  for (const k of ['AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_CONFIG_DIR']) {
    delete process.env[k];
  }
  Object.assign(process.env, env);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function git(args, cwd, env) {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeSkill(parentDir, id, body = 'Test skill instructions.') {
  const dir = join(parentDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: Skill ${id}\n---\n\n# ${id}\n\n${body}\n`,
    'utf8',
  );
  return dir;
}

function initBareAndRepo(root, env, name = 'personal') {
  const bare = join(root, `${name}-remote.git`);
  const work = join(root, `${name}-work`);
  git(['init', '--bare', '--initial-branch=main', bare], root, env);
  git(['init', '-b', 'main', work], root, env);
  git(['remote', 'add', 'origin', bare], work, env);
  writeFileSync(join(work, '.gitignore'), '.DS_Store\n', 'utf8');
  git(['add', '.'], work, env);
  git(['commit', '-m', 'init'], work, env);
  git(['push', '-u', 'origin', 'main'], work, env);
  return { bare, work };
}

test('computeSourceId normalizes shorthand, HTTPS, SSH, credentials & Windows reserved names', () => {
  const a = computeSourceId('acme/team-skills', 'main');
  const b = computeSourceId('https://github.com/acme/team-skills.git', 'main');
  const c = computeSourceId('https://ghp_secret@github.com/acme/team-skills.git', 'main');
  const d = computeSourceId('git@github.com:acme/team-skills.git', 'main');
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(c, d);
  assert.ok(a.length <= 52);
  assert.match(a, /^[a-z0-9._-]+--[0-9a-f]{10}$/);

  const otherBranch = computeSourceId('acme/team-skills', 'dev');
  assert.notEqual(a, otherBranch);

  const reserved = computeSourceId('con', 'main');
  assert.ok(reserved.startsWith('src-'), `Expected src- prefix for reserved name, got ${reserved}`);

  const keyHttps = canonicalSourceKey('https://token@github.com/Acme/Repo.git', 'main');
  const keySsh = canonicalSourceKey('git@github.com:acme/repo.git', 'main');
  assert.equal(keyHttps.canonicalKey, keySsh.canonicalKey);
});

test('updateGitInfoExclude & removeGitInfoExclude support normal repos, worktrees, and skip tracked paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'agear-exclude-'));
  const env = makeEnv(root);
  try {
    const repo = join(root, 'proj');
    mkdirSync(repo, { recursive: true });
    git(['init', '-b', 'main', repo], root, env);
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8');
    mkdirSync(join(repo, '.agents', 'skills', 'tracked-skill'), { recursive: true });
    writeFileSync(join(repo, '.agents', 'skills', 'tracked-skill', 'SKILL.md'), '# tracked\n', 'utf8');
    git(['add', '.'], repo, env);
    git(['commit', '-m', 'init'], repo, env);

    const r1 = updateGitInfoExclude(repo, {
      add: ['.agents/skills/team-lint', '.agents/skills/tracked-skill'],
      env,
    });
    assert.equal(r1.updated, true);
    assert.deepEqual(r1.trackedSkipped, ['.agents/skills/tracked-skill']);
    const excl = readFileSync(r1.excludePath, 'utf8');
    assert.match(excl, /\/\.agents\/skills\/team-lint\//);
    assert.doesNotMatch(excl, /tracked-skill/);
    assert.doesNotMatch(excl, /^\/\.agents\/$/m);

    // Worktree where `.git` is a file (`gitdir: ...`)
    const wt = join(root, 'proj-wt');
    git(['worktree', 'add', '-b', 'wt-branch', wt], repo, env);
    assert.ok(lstatSync(join(wt, '.git')).isFile());
    const wtExclPath = resolveGitExcludePath(wt, { env });
    assert.ok(wtExclPath && wtExclPath.includes('exclude'));
    const r2 = updateGitInfoExclude(wt, { add: ['.agents/skills/wt-lint'], env });
    assert.equal(r2.updated, true);
    assert.match(readFileSync(r2.excludePath, 'utf8'), /\/\.agents\/skills\/wt-lint\//);

    removeGitInfoExclude(wt, { paths: ['.agents/skills/wt-lint'], env });
    assert.doesNotMatch(readFileSync(r2.excludePath, 'utf8'), /wt-lint/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Machine A project detach: secret block exit 3, failed-push rollback, and success with pointer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agear-detach-'));
  const env = makeEnv(root);
  try {
    await withEnv(env, async () => {
      const { work: personalRepo } = initBareAndRepo(root, env, 'personal');
      const extBare = join(root, 'ext-proj.git');
      git(['init', '--bare', '--initial-branch=main', extBare], root, env);

      const projDir = join(env.HOME, 'MyApp');
      writeSkill(join(personalRepo, 'projects', 'MyApp', 'skills'), 'app-lint', 'Lint rules.');
      writeSkill(join(projDir, '.agents', 'skills'), 'app-lint', 'Lint rules.');
      git(['add', '.'], personalRepo, env);
      git(['commit', '-m', 'add MyApp'], personalRepo, env);
      git(['push'], personalRepo, env);

      saveConfig({
        version: 2,
        repoPath: personalRepo,
        remote: 'origin',
        branch: 'main',
        skillTargets: [join(env.HOME, '.agents', 'skills')],
        projects: { MyApp: projDir },
      });

      // 1. Secret block exits 3 before touching remote
      writeFileSync(
        join(personalRepo, 'projects', 'MyApp', 'skills', 'app-lint', 'leak.env'),
        'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop1234567890\n',
        'utf8',
      );
      await assert.rejects(
        () => runProjectDetach(['MyApp', extBare], { env }),
        err => err.code === 'SECRET_DETECTED' && err.exitCode === 3,
      );
      rmSync(join(personalRepo, 'projects', 'MyApp', 'skills', 'app-lint', 'leak.env'));

      // 2. Failed push rolls back cache cleanly with 0 changes to personal repo or ledger
      const badRemote = join(root, 'does-not-exist-remote.git');
      await assert.rejects(
        () => runProjectDetach(['MyApp', badRemote], { env }),
        err => err.code === 'EXTERNAL_PUSH_FAILED' && err.exitCode === 2,
      );
      assert.ok(existsSync(join(personalRepo, 'projects', 'MyApp', 'skills', 'app-lint', 'SKILL.md')));
      assert.equal(readProjectSourcePointer(personalRepo, 'MyApp'), null);
      assert.equal(Object.keys(loadConfig().sources).length, 0);

      // 3. Successful detach pushes external repo FIRST, writes pointer, migrates config & ledger
      const res = await runProjectDetach(['MyApp', extBare], { env });
      assert.equal(res.exitCode, 0);
      assert.ok(!existsSync(join(personalRepo, 'projects', 'MyApp', 'skills')));
      const ptr = readProjectSourcePointer(personalRepo, 'MyApp');
      assert.ok(ptr);
      assert.equal(ptr.repo, extBare);
      assert.equal(ptr.mode, 'read-write');

      const cache = sourceCacheDir(res.sourceId);
      const manifest = readSourceManifest(cache);
      assert.equal(manifest.kind, 'project');
      assert.equal(manifest.name, 'MyApp');
      assert.deepEqual(manifest.skills, ['app-lint']);

      const cfgAfter = loadConfig();
      assert.equal(cfgAfter.projects.MyApp, undefined);
      assert.equal(cfgAfter.sources[res.sourceId].origin, 'detached-project');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Machine B auto-switch on sync preserves unpushed dirty draft and handles unreachable source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agear-mb-'));
  const envA = makeEnv(join(root, 'a'));
  const envB = makeEnv(join(root, 'b'));
  try {
    const { bare: personalBare, work: repoA } = initBareAndRepo(root, envA, 'personal');
    const extBare = join(root, 'ext-team.git');
    git(['init', '--bare', '--initial-branch=main', extBare], root, envA);

    // Seed embedded project on Machine A and push
    writeSkill(join(repoA, 'projects', 'TeamApp', 'skills'), 'team-lint', 'v1');
    git(['add', '.'], repoA, envA);
    git(['commit', '-m', 'seed TeamApp'], repoA, envA);
    git(['push'], repoA, envA);

    // Clone Machine B BEFORE detach
    const repoB = join(root, 'repo-b');
    git(['clone', personalBare, repoB], root, envB);
    const projDirB = join(envB.HOME, 'TeamApp');
    writeSkill(join(projDirB, '.agents', 'skills'), 'team-lint', 'v1');

    // Apply on Machine B to establish baseline hash in ledger
    await withEnv(envB, async () => {
      saveConfig({
        version: 2,
        repoPath: repoB,
        remote: 'origin',
        branch: 'main',
        skillTargets: [join(envB.HOME, '.agents', 'skills')],
        projects: { TeamApp: projDirB },
      });
      await runApply({ adopt: true, env: envB });
      // Now make an unpushed dirty draft edit on Machine B!
      writeFileSync(
        join(projDirB, '.agents', 'skills', 'team-lint', 'SKILL.md'),
        '---\nname: team-lint\ndescription: Skill team-lint\n---\n\n# team-lint\n\nv1 + Machine B draft\n',
        'utf8',
      );
    });

    // Machine A detaches TeamApp -> writes source.json & pushes to personal + external remotes
    await withEnv(envA, async () => {
      const projDirA = join(envA.HOME, 'TeamApp');
      writeSkill(join(projDirA, '.agents', 'skills'), 'team-lint', 'v1');
      saveConfig({
        version: 2,
        repoPath: repoA,
        remote: 'origin',
        branch: 'main',
        skillTargets: [join(envA.HOME, '.agents', 'skills')],
        projects: { TeamApp: projDirA },
      });
      const dRes = await runProjectDetach(['TeamApp', extBare], { env: envA });
      assert.equal(dRes.exitCode, 0);
    });

    // Machine B runs `agear sync` -> auto-switches to external source & preserves/harvests dirty draft!
    await withEnv(envB, async () => {
      const syncRes = await runSync({ env: envB });
      assert.equal(syncRes.exitCode, 0, syncRes.text);
      const localContent = readFileSync(join(projDirB, '.agents', 'skills', 'team-lint', 'SKILL.md'), 'utf8');
      assert.match(localContent, /Machine B draft/);

      const cfgB = loadConfig();
      assert.equal(cfgB.projects.TeamApp, undefined);
      const srcIds = Object.keys(cfgB.sources);
      assert.equal(srcIds.length, 1);
      // Verify draft was harvested into external repo cache too
      const extContent = readFileSync(join(sourceCacheDir(srcIds[0]), 'skills', 'team-lint', 'SKILL.md'), 'utf8');
      assert.match(extContent, /Machine B draft/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--no-pointer anti-wipe guard keeps local project files untouched when project disappears from repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'agear-nowipe-'));
  const env = makeEnv(root);
  try {
    const { work: repo } = initBareAndRepo(root, env, 'personal');
    const projDir = join(root, 'MyProj');
    const skillDir = writeSkill(join(projDir, '.agents', 'skills'), 'keep-me', 'Do not wipe!');
    const cfg = {
      version: 2,
      repoPath: repo,
      skillTargets: [join(env.HOME, '.agents', 'skills')],
      projects: { MyProj: projDir },
    };
    const ledger = {
      version: 1,
      skills: {},
      extensions: {},
      mcp: {},
      sources: {},
      projects: {
        MyProj: {
          skills: {
            [`${join(projDir, '.agents', 'skills')}:keep-me`]: {
              target: join(repo, 'projects', 'MyProj', 'skills', 'keep-me'),
              hash: 'abc',
              mode: 'copy',
            },
          },
          ompExtensions: {},
          files: {},
        },
      },
    };
    const res = applyProjects(repo, cfg, ledger, { prune: true });
    assert.ok(existsSync(join(skillDir, 'SKILL.md')));
    assert.ok(res.actions.some(a => a.hint && a.hint.includes('agear join')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pure consumer mode (no init): join, status, list, doctor, update, tombstone cleanup, eject, leave & 4-layer isolation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agear-consumer-'));
  const env = makeEnv(root);
  try {
    // Prepare external team repo with manifest & 2 skills
    const { bare: teamBare, work: teamWork } = initBareAndRepo(root, env, 'team');
    writeSkill(join(teamWork, 'skills'), 'team-alpha', 'Alpha v1');
    writeSkill(join(teamWork, 'skills'), 'team-beta', 'Beta v1');
    writeSourceManifest(teamWork, { kind: 'share', name: 'team-pack', skills: ['team-alpha', 'team-beta'], deprecated: {} });
    git(['add', '.'], teamWork, env);
    git(['commit', '-m', 'seed team skills'], teamWork, env);
    git(['push'], teamWork, env);

    await withEnv(env, async () => {
      // Join WITHOUT ever running `agear init`
      const joinRes = await runJoin([teamBare], { env });
      assert.equal(joinRes.exitCode, 0);
      assert.equal(joinRes.mode, 'read-only');
      assert.deepEqual(joinRes.skills, ['team-alpha', 'team-beta']);

      const targetSkillDir = join(env.HOME, '.agents', 'skills');
      assert.ok(existsSync(join(targetSkillDir, 'team-alpha', 'SKILL.md')));
      assert.ok(existsSync(join(targetSkillDir, 'team-beta', 'SKILL.md')));

      // status / list / doctor work in consumer mode (exit 0)
      const st = await runStatus({ noFetch: true, json: true, env });
      assert.equal(st.exitCode, 0);
      assert.equal(st.consumer_mode, true);

      const ls = runList([], { json: true, env });
      assert.equal(ls.exitCode, 0);
      assert.equal(ls.consumer_mode, true);

      const doc = await runDoctorAsync({ noFetch: true, json: true, env });
      const initCheck = doc.checks.find(c => c.id === 'workspace.init');
      assert.equal(initCheck.status, 'pass');
      assert.match(initCheck.detail, /Consumer mode: 1 joined source/);

      // 4-layer read-only isolation: auditLocalSkills & planAdoption NEVER pick up external skills
      const fakePersonal = join(root, 'fake-personal');
      mkdirSync(join(fakePersonal, 'skills'), { recursive: true });
      const cfg = loadConfig();
      const ledger = loadApplied();
      const audit = auditLocalSkills(fakePersonal, [targetSkillDir], { externalSources: ledger.sources });
      assert.equal(audit.untrackedSkills.length, 0);
      const adopt = planAdoption(fakePersonal, cfg, { ledger });
      assert.equal(adopt.global.length, 0);

      // Tombstone cleanup: deprecate team-beta upstream -> `agear update` removes unmodified link
      writeSourceManifest(teamWork, {
        kind: 'share',
        name: 'team-pack',
        skills: ['team-alpha'],
        deprecated: {
          'team-beta': { deprecatedAt: '2026-12-31T00:00:00Z', reason: 'Retired' },
        },
      });
      git(['add', '.'], teamWork, env);
      git(['commit', '-m', 'deprecate team-beta'], teamWork, env);
      git(['push'], teamWork, env);

      const up = await runUpdateSkills([], { env });
      assert.equal(up.exitCode, 0);
      assert.ok(existsSync(join(targetSkillDir, 'team-alpha', 'SKILL.md')));
      assert.ok(!existsSync(join(targetSkillDir, 'team-beta')));

      // Leave removes remaining unmodified projection
      const lv = runLeave([joinRes.sourceId], { env });
      assert.equal(lv.exitCode, 0);
      assert.ok(!existsSync(join(targetSkillDir, 'team-alpha')));
      assert.equal(Object.keys(loadConfig().sources).length, 0);

      // Re-join and verify eject restores copies & clears ledger
      await runJoin([teamBare], { env });
      const ej = runEject({ restoreCopies: true, env });
      assert.equal(ej.exitCode, 0);
      assert.ok(lstatSync(join(targetSkillDir, 'team-alpha')).isDirectory());
      assert.ok(!lstatSync(join(targetSkillDir, 'team-alpha')).isSymbolicLink());
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TUI initialized Home keeps <= 10 rows / 0 scroll and First-Run Home offers Join option', () => {
  const uninitState = {
    initialized: false,
    cfg: { repoPath: '/tmp/none', sources: {} },
    counts: { detectedHostsCount: 1, scatteredLocalSkills: 0, duplicateSets: 0, estimatedTokens: 0 },
  };
  const firstRunItems = buildDashboardMenuItems(uninitState);
  assert.ok(firstRunItems.some(i => i.value === 'join'));

  const initState = {
    initialized: true,
    cfg: { repoPath: '/tmp/r', syncMode: 'read-write', sources: {} },
    remoteUrl: null,
    branch: 'main',
    merging: false,
    conflicts: [],
    localDirty: [],
    localUnits: [],
    syncCounts: { ahead: 0, behind: 0 },
    audit: { invalidEntries: [] },
    onboarding: { unenabledTargets: [], unboundProjects: [], missingEnvProfiles: [] },
    danglingEnvProfiles: [],
    counts: {
      totalSkills: 1, syncedSkills: 1, pendingSkills: 0, adoptableSkills: 0, legacySkills: 0, skillConflicts: 0,
      hostCount: 1, hostPending: 0, hostConflicts: 0, boundProjects: 0, totalProjectSkills: 0,
      projectPending: 0, projectAdoptable: 0, projectLocalModified: 0, projectConflicts: 0,
      projectUntrackedSkills: 0, projectInvalidEntries: 0, mcpServers: 0, mcpMissingEnv: 0,
      mcpConflicts: 0, mcpPending: 0, estimatedTokens: 100, adoptNew: 0, locallyDeleted: 0,
      upstreamUpdates: 0, behind: 0, danglingEnvProfiles: 0,
    },
    hasPendingSync: false,
    hasPendingApply: false,
    hasAdoptOrLegacy: false,
    totalConflicts: 0,
  };
  const homeSelectable = buildDashboardMenuItems(initState).filter(i => !i.separator);
  assert.ok(homeSelectable.length <= 10, `Expected <= 10 Home rows, got ${homeSelectable.length}`);
});

test('completion includes join, leave, and project detach + sandbox detach-join --setup-only succeeds', () => {
  const top = getCompletions({ shell: 'zsh', cword: 1, words: ['agear', ''] }).map(i => i.value);
  assert.ok(top.includes('join'));
  assert.ok(top.includes('leave'));
  const projSubs = getCompletions({ shell: 'zsh', cword: 2, words: ['agear', 'project', ''] }).map(i => i.value);
  assert.ok(projSubs.includes('detach'));

  const out = execFileSync(
    process.execPath,
    [resolve('scripts/demo-v030-sandbox.mjs'), 'detach-join', '--setup-only'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.scenario, 'detach-join');
  assert.ok(existsSync(parsed.sandboxRoot));
  rmSync(parsed.sandboxRoot, { recursive: true, force: true });
});
