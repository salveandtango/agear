import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { loadApplied, loadConfig } from '../src/core/config.mjs';
import { collectConflicts, resolveConflictById } from '../src/core/conflicts.mjs';
import { mergeInProgress, runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { runConflictResolver } from '../src/tui/conflict-flow.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';

const BIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agear.mjs');

function resolveRealGit() {
  if (process.env.AGEAR_GIT_BIN && existsSync(process.env.AGEAR_GIT_BIN)) {
    return process.env.AGEAR_GIT_BIN;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['git'], { encoding: 'utf8' });
      const candidates = out.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
      const preferred = candidates.find(p => /\.exe$/iu.test(p) && existsSync(p))
        ?? candidates.find(p => existsSync(p));
      if (preferred) return preferred;
    } catch {
      // fall through to PATH scan
    }
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    const pathVar = process.env[pathKey] || '';
    const pathext = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map(entry => entry.trim())
      .filter(Boolean);
    for (const rawDir of pathVar.split(delimiter)) {
      const dir = rawDir.trim().replace(/^"|"$/gu, '');
      if (!dir) continue;
      for (const ext of pathext) {
        for (const candidate of [join(dir, `git${ext.toLowerCase()}`), join(dir, `git${ext}`)]) {
          if (existsSync(candidate)) return candidate;
        }
      }
    }
    return 'git';
  }
  return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
}

const REAL_GIT = resolveRealGit();

const ISOLATED_KEYS = [
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'AGEAR_REPO',
  'AGEAR_SKILLS_DIR',
  'AGEAR_SECRETS_FILE',
  'AGEAR_GIT_BIN',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
  'OMP_BIN',
  'PI_BIN',
  'DSH_BIN',
  'CODEX_BIN',
  'OPENCODE_BIN',
  'VISUAL',
  'EDITOR',
];

function ensureDirOnPath(envObj, dir) {
  if (!dir) return;
  const pathKey = Object.keys(envObj).find(k => k.toLowerCase() === 'path') || 'PATH';
  const current = String(envObj[pathKey] ?? '');
  const parts = current ? current.split(delimiter).filter(Boolean) : [];
  const norm = p => {
    const clean = p.trim().replace(/^"|"$/gu, '');
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  const target = norm(dir);
  if (parts.some(p => norm(p) === target)) return;
  envObj[pathKey] = [dir, ...parts].join(delimiter);
}

function makeMachineEnv(home) {
  return {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: undefined,
    AGEAR_GIT_BIN: REAL_GIT,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    VISUAL: '',
    EDITOR: '',
  };
}

function applyEnv(vars) {
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (REAL_GIT !== 'git') {
    ensureDirOnPath(process.env, dirname(REAL_GIT));
  }
}

function isolateProcessEnv(t) {
  const prev = Object.fromEntries(ISOLATED_KEYS.map(key => [key, process.env[key]]));
  for (const key of ISOLATED_KEYS) delete process.env[key];
  t.after(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function buildSubprocessEnv(overrides) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.FORCE_COLOR;
  for (const [key, value] of Object.entries(overrides)) {
    const targetKey = process.platform === 'win32'
      ? (Object.keys(env).find(k => k.toLowerCase() === key.toLowerCase()) || key)
      : key;
    if (value === undefined) delete env[targetKey];
    else env[targetKey] = value;
  }
  if (REAL_GIT !== 'git') {
    ensureDirOnPath(env, dirname(REAL_GIT));
  }
  return env;
}

function createNodeEditorCommand(scriptPath, source) {
  writeFileSync(scriptPath, source, 'utf8');
  return `"${process.execPath}" "${scriptPath}"`;
}

function runBin(args, env, opts = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env: buildSubprocessEnv(env),
    cwd: opts.cwd,
    input: opts.input,
  });
}

function repoPathFor(home) {
  return join(home, '.local', 'state', 'agear', 'repo');
}

async function initTwoMachines(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const homeA = join(root, 'home-a');
  const homeB = join(root, 'home-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote], {
    env: { AGEAR_GIT_BIN: REAL_GIT, GIT_CONFIG_NOSYSTEM: '1' },
  });
  const envA = makeMachineEnv(homeA);
  const envB = makeMachineEnv(homeB);
  const repoA = repoPathFor(homeA);
  const repoB = repoPathFor(homeB);

  applyEnv(envA);
  await runCli(['init', remote]);
  return { root, remote, envA, envB, repoA, repoB };
}

function writeSkill(repo, id, files) {
  const dir = join(repo, 'skills', id);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
}

const DUAL_INITIAL = [
  '---',
  'name: dual',
  '---',
  '# Dual',
  'line-1',
  'line-2',
  'line-3',
  'line-4',
  'line-5',
  'line-6',
  'line-7',
  'line-8',
  'line-9',
  'line-10',
  'line-11',
  'line-12',
  'line-13',
  'line-14',
  'line-15',
  '',
].join('\n');

const DUAL_REMOTE = DUAL_INITIAL
  .replace('line-2\n', 'remote-2\n')
  .replace('line-12\n', 'remote-12\n');

const DUAL_LOCAL = DUAL_INITIAL
  .replace('line-2\n', 'local-2\n')
  .replace('line-12\n', 'local-12\n');

function assertFrameText(frames, pattern, label) {
  const text = stripAnsi(frames.join('\n'));
  assert.match(text, pattern, label);
}

test('two-file nested conflict flow resolves 2 hunks (Keep both preview + Use remote) and deleted-remotely, then commits/pushes', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-flow-');
  applyEnv(envA);
  writeSkill(repoA, 'dual', {
    'SKILL.md': DUAL_INITIAL,
    'notes.md': '# Notes v1\n',
  });
  await runCli(['sync']);

  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  // Machine A: two edits in SKILL.md + delete notes.md, then sync/push.
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'dual', 'SKILL.md'), DUAL_REMOTE);
  rmSync(join(repoA, 'skills', 'dual', 'notes.md'));
  await runCli(['sync']);

  // Machine B: diverging edits in SKILL.md + modify notes.md.
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'dual', 'SKILL.md'), DUAL_LOCAL);
  writeFileSync(join(repoB, 'skills', 'dual', 'notes.md'), '# Notes local edit\n');

  const io = createScriptedTuiIO([
    'enter', // open skills/dual/SKILL.md
    '3', // hunk 1: [3] Keep both (preview merge)
    'enter', // confirm Keep both preview
    '2', // hunk 2: [2] Use remote (GitHub)
    'enter', // auto-focused next unresolved file: skills/dual/notes.md
    '1', // deleted-remotely: [1] Keep local (modified file)
    'down', // auto-focused Finish sync -> Preview merged diff
    'enter', // open Preview Merged Diff viewer
    'enter', // close viewer (back to conflicts)
    'up', // back to Commit merge & push
    'enter', // auto-focused Finish sync: Commit merge & push to origin/main
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['sync'], { tuiIO: io });
  const frames = io.frames;
  const text = stripAnsi(frames.join('\n'));

  assert.equal(result.exitCode, 0, `expected successful sync exit, frames:\n${text.slice(-2500)}`);
  assert.match(text, /Merge Conflicts \(0\/2 resolved\)/);
  assert.match(text, /2 hunks · unresolved/);
  assert.match(text, /deleted remotely/);
  assert.match(text, /\[1\] Keep local/);
  assert.match(text, /\[2\] Use remote \(GitHub\)/);
  assert.match(text, /\[3\] Keep both \(preview merge\)/);
  assert.match(text, /\[e\] Edit manually \(this hunk only\)/);
  assert.match(text, /Keep Both — Preview Merge \(skills\/dual\/SKILL\.md · hunk 1\/2\)/);
  assert.match(text, /local-2/);
  assert.match(text, /remote-2/);
  assert.match(text, /Merge Conflicts Resolved \(2\/2 staged\)/);
  assert.match(text, /✓ staged \(both \+ remote\)/);
  assert.match(text, /Staged skills\/dual\/SKILL\.md/);
  assert.match(text, /Commit merge & push to origin\/main/);
  assert.doesNotMatch(text, /preview \+ confirm/);
  assert.match(text, /✓ Sync Result/);

  const previewFrame = stripAnsi(frames.find(frame => /Preview Merged Diff/.test(frame)) ?? '');
  assert.match(previewFrame, /Resolved in this session:/);
  assert.match(previewFrame, /skills\/dual\/SKILL\.md\s+staged \(both \+ remote\)/);
  assert.match(previewFrame, /skills\/dual\/notes\.md\s+staged \(local\) · (?:matches HEAD \(no diff below\)|pending commit)/);
  assert.doesNotMatch(previewFrame, /Next steps/);
  assert.doesNotMatch(text.slice(text.indexOf('Preview Merged Diff')), /Next steps/);
  assert.equal(mergeInProgress(repoB), false);

  const mergedSkill = readFileSync(join(repoB, 'skills', 'dual', 'SKILL.md'), 'utf8');
  assert.match(mergedSkill, /local-2/);
  assert.match(mergedSkill, /remote-2/);
  assert.match(mergedSkill, /remote-12/);
  assert.doesNotMatch(mergedSkill, /local-12/);
  assert.doesNotMatch(mergedSkill, /^(?:<<<<<<<|=======|>>>>>>>)/mu);
  assert.match(readFileSync(join(repoB, 'skills', 'dual', 'notes.md'), 'utf8'), /Notes local edit/);
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');
  assert.equal(
    runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim(),
    runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(),
  );
  assert.match(
    runGit(['show', 'refs/heads/main:skills/dual/notes.md'], { cwd: remote }).stdout,
    /Notes local edit/,
  );
});

test('delete/modify conflicts only offer meaningful two-way choices and never show Keep both', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-delete-');
  applyEnv(envA);
  writeSkill(repoA, 'del-local', { 'SKILL.md': '---\nname: del-local\n---\n# v1\n', 'notes.md': 'v1\n' });
  writeSkill(repoA, 'del-remote', { 'SKILL.md': '---\nname: del-remote\n---\n# v1\n', 'notes.md': 'v1\n' });
  await runCli(['sync']);

  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  // A modifies del-local/notes.md and deletes del-remote/notes.md.
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'del-local', 'notes.md'), 'remote edit\n');
  rmSync(join(repoA, 'skills', 'del-remote', 'notes.md'));
  await runCli(['sync']);

  // B deletes del-local/notes.md and modifies del-remote/notes.md.
  applyEnv(envB);
  rmSync(join(repoB, 'skills', 'del-local', 'notes.md'));
  writeFileSync(join(repoB, 'skills', 'del-remote', 'notes.md'), 'local edit\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // skills/del-local/notes.md (deleted locally)
    'escape', // back to conflict list
    'down', // skills/del-remote/notes.md (deleted remotely)
    'enter',
    'escape', // back to conflict list
    'escape', // exit interactive resolve
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  assert.equal(result.exitCode, 2, 'leaving conflicts unresolved should keep action-required exit');

  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /deleted locally/);
  assert.match(text, /deleted remotely/);
  assert.match(text, /Modified locally, deleted on remote\./);
  assert.match(text, /Deleted locally, modified on remote\./);
  assert.match(text, /Keep local \(modified file\)/);
  assert.match(text, /Accept deletion \(remote\)/);
  assert.match(text, /Keep modified file \(remote\)/);
  assert.match(text, /Accept deletion \(local\)/);

  const conflictFrames = io.frames
    .map(frame => stripAnsi(frame))
    .filter(frame => frame.includes('Accept deletion'));
  assert.equal(conflictFrames.length, 2, 'both delete/modify screens should render');
  for (const frame of conflictFrames) {
    assert.doesNotMatch(frame, /Keep both/i, 'delete/modify conflicts must never offer Keep both');
  }
  assert.equal(mergeInProgress(repoB), true, 'Esc must not stage or finish the merge');
});

test('manual edit is blocked for conflict markers and plaintext secrets without crashing or staging', async t => {
  isolateProcessEnv(t);
  const { root, remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-edit-');
  applyEnv(envA);
  writeSkill(repoA, 'edit-me', { 'SKILL.md': '---\nname: edit-me\n---\nvalue: v1\n' });
  await runCli(['sync']);

  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'edit-me', 'SKILL.md'), '---\nname: edit-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'edit-me', 'SKILL.md'), '---\nname: edit-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);
  const headBefore = runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim();
  const conflictedFile = join(repoB, 'skills', 'edit-me', 'SKILL.md');
  assert.match(readFileSync(conflictedFile, 'utf8'), /<<<<<<< /);

  // 1. On POSIX, no $VISUAL / $EDITOR and empty PATH: friendly notice, no crash.
  //    (On Windows, smart editor resolution intentionally falls back to notepad.exe.)
  if (process.platform !== 'win32') {
    process.env.VISUAL = '';
    process.env.EDITOR = '';
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    process.env.PATH = '';
    delete process.env.Path;
    const noticeIO = createScriptedTuiIO(['enter', 'E', 'escape', 'escape']);
    try {
      await runCliResult(['resolve'], { tuiIO: noticeIO });
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath !== undefined) process.env.Path = prevWinPath;
    }
    assertFrameText(noticeIO.frames, /No editor found on PATH|Editor exited with status/, 'missing editor should show a friendly notice');
  }

  // 2. Editor writes leftover conflict markers: blocked in-page, nothing staged.
  // Also move down to [e] first to confirm hunk-only hint and verify seed file has no comment header.
  const markerInfoFile = join(root, 'editor-info.txt');
  const seedCaptureFile = join(root, 'editor-seed.txt');
  const markerEditor = createNodeEditorCommand(
    join(root, 'editor-markers.mjs'),
    `import { copyFileSync, writeFileSync } from 'node:fs';
const target = process.argv[2];
copyFileSync(target, ${JSON.stringify(seedCaptureFile)});
writeFileSync(${JSON.stringify(markerInfoFile)}, \`\${target}\\n\${process.env.TEST_EDITOR_ENV ?? ''}\`, 'utf8');
writeFileSync(target, '<<<<<<< HEAD\\nlocal\\n=======\\nremote\\n>>>>>>> origin/main\\n', 'utf8');
`,
  );
  process.env.VISUAL = '';
  process.env.EDITOR = markerEditor;
  const markerIO = createScriptedTuiIO(['enter', 'down', 'down', 'down', 'enter', 'escape', 'escape']);
  const markerRes = await runCliResult(['resolve'], { tuiIO: markerIO, env: { TEST_EDITOR_ENV: 'from-env' } });
  assert.equal(markerRes.exitCode, 2);
  const [editedPath, editorEnv] = readFileSync(markerInfoFile, 'utf8').split(/\r?\n/u);
  assert.match(editedPath, /merge\.md$/u, 'editor temp file should keep the conflicted file extension');
  assert.equal(editorEnv, 'from-env', 'ctx.envOpts.env should be passed to the editor process');
  const seedContent = readFileSync(seedCaptureFile, 'utf8').replace(/\r\n/gu, '\n');
  assert.equal(seedContent, 'value: local\nvalue: remote\n', 'hunk editor seed should contain only hunk lines with no comment header');
  const markerText = stripAnsi(markerIO.frames.join('\n'));
  assert.match(markerText, /only this conflict hunk/);
  assert.match(markerText, /not the full file/);
  assert.match(markerText, /CONFLICT_MARKERS_PRESENT/);
  assert.match(markerText, /conflict markers/i);
  assert.match(markerText, /<<<<<<< \/ ======= \/\n\s+>>>>>>>\)\./);
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(), headBefore);
  assert.equal(mergeInProgress(repoB), true);
  assert.match(readFileSync(conflictedFile, 'utf8'), /<<<<<<< /);

  // 3. Editor writes a plaintext secret: blocked with SECRET_DETECTED, never printed, nothing staged.
  const secretEditor = createNodeEditorCommand(
    join(root, 'editor-secret.mjs'),
    `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], 'value: local\\nconst apiKey = "AKIA1234567890ABCDEF";\\n', 'utf8');
`,
  );
  process.env.EDITOR = secretEditor;
  const secretIO = createScriptedTuiIO(['enter', 'e', 'escape', 'escape']);
  const secretRes = await runCliResult(['resolve'], { tuiIO: secretIO });
  assert.equal(secretRes.exitCode, 2);
  const secretText = stripAnsi(secretIO.frames.join('\n'));
  assert.match(secretText, /SECRET_DETECTED/);
  assert.match(secretText, /aws-access-key/);
  assert.match(secretText, /skills\/edit-me\/SKILL\.md:2/);
  assert.doesNotMatch(secretText, /at skills\/edit-me\/SKILL…/);
  assert.equal(secretText.includes('AKIA1234567890ABCDEF'), false, 'blocked secret value must not be echoed');
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(), headBefore);
  assert.equal(mergeInProgress(repoB), true);
  const unmerged = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: repoB }).stdout;
  assert.match(unmerged, /skills\/edit-me\/SKILL\.md/);
});

test('Abort in-progress merge via confirmAction restores the working tree and leaves the remote untouched', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-abort-');
  applyEnv(envA);
  writeSkill(repoA, 'abort-me', { 'SKILL.md': '---\nname: abort-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'abort-me', 'SKILL.md'), '---\nname: abort-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'abort-me', 'SKILL.md'), '---\nname: abort-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);
  const remoteHeadBefore = runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim();
  assert.equal(mergeInProgress(repoB), true);

  const io = createScriptedTuiIO([
    'down', // from conflict file to Actions -> Abort in-progress merge
    'enter', // select Abort
    'enter', // default focus is Cancel: pressing Enter must NOT abort
    'enter', // reopen Abort confirm (cursor remembered on Abort row)
    'up', // switch focus to Abort merge (--abort)
    'enter', // confirm abort
    'enter', // dismiss Merge Aborted viewer
  ]);
  const result = await runCliResult(['sync'], { tuiIO: io });
  assert.equal(result.exitCode, 0);
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /Abort in-progress merge \(--abort\)/);
  assert.match(text, /Confirm Merge Abort/);
  assert.match(text, /❯ Cancel \(back to conflicts\)/);
  assert.match(text, /What will NOT be touched/);
  assert.match(text, /Remote repository/);
  assert.match(text, /Merge Aborted/);

  assert.equal(mergeInProgress(repoB), false);
  assert.equal(
    readFileSync(join(repoB, 'skills', 'abort-me', 'SKILL.md'), 'utf8').replace(/\r\n/gu, '\n'),
    '---\nname: abort-me\n---\nvalue: local\n',
  );
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');
  assert.equal(runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim(), remoteHeadBefore);
  const resolveCheck = await runCliResult(['resolve', '-j']);
  assert.equal(resolveCheck.exitCode, 0);
});

test('non-TTY and -j JSON conflict contracts stay unchanged (exit 2, CONFLICTS_FOUND)', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA } = await initTwoMachines(t, 'agear-conflict-json-');
  applyEnv(envA);
  writeSkill(repoA, 'json-me', { 'SKILL.md': '---\nname: json-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  const repoB = repoPathFor(envB.HOME);

  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'json-me', 'SKILL.md'), '---\nname: json-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'json-me', 'SKILL.md'), '---\nname: json-me\n---\nvalue: local\n');

  const syncJson = runBin(['sync', '-j'], envB);
  assert.equal(syncJson.status, 2, syncJson.stderr);
  const syncPayload = JSON.parse(syncJson.stdout);
  assert.equal(syncPayload.schema_version, 1);
  assert.equal(syncPayload.ok, false);
  assert.equal(syncPayload.code, 'CONFLICTS_FOUND');
  assert.equal(syncPayload.conflicts[0].id, 'git:skills/json-me/SKILL.md');

  const resolveJson = runBin(['resolve', '-j'], envB);
  assert.equal(resolveJson.status, 2, resolveJson.stderr);
  const resolvePayload = JSON.parse(resolveJson.stdout);
  assert.equal(resolvePayload.ok, false);
  assert.equal(resolvePayload.code, 'CONFLICTS_FOUND');
  assert.equal(resolvePayload.conflicts[0].id, 'git:skills/json-me/SKILL.md');

  const syncPlain = runBin(['sync'], envB);
  assert.equal(syncPlain.status, 2, syncPlain.stderr);
  assert.match(syncPlain.stdout, /Unresolved conflicts remain/);
  assert.doesNotMatch(syncPlain.stdout, /Merge Conflicts \(/);

  const resolvePlain = runBin(['resolve'], envB);
  assert.equal(resolvePlain.status, 2, resolvePlain.stderr);
  assert.match(resolvePlain.stdout, /Unresolved conflicts/);
  assert.match(resolvePlain.stdout, /git:skills\/json-me\/SKILL\.md/);
  assert.doesNotMatch(resolvePlain.stdout, /\[1\] Keep local/);

  const abortJson = runBin(['sync', '--abort', '-j'], envB);
  assert.equal(abortJson.status, 0, abortJson.stderr);
  assert.equal(JSON.parse(abortJson.stdout).code, 'OK');
});

test('TUI dashboard conflicts entry opens the same nested resolver list', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-dashboard-');
  applyEnv(envA);
  writeSkill(repoA, 'dash-me', { 'SKILL.md': '---\nname: dash-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'dash-me', 'SKILL.md'), '---\nname: dash-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'dash-me', 'SKILL.md'), '---\nname: dash-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // Dashboard recommended action: Resolve merge in progress
    'escape', // Back from nested conflict list to dashboard
    'escape', // Exit dashboard
  ]);
  await runCliResult([], { tuiIO: io, offlineUpstreamCheck: true });
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /Interactive Control Center/);
  assert.match(text, /Resolve merge conflicts/);
  assert.match(text, /Merge Conflicts \(0\/1 resolved\)/);
  assert.match(text, /1 hunk · unresolved/);
  assert.match(text, /Abort in-progress merge \(--abort\)/);
});

test('staged files stay in the Level 1 list and can be re-entered to revise choices before committing', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-reenter-');
  applyEnv(envA);
  writeSkill(repoA, 'reenter-me', { 'SKILL.md': '---\nname: reenter-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'reenter-me', 'SKILL.md'), '---\nname: reenter-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'reenter-me', 'SKILL.md'), '---\nname: reenter-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // open reenter-me file
    '1', // Keep local hunk -> stages and auto-returns to list (1/1 staged)
    'up', // from Commit merge & push back to the staged conflict entry
    'enter', // re-enter the staged file
    '2', // Use remote hunk -> restages with revised choice
    'enter', // Commit merge & push to origin/main
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['sync'], { tuiIO: io });
  assert.equal(result.exitCode, 0, stripAnsi(io.frames.join('\n')).slice(-2000));
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /✓ staged \(local\)/);
  assert.match(text, /✓ staged \(remote\)/);
  assert.match(text, /Merge Conflicts Resolved \(1\/1 staged\)/);
  assert.match(readFileSync(join(repoB, 'skills', 'reenter-me', 'SKILL.md'), 'utf8'), /value: remote/);
  assert.equal(mergeInProgress(repoB), false);
});

test('projection-only conflicts resolve through Keep local / Use repo and finish with Apply projections', async t => {
  isolateProcessEnv(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-conflict-projection-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home);
  applyEnv(env);
  await runCli(['init']);
  const repo = repoPathFor(home);
  writeSkill(repo, 'skill-u', { 'SKILL.md': '---\nname: skill-u\n---\nrepo version\n' });
  const localSkill = join(home, '.agents', 'skills', 'skill-u');
  mkdirSync(localSkill, { recursive: true });
  writeFileSync(join(localSkill, 'SKILL.md'), '---\nname: skill-u\n---\nlocal version\n');
  const applyConflict = await runCliResult(['apply', '-j']);
  assert.equal(applyConflict.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // open skill:skill-u projection conflict
    '1', // [1] Keep local (this machine)
    'y', // confirm Keep local (FIX 4)
    'enter', // Finish sync: Apply projections
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  assert.equal(result.exitCode, 0, stripAnsi(io.frames.join('\n')).slice(-2000));
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /Projection conflicts · local machine vs sync repo/);
  assert.match(text, /Projection Conflicts \(0\/1 resolved\)/);
  assert.match(text, /Projection Conflicts Resolved \(1\/1 applied\)/);
  assert.match(text, /✓ applied \(local\)/);
  assert.match(text, /✓ Applied skill:skill-u/);
  assert.match(text, /Finish apply/);
  assert.match(text, /Local path\(s\): ~[\\/]\.agents[\\/]skills[\\/]skill-u/);
  assert.match(text, /unmanaged skill · unresolved/);
  assert.match(text, /Keep local \(this machine\)/);
  assert.match(text, /Use repo version \(GitHub\)/);
  assert.match(text, /Apply projections/);
  assert.doesNotMatch(text, /Merge Conflicts/);
  assert.doesNotMatch(text, /✓ staged/);
  assert.doesNotMatch(text, /preview \+ confirm/);
  assert.doesNotMatch(text, /Commit merge & push/);
  assert.match(text, /✓ Apply Result/);
  assert.doesNotMatch(text, /Sync Result/);
  assert.match(readFileSync(join(repo, 'skills', 'skill-u', 'SKILL.md'), 'utf8'), /local version/);
});

test('TUI dashboard Sync action enters the nested conflict resolver when sync pauses with conflicts', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-tui-sync-');
  applyEnv(envA);
  writeSkill(repoA, 'tui-sync-me', { 'SKILL.md': '---\nname: tui-sync-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'tui-sync-me', 'SKILL.md'), '---\nname: tui-sync-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'tui-sync-me', 'SKILL.md'), '---\nname: tui-sync-me\n---\nvalue: local\n');

  const io = createScriptedTuiIO([
    'enter', // Dashboard recommended action: Sync local changes
    'enter', // Confirm Sync — Preview
    'enter', // conflict list focus: skills/tui-sync-me/SKILL.md
    '2', // Use remote (GitHub) for the only hunk
    'enter', // Commit merge & push to origin/main
    'enter', // dismiss Sync Result viewer
    'escape', // exit dashboard
  ]);
  const result = await runCliResult([], { tuiIO: io, offlineUpstreamCheck: true });
  assert.equal(result.exitCode, 0);
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /Confirm Sync — Preview/);
  assert.match(text, /Merge Conflicts \(0\/1 resolved\)/);
  assert.match(text, /✓ staged \(remote\)/);
  assert.match(text, /✓ Sync Result/);
  assert.match(readFileSync(join(repoB, 'skills', 'tui-sync-me', 'SKILL.md'), 'utf8'), /value: remote/);
  assert.equal(mergeInProgress(repoB), false);
  assert.equal(
    runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim(),
    runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(),
  );
});

test('Keep both preview warns about conflicting same-key edits and points to manual edit', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-keepboth-risk-');
  applyEnv(envA);
  writeSkill(repoA, 'dup-key', { 'SKILL.md': '---\nname: dup-key\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'dup-key', 'SKILL.md'), '---\nname: dup-key\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'dup-key', 'SKILL.md'), '---\nname: dup-key\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // open dup-key file
    '3', // Keep both -> preview + confirm with risk notice
    'escape', // cancel confirm back to hunk menu
    'escape', // back to conflict list
    'escape', // exit interactive resolve
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  assert.equal(result.exitCode, 2);
  const text = stripAnsi(io.frames.join('\n'));
  assert.match(text, /Keep Both — Preview Merge/);
  assert.match(text, /same key "value"/);
  assert.match(text, /Edit manually/);
  assert.equal(mergeInProgress(repoB), true);
});

test('core rejects re-resolving an applied projection with Keep local and preserves repo content', async t => {
  isolateProcessEnv(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-conflict-core-guard-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = makeMachineEnv(home);
  applyEnv(env);
  await runCli(['init']);
  const repo = repoPathFor(home);
  writeSkill(repo, 'guard-me', { 'SKILL.md': '---\nname: guard-me\n---\nrepo version\n' });
  const localSkill = join(home, '.agents', 'skills', 'guard-me');
  mkdirSync(localSkill, { recursive: true });
  writeFileSync(join(localSkill, 'SKILL.md'), '---\nname: guard-me\n---\nlocal version\n');
  const applyConflict = await runCliResult(['apply', '-j']);
  assert.equal(applyConflict.exitCode, 2);

  const cfg = loadConfig();
  const ledger = loadApplied();
  const conflict = collectConflicts(cfg, ledger).find(item => item.id === 'skill:guard-me');
  assert.ok(conflict);
  resolveConflictById(cfg, ledger, conflict.id, 'local', { snapshot: conflict });
  assert.match(readFileSync(join(repo, 'skills', 'guard-me', 'SKILL.md'), 'utf8'), /local version/);

  assert.throws(
    () => resolveConflictById(loadConfig(), loadApplied(), conflict.id, 'local', { snapshot: conflict }),
    /already points to the sync repo skill directory/,
  );
  assert.match(readFileSync(join(repo, 'skills', 'guard-me', 'SKILL.md'), 'utf8'), /local version/);
});

test('re-entering a staged deletion and accepting deletion again does not crash with git rm exit 128', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-delete-reenter-');
  applyEnv(envA);
  writeSkill(repoA, 'del-reenter', {
    'SKILL.md': '---\nname: del-reenter\n---\n# v1\n',
    'notes.md': 'v1\n',
  });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  rmSync(join(repoA, 'skills', 'del-reenter', 'notes.md'));
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'del-reenter', 'notes.md'), 'local edit\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);

  const io = createScriptedTuiIO([
    'enter', // open deleted-remotely file
    '2', // Accept deletion (remote)
    'up', // from finish back to the staged entry
    'enter', // re-enter stages deletion
    '2', // Accept deletion (remote) again (--ignore-unmatch)
    'enter', // Commit merge & push
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  const text = stripAnsi(io.frames.join('\n'));
  assert.equal(result.exitCode, 0, text.slice(-2000));
  assert.match(text, /✓ staged \(deleted\)/);
  assert.doesNotMatch(text, /pathspec did not match/i);
  assert.doesNotMatch(text, /exit 128/i);
  assert.equal(mergeInProgress(repoB), false);
  assert.equal(runGit(['show', 'refs/heads/main:skills/del-reenter/notes.md'], { cwd: remote, allowFailure: true }).status === 0, false);
  assert.equal(runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: repoB }).stdout.trim(), '');
});

test('interactive exits and Ctrl+C return exit 2 while merge is unresolved or staged uncommitted', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-exitcode-');
  applyEnv(envA);
  writeSkill(repoA, 'exit-me', { 'SKILL.md': '---\nname: exit-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'exit-me', 'SKILL.md'), '---\nname: exit-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'exit-me', 'SKILL.md'), '---\nname: exit-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);
  const headBefore = runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim();

  const ctrlResolve = await runCliResult(['resolve'], { tuiIO: createScriptedTuiIO(['ctrl-c']) });
  assert.equal(ctrlResolve.exitCode, 2);
  const ctrlSync = await runCliResult(['sync'], { tuiIO: createScriptedTuiIO(['ctrl-c']) });
  assert.equal(ctrlSync.exitCode, 2);
  assert.equal(mergeInProgress(repoB), true);

  const escIO = createScriptedTuiIO(['enter', '1', 'escape']);
  const escRes = await runCliResult(['resolve'], { tuiIO: escIO });
  assert.equal(escRes.exitCode, 2, stripAnsi(escIO.frames.join('\n')).slice(-1200));
  const escText = stripAnsi(escIO.frames.join('\n'));
  assert.match(escText, /Merge Conflicts Resolved \(1\/1 staged\)/);
  assert.ok(
    escIO.frames.some(frame => /Commit merge & push to origin\/main/.test(stripAnsi(frame))),
    'staged merge must still show finish prompt',
  );
  assert.equal(mergeInProgress(repoB), true);
  assert.equal(runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(), headBefore);
  assert.equal(runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: repoB }).stdout.trim(), 'skills/exit-me/SKILL.md');
});

test('--no-push relabels Finish as Commit merge (local only) and skips pushing', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-nopush-');
  applyEnv(envA);
  writeSkill(repoA, 'nopush-me', { 'SKILL.md': '---\nname: nopush-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'nopush-me', 'SKILL.md'), '---\nname: nopush-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  const remoteHeadBefore = runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim();
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'nopush-me', 'SKILL.md'), '---\nname: nopush-me\n---\nvalue: local\n');

  const io = createScriptedTuiIO([
    'enter', // conflict list: open nopush-me
    '2', // Use remote hunk
    'enter', // Commit merge (local only)
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['sync', '--no-push'], { tuiIO: io });
  const text = stripAnsi(io.frames.join('\n'));
  assert.equal(result.exitCode, 0, text.slice(-2000));
  assert.match(text, /Commit merge \(local only\)/);
  assert.doesNotMatch(text, /Commit merge & push/);
  assert.equal(mergeInProgress(repoB), false);
  assert.equal(runGit(['rev-parse', 'refs/heads/main'], { cwd: remote }).stdout.trim(), remoteHeadBefore);
  assert.notEqual(runGit(['rev-parse', 'HEAD'], { cwd: repoB }).stdout.trim(), remoteHeadBefore);
});

test('orphan conflict markers outside a valid hunk degrade to whole-file resolution without locking the hunk UI', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-orphan-');
  applyEnv(envA);
  writeSkill(repoA, 'orphan-me', { 'SKILL.md': '---\nname: orphan-me\n---\nvalue: v1\n' });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'orphan-me', 'SKILL.md'), '---\nname: orphan-me\n---\nvalue: remote\n');
  await runCli(['sync']);
  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'orphan-me', 'SKILL.md'), '---\nname: orphan-me\n---\nvalue: local\n');
  const paused = await runCliResult(['sync', '-j']);
  assert.equal(paused.exitCode, 2);
  const conflicted = join(repoB, 'skills', 'orphan-me', 'SKILL.md');
  writeFileSync(conflicted, `${readFileSync(conflicted, 'utf8')}=======\n`);

  const io = createScriptedTuiIO([
    'enter', // open orphan-marker conflict
    '2', // whole-file: Use remote (GitHub)
    'enter', // Commit merge & push
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  const text = stripAnsi(io.frames.join('\n'));
  assert.equal(result.exitCode, 0, text.slice(-2000));
  assert.match(text, /Conflict markers are incomplete or malformed — resolve the whole file\./);
  assert.doesNotMatch(text, /Hunk 1\//);
  assert.match(text, /\[e\] Edit manually \(full file\)/);
  assert.equal(mergeInProgress(repoB), false);
  assert.doesNotMatch(readFileSync(conflicted, 'utf8'), /^=======$/mu);
  assert.match(readFileSync(conflicted, 'utf8'), /value: remote/);
});

test('multi-hunk final validation failure keeps choices and lets the user revise an earlier hunk', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-conflict-revise-hunk-');
  applyEnv(envA);
  writeSkill(repoA, 'revise-me', { 'SKILL.md': DUAL_INITIAL });
  await runCli(['sync']);
  applyEnv(envB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  // Commit the secret-containing local side directly so the merge conflict stage holds it
  // (agear sync's own secret scan would block a dirty file before the merge).
  const localWithSecret = DUAL_LOCAL
    .replace(/dual/g, 'revise-me')
    .replace('local-2\n', 'apiKey = "AKIA1234567890ABCDEF"\n');
  writeFileSync(join(repoB, 'skills', 'revise-me', 'SKILL.md'), localWithSecret);
  runGit(['add', 'skills/revise-me/SKILL.md'], { cwd: repoB });
  runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'local secret edit'], { cwd: repoB });

  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'revise-me', 'SKILL.md'), DUAL_REMOTE.replace(/dual/g, 'revise-me'));
  await runCli(['sync']);
  applyEnv(envB);
  runGit(['fetch', 'origin'], { cwd: repoB });
  const merged = runGit(['merge', '--no-edit', 'origin/main'], { cwd: repoB, allowFailure: true });
  assert.notEqual(merged.status, 0, 'setup should create a conflicted merge');
  assert.equal(mergeInProgress(repoB), true);

  const io = createScriptedTuiIO([
    'enter', // open revise-me file
    '1', // hunk 1 Keep local (contains secret)
    '2', // hunk 2 Use remote -> final validation fails, back to hunk 1 with error
    '2', // hunk 1 Use remote (no secret)
    '2', // hunk 2 Use remote again -> stages cleanly
    'enter', // Commit merge & push
    'enter', // dismiss Sync Result viewer
  ]);
  const result = await runCliResult(['resolve'], { tuiIO: io });
  const text = stripAnsi(io.frames.join('\n'));
  assert.equal(result.exitCode, 0, text.slice(-2000));
  assert.match(text, /SECRET_DETECTED: 2 potential secret\(s\) \[aws-access-key, generic-secret\]/);
  assert.match(text, /Hunk 1\/2/);
  assert.match(text, /Merge Conflicts Resolved \(1\/1 staged\)/);
  assert.match(readFileSync(join(repoB, 'skills', 'revise-me', 'SKILL.md'), 'utf8'), /remote-2/);
  assert.doesNotMatch(readFileSync(join(repoB, 'skills', 'revise-me', 'SKILL.md'), 'utf8'), /AKIA1234567890ABCDEF/);
});

test('P1-3: interactive sync --pull-only and read-only mode do not escape into read-write conflict resolver or Keep local writes', async t => {
  isolateProcessEnv(t);
  const { remote, envA, envB, repoA, repoB } = await initTwoMachines(t, 'agear-ro-conflict-flow-');
  applyEnv(envA);
  writeSkill(repoA, 'shared', { 'SKILL.md': '---\nname: shared\n---\n# Repo version\n' });
  await runCli(['sync']);

  // Machine B starts in read-write mode and introduces an unmanaged local skill conflict + untracked private skill.
  applyEnv(envB);
  await runCli(['init', remote, '--no-apply']);
  const agentsB = join(envB.HOME, '.agents', 'skills');
  mkdirSync(join(agentsB, 'shared'), { recursive: true });
  writeFileSync(join(agentsB, 'shared', 'SKILL.md'), '---\nname: shared\n---\n# Local unmanaged version\n');
  mkdirSync(join(agentsB, 'private-local'), { recursive: true });
  writeFileSync(join(agentsB, 'private-local', 'SKILL.md'), '---\nname: private-local\n---\n# Local private\n');

  // 1. Interactive TTY `agear sync --pull-only` must NOT auto-launch runConflictResolver or adopt/commit/push.
  const pullOnlyIO = createScriptedTuiIO([]);
  const pullOnlyRes = await runCliResult(['sync', '--pull-only'], { tuiIO: pullOnlyIO });
  assert.equal(pullOnlyRes.exitCode, 2);
  assert.equal(pullOnlyIO.frames.length, 0, 'pull-only conflict must not launch write-repo conflict resolver');
  assert.match(stripAnsi(pullOnlyRes.text), /Read-only \/ --pull-only sync does not write local changes back/iu);
  assert.equal(loadConfig().syncMode, 'read-write');
  assert.equal(existsSync(join(repoB, 'skills', 'private-local')), false);
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');

  // 2. Direct runConflictResolver with syncDeps.pullOnly disables [1] Keep local and ignores pressing `1`/`l`, allowing [2] repo.
  const resolverPullOnlyIO = createScriptedTuiIO([
    'enter', // open skill:shared projection conflict
    '1', // ignored in read-only / pull-only mode
    'l', // ignored in read-only / pull-only mode
    '2', // Use repo version (GitHub)
    'y', // confirm Use repo version (FIX 4)
    'enter', // Apply projections
    'enter', // dismiss Apply Result viewer
  ]);
  const resolverPullOnlyFlow = await runConflictResolver({
    io: resolverPullOnlyIO,
    syncDeps: { pullOnly: true },
    backLabel: 'Exit',
  });
  const pullOnlyFrames = stripAnsi(resolverPullOnlyIO.frames.join('\n'));
  assert.match(pullOnlyFrames, /Keep local \(disabled in read-only mode\)/u);
  assert.match(pullOnlyFrames, /Read-only mode: writing local changes back to the sync repo is disabled\./u);
  assert.equal(resolverPullOnlyFlow.exitCode, 0, pullOnlyFrames.slice(-2000));
  assert.match(readFileSync(join(repoB, 'skills', 'shared', 'SKILL.md'), 'utf8'), /# Repo version/u);
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');
  assert.equal(existsSync(join(repoB, 'skills', 'private-local')), false);

  // 3. Switch machine B to persistent read-only mode; recreate unmanaged conflict and verify interactive `agear sync` skips auto-resolver.
  await runCli(['config', 'set', 'syncMode', 'read-only']);
  rmSync(join(agentsB, 'shared'), { recursive: true, force: true });
  mkdirSync(join(agentsB, 'shared'), { recursive: true });
  writeFileSync(join(agentsB, 'shared', 'SKILL.md'), '---\nname: shared\n---\n# Another local edit\n');

  const roIO = createScriptedTuiIO([]);
  const roRes = await runCliResult(['sync'], { tuiIO: roIO });
  assert.equal(roRes.exitCode, 2);
  assert.equal(roIO.frames.length, 0, 'read-only sync conflict must not launch conflict resolver');
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');

  // Using repo version via runConflictResolver keeps repo clean so subsequent read-only sync exits 0.
  const resolverRoIO = createScriptedTuiIO([
    'enter', // open skill:shared
    '1', // disabled / ignored
    '2', // Use repo version
    'y', // confirm Use repo version (FIX 4)
    'enter', // Apply projections
    'enter', // dismiss viewer
  ]);
  const resolverRoFlow = await runConflictResolver({ io: resolverRoIO, backLabel: 'Exit' });
  assert.equal(resolverRoFlow.exitCode, 0);
  assert.equal(runGit(['status', '--porcelain'], { cwd: repoB }).stdout.trim(), '');
  const cleanRoSync = await runCliResult(['sync']);
  assert.equal(cleanRoSync.exitCode, 0);

  // 4. Read-only / pull-only conflict resolver on a paused git-merge conflict blocks resolution and hides Commit merge & push.
  applyEnv(envA);
  writeFileSync(join(repoA, 'skills', 'shared', 'SKILL.md'), '---\nname: shared\n---\n# Remote merge change\n');
  await runCli(['sync']);

  applyEnv(envB);
  writeFileSync(join(repoB, 'skills', 'shared', 'SKILL.md'), '---\nname: shared\n---\n# Local merge change\n');
  runGit(['add', 'skills/shared/SKILL.md'], { cwd: repoB });
  runGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'local divergent'], { cwd: repoB });
  runGit(['fetch', 'origin'], { cwd: repoB });
  const mergeRes = runGit(['merge', '--no-edit', 'origin/main'], { cwd: repoB, allowFailure: true });
  assert.notEqual(mergeRes.status, 0);
  assert.equal(mergeInProgress(repoB), true);

  const roMergeIO = createScriptedTuiIO([
    'enter', // open git:skills/shared/SKILL.md
    'enter', // Back to conflicts
    'escape', // exit resolver
  ]);
  const roMergeFlow = await runConflictResolver({ io: roMergeIO, backLabel: 'Exit' });
  const roMergeText = stripAnsi(roMergeIO.frames.join('\n'));
  assert.equal(roMergeFlow.exitCode, 2);
  assert.match(roMergeText, /Read-only mode cannot resolve, stage, or commit Git merge conflicts\./u);
  assert.doesNotMatch(roMergeText, /Commit merge & push/u);
  assert.equal(mergeInProgress(repoB), true);
});
