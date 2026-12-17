import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { buildDashboardMenuItems, buildDashboardState } from '../src/tui/dashboard.mjs';

function setupEnv(t, prefix = 'agear-step67-') {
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

  return { root, home, repo: join(xdgState, 'agear', 'repo') };
}

test('update -h documents -j/--json, main help groups core vs advanced, and TUI main menu has 5 core items', async t => {
  setupEnv(t, 'agear-help-menu-');
  const updateHelp = await runCli(['update', '-h']);
  assert.match(updateHelp, /-j,\s*--json/);

  const mainHelp = await runCli(['-h']);
  assert.match(mainHelp, /Core Commands:/);
  assert.match(mainHelp, /Advanced & Maintenance:/);

  await runCli(['init']);
  const state = buildDashboardState();
  const menu = buildDashboardMenuItems(state);
  const mainStart = menu.findIndex(i => i.separator === 'Main');
  const mainValues = menu.slice(mainStart + 1).filter(i => !i.separator && i.value !== 'quit').map(i => i.value);
  assert.deepEqual(mainValues, ['sync', 'browse', 'add', 'projects', 'settings']);
});

test('upstream updates surface in status, TUI dashboard, and pull cleanly via agear sync --with-updates', async t => {
  const { root, repo } = setupEnv(t, 'agear-up-surface-');
  const upBare = join(root, 'up.git');
  const upWork = join(root, 'up-work');
  runGit(['init', '--bare', '-b', 'main', upBare], { cwd: root });
  runGit(['clone', upBare, upWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upWork });
  mkdirSync(join(upWork, 'skills', 'tracked-one'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'tracked-one', 'SKILL.md'), '---\nname: tracked-one\n---\n# v1\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v1'], { cwd: upWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upWork });

  await runCli(['init']);
  await runCli(['add', upBare]);
  await runCli(['sync']);

  // Upstream publishes v2
  writeFileSync(join(upWork, 'skills', 'tracked-one', 'SKILL.md'), '---\nname: tracked-one\n---\n# v2\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v2'], { cwd: upWork });
  runGit(['push'], { cwd: upWork });

  // update --check populates cache
  await runCli(['update', '--check']);

  // status and dashboard surface the available update
  const statusRes = await runCliResult(['status', '-j', '--no-fetch']);
  const statusJson = JSON.parse(statusRes.text);
  assert.equal(statusJson.upstreamUpdates.length, 1);
  assert.equal(statusJson.upstreamUpdates[0].id, 'tracked-one');

  const dash = buildDashboardState();
  assert.equal(dash.counts.upstreamUpdates, 1);

  // sync --with-updates pulls v2, commits, applies, and clears the cached update
  const syncRes = await runCliResult(['sync', '--with-updates', '-j']);
  const syncJson = JSON.parse(syncRes.text);
  assert.equal(syncJson.updatedUpstreams.length, 1);
  assert.match(readFileSync(join(repo, 'skills', 'tracked-one', 'SKILL.md'), 'utf8'), /# v2/);

  const dashAfter = buildDashboardState();
  assert.equal(dashAfter.counts.upstreamUpdates, 0);
});

test('online agear status discovers upstream Git updates automatically without running update --check first', async t => {
  const { root } = setupEnv(t, 'agear-status-online-up-');

  const upBare = join(root, 'up2.git');
  const upWork = join(root, 'up2-work');
  runGit(['init', '--bare', '-b', 'main', upBare], { cwd: root });
  runGit(['clone', upBare, upWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upWork });
  mkdirSync(join(upWork, 'skills', 'auto-check-skill'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'auto-check-skill', 'SKILL.md'), '---\nname: auto-check-skill\n---\n# v1\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v1'], { cwd: upWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upWork });

  await runCli(['init']);
  await runCli(['add', upBare]);
  await runCli(['sync']);

  // Upstream publishes v2 — do NOT call `agear update --check`
  writeFileSync(join(upWork, 'skills', 'auto-check-skill', 'SKILL.md'), '---\nname: auto-check-skill\n---\n# v2\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v2'], { cwd: upWork });
  runGit(['push'], { cwd: upWork });

  // Online `agear status -j` discovers the update directly!
  const statusRes = await runCliResult(['status', '-j']);
  const statusJson = JSON.parse(statusRes.text);
  assert.equal(statusJson.upstreamUpdates.length, 1);
  assert.equal(statusJson.upstreamUpdates[0].id, 'auto-check-skill');
});
