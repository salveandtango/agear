import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit } from '../src/core/git.mjs';
import { saveConfig } from '../src/core/config.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import { buildConflictActionItems } from '../src/tui/conflict-flow.mjs';
import {
  buildDashboardMenuItems,
  buildDashboardState,
  computeRecommendation,
  renderDashboardHeader,
} from '../src/tui/dashboard.mjs';
import {
  buildDefaultAppOpenInvocation,
  editFileInExternalEditor,
  openFileInDefaultAppAndWait,
  resolveSmartEditor,
  suspendRawForSubprocess,
} from '../src/tui/external-edit.mjs';
import { buildSecretRecoveryItems, runSecretRecoveryLoop, runTui } from '../src/tui/index.mjs';
import { runMcpScreen } from '../src/tui/mcp.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
import { modeLabel } from '../src/tui/theme.mjs';

function makeIsolatedHome() {
  const root = mkdtempSync(join(tmpdir(), 'agear-v030-ux-'));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevVisual = process.env.VISUAL;
  const prevEditor = process.env.EDITOR;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.VISUAL;
  delete process.env.EDITOR;

  const restore = () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevVisual === undefined) delete process.env.VISUAL;
    else process.env.VISUAL = prevVisual;
    if (prevEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = prevEditor;
    rmSync(root, { recursive: true, force: true });
  };
  return { root, restore };
}

function writeSkill(baseDir, id, description = 'Sample skill description') {
  const dir = join(baseDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n`,
    'utf8',
  );
  return dir;
}

function initTempRepo(root, { withSkill = true } = {}) {
  const repo = join(root, '.agear', 'repo');
  mkdirSync(repo, { recursive: true });
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.name', 'Test User'], { cwd: repo });
  runGit(['config', 'user.email', 'test@example.com'], { cwd: repo });
  if (withSkill) {
    writeSkill(join(repo, 'skills'), 'alpha', 'Alpha helper skill for testing');
  }
  writeFileSync(join(repo, 'README.md'), '# test\n', 'utf8');
  runGit(['add', '.'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  const targetDir = join(root, '.agents', 'skills');
  mkdirSync(targetDir, { recursive: true });
  saveConfig({
    repoPath: repo,
    remote: 'origin',
    tools: ['claude'],
    skillTargets: [targetDir],
    hosts: [],
    projects: {},
  });
  return { repo, targetDir };
}

test('uninitialized First-Run Home is zero-write and shows discovery stats & two primary actions', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    // Create two detected host dirs with a duplicate skill ('dup-skill') and a unique skill ('solo-skill').
    writeSkill(join(root, '.claude', 'skills'), 'dup-skill', 'Duplicate skill in Claude');
    writeSkill(join(root, '.agents', 'skills'), 'dup-skill', 'Duplicate skill in Agents');
    writeSkill(join(root, '.claude', 'skills'), 'solo-skill', 'Unique solo skill');

    const state = buildDashboardState({ checkGhAuth: false });
    assert.equal(state.initialized, false);
    assert.equal(state.counts.scatteredLocalSkills, 2);
    assert.equal(state.counts.duplicateSets, 1);
    assert.ok(state.counts.estimatedTokens > 0);
    assert.ok(state.counts.detectedHostsCount >= 1);
    assert.equal(existsSync(join(root, '.agear')), false, 'First-Run discovery must not create ~/.agear');

    const header = stripAnsi(renderDashboardHeader(state, '0.2.1').join('\n'));
    assert.match(header, /Nothing has been modified or uploaded/);
    assert.match(header, /2 local skills/);
    assert.match(header, /1 duplicate set/);
    assert.match(header, /tokens/);

    const items = buildDashboardMenuItems(state);
    const selectable = items.filter(i => !i.separator);
    assert.equal(selectable[0].value, 'doctor');
    assert.equal(selectable[0].safetyBadge, '[Read-only · no files modified]');
    assert.equal(selectable[1].value, 'onboard');
    assert.equal(selectable[1].safetyBadge, '[Preview first · confirms before writing]');

    // Running runTui() stays on First-Run Home (does NOT jump straight into Step 1/2 wizard).
    const io = createScriptedTuiIO(['enter', 'escape', 'escape'], { columns: 100, rows: 30 });
    await runTui({ io, checkGhAuth: false, updateCheck: { skip: true } });
    const output = stripAnsi(io.frames.join('\n'));
    assert.match(output, /First-Run Home/);
    assert.match(output, /View read-only diagnostics/);
    assert.match(output, /Read-Only Diagnostics \(doctor\)/);
    assert.doesNotMatch(output, /Step 1\/2 — Sync Repository/);
    assert.equal(existsSync(join(root, '.agear')), false, 'Viewing diagnostics from First-Run Home must remain zero-write');
  } finally {
    restore();
  }
});

test('dashboard renders 4 task categories, safety labels, conditional Attention entry, and routes conflicts', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });
    // Apply once so cleanState has zero pending apply/adopt/unenabled noise.
    const { runApply } = await import('../src/commands/apply.mjs');
    await runApply({ adopt: true, migrateLegacy: true });

    const cleanState = buildDashboardState({ checkGhAuth: false });
    const cleanItems = buildDashboardMenuItems(cleanState);
    const cleanSeparators = cleanItems.filter(i => i.separator).map(i => i.separator);
    assert.deepEqual(cleanSeparators, [
      'Sync & Updates',
      'Gear & Projects',
      'Diagnostics & Secrets',
      'Settings',
    ]);
    assert.equal(modeLabel('read-only'), '[Read-only · no file changes]');
    assert.equal(modeLabel('confirm'), '[Preview first · confirms before writing]');

    // When unmanaged projection conflicts exist, Attention routes directly to interactive 'conflicts' resolver.
    const conflictState = {
      ...cleanState,
      totalConflicts: 2,
      counts: { ...cleanState.counts, skillConflicts: 2 },
    };
    const rec = computeRecommendation(conflictState);
    assert.equal(rec.action, 'conflicts', 'totalConflicts > 0 must route to interactive conflict resolver');
    assert.match(rec.label, /2 unmanaged conflict/);

    const conflictItems = buildDashboardMenuItems(conflictState);
    const conflictSeparators = conflictItems.filter(i => i.separator).map(i => i.separator);
    assert.equal(conflictSeparators[0], 'Attention');
  } finally {
    restore();
  }
});

test('external-edit smart editor fallback order, safe default-app open args, and raw-mode restore', async () => {
  // Explicit $VISUAL wins over $EDITOR.
  assert.deepEqual(
    resolveSmartEditor({ env: { VISUAL: 'nvim', EDITOR: 'vim' }, platform: 'darwin', commandExists: () => false }),
    { command: 'nvim', source: 'VISUAL' },
  );
  // Explicit $EDITOR wins over auto-probed GUI editors.
  assert.deepEqual(
    resolveSmartEditor({ env: { EDITOR: 'hx' }, platform: 'darwin', commandExists: () => true }),
    { command: 'hx', source: 'EDITOR' },
  );
  // Zero-config GUI probe order: code -> cursor -> zed.
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'darwin', commandExists: bin => bin === 'code' || bin === 'cursor' }),
    { command: 'code --wait', source: 'auto:code' },
  );
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'darwin', commandExists: bin => bin === 'cursor' || bin === 'zed' }),
    { command: 'cursor --wait', source: 'auto:cursor' },
  );
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'linux', commandExists: bin => bin === 'zed' || bin === 'nano' }),
    { command: 'zed --wait', source: 'auto:zed' },
  );
  // POSIX fallback: nano -> vim.
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'linux', commandExists: bin => bin === 'nano' || bin === 'vim' }),
    { command: 'nano', source: 'auto:nano' },
  );
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'linux', commandExists: bin => bin === 'vim' }),
    { command: 'vim', source: 'auto:vim' },
  );
  // Windows fallback: notepad.exe.
  assert.deepEqual(
    resolveSmartEditor({ env: {}, platform: 'win32', commandExists: () => false }),
    { command: 'notepad.exe', source: 'auto:notepad' },
  );

  // Default-app open invocations stay shell-free and neutralize Windows metacharacters.
  const macOpen = buildDefaultAppOpenInvocation('/tmp/a b.md', { platform: 'darwin' });
  assert.equal(macOpen.command, 'open');
  assert.deepEqual(macOpen.args, ['/tmp/a b.md']);
  assert.equal(macOpen.options.shell, false);

  const linuxOpen = buildDefaultAppOpenInvocation('/tmp/a b.md', { platform: 'linux' });
  assert.equal(linuxOpen.command, 'xdg-open');
  assert.deepEqual(linuxOpen.args, ['/tmp/a b.md']);
  assert.equal(linuxOpen.options.shell, false);

  const winOpen = buildDefaultAppOpenInvocation('C:\\tmp\\a & %TEMP%.md', {
    platform: 'win32',
    env: { ComSpec: 'cmd.exe' },
  });
  assert.equal(winOpen.command, 'cmd.exe');
  assert.equal(winOpen.options.shell, false);
  assert.equal(winOpen.options.windowsVerbatimArguments, true);
  assert.match(winOpen.args[4], /%%cd:~,%TEMP%%cd:~,%/);
  assert.throws(() => buildDefaultAppOpenInvocation('/tmp/bad\nfile.md', { platform: 'darwin' }), TypeError);

  // Raw-mode suspend/resume always restores even when subprocess throws.
  const events = [];
  const fakeIo = {
    exitRaw: () => events.push('exitRaw'),
    enterRaw: () => events.push('enterRaw'),
  };
  await assert.rejects(
    () => suspendRawForSubprocess(fakeIo, () => {
      events.push('run');
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.deepEqual(events, ['exitRaw', 'run', 'enterRaw']);

  // openFileInDefaultAppAndWait detects edits on Enter and cancels cleanly on Esc.
  const { root, restore } = makeIsolatedHome();
  try {
    const file = join(root, 'note.md');
    writeFileSync(file, 'before\n', 'utf8');
    let spawned = null;
    const io = createScriptedTuiIO(['enter'], { columns: 80, rows: 24 });
    const res = await openFileInDefaultAppAndWait(io, file, {
      title: 'Test Open',
      platform: 'darwin',
      spawnFn: (cmd, args, opts) => {
        spawned = { cmd, args, opts };
        writeFileSync(file, 'after\n', 'utf8');
      },
    });
    assert.equal(spawned.cmd, 'open');
    assert.equal(spawned.opts.shell, false);
    assert.equal(res.ok, true);
    assert.equal(res.changed, true);
    assert.equal(res.text, 'after\n');

    const cancelIo = createScriptedTuiIO(['escape'], { columns: 80, rows: 24 });
    const cancelled = await openFileInDefaultAppAndWait(cancelIo, file, {
      platform: 'darwin',
      spawnFn: () => {},
    });
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.cancelled, true);

    // editFileInExternalEditor rejects non-zero exit cleanly.
    const editRes = await editFileInExternalEditor(fakeIo, file, {
      env: { EDITOR: 'fake-editor' },
      spawnFn: () => ({ status: 1 }),
    });
    assert.equal(editRes.ok, false);
    assert.match(editRes.message, /exited with status 1/);
  } finally {
    restore();
  }
});

test('Browse displays scope & token estimate, MCP screen lists servers & navigates to missing env', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });

    // Browse renders scope ('global') and '~Nt' token estimate.
    const browseIo = createScriptedTuiIO(['escape'], { columns: 100, rows: 28 });
    await runSkillBrowser({ io: browseIo });
    const browseText = stripAnsi(browseIo.frames.join('\n'));
    assert.match(browseText, /skill\/alpha/);
    assert.match(browseText, /global/);
    assert.match(browseText, /~\d+t/);
    assert.match(browseText, /e Edit/);
    assert.match(browseText, /o Open/);
    assert.match(browseText, /m Move/);

    // MCP screen displays managed template and navigates to 'env' when missing secret selected.
    const { runMcp } = await import('../src/commands/mcp.mjs');
    runMcp(['add', 'demo'], {
      command: 'node',
      args: ['server.js'],
      envVars: ['DEMO_API_TOKEN'],
      profiles: ['mcp-demo'],
      hosts: ['claude'],
      noApply: true,
    });
    const mcpIo = createScriptedTuiIO(['enter', 'enter'], { columns: 100, rows: 28 });
    const mcpRes = await runMcpScreen({ io: mcpIo });
    const mcpText = stripAnsi(mcpIo.frames.join('\n'));
    assert.match(mcpText, /MCP Server Templates/);
    assert.match(mcpText, /demo/);
    assert.match(mcpText, /missing 1 env/);
    assert.equal(mcpRes.navigateTo, 'env');
    assert.equal(mcpRes.profile, 'mcp-demo');
  } finally {
    restore();
  }
});

test('secret-block recovery loop re-scans after edit and PR-2 extension hooks remain clean', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });
    const fakeSecret = 'sk-' + 'proj-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const flaggedRel = 'skills/alpha/SKILL.md';
    const flaggedAbs = join(repo, flaggedRel);
    writeFileSync(flaggedAbs, `---\nname: alpha\ndescription: test\n---\nkey="${fakeSecret}"\n`, 'utf8');

    let editCall = 0;
    const io = createScriptedTuiIO(['e', 'e'], { columns: 100, rows: 28 });
    const rec = await runSecretRecoveryLoop({
      io,
      repoPath: repo,
      findings: [{ file: flaggedRel, line: 5, rule: 'openai-key' }],
      editFn: async () => {
        editCall += 1;
        if (editCall === 1) {
          // Leave secret in place on first save -> should stay in recovery loop!
          return { ok: true, changed: true };
        }
        // Remove secret on second save -> rescan returns 0 findings -> resolved!
        writeFileSync(flaggedAbs, '---\nname: alpha\ndescription: clean\n---\n', 'utf8');
        return { ok: true, changed: true };
      },
    });
    assert.equal(rec.resolved, true);
    assert.equal(editCall, 2);
    assert.match(stripAnsi(io.frames.join('\n')), /1 secret finding\(s\) still remain/);

    // Verify PR-2 modular extension hooks on both conflict & secret recovery prompts.
    const conflictItems = buildConflictActionItems([{ value: 'local', label: 'Keep local' }], {
      extraActions: [{ value: 'ai', label: '[A] Ask local AI CLI to assist' }],
    });
    assert.equal(conflictItems.at(-1).value, 'ai');

    const secretItems = buildSecretRecoveryItems(['skills/alpha/SKILL.md'], {
      extraActions: [{ value: 'ai', label: '[A] Ask local AI CLI to assist' }],
    });
    assert.ok(secretItems.some(i => i.value === 'ai'));
    assert.equal(readFileSync(flaggedAbs, 'utf8').includes('clean'), true);
  } finally {
    restore();
  }
});
