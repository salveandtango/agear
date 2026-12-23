import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { normalizeRepoSpec, parseAddCommandInput } from '../src/core/upstream.mjs';

function setupEnv(t, prefix = 'agear-add-init-') {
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
  };
}

test('normalizeRepoSpec extracts ref and subpath from GitHub tree and blob URLs', () => {
  assert.deepEqual(
    normalizeRepoSpec('https://github.com/acme/skills-repo/tree/main/skills/deploy'),
    {
      source: 'acme/skills-repo',
      url: 'https://github.com/acme/skills-repo.git',
      ref: 'main',
      subpath: 'skills/deploy',
    },
  );
  assert.deepEqual(
    normalizeRepoSpec('https://github.com/acme/skills-repo/blob/v2/skills/deploy/SKILL.md'),
    {
      source: 'acme/skills-repo',
      url: 'https://github.com/acme/skills-repo.git',
      ref: 'v2',
      subpath: 'skills/deploy',
    },
  );
  assert.deepEqual(
    normalizeRepoSpec('https://github.com/acme/skills-repo/tree/dev'),
    {
      source: 'acme/skills-repo',
      url: 'https://github.com/acme/skills-repo.git',
      ref: 'dev',
      subpath: null,
    },
  );
});

test('parseAddCommandInput parses pasted npx skills add commands (quoted or unquoted)', () => {
  const quoted = parseAddCommandInput(['npx -y skills add owner/repo --skill my-tool -g -a claude-code']);
  assert.equal(quoted.spec, 'owner/repo');
  assert.equal(quoted.name, 'my-tool');

  const unquoted = parseAddCommandInput(['npx', 'skills', 'add', 'https://github.com/o/r/tree/main/skills/foo']);
  assert.equal(unquoted.spec, 'https://github.com/o/r/tree/main/skills/foo');

  const equals = parseAddCommandInput([
    'npx -y skills add owner/repo --skill=eq-skill --branch=dev --subpath=skills/eq --project=EqProj --exclude=assets,tmp',
  ]);
  assert.equal(equals.spec, 'owner/repo');
  assert.equal(equals.name, 'eq-skill');
  assert.equal(equals.ref, 'dev');
  assert.equal(equals.subpath, 'skills/eq');
  assert.equal(equals.project, 'EqProj');
  assert.deepEqual(equals.exclude, ['assets', 'tmp']);
});

test('agear init <remote-url> auto-applies skills onto a fresh machine in one command', async t => {
  const { root, repo, agentsSkills } = setupEnv(t, 'agear-init-autoapply-');

  // Seed a bare remote containing one skill
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  runGit(['init', '--bare', '-b', 'main', remote], { cwd: root });
  runGit(['clone', remote, seed], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 't@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'boot-skill'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'boot-skill', 'SKILL.md'), '---\nname: boot-skill\n---\n# Boot\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'seed'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });

  const out = await runCli(['init', remote]);
  assert.match(out, /Workspace cloned/);
  assert.ok(lstatSync(join(agentsSkills, 'boot-skill')).isSymbolicLink(), 'skill linked automatically by init');
  assert.ok(existsSync(join(repo, 'skills', 'boot-skill', 'SKILL.md')));
});

test('universal agear add handles single local skill, batch skill folder, project root, npx skills paste, and --project', async t => {
  const { root, repo, agentsSkills } = setupEnv(t, 'agear-universal-add-');
  await runCli(['init']);

  // 1. Single local skill directory
  const singleDir = join(root, 'standalone-helper');
  mkdirSync(singleDir, { recursive: true });
  writeFileSync(join(singleDir, 'SKILL.md'), '---\nname: standalone-helper\n---\n# Helper\n');
  const out1 = await runCli(['add', singleDir]);
  assert.match(out1, /Added 1 skill\(s\)/);
  assert.ok(lstatSync(join(agentsSkills, 'standalone-helper')).isSymbolicLink());

  // 2. Folder containing multiple skills
  const packDir = join(root, 'skill-pack');
  mkdirSync(join(packDir, 'pack-a'), { recursive: true });
  mkdirSync(join(packDir, 'pack-b'), { recursive: true });
  writeFileSync(join(packDir, 'pack-a', 'SKILL.md'), '---\nname: pack-a\n---\n# A\n');
  writeFileSync(join(packDir, 'pack-b', 'SKILL.md'), '---\nname: pack-b\n---\n# B\n');
  const out2 = await runCli(['add', packDir]);
  assert.match(out2, /Added 2 skill\(s\)/);
  assert.ok(lstatSync(join(agentsSkills, 'pack-a')).isSymbolicLink());
  assert.ok(lstatSync(join(agentsSkills, 'pack-b')).isSymbolicLink());

  // 3. Local project directory (with .claude/skills) -> routes to project add
  const appDir = join(root, 'web-app');
  mkdirSync(join(appDir, '.claude', 'skills', 'app-only'), { recursive: true });
  writeFileSync(join(appDir, '.claude', 'skills', 'app-only', 'SKILL.md'), '---\nname: app-only\n---\n# App\n');
  const out3 = await runCli(['add', appDir]);
  assert.match(out3, /web-app/);
  assert.ok(existsSync(join(repo, 'projects', 'web-app', 'skills', 'app-only', 'SKILL.md')));

  // 4. Upstream Git repo installed into a project via `--project` and pasted `npx skills add`
  const upBare = join(root, 'up.git');
  const upWork = join(root, 'up-work');
  runGit(['init', '--bare', '-b', 'main', upBare], { cwd: root });
  runGit(['clone', upBare, upWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upWork });
  mkdirSync(join(upWork, 'skills', 'remote-proj-skill'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'remote-proj-skill', 'SKILL.md'), '---\nname: remote-proj-skill\n---\n# Remote\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'init'], { cwd: upWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upWork });

  const out4 = await runCli(['add', 'npx', 'skills', 'add', upBare, '--skill', 'remote-proj-skill', '-g', '--project', 'web-app']);
  assert.match(out4, /project\/web-app\/remote-proj-skill/);
  assert.ok(existsSync(join(repo, 'projects', 'web-app', 'skills', 'remote-proj-skill', 'SKILL.md')));
  assert.ok(existsSync(join(appDir, '.claude', 'skills', 'remote-proj-skill', 'SKILL.md')));
});

test('re-adding an already-linked skill preserves files and re-adding modified local dir cleans stale files', async t => {
  const { root, repo, agentsSkills } = setupEnv(t, 'agear-readd-local-');
  await runCli(['init']);

  const src = join(root, 'my-tool');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'SKILL.md'), '---\nname: my-tool\n---\n# v1\n');
  writeFileSync(join(src, 'stale.txt'), 'old');
  await runCli(['add', src]);
  assert.ok(existsSync(join(repo, 'skills', 'my-tool', 'stale.txt')));

  // Re-adding the already-linked target (~/.agents/skills/my-tool -> repo/skills/my-tool) must not wipe it
  await runCli(['add', join(agentsSkills, 'my-tool')]);
  assert.ok(existsSync(join(repo, 'skills', 'my-tool', 'SKILL.md')));

  // Re-adding updated local source with stale.txt removed cleans stale.txt in repo
  rmSync(join(src, 'stale.txt'));
  writeFileSync(join(src, 'SKILL.md'), '---\nname: my-tool\n---\n# v2\n');
  await runCli(['add', src]);
  assert.equal(existsSync(join(repo, 'skills', 'my-tool', 'stale.txt')), false);
  assert.match(readFileSync(join(repo, 'skills', 'my-tool', 'SKILL.md'), 'utf8'), /# v2/);
});

test('agear add local directories honor --exclude, --project=name, and --key=value parsing', async t => {
  const { root, repo } = setupEnv(t, 'agear-add-local-exclude-');
  await runCli(['init']);

  const singleDir = join(root, 'excluded-local');
  mkdirSync(join(singleDir, 'assets'), { recursive: true });
  mkdirSync(join(singleDir, 'docs'), { recursive: true });
  writeFileSync(join(singleDir, 'SKILL.md'), '---\nname: excluded-local\n---\n# Local\n');
  writeFileSync(join(singleDir, 'assets', 'skip.txt'), 'skip me');
  writeFileSync(join(singleDir, 'docs', 'keep.txt'), 'keep me');

  const singleRes = await runCliResult(['add', singleDir, '--exclude', 'assets', '-j']);
  assert.equal(singleRes.exitCode, 0, singleRes.text);
  assert.ok(existsSync(join(repo, 'skills', 'excluded-local', 'SKILL.md')));
  assert.ok(existsSync(join(repo, 'skills', 'excluded-local', 'docs', 'keep.txt')));
  assert.equal(existsSync(join(repo, 'skills', 'excluded-local', 'assets')), false);

  const packDir = join(root, 'excluded-pack');
  mkdirSync(join(packDir, 'pack-a', 'assets'), { recursive: true });
  writeFileSync(join(packDir, 'pack-a', 'SKILL.md'), '---\nname: pack-a\n---\n# Pack A\n');
  writeFileSync(join(packDir, 'pack-a', 'assets', 'skip.txt'), 'skip me');

  const projectRes = await runCliResult(['add', packDir, '--project=myproj', '--exclude=assets', '-j']);
  assert.equal(projectRes.exitCode, 0, projectRes.text);
  assert.ok(existsSync(join(repo, 'projects', 'myproj', 'skills', 'pack-a', 'SKILL.md')));
  assert.equal(existsSync(join(repo, 'projects', 'myproj', 'skills', 'pack-a', 'assets')), false);

  await assert.rejects(
    () => runCliResult(['add', singleDir, '--name=bad=id', '--no-apply']),
    /Invalid skill id "bad=id"/,
  );
  await assert.rejects(
    () => runCliResult(['list', '--json=1']),
    /Unknown option: --json=1/,
  );
  await assert.rejects(
    () => runCliResult(['list', '--unknown=value']),
    /Unknown option: --unknown=value/,
  );
});

test('agear add forwards --branch to remote and local Git upstreams', async t => {
  const { root, repo } = setupEnv(t, 'agear-add-branch-');
  await runCli(['init']);

  const bare = join(root, 'branch-remote.git');
  const seed = join(root, 'branch-seed');
  runGit(['init', '--bare', '-b', 'main', bare], { cwd: root });
  runGit(['clone', bare, seed], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 't@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'branch-skill'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'branch-skill', 'SKILL.md'), '---\nname: branch-skill\n---\n# main\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'main'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });
  runGit(['checkout', '-b', 'dev'], { cwd: seed });
  writeFileSync(join(seed, 'skills', 'branch-skill', 'SKILL.md'), '---\nname: branch-skill\n---\n# dev\n');
  writeFileSync(join(seed, 'skills', 'branch-skill', 'dev-marker.txt'), 'dev only');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'dev'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'dev'], { cwd: seed });

  const remoteRes = await runCliResult(['add', bare, '--branch', 'dev', '--no-apply', '-j']);
  assert.equal(remoteRes.exitCode, 0, remoteRes.text);
  assert.match(readFileSync(join(repo, 'skills', 'branch-skill', 'SKILL.md'), 'utf8'), /# dev/);
  assert.ok(existsSync(join(repo, 'skills', 'branch-skill', 'dev-marker.txt')));
  assert.equal(JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8')).skills['branch-skill'].ref, 'dev');

  const localRepo = join(root, 'local-upstream-repo');
  runGit(['init', '-b', 'main', localRepo], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: localRepo });
  runGit(['config', 'user.email', 't@example.com'], { cwd: localRepo });
  writeFileSync(join(localRepo, 'SKILL.md'), '---\nname: local-branch-skill\n---\n# main\n');
  runGit(['add', '-A'], { cwd: localRepo });
  runGit(['commit', '-m', 'main'], { cwd: localRepo });
  runGit(['checkout', '-b', 'dev'], { cwd: localRepo });
  writeFileSync(join(localRepo, 'SKILL.md'), '---\nname: local-branch-skill\n---\n# dev\n');
  writeFileSync(join(localRepo, 'dev-marker.txt'), 'dev only');
  runGit(['add', '-A'], { cwd: localRepo });
  runGit(['commit', '-m', 'dev'], { cwd: localRepo });

  const localRes = await runCliResult(['add', localRepo, '--branch', 'main', '--no-apply', '-j']);
  assert.equal(localRes.exitCode, 0, localRes.text);
  assert.match(readFileSync(join(repo, 'skills', 'local-branch-skill', 'SKILL.md'), 'utf8'), /# main/);
  assert.equal(existsSync(join(repo, 'skills', 'local-branch-skill', 'dev-marker.txt')), false);
  assert.equal(JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8')).skills['local-branch-skill'].ref, 'main');
});

test('agear add batch folders follow safe in-tree symlinked skill dirs and skip escaping or cyclic ones', async t => {
  const { root, repo } = setupEnv(t, 'agear-add-symlink-pack-');
  await runCli(['init']);

  const packDir = join(root, 'symlink-pack');
  const realSkill = join(packDir, 'real-skill');
  mkdirSync(realSkill, { recursive: true });
  writeFileSync(join(realSkill, 'SKILL.md'), '---\nname: real-skill\n---\n# Real\n');

  const outsideSkill = join(root, 'outside-skill');
  mkdirSync(outsideSkill, { recursive: true });
  writeFileSync(join(outsideSkill, 'SKILL.md'), '---\nname: outside-skill\n---\n# Outside\n');

  symlinkSync(realSkill, join(packDir, 'linked-skill'));
  symlinkSync(outsideSkill, join(packDir, 'escaped-skill'));
  symlinkSync(packDir, join(packDir, 'loop-skill'));

  const res = await runCliResult(['add', packDir, '--no-apply', '-j']);
  assert.equal(res.exitCode, 0, res.text);
  const payload = JSON.parse(res.text);
  assert.deepEqual(payload.added.map(a => a.id).sort(), ['linked-skill', 'real-skill']);
  assert.ok(existsSync(join(repo, 'skills', 'linked-skill', 'SKILL.md')));
  assert.ok(existsSync(join(repo, 'skills', 'real-skill', 'SKILL.md')));
  assert.equal(existsSync(join(repo, 'skills', 'escaped-skill')), false);
  assert.equal(existsSync(join(repo, 'skills', 'loop-skill')), false);
});

test('agear add reports clear errors for missing or non-directory local path shapes', async t => {
  const { root } = setupEnv(t, 'agear-add-missing-path-');
  await runCli(['init']);

  const suffix = `${process.pid}-${Date.now()}`;
  const missingSpecs = [
    `/missing-agear/skill-${suffix}`,
    `./agear-missing-relative-${suffix}`,
    `../agear-missing-parent-${suffix}`,
    '~/agear-missing-home',
    'C:\\Users\\nobody\\agear-missing',
    'C:/Users/nobody/agear-missing',
  ];
  for (const spec of missingSpecs) {
    await assert.rejects(
      () => runCliResult(['add', spec, '--no-apply']),
      err => err.exitCode === 1 && err.code === 'LOCAL_PATH_NOT_FOUND' && /Local path does not exist/.test(err.message),
      `Expected LOCAL_PATH_NOT_FOUND for ${spec}`,
    );
  }

  const filePath = join(root, 'not-a-directory.txt');
  writeFileSync(filePath, 'plain file');
  await assert.rejects(
    () => runCliResult(['add', filePath, '--no-apply']),
    err => err.exitCode === 1 && err.code === 'LOCAL_PATH_NOT_DIRECTORY' && /Local path is not a directory/.test(err.message),
  );

  const brokenLink = join(root, 'broken-skill-link');
  symlinkSync(join(root, 'missing-target'), brokenLink);
  await assert.rejects(
    () => runCliResult(['add', brokenLink, '--no-apply']),
    err => err.exitCode === 1 && err.code === 'LOCAL_PATH_NOT_FOUND' && /Local path does not exist/.test(err.message),
  );
});
