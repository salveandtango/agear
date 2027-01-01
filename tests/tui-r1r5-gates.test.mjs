import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runMcp } from '../src/commands/mcp.mjs';
import { runApply } from '../src/commands/apply.mjs';
import { saveApplied, saveConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
import { displayPath, lintTuiFrame, plural, stripAnsi } from '../src/core/ui.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import {
  buildDashboardMenuItems,
  buildDashboardState,
  computeState,
  renderDashboardHeader,
} from '../src/tui/dashboard.mjs';
import { runInteractiveDoctor } from '../src/tui/index.mjs';
import { runMcpScreen } from '../src/tui/mcp.mjs';
import { createScriptedTuiIO, selectMenu } from '../src/tui/terminal.mjs';

function makeIsolatedHome() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-r1r5-gates-')));
  const prev = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    AGEAR_REPO: process.env.AGEAR_REPO,
    AGEAR_SKILLS_DIR: process.env.AGEAR_SKILLS_DIR,
    AGEAR_SECRETS_FILE: process.env.AGEAR_SECRETS_FILE,
    NO_COLOR: process.env.NO_COLOR,
  };
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.XDG_CONFIG_HOME = join(root, '.config');
  process.env.XDG_STATE_HOME = join(root, '.local', 'state');
  process.env.XDG_DATA_HOME = join(root, '.local', 'share');
  delete process.env.AGEAR_REPO;
  delete process.env.AGEAR_SKILLS_DIR;
  delete process.env.AGEAR_SECRETS_FILE;
  process.env.NO_COLOR = '1';

  return {
    root,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function initFixtureRepo(root) {
  const repo = join(root, '.agear', 'repo');
  const targetDir = join(root, '.agents', 'skills');
  mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    join(repo, 'skills', 'alpha', 'SKILL.md'),
    '---\nname: alpha\ndescription: Alpha helper skill\n---\n\n# Alpha\n',
    'utf8',
  );
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.email', 'test@example.com'], { cwd: repo });
  runGit(['config', 'user.name', 'Test'], { cwd: repo });
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  saveConfig({
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    syncMode: 'read-write',
    hosts: 'auto',
    skillTargets: [targetDir],
    projects: {},
  });
  saveApplied({ version: 1, skills: {}, extensions: {}, projects: {}, mcp: {} });
  return { repo, targetDir };
}

test('R1: selectMenu highlightRow keeps desc start column identical focused vs unfocused', async () => {
  const items = [
    { value: 'sync', label: 'Sync', badge: 'up to date' },
    { value: 'mcp', label: 'MCP', badge: '3 · 1 secret missing' },
    { value: 'settings', label: 'Settings ›', badge: 'AI tools · repo' },
  ];
  const io = createScriptedTuiIO(['down', 'down', 'escape'], { columns: 80, rows: 24 });
  await selectMenu({
    headerLines: ['  Home'],
    items,
    highlightRow: true,
    io,
  });

  // Check every frame where a row is focused: Sync/MCP/Settings descriptions must start at the exact same column.
  assert.ok(io.frames.length >= 3);
  const descCol = (frame, label, desc) => {
    const line = stripAnsi(frame).split('\n').find(l => l.includes(label) && l.includes(desc));
    assert.ok(line, `expected row containing ${label} and ${desc}`);
    return line.indexOf(desc);
  };
  const syncUnfocused = descCol(io.frames[1], 'Sync', 'up to date');
  const syncFocused = descCol(io.frames[0], 'Sync', 'up to date');
  const mcpFocused = descCol(io.frames[1], 'MCP', '3 · 1 secret missing');
  const settingsFocused = descCol(io.frames[2], 'Settings ›', 'AI tools · repo');
  assert.equal(syncFocused, syncUnfocused, 'focused Sync desc column must match unfocused');
  assert.equal(mcpFocused, syncFocused, 'MCP desc column must align with Sync');
  assert.equal(settingsFocused, syncFocused, 'Settings desc column must align with Sync');
});

test('R2: plural/displayPath helpers and 80x24 frame-scan lint across core screens', async () => {
  assert.equal(plural(0, 'skill'), 'skills');
  assert.equal(plural(1, 'skill'), 'skill');
  assert.equal(plural(2, 'skill'), 'skills');
  assert.equal(plural(1, 'entry', 'entries'), 'entry');
  assert.equal(plural(2, 'entry', 'entries'), 'entries');
  assert.equal(displayPath('/Users/alice/.agear/repo', '/Users/alice'), '~/.agear/repo');
  assert.equal(displayPath('/private/var/folders/ab/cd/T/agear-demo/proj/.claude/skills', '/Users/alice'), '…/proj/.claude/skills');
  assert.equal(displayPath('/tmp/agear-demo/my-app', '/Users/alice'), '…/my-app');

  const { root, restore } = makeIsolatedHome();
  try {
    initFixtureRepo(root);
    runMcp(['add', 'github'], {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envVars: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
      profiles: ['mcp-github'],
      hosts: ['claude'],
      noApply: true,
    });

    const state = buildDashboardState({ checkGhAuth: false });
    const homeHeader = stripAnsi(renderDashboardHeader(state, '0.2.1', { columns: 80 }).join('\n'));
    const homeItems = buildDashboardMenuItems(state)
      .filter(i => !i.spacer && !i.separator)
      .map(i => `${i.label}  ${i.badge ?? ''}  ${i.description ?? ''}`)
      .join('\n');

    const mcpIo = createScriptedTuiIO(['enter', 'escape', 'escape'], { columns: 80, rows: 24 });
    await runMcpScreen({ io: mcpIo });

    const docIo = createScriptedTuiIO(['escape'], { columns: 80, rows: 24 });
    await runInteractiveDoctor({ io: docIo, noFetch: true });

    const browseIo = createScriptedTuiIO(['enter', 'escape', 'escape'], { columns: 80, rows: 24 });
    await runSkillBrowser({ io: browseIo });

    const framesToLint = [
      ['home-header', homeHeader],
      ['home-items', homeItems],
      ...mcpIo.frames.map((f, i) => [`mcp-${i}`, stripAnsi(f)]),
      ...docIo.frames.map((f, i) => [`doctor-${i}`, stripAnsi(f)]),
      ...browseIo.frames.map((f, i) => [`browse-${i}`, stripAnsi(f)]),
    ];

    for (const [name, text] of framesToLint) {
      const checkHeight = name.startsWith('mcp-') || name.startsWith('doctor-') || name.startsWith('browse-');
      const errs = lintTuiFrame(text, { maxRows: checkHeight ? 24 : 0 });
      assert.deepEqual(errs, [], `frame ${name} failed R2 lint: ${errs.join(', ')}`);
      if (name.startsWith('browse-')) {
        assert.doesNotMatch(text, /Tools\s+agents\b/u, 'Skill Detail must use human tool name, not raw "agents"');
      }
    }

    // Explicit negative test: old Doctor frame with mid-word clips MUST fail lintTuiFrame.
    const oldDoctorFrame = [
      '  • Doctor (offline)',
      '  ✓ 10 passed · ! 4 need attention',
      '  ❯ ! Git remote       No "origin" remote URL configured (local-…',
      '    ! Workspace sync   3 uncommitted files',
      '    ! Env credentials  mcp-github [global] missing: GITHUB_PERSO…',
    ].join('\n');
    const negErrors = lintTuiFrame(oldDoctorFrame, { maxRows: 24 });
    assert.ok(negErrors.some(e => e.includes('local-…')), `expected local-… clip error, got ${JSON.stringify(negErrors)}`);
    assert.ok(negErrors.some(e => e.includes('GITHUB_PERSO…')), `expected GITHUB_PERSO… clip error, got ${JSON.stringify(negErrors)}`);
  } finally {
    restore();
  }
});

test('R3: computeState invariants match Status Card and Home menu rows', () => {
  const { root, restore } = makeIsolatedHome();
  try {
    initFixtureRepo(root);
    runMcp(['add', 'github'], {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envVars: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
      profiles: ['mcp-github'],
      hosts: ['claude'],
      noApply: true,
    });
    const state = buildDashboardState({ checkGhAuth: false });
    const summary = computeState(state);
    assert.equal(
      summary.toSync,
      summary.skills.toSync + summary.projects.toSync + summary.mcp.toSync + summary.hostsToSync,
      'total toSync must equal sum of module toSync counts',
    );
    assert.equal(summary.missingSecrets, summary.secrets.missing);
    assert.ok(summary.skills.toSync <= summary.skills.total, `skills.toSync (${summary.skills.toSync}) must be <= total (${summary.skills.total})`);
    assert.ok(summary.projects.toSync <= summary.projects.totalSkills, `projects.toSync (${summary.projects.toSync}) must be <= totalSkills (${summary.projects.totalSkills})`);
    assert.ok(summary.mcp.toSync <= summary.mcp.total, `mcp.toSync (${summary.mcp.toSync}) must be <= total (${summary.mcp.total})`);

    const items = buildDashboardMenuItems(state);
    const syncRow = items.find(i => i.value === 'sync');
    assert.equal(syncRow.badge, summary.toSync > 0 ? `${summary.toSync} to sync` : 'up to date');
    const header = stripAnsi(renderDashboardHeader(state, '0.2.1', { columns: 80 }).join('\n'));
    if (summary.toSync > 0) assert.match(header, new RegExp(`${summary.toSync} to sync`));
    if (summary.missingSecrets > 0) assert.match(header, new RegExp(`${summary.missingSecrets} secret`));
  } finally {
    restore();
  }
});

test('R5: return stack keeps MCP server detail after Set secret, Skill detail after Edit/cancelled Remove, and browser state on Add', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initFixtureRepo(root);
    await runApply({ adopt: true, migrateLegacy: true });
    runMcp(['add', 'github'], {
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      envVars: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
      profiles: ['mcp-github'],
      hosts: ['claude'],
      noApply: true,
    });

    // 1. MCP > github > Set secret stays inside github detail screen and persists secret.
    const mcpIo = createScriptedTuiIO([
      'enter', // open github detail
      'enter', // select Set GITHUB_PERSONAL_ACCESS_TOKEN
      'ghp_test123',
      'enter', // save secret
      'escape', // back to MCP list
      'escape', // exit MCP screen
    ], { columns: 80, rows: 24 });
    const mcpRes = await runMcpScreen({ io: mcpIo });
    assert.equal(mcpRes.quit, false);
    const mcpOut = stripAnsi(mcpIo.frames.join('\n'));
    assert.match(mcpOut, /Saved GITHUB_PERSONAL_ACCESS_TOKEN/);
    const secretsFile = join(root, '.config', 'agear', 'secrets.env');
    assert.match(readFileSync(secretsFile, 'utf8'), /GITHUB_PERSONAL_ACCESS_TOKEN/);

    // 2. Skill detail > [a] Add from Skills list returns browserState preserving query & filter.
    const addIo = createScriptedTuiIO(['a'], { columns: 80, rows: 24 });
    const addRes = await runSkillBrowser({ io: addIo });
    assert.equal(addRes.navigateTo, 'add');
    assert.ok(addRes.browserState);

    // 3. Skill detail > cancel Remove stays on Skill detail (Esc pops 1 level to list, then 1 level to exit).
    const detailIo = createScriptedTuiIO([
      'enter',  // open alpha detail
      'up',     // wrap to Remove (last item)
      'enter',  // press Remove
      'escape', // cancel Remove -> MUST stay on alpha detail!
      'escape', // back to Skills list
      'escape', // exit Skills browser
    ], { columns: 80, rows: 24 });
    const detailRes = await runSkillBrowser({ io: detailIo });
    assert.equal(detailRes.quit, false);
    const lastFrames = detailIo.frames.slice(-3).map(stripAnsi).join('\n---\n');
    assert.match(lastFrames, /alpha/, 'after cancelling Remove, user must remain on alpha detail');
  } finally {
    restore();
  }
});
