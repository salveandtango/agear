import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit } from '../src/core/git.mjs';
import { saveConfig } from '../src/core/config.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import { buildConflictActionItems, runConflictResolver } from '../src/tui/conflict-flow.mjs';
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
    assert.match(header, /Read-only scan · 0 files modified/);
    assert.match(header, /2 skills/);
    assert.match(header, /~?\d+t/);

    const items = buildDashboardMenuItems(state);
    const selectable = items.filter(i => !i.separator && !i.spacer);
    assert.equal(selectable[0].value, 'doctor');
    assert.equal(selectable[0].safetyBadge, '[Read-only · no files modified]');
    assert.equal(selectable[1].value, 'onboard');
    assert.equal(selectable[1].safetyBadge, '[Preview first · confirms before writing]');

    // Running runTui() stays on First-Run Home (does NOT jump straight into Step 1/2 wizard)
    // and must NOT write ~/.agear or ~/.local (e.g. update-check.json).
    const io = createScriptedTuiIO(['up', 'enter', 'escape', 'escape'], { columns: 100, rows: 30 });
    await runTui({ io, checkGhAuth: false, updateCheck: { isTTY: true, isGitCheckout: false } });
    const output = stripAnsi(io.frames.join('\n'));
    assert.match(output, /First-Run Home/);
    assert.match(output, /View read-only diagnostics/);
    assert.match(output, /Diagnostics \(doctor · read-only\)/);
    assert.doesNotMatch(output, /Step 1\/2 — Sync Repository/);
    assert.equal(existsSync(join(root, '.agear')), false, 'Viewing diagnostics from First-Run Home must remain zero-write');
    assert.equal(existsSync(join(root, '.local')), false, 'Uninitialized First-Run Home must not create ~/.local state/cache');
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
    const cleanValues = cleanItems.filter(i => !i.separator && !i.spacer).map(i => i.value);
    assert.deepEqual(cleanValues, [
      'sync',
      'update',
      'browse',
      'projects',
      'mcp',
      'doctor',
      'env',
      'settings',
      'quit',
    ]);
    assert.equal(modeLabel('read-only'), '[Read-only · no file changes]');
    assert.equal(modeLabel('confirm'), '[preview first]');

    // When unmanaged projection conflicts exist, top Resolve conflicts item routes to 'conflicts'.
    const conflictState = {
      ...cleanState,
      totalConflicts: 2,
      counts: { ...cleanState.counts, skillConflicts: 2 },
    };
    const rec = computeRecommendation(conflictState);
    assert.equal(rec.action, 'conflicts', 'totalConflicts > 0 must route to interactive conflict resolver');
    assert.match(rec.label, /2 unmanaged conflict/);

    const conflictItems = buildDashboardMenuItems(conflictState);
    assert.equal(conflictItems[0].value, 'conflicts');
    assert.match(conflictItems[0].label, /Resolve 2 conflict/);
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

test('P0-1: runSecretRecoveryLoop uses external physical finding.path and handles sensitive-filename', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });
    const externalDir = join(root, 'external-project', 'skills', 'ext');
    mkdirSync(externalDir, { recursive: true });
    const extSecretFile = join(externalDir, 'SKILL.md');
    const fakeSecret = 'sk-' + 'proj-' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
    writeFileSync(extSecretFile, `---\nname: ext\n---\nkey="${fakeSecret}"\n`, 'utf8');

    let openedPath = null;
    const io = createScriptedTuiIO(['e'], { columns: 100, rows: 28 });
    const rec = await runSecretRecoveryLoop({
      io,
      repoPath: repo,
      findings: [{ file: 'projects/ext-proj/skills/ext/SKILL.md', path: extSecretFile, line: 4, rule: 'openai-key' }],
      editFn: async (_io, filePath) => {
        openedPath = filePath;
        writeFileSync(filePath, '---\nname: ext\n---\nclean\n', 'utf8');
        return { ok: true, changed: true };
      },
    });
    assert.equal(openedPath, extSecretFile, 'must edit the actual physical finding.path');
    assert.equal(rec.resolved, true);

    // sensitive-filename warns user that editing contents cannot clear it and blocks edit launch.
    const envFile = join(externalDir, '.env');
    writeFileSync(envFile, 'FOO=bar\n', 'utf8');
    let editCalled = false;
    const sensIo = createScriptedTuiIO(['e', 'escape'], { columns: 100, rows: 28 });
    const sensRec = await runSecretRecoveryLoop({
      io: sensIo,
      repoPath: repo,
      findings: [{ file: 'projects/ext-proj/skills/ext/.env', path: envFile, line: 0, rule: 'sensitive-filename' }],
      editFn: async () => {
        editCalled = true;
        return { ok: true, changed: true };
      },
    });
    assert.equal(editCalled, false);
    assert.equal(sensRec.resolved, false);
    assert.match(stripAnsi(sensIo.frames.join('\n')), /Sensitive filename detected/);
  } finally {
    restore();
  }
});

test('P0-2: MCP screen detects real conflicts, surfaces invalidTemplates, and uses read-only import preview', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });
    mkdirSync(join(repo, 'mcp'), { recursive: true });
    writeFileSync(join(repo, 'mcp', 'broken.json'), '{ invalid json', 'utf8');

    // Navigate: broken.json (enter -> viewer -> escape), then Preview existing host MCP servers (down, down, enter -> escape), Back (escape).
    const io = createScriptedTuiIO(['enter', 'escape', 'down', 'down', 'enter', 'escape', 'escape'], { columns: 100, rows: 28 });
    await runMcpScreen({ io });
    const text = stripAnsi(io.frames.join('\n'));
    assert.match(text, /broken\.json/);
    assert.match(text, /invalid/);
    assert.doesNotMatch(text, /No MCP templates configured yet/);
    assert.match(text, /Preview existing host MCP servers \(read-only\)/);
    assert.match(text, /MCP Import Preview \(Read-Only\)/);
    assert.doesNotMatch(text, /IMPORT_WRITE_NOT_SUPPORTED/);
  } finally {
    restore();
  }
});

test('P0-3 & P2-3: resolveProjectionEntry dispatches extraActions via hotkey/onSelect without overwriting local file', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo, targetDir } = initTempRepo(root, { withSkill: true });
    const localSkillDir = join(targetDir, 'alpha');
    mkdirSync(localSkillDir, { recursive: true });
    const localSkillMd = join(localSkillDir, 'SKILL.md');
    writeFileSync(localSkillMd, '---\nname: alpha\ndescription: local-only-edit\n---\n', 'utf8');

    let aiCalled = false;
    const io = createScriptedTuiIO(['enter', 'a', 'escape', 'escape'], { columns: 100, rows: 28 });
    await runConflictResolver({
      io,
      entries: [{
        id: 'skill:alpha',
        kind: 'skill-unmanaged',
        file: 'skills/alpha/SKILL.md',
        localPaths: [localSkillDir],
        diff: '- repo\n+ local-only-edit',
      }],
      extraConflictActions: [{
        value: 'ai-assist',
        label: '[a] Ask local AI CLI to assist',
        hotkey: 'a',
        onSelect: async () => {
          aiCalled = true;
          return { status: 'continue', message: 'AI hint ready.' };
        },
      }],
    });
    assert.equal(aiCalled, true, 'extraActions hotkey must invoke onSelect');
    assert.equal(readFileSync(localSkillMd, 'utf8').includes('local-only-edit'), true, 'local file must NOT be overwritten by repo');
  } finally {
    restore();
  }
});

test('P1-2 & P1-3: Browse rejects secret edit without modifying disk, honors allowSecrets & read-only, and reports failed move', async () => {
  const { root, restore } = makeIsolatedHome();
  try {
    const { repo } = initTempRepo(root, { withSkill: true });
    const skillMd = join(repo, 'skills', 'alpha', 'SKILL.md');
    const originalContent = readFileSync(skillMd, 'utf8');
    const fakeSecret = 'sk-' + 'proj-' + 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8';

    // Rejected secret edit must leave original SKILL.md untouched on disk.
    const rejectIo = createScriptedTuiIO(['e', 'escape'], { columns: 100, rows: 28 });
    await runSkillBrowser({
      io: rejectIo,
      editTextFn: async (_io, _initial, { validate }) => {
        try {
          validate(`---\nname: alpha\n---\nkey="${fakeSecret}"\n`);
          return { ok: true, text: 'bad' };
        } catch (err) {
          return { ok: false, kind: 'error', message: err.message };
        }
      },
    });
    assert.equal(readFileSync(skillMd, 'utf8'), originalContent, 'rejected edit must not corrupt SKILL.md on disk');
    assert.match(stripAnsi(rejectIo.frames.join('\n')), /SECRET_DETECTED/);

    // allowSecrets in sync.json allows saving intentionally allowed finding.
    writeFileSync(join(repo, 'sync.json'), JSON.stringify({
      allowSecrets: [{ file: 'skills/alpha/SKILL.md', rule: 'openai-key' }],
    }), 'utf8');
    const allowIo = createScriptedTuiIO(['e', 'escape'], { columns: 100, rows: 28 });
    await runSkillBrowser({
      io: allowIo,
      editTextFn: async (_io, _initial, { validate }) => {
        const nextText = `---\nname: alpha\ndescription: allowed\n---\nkey="${fakeSecret}"\n`;
        validate(nextText);
        return { ok: true, text: nextText };
      },
    });
    assert.match(readFileSync(skillMd, 'utf8'), /description: allowed/);

    // read-only mode blocks editing in Browse.
    saveConfig({
      repoPath: repo,
      remote: 'origin',
      tools: ['claude'],
      skillTargets: [join(root, '.agents', 'skills')],
      hosts: [],
      projects: {},
      syncMode: 'read-only',
    });
    const roIo = createScriptedTuiIO(['e', 'escape'], { columns: 100, rows: 28 });
    await runSkillBrowser({ io: roIo });
    assert.match(stripAnsi(roIo.frames.join('\n')), /Cannot edit SKILL\.md in read-only mode/);

    // Move blocked by DESTINATION_EXISTS shows warning viewer instead of green Moved.
    saveConfig({
      repoPath: repo,
      remote: 'origin',
      tools: ['claude'],
      skillTargets: [join(root, '.agents', 'skills')],
      hosts: [],
      projects: { demo: join(root, 'demo-proj') },
      syncMode: 'read-write',
    });
    mkdirSync(join(repo, 'projects', 'demo', 'skills', 'alpha'), { recursive: true });
    writeFileSync(join(repo, 'projects', 'demo', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n', 'utf8');
    const moveIo = createScriptedTuiIO(['m', 'enter', 'escape', 'escape'], { columns: 100, rows: 28 });
    await runSkillBrowser({ io: moveIo });
    const moveOut = stripAnsi(moveIo.frames.join('\n'));
    assert.match(moveOut, /Cannot Move|Move blocked|already exists/i);
    assert.doesNotMatch(moveOut, /Moved alpha →/);
  } finally {
    restore();
  }
});

test('P1-4 & P2-4: host-only conflict routes to inspect-conflicts, MCP issues surface in header, Add skill restored', () => {
  const { root, restore } = makeIsolatedHome();
  try {
    initTempRepo(root, { withSkill: true });
    const base = buildDashboardState({ checkGhAuth: false });

    // hostConflicts-only -> inspect-conflicts (never empty 'conflicts' resolver).
    const hostOnly = {
      ...base,
      totalConflicts: 1,
      counts: { ...base.counts, skillConflicts: 0, projectConflicts: 0, hostConflicts: 1 },
    };
    assert.equal(computeRecommendation(hostOnly).action, 'inspect-conflicts');

    // MCP issues surface in header & recommendation routes to 'mcp'.
    const mcpIssueState = {
      ...base,
      hasPendingSync: false,
      hasPendingApply: false,
      hasAdoptOrLegacy: false,
      totalConflicts: 0,
      onboarding: { ...base.onboarding, unenabledTargets: [], unboundProjects: [], missingEnvProfiles: [] },
      counts: { ...base.counts, adoptNew: 0, upstreamUpdates: 0, mcpMissingEnv: 2, mcpConflicts: 0, mcpPending: 0 },
    };
    assert.equal(computeRecommendation(mcpIssueState).action, 'mcp');
    const mcpCardHeader = stripAnsi(renderDashboardHeader(mcpIssueState, '0.2.1').join('\n'));
    assert.match(mcpCardHeader, /2 MCP missing env|changes ready/);

    // Compact Home folds Add skill into Skills browser [a] and keeps Home <= 10 rows.
    const menuValues = buildDashboardMenuItems(base).filter(i => !i.separator && !i.spacer).map(i => i.value);
    assert.ok(menuValues.length <= 10, `Compact Home should have <= 10 rows, got ${menuValues.length}`);
    assert.ok(menuValues.includes('settings'), 'Settings › sub-menu must exist');
    assert.equal(menuValues.includes('diff'), false, 'Standalone Diff should be folded into Sync preview');
  } finally {
    restore();
  }
});

test('P2-1 & P2-2: Windows quoting/leading-dash/%, async spawn error, and signal exit message', async () => {
  // Forward-slash, leading-dash, space, and % paths on Windows are resolved & always double-quoted.
  const winDash = buildDefaultAppOpenInvocation('-weird/path with %VAR%.md', {
    platform: 'win32',
    env: { ComSpec: 'cmd.exe' },
  });
  assert.equal(winDash.command, 'cmd.exe');
  assert.equal(winDash.options.shell, false);
  assert.equal(winDash.options.windowsVerbatimArguments, true);
  assert.match(winDash.args[4], /^"start "" ".*%%cd:~,%VAR%%cd:~,%.*""$/);

  // Async spawn 'error' fails immediately instead of hanging on wait prompt.
  const { root, restore } = makeIsolatedHome();
  try {
    const file = join(root, 'a.md');
    writeFileSync(file, 'hello\n', 'utf8');
    const io = createScriptedTuiIO([], { columns: 80, rows: 24 });
    const openErr = await openFileInDefaultAppAndWait(io, file, {
      platform: 'linux',
      spawnFn: () => {
        const ee = new EventEmitter();
        ee.unref = () => {};
        queueMicrotask(() => ee.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })));
        return ee;
      },
    });
    assert.equal(openErr.ok, false);
    assert.match(openErr.message, /Could not open default app/);

    // Signal exit displays signal name instead of 'status unknown'.
    const sigRes = await editFileInExternalEditor({ exitRaw() {}, enterRaw() {} }, file, {
      env: { EDITOR: 'fake' },
      spawnFn: () => ({ status: null, signal: 'SIGTERM' }),
    });
    assert.equal(sigRes.ok, false);
    assert.match(sigRes.message, /signal SIGTERM/);
  } finally {
    restore();
  }
});

test('Style A regression: minimal textPrompt, human-friendly status labels, and Doctor sub-item Enter no-op', async () => {
  const { textPrompt } = await import('../src/tui/terminal.mjs');
  const { formatSkillStatusForTui } = await import('../src/tui/browser.mjs');
  const { runInteractiveDoctor } = await import('../src/tui/index.mjs');

  // 1. Minimal textPrompt omits "Enter submit · Esc back"
  const pIo = createScriptedTuiIO(['escape'], { columns: 80, rows: 24 });
  await textPrompt({
    title: 'Join External Repo',
    promptLabel: 'Repo URL / path:',
    placeholder: 'https://github.com/team/skills.git',
    io: pIo,
  });
  const pFrame = stripAnsi(pIo.frames[0] || '');
  assert.match(pFrame, /Example: https:\/\/github\.com\/team\/skills\.git/);
  assert.doesNotMatch(pFrame, /Enter submit/);
  assert.doesNotMatch(pFrame, /Esc back/);

  // 2. Human-friendly browser status labels
  assert.equal(formatSkillStatusForTui('synced').label, '● synced');
  assert.equal(formatSkillStatusForTui('needs-link').label, '● pending sync');
  assert.equal(formatSkillStatusForTui('needs-copy').label, '● pending sync');
  assert.equal(formatSkillStatusForTui('adoptable,needs-copy').label, '● pending sync');
  assert.equal(formatSkillStatusForTui('adoptable').label, '● local only');
  assert.equal(formatSkillStatusForTui('unmanaged-conflict').label, '● conflict');
  assert.equal(formatSkillStatusForTui('stale-removed').label, '● removed');

  // 3. Doctor sub-item Enter stays inside sub-view until Esc returns strictly 1 level
  const { root, restore } = makeIsolatedHome();
  try {
    writeSkill(join(root, '.claude', 'skills'), 'dup-a', 'Dup A');
    writeSkill(join(root, '.agents', 'skills'), 'dup-a', 'Dup A');
    const docIo = createScriptedTuiIO([
      'down', 'down', 'enter', // open a check detail sub-view
      'enter',                 // Enter on info row MUST NOT exit sub-view!
      'escape',                // Esc returns strictly to Doctor summary
      'escape',                // Esc exits Doctor cleanly
    ], { columns: 80, rows: 24 });
    const res = await runInteractiveDoctor({ io: docIo, noFetch: true });
    assert.equal(res.quit, false);
    const tailFrames = docIo.frames.map(stripAnsi);
    assert.ok(tailFrames.some(f => f.includes('Back to Doctor summary')), 'expected sub-view open');
    assert.ok(tailFrames.at(-1).includes('Diagnostics (doctor'), 'expected return to Doctor summary before exit');
  } finally {
    restore();
  }
});

test('Cook audit regressions: highlight alignment, <=88 width, singular conflict, amber icon', async () => {
  const { selectMenu } = await import('../src/tui/terminal.mjs');

  // 1. Zero 1-column jitter between focused full-row highlight and unfocused rows
  const alignIo = createScriptedTuiIO(['down', 'escape'], { columns: 100, rows: 30 });
  await selectMenu({
    headerLines: ['  Header'],
    items: [
      { value: 'a', label: 'Sync', badge: 'up to date', badgeTone: 'muted' },
      { value: 'b', label: 'Skills', badge: '2 global', badgeTone: 'muted' },
    ],
    showDetailBox: false,
    highlightRow: true,
    io: alignIo,
  });
  const f0 = stripAnsi(alignIo.frames[0] || '').split('\n');
  const syncCol0 = f0.find(l => l.includes('Sync')).indexOf('Sync');
  const skillsCol0 = f0.find(l => l.includes('Skills')).indexOf('Skills');
  assert.equal(syncCol0, skillsCol0, `Expected identical start column (Sync=${syncCol0}, Skills=${skillsCol0})`);

  const f1 = stripAnsi(alignIo.frames[1] || '').split('\n');
  const syncCol1 = f1.find(l => l.includes('Sync')).indexOf('Sync');
  const skillsCol1 = f1.find(l => l.includes('Skills')).indexOf('Skills');
  assert.equal(syncCol1, skillsCol1, `Expected identical start column after down (Sync=${syncCol1}, Skills=${skillsCol1})`);
  assert.equal(syncCol0, syncCol1, 'Focused and unfocused label columns must never shift');

  // 2. Unified maxWidth <= 88 on 100x30 Home rounded status card & dividers
  const pendingState = {
    initialized: true,
    cfg: { syncMode: 'read-write', repoPath: '/tmp/r' },
    remoteUrl: 'https://github.com/acme/skills.git',
    branch: 'main',
    merging: false,
    totalConflicts: 0,
    localUnits: ['skills/a/SKILL.md'],
    onboarding: { unenabledTargets: [], unboundProjects: [], missingEnvProfiles: [] },
    counts: {
      totalSkills: 2, syncedSkills: 2, totalProjectSkills: 0, boundProjects: 0,
      projectLocalModified: 0, locallyDeleted: 0, adoptNew: 0, upstreamUpdates: 0,
      projectUntrackedSkills: 0, mcpServers: 0, mcpMissingEnv: 0, mcpConflicts: 0,
      mcpPending: 0, danglingEnvProfiles: 0, estimatedTokens: 80,
    },
  };
  const card = renderDashboardHeader(pendingState, '0.2.1', { columns: 100 });
  const topPlain = stripAnsi(card[0]);
  assert.ok(topPlain.trimEnd().length <= 90, `Rounded card width exceeded 88 (+2 indent): ${topPlain.length}`);
  assert.match(stripAnsi(card[1]), /↑/, 'Pending changes card must use amber ↑ icon instead of ×');

  // 3. Singular/plural conflict label without redundant badge
  const oneConflict = buildDashboardMenuItems({
    ...pendingState,
    merging: true,
    conflicts: ['skills/a/SKILL.md'],
    totalConflicts: 1,
  });
  assert.equal(oneConflict[0].label, 'Resolve 1 merge conflict');
  assert.equal(oneConflict[0].badge, undefined);

  // 4. Status card visible width === sub-page divider visible width at columns = 100
  const divIo = createScriptedTuiIO(['escape'], { columns: 100, rows: 30 });
  await selectMenu({
    headerLines: ['  Subpage'],
    items: [{ value: 'a', label: 'Item A', description: 'desc' }],
    showDetailBox: true,
    io: divIo,
  });
  const divLine = stripAnsi(divIo.frames[0] || '').split('\n').find(l => l.includes('────────'));
  assert.equal(topPlain.trim().length, divLine.trim().length, `Card width (${topPlain.trim().length}) must equal divider width (${divLine.trim().length})`);
});
