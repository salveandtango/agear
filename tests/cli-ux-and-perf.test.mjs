import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { runStatus } from '../src/commands/status.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { runGit } from '../src/core/git.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import {
  callout,
  createProgress,
  SPINNER_FRAMES,
  stripAnsi,
  style,
  visibleLength,
  wrapIndented,
  wrapTokenList,
  wrapVisible,
} from '../src/core/ui.mjs';
import { refreshUpstreamUpdateCache, upstreamCheckCacheFile } from '../src/core/upstream.mjs';
import { buildDashboardState, renderDashboardHeader } from '../src/tui/dashboard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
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
  const toks = ['browser-skill (c92f519c -> e311bc6d),', 'ask-matt (61703f8f -> 6634aff3),', 'codebase-design (61703f8f -> 6634aff3)'];
  const packed = wrapTokenList('  › Updates: ', toks, { width: 68, continuationIndent: '    ' });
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
    'fwd-ur-generation',
    'fwd-fds-generation',
    'fwd-incident-diagnostic',
    'preview:',
    'update',
    'items,',
    'browser-skill (61703f8f -> 6634aff3)',
    'ask-matt (61703f8f -> 6634aff3)',
    'codebase-design (61703f8f -> 6634aff3)',
    'grill-with-docs (61703f8f -> 6634aff3)',
  ];

  for (const cols of [68, 72, 80, 140]) {
    const res = await runStatus({ noFetch: true, columns: cols });
    const lines = stripAnsi(res.text).split('\n');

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

    // Indivisible words / skill names / upstream entries stay unbroken on a single line
    for (const tok of indivisibleTokens) {
      assert.ok(
        lines.some(l => l.includes(tok)),
        `expected "${tok}" intact on a single line at ${cols} cols:\n${res.text}`,
      );
    }

    // Dangling warning continuations are indented cleanly (never snapping to col 0)
    const danglingStart = lines.findIndex(l => l.startsWith('Dangling env-profiles references'));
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
  assert.match(stripAnsi(finChunks.join('')), /✗ Boom\n/);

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
