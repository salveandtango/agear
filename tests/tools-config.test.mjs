import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadConfig } from '../src/core/config.mjs';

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
  process.env.OMP_BIN = '/nonexistent/omp';
  process.env.PI_BIN = '/nonexistent/pi';
  process.env.DSH_BIN = '/nonexistent/dsh';
  process.env.CODEX_BIN = '/nonexistent/codex';
  process.env.OPENCODE_BIN = '/nonexistent/opencode';
  delete process.env.AGEAR_SKILLS_DIR;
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
