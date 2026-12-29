import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { getKnownUpstreamUpdates, refreshUpstreamUpdateCache, saveUpstreamUpdateCache } from '../src/core/upstream.mjs';
import { buildDashboardMenuItems, buildDashboardState, computeRecommendation } from '../src/tui/dashboard.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';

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
  const separators = menu.filter(i => i.separator).map(i => i.separator);
  assert.ok(separators.includes('Sync & Updates'));
  assert.ok(separators.includes('Gear & Projects'));
  assert.ok(separators.includes('Diagnostics & Secrets'));
  assert.ok(separators.includes('Settings'));
  const menuValues = menu.filter(i => !i.separator && i.value !== 'quit').map(i => i.value);
  for (const required of ['sync', 'update', 'diff', 'browse', 'projects', 'mcp', 'doctor', 'env', 'ai-tools', 'onboard', 'completion', 'self-update']) {
    assert.ok(menuValues.includes(required), `missing dashboard item: ${required}`);
  }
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

test('skill named "prototype" updates and syncs cleanly end-to-end while dashboard badges use singular/plural ("1 update" vs "2 updates")', async t => {
  const { root, repo } = setupEnv(t, 'agear-prototype-skill-');
  const upBare = join(root, 'up-proto.git');
  const upWork = join(root, 'up-proto-work');
  const upOtherBare = join(root, 'up-other.git');
  const upOtherWork = join(root, 'up-other-work');
  runGit(['init', '--bare', '-b', 'main', upBare], { cwd: root });
  runGit(['clone', upBare, upWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upWork });
  mkdirSync(join(upWork, 'skills', 'engineering', 'prototype'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'engineering', 'prototype', 'SKILL.md'), '---\nname: prototype\n---\n# proto v1\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v1'], { cwd: upWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upWork });

  runGit(['init', '--bare', '-b', 'main', upOtherBare], { cwd: root });
  runGit(['clone', upOtherBare, upOtherWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upOtherWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upOtherWork });
  mkdirSync(join(upOtherWork, 'skills', 'engineering', 'other-skill'), { recursive: true });
  writeFileSync(join(upOtherWork, 'skills', 'engineering', 'other-skill', 'SKILL.md'), '---\nname: other-skill\n---\n# other v1\n');
  runGit(['add', '-A'], { cwd: upOtherWork });
  runGit(['commit', '-m', 'v1'], { cwd: upOtherWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upOtherWork });

  await runCli(['init', '--no-agear-skill']);
  await runCli(['add', upBare, '--subpath', 'skills/engineering/prototype']);
  await runCli(['sync']);

  // Single skill uses global scope badge ("1 global").
  const oneSkillDash = buildDashboardState();
  assert.equal(oneSkillDash.counts.totalSkills, 1);
  assert.equal(oneSkillDash.counts.syncedSkills, 1);
  const oneSkillMenu = buildDashboardMenuItems(oneSkillDash);
  assert.equal(oneSkillMenu.find(i => i.value === 'browse')?.badge, '1 global');

  // Add second upstream skill (separate repo so updating prototype yields exactly 1 update) and built-in agear skill.
  await runCli(['add', upOtherBare, '--subpath', 'skills/engineering/other-skill']);
  await runCli(['add', 'agear']);
  await runCli(['sync']);

  const upstreamsPath = join(repo, 'upstreams.json');
  const upstreamsRawClean = readFileSync(upstreamsPath, 'utf8');
  const upstreamsBefore = JSON.parse(upstreamsRawClean);
  const builtinUpdatedAtBefore = upstreamsBefore.skills.agear.updatedAt;
  assert.ok(builtinUpdatedAtBefore);

  // Inject poisoned constructor entry into raw upstreams.json; cache & update checks must never surface it.
  upstreamsBefore.skills.constructor = {
    source: 'evil/constructor',
    url: upBare,
    subpath: 'skills/engineering/prototype',
    commit: '0000000000000000000000000000000000000000',
  };
  writeFileSync(upstreamsPath, JSON.stringify(upstreamsBefore, null, 2));
  assert.equal((await refreshUpstreamUpdateCache(repo, { force: true })).some(u => u.id === 'constructor'), false);
  assert.equal(getKnownUpstreamUpdates(repo).some(u => u.id === 'constructor'), false);
  assert.equal(Object.prototype.polluted, undefined);
  writeFileSync(upstreamsPath, upstreamsRawClean);

  // Push v2 for prototype only -> dashboard shows singular "1 update".
  writeFileSync(join(upWork, 'skills', 'engineering', 'prototype', 'SKILL.md'), '---\nname: prototype\n---\n# proto v2\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'proto v2'], { cwd: upWork });
  runGit(['push'], { cwd: upWork });

  await runCli(['update', '--check']);
  const oneUpdateDash = buildDashboardState();
  assert.equal(oneUpdateDash.counts.upstreamUpdates, 1);
  const oneRec = computeRecommendation(oneUpdateDash);
  const oneMenu = buildDashboardMenuItems(oneUpdateDash);
  assert.equal(oneRec.badge, '1 update');
  assert.equal(oneMenu.find(i => i.value === 'sync')?.badge, '1 update');
  assert.equal(oneMenu.find(i => i.value === 'browse')?.badge, '3 global');
  assert.doesNotMatch(JSON.stringify(oneMenu), /1 updates/);

  // Push v2 for other-skill too -> dashboard shows plural "2 updates".
  writeFileSync(join(upOtherWork, 'skills', 'engineering', 'other-skill', 'SKILL.md'), '---\nname: other-skill\n---\n# other v2\n');
  runGit(['add', '-A'], { cwd: upOtherWork });
  runGit(['commit', '-m', 'other v2'], { cwd: upOtherWork });
  runGit(['push'], { cwd: upOtherWork });

  await runCli(['update', '--check']);
  const twoUpdateDash = buildDashboardState();
  assert.equal(twoUpdateDash.counts.upstreamUpdates, 2);
  assert.equal(computeRecommendation(twoUpdateDash).badge, '2 updates');
  assert.equal(buildDashboardMenuItems(twoUpdateDash).find(i => i.value === 'sync')?.badge, '2 updates');

  // Sync pulls both updates cleanly, preserves unchanged builtin:agear updatedAt, and clears dashboard pending count.
  const syncRes = await runCliResult(['sync', '--with-updates', '-j']);
  const syncJson = JSON.parse(syncRes.text);
  assert.equal(syncJson.upstreamErrors, undefined);
  assert.deepEqual(syncJson.updatedUpstreams.map(u => u.id).sort(), ['other-skill', 'prototype']);
  assert.match(readFileSync(join(repo, 'skills', 'prototype', 'SKILL.md'), 'utf8'), /# proto v2/);
  assert.match(readFileSync(join(repo, 'skills', 'other-skill', 'SKILL.md'), 'utf8'), /# other v2/);
  const upstreamsAfter = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
  assert.equal(upstreamsAfter.skills.agear.updatedAt, builtinUpdatedAtBefore);
  assert.equal(buildDashboardState().counts.upstreamUpdates, 0);
});

test('sync --with-updates and TUI Sync Complete surface upstream update errors in red without spuriously committing upstreams.json', async t => {
  const { root, repo } = setupEnv(t, 'agear-sync-up-err-');
  const remoteBare = join(root, 'origin.git');
  const upBare = join(root, 'up-err.git');
  const upWork = join(root, 'up-err-work');
  runGit(['init', '--bare', '-b', 'main', remoteBare], { cwd: root });
  runGit(['init', '--bare', '-b', 'main', upBare], { cwd: root });
  runGit(['clone', upBare, upWork], { cwd: root });
  runGit(['config', 'user.name', 'author'], { cwd: upWork });
  runGit(['config', 'user.email', 'a@example.com'], { cwd: upWork });

  mkdirSync(join(upWork, 'skills', 'broken-skill'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'broken-skill', 'SKILL.md'), '---\nname: broken-skill\n---\n# v1\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'v1'], { cwd: upWork });
  const v1Commit = runGit(['rev-parse', 'HEAD'], { cwd: upWork }).stdout.trim();
  runGit(['push', '-u', 'origin', 'main'], { cwd: upWork });

  await runCli(['init', remoteBare]);
  await runCli(['add', 'agear']);
  await runCli(['add', upBare, '--subpath', 'skills/broken-skill']);
  await runCli(['sync']);

  // Upstream removes SKILL.md on v2 so update fails.
  rmSync(join(upWork, 'skills', 'broken-skill', 'SKILL.md'));
  writeFileSync(join(upWork, 'skills', 'broken-skill', 'README.md'), 'removed\n');
  runGit(['add', '-A'], { cwd: upWork });
  runGit(['commit', '-m', 'remove skill'], { cwd: upWork });
  const v2Commit = runGit(['rev-parse', 'HEAD'], { cwd: upWork }).stdout.trim();
  runGit(['push'], { cwd: upWork });

  saveUpstreamUpdateCache(repo, [{
    id: 'broken-skill',
    source: upBare,
    from: v1Commit.slice(0, 8),
    to: v2Commit.slice(0, 8),
    toCommit: v2Commit,
  }]);

  const headBefore = runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const upstreamsRawBefore = readFileSync(join(repo, 'upstreams.json'), 'utf8');

  // Enable TTY color state without FORCE_COLOR to exercise sync-worker color propagation too.
  const prevTerm = process.env.TERM;
  const prevForce = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  const prevIsTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  process.env.TERM = 'xterm-256color';
  delete process.env.FORCE_COLOR;
  delete process.env.NO_COLOR;
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  t.after(() => {
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
    if (prevIsTty) Object.defineProperty(process.stdout, 'isTTY', prevIsTty);
    else delete process.stdout.isTTY;
  });

  const io = createScriptedTuiIO(['enter', 'enter', 'enter', 'escape'], { columns: 116, rows: 24 });
  await runCli(['tui'], { tuiIO: io, offlineUpstreamCheck: true });

  // No spurious commit or dirtying of upstreams.json on no-op builtin + failed upstream update.
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(), headBefore);
  assert.equal(readFileSync(join(repo, 'upstreams.json'), 'utf8'), upstreamsRawBefore);

  const resultFrame = io.frames.find(f => /Sync Complete \(with upstream errors\)/.test(stripAnsi(f)));
  assert.ok(resultFrame, 'expected Sync Complete (with upstream errors) viewer frame');
  const sgrCodes = [...new Set([...resultFrame.matchAll(/\x1b\[([0-9;]*)m/gu)].flatMap(m => (m[1] || '0').split(';')))];
  assert.deepEqual(
    sgrCodes.filter(c => !['0', '1', '2', '31', '32', '33', '37'].includes(c)),
    [],
    `unexpected SGR codes in Sync Complete (with upstream errors): ${sgrCodes.join(', ')}`,
  );
  assert.match(resultFrame, /\x1b\[33m!\x1b\[0m \x1b\[1m\x1b\[37mSync Complete \(with upstream errors\)\x1b\[0m/);
  assert.match(resultFrame, /\x1b\[31m×\x1b\[0m \x1b\[31mFailed to update 1 upstream skill\(s\):\x1b\[0m/);
  const resultLines = resultFrame.split('\n');
  const errStart = resultLines.findIndex(l => /Failed to update 1 upstream skill\(s\):/.test(stripAnsi(l)));
  const errEnd = resultLines.findIndex((l, idx) => idx > errStart && !l.trim());
  assert.ok(errStart >= 0 && errEnd > errStart, 'expected wrapped error block before Applied workspace projection');
  const errLines = resultLines.slice(errStart, errEnd);
  for (const line of errLines) {
    assert.match(line, /^\s*(?:\x1b\[31m[^\x1b]+\x1b\[0m\s*)+$/, `expected strictly red ANSI styling on error line: ${JSON.stringify(line)}`);
  }
  assert.match(
    stripAnsi(errLines.join('\n')).replace(/\s+/gu, ' '),
    /Failed to update 1 upstream skill\(s\): skill\/broken-skill: upstream subpath "skills\/broken-skill" no longer contains SKILL\.md in /,
  );

  // JSON sync surfaces upstreamErrors in payload and warnings without ANSI codes.
  const jsonRes = await runSync({ withUpdates: true, json: true });
  assert.doesNotMatch(jsonRes.text, /\x1b\[/);
  const jsonPayload = JSON.parse(jsonRes.text);
  assert.equal(jsonPayload.upstreamErrors.length, 1);
  assert.match(jsonPayload.upstreamErrors[0], /no longer contains SKILL\.md/);
  assert.equal(jsonPayload.warnings.length, 1);
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(), headBefore);
  assert.equal(readFileSync(join(repo, 'upstreams.json'), 'utf8'), upstreamsRawBefore);
});
