import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { saveApplied } from '../src/core/config.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { MAX_SKILL_LOCK_BYTES } from '../src/core/upstream.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'agear-pr1-int-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withIsolatedEnv(t, overrides) {
  const keys = new Set([
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'NO_COLOR', 'FORCE_COLOR', 'AGEAR_NO_UPDATE_CHECK', 'CI',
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

function writeSkill(dir, id, description = 'A concise skill description.', body = '# Body\n') {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(
    join(dir, id, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${description}\n---\n${body}`,
    'utf8',
  );
}

function makeUpstreamRepo(root, name, skills) {
  const bare = join(root, `${name}.git`);
  const work = join(root, `${name}-work`);
  runGit(['init', '--bare', '-b', 'main', bare]);
  runGit(['clone', bare, work]);
  runGit(['config', 'user.name', 'author'], { cwd: work });
  runGit(['config', 'user.email', 'author@example.com'], { cwd: work });
  for (const [skillId, content] of Object.entries(skills)) {
    const dir = join(work, 'skills', skillId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), content, 'utf8');
  }
  runGit(['add', '-A'], { cwd: work });
  runGit(['commit', '-m', 'v1'], { cwd: work });
  runGit(['push', '-u', 'origin', 'main'], { cwd: work });
  return { bare, work };
}

test('uninitialized doctor writes zero files in empty HOME, scans all detected targets without symlink double count, estimates tokens, and fixes Remediation', t => {
  const root = makeTempDir(t, 'agear-doctor-uninit-');
  const installDir = join(root, 'pkg');
  const home = join(root, 'empty-home');
  mkdirSync(installDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  for (const rel of ['package.json', 'bin', 'src', 'skills']) {
    cpSync(join(ROOT, rel), join(installDir, rel), { recursive: true });
  }
  const binFile = join(installDir, 'bin', 'agear.mjs');

  // Scatter skills across ~/.agents/skills, ~/.claude/skills, ~/.cursor/skills
  // plus symlink ~/.copilot/skills -> ~/.agents/skills (must NOT double count!)
  writeSkill(join(home, '.agents', 'skills'), 'shared-skill', 'Shared across agents and claude.');
  writeSkill(join(home, '.claude', 'skills'), 'shared-skill', 'Shared across agents and claude.');
  writeSkill(join(home, '.claude', 'skills'), 'claude-only', 'Claude specific workflow.');
  writeSkill(join(home, '.cursor', 'skills'), 'cursor-only', 'Cursor specific workflow.');
  // Add 23 more skills so skill_count >= 25 triggers suggest_project_split
  for (let i = 1; i <= 23; i += 1) {
    const extraDesc = i === 1 ? 'Extra heavy skill '.repeat(20) : `Helper skill number ${i}.`;
    writeSkill(join(home, '.agents', 'skills'), `bulk-skill-${String(i).padStart(2, '0')}`, extraDesc);
  }
  mkdirSync(join(home, '.copilot'), { recursive: true });
  try {
    symlinkSync(join(home, '.agents', 'skills'), join(home, '.copilot', 'skills'));
  } catch {
    // Skip symlink setup on restricted environments.
  }

  const runSub = (cliArgs) => {
    const harness = [
      "Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });",
      `process.argv = [process.execPath, ${JSON.stringify(binFile)}, ...${JSON.stringify(cliArgs)}];`,
      `await import(${JSON.stringify(pathToFileURL(binFile).href)});`,
    ].join('\n');
    return spawnSync(process.execPath, ['--input-type=module', '-e', harness], {
      cwd: installDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
        OMP_BIN: '/nonexistent/omp',
        PI_BIN: '/nonexistent/pi',
        DSH_BIN: '/nonexistent/dsh',
        CODEX_BIN: '/nonexistent/codex',
        OPENCODE_BIN: '/nonexistent/opencode',
      },
    });
  };

  const jsonSub = runSub(['doctor', '--no-fetch', '-j']);
  assert.equal(jsonSub.status, 1);
  assert.equal(jsonSub.stderr, '');
  assert.equal(existsSync(join(home, '.config', 'agear')), false);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear')), false);

  const data = JSON.parse(jsonSub.stdout);
  assert.equal(data.skillInventory.initialized, false);
  assert.equal(data.skillInventory.unique_skills, 26);
  assert.equal(data.skillInventory.total_instances, 27);
  assert.equal(data.skillInventory.duplicate_instances, 1);
  assert.deepEqual(data.skillInventory.duplicate_skill_ids, ['shared-skill']);

  const scannedAliases = data.skillInventory.scanned_targets.map(st => st.alias);
  assert.ok(scannedAliases.includes('agents'));
  assert.ok(scannedAliases.includes('claude'));
  assert.ok(scannedAliases.includes('cursor'));
  // Ensure ~/.copilot/skills symlink pointing to ~/.agents/skills was deduplicated
  const agentsEntries = data.skillInventory.scanned_targets.filter(st => st.alias === 'agents' || st.alias === 'copilot');
  assert.equal(agentsEntries.length, 1);

  assert.equal(data.skillsTokenEstimate.scope, 'global-unique');
  assert.equal(data.skillsTokenEstimate.skill_count, 26);
  assert.equal(data.skillsTokenEstimate.suggest_project_split, true);
  assert.equal(data.skillsTokenEstimate.top_heavy_skills[0].id, 'bulk-skill-01');
  assert.deepEqual(data.shadowedGlobalSkills, []);

  // Remediation must ONLY guide `agear init <git-remote-url>` (never `agear sync` or `config set skillTargets`)
  const checksWithFix = data.checks.filter(c => c.status !== 'pass' && c.fix);
  assert.deepEqual(checksWithFix.map(c => c.id), ['workspace.init']);
  assert.equal(checksWithFix[0].fix, 'agear init <git-remote-url>');

  const textSub = runSub(['doctor', '--no-fetch']);
  assert.equal(textSub.status, 1);
  assert.equal(textSub.stderr, '');
  const plain = stripAnsi(textSub.stdout);
  assert.match(plain, /Global skills metadata: 26 unique \(~[\d,]+ tokens est\. per session\)/);
  assert.match(plain, /Top heavy skills: bulk-skill-01/);
  assert.match(plain, /Consider moving project-specific skills into bound projects with agear project add \. \/ agear project move/);
  assert.doesNotMatch(plain, /Remediation[\s\S]*agear sync/);
  assert.doesNotMatch(plain, /Remediation[\s\S]*agear config set skillTargets all-detected/);
  assert.equal(existsSync(join(home, '.config', 'agear')), false);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear')), false);
});

test('initialized doctor and status expose token estimates and shadowedGlobalSkills for bound projects only without altering exit code or next_actions', async t => {
  const root = makeTempDir(t, 'agear-shadowed-');
  const home = join(root, 'home');
  const boundApp = join(root, 'bound-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(boundApp, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  writeSkill(join(repo, 'skills'), 'same-skill', 'Global same skill.');
  writeSkill(join(repo, 'skills'), 'diff-skill', 'Global diff skill.');
  writeSkill(join(repo, 'skills'), 'unbound-only', 'Global unbound skill.');
  writeSkill(join(repo, 'projects', 'bound-app', 'skills'), 'same-skill', 'Global same skill.');
  writeSkill(join(repo, 'projects', 'bound-app', 'skills'), 'diff-skill', 'Project override diff skill.');
  writeSkill(join(repo, 'projects', 'unbound-proj', 'skills'), 'unbound-only', 'Unbound project copy.');

  await runCli(['project', 'bind', 'bound-app', boundApp]);
  await runCli(['sync']);

  const statusJsonRes = await runCliResult(['status', '--no-fetch', '-j'], { cwd: home });
  assert.equal(statusJsonRes.exitCode, EXIT_CODES.OK);
  const statusJson = JSON.parse(statusJsonRes.text);
  assert.equal(statusJson.skills_token_estimate.scope, 'global-unique');
  assert.equal(statusJson.skills_token_estimate.skill_count, 3);
  assert.deepEqual(statusJson.shadowed_global_skills, [
    {
      project: 'bound-app',
      id: 'diff-skill',
      project_repo_rel: 'projects/bound-app/skills/diff-skill',
      global_repo_rel: 'skills/diff-skill',
      content: 'diverged',
    },
    {
      project: 'bound-app',
      id: 'same-skill',
      project_repo_rel: 'projects/bound-app/skills/same-skill',
      global_repo_rel: 'skills/same-skill',
      content: 'identical',
    },
  ]);
  assert.deepEqual(statusJson.duplicateWorkspaceSkills, []);
  assert.ok(!(statusJson.next_actions ?? []).some(a => /remove/i.test(a.command)));

  const statusText = stripAnsi(await runCli(['status', '--no-fetch'], { cwd: home }));
  assert.match(statusText, /Global skills metadata: 3 unique \(~[\d,]+ tokens est\. per session\)/);
  assert.match(statusText, /Shadowed global skills \(2\): bound-app\/diff-skill, bound-app\/same-skill/);
  assert.match(statusText, /agear remove diff-skill/);

  const doctorJsonRes = await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: home });
  const doctorJson = JSON.parse(doctorJsonRes.text);
  assert.equal(doctorJson.skillInventory.initialized, true);
  assert.equal(doctorJson.skillInventory.unique_skills, 3);
  assert.equal(doctorJson.skillInventory.duplicate_instances, 0);
  assert.equal(doctorJson.skillsTokenEstimate.skill_count, 3);
  assert.deepEqual(doctorJson.shadowedGlobalSkills, statusJson.shadowed_global_skills);
  assert.deepEqual(doctorJson.duplicateWorkspaceSkills, []);
});

test('update and update --sync pre-harvest bound project edits, protect unsynced local changes with UPSTREAM_LOCAL_MODIFIED, block secrets with exit 3, and skip harvest in read-only mode', async t => {
  const root = makeTempDir(t, 'agear-update-harvest-');
  const home = join(root, 'home');
  const projA = join(root, 'proj-a');
  const projB = join(root, 'proj-b');
  mkdirSync(home, { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);
  const up = makeUpstreamRepo(root, 'shared-up', {
    'tool-a': '---\nname: tool-a\ndescription: v1\n---\n# tool-a v1\n',
    'tool-b': '---\nname: tool-b\ndescription: v1\n---\n# tool-b v1\n',
    'glob-1': '---\nname: glob-1\ndescription: v1\n---\n# glob-1 v1\n',
  });

  await runCli(['init', personalRemote, '--no-agear-skill']);
  await runCli(['project', 'bind', 'proj-a', projA]);
  await runCli(['project', 'bind', 'proj-b', projB]);
  await runCli(['add', up.bare, '--project', 'proj-a', '--name', 'tool-a', '--subpath', 'skills/tool-a']);
  await runCli(['add', up.bare, '--project', 'proj-b', '--name', 'tool-b', '--subpath', 'skills/tool-b']);
  await runCli(['add', up.bare, '--name', 'glob-1', '--subpath', 'skills/glob-1']);
  await runCli(['sync']);

  // Edit proj-a local copy WITHOUT running `agear sync`
  writeFileSync(join(projA, '.agents', 'skills', 'tool-a', 'SKILL.md'), '---\nname: tool-a\ndescription: local edit\n---\n# proj-a local customization\n');

  // Upstream releases v2 for all 3 skills
  writeFileSync(join(up.work, 'skills', 'tool-a', 'SKILL.md'), '---\nname: tool-a\ndescription: v2\n---\n# tool-a v2\n');
  writeFileSync(join(up.work, 'skills', 'tool-b', 'SKILL.md'), '---\nname: tool-b\ndescription: v2\n---\n# tool-b v2\n');
  writeFileSync(join(up.work, 'skills', 'glob-1', 'SKILL.md'), '---\nname: glob-1\ndescription: v2\n---\n# glob-1 v2\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'v2'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });

  // 1. `agear update --sync -j` pre-harvests proj-a, exits 2 with UPSTREAM_LOCAL_MODIFIED, protects proj-a, AND updates proj-b + glob-1!
  const updateRes = await runCliResult(['update', '--sync', '-j']);
  assert.equal(updateRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const payload = JSON.parse(updateRes.text);
  assert.equal(payload.code, 'UPSTREAM_LOCAL_MODIFIED');
  assert.deepEqual(payload.skippedModified.map(s => s.id), ['project/proj-a/tool-a']);
  assert.deepEqual(payload.updated.map(u => u.id).sort(), ['glob-1', 'project/proj-b/tool-b']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  assert.match(readFileSync(join(repo, 'projects', 'proj-a', 'skills', 'tool-a', 'SKILL.md'), 'utf8'), /proj-a local customization/);
  assert.match(readFileSync(join(projA, '.agents', 'skills', 'tool-a', 'SKILL.md'), 'utf8'), /proj-a local customization/);
  assert.match(readFileSync(join(repo, 'projects', 'proj-b', 'skills', 'tool-b', 'SKILL.md'), 'utf8'), /tool-b v2/);
  assert.match(readFileSync(join(projB, '.agents', 'skills', 'tool-b', 'SKILL.md'), 'utf8'), /tool-b v2/);
  assert.match(readFileSync(join(repo, 'skills', 'glob-1', 'SKILL.md'), 'utf8'), /glob-1 v2/);

  // 2. Bare `agear update` (without --sync) also pre-harvests and protects unsynced local edits
  writeFileSync(join(projB, '.agents', 'skills', 'tool-b', 'SKILL.md'), '---\nname: tool-b\ndescription: local edit b\n---\n# proj-b local v2 edit\n');
  writeFileSync(join(up.work, 'skills', 'tool-b', 'SKILL.md'), '---\nname: tool-b\ndescription: v3\n---\n# tool-b v3\n');
  writeFileSync(join(up.work, 'skills', 'glob-1', 'SKILL.md'), '---\nname: glob-1\ndescription: v3\n---\n# glob-1 v3\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'v3'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });

  const bareRes = await runCliResult(['update', '-j']);
  assert.equal(bareRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const bareJson = JSON.parse(bareRes.text);
  assert.equal(bareJson.code, 'UPSTREAM_LOCAL_MODIFIED');
  assert.ok(bareJson.skippedModified.some(s => s.id === 'project/proj-b/tool-b'));
  assert.ok(bareJson.updated.some(u => u.id === 'glob-1'));
  assert.match(readFileSync(join(repo, 'projects', 'proj-b', 'skills', 'tool-b', 'SKILL.md'), 'utf8'), /proj-b local v2 edit/);
  assert.match(readFileSync(join(repo, 'skills', 'glob-1', 'SKILL.md'), 'utf8'), /glob-1 v3/);

  // 3. SECRET_DETECTED (exit 3) blocks immediately before touching upstream or committing
  writeFileSync(
    join(projB, '.agents', 'skills', 'tool-b', 'SKILL.md'),
    `---\nname: tool-b\n---\nconst k = "AKIA${'B'.repeat(16)}";\n`,
  );
  await assert.rejects(
    () => runCliResult(['update', '--sync', '-j']),
    err => err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
  );
  assert.doesNotMatch(readFileSync(join(repo, 'projects', 'proj-b', 'skills', 'tool-b', 'SKILL.md'), 'utf8'), /AKIABBBB/);

  // 4. read-only mode skips pre-harvest
  await runCli(['config', 'set', 'syncMode', 'read-only']);
  const roRes = await runCliResult(['update', '-j']);
  assert.notEqual(roRes.exitCode, EXIT_CODES.SECRET_BLOCKED);
  assert.doesNotMatch(readFileSync(join(repo, 'projects', 'proj-b', 'skills', 'tool-b', 'SKILL.md'), 'utf8'), /AKIABBBB/);
});

test('project lockfile inheritance works via project add, sync auto-adopt, and upstream import-lock --project while ignoring missing or non-standard lockfiles', async t => {
  const root = makeTempDir(t, 'agear-proj-lock-');
  const home = join(root, 'home');
  const appDir = join(root, 'lock-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(appDir, '.git'), { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);
  const up = makeUpstreamRepo(root, 'proj-up', {
    'from-root-lock': '---\nname: from-root-lock\ndescription: v1\n---\n# root lock v1\n',
    'from-agents-lock': '---\nname: from-agents-lock\ndescription: v1\n---\n# agents lock v1\n',
    'from-adopt-lock': '---\nname: from-adopt-lock\ndescription: v1\n---\n# adopt lock v1\n',
    'from-cmd-lock': '---\nname: from-cmd-lock\ndescription: v1\n---\n# cmd lock v1\n',
  });

  await runCli(['init', personalRemote, '--no-agear-skill']);

  // Path A: project add (importProjectSkills) inherits from <projectRoot>/skills-lock.json (minimal entry without skillPath)
  // and <projectRoot>/.agents/.skill-lock.json; handwritten skill without lockfile entry is NOT guessed.
  writeSkill(join(appDir, '.agents', 'skills'), 'from-root-lock', 'v1');
  writeSkill(join(appDir, '.agents', 'skills'), 'from-agents-lock', 'v1');
  writeSkill(join(appDir, '.agents', 'skills'), 'handwritten-local', 'local only');
  writeFileSync(join(appDir, 'skills-lock.json'), JSON.stringify({
    version: 1,
    skills: {
      'from-root-lock': {
        source: 'org/proj-up',
        sourceType: 'github',
        sourceUrl: up.bare,
        computedHash: 'hash-root-1',
      },
    },
  }));
  writeFileSync(join(appDir, '.agents', '.skill-lock.json'), JSON.stringify({
    version: 3,
    skills: {
      'from-agents-lock': {
        source: 'org/proj-up',
        sourceType: 'github',
        sourceUrl: up.bare,
        skillPath: 'skills/from-agents-lock/SKILL.md',
        skillFolderHash: 'hash-agents-1',
      },
    },
  }));

  await runCli(['project', 'add', appDir]);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const readUpstreams = () => JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8')).skills;

  const afterAdd = readUpstreams();
  assert.equal(afterAdd['project/lock-app/from-root-lock'].project, 'lock-app');
  assert.equal(afterAdd['project/lock-app/from-root-lock'].skillId, 'from-root-lock');
  assert.equal(afterAdd['project/lock-app/from-root-lock'].url, up.bare);
  assert.equal(afterAdd['project/lock-app/from-root-lock'].ref, null);
  assert.equal(afterAdd['project/lock-app/from-root-lock'].commit, null);
  assert.ok(afterAdd['project/lock-app/from-root-lock'].treeHash);
  assert.equal(afterAdd['project/lock-app/from-agents-lock'].subpath, 'skills/from-agents-lock');
  assert.equal(afterAdd['project/lock-app/handwritten-local'], undefined);

  // Path B: sync auto-adopt (adoptNewSkills scope === 'project') inherits upstream from skills-lock.json
  writeSkill(join(appDir, '.agents', 'skills'), 'from-adopt-lock', 'v1');
  writeFileSync(join(appDir, 'skills-lock.json'), JSON.stringify({
    version: 1,
    skills: {
      'from-root-lock': {
        source: 'org/proj-up',
        sourceType: 'github',
        sourceUrl: up.bare,
        computedHash: 'hash-root-1',
      },
      'from-adopt-lock': {
        source: 'org/proj-up',
        sourceType: 'github',
        sourceUrl: up.bare,
        skillPath: 'skills/from-adopt-lock/SKILL.md',
        skillFolderHash: 'hash-adopt-1',
      },
    },
  }));
  const adoptSync = JSON.parse((await runCliResult(['sync', '-j'])).text);
  assert.ok(adoptSync.inherited_upstreams.some(u => u.id === 'project/lock-app/from-adopt-lock'));
  assert.equal(readUpstreams()['project/lock-app/from-adopt-lock'].project, 'lock-app');

  // Path C: `agear upstream import-lock --project lock-app` reads <projectRoot>/skills-lock.json automatically
  writeSkill(join(repo, 'projects', 'lock-app', 'skills'), 'from-cmd-lock', 'v1');
  await runCli(['apply']);
  writeFileSync(join(appDir, 'skills-lock.json'), JSON.stringify({
    version: 1,
    skills: {
      'from-cmd-lock': {
        source: 'org/proj-up',
        sourceType: 'github',
        sourceUrl: up.bare,
        skillPath: 'skills/from-cmd-lock/SKILL.md',
      },
    },
  }));
  const cmdLockRes = JSON.parse((await runCliResult(['upstream', 'import-lock', '--project', 'lock-app', '-j'])).text);
  assert.deepEqual(cmdLockRes.imported.map(i => i.id), ['project/lock-app/from-cmd-lock']);
  assert.equal(readUpstreams()['project/lock-app/from-cmd-lock'].skillId, 'from-cmd-lock');

  // Negative: non-standard lockfile (missing numeric version) is ignored during auto-import/adopt
  const nonStdDir = join(root, 'nonstd-app');
  mkdirSync(join(nonStdDir, '.git'), { recursive: true });
  writeSkill(join(nonStdDir, '.agents', 'skills'), 'custom-skill', 'v1');
  writeFileSync(join(nonStdDir, 'skills-lock.json'), JSON.stringify({
    skills: {
      'custom-skill': { source: 'org/proj-up', sourceType: 'github', sourceUrl: up.bare },
    },
  }));
  await runCli(['project', 'add', nonStdDir]);
  assert.equal(readUpstreams()['project/nonstd-app/custom-skill'], undefined);

  // Push upstream v2 and verify `agear update --sync` updates ALL 4 inherited project skills cleanly!
  // Wait: align repo skill contents to exact upstream v1 so treeHash matches upstream v1 (not modified locally).
  for (const id of ['from-root-lock', 'from-agents-lock', 'from-adopt-lock', 'from-cmd-lock']) {
    const srcContent = readFileSync(join(up.work, 'skills', id, 'SKILL.md'), 'utf8');
    writeFileSync(join(repo, 'projects', 'lock-app', 'skills', id, 'SKILL.md'), srcContent, 'utf8');
  }
  await runCli(['sync']);
  await runCli(['upstream', 'pin', 'from-root-lock', '--project', 'lock-app']);
  await runCli(['upstream', 'pin', 'from-agents-lock', '--project', 'lock-app']);
  await runCli(['upstream', 'pin', 'from-adopt-lock', '--project', 'lock-app']);
  await runCli(['upstream', 'pin', 'from-cmd-lock', '--project', 'lock-app']);

  for (const id of ['from-root-lock', 'from-agents-lock', 'from-adopt-lock', 'from-cmd-lock']) {
    writeFileSync(join(up.work, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: v2\n---\n# ${id} v2\n`, 'utf8');
  }
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'v2'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });

  const updateAll = await runCliResult(['update', '--sync', '-j']);
  assert.equal(updateAll.exitCode, EXIT_CODES.OK, updateAll.text);
  const updateJson = JSON.parse(updateAll.text);
  assert.deepEqual(
    updateJson.updated.map(u => u.id).sort(),
    [
      'project/lock-app/from-adopt-lock',
      'project/lock-app/from-agents-lock',
      'project/lock-app/from-cmd-lock',
      'project/lock-app/from-root-lock',
    ],
  );
  // Minimal root lockfile without skillPath should also have discovered and persisted its subpath
  assert.equal(readUpstreams()['project/lock-app/from-root-lock'].subpath, 'skills/from-root-lock');
  for (const id of ['from-root-lock', 'from-agents-lock', 'from-adopt-lock', 'from-cmd-lock']) {
    assert.match(readFileSync(join(appDir, '.agents', 'skills', id, 'SKILL.md'), 'utf8'), new RegExp(`${id} v2`));
  }
});

test('doctor normalizes Windows mode=copy managed copies, aligns transitional token count with unique_skills, and readStandardSkillLock guards size and symlinks', async t => {
  const root = makeTempDir(t, 'agear-pr1-review-fixes-');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  await runCli(['config', 'set', 'skillTargets', 'agents,claude']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // P1-1: Real (non-symlink) managed copy-mode directories matching ledger treeHash/target must NOT report duplicates
  const repoSkill = join(repo, 'skills', 'win-copy-skill');
  const agentsDir = join(home, '.agents', 'skills');
  const claudeDir = join(home, '.claude', 'skills');
  writeSkill(join(repo, 'skills'), 'win-copy-skill', 'Windows copy fallback skill.');
  writeSkill(agentsDir, 'win-copy-skill', 'Windows copy fallback skill.');
  writeSkill(claudeDir, 'win-copy-skill', 'Windows copy fallback skill.');
  const v1Hash = directoryHash(repoSkill);
  const repoSkillReal = realpathSync(repoSkill);
  saveApplied({
    version: 1,
    skills: {
      [agentsDir]: { 'win-copy-skill': { target: repoSkillReal, treeHash: v1Hash, mode: 'copy' } },
      [claudeDir]: { 'win-copy-skill': { target: repoSkillReal, treeHash: v1Hash, mode: 'copy' } },
    },
    extensions: {},
    projects: {},
    mcp: {},
  });

  const copyDoc = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: home })).text);
  assert.equal(copyDoc.skillInventory.unique_skills, 1);
  assert.equal(copyDoc.skillInventory.total_instances, 1);
  assert.equal(copyDoc.skillInventory.duplicate_instances, 0);
  assert.deepEqual(copyDoc.skillInventory.duplicate_skill_ids, []);

  // Even when repo updates ahead of local managed copy (needs-copy-update), matching recorded.treeHash keeps 0 duplicates
  writeSkill(join(repo, 'skills'), 'win-copy-skill', 'Windows copy fallback skill v2.');
  const copyPendingDoc = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: home })).text);
  assert.equal(copyPendingDoc.skillInventory.duplicate_instances, 0);
  assert.deepEqual(copyPendingDoc.skillInventory.duplicate_skill_ids, []);

  // Unmanaged real copy in an unrecorded target (~/.cursor/skills) IS still flagged as duplicate
  writeSkill(join(home, '.cursor', 'skills'), 'win-copy-skill', 'Unmanaged cursor copy.');
  const unmanagedDoc = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: home })).text);
  assert.equal(unmanagedDoc.skillInventory.duplicate_instances, 1);
  assert.deepEqual(unmanagedDoc.skillInventory.duplicate_skill_ids, ['win-copy-skill']);

  // P2-1: Pre-first-sync transitional state keeps unique_skills and skillsTokenEstimate.skill_count strictly equal
  writeSkill(agentsDir, 'unsynced-local', 'Not yet synced into repo.');
  const transDoc = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: home })).text);
  assert.equal(transDoc.skillInventory.unique_skills, 2);
  assert.equal(transDoc.skillsTokenEstimate.skill_count, 2);

  // P2-2: Oversized (> 2 MiB) and symlinked skills-lock.json are rejected safely
  const bigProj = join(root, 'big-lock-proj');
  mkdirSync(join(bigProj, '.git'), { recursive: true });
  writeSkill(join(bigProj, '.agents', 'skills'), 'big-lock-skill', 'desc');
  const bigLock = join(bigProj, 'skills-lock.json');
  writeFileSync(
    bigLock,
    JSON.stringify({
      version: 1,
      skills: {
        'big-lock-skill': {
          source: 'org/repo',
          sourceType: 'github',
          sourceUrl: 'https://github.com/org/repo.git',
          pad: 'x'.repeat(MAX_SKILL_LOCK_BYTES + 1024),
        },
      },
    }),
    'utf8',
  );
  await runCli(['project', 'add', bigProj]);
  const upstreamsPath = join(repo, 'upstreams.json');
  const upAfterBig = existsSync(upstreamsPath) ? JSON.parse(readFileSync(upstreamsPath, 'utf8')).skills : {};
  assert.equal(upAfterBig['project/big-lock-proj/big-lock-skill'], undefined);
  await assert.rejects(
    () => runCliResult(['upstream', 'import-lock', bigLock]),
    /Invalid skill lockfile format/,
  );

  const symProj = join(root, 'sym-lock-proj');
  mkdirSync(join(symProj, '.git'), { recursive: true });
  writeSkill(join(symProj, '.agents', 'skills'), 'sym-lock-skill', 'desc');
  const externalLock = join(root, 'external-lock.json');
  writeFileSync(
    externalLock,
    JSON.stringify({
      version: 1,
      skills: {
        'sym-lock-skill': {
          source: 'org/repo',
          sourceType: 'github',
          sourceUrl: 'https://github.com/org/repo.git',
        },
      },
    }),
    'utf8',
  );
  try {
    symlinkSync(externalLock, join(symProj, 'skills-lock.json'));
    await runCli(['project', 'add', symProj]);
    const upAfterSym = existsSync(upstreamsPath) ? JSON.parse(readFileSync(upstreamsPath, 'utf8')).skills : {};
    assert.equal(upAfterSym['project/sym-lock-proj/sym-lock-skill'], undefined);
  } catch {
    // Skip symlink assertion on restricted environments without symlink permission.
  }
});
