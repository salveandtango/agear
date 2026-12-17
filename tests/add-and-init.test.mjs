import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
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
