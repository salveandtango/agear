import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
import { buildDashboardState, computeRecommendation } from '../src/tui/dashboard.mjs';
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

  // Scripted interactive TUI journey (streamlined 2-step setup, auto-entered on fresh machine!):
  // 1. Step 1/2: type bareRemote + Enter
  // 2. Step 2/2: unified AI tools (claude detected & pre-checked!) -> Enter (single atomic init+save+apply)
  // 3. Lands directly on live refreshed dashboard -> 'q' to quit
  const tuiIO = createScriptedTuiIO([
    ...bareRemote.split(''), 'enter',
    'enter',
    'q',
  ]);

  await runCli([], { tuiIO });

  // Verify config and workspace were created and projected directly to detected AI tool (~/.claude/skills)
  const cfg = loadConfig();
  assert.ok(cfg.tools.includes('claude'));
  assert.ok(cfg.skillTargets.some(p => p.endsWith('/.claude/skills')));
  assert.ok(existsSync(join(home, '.local', 'state', 'agear', 'repo', '.git')));

  // Verify 2-step flow, [detected] tool hints, and live dashboard rendered (no confirmation fatigue or summary wall!)
  const combined = tuiIO.frames.join('\n');
  assert.match(combined, /Step 1\/2 — Sync Repository/);
  assert.match(combined, /Step 2\/2 — AI Tools on This Machine/);
  assert.match(combined, /Claude Code \(claude\).*\[detected\]/);
  assert.doesNotMatch(combined, /Confirm Step 1/);
  assert.doesNotMatch(combined, /Setup Wizard Complete/);
  assert.match(combined, /Dashboard Status/);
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

test('Constraint C2: mutating actions default to Cancel on Enter and only execute when confirmed; browser search & remove refresh dashboard', async t => {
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

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'alpha-git'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha-git', 'SKILL.md'), '---\nname: alpha-git\ndescription: Git workflow helper\n---\n# Alpha\n');
  mkdirSync(join(repo, 'skills', 'beta-docs'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta-docs', 'SKILL.md'), '---\nname: beta-docs\ndescription: Docs helper\n---\n# Beta\n');
  await runCli(['sync']);

  // 1. Test default-Cancel safety on remove inside browser:
  // Slim 5-item dashboard menu:
  //   0: ★ Recommended
  //   1: Sync
  //   2: Browse  (2 downs from 0)
  //   3: Add
  //   4: Projects
  //   5: Settings
  const cancelIO = createScriptedTuiIO([
    'down', 'down', 'enter',                 // open Browse
    '/', ...'beta'.split(''), 'enter',       // live search "beta" -> single Enter opens detail actions for beta-docs
    'down', 'enter',                          // pick Remove (index 1: diff, remove, back)
    'enter',                                  // Enter on confirmAction -> DEFAULTS TO CANCEL! (stays in Browse)
    'escape',                                 // exit browser -> back to dashboard
    'q',                                      // quit
  ]);
  await runCli(['tui'], { tuiIO: cancelIO });

  // beta-docs MUST still exist because Enter defaulted to Cancel!
  assert.ok(existsSync(join(repo, 'skills', 'beta-docs', 'SKILL.md')));
  assert.match(cancelIO.frames.join('\n'), /Confirm Removal: skill\/beta-docs/);

  // 2. Now explicitly confirm removal with 'y' and verify dashboard stays open and refreshes count to 1/1 synced!
  const confirmIO = createScriptedTuiIO([
    'down', 'down', 'enter',                 // open Browse
    '/', ...'beta'.split(''), 'enter',       // search "beta" -> directly opens detail actions for beta-docs
    'down', 'enter',                          // Remove -> confirmAction
    'y',                                      // confirm deletion -> returns directly to Browse (no extra viewer Enter)
    'escape',                                 // back to refreshed dashboard!
    'q',                                      // quit
  ]);
  await runCli(['tui'], { tuiIO: confirmIO });

  assert.equal(existsSync(join(repo, 'skills', 'beta-docs')), false);
  assert.ok(existsSync(join(repo, 'skills', 'alpha-git', 'SKILL.md')));
  const lastDashboardFrame = confirmIO.frames.at(-1);
  assert.match(lastDashboardFrame, /1\/1 synced/);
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

  // 1. Open Projects (4 downs from 0) -> Add project -> paste root -> preview -> Esc cancels
  const cancelIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'enter', // Projects
    'enter',                                 // + Add a local project (paste one path)
    ...myApp.split(''), 'enter',             // Path
    'escape',                                // Cancel on the single preview screen
    'escape',                                // Back to dashboard
    'q',                                     // Quit
  ]);
  await runCli(['tui'], { tuiIO: cancelIO });

  assert.equal(Object.keys(loadConfig().projects).length, 0);
  assert.equal(existsSync(join(repo, 'projects', 'my-web-app')), false);
  const cancelPreview = cancelIO.frames.find(f => /Add Project "my-web-app"/.test(f));
  assert.ok(cancelPreview, 'single preview screen is shown after the path prompt');
  assert.match(cancelPreview, /Skill dirs: {3}\.agents\/skills/);

  // 2. Paste only the custom skill dir: root (nearest .git), name, and skill dirs are inferred; Enter confirms
  const confirmIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'enter', // Projects
    'enter',                                 // + Add a local project (paste one path)
    ...join(myApp, 'docs', 'ai-skills').split(''), 'enter', // Path to a custom skill dir inside the project
    'enter',                                 // Preview defaults to confirm -> Enter adds the project
    'enter',                                 // Dismiss outputViewer
    'escape',                                // Back from Projects manager to dashboard
    'q',                                     // Quit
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

test('TUI dashboard recommends "Sync to adopt", lets Space mark a skill to ignore, adopts on Enter, and browses/removes project skills safely', async t => {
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

  // 1. Recommended sync -> "will adopt" list -> Space marks bill-ui to ignore -> Enter -> cancel the sync itself
  const ignoreIO = createScriptedTuiIO([
    'enter',          // ★ Sync to adopt 1 new skill(s)
    'space',          // Mark project/billing-ui/bill-ui to ignore
    'enter',          // Confirm (saves ignore entry)
    'n',              // Cancel the sync confirmation
    'q',              // Quit
  ]);
  await runCli(['tui'], { tuiIO: ignoreIO });
  const adoptFrame = ignoreIO.frames.find(f => /Sync will adopt 1 new skill/.test(f));
  assert.match(adoptFrame, /project\/billing-ui\/bill-ui/);
  assert.deepEqual(loadConfig().ignoredSkills, ['project/billing-ui/bill-ui']);
  const ignoredState = buildDashboardState();
  assert.equal(ignoredState.counts.adoptNew, 0);
  assert.equal(ignoredState.counts.projectUntrackedSkills, 0);
  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui')), false);

  // 2. Unignore, then recommended sync -> Enter adopts everything -> y runs sync
  await runCli(['unignore', 'project/billing-ui/bill-ui']);
  const adoptIO = createScriptedTuiIO([
    'enter',          // ★ Sync to adopt 1 new skill(s)
    'enter',          // Confirm adopt list (nothing marked)
    'y',              // Run sync now
    'enter',          // Dismiss Sync Complete viewer
    'q',              // Quit
  ]);
  await runCli(['tui'], { tuiIO: adoptIO });
  assert.match(adoptIO.frames.join('\n'), /Adopt 1 new skill\(s\): project\/billing-ui\/bill-ui/);
  assert.match(adoptIO.frames.join('\n'), /Adopted 1 new skill\(s\)/);
  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui', 'SKILL.md')), true);
  assert.equal(buildDashboardState().counts.projectUntrackedSkills, 0);

  // 2. Open Browse (2 downs) -> cycle filter `f` 3 times to "Project skills only" -> search "bill" -> Cancel on Enter -> quick-remove 'd' + 'y'
  const browseIO = createScriptedTuiIO([
    'down', 'down', 'enter',                 // Open Browse
    'f', 'f', 'f',                           // All -> Skills -> Extensions -> Project skills only
    '/', ...'bill'.split(''), 'enter',       // Search "bill" -> directly opens detail actions for project/billing-ui/bill-ui
    'down', 'enter',                         // Select Remove (index 1: diff, remove, back)
    'enter',                                 // Default Cancel -> stays in browser list with "bill"
    'd',                                     // Quick-remove shortcut right on stayed-on bill-ui
    'y',                                     // Confirm deletion -> returns directly to stayed-on browser
    'escape',                                // Exit browser -> back to dashboard
    'q',                                     // Quit
  ]);
  await runCli(['tui'], { tuiIO: browseIO });

  assert.equal(existsSync(join(repo, 'projects', 'billing-ui', 'skills', 'bill-ui')), false);
  assert.equal(existsSync(join(projDir, '.agents', 'skills', 'bill-ui')), false);
});

test('Remove Skill or Extension marks items with Space/c and deletes in two Enters while keeping search state', async t => {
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

  await runCli(['init']);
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

  // 1. Live `/` search + Space/c mark -> Esc cancels keeping marks -> Enter twice deletes both and lands right back in search!
  // Settings (5 downs) -> Batch remove (2 downs inside Settings)
  const removeSearchIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'enter', // Settings
    'down', 'down', 'enter',                         // Batch remove skills / extensions
    '/', ...'git'.split(''), 'enter',                // Live filter "git" (2/3), Enter stops typing & stays on filtered results
    'space',                                         // Mark skill/alpha-git (gray `× ... marked`, Marked 1)
    'down', 'c',                                     // Mark extension/omp/git-lens (Marked 2)
    'enter',                                         // Enter #1: preview confirm screen (2 items)
    'escape',                                        // Esc cancels -> stays in Remove with marks + "git" preserved!
    'enter',                                         // Enter #1: preview confirm screen (2 items)
    'enter',                                         // Enter #2: deletes BOTH immediately & returns directly to Remove ("git" 0/1)
    'r',                                             // Reset search -> shows remaining skill/beta-docs (1/1)
    'escape',                                        // Back to Settings
    'escape',                                        // Back to Dashboard
    'q',                                             // Quit
  ]);
  await runCli(['tui'], { tuiIO: removeSearchIO });

  const combinedRemove = removeSearchIO.frames.join('\n');
  assert.match(combinedRemove, /Search\s+git▏\s+\(2\/3\)/);
  assert.match(combinedRemove, /❯ × skill\/alpha-git\s+marked/);
  assert.match(combinedRemove, /Marked\s+2 selected/);
  assert.match(combinedRemove, /Confirm Removal \(2 items\)/);
  assert.match(combinedRemove, /Removed 2 item\(s\)/);
  assert.match(combinedRemove, /Search\s+git\s+\(0\/1 — \/ edit · r reset\)/);
  assert.equal(existsSync(join(repo, 'skills', 'alpha-git')), false);
  assert.equal(existsSync(ompExt), false);
  assert.equal(existsSync(join(repo, 'skills', 'beta-docs', 'SKILL.md')), true);

  // 2. Browse inline `/` search: Esc while typing stops typing and keeps query visible without exiting Browser
  const browseEscIO = createScriptedTuiIO([
    'down', 'down', 'enter',                 // Open Browse
    '/', ...'bet'.split(''), 'escape',       // Type "bet", Esc stops typing while keeping "bet" active (1/1)
    'escape',                                // Second Esc exits Browse -> back to Dashboard
    'q',                                     // Quit
  ]);
  await runCli(['tui'], { tuiIO: browseEscIO });
  const browseFrames = browseEscIO.frames;
  assert.ok(browseFrames.some(f => /Search\s+bet▏/.test(f)));
  assert.ok(browseFrames.some(f => /Search\s+bet\s+\(\/ or ↑ at top to edit · c clear\)/.test(f)));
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

  await runCli(['init']);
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
    'down', 'down', 'enter',                             // Open Browse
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
    'd',                                                 // Direct remove action without pressing Enter first!
    'y',                                                 // Confirm removal
    'escape',                                            // Exit Browse
    'q',                                                 // Quit TUI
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

test('Sync Review shows both new adoptable skills and local staged/modified changes with distinct badges, and Local Secrets flags & removes stale profiles', async t => {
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

  // 1. Open Sync from dashboard -> verify BOTH new skill AND staged/modified repo units appear with distinct tags!
  const syncViewIO = createScriptedTuiIO([
    'enter',    // ★ Sync local changes (2 local · 1 new)
    'escape',   // Back to dashboard
    'q',        // Quit
  ]);
  await runCli(['tui'], { tuiIO: syncViewIO });
  const syncFrames = syncViewIO.frames.join('\n');
  assert.match(syncFrames, /2 local · 1 new/);
  assert.match(syncFrames, /Sync Review: 1 new skill\(s\) · 2 local change\(s\)/);
  assert.match(syncFrames, /brand-new\s+new · global/);
  assert.match(syncFrames, /skill\/staged-skill\s+staged/);
  assert.match(syncFrames, /skill\/mod-skill\s+modified/);

  // 2. Open Settings -> Local Secrets -> verify ghost-profile is flagged as "skill removed" and can be cleaned up cleanly!
  const envIO = createScriptedTuiIO([
    'down', 'down', 'down', 'down', 'down', 'enter', // Settings
    'down', 'enter',                                 // Local secrets (index 1 inside Settings)
    'enter',                                         // Select ghost-profile (first item)
    'enter',                                         // Select "Remove stale profile"
    'y',                                             // Confirm deletion
    'escape',                                        // Back to Settings
    'escape',                                        // Back to Dashboard
    'q',                                             // Quit
  ]);
  await runCli(['tui'], { tuiIO: envIO });
  const envFrames = envIO.frames.join('\n');
  assert.match(envFrames, /ghost-profile\s+skill removed · missing 1\/1/);
  assert.match(envFrames, /Referenced skill\(s\) already removed from repo: deleted-skill/);
  assert.match(envFrames, /Removed stale env profile "ghost-profile"/);

  const envDocAfter = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.equal(Object.hasOwn(envDocAfter.profiles, 'ghost-profile'), false);
  assert.equal(Object.hasOwn(envDocAfter.profiles, 'live-profile'), true);
});

test('Sync Review still displays staged/modified changes when 0 new skills exist, and Settings->Local Secrets prunes only removed skills on shared profiles', async t => {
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

  // 1. Dashboard should show `Settings 1 attention` (from dangling profile even though key is ready)
  //    AND Sync should still open Sync Review listing `skill/active-skill  staged`!
  const io = createScriptedTuiIO([
    'enter',    // ★ Sync local changes -> Sync Review (0 new, 1 staged)
    'escape',   // Back to dashboard
    'down', 'down', 'down', 'down', 'down', 'enter', // Settings
    'down', 'enter',                                 // Local secrets
    'enter',                                         // shared-profile
    'enter',                                         // Prune removed skill(s) from "shared-profile"
    'y',                                             // Confirm prune
    'escape',                                        // Back to Settings
    'escape',                                        // Back to Dashboard
    'q',
  ]);
  await runCli(['tui'], { tuiIO: io });
  const frames = io.frames.join('\n');
  assert.match(frames, /Settings\s+1 attention/);
  assert.match(frames, /Sync Review: 1 local change\(s\)/);
  assert.match(frames, /skill\/active-skill\s+staged/);
  assert.match(frames, /Prune removed skill\(s\) from "shared-profile"/);
  assert.match(frames, /Pruned \[deleted-skill\] from "shared-profile" \(kept: active-skill\)/);

  const envDoc = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.deepEqual(envDoc.profiles['shared-profile'].skills, ['active-skill']);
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
  // Type owner/repo -> Step 2 Esc back (verifies Step 1 preserves typed URL!) -> Enter -> Step 2 Enter
  // -> clone throws auth error -> inline GitHub Login Needed prompt (defaultConfirm: true) -> Enter -> retry clone succeeds -> dashboard -> q
  const io = createScriptedTuiIO([
    ...'acme/agent-skills'.split(''), 'enter',
    'escape',   // Back to Step 1: previously entered owner/repo must still be pre-filled!
    'enter',    // Re-submit preserved URL
    'enter',    // Step 2: Finish & Apply
    'enter',    // Confirm inline gh auth login (defaultConfirm: true!)
    'q',        // Quit live dashboard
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
  assert.match(frames, /Dashboard Status/);
});
