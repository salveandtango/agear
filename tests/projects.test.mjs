import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadApplied, loadConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
import { effectiveProjectSkillTargetRels, inferProjectFromPath, isSafeChildRelativePath, knownProjectSkillTargets } from '../src/hosts/projects.mjs';

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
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

test('isSafeChildRelativePath rejects Windows sibling/drive-absolute relative paths and accepts nested paths', () => {
  for (const good of ['sub', 'sub/file', '.agents\\skills', 'a\\b\\c', 'nested/dir\\leaf']) {
    assert.equal(isSafeChildRelativePath(good), true, `expected child relative path: ${good}`);
  }
  for (const bad of [
    '', '.', '..', '../x', '..\\NewProj', '..\\..\\NewProj', '../..\\x',
    '/abs', '\\abs', '//server/share', '\\\\server\\share', 'C:\\Other', 'C:/Other', 'D:\\B',
  ]) {
    assert.equal(isSafeChildRelativePath(bad), false, `expected non-child relative path: ${bad}`);
  }
});

test('inferProjectFromPath treats a sibling of a bound project as a new root on every platform', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-project-sibling-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const acme = join(root, 'AcmeApp');
  mkdirSync(join(acme, '.agents', 'skills', 'acme-skill'), { recursive: true });
  writeFileSync(join(acme, '.agents', 'skills', 'acme-skill', 'SKILL.md'), '---\nname: acme-skill\n---\n# acme\n', 'utf8');
  const newProj = join(root, 'NewProj');
  mkdirSync(join(newProj, '.agents', 'skills', 'newproj-skill'), { recursive: true });
  writeFileSync(join(newProj, '.agents', 'skills', 'newproj-skill', 'SKILL.md'), '---\nname: newproj-skill\n---\n# newproj\n', 'utf8');
  const resolved = inferProjectFromPath(newProj, {
    projects: { AcmeApp: acme },
    skillTargets: [join(root, 'home', '.agents', 'skills')],
  });
  assert.equal(resolved.kind, 'root');
  assert.equal(realpathSync(resolved.root), realpathSync(newProj));
  assert.equal(resolved.name, 'NewProj');
  assert.equal(resolved.addedRel, null);
  assert.deepEqual(resolved.rels, ['.agents/skills']);
});

test('global skill targets match claude/opencode/cursor/cline/copilot/roo/codebuddy presets with Windows backslash paths', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-project-targets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localDir = join(root, 'DemoProj');
  mkdirSync(localDir, { recursive: true });
  const winTargets = [
    'C:\\Users\\me\\.agents\\skills',
    'C:\\Users\\me\\.claude\\skills',
    'C:\\Users\\me\\opencode\\skills',
    'C:\\Users\\me\\.cursor\\skills',
    'C:\\Users\\me\\.cline\\skills',
    'C:\\Users\\me\\.copilot\\skills',
    'C:\\Users\\me\\.roo\\skills',
    'C:\\Users\\me\\.codebuddy\\skills',
  ];
  assert.deepEqual(
    effectiveProjectSkillTargetRels(localDir, winTargets).rels,
    [
      '.agents/skills',
      '.claude/skills',
      '.opencode/skills',
      '.cursor/skills',
      '.cline/skills',
      '.github/skills',
      '.roo/skills',
      '.codebuddy/skills',
    ],
  );
  const detected = knownProjectSkillTargets(localDir, winTargets);
  for (const alias of ['claude', 'opencode', 'cursor', 'cline', 'copilot', 'roo', 'codebuddy']) {
    assert.equal(detected.find(p => p.alias === alias).detected, true, `${alias} should match Windows global target`);
  }
});

test('inferProjectFromPath handles Batch-1 project skill dirs and ignores ordinary .github/workflows repos', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-project-batch1-infer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const workflowOnly = join(root, 'workflow-only');
  mkdirSync(join(workflowOnly, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(workflowOnly, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');
  assert.equal(knownProjectSkillTargets(workflowOnly, []).find(p => p.alias === 'copilot').detected, false);
  const workflowInferred = inferProjectFromPath(workflowOnly, {
    projects: {},
    skillTargets: [join(root, 'home', '.agents', 'skills')],
  });
  assert.deepEqual(workflowInferred.rels, ['.agents/skills']);

  for (const [name, rel] of [
    ['cline-app', '.cline/skills'],
    ['copilot-app', '.github/skills'],
    ['roo-app', '.roo/skills'],
    ['codebuddy-app', '.codebuddy/skills'],
  ]) {
    const appDir = join(root, name);
    const skillDir = join(appDir, rel, 'sample-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sample-skill\n---\n# Sample\n', 'utf8');
    const inferred = inferProjectFromPath(join(appDir, rel), {
      projects: {},
      skillTargets: [join(root, 'home', '.agents', 'skills')],
    });
    assert.equal(inferred.kind, 'skills-dir');
    assert.equal(realpathSync(inferred.root), realpathSync(appDir));
    assert.equal(inferred.name, name);
    assert.deepEqual(inferred.rels, [rel]);
  }
});

test('project bind/apply converts legacy symlinks into in-workspace managed copies (agy-compatible), updates, and prunes', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-project-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const legacyPi = join(root, 'pi-config', 'projects', 'DemoProj');
  const localProj = join(root, 'DemoProj');
  mkdirSync(join(legacyPi, '.agents', 'skills', 'proj-skill-a'), { recursive: true });
  writeFileSync(join(legacyPi, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A\n');
  writeFileSync(join(legacyPi, 'AGENTS.md'), '# Project Agents\n');
  writeFileSync(join(legacyPi, '.agents', 'README.md'), '# Agents Readme\n');

  mkdirSync(join(localProj, '.agents'), { recursive: true });
  mkdirSync(join(localProj, '.omp', 'extensions'), { recursive: true });
  symlinkSync(join(legacyPi, '.agents', 'skills'), join(localProj, '.agents', 'skills'));
  symlinkSync(join(legacyPi, '.agents', 'README.md'), join(localProj, '.agents', 'README.md'));
  symlinkSync(join(legacyPi, 'AGENTS.md'), join(localProj, 'AGENTS.md'));
  writeFileSync(join(localProj, '.omp', 'extensions', 'proj-git.ts'), 'export default () => 1;\n');
  writeFileSync(join(localProj, 'CUSTOM.md'), 'local modified version\n');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  const repoProj = join(repo, 'projects', 'DemoProj');
  mkdirSync(join(repoProj, 'skills', 'proj-skill-a'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A\n');
  mkdirSync(join(repoProj, 'extensions', 'omp'), { recursive: true });
  writeFileSync(join(repoProj, 'extensions', 'omp', 'proj-git.ts'), 'export default () => 1;\n');
  mkdirSync(join(repoProj, 'files', '.agents'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Project Agents\n');
  writeFileSync(join(repoProj, 'files', '.agents', 'README.md'), '# Agents Readme\n');
  writeFileSync(join(repoProj, 'files', 'CUSTOM.md'), 'repo version\n');

  assert.match(await runCli(['project', '-h']), /bind <name> <local-dir>/);
  assert.match(await runCli(['project', 'bind', '-h']), /in-workspace managed copies/);

  const bindOut = await runCli(['project', 'bind', 'DemoProj', localProj]);
  assert.match(bindOut, /Bound project "DemoProj"/);

  const applyDry = await runCli(['apply', '--dry-run', '--no-adopt', '--no-migrate-legacy']);
  assert.match(applyDry, /skipped-legacy-dir/);
  assert.equal(lstatSync(join(localProj, '.agents', 'skills')).isSymbolicLink(), true);

  // Default apply materializes real in-workspace copies so agy sees them with zero workspace-escape errors!
  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /convert-dir-symlink/);
  assert.match(applyOut, /project\/DemoProj\/skill\/proj-skill-a: copy/);
  assert.match(applyOut, /project\/DemoProj\/omp-ext\/proj-git\.ts: adopt/);
  assert.match(applyOut, /project\/DemoProj\/file\/AGENTS\.md: materialize-copy/);
  assert.match(applyOut, /project\/DemoProj\/file\/\.agents\/README\.md: materialize-copy/);
  assert.match(applyOut, /project\/DemoProj\/file\/CUSTOM\.md: conflict/);
  assert.match(applyOut, /-local modified version/);
  assert.match(applyOut, /\+repo version/);

  assert.equal(lstatSync(join(localProj, '.agents', 'skills')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(localProj, '.agents', 'skills', 'proj-skill-a')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(localProj, 'AGENTS.md')).isSymbolicLink(), false);
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), 'utf8'), /# Skill A/);

  // Updating skill in repo fast-forwards the managed local copy on next apply
  writeFileSync(join(repoProj, 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A v2\n');
  const updateOut = await runCli(['apply']);
  assert.match(updateOut, /project\/DemoProj\/skill\/proj-skill-a: update/);
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), 'utf8'), /# Skill A v2/);

  // Removing skill & file in repo prunes unmodified managed local copies on next apply
  rmSync(join(repoProj, 'skills', 'proj-skill-a'), { recursive: true, force: true });
  rmSync(join(repoProj, 'files', 'AGENTS.md'));
  const pruneOut = await runCli(['apply']);
  assert.match(pruneOut, /project\/DemoProj\/skill\/proj-skill-a: remove/);
  assert.match(pruneOut, /project\/DemoProj\/file\/AGENTS\.md: remove/);
  assert.equal(existsSync(join(localProj, '.agents', 'skills', 'proj-skill-a')), false);
  assert.equal(existsSync(join(localProj, 'AGENTS.md')), false);

  const unbindOut = await runCli(['project', 'unbind', 'DemoProj']);
  assert.match(unbindOut, /Unbound project "DemoProj"/);
});

test('one-sided local edits in bound project report local-modified in status and apply without overwriting', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-localmod-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localProj = join(root, 'MyApp');
  mkdirSync(home, { recursive: true });
  mkdirSync(localProj, { recursive: true });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoProj = join(repo, 'projects', 'MyApp');
  mkdirSync(join(repoProj, 'skills', 'app-skill'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v1\n');
  mkdirSync(join(repoProj, 'extensions', 'omp', 'ext-dir'), { recursive: true });
  writeFileSync(join(repoProj, 'extensions', 'omp', 'ext-dir', 'index.ts'), 'export default 1;\n');
  writeFileSync(join(repoProj, 'extensions', 'omp', 'single.ts'), 'export const v = 1;\n');
  mkdirSync(join(repoProj, 'files'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Agents v1\n');

  await runCli(['project', 'bind', 'MyApp', localProj]);
  await runCli(['sync']);

  // Make one-sided local edits directly inside the bound project directory
  writeFileSync(join(localProj, 'AGENTS.md'), '# Agents v2 (local)\n');
  writeFileSync(join(localProj, '.agents', 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v2 (local)\n');
  writeFileSync(join(localProj, '.omp', 'extensions', 'single.ts'), 'export const v = 2;\n');
  writeFileSync(join(localProj, '.omp', 'extensions', 'ext-dir', 'index.ts'), 'export default 2;\n');

  const statusOut = await runCli(['status', '--no-fetch']);
  assert.match(statusOut, /4 pending \(local-modified\)/);
  assert.match(statusOut, /project-skill\/app-skill \(local-modified\)/);
  assert.match(statusOut, /project-omp-ext\/single\.ts \(local-modified\)/);
  assert.match(statusOut, /project-omp-ext\/ext-dir \(local-modified\)/);
  assert.match(statusOut, /project-file\/AGENTS\.md \(local-modified\)/);
  assert.doesNotMatch(statusOut, /unmanaged-conflict/);
  assert.doesNotMatch(statusOut, /Everything is synced and projected/);
  assert.match(statusOut, /Run agear sync/);

  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /project\/MyApp\/skill\/app-skill: local-modified/);
  assert.match(applyOut, /project\/MyApp\/omp-ext\/single\.ts: local-modified/);
  assert.match(applyOut, /project\/MyApp\/omp-ext\/ext-dir: local-modified/);
  assert.match(applyOut, /project\/MyApp\/file\/AGENTS\.md: local-modified/);
  assert.doesNotMatch(applyOut, /: conflict/);
  assert.doesNotMatch(applyOut, /conflict\(s\) protected/);
  assert.match(applyOut, /agear sync/);

  // Local edits must remain untouched after apply
  assert.equal(readFileSync(join(localProj, 'AGENTS.md'), 'utf8'), '# Agents v2 (local)\n');
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'app-skill', 'SKILL.md'), 'utf8'), /Skill v2 \(local\)/);
  assert.equal(readFileSync(join(localProj, '.omp', 'extensions', 'single.ts'), 'utf8'), 'export const v = 2;\n');
  assert.equal(readFileSync(join(localProj, '.omp', 'extensions', 'ext-dir', 'index.ts'), 'utf8'), 'export default 2;\n');
});

test('E2E two-machine sync harvests local bound-project edits (ignoring __pycache__/node_modules), updates dual skill targets, commits, pushes, and updates machine B', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'home-a');
  const homeB = join(root, 'home-b');
  const projA = join(root, 'proj-a');
  const projB = join(root, 'proj-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  mkdirSync(join(projA, '.claude'), { recursive: true });
  mkdirSync(projB, { recursive: true });

  const envFor = home => ({
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  const withEnv = async (home, fn) => {
    const keys = [
      'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
      'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
      'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    ];
    const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, envFor(home));
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  // Machine A initializes project repo content, binds projA (with .claude dual target), and syncs
  await withEnv(homeA, async () => {
    await runCli(['init', remote]);
    const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    const repoProjA = join(repoA, 'projects', 'App');
    mkdirSync(join(repoProjA, 'skills', 'app-skill'), { recursive: true });
    writeFileSync(join(repoProjA, 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v1\n');
    writeFileSync(join(repoProjA, 'skills', 'app-skill', 'stale.txt'), 'remove me\n');
    mkdirSync(join(repoProjA, 'extensions', 'omp', 'dir-ext'), { recursive: true });
    writeFileSync(join(repoProjA, 'extensions', 'omp', 'dir-ext', 'index.ts'), 'export const x = 1;\n');
    writeFileSync(join(repoProjA, 'extensions', 'omp', 'single.ts'), 'export const s = 1;\n');
    mkdirSync(join(repoProjA, 'files'), { recursive: true });
    writeFileSync(join(repoProjA, 'files', 'AGENTS.md'), '# Agents v1\n');

    await runCli(['project', 'bind', 'App', projA]);
    const syncA1 = await runCli(['sync']);
    assert.match(syncA1, /Pushed main to origin/);
    assert.match(readFileSync(join(projA, '.claude', 'skills', 'app-skill', 'SKILL.md'), 'utf8'), /Skill v1/);
  });

  // Machine B clones, binds projB, and syncs to receive initial projection
  await withEnv(homeB, async () => {
    await runCli(['init', remote]);
    await runCli(['project', 'bind', 'App', projB]);
    await runCli(['sync']);
    assert.equal(readFileSync(join(projB, 'AGENTS.md'), 'utf8').replace(/\r\n/gu, '\n'), '# Agents v1\n');
  });

  // Machine A edits projected files directly inside projA (including adding ignored __pycache__/node_modules)
  await withEnv(homeA, async () => {
    writeFileSync(join(projA, 'AGENTS.md'), '# Agents v2 from projA\n');
    writeFileSync(join(projA, '.agents', 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v2 from projA\n');
    writeFileSync(join(projA, '.agents', 'skills', 'app-skill', 'helper.txt'), 'new helper\n');
    rmSync(join(projA, '.agents', 'skills', 'app-skill', 'stale.txt'));
    mkdirSync(join(projA, '.agents', 'skills', 'app-skill', '__pycache__'), { recursive: true });
    writeFileSync(join(projA, '.agents', 'skills', 'app-skill', '__pycache__', 'temp.pyc'), 'ignore-me');
    mkdirSync(join(projA, '.omp', 'extensions', 'dir-ext', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(projA, '.omp', 'extensions', 'dir-ext', 'node_modules', 'pkg', 'index.js'), 'ignore-me');
    writeFileSync(join(projA, '.omp', 'extensions', 'dir-ext', 'index.ts'), 'export const x = 2;\n');
    writeFileSync(join(projA, '.omp', 'extensions', 'single.ts'), 'export const s = 2;\n');

    const syncA2 = await runCli(['sync']);
    assert.match(syncA2, /Harvested local project edits:/);
    assert.match(syncA2, /Committed local changes:.*project\/App/);
    assert.match(syncA2, /Pushed main to origin/);

    // Dual .claude/skills target should have updated to v2, and post-sync status should be completely clean
    assert.match(readFileSync(join(projA, '.claude', 'skills', 'app-skill', 'SKILL.md'), 'utf8'), /Skill v2 from projA/);
    const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    assert.equal(existsSync(join(repoA, 'projects', 'App', 'skills', 'app-skill', 'stale.txt')), false);
    assert.equal(existsSync(join(repoA, 'projects', 'App', 'skills', 'app-skill', '__pycache__')), false);
    assert.equal(existsSync(join(repoA, 'projects', 'App', 'extensions', 'omp', 'dir-ext', 'node_modules')), false);

    const statusA = await runCli(['status', '--no-fetch']);
    assert.match(statusA, /Everything is synced and projected/);
  });

  // Machine B syncs and receives all harvested updates automatically
  await withEnv(homeB, async () => {
    const syncB = await runCli(['sync']);
    assert.match(syncB, /Fast-forwarded from origin\/main/);
    assert.match(syncB, /project\/App\/file\/AGENTS\.md: update/);
    assert.match(syncB, /project\/App\/skill\/app-skill: update/);
    assert.match(syncB, /project\/App\/omp-ext\/dir-ext: update/);
    assert.match(syncB, /project\/App\/omp-ext\/single\.ts: update/);
    assert.equal(readFileSync(join(projB, 'AGENTS.md'), 'utf8').replace(/\r\n/gu, '\n'), '# Agents v2 from projA\n');
    assert.match(readFileSync(join(projB, '.agents', 'skills', 'app-skill', 'SKILL.md'), 'utf8'), /Skill v2 from projA/);
    assert.equal(readFileSync(join(projB, '.agents', 'skills', 'app-skill', 'helper.txt'), 'utf8').replace(/\r\n/gu, '\n'), 'new helper\n');
    assert.equal(existsSync(join(projB, '.agents', 'skills', 'app-skill', 'stale.txt')), false);
    assert.equal(readFileSync(join(projB, '.omp', 'extensions', 'dir-ext', 'index.ts'), 'utf8').replace(/\r\n/gu, '\n'), 'export const x = 2;\n');
    assert.equal(readFileSync(join(projB, '.omp', 'extensions', 'single.ts'), 'utf8').replace(/\r\n/gu, '\n'), 'export const s = 2;\n');
    assert.match(await runCli(['status', '--no-fetch']), /Everything is synced and projected/);
  });
});

test('sync blocks secrets in locally modified bound-project items without polluting repo or ledger, and respects allowSecrets', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-secret-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localProj = join(root, 'SecProj');
  mkdirSync(home, { recursive: true });
  mkdirSync(localProj, { recursive: true });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoProj = join(repo, 'projects', 'SecProj');
  mkdirSync(join(repoProj, 'skills', 'sec-skill'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'sec-skill', 'SKILL.md'), '---\nname: sec-skill\n---\n# Clean\n');
  mkdirSync(join(repoProj, 'files'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Clean Agents\n');

  await runCli(['project', 'bind', 'SecProj', localProj]);
  await runCli(['sync']);

  const ledgerFile = join(home, '.local', 'state', 'agear', 'v2-applied.json');
  const ledgerBefore = readFileSync(ledgerFile, 'utf8');
  const headBefore = runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  // Edit AGENTS.md cleanly AND add a secret inside sec-skill
  writeFileSync(join(localProj, 'AGENTS.md'), '# Clean Agents v2\n');
  writeFileSync(join(localProj, '.agents', 'skills', 'sec-skill', 'leak.txt'), 'token = "AKIA1234567890ABCDEF"\n');

  await assert.rejects(() => runCli(['sync']), /Sync blocked:[\s\S]*aws-access-key/);

  // Repo working tree, commit history, and ledger must remain completely untouched
  assert.equal(runGit(['status', '--porcelain'], { cwd: repo }).stdout.trim(), '');
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(), headBefore);
  assert.equal(readFileSync(join(repoProj, 'files', 'AGENTS.md'), 'utf8'), '# Clean Agents\n');
  assert.equal(existsSync(join(repoProj, 'skills', 'sec-skill', 'leak.txt')), false);
  assert.equal(readFileSync(ledgerFile, 'utf8'), ledgerBefore);

  // Status still reflects local-modified on both items
  const statusBlocked = await runCli(['status', '--no-fetch']);
  assert.match(statusBlocked, /project-skill\/sec-skill \(local-modified\)/);
  assert.match(statusBlocked, /project-file\/AGENTS\.md \(local-modified\)/);

  // An allowSecrets rule in sync.json targeting projects/SecProj/skills/sec-skill/leak.txt permits harvesting
  writeFileSync(join(repo, 'sync.json'), JSON.stringify({
    allowSecrets: [{ file: 'projects/SecProj/skills/sec-skill/leak.txt', rule: 'aws-access-key' }],
  }, null, 2) + '\n');
  const syncAllowed = await runCli(['sync']);
  assert.match(syncAllowed, /Harvested local project edits:/);
  assert.equal(readFileSync(join(repoProj, 'files', 'AGENTS.md'), 'utf8'), '# Clean Agents v2\n');
  assert.equal(readFileSync(join(repoProj, 'skills', 'sec-skill', 'leak.txt'), 'utf8'), 'token = "AKIA1234567890ABCDEF"\n');
  assert.match(await runCli(['status', '--no-fetch']), /Everything is synced and projected/);
});

test('two-sided edits protect both repo and local bound-project copies across status, apply, and sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-twoway-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localProj = join(root, 'TwoWayProj');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(localProj, '.claude'), { recursive: true });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoProj = join(repo, 'projects', 'TwoWayProj');
  mkdirSync(join(repoProj, 'files'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Base v1\n');
  writeFileSync(join(repoProj, 'files', 'NOTES.md'), '# Notes v1\n');
  mkdirSync(join(repoProj, 'skills', 'dual-skill'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'dual-skill', 'SKILL.md'), '---\nname: dual-skill\n---\n# Dual v1\n');

  await runCli(['project', 'bind', 'TwoWayProj', localProj]);
  await runCli(['sync']);

  // Divergent two-sided edit on AGENTS.md + one-sided local edit on NOTES.md
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Repo v2\n');
  writeFileSync(join(localProj, 'AGENTS.md'), '# Local v2\n');
  writeFileSync(join(localProj, 'NOTES.md'), '# Notes v2 (local)\n');

  const statusOut = await runCli(['status', '--no-fetch']);
  assert.match(statusOut, /project-file\/AGENTS\.md \(unmanaged-conflict\)/);
  assert.match(statusOut, /project-file\/NOTES\.md \(local-modified\)/);
  // Real conflicts take precedence over advising `agear sync`
  assert.match(statusOut, /Next — resolve unmanaged conflict\(s\)/);
  assert.match(statusOut, /agear apply --dry-run/);

  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /project\/TwoWayProj\/file\/AGENTS\.md: conflict/);
  assert.match(applyOut, /-# Local v2/);
  assert.match(applyOut, /\+# Repo v2/);
  assert.match(applyOut, /project\/TwoWayProj\/file\/NOTES\.md: local-modified/);
  assert.equal(readFileSync(join(localProj, 'AGENTS.md'), 'utf8'), '# Local v2\n');
  assert.equal(readFileSync(join(repoProj, 'files', 'AGENTS.md'), 'utf8'), '# Repo v2\n');

  // Sync harvests one-sided NOTES.md while protecting both sides of conflicted AGENTS.md
  const syncOut = await runCli(['sync']);
  assert.match(syncOut, /Harvested local project edits: project\/TwoWayProj\/file\/NOTES\.md/);
  assert.match(syncOut, /project\/TwoWayProj\/file\/AGENTS\.md: conflict/);
  assert.match(syncOut, /1 conflict\(s\) protected/);
  assert.equal(readFileSync(join(localProj, 'AGENTS.md'), 'utf8'), '# Local v2\n');
  assert.equal(readFileSync(join(repoProj, 'files', 'AGENTS.md'), 'utf8'), '# Repo v2\n');
  assert.equal(readFileSync(join(repoProj, 'files', 'NOTES.md'), 'utf8'), '# Notes v2 (local)\n');

  // Reconcile AGENTS.md so repo == local, then verify divergent dual-target skill edits are also blocked safely
  writeFileSync(join(localProj, 'AGENTS.md'), '# Repo v2\n');
  await runCli(['sync']);

  writeFileSync(join(localProj, '.agents', 'skills', 'dual-skill', 'SKILL.md'), '---\nname: dual-skill\n---\n# Agents edit\n');
  writeFileSync(join(localProj, '.claude', 'skills', 'dual-skill', 'SKILL.md'), '---\nname: dual-skill\n---\n# Claude edit\n');
  await assert.rejects(() => runCli(['sync']), /conflicting local edits.*dual-skill/);
  assert.match(readFileSync(join(repoProj, 'skills', 'dual-skill', 'SKILL.md'), 'utf8'), /Dual v1/);
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'dual-skill', 'SKILL.md'), 'utf8'), /Agents edit/);
  assert.match(readFileSync(join(localProj, '.claude', 'skills', 'dual-skill', 'SKILL.md'), 'utf8'), /Claude edit/);
});

test('apply cleans up legacy external skills.json under custom AGEAR_REPO and Windows backslash paths without touching unrelated skills.json', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-custom-repo-skills-json-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const customRepo = join(root, 'my-custom-sync-store');
  const localCustom = join(root, 'proj-custom');
  const localCustomWin = join(root, 'proj-custom-win');
  const localLegacyWin = join(root, 'proj-legacy-win');
  const localUnrelated = join(root, 'proj-unrelated');

  for (const dir of [home, localCustom, localCustomWin, localLegacyWin, localUnrelated]) {
    mkdirSync(join(dir, '.agents'), { recursive: true });
  }

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_REPO: customRepo,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  for (const [name, localDir] of [
    ['CustomProj', localCustom],
    ['CustomWinProj', localCustomWin],
    ['LegacyWinProj', localLegacyWin],
    ['UnrelatedProj', localUnrelated],
  ]) {
    mkdirSync(join(customRepo, 'projects', name, 'files'), { recursive: true });
    writeFileSync(join(customRepo, 'projects', name, 'files', 'AGENTS.md'), `# ${name}\n`);
    await runCli(['project', 'bind', name, localDir]);
  }

  writeFileSync(
    join(localCustom, '.agents', 'skills.json'),
    JSON.stringify({ entries: [{ path: join(customRepo, 'projects', 'CustomProj', 'skills', 's1') }] })
  );
  writeFileSync(
    join(localCustomWin, '.agents', 'skills.json'),
    JSON.stringify({ entries: [{ path: `${customRepo.replaceAll('/', '\\')}\\projects\\CustomWinProj\\skills\\s1` }] })
  );
  writeFileSync(
    join(localLegacyWin, '.agents', 'skills.json'),
    JSON.stringify({ entries: [{ path: 'C:\\Users\\dev\\.local\\state\\agear\\repo\\projects\\LegacyWinProj\\skills\\s1' }] })
  );
  writeFileSync(
    join(localUnrelated, '.agents', 'skills.json'),
    JSON.stringify({ entries: [{ path: '/some/unrelated/workspace/skills/s1' }] })
  );

  const dryOut = await runCli(['apply', '--dry-run']);
  assert.match(dryOut, /remove-external-skills-json/);
  assert.equal(existsSync(join(localCustom, '.agents', 'skills.json')), true);

  await runCli(['apply']);
  assert.equal(existsSync(join(localCustom, '.agents', 'skills.json')), false);
  assert.equal(existsSync(join(localCustomWin, '.agents', 'skills.json')), false);
  assert.equal(existsSync(join(localLegacyWin, '.agents', 'skills.json')), false);
  assert.equal(existsSync(join(localUnrelated, '.agents', 'skills.json')), true);
});

test('project add, custom --skill-dirs validation, project targets, and auto-import work end-to-end', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-add-targets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const appDir = join(root, 'PortalApp');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(appDir, '.agents', 'skills', 'portal-auth'), { recursive: true });
  writeFileSync(join(appDir, '.agents', 'skills', 'portal-auth', 'SKILL.md'), '---\nname: portal-auth\n---\n# Auth\n');
  mkdirSync(join(appDir, 'custom', 'skills', 'portal-deploy'), { recursive: true });
  writeFileSync(join(appDir, 'custom', 'skills', 'portal-deploy', 'SKILL.md'), '---\nname: portal-deploy\n---\n# Deploy\n');
  mkdirSync(join(appDir, '.agents', 'skills', 'messy-entry'), { recursive: true });
  writeFileSync(join(appDir, '.agents', 'skills', 'messy-entry', 'notes.txt'), 'not a skill\n');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Workspace-escape and .git paths are rejected
  await assert.rejects(
    () => runCli(['project', 'add', appDir, '--skill-dirs', '../outside']),
    /cannot contain "\.\."/,
  );
  await assert.rejects(
    () => runCli(['project', 'add', appDir, '--skill-dirs', join(root, 'elsewhere')]),
    /must stay inside project root/,
  );
  await assert.rejects(
    () => runCli(['project', 'add', appDir, '--skill-dirs', '.git/hooks']),
    /cannot target "\.git"/,
  );
  await assert.rejects(
    () => runCli(['project', 'add', appDir, '--skill-dirs', '.']),
    /cannot be project root/,
  );

  // `project add` with preset alias + custom relative subdir imports both and mirrors across both dirs
  const addOut = await runCli([
    'project', 'add', appDir,
    '--name', 'portal',
    '--skill-dirs', 'agents,custom/skills',
  ]);
  assert.match(addOut, /Configured project "portal"/);
  assert.match(addOut, /Imported 2 skill\(s\)/);
  assert.match(addOut, /Ignored 1 non-skill \/ messy entry/);

  const cfg1 = loadConfig();
  assert.equal(cfg1.projects.portal, appDir);
  assert.deepEqual(cfg1.projectSkillTargets.portal, ['.agents/skills', 'custom/skills']);
  assert.equal(existsSync(join(repo, 'projects', 'portal', 'skills', 'portal-auth', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'portal', 'skills', 'portal-deploy', 'SKILL.md')), true);
  assert.equal(existsSync(join(appDir, '.agents', 'skills', 'portal-deploy', 'SKILL.md')), true);
  assert.equal(existsSync(join(appDir, 'custom', 'skills', 'portal-auth', 'SKILL.md')), true);

  // `project targets` inspects and supports incremental +opencode / -custom/skills / auto
  const inspectTargets = await runCli(['project', 'targets', 'portal']);
  assert.match(inspectTargets, /custom\/skills/);
  assert.match(inspectTargets, /agents/);

  const incTargets = await runCli(['project', 'targets', 'portal', '+opencode,-custom/skills']);
  assert.match(incTargets, /\.agents\/skills, \.opencode\/skills/);
  assert.deepEqual(loadConfig().projectSkillTargets.portal, ['.agents/skills', '.opencode/skills']);

  const applyNewDir = await runCli(['apply']);
  assert.match(applyNewDir, /portal-auth: copy/);
  assert.equal(existsSync(join(appDir, '.opencode', 'skills', 'portal-auth', 'SKILL.md')), true);

  const resetAuto = await runCli(['project', 'targets', 'portal', 'auto']);
  assert.match(resetAuto, /\(auto\)/);
  assert.equal(loadConfig().projectSkillTargets.portal, undefined);
});

test('status, apply, and doctor continuously detect untracked local project skills and clear after project import', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-audit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const projDir = join(root, 'CoreSvc');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(projDir, '.agents', 'skills', 'existing-skill'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'existing-skill', 'SKILL.md'), '---\nname: existing-skill\n---\n# Existing\n');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  await runCli(['project', 'add', projDir]);
  await runCli(['sync']);

  // Later, developer creates a brand-new local project skill and a messy folder inside CoreSvc
  mkdirSync(join(projDir, '.agents', 'skills', 'brand-new-skill'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'brand-new-skill', 'SKILL.md'), '---\nname: brand-new-skill\n---\n# New\n');
  mkdirSync(join(projDir, '.agents', 'skills', 'scratch-dir'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'scratch-dir', 'README.txt'), 'messy\n');

  // Also test a second project with `agear import skills --project`
  const sideProj = join(root, 'SideSvc');
  mkdirSync(join(sideProj, '.agents', 'skills', 'side-helper'), { recursive: true });
  writeFileSync(join(sideProj, '.agents', 'skills', 'side-helper', 'SKILL.md'), '---\nname: side-helper\n---\n# Side\n');
  await runCli(['project', 'bind', 'SideSvc', sideProj]);

  const statusOut = await runCli(['status', '--no-fetch']);
  assert.match(statusOut, /Untracked local skills \(1\): brand-new-skill/);
  assert.match(statusOut, /Messy project entries \(1\): scratch-dir \(missing-SKILL\.md\)/);
  assert.match(statusOut, /Adopted by agear sync/i);
  assert.match(statusOut, /Next sync will adopt/);
  assert.match(statusOut, /project\/CoreSvc\/brand-new-skill/);
  assert.match(statusOut, /Sync to adopt 2 new skill\(s\)/);
  assert.doesNotMatch(statusOut, /Everything is synced and projected/);

  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /untracked local project skill\(s\) found/i);
  assert.match(applyOut, /CoreSvc\/brand-new-skill/);

  const docJson = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  const boundCheck = docJson.checks.find(c => c.id === 'projects.bound');
  assert.equal(boundCheck.status, 'warn');
  assert.match(boundCheck.detail, /untracked local project skill\(s\), adopted on next sync: CoreSvc\/brand-new-skill/);
  assert.match(boundCheck.fix, /agear sync/);

  // Import via `agear project import CoreSvc` and `agear import skills --project SideSvc --link`
  const impCore = await runCli(['project', 'import', 'CoreSvc']);
  assert.match(impCore, /Imported 1 skill\(s\)/);
  assert.match(impCore, /brand-new-skill/);

  const impSide = await runCli(['import', 'skills', '--project', 'SideSvc', '--link']);
  assert.match(impSide, /Imported 1 project skill\(s\)/);
  assert.ok(loadApplied().projects.SideSvc?.skills);

  rmSync(join(projDir, '.agents', 'skills', 'scratch-dir'), { recursive: true, force: true });
  await runCli(['sync']);
  const cleanStatus = await runCli(['status', '--no-fetch']);
  assert.match(cleanStatus, /Everything is synced and projected/);
});
