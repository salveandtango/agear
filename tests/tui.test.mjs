import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
import { AGEAR_ASCII_ICON_LINES } from '../src/core/ui.mjs';
import { buildDashboardState, computeRecommendation, renderDashboardHeader } from '../src/tui/dashboard.mjs';
import { createScriptedTuiIO, parseKeyChunk } from '../src/tui/terminal.mjs';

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

test('parseKeyChunk normalizes arrows, enter, escape, space, backspace, ctrl-c, and text', () => {
  assert.deepEqual(
    parseKeyChunk('\x1b[A\x1b[B\r\n \x7f\x1b\u0003a').map(e => e.name),
    ['up', 'down', 'enter', 'space', 'backspace', 'escape', 'ctrl-c', 'char']
  );
  assert.equal(parseKeyChunk('x')[0].char, 'x');
});

test('bare agear falls back to help in non-TTY, exposes tui/onboard/setup help, and rejects non-TTY tui/onboard', async () => {
  const helpOut = await runCli([], { interactive: false });
  assert.match(helpOut, /Core Commands:/);
  assert.match(helpOut, /Advanced & Maintenance:/);
  assert.match(helpOut, /onboard \(alias: setup\)/);
  assert.match(await runCli(['tui', '-h']), /Usage: agear tui/);
  assert.match(await runCli(['onboard', '-h']), /Usage: agear onboard/);
  assert.match(await runCli(['setup', '-h']), /Usage: agear onboard/);

  await assert.rejects(
    () => runCli(['tui'], { tuiIO: { interactive: false } }),
    /Interactive TUI requires a TTY terminal/
  );
  await assert.rejects(
    () => runCli(['onboard'], { tuiIO: { interactive: false } }),
    /Interactive setup wizard requires a TTY terminal/
  );
});

test('fresh machine TUI recommends Setup Wizard, completes onboarding with preview+confirm, and refreshes dashboard live', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-onboard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareRemote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', bareRemote]);

  // Simulate detected Claude Code dir + one untracked local skill + one messy folder
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.agents', 'skills', 'hello-skill'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'hello-skill', 'SKILL.md'), '---\nname: hello-skill\ndescription: Greeting helper\n---\n# Hello\n');
  mkdirSync(join(home, '.agents', 'skills', 'messy-notes'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'messy-notes', 'readme.txt'), 'not a skill\n');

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

  // Before onboarding: uninitialized dashboard recommends Start Setup Wizard
  const beforeState = buildDashboardState();
  assert.equal(beforeState.initialized, false);
  assert.equal(computeRecommendation(beforeState).action, 'onboard');

  // Scripted interactive TUI journey (First-Run Home -> guided setup):
  // 0. First-Run Home: move down to Start guided setup -> Enter
  // 1. Step 1/2: type bareRemote + Enter
  // 2. Step 2/2: unified AI tools (claude detected & pre-checked!) -> Enter (single atomic init+save+apply)
  // 3. Lands directly on live refreshed dashboard -> Esc to quit
  const tuiIO = createScriptedTuiIO([
    'down', 'enter',
    ...bareRemote.split(''), 'enter',
    'enter',
    'escape',
  ]);

  await runCli([], { tuiIO });

  // Verify config and workspace were created and projected directly to detected AI tool (~/.claude/skills)
  const cfg = loadConfig();
  assert.ok(cfg.tools.includes('claude'));
  assert.ok(cfg.skillTargets.some(p => p.replaceAll('\\', '/').endsWith('/.claude/skills')));
  assert.ok(existsSync(join(home, '.local', 'state', 'agear', 'repo', '.git')));

  // Verify 2-step flow, [detected] tool hints, and live dashboard rendered (no confirmation fatigue or summary wall!)
  const combined = tuiIO.frames.join('\n');
  assert.match(combined, /Step 1\/2 — Sync Repository/);
  assert.match(combined, /Step 2\/2 — AI Tools on This Machine/);
  assert.match(combined, /Claude Code \(claude\).*\[detected\]/);
  assert.doesNotMatch(combined, /Confirm Step 1/);
  assert.doesNotMatch(combined, /Setup Wizard Complete/);
  assert.match(combined, /Interactive Control Center/);
});

test('agear onboard (and setup alias) is re-runnable on an already configured machine without losing repo data', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-rerun-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareA = join(root, 'remote-a.git');
  const bareB = join(root, 'remote-b.git');
  runGit(['init', '--bare', '-b', 'main', bareA]);
  runGit(['init', '--bare', '-b', 'main', bareB]);
  mkdirSync(home, { recursive: true });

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

  await runCli(['init', bareA]);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'keep-me'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'keep-me', 'SKILL.md'), '---\nname: keep-me\n---\n# Keep\n');
  await runCli(['sync']);

  // Re-run via `agear setup`: replace pre-filled bareA with bareB, accept AI tools in 2 steps (no confirm fatigue)
  const clearPreFilled = Array(bareA.length).fill('backspace');
  const tuiIO = createScriptedTuiIO([
    ...clearPreFilled, ...bareB.split(''), 'enter',
    'enter',           // Step 2/2: finish & apply
  ]);

  const setupOut = await runCli(['setup'], { tuiIO });
  assert.match(setupOut, /Setup complete/);

  assert.equal(loadConfig().ai, undefined);
  assert.match(readFileSync(join(repo, 'skills', 'keep-me', 'SKILL.md'), 'utf8'), /# Keep/);
  const remoteOut = await runCli(['config', 'get', 'remote']);
  assert.equal(remoteOut.trim(), bareB);
});

test('Unified confirmation defaults to Confirm (Esc cancels, Enter confirms), and Browse search & remove refresh dashboard', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-safety-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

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

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'alpha-git'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha-git', 'SKILL.md'), '---\nname: alpha-git\ndescription: Git workflow helper\n---\n# Alpha\n');
  mkdirSync(join(repo, 'skills', 'beta-docs'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta-docs', 'SKILL.md'), '---\nname: beta-docs\ndescription: Docs helper\n---\n# Beta\n');
  await runCli(['sync']);

  // 1. Test Esc cancellation on remove inside browser:
  // Clean initialized 4-category dashboard: Sync(0), Update(1), Diff(2), Skills(3)
  // Inside skill actions: Edit(0), Open(1), Move(2), Diff(3), Remove(4)
  const cancelIO = createScriptedTuiIO([
    'down', 'down', 'down', 'enter',         // open Skills (Browse)
    '/', ...'beta'.split(''), 'enter',       // live search "beta" -> Enter focuses filtered list (beta-docs)
    'enter',                                 // open detail actions for beta-docs
    'down', 'down', 'down', 'down', 'enter', // pick Remove (index 4: edit, open, move, diff, remove)
    'escape',                                // Esc on confirmAction -> cancels and stays in Browse
    'escape',                                // exit browser -> back to dashboard
    'escape',                                // exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: cancelIO });

  // beta-docs MUST still exist because Esc cancelled!
  assert.ok(existsSync(join(repo, 'skills', 'beta-docs', 'SKILL.md')));
  assert.match(cancelIO.frames.join('\n'), /Confirm Removal: skill\/beta-docs/);

  // 2. Now confirm removal with Enter (Confirm is highlighted by default) and verify dashboard stays open and refreshes count to 1/1 synced!
  const confirmIO = createScriptedTuiIO([
    'down', 'down', 'down', 'enter',         // open Skills (Browse)
    '/', ...'beta'.split(''), 'enter',       // search "beta" -> focuses list (beta-docs)
    'enter',                                 // open detail actions for beta-docs
    'down', 'down', 'down', 'down', 'enter', // Remove -> confirmAction (Confirm highlighted by default)
    'enter',                                 // Enter confirms deletion -> returns directly to Browse
    'escape',                                // back to refreshed dashboard!
    'escape',                                // exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: confirmIO });

  assert.equal(existsSync(join(repo, 'skills', 'beta-docs')), false);
  assert.ok(existsSync(join(repo, 'skills', 'alpha-git', 'SKILL.md')));
  const lastDashboardFrame = confirmIO.frames.at(-1);
  assert.match(lastDashboardFrame, /Global\s+1\/1/);
});

test('TUI Manage projects: one pasted path -> single preview -> Enter confirms (root inferred from custom skill dir), Esc cancels', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-proj-add-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const myApp = join(root, 'my-web-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(myApp, '.agents', 'skills', 'app-lint'), { recursive: true });
  writeFileSync(join(myApp, '.agents', 'skills', 'app-lint', 'SKILL.md'), '---\nname: app-lint\ndescription: App lint rules\n---\n# Lint\n');
  mkdirSync(join(myApp, 'docs', 'ai-skills', 'app-deploy'), { recursive: true });
  writeFileSync(join(myApp, 'docs', 'ai-skills', 'app-deploy', 'SKILL.md'), '---\nname: app-deploy\ndescription: App deploy helper\n---\n# Deploy\n');
  mkdirSync(join(myApp, '.git'), { recursive: true });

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

  // 1. Open Projects (Sync 0, Update 1, Diff 2, Skills 3, Add skill 4, Projects 5; +1 when Attention is present)
  const cancelIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Projects (index 6 with Attention)
    'enter',                                 // + Add a local project (paste one path)
    ...myApp.split(''), 'enter',             // Path
    'escape',                                // Cancel on the single preview screen
    'escape',                                // Back to dashboard
    'escape',                                // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: cancelIO });

  assert.equal(Object.keys(loadConfig().projects).length, 0);
  assert.equal(existsSync(join(repo, 'projects', 'my-web-app')), false);
  const cancelPreview = cancelIO.frames.find(f => /Add Project "my-web-app"/.test(f));
  assert.ok(cancelPreview, 'single preview screen is shown after the path prompt');
  assert.match(cancelPreview, /Skill dirs: {3}\.agents\/skills/);

  // 2. Paste only the custom skill dir: root (nearest .git), name, and skill dirs are inferred; Enter confirms
  const confirmIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Projects (index 6 with Attention)
    'enter',                                 // + Add a local project (paste one path)
    ...join(myApp, 'docs', 'ai-skills').split(''), 'enter', // Path to a custom skill dir inside the project
    'enter',                                 // Preview defaults to confirm -> Enter adds the project
    'enter',                                 // Dismiss outputViewer
    'escape',                                // Back from Projects manager to dashboard
    'escape',                                // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: confirmIO });

  const preview = confirmIO.frames.find(f => /Add Project "my-web-app"/.test(f));
  assert.match(preview, /Inferred from: skill dir/);
  assert.match(preview, /Skills to import \(2\)/);
  assert.doesNotMatch(confirmIO.frames.join('\n'), /Project Identifier in Sync Repo|Skill Subdirectories for/);

  const cfg = loadConfig();
  assert.equal(cfg.projects['my-web-app'], myApp);
  assert.deepEqual(cfg.projectSkillTargets['my-web-app'], ['.agents/skills', 'docs/ai-skills']);
  assert.equal(existsSync(join(repo, 'projects', 'my-web-app', 'skills', 'app-lint', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'my-web-app', 'skills', 'app-deploy', 'SKILL.md')), true);
  // Both skills should be mirrored across both configured project skill directories!
  assert.equal(existsSync(join(myApp, '.agents', 'skills', 'app-deploy', 'SKILL.md')), true);
  assert.equal(existsSync(join(myApp, 'docs', 'ai-skills', 'app-lint', 'SKILL.md')), true);

  const lastFrame = confirmIO.frames.at(-1);
  assert.match(lastFrame, /Projects 1 \(2 skills\)/);
});

test('TUI dashboard recommends "Sync to adopt", cancels from the single sync preview without side effects, adopts on one Enter, and browses/removes project skills safely', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-proj-lifecycle-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const projDir = join(root, 'billing-ui');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(projDir, '.agents', 'skills', 'bill-ui'), { recursive: true });
  writeFileSync(join(projDir, '.agents', 'skills', 'bill-ui', 'SKILL.md'), '---\nname: bill-ui\ndescription: Billing UI guide\n---\n# Bill UI\n');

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
  await runCli(['project', 'bind', 'billing-ui', projDir]);
  await runCli(['sync', '--no-adopt-new']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const stateBefore = buildDashboardState();
  assert.equal(stateBefore.counts.projectUntrackedSkills, 1);
  assert.equal(stateBefore.counts.adoptNew, 1);
  const rec = computeRecommendation(stateBefore);
  assert.equal(rec.action, 'sync');
  assert.match(rec.label, /Sync to adopt 1 new skill/);

  // 1. Recommended sync -> single preview shows the adoption -> Esc cancels without adopting or writing config
  const cancelIO = createScriptedTuiIO([
    'enter',          // ★ Sync to adopt 1 new skill(s)
    'escape',         // Cancel the single sync confirmation (no side effects)
    'escape',         // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: cancelIO });
  const cancelFrames = cancelIO.frames.join('\n');
  assert.match(cancelFrames, /Confirm Sync — Preview/);
  assert.match(cancelFrames, /Adopt 1 new skill\(s\): project\/billing-ui\/bill-ui/);
  assert.doesNotMatch(cancelFrames, /Sync Review|Upstream Updates Available/);
  assert.deepEqual(loadConfig().ignoredSkills, []);
  const unchangedState = buildDashboardState();
  assert.equal(unchangedState.counts.adoptNew, 1);
  assert.equal(unchangedState.counts.projectUntrackedSkills, 1);
  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui')), false);

  // 2. Recommended sync -> single preview lists the adoption -> one Enter runs sync -> dismiss result viewer
  const adoptIO = createScriptedTuiIO([
    'enter',          // ★ Sync to adopt 1 new skill(s)
    'enter',          // Run sync now (the only confirmation, defaultConfirm: true)
    'enter',          // Dismiss Sync Complete viewer
    'escape',         // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: adoptIO });
  const adoptFrames = adoptIO.frames.join('\n');
  assert.match(adoptFrames, /Adopt 1 new skill\(s\): project\/billing-ui\/bill-ui/);
  assert.match(adoptFrames, /Adopted 1 new skill\(s\)/);
  assert.equal(adoptIO.frames.filter(f => /Confirm Sync — Preview/.test(f)).length, 1, 'sync must ask for a single confirmation');
  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui', 'SKILL.md')), true);
  assert.equal(buildDashboardState().counts.projectUntrackedSkills, 0);

  // 3. Open Browse (3 downs on clean dashboard) -> cycle tabs with Right 3 times to "Projects" -> search "bill" -> Esc cancels detail remove -> mark with Space + two Enters!
  const browseIO = createScriptedTuiIO([
    'down', 'down', 'down', 'enter',         // Open Skills (Browse)
    'right', 'right', 'right',               // All -> Skills -> Extensions -> Projects
    '/', ...'bill'.split(''), 'enter',       // Search "bill" -> focuses list (project/billing-ui/bill-ui)
    'enter',                                 // Open detail actions for bill-ui
    'down', 'down', 'down', 'down', 'enter', // Select Remove (index 4: edit, open, move, diff, remove)
    'escape',                                // Esc cancels -> stays in browser list with "bill"
    'space',                                 // Mark project/billing-ui/bill-ui
    'enter',                                 // Preview deletion
    'enter',                                 // Confirm deletion -> returns directly to stayed-on browser
    'escape',                                // Exit browser -> back to dashboard
    'escape',                                // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: browseIO });

  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui')), false);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'bill-ui')), false);
});

test('Remove Skill or Extension marks items with Space/a/u and deletes in two Enters while keeping search state', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-search-menus-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'alpha-git'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha-git', 'SKILL.md'), '---\nname: alpha-git\ndescription: Git workflow helper\n---\n# Alpha\n');
  mkdirSync(join(repo, 'skills', 'beta-docs'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta-docs', 'SKILL.md'), '---\nname: beta-docs\ndescription: Docs helper\n---\n# Beta\n');

  const ompExt = join(repo, 'extensions', 'omp', 'git-lens');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({
    name: 'git-lens',
    version: '1.0.0',
    description: 'Interactive git blame panel',
  }));
  await runCli(['sync']);

  // 1. Live `/` search + Space/a/u mark inside Browse (Skills, index 3 on clean dashboard)
  const removeSearchIO = createScriptedTuiIO([
    'down', 'down', 'down', 'enter',                 // Skills (Browse)
    '/', ...'git'.split(''), 'enter',                // Live filter "git" (2/3), Enter stops typing & stays on filtered results
    'a',                                             // Mark ALL visible (2)
    'u',                                             // Unmark all (0)
    'space',                                         // Mark skill/alpha-git (gray `× ... marked`, Marked 1)
    'down', 'space',                                 // Mark extension/omp/git-lens (Marked 2)
    'enter',                                         // Enter #1: preview confirm screen (2 items)
    'escape',                                        // Esc cancels -> stays in Browse with marks + "git" preserved!
    'enter',                                         // Enter #1: preview confirm screen (2 items)
    'enter',                                         // Enter #2: deletes BOTH immediately & returns directly to Browse ("git" 0/3)
    'backspace', 'backspace', 'backspace', 'enter',  // Clear search -> shows remaining skill/beta-docs (1/1)
    'escape',                                        // Back to Dashboard
    'escape',                                        // Quit
  ]);
  await runCli(['tui'], { tuiIO: removeSearchIO });

  const combinedRemove = removeSearchIO.frames.join('\n');
  assert.match(combinedRemove, /Search\s+git▏\s+\(2\/3\)/);
  assert.match(combinedRemove, /❯ × skill\/alpha-git\s+marked/);
  assert.match(combinedRemove, /Marked\s+2 selected/);
  assert.match(combinedRemove, /Confirm Removal \(2 items\)/);
  assert.match(combinedRemove, /Removed 2 item\(s\)/);
  assert.equal(existsSync(join(repo, 'skills', 'alpha-git')), false);
  assert.equal(existsSync(ompExt), false);
  assert.equal(existsSync(join(repo, 'skills', 'beta-docs', 'SKILL.md')), true);

  // 2. Browse inline `/` search: Esc while typing stops typing and keeps query visible without exiting Browser
  // After removing alpha-git & git-lens above, repo is dirty so Attention is at index 0 and Skills is index 4.
  const browseEscIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'enter', // Open Skills (Browse)
    '/', ...'bet'.split(''), 'escape',       // Type "bet", Esc stops typing while keeping "bet" active (1/1)
    'escape',                                // Second Esc exits Browse -> back to Dashboard
    'escape',                                // Exit Dashboard
  ]);
  await runCli(['tui'], { tuiIO: browseEscIO });
  const browseFrames = browseEscIO.frames;
  assert.ok(browseFrames.some(f => /Search\s+bet▏/.test(f)));
  assert.ok(browseFrames.some(f => /Search\s+bet\s+\(1\/1 — \/ or Backspace to edit\)/.test(f)));
});

test('Browse displays category tabs at top, blurs search immediately on down/up, and returns to search bar on up at top or /', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-browse-ux-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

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

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'alpha-git'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha-git', 'SKILL.md'), '---\nname: alpha-git\n---\n# Alpha\n');
  mkdirSync(join(repo, 'skills', 'beta-git'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta-git', 'SKILL.md'), '---\nname: beta-git\n---\n# Beta\n');
  mkdirSync(join(repo, 'projects', 'demo', 'skills', 'proj-git'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'demo', 'skills', 'proj-git', 'SKILL.md'), '---\nname: proj-git\n---\n# Proj\n');
  await runCli(['sync']);

  // Journey inside Browse:
  // 1. Open Browse -> top bar displays all categories with counts: [All (3)]  Skills (2)  Extensions (0)  Projects (1)  Issues (0)
  // 2. Press 'right' -> switches category tab to [Skills (2)]
  // 3. Press '/' then type "git" -> focuses Search bar ("❯ Search  git▏")
  // 4. Press 'down' -> IMMEDIATELY blurs search bar and lands on item 0 (skill/alpha-git)
  // 5. Press 'down' -> moves to item 1 (skill/beta-git)
  // 6. Press 'up' -> moves back to item 0 (skill/alpha-git)
  // 7. Press 'up' again (at top item) -> seamlessly returns focus to Search bar!
  // 8. Type ' ' + 'beta' (backspacing 'git' first or typing to verify search is focused again) -> press backspace 3 times, type 'beta', press 'down' -> blurs to skill/beta-git
  // 9. Press 'd' directly (NO Enter needed!) -> opens Confirm Removal for skill/beta-git, confirm 'y' -> deletes beta-git!
  const io = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'enter',             // Open Skills (Browse, index 4 with Attention at top)
    'right',                                             // Switch category to Skills
    '/', 'g', 'i', 't',                                  // Search "git"
    'down',                                              // Blur search -> focus item 0 (alpha-git)
    'down',                                              // Move to item 1 (beta-git)
    'up',                                                // Back to item 0 (alpha-git)
    'up',                                                // Top of list -> focus returns to Search bar!
    'up', 'up',                                          // Extra repeated Up taps clamp cleanly at Search bar (no overshoot!)
    'backspace', 'backspace', 'backspace',               // Clear "git" while focused in Search bar
    'b', 'e', 't', 'a',                                  // Type "beta"
    'down',                                              // Blur search immediately -> focus skill/beta-git
    'space',                                             // Mark skill/beta-git
    'enter',                                             // Preview removal
    'enter',                                             // Confirm removal (two Enters!)
    'escape',                                            // Exit Browse
    'escape',                                            // Exit TUI
  ]);

  await runCli(['tui'], { tuiIO: io });

  const allFrames = io.frames.join('\n');
  assert.match(allFrames, /\[All \(3\)\]\s+Skills \(2\)\s+Extensions \(0\)\s+Projects \(1\)\s+Issues \(1\)/);
  assert.match(allFrames, /All \(3\)\s+\[Skills \(2\)\]/);
  assert.match(allFrames, /❯\s+Search\s+git▏/);
  assert.match(allFrames, /❯\s+Search\s+beta▏/);
  assert.match(allFrames, /Confirm Removal: skill\/beta-git/);
  assert.equal(existsSync(join(repo, 'skills', 'beta-git')), false);
  assert.equal(existsSync(join(repo, 'skills', 'alpha-git', 'SKILL.md')), true);
});

test('Sync preview lists new adoptable skills and local staged/modified changes in one confirmation, and Local Secrets flags & removes stale profiles', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-secrets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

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
  mkdirSync(join(repo, 'skills', 'staged-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'staged-skill', 'SKILL.md'), '---\nname: staged-skill\n---\n# v1\n');
  mkdirSync(join(repo, 'skills', 'mod-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'mod-skill', 'SKILL.md'), '---\nname: mod-skill\n---\n# v1\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'ghost-profile': {
        skills: ['deleted-skill'],
        keys: ['GHOST_TOKEN'],
      },
      'live-profile': {
        skills: ['staged-skill'],
        keys: ['LIVE_TOKEN'],
      },
    },
  }, null, 2));
  await runCli(['sync']);

  // Create: 1 staged change, 1 unstaged modified change, and 1 new adoptable local skill
  writeFileSync(join(repo, 'skills', 'staged-skill', 'SKILL.md'), '---\nname: staged-skill\n---\n# v2 staged\n');
  runGit(['add', 'skills/staged-skill/SKILL.md'], { cwd: repo });
  writeFileSync(join(repo, 'skills', 'mod-skill', 'SKILL.md'), '---\nname: mod-skill\n---\n# v2 modified\n');
  mkdirSync(join(home, '.agents', 'skills', 'brand-new'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'brand-new', 'SKILL.md'), '---\nname: brand-new\n---\n# New\n');

  // 1. Open Sync from dashboard -> single preview lists BOTH the new skill AND staged/modified repo units!
  const syncViewIO = createScriptedTuiIO([
    'enter',    // ★ Sync local changes (2 local · 1 new)
    'escape',   // Cancel the single sync confirmation
    'escape',   // Quit
  ]);
  await runCli(['tui'], { tuiIO: syncViewIO });
  const syncFrames = syncViewIO.frames.join('\n');
  assert.match(syncFrames, /2 local · 1 new/);
  assert.match(syncFrames, /Confirm Sync — Preview/);
  assert.match(syncFrames, /Adopt 1 new skill\(s\): brand-new/);
  assert.match(syncFrames, /Commit 2 local repo change\(s\):.*skill\/staged-skill \[staged\]/);
  assert.match(syncFrames, /Commit 2 local repo change\(s\):.*skill\/mod-skill \[modified\]/);
  assert.match(syncFrames, /Preview/);
  assert.doesNotMatch(syncFrames, /Sync Review|Upstream Updates Available/);

  // 2. Open Diagnostics & Secrets -> Secrets / Env (index 9 with Attention at top + Add skill)
  const envIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Secrets / Env
    'enter',                                         // Select ghost-profile (first item)
    'enter',                                         // Select "Remove stale profile"
    'enter',                                         // Confirm deletion (defaultConfirm: true)
    'escape',                                        // Back to Dashboard
    'escape',                                        // Quit
  ]);
  await runCli(['tui'], { tuiIO: envIO });
  const envFrames = envIO.frames.join('\n');
  assert.match(envFrames, /ghost-profile\s+skill removed · missing 1\/1/);
  assert.match(envFrames, /Referenced skill\(s\) already removed from repo: deleted-skill/);
  assert.match(envFrames, /Removed env profile "ghost-profile"/);

  const envDocAfter = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.equal(Object.hasOwn(envDocAfter.profiles, 'ghost-profile'), false);
  assert.equal(Object.hasOwn(envDocAfter.profiles, 'live-profile'), true);
});

test('Sync preview still displays staged/modified changes when 0 new skills exist, and Settings->Local Secrets prunes only removed skills on shared profiles', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-edge-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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
  mkdirSync(join(repo, 'skills', 'active-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'active-skill', 'SKILL.md'), '---\nname: active-skill\n---\n# v1\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'shared-profile': {
        skills: ['active-skill', 'deleted-skill'],
        keys: ['SHARED_KEY'],
      },
    },
  }, null, 2));
  // Satisfy SHARED_KEY so ONLY the dangling deleted-skill triggers attention!
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  writeFileSync(secretsFile, 'SHARED_KEY=already-set\n', { mode: 0o600 });
  await runCli(['sync']);

  // Stage a repo edit with ZERO new adoptable local skills
  writeFileSync(join(repo, 'skills', 'active-skill', 'SKILL.md'), '---\nname: active-skill\n---\n# v2 staged\n');
  runGit(['add', 'skills/active-skill/SKILL.md'], { cwd: repo });

  // 1. Dashboard should show `Secrets / Env  1 removed` (from dangling profile even though key is ready)
  //    AND Sync should still open its single preview listing `skill/active-skill [staged]`!
  const io = createScriptedTuiIO([
    'enter',    // ★ Sync local changes -> single preview (0 new, 1 staged)
    'escape',   // Back to dashboard
    'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Secrets / Env (index 9)
    'enter',                                         // shared-profile
    'enter',                                         // Prune removed skill(s) from "shared-profile"
    'enter',                                         // Confirm prune (defaultConfirm: true)
    'escape',                                        // Back to Dashboard
    'escape',                                        // Quit
  ]);
  await runCli(['tui'], { tuiIO: io });
  const frames = io.frames.join('\n');
  assert.match(frames, /Secrets \/ Env\s+1 removed/);
  assert.match(frames, /Confirm Sync — Preview/);
  assert.match(frames, /Commit 1 local repo change\(s\): skill\/active-skill \[staged\]/);
  assert.doesNotMatch(frames, /Sync Review/);
  assert.match(frames, /Prune removed skill\(s\) from "shared-profile"/);
  assert.match(frames, /Pruned \[deleted-skill\] from "shared-profile" \(kept: active-skill\)/);

  const envDoc = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.deepEqual(envDoc.profiles['shared-profile'].skills, ['active-skill']);
});

test('TUI sync renders immediate loading, staged progress, a rotating spinner during slow work, one confirmation, and the final result', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-progress-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(home, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', bareRemote]);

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

  await runCli(['init', bareRemote]);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'progress-skill'), { recursive: true });
  const skillFile = join(repo, 'skills', 'progress-skill', 'SKILL.md');
  writeFileSync(skillFile, '---\nname: progress-skill\n---\n# v1\n');
  await runCli(['sync']);

  // Pending local change so the sync preview contains a real code diff.
  writeFileSync(skillFile, '---\nname: progress-skill\n---\n# v2 preview\n');
  // Slow pre-receive hook simulates a blocking git push so the TUI spinner must keep ticking.
  const hookFile = join(bareRemote, 'hooks', 'pre-receive');
  writeFileSync(hookFile, '#!/bin/sh\nsleep 0.35\n');
  chmodSync(hookFile, 0o755);

  const io = createScriptedTuiIO([
    'enter',   // ★ Sync local changes
    'enter',   // Single confirmation: Run sync now
    'enter',   // Dismiss Sync Complete viewer
    'escape',  // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: io, offlineUpstreamCheck: true });

  const frames = io.frames;
  const text = frames.join('\n');

  // 1. Loading state renders before any preview/confirmation work completes.
  const loadingIdx = frames.findIndex(f => /Sync In Progress/.test(f) && /Loading sync preview/.test(f));
  const previewIdx = frames.findIndex(f => /Confirm Sync — Preview/.test(f));
  assert.ok(loadingIdx >= 0, 'Enter must immediately render an in-progress loading screen');
  assert.ok(previewIdx > loadingIdx, 'loading frame must appear before the confirmation preview');

  // 2. Staged phase text is visible while preparing the preview.
  assert.match(text, /Checking locally deleted skills/);
  assert.match(text, /Checking new skills to adopt/);
  assert.match(text, /Scanning local workspace changes/);
  assert.match(text, /Building code diff preview/);

  // 3. Exactly one confirmation screen, showing both the action summary and the redacted code diff.
  const previewFrame = frames[previewIdx];
  assert.match(previewFrame, /Commit 1 local repo change\(s\): skill\/progress-skill \[modified\]/);
  assert.match(previewFrame, /Preview/);
  assert.match(previewFrame, /# v2 preview/);
  assert.equal(frames.filter(f => /Confirm Sync — Preview/.test(f)).length, 1, 'sync must present a single confirmation');
  assert.doesNotMatch(text, /Sync Review|Upstream Updates Available/);

  // 4. Execution phase keeps rendering progress and rotating the spinner while the push hook sleeps.
  const execStartIdx = frames.findIndex((f, i) => i > previewIdx && /Sync In Progress/.test(f) && /Loading sync…/.test(f));
  const resultIdx = frames.findIndex((f, i) => i > execStartIdx && /Sync Complete/.test(f));
  assert.ok(execStartIdx > previewIdx, 'confirming sync must enter the in-progress screen');
  assert.ok(resultIdx > execStartIdx, 'completion viewer must follow the in-progress screen');
  const execFrames = frames.slice(execStartIdx, resultIdx);
  assert.ok(execFrames.some(f => /Pushing main to origin/.test(f)), 'sync execution should report the push phase');
  assert.ok(execFrames.length >= 3, 'spinner should redraw repeatedly during slow sync work');
  const spinnerGlyphs = new Set();
  for (const frame of execFrames) {
    const match = frame.match(/^\s*([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) /m);
    if (match) spinnerGlyphs.add(match[1]);
  }
  assert.ok(spinnerGlyphs.size >= 2, `spinner frames should rotate during slow work (saw ${[...spinnerGlyphs].join('')})`);

  // 5. Result viewer appears and the commit was actually pushed.
  assert.match(frames[resultIdx], /Sync Complete/);
  assert.match(text, /Committed local changes|Pushed main to origin/);
  const localHead = runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const remoteHead = runGit(['rev-parse', 'refs/heads/main'], { cwd: bareRemote }).stdout.trim();
  assert.equal(remoteHead, localHead);
  assert.match(runGit(['log', '-1', '--format=%s'], { cwd: repo }).stdout, /sync\(/);
});

test('TUI sync shows a clear no-changes notice instead of an empty confirmation', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-empty-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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
  await runCli(['sync']);
  assert.equal(computeRecommendation(buildDashboardState()).action, 'update', 'clean workspace recommendation should not be sync');

  const io = createScriptedTuiIO([
    'enter',   // Sync (index 0 when clean — no duplicate Attention entry!)
    'enter',   // Dismiss the read-only no-changes notice
    'escape',  // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: io, offlineUpstreamCheck: true });

  const frames = io.frames;
  const text = frames.join('\n');
  assert.ok(frames.some(f => /Sync In Progress/.test(f) && /Loading sync preview/.test(f)), 'sync loading frame should render');
  assert.match(text, /Sync Preview — No Changes/);
  assert.match(text, /No changes to sync\./);
  assert.doesNotMatch(text, /Confirm Sync — Preview/, 'empty preview must not ask for confirmation');
});

test('TUI sync with a configured remote keeps remote fetch/merge reachable from the single preview even with a clean local diff', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-remote-clean-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(home, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', bareRemote]);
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

  await runCli(['init', bareRemote]);
  await runCli(['sync']);
  assert.equal(computeRecommendation(buildDashboardState()).action, 'update');

  const io = createScriptedTuiIO([
    'enter',   // Sync (index 0 when clean — no duplicate Attention entry!)
    'escape',  // Cancel the single preview without touching the remote
    'escape',  // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: io, offlineUpstreamCheck: true });

  const text = io.frames.join('\n');
  assert.match(text, /Confirm Sync — Preview/);
  assert.match(text, /Fetch\/merge from origin, push any new commits, and apply to your AI tools/);
  assert.match(text, /No local code changes detected — sync will still check origin for updates from other\s+machines\./);
  assert.doesNotMatch(text, /No changes to sync\./);
});

test('TUI sync shows the Action Failed viewer after a secret-blocked sync and stops the spinner', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-fail-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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
  mkdirSync(join(repo, 'skills', 'leaky-skill'), { recursive: true });
  writeFileSync(
    join(repo, 'skills', 'leaky-skill', 'SKILL.md'),
    '---\nname: leaky-skill\n---\nconst key = "AKIA1234567890ABCDEF";\n'
  );

  const io = createScriptedTuiIO([
    'enter',   // ★ Sync local changes
    'enter',   // Confirm single preview -> run sync (blocked by secret scan)
    'escape',  // Cancel secret recovery menu -> returns to dashboard
    'escape',  // Exit dashboard
  ]);
  await runCli(['tui'], { tuiIO: io, offlineUpstreamCheck: true });

  const frames = io.frames;
  const text = frames.join('\n');
  assert.ok(frames.some(f => /Sync In Progress/.test(f) && /Loading sync preview/.test(f)));
  const previewIdx = frames.findIndex(f => /Confirm Sync — Preview/.test(f));
  assert.ok(previewIdx >= 0);
  assert.equal(text.includes('AKIA1234567890ABCDEF'), false, 'secret token must be redacted from TUI preview frames');
  const blockedIdx = frames.findIndex((f, i) => i > previewIdx && /Sync Blocked — Secret Detected|Action Failed/.test(f));
  assert.ok(blockedIdx > previewIdx, 'secret-blocked sync must enter recovery screen after worker preserves findings');
  assert.match(text, /Sync In Progress/);
});

test('2-step TUI setup tries clone first and only prompts inline gh auth login on GitHub auth failure, then retries seamlessly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-ghlogin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(home, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', bareRemote]);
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

  let ghLoginCalled = 0;
  let cloneCalls = 0;
  // First-Run Home -> Start guided setup -> owner/repo -> Step 2 Esc back -> Enter -> Step 2 Enter
  // -> clone throws auth error -> inline GitHub Login Needed prompt -> Enter -> retry clone succeeds -> dashboard -> Esc
  const io = createScriptedTuiIO([
    'down', 'enter',
    ...'acme/agent-skills'.split(''), 'enter',
    'escape',   // Back to Step 1: previously entered owner/repo must still be pre-filled!
    'enter',    // Re-submit preserved URL
    'enter',    // Step 2: Finish & Apply
    'enter',    // Confirm inline gh auth login (defaultConfirm: true!)
    'escape',   // Quit live dashboard
  ]);

  await runCli(['tui'], {
    tuiIO: io,
    isGhInstalled: () => true,
    isGhAuthenticated: () => ghLoginCalled > 0,
    runGhAuthLogin: () => {
      ghLoginCalled += 1;
      return true;
    },
    cloneRepo: (url, dir) => {
      cloneCalls += 1;
      assert.equal(url, 'https://github.com/acme/agent-skills.git');
      if (cloneCalls === 1) {
        throw new Error('Authentication failed for https://github.com/acme/agent-skills.git');
      }
      runGit(['clone', bareRemote, dir]);
    },
  });

  assert.equal(ghLoginCalled, 1);
  assert.equal(cloneCalls, 2);
  const frames = io.frames.join('\n');
  assert.match(frames, /Press Enter to keep "acme\/agent-skills"/);
  assert.match(frames, /GitHub Login Needed/);
  assert.match(frames, /Retry connecting to https:\/\/github\.com\/acme\/agent-skills\.git/);
  assert.match(frames, /Interactive Control Center/);
});

test('Local Secrets matches Remove Skill flow (/, a, u, Space, two Enters) and cleans exclusive secrets.env keys while preserving shared keys', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-env-batch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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
  mkdirSync(join(repo, 'skills', 'live-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'live-skill', 'SKILL.md'), '---\nname: live-skill\n---\n# Live\n');
  mkdirSync(join(repo, 'skills', 'fm-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'fm-skill', 'SKILL.md'), '---\nname: fm-skill\nenv: [FM_KEY]\n---\n# FM\n');

  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'stale-alpha': { skills: ['gone-a'], keys: ['STALE_A_KEY'] },
      'stale-beta': { skills: ['gone-b'], keys: ['STALE_B_KEY', 'SHARED_KEY'] },
      'active-one': { skills: ['live-skill'], keys: ['ACTIVE_KEY', 'SHARED_KEY'] },
    },
  }, null, 2));

  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  writeFileSync(secretsFile, [
    "export STALE_A_KEY='secret-a-never-echo'",
    "export STALE_B_KEY='secret-b-never-echo'",
    "export SHARED_KEY='secret-shared-keep'",
    "export ACTIVE_KEY='secret-active-never-echo'",
    "export FM_KEY='secret-fm-never-echo'",
    '',
  ].join('\n'), { mode: 0o600 });

  const io = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Secrets / Env (index 9 with Attention at top)
    '/', ...'stale'.split(''), 'enter',              // Search "stale" -> Enter focuses list (stale-alpha, stale-beta)
    'a',                                             // Mark all visible (2 stale profiles)
    'u',                                             // Unmark all (0)
    'a',                                             // Re-mark all visible (2)
    'enter',                                         // Enter #1: preview deletion + exclusive secrets.env keys
    'enter',                                         // Enter #2: confirms -> deletes stale-alpha, stale-beta; unsets STALE_A_KEY, STALE_B_KEY; keeps SHARED_KEY!
    'backspace', 'backspace', 'backspace', 'backspace', 'backspace', 'enter', // Clear "stale" -> focus remaining (active-one, fm-skill)
    'space',                                         // Mark active-one
    'enter',                                         // Preview active-one removal
    'enter',                                         // Confirm -> deletes active-one & unsets ACTIVE_KEY (keeps SHARED_KEY? Wait: active-one was the last profile with SHARED_KEY -> unsets SHARED_KEY too!)
    'space',                                         // Mark remaining fm-skill (frontmatter)
    'enter',                                         // Preview clearing local secrets for fm-skill
    'enter',                                         // Confirm -> clears FM_KEY from secrets.env
    'escape',                                        // Back to Settings
    'escape',                                        // Back to Dashboard
    'escape',                                        // Exit TUI
  ]);

  await runCli(['tui'], { tuiIO: io });
  const frames = io.frames.join('\n');

  // Verify secret values NEVER leaked in any TUI frame
  assert.doesNotMatch(frames, /secret-a-never-echo|secret-b-never-echo|secret-shared-keep|secret-active-never-echo|secret-fm-never-echo/);
  assert.match(frames, /Confirm Removal \(2 env profiles\)/);
  assert.match(frames, /Unset 2 exclusive key\(s\)[\s\S]*STALE_A_KEY,\s*STALE_B_KEY/);
  assert.match(frames, /Shared keys still needed by active profile\(s\): SHARED_KEY/);

  // Verify env-profiles.json and secrets.env state
  const envDoc = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.deepEqual(Object.keys(envDoc.profiles), []);
  const secretsText = readFileSync(secretsFile, 'utf8');
  assert.doesNotMatch(secretsText, /STALE_A_KEY|STALE_B_KEY|ACTIVE_KEY|SHARED_KEY|FM_KEY/);
});

test('Browse supports Space/a/u batch removal and Projects supports Space batch unbind with inline banner', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-browse-proj-batch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const p1 = join(root, 'proj-one');
  const p2 = join(root, 'proj-two');
  mkdirSync(home, { recursive: true });
  mkdirSync(p1, { recursive: true });
  mkdirSync(p2, { recursive: true });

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

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  for (const id of ['skill-one', 'skill-two', 'skill-keep']) {
    mkdirSync(join(repo, 'skills', id), { recursive: true });
    writeFileSync(join(repo, 'skills', id, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
  }
  await runCli(['project', 'bind', 'proj-one', p1]);
  await runCli(['project', 'bind', 'proj-two', p2]);
  await runCli(['sync']);

  const io = createScriptedTuiIO([
    // 1. Browse (Skills, index 3 on clean dashboard): Space/a/u batch remove skill-one + skill-two while keeping skill-keep
    'down', 'down', 'down', 'enter',         // Open Skills (Browse)
    'a',                                     // Mark all 3
    'u',                                     // Unmark all
    'down', 'space',                         // Move to skill-one, mark
    'down', 'space',                         // Move to skill-two, mark
    'enter',                                 // Preview removal (2 items)
    'enter',                                 // Confirm deletion (stays in Browse)
    'escape',                                // Back to Dashboard

    // 2. Projects (index 6 after deletions make repo dirty -> Attention at top + Add skill): Space batch unbind proj-one, then detail unbind proj-two
    'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Open Projects (+ Add is at index 0)
    'down', 'space',                         // Move to proj-one, mark
    'enter',                                 // Preview batch unbind
    'enter',                                 // Confirm batch unbind (returns inline)
    'down', 'enter',                         // Open proj-two detail menu
    'down', 'down', 'down', 'down', 'enter', // Select Unbind project
    'enter',                                 // Confirm unbind (returns inline without outputViewer)
    'escape',                                // Back to Dashboard
    'escape',                                // Exit TUI
  ]);

  await runCli(['tui'], { tuiIO: io });
  const text = io.frames.join('\n');
  assert.ok(!existsSync(join(repo, 'skills', 'skill-one')), 'skill-one should be removed via Browse batch remove');
  assert.ok(!existsSync(join(repo, 'skills', 'skill-two')), 'skill-two should be removed via Browse batch remove');
  assert.ok(existsSync(join(repo, 'skills', 'skill-keep', 'SKILL.md')), 'unmarked skill-keep should remain');

  const cfg = loadConfig();
  assert.equal(cfg.projects['proj-one'], undefined, 'proj-one should be unbound via Projects Space batch');
  assert.equal(cfg.projects['proj-two'], undefined, 'proj-two should be unbound via detail menu');
  assert.match(text, /Removed 2 item\(s\)/);
  assert.match(text, /Unbound project "proj-one"/);
  assert.match(text, /Unbound project "proj-two"/);
  assert.doesNotMatch(text, /Project Unbound/);
});

test('Universal minimal keyset & footer consistency across all TUI screens', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-keyset-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const projDir = join(root, 'demo-proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(projDir, { recursive: true });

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
  mkdirSync(join(repo, 'skills', 'demo-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\n---\n# demo\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'demo-profile': { skills: ['stale-missing'], keys: ['DEMO_TOKEN'] },
    },
  }, null, 2));
  await runCli(['project', 'bind', 'demo-proj', projDir]);
  await runCli(['sync']);

  const io = createScriptedTuiIO([
    // Skills (Browse) + Preview/Confirm (cancelled with Esc) (index 4 with Attention at top)
    'down', 'down', 'down', 'down', 'enter',
    'space', 'enter', 'escape',
    'escape',
    // Projects (index 6 with Attention at top + Add skill)
    'down', 'down', 'down', 'down', 'down', 'down', 'enter',
    'escape',
    // Secrets / Env (index 9) -> Back -> AI tools (index 10) -> Back -> Exit
    'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter',
    'escape',
    'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter',
    'escape',
    'escape',
  ]);

  await runCli(['tui'], { tuiIO: io });
  const text = io.frames.join('\n');

  assert.doesNotMatch(
    text,
    /\bq Quit\b|\br Refresh\b|Space\/c|\bc Clear\b|\br Reset\b|\bd Remove\b|\by Confirm\b|n \/ Esc|\bf Category\b/,
    'Legacy non-unified footer shortcuts must not appear anywhere in TUI',
  );
  assert.match(text, /Esc Exit/);
  assert.match(text, /Space Mark · a All · u Unmark/);
  assert.match(text, /Enter Confirm/);
  assert.match(text, /Space Toggle/);
});

test('Pixel wordmark renders in TUI dashboard, onboarding wizard, narrow terminals, and non-TTY agear help', async t => {
  assert.deepEqual(AGEAR_ASCII_ICON_LINES, [
    '▄▀█ █▀▀ █▀▀ ▄▀█ █▀█',
    '█▀█ █▄█ ██▄ █▀█ █▀▄',
  ]);
  for (const line of AGEAR_ASCII_ICON_LINES) {
    assert.equal(line.length, 19);
    assert.ok(!line.endsWith(' '), 'Wordmark line must not have trailing spaces');
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-pixel-wordmark-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const bareRemote = join(root, 'remote.git');
  mkdirSync(home, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', bareRemote]);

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

  // Uninitialized header renders wordmark cleanly (both wide side-by-side and narrow stacked)
  const uninitState = buildDashboardState();
  const wideUninit = renderDashboardHeader(uninitState, '0.1.0', { columns: 100 }).join('\n');
  const narrowUninit = renderDashboardHeader(uninitState, '0.1.0', { columns: 56 });
  for (const line of AGEAR_ASCII_ICON_LINES) {
    assert.ok(wideUninit.includes(line), `wide uninit dashboard missing wordmark line: ${line}`);
    assert.ok(narrowUninit.join('\n').includes(line), `narrow uninit dashboard missing wordmark line: ${line}`);
  }
  const narrowWordmarkEndIdx = narrowUninit.findIndex(l => l.includes(AGEAR_ASCII_ICON_LINES[1]));
  const narrowTitleIdx = narrowUninit.findIndex(l => l.includes('Interactive Control Center'));
  assert.ok(narrowWordmarkEndIdx >= 0 && narrowTitleIdx > narrowWordmarkEndIdx, 'narrow terminal stacks wordmark above metadata');

  // Fresh machine `agear` (First-Run Home -> Start guided setup -> dashboard) displays wordmark on all initial screens
  const io = createScriptedTuiIO([
    'down', 'enter',
    ...bareRemote.split(''), 'enter',
    'enter',
    'escape',
  ]);
  await runCli([], { tuiIO: io });
  const onboardFrame = io.frames.find(f => f.includes('Step 1/2 — Sync Repository')) ?? '';
  const step2Frame = io.frames.find(f => f.includes('Step 2/2 — AI Tools on This Machine')) ?? '';
  const dashFrame = io.frames.find(f => f.includes('Interactive Control Center')) ?? '';
  for (const line of AGEAR_ASCII_ICON_LINES) {
    assert.ok(onboardFrame.includes(line), `Step 1/2 onboarding frame missing wordmark line: ${line}`);
    assert.ok(step2Frame.includes(line), `Step 2/2 onboarding frame missing wordmark line: ${line}`);
    assert.ok(dashFrame.includes(line), `Dashboard frame missing wordmark line: ${line}`);
  }

  // Non-TTY `agear` and `agear -h` display the wordmark with zero trailing spaces
  const bareHelp = await runCli([], { interactive: false });
  const flagHelp = await runCli(['-h']);
  for (const helpText of [bareHelp, flagHelp]) {
    for (const line of AGEAR_ASCII_ICON_LINES) {
      assert.ok(helpText.includes(line), `Help output missing wordmark line: ${line}`);
    }
    const headerLines = helpText.split('\n').slice(0, 3);
    for (const hLine of headerLines) {
      assert.ok(!/ +$/.test(hLine), `Help header line has trailing spaces: ${JSON.stringify(hLine)}`);
    }
  }
});
