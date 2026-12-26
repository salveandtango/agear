import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runApply } from '../src/commands/apply.mjs';
import { runCli } from '../src/cli.mjs';
import { runDoctor } from '../src/commands/doctor.mjs';
import { runEnv } from '../src/commands/env.mjs';
import { runStatus } from '../src/commands/status.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { runUpdateSkills } from '../src/commands/update.mjs';
import { inspectDanglingProfileSkills, rankSkillCandidates } from '../src/core/env.mjs';
import { runGit } from '../src/core/git.mjs';
import { formatDanglingProfileNotices } from '../src/core/onboarding.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import {
  callout,
  createProgress,
  formatBulletList,
  formatInlineOrBulletList,
  formatUpstreamUpdateList,
  section,
  SPINNER_FRAMES,
  stripAnsi,
  style,
  visibleLength,
  wrapIndented,
  wrapTokenList,
  wrapVisible,
} from '../src/core/ui.mjs';
import { refreshUpstreamUpdateCache, upstreamCheckCacheFile } from '../src/core/upstream.mjs';
import { runConflictResolver } from '../src/tui/conflict-flow.mjs';
import { buildDashboardState, renderDashboardHeader } from '../src/tui/dashboard.mjs';
import { canUseSyncWorker, executeSyncWithProgress, prepareSyncPreviewTask } from '../src/tui/sync-worker-client.mjs';
import { createScriptedTuiIO, outputViewer } from '../src/tui/terminal.mjs';
import { panel } from '../src/tui/theme.mjs';
import { resolveRealGit } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REAL_GIT = resolveRealGit();
const ALLOWED_SGR_CODES = new Set(['0', '1', '2', '31', '32', '33', '37']);

function collectSgrCodes(text) {
  const codes = new Set();
  for (const m of String(text ?? '').matchAll(/\x1b\[([0-9;]*)m/gu)) {
    const raw = m[1] || '0';
    for (const part of raw.split(';')) {
      codes.add(part === '' ? '0' : part);
    }
  }
  return codes;
}

function assertOnlyFourColorSgr(text, label = 'output') {
  const codes = collectSgrCodes(text);
  const forbidden = [...codes].filter(c => !ALLOWED_SGR_CODES.has(c));
  assert.deepEqual(
    forbidden,
    [],
    `unexpected ANSI SGR code(s) in ${label}: ${forbidden.join(', ')} (all: ${[...codes].join(', ')})`,
  );
  return codes;
}

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGEAR_GH_BIN', 'GH_BIN', 'AGEAR_GIT_BIN',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'FORCE_COLOR', 'NO_COLOR', 'TERM',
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

function createOwnerScaleFixture(root) {
  const home = join(root, 'home');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const projDir = join(root, 'FWDProject');
  const targets = [
    join(home, '.agents', 'skills'),
    join(home, '.claude', 'skills'),
    join(home, '.codex', 'skills'),
    join(home, '.config', 'opencode', 'skills'),
  ];
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(join(repo, 'skills'), { recursive: true });
  mkdirSync(join(repo, 'projects', 'FWDProject', 'skills'), { recursive: true });
  for (const t of targets) mkdirSync(t, { recursive: true });
  mkdirSync(join(projDir, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(projDir, '.claude', 'skills'), { recursive: true });

  const upstreamIds = [
    'browser-skill',
    'ask-matt',
    'code-review',
    'codebase-design',
    'diagnosing-bugs',
    'domain-modeling',
    'grill-me',
    'grill-with-docs',
    'extra-skill-1',
    'extra-skill-2',
  ];
  const appliedSkills = Object.fromEntries(targets.map(t => [t, {}]));
  for (const id of upstreamIds) {
    const sdir = join(repo, 'skills', id);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, 'SKILL.md'), `---\nname: ${id}\ndescription: Skill ${id}\n---\n# ${id}\n`);
    for (let ti = 0; ti < targets.length; ti += 1) {
      const dst = join(targets[ti], id);
      if (id === 'extra-skill-2' && ti === 0) {
        mkdirSync(dst, { recursive: true });
        writeFileSync(join(dst, 'SKILL.md'), `---\nname: ${id}\n---\n# Conflicting local\n`);
      } else {
        symlinkSync(sdir, dst);
      }
      appliedSkills[targets[ti]][id] = { target: sdir, treeHash: directoryHash(sdir) };
    }
  }

  // Untracked local skill
  mkdirSync(join(targets[0], 'skillhub-preference'), { recursive: true });
  writeFileSync(join(targets[0], 'skillhub-preference', 'SKILL.md'), '---\nname: skillhub-preference\n---\n# New\n');

  // Project skills (synced)
  const projApplied = { skills: {}, ompExtensions: {}, files: {} };
  for (const id of ['fwd-db-query', 'fwd-fds-generation', 'fwd-incident-diagnostic', 'fwd-ur-generation']) {
    const sdir = join(repo, 'projects', 'FWDProject', 'skills', id);
    mkdirSync(sdir, { recursive: true });
    const md = `---\nname: ${id}\n---\n# ${id}\n`;
    writeFileSync(join(sdir, 'SKILL.md'), md);
    const hash = directoryHash(sdir);
    for (const rel of ['.agents/skills', '.claude/skills']) {
      const dstBase = join(projDir, rel);
      const dst = join(dstBase, id);
      mkdirSync(dst, { recursive: true });
      writeFileSync(join(dst, 'SKILL.md'), md);
      projApplied.skills[`${dstBase}:${id}`] = { target: sdir, hash, mode: 'copy' };
    }
  }

  // Missing env profiles + 5 dangling references matching owner screenshot
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      '263-imap': { skills: ['browser-skill'], keys: ['IMAP_USER', 'IMAP_PASS'] },
    },
  }));
  writeFileSync(join(repo, 'projects', 'FWDProject', 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'fwd-confluence': { skills: ['fwd-confluence'], keys: [] },
      'fwd-git-pat': { skills: ['fwd-git-submit-workflow'], keys: [] },
      'fwd-git-identity': { skills: ['fwd-git-submit-workflow'], keys: ['GIT_NAME', 'GIT_EMAIL'] },
      'fwd-local-db': { skills: ['fwd-local-iconnect-startup'], keys: ['DB_PASS'] },
      'fwd-worklog': { skills: ['fwd-sync-worklog-to-ecd'], keys: [] },
    },
  }));

  // Upstreams metadata + cached updates
  const upstreamsSkills = {};
  const cachedAvailable = [];
  for (const id of upstreamIds) {
    upstreamsSkills[id] = {
      source: 'owner/skills',
      url: 'https://github.com/owner/skills.git',
      subpath: `skills/${id}`,
      commit: '61703f8f00000000000000000000000000000000',
    };
    cachedAvailable.push({
      id,
      source: 'owner/skills',
      from: '61703f8f',
      to: '6634aff3',
      toCommit: '6634aff300000000000000000000000000000000',
    });
  }
  writeFileSync(join(repo, 'upstreams.json'), JSON.stringify({ version: 1, skills: upstreamsSkills, extensions: {} }));

  const remoteBare = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remoteBare]);
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.name', 'test'], { cwd: repo });
  runGit(['config', 'user.email', 'test@local'], { cwd: repo });
  runGit(['remote', 'add', 'origin', remoteBare], { cwd: repo });
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  runGit(['push', '-u', 'origin', 'main'], { cwd: repo });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    skillTargets: targets,
    hosts: 'auto',
    projects: { FWDProject: projDir },
  }));
  writeFileSync(join(home, '.local', 'state', 'agear', 'v2-applied.json'), JSON.stringify({
    version: 1,
    skills: appliedSkills,
    extensions: {},
    projects: { FWDProject: projApplied },
  }));
  writeFileSync(join(home, '.local', 'state', 'agear', 'upstream-check.json'), JSON.stringify({
    version: 1,
    repoDir: repo,
    checkedAt: new Date().toISOString(),
    available: cachedAvailable,
  }));

  return { home, repo, projDir, remoteBare, targets };
}

test('4-color ANSI policy and restrained bold apply across status, list, apply, diff, doctor, and TUI header', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-4color-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home, repo } = createOwnerScaleFixture(root);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    FORCE_COLOR: '1',
    NO_COLOR: undefined,
  });

  const statusColored = await runStatus({ noFetch: true, columns: 100 });
  assertOnlyFourColorSgr(statusColored.text, 'agear status');

  // Bold (\x1b[1m) in status output must be reserved strictly for section headings
  const boldLines = statusColored.text.split('\n').filter(line => /\x1b\[1m/.test(line));
  assert.ok(boldLines.length >= 4, 'expected bold section headings');
  for (const line of boldLines) {
    assert.match(line, /^\x1b\[1m\x1b\[37m[A-Z][^\n]*:\x1b\[0m$/u, `unexpected bold usage on line: ${JSON.stringify(line)}`);
  }

  // Ensure skill names, commands, hashes, and Manual/Ask AI labels are NOT bold
  assert.doesNotMatch(statusColored.text, /\x1b\[1m[^\x1b]*(?:browser-skill|agear resolve|Manual:|Ask AI:|61703f8f)/);

  // NO_COLOR parity
  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const statusPlain = await runStatus({ noFetch: true, columns: 100 });
  assert.doesNotMatch(statusPlain.text, /\x1b\[/);
  assert.equal(stripAnsi(statusColored.text), statusPlain.text);

  // Piped non-TTY emits zero ANSI
  const piped = spawnSync(process.execPath, [join(ROOT, 'bin', 'agear.mjs'), 'status', '--no-fetch'], {
    env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined },
    encoding: 'utf8',
  });
  assert.doesNotMatch(piped.stdout, /\x1b\[/);

  // Re-enable FORCE_COLOR=1 and check list, apply --dry-run, diff, doctor, and TUI dashboard header
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = '1';
  writeFileSync(join(repo, 'skills', 'browser-skill', 'SKILL.md'), '---\nname: browser-skill\n---\n# Changed\n');
  for (const [label, output] of [
    ['agear list', await runCli(['list'])],
    ['agear apply --dry-run', await runCli(['apply', '--dry-run'])],
    ['agear diff', await runCli(['diff'])],
    ['agear doctor', await runCli(['doctor', '--no-fetch'])],
    ['TUI header', renderDashboardHeader(buildDashboardState(), '0.1.1', { columns: 80 }).join('\n')],
  ]) {
    assertOnlyFourColorSgr(output, label);
  }
});

test('wrapVisible, wrapIndented, wrapTokenList, and callout handle narrow widths without mid-word breaks or orphan punctuation', t => {
  // Leading indentation before a long token never inserts an empty blank line
  assert.deepEqual(wrapVisible('    superlongtoken', 10), ['    superl', 'ongtoken']);

  // Orphaned leading punctuation stays attached to its preceding word
  const punct = wrapVisible('alpha beta gamma, delta', 17);
  for (const line of punct) {
    assert.ok(!/^[,.;:)\]}]/.test(line.trimStart()), `orphaned leading punctuation in: ${JSON.stringify(punct)}`);
  }

  // Hanging indent aligns continuation lines
  const hung = wrapVisible('• fwd-git-identity [project/FWDProject] (missing 2/2 required) -> agear env setup fwd-git-identity', 55, { hangingIndent: 2 });
  assert.ok(hung.length >= 2);
  for (const line of hung.slice(1)) {
    assert.ok(line.startsWith('  '), `expected hanging indent on: ${JSON.stringify(line)}`);
  }

  // wrapIndented aligns continuation lines to prefix
  const ind = wrapIndented('  ! ', 'fwd-confluence [project/FWDProject] references missing skill fwd-confluence -> did you mean: fwd-db-query, fwd-ur-generation', { width: 68, continuationIndent: '    ' });
  assert.ok(ind.length >= 2);
  assert.ok(ind.every(l => visibleLength(l) <= 68));
  assert.ok(ind.slice(1).every(l => l.startsWith('    ')));

  // wrapTokenList keeps indivisible tokens together
  const toks = ['browser-skill (c92f519c → e311bc6d),', 'ask-matt (61703f8f → 6634aff3),', 'codebase-design (61703f8f → 6634aff3)'];
  const packed = wrapTokenList('  • Updates: ', toks, { width: 68, continuationIndent: '    ' });
  assert.ok(packed.length >= 2);
  assert.ok(packed.slice(1).every(l => l.startsWith('    ')));
  for (const tok of toks) {
    assert.ok(packed.some(l => l.includes(tok)), `token was split across lines: ${tok}\n${packed.join('\n')}`);
  }

  // callout preserves `│` prefix on every wrapped line and keeps width <= target
  const prevForce = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = '1';
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
  });
  const box = callout('Next — resolve unmanaged conflict(s)', [
    `${style.dim('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('or')} ${style.cmd('agear resolve <id> local | repo | <file>')} ${style.dim('(preview:')} ${style.cmd('agear apply --dry-run')}${style.dim(')')}`,
    `${style.dim('Ask AI:')}  ${style.white('"Run agear resolve -j, merge the conflicting local and repo items, then run agear apply -j."')}`,
  ], 'warn', { width: 68 });
  assertOnlyFourColorSgr(box, 'callout');
  for (const line of stripAnsi(box).split('\n')) {
    assert.ok(line.startsWith('│'), `callout line missing │ prefix: ${line}`);
    assert.ok(line.length <= 68, `callout line exceeded 68 cols (${line.length}): ${line}`);
  }
});

test('agear status formats cleanly at 68, 72, 80, and 140 columns with intact callouts, tokens, and hanging indents', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-narrow-status-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home } = createOwnerScaleFixture(root);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
  });

  const indivisibleTokens = [
    'codebase-design',
    'grill-with-docs',
    'fwd-confluence',
    'fwd-git-submit-workflow',
    'fwd-local-iconnect-startup',
    'fwd-sync-worklog-to-ecd',
    'preview:',
    'update',
    'items,',
    '61703f8f → 6634aff3',
  ];

  for (const cols of [68, 72, 80, 140]) {
    const res = await runStatus({ noFetch: true, columns: cols });
    const plain = stripAnsi(res.text);
    const lines = plain.split('\n');

    // No bogus suggestions or legacy symbols
    assert.doesNotMatch(plain, /did you mean|closest match/u, `unexpected fuzzy suggestion at ${cols} cols:\n${plain}`);
    assert.doesNotMatch(plain, /->|›|✗|⚠/u, `unexpected legacy symbol at ${cols} cols:\n${plain}`);

    // Upstream updates render as an aligned vertical list with `•` and `→`
    const upStart = lines.findIndex(l => l.startsWith('Upstream updates available (10):'));
    assert.ok(upStart >= 0, `expected vertical upstream updates heading at ${cols} cols:\n${plain}`);
    const upEnd = lines.findIndex((l, idx) => idx > upStart && l.trim().startsWith('Run agear sync --with-updates'));
    assert.ok(upEnd > upStart, `expected upstream footer hint at ${cols} cols:\n${plain}`);
    const upRows = lines.slice(upStart + 1, upEnd).filter(l => l.startsWith('  • '));
    assert.equal(upRows.length, 10, `expected 10 vertical upstream rows at ${cols} cols`);
    const arrowCols = new Set(upRows.map(l => l.indexOf('→')));
    assert.equal(arrowCols.size, 1, `expected aligned → column in upstream list at ${cols} cols:\n${upRows.join('\n')}`);

    // No orphaned leading commas or closing parens on any wrapped line
    for (const line of lines) {
      assert.ok(!/^\s*[,)]/u.test(line), `orphaned punctuation at ${cols} cols: ${JSON.stringify(line)}`);
    }

    // Callout lines all preserve `│ ` and fit within `cols`
    const calloutLines = lines.filter(l => l.startsWith('│'));
    assert.ok(calloutLines.length >= 3, `expected wrapped callout lines at ${cols} cols`);
    for (const line of calloutLines) {
      assert.ok(line.length <= cols, `callout exceeded ${cols} cols (${line.length}): ${line}`);
    }
    const calloutIdx = lines.findIndex(l => l.startsWith('│'));
    for (let i = calloutIdx; i < lines.length; i += 1) {
      assert.ok(lines[i].startsWith('│'), `callout continuation dropped │ at ${cols} cols: ${lines[i]}`);
    }

    // Indivisible words / skill names / upstream revision pairs stay unbroken on a single line
    for (const tok of indivisibleTokens) {
      assert.ok(
        lines.some(l => l.includes(tok)),
        `expected "${tok}" intact on a single line at ${cols} cols:\n${plain}`,
      );
    }

    // Dangling warning continuations are indented cleanly (never snapping to col 0)
    const danglingStart = lines.findIndex(l => l.startsWith('Env profiles pointing to missing skills'));
    assert.ok(danglingStart >= 0, `missing redesigned dangling heading at ${cols} cols:\n${plain}`);
    for (let i = danglingStart + 1; i < calloutIdx; i += 1) {
      if (!lines[i]) continue;
      assert.ok(lines[i].startsWith('  '), `dangling continuation snapped to col 0 at ${cols} cols: ${JSON.stringify(lines[i])}`);
    }
  }
});

test('createProgress is timer-driven, clears cleanly, respects non-TTY/NO_COLOR, and uses only allowed colors', async t => {
  const prevForce = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  const prevTerm = process.env.TERM;
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
  });

  // Non-TTY emits zero bytes
  process.env.TERM = 'xterm-256color';
  const nonTtyChunks = [];
  const silent = createProgress({ stream: { isTTY: false, write: c => nonTtyChunks.push(c) } });
  silent.start('Working...');
  silent.update('Still working...');
  silent.succeed('Done');
  assert.deepEqual(nonTtyChunks, []);

  // TERM=dumb keeps spinner silent even on TTY
  process.env.TERM = 'dumb';
  const dumbChunks = [];
  const dumbProg = createProgress({ stream: { isTTY: true, columns: 80, write: c => dumbChunks.push(c) } });
  dumbProg.start('Working...');
  dumbProg.stop();
  assert.deepEqual(dumbChunks, []);

  // Rapid update() calls do NOT fake-step frames; timer ticks advance frames smoothly
  process.env.TERM = 'xterm-256color';
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const chunks = [];
  const prog = createProgress({
    stream: { isTTY: true, columns: 80, write: c => chunks.push(c) },
    intervalMs: 20,
  });
  prog.start('Init...');
  prog.update('Skill 1/10');
  prog.update('Skill 2/10');
  prog.update('Skill 3/10');
  const beforeTimer = chunks.join('');
  const framesBeforeTimer = new Set([...beforeTimer].filter(ch => SPINNER_FRAMES.includes(ch)));
  assert.deepEqual([...framesBeforeTimer], [SPINNER_FRAMES[0]], 'rapid synchronous update() calls must not fake-step spinner frames');
  assertOnlyFourColorSgr(beforeTimer, 'spinner active');

  await new Promise(resolve => setTimeout(resolve, 95));
  prog.stop();
  const afterTimer = chunks.join('');
  const framesAfterTimer = new Set([...afterTimer].filter(ch => SPINNER_FRAMES.includes(ch)));
  assert.ok(framesAfterTimer.size >= 3, `expected timer to advance spinner frames smoothly, saw: ${[...framesAfterTimer].join('')}`);
  assert.ok(afterTimer.endsWith('\r\x1b[2K'), 'stop() must clear transient spinner line');

  // succeed / fail write clean colored status lines
  const finChunks = [];
  const finProg = createProgress({ stream: { isTTY: true, columns: 80, write: c => finChunks.push(c) } });
  finProg.start('Running');
  finProg.succeed('All good');
  finProg.fail('Boom');
  assertOnlyFourColorSgr(finChunks.join(''), 'spinner succeed/fail');
  assert.match(stripAnsi(finChunks.join('')), /✓ All good\n/);
  assert.match(stripAnsi(finChunks.join('')), /× Boom\n/);

  // NO_COLOR emits zero SGR color codes
  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const plainChunks = [];
  const plainProg = createProgress({ stream: { isTTY: true, columns: 80, write: c => plainChunks.push(c) } });
  plainProg.start('Plain...');
  plainProg.stop();
  assert.equal(collectSgrCodes(plainChunks.join('')).size, 0, 'NO_COLOR spinner must emit zero SGR codes');
});

test('agear status writes spinner to TTY stderr only and stays silent on --json / non-TTY', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-status-spinner-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home } = createOwnerScaleFixture(root);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
  });

  const ttyErr = [];
  const statusRes = await runStatus({
    stderr: { isTTY: true, columns: 80, write: c => ttyErr.push(c) },
    columns: 80,
  });
  assert.ok(ttyErr.join('').length > 0, 'expected spinner output on TTY stderr');
  assert.ok(ttyErr.join('').endsWith('\r\x1b[2K'), 'expected spinner line cleared before status returns');
  assert.doesNotMatch(statusRes.text, /\x1b\[2K/, 'status stdout must never contain spinner escape codes');

  const jsonErr = [];
  await runStatus({
    json: true,
    stderr: { isTTY: true, columns: 80, write: c => jsonErr.push(c) },
  });
  assert.equal(jsonErr.join(''), '', '--json must silence spinner even on TTY stderr');

  const pipedErr = [];
  await runStatus({
    stderr: { isTTY: false, columns: 80, write: c => pipedErr.push(c) },
  });
  assert.equal(pipedErr.join(''), '', 'non-TTY stderr must silence spinner');
});

test('agear sync ticks timer-driven spinner smoothly during slow async git network calls', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-sync-spinner-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const remoteBare = join(root, 'remote.git');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  runGit(['init', '--bare', '-b', 'main', remoteBare]);
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.name', 'test'], { cwd: repo });
  runGit(['config', 'user.email', 'test@local'], { cwd: repo });
  runGit(['remote', 'add', 'origin', remoteBare], { cwd: repo });
  writeFileSync(join(repo, 'sync.json'), JSON.stringify({ version: 2 }));
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  runGit(['push', '-u', 'origin', 'main'], { cwd: repo });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    skillTargets: [join(home, '.agents', 'skills')],
    hosts: 'auto',
    projects: {},
  }));

  const slowGit = join(binDir, 'git');
  writeFileSync(slowGit, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
const argv = process.argv.slice(2);
const run = () => {
  const res = spawnSync(${JSON.stringify(REAL_GIT)}, argv, { stdio: 'inherit' });
  process.exit(res.status ?? 1);
};
if (argv.includes('fetch')) setTimeout(run, 360);
else run();
`, 'utf8');
  chmodSync(slowGit, 0o755);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GIT_BIN: slowGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
  });

  const ttyErr = [];
  const progress = createProgress({
    stream: { isTTY: true, columns: 80, write: c => ttyErr.push(c) },
    intervalMs: 40,
  });
  try {
    await runSync({ progress, noApply: true, noAdoptNew: true });
  } finally {
    progress.stop();
  }
  const output = ttyErr.join('');
  const distinctFrames = new Set([...output].filter(ch => SPINNER_FRAMES.includes(ch)));
  assert.ok(distinctFrames.size >= 4, `expected spinner to rotate continuously during slow git fetch, got frames: ${[...distinctFrames].join('')}`);
  assert.ok(output.endsWith('\r\x1b[2K'));
});

test('directoryHash caches per-pass digests and refreshUpstreamUpdateCache bounds concurrency and memoizes gh auth', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-perf-cache-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sampleDir = join(root, 'skill');
  mkdirSync(sampleDir, { recursive: true });
  writeFileSync(join(sampleDir, 'SKILL.md'), '---\nname: sample\n---\n# v1\n');
  const cache = new Map();
  const h1 = directoryHash(sampleDir, { cache });
  // Mutate file on disk; cache hit must return memoized digest for the same pass
  writeFileSync(join(sampleDir, 'SKILL.md'), '---\nname: sample\n---\n# v2\n');
  assert.equal(directoryHash(sampleDir, { cache }), h1);
  assert.notEqual(directoryHash(sampleDir), h1);

  const home = join(root, 'home');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const binDir = join(root, 'bin');
  const ghLog = join(root, 'gh.log');
  const gitLog = join(root, 'git.log');
  mkdirSync(repo, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(ghLog, '', 'utf8');
  writeFileSync(gitLog, '', 'utf8');

  const remoteMap = {};
  const skills = {};
  for (let i = 0; i < 6; i += 1) {
    const bare = join(root, `up-${i}.git`);
    const work = join(root, `up-work-${i}`);
    const url = `https://github.com/cache-org/repo-${i}.git`;
    remoteMap[url] = bare;
    runGit(['init', '--bare', '-b', 'main', bare]);
    runGit(['init', '-b', 'main', work]);
    runGit(['config', 'user.name', 'test'], { cwd: work });
    runGit(['config', 'user.email', 'test@local'], { cwd: work });
    writeFileSync(join(work, 'README.md'), `repo ${i}\n`);
    runGit(['add', '-A'], { cwd: work });
    runGit(['commit', '-m', 'init'], { cwd: work });
    const sha = runGit(['rev-parse', 'HEAD'], { cwd: work }).stdout.trim();
    runGit(['remote', 'add', 'origin', bare], { cwd: work });
    runGit(['push', '-u', 'origin', 'main'], { cwd: work });
    // Two skills sharing the same upstream repo must be deduplicated
    skills[`s-${i}-a`] = { source: `cache-org/repo-${i}`, url, subpath: 'a', commit: '0'.repeat(40) };
    skills[`s-${i}-b`] = { source: `cache-org/repo-${i}`, url, subpath: 'b', commit: sha };
  }
  writeFileSync(join(repo, 'upstreams.json'), JSON.stringify({ version: 1, skills, extensions: {} }));

  const fakeGh = join(binDir, 'gh');
  writeFileSync(fakeGh, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');
process.exit(args[0] === 'auth' && args[1] === 'status' ? 0 : 1);
`, 'utf8');
  chmodSync(fakeGh, 0o755);

  const fakeGit = join(binDir, 'git');
  writeFileSync(fakeGit, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const MAP = ${JSON.stringify(remoteMap)};
const argv = process.argv.slice(2);
const isLsRemote = argv.includes('ls-remote');
const start = Date.now();
const mapped = argv.map(a => (Object.hasOwn(MAP, a) ? MAP[a] : a));
const finish = () => {
  const res = spawnSync(${JSON.stringify(REAL_GIT)}, mapped, { encoding: 'utf8' });
  if (isLsRemote) {
    appendFileSync(${JSON.stringify(gitLog)}, JSON.stringify({ start, end: Date.now() }) + '\\n');
  }
  process.stdout.write(res.stdout ?? '');
  process.stderr.write(res.stderr ?? '');
  process.exit(res.status ?? 1);
};
if (isLsRemote) setTimeout(finish, 120);
else finish();
`, 'utf8');
  chmodSync(fakeGit, 0o755);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
  });

  if (existsSync(upstreamCheckCacheFile())) rmSync(upstreamCheckCacheFile(), { force: true });
  const updates = await refreshUpstreamUpdateCache(repo, { force: true, concurrency: 2 });
  assert.equal(updates.length, 6);

  const ghCalls = readFileSync(ghLog, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(ghCalls.length, 1, `expected memoized gh auth status call count === 1, got ${ghCalls.length}`);

  const intervals = readFileSync(gitLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(intervals.length, 6, 'expected 6 deduplicated ls-remote calls for 12 skills');
  let maxOverlap = 0;
  for (const a of intervals) {
    const overlap = intervals.filter(b => b.start < a.end && b.end > a.start).length;
    if (overlap > maxOverlap) maxOverlap = overlap;
  }
  assert.ok(maxOverlap <= 2, `expected bounded concurrency <= 2, observed overlap ${maxOverlap}`);
});

test('agear status keeps bound-project pending (local-modified) summary unbroken across OS path lengths and widths', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-wrap-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home, repo, projDir } = createOwnerScaleFixture(root);

  // Edit 1 project skill copy and pin projectSkillTargets to the 2 populated dirs so status reports `1 pending (local-modified)`
  const cfgPath = join(home, '.config', 'agear', 'v2-config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.projectSkillTargets = { FWDProject: ['.agents/skills', '.claude/skills'] };
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const localFile = join(projDir, '.agents', 'skills', 'fwd-db-query', 'SKILL.md');
  writeFileSync(localFile, '---\nname: fwd-db-query\n---\n# local edit\n');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
  });

  // Reproduce the exact Ubuntu CI wrap boundary (where `<prefix> (<path>): N synced, M pending` fits
  // inside width while `(local-modified)` overflows by a few columns), plus 68/80/140 cols.
  const fullLineLen = `  project/FWDProject (${projDir}): 7 synced, 1 pending (local-modified)`.length;
  const ciBoundaryCols = fullLineLen - 12;

  for (const cols of [68, 80, ciBoundaryCols, 140]) {
    const res = await runStatus({ noFetch: true, columns: cols });
    const lines = stripAnsi(res.text).split('\n');
    const matchLine = lines.find(l => /\b1 pending \(local-modified\)/.test(l));
    assert.ok(
      matchLine,
      `expected "1 pending (local-modified)" unbroken on one line at ${cols} cols:\n${res.text}`,
    );
    assert.ok(
      matchLine.length <= cols,
      `expected summary line <= ${cols} cols (${matchLine.length}): ${matchLine}`,
    );
  }
});

test('rankSkillCandidates rejects shared-prefix noise and keeps genuine typos and renames', () => {
  const pool = [
    'fwd-db-query',
    'fwd-fds-generation',
    'fwd-incident-diagnostic',
    'fwd-ur-generation',
    'fwd-git-identity',
    'sec-skill',
    'db-query',
  ];

  // Unrelated skills sharing only the `fwd-` (or `fwd-git-`) prefix must NOT match
  for (const unrelated of [
    'fwd-confluence',
    'fwd-git-submit-workflow',
    'fwd-local-iconnect-startup',
    'fwd-sync-worklog-to-ecd',
  ]) {
    assert.deepEqual(
      rankSkillCandidates(unrelated, pool),
      [],
      `expected no fuzzy suggestions for unrelated skill "${unrelated}"`,
    );
  }

  // Genuine typos and minor renames must still match cleanly
  assert.deepEqual(rankSkillCandidates('fwd-db-qurey', pool), ['fwd-db-query']);
  assert.deepEqual(rankSkillCandidates('fwd-db-qury', pool), ['fwd-db-query']);
  assert.deepEqual(rankSkillCandidates('db-qurey', pool), ['db-query']);
  assert.deepEqual(rankSkillCandidates('sec-skil', pool), ['sec-skill']);
  assert.deepEqual(rankSkillCandidates('fwe-db-query', pool), ['fwd-db-query']);
  assert.deepEqual(rankSkillCandidates('db-query', ['fwd-db-query', 'fwd-ur-generation']), ['fwd-db-query']);
  // Exact match is handled by cross-scope detection, never as a fuzzy typo suggestion
  assert.ok(!rankSkillCandidates('fwd-db-query', pool).includes('fwd-db-query'));
  assert.deepEqual(rankSkillCandidates('fwd-db-query', ['fwd-db-query', 'fwd-ur-generation']), []);
});

test('inspectDanglingProfileSkills detects cross-scope skills and formats cleanly at 120 and 70 cols across status and env', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-dangling-ux-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home, repo } = createOwnerScaleFixture(root);

  // Add a typo profile and a cross-scope profile (project profile pointing to a global skill `browser-skill`)
  const projEnvPath = join(repo, 'projects', 'FWDProject', 'env-profiles.json');
  const projEnv = JSON.parse(readFileSync(projEnvPath, 'utf8'));
  projEnv.profiles['fwd-db-typo'] = { skills: ['fwd-db-qurey'], keys: [] };
  projEnv.profiles['fwd-global-ref'] = { skills: ['browser-skill'], keys: [] };
  writeFileSync(projEnvPath, JSON.stringify(projEnv));

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    FORCE_COLOR: '1',
    NO_COLOR: undefined,
  });

  const dangling = inspectDanglingProfileSkills(repo);
  const byProfile = new Map(dangling.map(d => [d.profile, d]));

  for (const id of ['fwd-confluence', 'fwd-git-pat', 'fwd-git-identity', 'fwd-local-db', 'fwd-worklog']) {
    const item = byProfile.get(id);
    assert.ok(item, `expected dangling entry for ${id}`);
    assert.deepEqual(item.candidates, []);
    assert.equal(item.found_in_scopes, undefined);
  }
  assert.deepEqual(byProfile.get('fwd-db-typo').candidates, ['fwd-db-query']);
  assert.equal(byProfile.get('fwd-db-typo').found_in_scopes, undefined);
  assert.deepEqual(byProfile.get('fwd-global-ref').candidates, []);
  assert.deepEqual(byProfile.get('fwd-global-ref').found_in_scopes, ['global']);

  // Wide (120 cols): aligned columns and clean sub-notes
  const wideColored = formatDanglingProfileNotices(dangling, { width: 120 }).join('\n');
  assertOnlyFourColorSgr(wideColored, 'formatDanglingProfileNotices(120)');
  const wideBoldLines = wideColored.split('\n').filter(l => /\x1b\[1m/.test(l));
  assert.equal(wideBoldLines.length, 1);
  assert.match(wideBoldLines[0], /^\x1b\[1m\x1b\[37mEnv profiles pointing to missing skills \(7\):\x1b\[0m$/u);
  const wideLines = stripAnsi(wideColored).split('\n');
  const wideRows = wideLines.filter(l => l.startsWith('  ! '));
  assert.equal(wideRows.length, 7);
  const colPositions = new Set(wideRows.map(l => l.indexOf('missing skill:')));
  assert.equal(colPositions.size, 1, `expected aligned "missing skill:" column at 120 cols:\n${wideRows.join('\n')}`);
  assert.ok(wideLines.some(l => l.includes('→ closest match: fwd-db-query')));
  assert.ok(wideLines.some(l => l.includes('→ exists in global skills (not in project/FWDProject)')));
  assert.ok(wideLines.some(l => l.includes('(Update or remove stale entries in env-profiles.json)')));
  assert.doesNotMatch(wideLines.join('\n'), /->|did you mean/u);

  // Narrow (70 cols): wraps cleanly <= 70 cols with hanging indents
  const narrowColored = formatDanglingProfileNotices(dangling, { width: 70 }).join('\n');
  assertOnlyFourColorSgr(narrowColored, 'formatDanglingProfileNotices(70)');
  const narrowLines = stripAnsi(narrowColored).split('\n');
  for (let i = 1; i < narrowLines.length; i += 1) {
    assert.ok(narrowLines[i].length <= 70, `narrow line exceeded 70 cols (${narrowLines[i].length}): ${narrowLines[i]}`);
    assert.ok(narrowLines[i].startsWith('  '), `narrow continuation snapped to col 0: ${JSON.stringify(narrowLines[i])}`);
    assert.ok(!/^\s*[,)]/u.test(narrowLines[i]), `orphaned punctuation: ${JSON.stringify(narrowLines[i])}`);
  }
  assert.ok(narrowLines.some(l => l.includes('fwd-local-iconnect-startup')));
  assert.ok(narrowLines.some(l => l.includes('→ closest match: fwd-db-query')));
  assert.ok(narrowLines.some(l => l.includes('exists in global skills')));
  assert.doesNotMatch(narrowLines.join('\n'), /->|did you mean/u);

  // Verify `agear status`, `agear env list`, and `agear env check` share the redesigned output & 4-color policy
  const statusOut = await runStatus({ noFetch: true, columns: 120 });
  const envListOut = await runEnv(['list'], { repoPath: repo, columns: 120 });
  const envCheckOut = await runEnv(['check'], { repoPath: repo, columns: 120 });
  for (const [label, output] of [
    ['agear status', statusOut.text],
    ['agear env list', envListOut.text],
    ['agear env check', envCheckOut.text],
  ]) {
    assertOnlyFourColorSgr(output, label);
    const plain = stripAnsi(output);
    assert.match(plain, /Env profiles pointing to missing skills \(7\):/u, `missing heading in ${label}`);
    assert.match(plain, /→ closest match: fwd-db-query/u, `missing closest match in ${label}`);
    assert.match(plain, /→ exists in global skills \(not in project\/FWDProject\)/u, `missing cross-scope hint in ${label}`);
    assert.doesNotMatch(plain, /did you mean/u, `unexpected legacy text in ${label}`);
    const boldLines = output.split('\n').filter(l => /\x1b\[1m/.test(l));
    for (const line of boldLines) {
      assert.match(line, /^\x1b\[1m\x1b\[37m/u, `unexpected bold styling in ${label}: ${JSON.stringify(line)}`);
    }
  }
});

test('formatUpstreamUpdateList aligns vertical rows, caps >10 items, and wraps cleanly at 70 cols', () => {
  const four = [
    { id: 'prototype', from: '0cf239c8', to: '6634aff3' },
    { id: 'browser-skill', from: 'c92f519c', to: 'e311bc6d' },
    { id: 'find-skills', from: '0598245d', to: 'fc7f47a4' },
    { id: 'orca-cli', from: '5c0910f4', to: '4d9810de' },
  ];
  const wideLines = formatUpstreamUpdateList(four, { width: 120 }).map(stripAnsi);
  assert.equal(wideLines.length, 4);
  assert.ok(wideLines.every(l => l.startsWith('  • ')));
  assert.equal(new Set(wideLines.map(l => l.indexOf('→'))).size, 1, `expected aligned → column:\n${wideLines.join('\n')}`);
  assert.doesNotMatch(wideLines.join('\n'), /->|›|✗/u);

  const many = Array.from({ length: 29 }, (_, idx) => ({
    id: `skill-${String(idx + 1).padStart(2, '0')}`,
    from: '61703f8f',
    to: '6634aff3',
  }));
  const capped = formatUpstreamUpdateList(many, { width: 120, limit: 10 }).map(stripAnsi);
  assert.equal(capped.length, 11);
  assert.equal(capped[10], '  … (+19 more)');

  const longRows = [
    { id: 'project/FWDProject/fwd-very-long-skill-name-for-wrapping', from: '0cf239c8', to: '6634aff3', source: 'salveandtango/skills-monorepo' },
    { id: 'orca-cli', from: '5c0910f4', to: '4d9810de', source: 'salveandtango/skills-monorepo' },
  ];
  const narrow = formatUpstreamUpdateList(longRows, { width: 70, showSource: true }).map(stripAnsi);
  assert.ok(narrow.every(l => l.length <= 70), `narrow upstream line exceeded 70 cols:\n${narrow.join('\n')}`);
  assert.ok(narrow.some(l => l.includes('0cf239c8 → 6634aff3')));
  assert.ok(narrow.some(l => l.includes('5c0910f4 → 4d9810de')));
  assert.ok(narrow.slice(1).every(l => l.startsWith('  ')), `expected indented rows:\n${narrow.join('\n')}`);
  assert.doesNotMatch(narrow.join('\n'), /->|›|✗/u);
});

test('unified symbols and 4-color ANSI policy apply across CLI commands and TUI helpers', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-symbol-audit-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { home } = createOwnerScaleFixture(root);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    FORCE_COLOR: '1',
    NO_COLOR: undefined,
  });

  const outputs = [
    ['status', (await runStatus({ noFetch: true, columns: 100 })).text],
    ['doctor', await runCli(['doctor', '--no-fetch'])],
    ['list', await runCli(['list'])],
    ['apply --dry-run', await runCli(['apply', '--dry-run'])],
    ['diff', await runCli(['diff'])],
    ['env list', await runCli(['env', 'list'])],
    ['env check', await runCli(['env', 'check'])],
    ['resolve', await runCli(['resolve'])],
    ['config list', await runCli(['config', 'list'])],
    ['project list', await runCli(['project', 'list'])],
    ['upstream list', await runCli(['upstream', 'list'])],
    ['ignore --list', await runCli(['ignore', '--list'])],
    ['TUI header', renderDashboardHeader(buildDashboardState(), '0.1.1', { columns: 80 }).join('\n')],
    ['TUI panel info', panel('Info', ['detail'], 'info')],
    ['TUI panel ok', panel('OK', ['detail'], 'ok')],
    ['TUI panel warn', panel('Warn', ['detail'], 'warn')],
    ['TUI panel err', panel('Error', ['detail'], 'err')],
  ];

  for (const [label, output] of outputs) {
    assertOnlyFourColorSgr(output, label);
    const plain = stripAnsi(output);
    assert.doesNotMatch(plain, /->|›|✗|⚠/u, `unexpected legacy symbol in ${label}:\n${plain}`);
  }
  assert.match(stripAnsi(panel('Info', ['detail'], 'info')), /^• Info/u);
  assert.match(stripAnsi(panel('OK', ['detail'], 'ok')), /^✓ OK/u);
  assert.match(stripAnsi(panel('Warn', ['detail'], 'warn')), /^! Warn/u);
  assert.match(stripAnsi(panel('Error', ['detail'], 'err')), /^× Error/u);
});

test('formatBulletList and formatInlineOrBulletList render vertical capped lists without mid-hyphen splits', () => {
  const names = [
    'agear', 'answer-me-with-html', 'ask-matt', 'code-review',
    'codebase-design', 'diagnosing-bugs', 'domain-modeling', 'grill-me',
    ...Array.from({ length: 44 }, (_, i) => `extra-${i + 1}`),
  ];

  // Single item stays compact inline
  const single = formatInlineOrBulletList('Unchanged / up to date (1):', ['grill-me'], { width: 70 }).map(stripAnsi);
  assert.deepEqual(single, ['Unchanged / up to date (1): grill-me']);

  // Multi-item (52) renders vertically, capped at 8 + `… (+44 more)`, keeping `grill-me` intact
  const multi = formatInlineOrBulletList('Unchanged / up to date (52):', names, { width: 70, limit: 8 }).map(stripAnsi);
  assert.equal(multi[0], 'Unchanged / up to date (52):');
  assert.equal(multi.slice(1, 9).length, 8);
  assert.ok(multi.slice(1, 9).every(l => l.startsWith('  • ')));
  assert.ok(multi.includes('  • grill-me'));
  assert.equal(multi.at(-1), '  … (+44 more)');
  assert.doesNotMatch(multi.join('\n'), /grill\n|^-me/u);

  const rawBullets = formatBulletList(['alpha-beta', 'gamma-delta'], { width: null, limit: 1 }).map(stripAnsi);
  assert.deepEqual(rawBullets, ['  • alpha-beta', '  … (+1 more)']);
});

test('outputViewer aligns title, dividers, body lines, and callouts to a 2-space margin and matches content width', async t => {
  const prevForce = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = '1';
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
  });

  const upToDate = [
    'agear', 'answer-me-with-html', 'ask-matt', 'code-review',
    'codebase-design', 'diagnosing-bugs', 'domain-modeling', 'grill-me',
    ...Array.from({ length: 44 }, (_, i) => `extra-${i + 1}`),
  ];

  for (const cols of [100, 70]) {
    const contentWidth = Math.max(24, Math.min(cols - 4, 140));
    const body = [
      style.dim('Upstream check complete (12 repo(s) + 1 built-in, 7 archived skipped)'),
      '',
      section('Unchanged / up to date (52):'),
      ...formatBulletList(upToDate, { width: contentWidth, limit: 8 }),
      '',
      section('Errors:'),
      ...formatBulletList(
        ['prototype: invalid skill or project identifier in upstreams.json'],
        { width: contentWidth, limit: Infinity, bullet: style.red('×'), formatItem: s => style.red(s) },
      ),
      '',
      section('Skipped locally customized skill(s) (1) — protected from overwrite:'),
      `  ${style.yellow('!')} ${style.white('skill/browser-skill')}  ${style.dim('c92f519c')} ${style.dim('→')} ${style.yellow('e311bc6d')}  ${style.dim('(Tencent/BrowserSkill)')}`,
      '',
      callout('Resolve upstream vs local customizations', [
        `${style.dim('Manual:')}  ${style.cmd('agear update browser-skill --force')}  ${style.dim('(overwrite local customizations with upstream)')}`,
        `         ${style.cmd('agear upstream pin browser-skill')}  ${style.dim('(keep local version and mark upstream current)')}`,
        `${style.dim('Ask AI:')}  ${style.white('"Run agear update -j, merge upstream changes into skippedModified skills, then run agear upstream pin <id> <toCommit> and agear sync -j."')}`,
      ], 'warn', { width: contentWidth }),
    ].join('\n');

    const io = createScriptedTuiIO(['enter'], { columns: cols, rows: 40 });
    await outputViewer({
      title: 'Upstream Update Result',
      content: body,
      tone: 'err',
      backLabel: 'Back to settings',
      io,
    });
    const rendered = io.frames[0];
    assertOnlyFourColorSgr(rendered, `outputViewer(${cols})`);
    const lines = stripAnsi(rendered).split('\n');

    // Every non-empty line starts with the exact 2-space margin
    for (const line of lines) {
      if (!line) continue;
      assert.ok(line.startsWith('  '), `expected 2-space margin at ${cols} cols: ${JSON.stringify(line)}`);
      assert.ok(line.length <= cols, `line exceeded ${cols} cols (${line.length}): ${JSON.stringify(line)}`);
    }

    // Both dividers match contentWidth (96 at 100 cols — NOT clamped to 84!)
    const dividers = lines.filter(l => /^  ─+$/.test(l));
    assert.equal(dividers.length, 2);
    assert.equal(dividers[0].trim().length, contentWidth, `divider width mismatch at ${cols} cols`);
    assert.equal(dividers[1].trim().length, contentWidth, `bottom divider width mismatch at ${cols} cols`);

    // `grill-me` stays intact on one bullet line and capped summary shows `… (+44 more)`
    assert.ok(lines.some(l => l.trim() === '• grill-me'));
    assert.ok(lines.some(l => l.trim() === '… (+44 more)'));
    assert.doesNotMatch(lines.join('\n'), /grill\n\s*-me/u);
    assert.ok(lines.some(l => l.startsWith('  │ Ask AI:')));
    assert.ok(lines.filter(l => l.startsWith('  │')).length >= 4);
  }
});

function withStdoutTty(t, isTTY) {
  const prev = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
  t.after(() => {
    if (prev) Object.defineProperty(process.stdout, 'isTTY', prev);
    else delete process.stdout.isTTY;
  });
}

test('TUI Sync Complete and Confirm Sync Preview retain 4-color ANSI codes through sync-worker on a TTY without FORCE_COLOR, and stay plain in non-TTY / NO_COLOR / -j', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-sync-colors-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const projDir = join(root, 'FWDProject');
  const targetDir = join(home, '.agents', 'skills');
  const remoteBare = join(root, 'origin.git');
  const upstreamBare = join(root, 'upstream.git');
  const upstreamWork = join(root, 'upstream-work');

  mkdirSync(join(home, '.config', 'agear'), { recursive: true });
  mkdirSync(join(repo, 'skills', 'browser-skill'), { recursive: true });
  mkdirSync(join(repo, 'projects', 'FWDProject'), { recursive: true });
  mkdirSync(projDir, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(upstreamWork, { recursive: true });

  // Local upstream repo with two commits so `withUpdates: true` detects a newer commit and skips the customized local skill.
  runGit(['init', '--bare', '-b', 'main', upstreamBare]);
  runGit(['init', '-b', 'main'], { cwd: upstreamWork });
  runGit(['config', 'user.name', 'upstream'], { cwd: upstreamWork });
  runGit(['config', 'user.email', 'upstream@local'], { cwd: upstreamWork });
  writeFileSync(join(upstreamWork, 'SKILL.md'), '---\nname: browser-skill\n---\n# Upstream v1\n');
  runGit(['add', '-A'], { cwd: upstreamWork });
  runGit(['commit', '-m', 'v1'], { cwd: upstreamWork });
  const v1Commit = runGit(['rev-parse', 'HEAD'], { cwd: upstreamWork }).stdout.trim();
  const v1Hash = directoryHash(upstreamWork);
  runGit(['remote', 'add', 'origin', upstreamBare], { cwd: upstreamWork });
  runGit(['push', '-u', 'origin', 'main'], { cwd: upstreamWork });

  writeFileSync(join(upstreamWork, 'SKILL.md'), '---\nname: browser-skill\n---\n# Upstream v2\n');
  runGit(['add', '-A'], { cwd: upstreamWork });
  runGit(['commit', '-m', 'v2'], { cwd: upstreamWork });
  const v2Commit = runGit(['rev-parse', 'HEAD'], { cwd: upstreamWork }).stdout.trim();
  runGit(['push', 'origin', 'main'], { cwd: upstreamWork });

  // Initial sync repo with clean v1 browser-skill + missing env profile `263-imap`.
  writeFileSync(join(repo, 'skills', 'browser-skill', 'SKILL.md'), '---\nname: browser-skill\n---\n# Upstream v1\n');
  writeFileSync(join(repo, 'projects', 'FWDProject', 'notes.md'), 'v1\n');
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      '263-imap': { skills: ['browser-skill'], keys: ['IMAP_USER', 'IMAP_PASS'] },
    },
  }));
  writeFileSync(join(repo, 'upstreams.json'), JSON.stringify({
    version: 1,
    skills: {
      'browser-skill': {
        source: 'local/browser-skill',
        url: upstreamBare,
        subpath: '.',
        commit: v1Commit,
        treeHash: v1Hash,
        exclude: [],
      },
    },
    extensions: {},
  }));
  symlinkSync(join(repo, 'skills', 'browser-skill'), join(targetDir, 'browser-skill'));

  runGit(['init', '--bare', '-b', 'main', remoteBare]);
  runGit(['init', '-b', 'main'], { cwd: repo });
  runGit(['config', 'user.name', 'test'], { cwd: repo });
  runGit(['config', 'user.email', 'test@local'], { cwd: repo });
  runGit(['remote', 'add', 'origin', remoteBare], { cwd: repo });
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'init'], { cwd: repo });
  runGit(['push', '-u', 'origin', 'main'], { cwd: repo });

  writeFileSync(join(home, '.config', 'agear', 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: repo,
    remote: 'origin',
    branch: 'main',
    skillTargets: [targetDir],
    hosts: 'auto',
    projects: { FWDProject: projDir },
  }));
  writeFileSync(join(home, '.local', 'state', 'agear', 'v2-applied.json'), JSON.stringify({
    version: 1,
    skills: {
      [targetDir]: {
        'browser-skill': {
          target: join(repo, 'skills', 'browser-skill'),
          treeHash: v1Hash,
        },
      },
    },
    extensions: {},
    projects: {},
  }));
  writeFileSync(join(home, '.local', 'state', 'agear', 'upstream-check.json'), JSON.stringify({
    version: 1,
    repoDir: repo,
    checkedAt: new Date().toISOString(),
    available: [{
      id: 'browser-skill',
      source: 'local/browser-skill',
      from: v1Commit.slice(0, 8),
      to: v2Commit.slice(0, 8),
      toCommit: v2Commit,
    }],
  }));

  // Customize browser-skill and edit FWDProject so sync skips protected upstream skill, commits, and pushes.
  writeFileSync(join(repo, 'skills', 'browser-skill', 'SKILL.md'), '---\nname: browser-skill\n---\n# Local custom\n');
  writeFileSync(join(repo, 'projects', 'FWDProject', 'notes.md'), 'v2\n');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    TERM: 'xterm-256color',
    FORCE_COLOR: undefined,
    NO_COLOR: undefined,
  });
  withStdoutTty(t, true);

  // Confirm worker path is active (structured-cloneable options only).
  assert.equal(canUseSyncWorker({ offlineUpstreamCheck: true }), true);

  const tuiIO = createScriptedTuiIO(['enter', 'enter', 'enter', 'escape'], { columns: 116, rows: 24 });
  await runCli(['tui'], { tuiIO, offlineUpstreamCheck: true });

  const previewFrame = tuiIO.frames.find(f => /Confirm Sync — Preview/.test(stripAnsi(f)));
  assert.ok(previewFrame, 'expected Confirm Sync — Preview frame');
  assertOnlyFourColorSgr(previewFrame, 'Confirm Sync — Preview');
  assert.match(previewFrame, /\x1b\[(?:31|32|33|37)m/, 'Confirm Sync — Preview diff must keep ANSI colors via worker');

  const syncFrame = tuiIO.frames.find(f => /Sync Complete/.test(stripAnsi(f)));
  assert.ok(syncFrame, 'expected Sync Complete frame');
  assertOnlyFourColorSgr(syncFrame, 'TUI Sync Complete');

  const syncRawLines = syncFrame.split('\n');
  const syncPlainLines = syncRawLines.map(stripAnsi);
  assert.ok(syncPlainLines.length <= 23, `expected Sync Complete frame <= 23 lines at rows=24, got ${syncPlainLines.length}`);
  assert.ok(syncPlainLines.some(l => /✓ Sync Complete/.test(l)), 'expected unclipped ✓ Sync Complete title');
  assert.ok(syncPlainLines.some(l => /Enter \/ Esc Back to dashboard/.test(l)), 'expected unclipped footer at rows=24');

  const divIndices = syncPlainLines
    .map((l, idx) => (/^  ─+$/.test(l) ? idx : -1))
    .filter(idx => idx >= 0);
  assert.equal(divIndices.length, 2, 'expected two horizontal dividers in Sync Complete frame');
  const bodyRaw = syncRawLines.slice(divIndices[0] + 1, divIndices[1]).join('\n');
  const bodyPlain = stripAnsi(bodyRaw);
  const bodySgr = assertOnlyFourColorSgr(bodyRaw, 'TUI Sync Complete body');

  // Verify exact expected semantic colors in body (green, yellow, dim, white) and zero bold in body.
  assert.ok(bodySgr.has('32'), `expected green (32) in Sync Complete body, got: ${[...bodySgr].join(', ')}`);
  assert.ok(bodySgr.has('33'), `expected yellow (33) in Sync Complete body, got: ${[...bodySgr].join(', ')}`);
  assert.ok(bodySgr.has('2'), `expected dim (2) in Sync Complete body, got: ${[...bodySgr].join(', ')}`);
  assert.ok(bodySgr.has('37'), `expected white (37) in Sync Complete body, got: ${[...bodySgr].join(', ')}`);
  assert.ok(!bodySgr.has('1'), `expected zero bold (1) in Sync Complete body, got: ${[...bodySgr].join(', ')}`);

  assert.match(bodyRaw, /\x1b\[32m✓\x1b\[0m \x1b\[32mCommitted local changes:\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[32m✓\x1b\[0m \x1b\[32mPushed main to origin\.\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[33m!\x1b\[0m \x1b\[33mSkipped 1 customized upstream skill\(s\) \(protected\):\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[33m│\x1b\[0m \x1b\[33mTips & Next steps\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[33mEnv profile\(s\) missing required local variables\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[33m\(missing 2\/2 required\)\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[2m•\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[2mManual:\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[2mAsk AI:\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[37mskill\/browser-skill\x1b\[0m: \x1b\[33mupdated\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[37mbrowser-skill\x1b\[0m/);
  assert.match(bodyRaw, /\x1b\[37m263-imap\x1b\[0m/);
  assert.match(bodyPlain, /Tips & Next steps/);

  // Verify outputViewer keeps header, scroll note, and footer unclipped at rows=18.
  const bodyLines = bodyRaw.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === ''));
  const unindentedBody = bodyLines.map(l => l.replace(/^  /, '')).join('\n');
  const shortIO = createScriptedTuiIO(['enter'], { columns: 116, rows: 18 });
  await outputViewer({ title: 'Sync Complete', content: unindentedBody, tone: 'ok', io: shortIO });
  const shortLines = stripAnsi(shortIO.frames[0]).split('\n');
  assert.ok(shortLines.length <= 17, `expected outputViewer <= 17 lines at rows=18, got ${shortLines.length}`);
  assert.ok(shortLines.some(l => /✓ Sync Complete/.test(l)));
  assert.ok(shortLines.some(l => /Lines 1-\d+ of \d+/.test(l)));
  assert.ok(shortLines.some(l => /↑\/↓ Scroll · Enter \/ Esc Back to dashboard/.test(l)));

  // JSON output stays strictly plain even when stdout is a TTY.
  const jsonSync = await runSync({ json: true, noApply: true });
  assert.doesNotMatch(jsonSync.text, /\x1b\[/, 'JSON sync output must contain zero ANSI codes');
  assert.equal(JSON.parse(jsonSync.text).ok, true);

  // NO_COLOR=1 keeps worker preview and run completely plain even on a TTY.
  process.env.NO_COLOR = '1';
  const plainPreview = await prepareSyncPreviewTask({ offlineUpstreamCheck: true });
  const plainRun = await executeSyncWithProgress({ columns: 116 });
  assert.doesNotMatch(plainPreview.diffPreviewText, /\x1b\[/, 'NO_COLOR worker preview must stay plain');
  assert.doesNotMatch(plainRun.text, /\x1b\[/, 'NO_COLOR worker sync must stay plain');

  // Non-TTY stdout keeps worker sync completely plain when NO_COLOR/FORCE_COLOR are unset.
  delete process.env.NO_COLOR;
  Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
  const nonTtyRun = await executeSyncWithProgress({ columns: 116 });
  assert.doesNotMatch(nonTtyRun.text, /\x1b\[/, 'non-TTY worker sync must stay plain');
});

test('Other TUI result viewers (conflict-flow Sync Result & Preview Merged Diff, apply, update, doctor, sync --abort) preserve 4-color ANSI on TTY and stay plain under NO_COLOR', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-tui-viewers-color-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const makeMachine = name => {
    const home = join(root, name);
    const repo = join(home, '.local', 'state', 'agear', 'repo');
    const skillsDir = join(home, '.agents', 'skills');
    mkdirSync(home, { recursive: true });
    mkdirSync(skillsDir, { recursive: true });
    return { home, repo, skillsDir };
  };
  const mA = makeMachine('machine-a');
  const mB = makeMachine('machine-b');

  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGEAR_GH_BIN', 'GH_BIN', 'AGEAR_GIT_BIN',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'FORCE_COLOR', 'NO_COLOR', 'TERM',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const setMachineEnv = m => {
    process.env.HOME = m.home;
    process.env.XDG_CONFIG_HOME = join(m.home, '.config');
    process.env.XDG_STATE_HOME = join(m.home, '.local', 'state');
    delete process.env.AGEAR_REPO;
    delete process.env.AGEAR_SKILLS_DIR;
    delete process.env.AGEAR_SECRETS_FILE;
    process.env.OMP_BIN = '/nonexistent/omp';
    process.env.PI_BIN = '/nonexistent/pi';
    process.env.DSH_BIN = '/nonexistent/dsh';
    process.env.CODEX_BIN = '/nonexistent/codex';
    process.env.OPENCODE_BIN = '/nonexistent/opencode';
    process.env.TERM = 'xterm-256color';
    delete process.env.FORCE_COLOR;
    delete process.env.NO_COLOR;
  };
  withStdoutTty(t, true);

  // Seed conflict across machine A and machine B.
  setMachineEnv(mA);
  await runCli(['init', remote]);
  mkdirSync(join(mA.repo, 'skills', 'dual'), { recursive: true });
  writeFileSync(join(mA.repo, 'skills', 'dual', 'SKILL.md'), '---\nname: dual\n---\nline-1\nline-2\nline-3\n');
  await runCli(['sync']);

  setMachineEnv(mB);
  await runCli(['init', remote]);
  await runCli(['apply']);

  setMachineEnv(mA);
  writeFileSync(join(mA.repo, 'skills', 'dual', 'SKILL.md'), '---\nname: dual\n---\nline-1\nremote-2\nline-3\n');
  await runCli(['sync']);

  setMachineEnv(mB);
  writeFileSync(join(mB.repo, 'skills', 'dual', 'SKILL.md'), '---\nname: dual\n---\nline-1\nlocal-2\nline-3\n');
  const paused = await runSync({ json: true });
  assert.equal(paused.status, 'conflicts');

  // Empty tracked upstreams, apply --dry-run, doctor --no-fetch preserve 4-color ANSI on TTY.
  const emptyUpdateColored = await runUpdateSkills([]);
  assertOnlyFourColorSgr(emptyUpdateColored.text, 'runUpdateSkills([])');
  assert.match(emptyUpdateColored.text, /\x1b\[2m/, 'empty runUpdateSkills should use dim styling');
  assert.match(emptyUpdateColored.text, /\x1b\[37m/, 'empty runUpdateSkills should use white styling');
  assert.doesNotMatch(stripAnsi(emptyUpdateColored.text), /^\s*-\s+/m, 'empty runUpdateSkills must not use legacy "- " bullets');

  const applyColored = await runApply({ dryRun: true, columns: 100 });
  const doctorColored = runDoctor({ noFetch: true, noExitCode: true, columns: 100 });
  assertOnlyFourColorSgr(applyColored.text, 'runApply(--dry-run)');
  assert.match(applyColored.text, /\x1b\[33m/, 'runApply(--dry-run) should emit yellow styling');
  assertOnlyFourColorSgr(doctorColored.text, 'runDoctor(--no-fetch)');
  assert.match(doctorColored.text, /\x1b\[(?:32|33|31)m/, 'runDoctor should emit status colors');

  // Run conflict resolver -> open Preview Merged Diff -> Commit merge & push (worker) -> Sync Result.
  const flowIO = createScriptedTuiIO([
    'enter', // open skills/dual/SKILL.md
    '2',     // hunk 1: Use remote
    'down',  // Finish sync -> Preview merged diff
    'enter', // open Preview Merged Diff viewer
    'enter', // close preview viewer
    'up',    // back to Commit merge & push
    'enter', // finish via worker -> Sync Result viewer
    'enter', // close Sync Result viewer
  ], { columns: 100, rows: 30 });
  const flowRes = await runConflictResolver({ io: flowIO, backLabel: 'Back to dashboard' });
  assert.equal(flowRes.action, 'finished');
  assert.equal(flowRes.exitCode, 0);

  const previewFrame = flowIO.frames.find(f => /Preview Merged Diff/.test(stripAnsi(f)));
  assert.ok(previewFrame, 'expected Preview Merged Diff viewer frame');
  const previewBody = previewFrame.split('\n').slice(2, -3).join('\n');
  assertOnlyFourColorSgr(previewBody, 'Preview Merged Diff body');
  assert.match(previewBody, /\x1b\[1m\x1b\[37mResolved in this session:\x1b\[0m/);
  assert.match(previewBody, /\x1b\[32m✓\x1b\[0m/);
  assert.match(previewBody, /\x1b\[32mstaged \(remote\)\x1b\[0m/);

  const syncResultFrame = flowIO.frames.find(f => /Sync Result/.test(stripAnsi(f)));
  assert.ok(syncResultFrame, 'expected Sync Result viewer frame');
  const syncResultBody = syncResultFrame.split('\n').slice(2, -3).join('\n');
  assertOnlyFourColorSgr(syncResultBody, 'conflict-flow Sync Result body');
  assert.match(syncResultBody, /\x1b\[32m✓\x1b\[0m \x1b\[32mCompleted merge commit\.\x1b\[0m/);
  assert.match(syncResultBody, /\x1b\[32m✓\x1b\[0m \x1b\[32mPushed main to origin\.\x1b\[0m/);

  // Create another merge conflict to verify `sync --abort` colored output and NO_COLOR parity.
  setMachineEnv(mA);
  writeFileSync(join(mA.repo, 'skills', 'dual', 'SKILL.md'), '---\nname: dual\n---\nline-1\nremote-3\nline-3\n');
  await runCli(['sync']);
  setMachineEnv(mB);
  writeFileSync(join(mB.repo, 'skills', 'dual', 'SKILL.md'), '---\nname: dual\n---\nline-1\nlocal-3\nline-3\n');
  const paused2 = await runSync({ json: true });
  assert.equal(paused2.status, 'conflicts');

  const abortColored = await runSync({ abort: true });
  assertOnlyFourColorSgr(abortColored.text, 'runSync(--abort)');
  assert.match(abortColored.text, /\x1b\[33m!\x1b\[0m \x1b\[33mAborted in-progress merge\. Local working tree restored\.\x1b\[0m/);

  // NO_COLOR parity for all checked viewers.
  process.env.NO_COLOR = '1';
  assert.doesNotMatch((await runUpdateSkills([])).text, /\x1b\[/);
  assert.doesNotMatch((await runApply({ dryRun: true, columns: 100 })).text, /\x1b\[/);
  assert.doesNotMatch(runDoctor({ noFetch: true, noExitCode: true, columns: 100 }).text, /\x1b\[/);
  assert.doesNotMatch((await runSync({ abort: true })).text, /\x1b\[/);
});
