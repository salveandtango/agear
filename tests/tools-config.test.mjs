import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { inferSelectedAiTools, knownAiTools, loadApplied, loadConfig, saveConfig } from '../src/core/config.mjs';
import { createDirectoryLink } from '../src/hosts/links.mjs';
import { effectiveProjectSkillTargetRels, knownProjectSkillTargets } from '../src/hosts/projects.mjs';
import { applySkills, inspectSkills } from '../src/hosts/skills.mjs';

function createFixtureDirLink(target, linkPath) {
  if (process.platform === 'win32') {
    symlinkSync(resolve(target), linkPath, 'junction');
  } else {
    symlinkSync(target, linkPath);
  }
}

function setupEnv(t, prefix = 'agear-tools-test-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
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
    AGEAR_REPO: process.env.AGEAR_REPO,
    AGEAR_SKILLS_DIR: process.env.AGEAR_SKILLS_DIR,
    AGEAR_SECRETS_FILE: process.env.AGEAR_SECRETS_FILE,
    OMP_BIN: process.env.OMP_BIN,
    PI_BIN: process.env.PI_BIN,
    DSH_BIN: process.env.DSH_BIN,
    CODEX_BIN: process.env.CODEX_BIN,
    OPENCODE_BIN: process.env.OPENCODE_BIN,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  process.env.OMP_BIN = '/nonexistent/omp';
  process.env.PI_BIN = '/nonexistent/pi';
  process.env.DSH_BIN = '/nonexistent/dsh';
  process.env.CODEX_BIN = '/nonexistent/codex';
  process.env.OPENCODE_BIN = '/nonexistent/opencode';
  delete process.env.AGEAR_REPO;
  delete process.env.AGEAR_SKILLS_DIR;
  delete process.env.AGEAR_SECRETS_FILE;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return { root, home, xdgConfig, repo: join(xdgState, 'agear', 'repo') };
}

test('selecting AI tools once derives global skill dirs, extension hosts, and project skill subdirs', async t => {
  const { root, home, xdgConfig, repo } = setupEnv(t);
  await runCli(['init']);

  // Help guide shows unified AI tools
  const guide = await runCli(['config', 'set', 'tools', '-h']);
  assert.match(guide, /Claude Code/);
  assert.match(guide, /Cursor/);
  assert.match(guide, /OpenCode/);

  // Pick claude, cursor, opencode, codex in one command
  const setOut = await runCli(['config', 'set', 'tools', 'claude,cursor,opencode,codex']);
  assert.match(setOut, /Saved tools/);

  const cfg = loadConfig();
  assert.deepEqual(cfg.tools, ['claude', 'cursor', 'opencode', 'codex']);
  assert.ok(cfg.skillTargets.includes(join(home, '.claude', 'skills')));
  assert.ok(cfg.skillTargets.includes(join(home, '.cursor', 'skills')));
  assert.ok(cfg.skillTargets.includes(join(xdgConfig, 'opencode', 'skills')));
  assert.ok(cfg.skillTargets.includes(join(home, '.agents', 'skills')));
  assert.deepEqual(cfg.hosts, ['opencode', 'codex']);

  // Incremental +omp / -cursor
  await runCli(['config', 'set', 'tools', '+omp,-cursor']);
  const cfg2 = loadConfig();
  assert.ok(cfg2.tools.includes('omp'));
  assert.ok(!cfg2.tools.includes('cursor'));
  assert.ok(cfg2.hosts.includes('omp'));
  assert.ok(!cfg2.skillTargets.includes(join(home, '.cursor', 'skills')));

  // Re-enable cursor and verify project auto-derives .agents/skills, .claude/skills, .opencode/skills, .cursor/skills
  await runCli(['config', 'set', 'tools', 'claude,cursor,opencode,codex']);
  const projDir = join(root, 'demo-app');
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(repo, 'projects', 'demo-app', 'skills', 's1'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'demo-app', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\n# S1\n');
  await runCli(['project', 'bind', 'demo-app', projDir]);
  await runCli(['apply']);

  assert.ok(existsSync(join(projDir, '.agents', 'skills', 's1', 'SKILL.md')));
  assert.ok(existsSync(join(projDir, '.claude', 'skills', 's1', 'SKILL.md')));
  assert.ok(existsSync(join(projDir, '.opencode', 'skills', 's1', 'SKILL.md')));
  assert.ok(existsSync(join(projDir, '.cursor', 'skills', 's1', 'SKILL.md')));

  // Global skill also links to all derived AI tool dirs
  mkdirSync(join(repo, 'skills', 'g1'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'g1', 'SKILL.md'), '---\nname: g1\n---\n# G1\n');
  await runCli(['apply']);
  assert.ok(lstatSync(join(home, '.claude', 'skills', 'g1')).isSymbolicLink());
  assert.ok(lstatSync(join(home, '.cursor', 'skills', 'g1')).isSymbolicLink());
  assert.ok(lstatSync(join(xdgConfig, 'opencode', 'skills', 'g1')).isSymbolicLink());
  assert.ok(lstatSync(join(home, '.agents', 'skills', 'g1')).isSymbolicLink());
});

test('knownAiTools does not falsely mark pi or dsh-tui as detected just because ~/.agents/skills exists', async t => {
  const { home } = setupEnv(t, 'agear-tools-detect-');
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(home, '.omp'), { recursive: true });

  const out = await runCli(['config', 'set', 'tools', '-h']);
  // omp has ~/.omp so it IS detected; pi & dsh-tui only share ~/.agents/skills and have no root/CLI -> NOT detected
  assert.match(out, /omp\s+.*\[detected/);
  assert.doesNotMatch(out, /\bpi\s+.*\[detected/);
  assert.doesNotMatch(out, /dsh-tui\s+.*\[detected/);
});

test('Batch-1 tools (cline, copilot, roo, codebuddy) resolve aliases, help text, and skillTargets cleanly', async t => {
  const { home } = setupEnv(t, 'agear-wave3a-resolve-');
  await runCli(['init']);

  const guide = await runCli(['config', 'set', 'tools', '-h']);
  assert.match(guide, /Cline/);
  assert.match(guide, /GitHub Copilot/);
  assert.match(guide, /Roo Code/);
  assert.match(guide, /CodeBuddy/);
  assert.match(guide, /also read ~\/\.agents\/skills/);
  assert.doesNotMatch(guide, /WorkBuddy/i);
  assert.doesNotMatch(guide, /Windsurf/i);

  const skillGuide = await runCli(['config', 'set', 'skillTargets', '-h']);
  assert.match(skillGuide, /\bcline\b/);
  assert.match(skillGuide, /\bcopilot\b/);
  assert.match(skillGuide, /\broo\b/);
  assert.match(skillGuide, /\bcodebuddy\b/);
  assert.match(skillGuide, /Rules\/Workflows are outside skillTargets/);

  await runCli(['config', 'set', 'tools', 'cline,copilot,roo,codebuddy']);
  const cfg = loadConfig();
  assert.deepEqual(cfg.tools, ['cline', 'copilot', 'roo', 'codebuddy']);
  assert.deepEqual(cfg.hosts, []);
  assert.deepEqual(cfg.skillTargets, [
    join(home, '.cline', 'skills'),
    join(home, '.copilot', 'skills'),
    join(home, '.roo', 'skills'),
    join(home, '.codebuddy', 'skills'),
  ]);
  assert.deepEqual(inferSelectedAiTools(cfg), ['cline', 'copilot', 'roo', 'codebuddy']);

  await runCli(['config', 'set', 'tools', 'github-copilot,roo-code,code-buddy']);
  const aliased = loadConfig();
  assert.deepEqual(aliased.tools, ['copilot', 'roo', 'codebuddy']);
  assert.deepEqual(aliased.hosts, []);
  assert.deepEqual(inferSelectedAiTools(aliased), ['copilot', 'roo', 'codebuddy']);

  await runCli(['config', 'set', 'skillTargets', 'default']);
  await runCli(['config', 'set', 'skillTargets', '+cline,+copilot,+roo,+codebuddy']);
  assert.deepEqual(loadConfig().skillTargets, [
    join(home, '.agents', 'skills'),
    join(home, '.cline', 'skills'),
    join(home, '.copilot', 'skills'),
    join(home, '.roo', 'skills'),
    join(home, '.codebuddy', 'skills'),
  ]);

  await runCli(['config', 'set', 'skillTargets', '--', '-copilot']);
  assert.deepEqual(loadConfig().skillTargets, [
    join(home, '.agents', 'skills'),
    join(home, '.cline', 'skills'),
    join(home, '.roo', 'skills'),
    join(home, '.codebuddy', 'skills'),
  ]);
});

test('Batch-1 detectRoots avoid false positives (especially .github/ without .github/skills) and keep Roo rules/mode dirs out of scope', async t => {
  const { root, home, repo } = setupEnv(t, 'agear-wave3a-detect-');
  const agentsSkills = join(home, '.agents', 'skills');
  mkdirSync(agentsSkills, { recursive: true });

  // Project with ordinary .github/workflows/ and PR template (NO .github/skills)
  const projDir = join(root, 'ordinary-repo');
  mkdirSync(join(projDir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(projDir, '.github', 'workflows', 'ci.yml'), 'name: CI\n');
  writeFileSync(join(projDir, '.github', 'PULL_REQUEST_TEMPLATE.md'), '# PR\n');

  const batchIds = ['cline', 'copilot', 'roo', 'codebuddy'];
  const cleanCatalog = knownAiTools();
  for (const id of batchIds) {
    assert.equal(cleanCatalog.find(tool => tool.id === id).detected, false, `${id} must not be detected from ~/.agents/skills alone`);
  }
  const cleanGuide = await runCli(['config', 'set', 'tools', '-h']);
  for (const id of batchIds) {
    assert.doesNotMatch(cleanGuide, new RegExp(`\\b${id}\\s+.*\\[detected`));
  }

  const cleanProjPresets = knownProjectSkillTargets(projDir, []);
  for (const id of batchIds) {
    assert.equal(cleanProjPresets.find(p => p.alias === id).detected, false, `project preset ${id} must not match ordinary .github/`);
  }
  assert.deepEqual(effectiveProjectSkillTargetRels(projDir, []).rels, ['.agents/skills']);

  // Verify each dedicated home root detects ONLY that tool among Batch-1 tools
  const rootMap = {
    cline: '.cline',
    copilot: '.copilot',
    roo: '.roo',
    codebuddy: '.codebuddy',
  };
  for (const id of batchIds) {
    const toolRoot = join(home, rootMap[id]);
    mkdirSync(toolRoot, { recursive: true });
    const detectedBatch = knownAiTools().filter(tool => batchIds.includes(tool.id) && tool.detected).map(tool => tool.id);
    assert.deepEqual(detectedBatch, [id], `${toolRoot} must detect only ${id}`);
    rmSync(toolRoot, { recursive: true, force: true });
  }

  // Roo rules & mode-specific skill dirs must never be adopted, projected into, or modified
  mkdirSync(join(home, '.roo', 'rules'), { recursive: true });
  writeFileSync(join(home, '.roo', 'rules', 'global.md'), 'keep-global-rule\n');
  mkdirSync(join(home, '.roo', 'skills-code', 'mode-skill'), { recursive: true });
  writeFileSync(join(home, '.roo', 'skills-code', 'mode-skill', 'SKILL.md'), '---\nname: mode-skill\n---\n# Mode\n');

  mkdirSync(join(projDir, '.roo', 'rules'), { recursive: true });
  writeFileSync(join(projDir, '.roo', 'rules', 'proj.md'), 'keep-project-rule\n');
  mkdirSync(join(projDir, '.roo', 'skills-code', 'proj-mode-skill'), { recursive: true });
  writeFileSync(join(projDir, '.roo', 'skills-code', 'proj-mode-skill', 'SKILL.md'), '---\nname: proj-mode-skill\n---\n# Proj Mode\n');

  await runCli(['init']);
  await runCli(['config', 'set', 'tools', 'roo']);
  await runCli(['project', 'bind', 'ordinary-repo', projDir]);
  mkdirSync(join(repo, 'skills', 'shared-s'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'shared-s', 'SKILL.md'), '---\nname: shared-s\n---\n# Shared\n');
  mkdirSync(join(repo, 'projects', 'ordinary-repo', 'skills', 'proj-s'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'ordinary-repo', 'skills', 'proj-s', 'SKILL.md'), '---\nname: proj-s\n---\n# Proj\n');
  await runCli(['sync']);

  assert.ok(lstatSync(join(home, '.roo', 'skills', 'shared-s')).isSymbolicLink());
  assert.ok(existsSync(join(projDir, '.roo', 'skills', 'proj-s', 'SKILL.md')));
  assert.equal(existsSync(join(repo, 'skills', 'mode-skill')), false);
  assert.equal(existsSync(join(repo, 'projects', 'ordinary-repo', 'skills', 'proj-mode-skill')), false);
  assert.equal(existsSync(join(home, '.roo', 'skills-code', 'shared-s')), false);
  assert.equal(existsSync(join(projDir, '.roo', 'skills-code', 'proj-s')), false);
  assert.equal(readFileSync(join(home, '.roo', 'rules', 'global.md'), 'utf8'), 'keep-global-rule\n');
  assert.equal(readFileSync(join(projDir, '.roo', 'rules', 'proj.md'), 'utf8'), 'keep-project-rule\n');
});

test('Batch-1 global and project projections sync cleanly and deduplicate symlinked copilot/roo targets with ~/.agents/skills', async t => {
  const { root, home, repo } = setupEnv(t, 'agear-wave3a-coexist-');
  await runCli(['init']);
  await runCli(['config', 'set', 'tools', 'codex,cline,copilot,roo,codebuddy']);

  const projDir = join(root, 'multi-ide-app');
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(repo, 'skills', 'g1'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'g1', 'SKILL.md'), '---\nname: g1\n---\n# G1\n');
  mkdirSync(join(repo, 'projects', 'multi-ide-app', 'skills', 'p1'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'multi-ide-app', 'skills', 'p1', 'SKILL.md'), '---\nname: p1\n---\n# P1\n');
  await runCli(['project', 'bind', 'multi-ide-app', projDir]);
  await runCli(['sync']);

  for (const rel of ['.agents/skills', '.cline/skills', '.copilot/skills', '.roo/skills', '.codebuddy/skills']) {
    assert.ok(lstatSync(join(home, rel, 'g1')).isSymbolicLink(), `global link missing for ${rel}`);
  }
  for (const rel of ['.agents/skills', '.cline/skills', '.github/skills', '.roo/skills', '.codebuddy/skills']) {
    assert.ok(existsSync(join(projDir, rel, 'p1', 'SKILL.md')), `project skill missing for ${rel}`);
  }

  const doc = JSON.parse(await runCli(['doctor', '--no-fetch', '--json']));
  assert.equal(doc.ok, true);
  assert.equal(doc.checks.find(c => c.id === 'skills.targets').status, 'pass');
  assert.equal(doc.checks.find(c => c.id === 'skills.projection').status, 'pass');
  assert.equal(doc.checks.find(c => c.id === 'projects.bound').status, 'pass');

  // Coexistence: symlink/junction ~/.copilot/skills and ~/.roo/skills -> ~/.agents/skills
  rmSync(join(home, '.copilot', 'skills'), { recursive: true, force: true });
  rmSync(join(home, '.roo', 'skills'), { recursive: true, force: true });
  createFixtureDirLink(join(home, '.agents', 'skills'), join(home, '.copilot', 'skills'));
  createFixtureDirLink(join(home, '.agents', 'skills'), join(home, '.roo', 'skills'));

  // Only ~/.agents/skills configured: status & doctor must NOT emit false "detected but not enabled" warnings for copilot/roo
  const cfg = loadConfig();
  saveConfig({
    ...cfg,
    tools: ['codex'],
    skillTargets: [join(home, '.agents', 'skills')],
  });
  const statusOnlyAgents = await runCli(['status', '--no-fetch']);
  assert.doesNotMatch(statusOnlyAgents, /skillTargets \+copilot/);
  assert.doesNotMatch(statusOnlyAgents, /skillTargets \+roo/);
  const docOnlyAgents = JSON.parse(await runCli(['doctor', '--no-fetch', '--json']));
  const targetsCheck = docOnlyAgents.checks.find(c => c.id === 'skills.targets');
  assert.doesNotMatch(targetsCheck.detail, /\bcopilot\b|\broo\b/);

  // Removing unused cline/codebuddy dirs leaves only symlinked copilot/roo detected -> doctor passes cleanly
  rmSync(join(home, '.cline'), { recursive: true, force: true });
  rmSync(join(home, '.codebuddy'), { recursive: true, force: true });
  const docClean = JSON.parse(await runCli(['doctor', '--no-fetch', '--json']));
  const cleanTargetsCheck = docClean.checks.find(c => c.id === 'skills.targets');
  assert.equal(cleanTargetsCheck.status, 'pass', cleanTargetsCheck.detail);

  // Both ~/.agents/skills and ~/.copilot/skills (+ ~/.roo/skills) configured: apply, sync adopt, status, and remove deduplicate cleanly
  await runCli(['config', 'set', 'skillTargets', 'agents,copilot,roo']);
  await runCli(['apply']);

  const adoptedSkillDir = join(home, '.agents', 'skills', 'shared-adopted');
  mkdirSync(adoptedSkillDir, { recursive: true });
  writeFileSync(join(adoptedSkillDir, 'SKILL.md'), '---\nname: shared-adopted\n---\n# Shared Adopted\n');
  const syncOut = await runCli(['sync']);
  assert.doesNotMatch(syncOut, /conflict/i);
  assert.ok(existsSync(join(repo, 'skills', 'shared-adopted', 'SKILL.md')));
  assert.ok(lstatSync(join(home, '.agents', 'skills', 'shared-adopted')).isSymbolicLink());

  const statusBoth = await runCli(['status', '--no-fetch']);
  assert.match(statusBoth, /Everything is synced and projected/);

  await runCli(['remove', 'skill', 'shared-adopted']);
  assert.equal(existsSync(join(repo, 'skills', 'shared-adopted')), false);
  assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-adopted')), false);
  assert.equal(existsSync(join(home, '.copilot', 'skills', 'shared-adopted')), false);
  assert.equal(existsSync(join(home, '.roo', 'skills', 'shared-adopted')), false);
});

test('Batch-1 targets support Windows junction creation, EPERM managed-copy fallback, and upgrade back to junctions', async t => {
  const { home, repo } = setupEnv(t, 'agear-wave3a-win-');
  await runCli(['init', '--no-agear-skill']);
  mkdirSync(join(repo, 'skills', 'win-s'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'win-s', 'SKILL.md'), '---\nname: win-s\n---\n# Win\n');

  const targets = [
    join(home, '.cline', 'skills'),
    join(home, '.copilot', 'skills'),
    join(home, '.roo', 'skills'),
    join(home, '.codebuddy', 'skills'),
  ];

  // 1. Junction creation calls symlink with type='junction' and absolute target
  const junctionCalls = [];
  const resJunction = applySkills(repo, loadApplied(), {
    targets,
    platform: 'win32',
    linkOps: {
      createLink: (target, linkPath, opts) => createDirectoryLink(target, linkPath, {
        platform: opts.platform,
        symlinkSyncImpl: (resolvedTarget, dest, type) => {
          junctionCalls.push({ resolvedTarget, dest, type });
          createFixtureDirLink(resolvedTarget, dest);
        },
      }),
    },
  });
  assert.equal(junctionCalls.length, 4);
  for (const call of junctionCalls) {
    assert.equal(call.type, 'junction');
    assert.equal(isAbsolute(call.resolvedTarget), true);
  }
  assert.ok(resJunction.actions.every(a => a.action === 'link'));
  const inspectedLinks = inspectSkills(repo, { skills: resJunction.nextSkills }, targets, { platform: 'win32' });
  assert.ok(inspectedLinks.every(i => i.status === 'synced' && i.managedMode === 'link'));

  // 2. Clean targets and verify EPERM falls back to tracked managed copies inspecting as synced
  for (const dir of targets) rmSync(dir, { recursive: true, force: true });
  const resCopy = applySkills(repo, { version: 1, skills: {}, extensions: {}, projects: {} }, {
    targets,
    platform: 'win32',
    linkOps: {
      createLink: () => {
        const err = new Error('Operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
    },
  });
  assert.ok(resCopy.actions.every(a => a.action === 'copy' && a.fallback === 'copy'));
  for (const dir of targets) {
    const dest = join(dir, 'win-s');
    assert.equal(lstatSync(dest).isSymbolicLink(), false);
    assert.equal(existsSync(join(dest, 'SKILL.md')), true);
  }
  const inspectedCopies = inspectSkills(repo, { skills: resCopy.nextSkills }, targets, { platform: 'win32' });
  assert.ok(inspectedCopies.every(i => i.status === 'synced' && i.managedMode === 'copy'));

  // 3. When junction creation works again, managed copies upgrade cleanly back to junctions
  const upgradeCalls = [];
  const resUpgrade = applySkills(repo, { version: 1, skills: resCopy.nextSkills, extensions: {}, projects: {} }, {
    targets,
    platform: 'win32',
    linkOps: {
      createLink: (target, linkPath, opts) => createDirectoryLink(target, linkPath, {
        platform: opts.platform,
        symlinkSyncImpl: (resolvedTarget, dest, type) => {
          upgradeCalls.push({ resolvedTarget, dest, type });
          createFixtureDirLink(resolvedTarget, dest);
        },
      }),
    },
  });
  assert.equal(resUpgrade.actions.filter(a => a.action === 'relink').length, 4);
  assert.ok(upgradeCalls.every(c => c.type === 'junction' && isAbsolute(c.resolvedTarget)));
  for (const dir of targets) {
    assert.equal(lstatSync(join(dir, 'win-s')).isSymbolicLink(), true);
  }
  const inspectedAfter = inspectSkills(repo, { skills: resUpgrade.nextSkills }, targets, { platform: 'win32' });
  assert.ok(inspectedAfter.every(i => i.status === 'synced' && i.managedMode === 'link'));
});
