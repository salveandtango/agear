import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { runGit, runGitAsync } from '../src/core/git.mjs';
import { createProgress } from '../src/core/ui.mjs';
import { resolveRemoteHeadAsync, shallowCloneAsync } from '../src/core/upstream.mjs';

const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

function createMockGh(dir, { authenticated = true, token = 'gho_async_test_token' } = {}) {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, 'gh');
  const script = `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') {
  process.exit(${authenticated ? 0 : 1});
}
if (args[0] === 'auth' && args[1] === 'git-credential' && args[2] === 'get') {
  ${authenticated
    ? `const input = readFileSync(0, 'utf8');
  if (/host=github\\.com/i.test(input)) {
    process.stdout.write('protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=${token}\\n');
  }
  process.exit(0);`
    : 'process.exit(1);'}
}
process.exit(1);
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function createMockGit(dir, {
  remoteMap = {},
  delayMs = 0,
  delayByUrl = {},
  requireAuthFor = [],
  failWith = {},
  hangFor = [],
  logFile = null,
} = {}) {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, 'git');
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const REAL_GIT = ${JSON.stringify(REAL_GIT)};
const REMOTE_MAP = ${JSON.stringify(remoteMap)};
const DELAY_MS = ${JSON.stringify(delayMs)};
const DELAY_BY_URL = ${JSON.stringify(delayByUrl)};
const REQUIRE_AUTH_FOR = ${JSON.stringify(requireAuthFor)};
const FAIL_WITH = ${JSON.stringify(failWith)};
const HANG_FOR = ${JSON.stringify(hangFor)};
const LOG_FILE = ${JSON.stringify(logFile)};

const argv = process.argv.slice(2);
const globalConfigArgs = [];
const credHelpers = [];
let idx = 0;
while (idx < argv.length) {
  const a = argv[idx];
  if (a === '-c' && idx + 1 < argv.length) {
    const kv = argv[idx + 1];
    if (kv.startsWith('credential.helper=')) {
      credHelpers.push(kv.slice('credential.helper='.length));
    }
    globalConfigArgs.push(a, kv);
    idx += 2;
  } else if ((a === '-C' || a === '--git-dir' || a === '--work-tree') && idx + 1 < argv.length) {
    globalConfigArgs.push(a, argv[idx + 1]);
    idx += 2;
  } else if (a.startsWith('-')) {
    globalConfigArgs.push(a);
    idx += 1;
  } else {
    break;
  }
}

const subcmd = argv[idx];
const rest = argv.slice(idx + 1);
const targetUrl = rest.find(a =>
  Object.hasOwn(REMOTE_MAP, a) || Object.hasOwn(FAIL_WITH, a) || HANG_FOR.includes(a)
) ?? null;

const startTs = Date.now();
function recordCall() {
  if (LOG_FILE) {
    appendFileSync(LOG_FILE, JSON.stringify({
      pid: process.pid,
      argv,
      subcmd,
      targetUrl,
      startTs,
      endTs: Date.now(),
    }) + '\\n');
  }
}

const effectiveDelay = (targetUrl && Object.hasOwn(DELAY_BY_URL, targetUrl))
  ? DELAY_BY_URL[targetUrl]
  : DELAY_MS;

if (effectiveDelay > 0 && ['clone', 'ls-remote', 'fetch'].includes(subcmd)) {
  await new Promise(resolve => setTimeout(resolve, effectiveDelay));
}

if (HANG_FOR.includes(targetUrl)) {
  await new Promise(resolve => setTimeout(resolve, 10_000));
  process.exit(0);
}

if (targetUrl && Object.hasOwn(FAIL_WITH, targetUrl)) {
  const spec = FAIL_WITH[targetUrl];
  if (spec.stderr) process.stderr.write(spec.stderr);
  if (spec.stdout) process.stdout.write(spec.stdout);
  recordCall();
  process.exit(spec.status ?? 128);
}

if (targetUrl && REQUIRE_AUTH_FOR.includes(targetUrl)) {
  if (!credHelpers.length) {
    process.stderr.write("fatal: could not read Username for 'https://github.com': terminal prompts disabled\\n");
    recordCall();
    process.exit(128);
  }
  const helperArgs = credHelpers.flatMap(h => ['-c', \`credential.helper=\${h}\`]);
  const res = spawnSync(REAL_GIT, [...helperArgs, 'credential', 'fill'], {
    input: 'protocol=https\\nhost=github.com\\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.status !== 0 || !/password=gho_async_test_token/i.test(res.stdout)) {
    process.stderr.write(\`fatal: Authentication failed for '\${targetUrl}'\\n\`);
    recordCall();
    process.exit(128);
  }
}

if (targetUrl && Object.hasOwn(REMOTE_MAP, targetUrl)) {
  const bareDir = REMOTE_MAP[targetUrl];
  const cleanRest = rest.map(a => (a === targetUrl ? bareDir : a));
  const res = spawnSync(REAL_GIT, [...globalConfigArgs, subcmd, ...cleanRest], { stdio: 'inherit' });
  if (res.status === 0 && subcmd === 'clone') {
    const destDir = cleanRest.at(-1);
    spawnSync(REAL_GIT, ['-C', destDir, 'remote', 'set-url', 'origin', targetUrl], { stdio: 'inherit' });
  }
  recordCall();
  process.exit(res.status ?? 1);
}

const passthrough = spawnSync(REAL_GIT, argv, { stdio: 'inherit' });
recordCall();
process.exit(passthrough.status ?? 1);
`;
  writeFileSync(binPath, script, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

function withIsolatedEnv(t, overrides) {
  const keys = new Set([
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'AGEAR_GH_BIN', 'GH_BIN', 'AGEAR_GIT_BIN',
    'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    ...Object.keys(overrides),
  ]);
  const prev = Object.fromEntries([...keys].map(k => [k, process.env[k]]));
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

function readCalls(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

function maxOverlap(intervals) {
  const events = [];
  for (const item of intervals) {
    events.push({ ts: item.startTs, delta: 1 });
    events.push({ ts: item.endTs, delta: -1 });
  }
  // Process ends before starts at identical timestamps to avoid false overlap.
  events.sort((a, b) => (a.ts - b.ts) || (a.delta - b.delta));
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

function makeUpstreamRepoWithSkills(root, name, skills) {
  const bare = join(root, `${name}.git`);
  const work = join(root, `${name}-work`);
  runGit(['init', '--bare', '-b', 'main', bare]);
  runGit(['clone', bare, work]);
  runGit(['config', 'user.name', 'author'], { cwd: work });
  runGit(['config', 'user.email', 'author@example.com'], { cwd: work });
  for (const [skillId, content] of Object.entries(skills)) {
    const dir = join(work, 'skills', skillId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), content);
  }
  runGit(['add', '-A'], { cwd: work });
  runGit(['commit', '-m', 'v1'], { cwd: work });
  runGit(['push', '-u', 'origin', 'main'], { cwd: work });
  const commitV1 = runGit(['rev-parse', 'HEAD'], { cwd: work }).stdout.trim();
  return { bare, work, commitV1 };
}

test('runGitAsync runs non-blockingly, shares gh auth injection & error hints, and enforces timeout', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-git-async-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'bare.git');
  const seed = join(root, 'seed');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', bare, seed], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'README.md'), 'v1\n');
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'init'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const httpsPrivate = 'https://github.com/org/private-async.git';
  const httpsDnsFail = 'https://github.com/org/dns-fail.git';
  const httpsHang = 'https://github.com/org/hang.git';
  const gitLog = join(root, 'git.log');
  const fakeGh = createMockGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createMockGit(join(root, 'git-bin'), {
    remoteMap: { [httpsPrivate]: bare },
    delayMs: 220,
    requireAuthFor: [httpsPrivate],
    failWith: {
      [httpsDnsFail]: { status: 128, stderr: `fatal: unable to access '${httpsDnsFail}': Could not resolve host: github.com\n` },
    },
    hangFor: [httpsHang],
    logFile: gitLog,
  });

  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'no-such.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
  };

  // 1. Event loop stays unblocked during slow git subprocess + gh credential injection works
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 40);
  t.after(() => clearInterval(ticker));
  const res = await runGitAsync(['ls-remote', httpsPrivate, 'HEAD'], { env });
  clearInterval(ticker);

  assert.equal(res.status, 0);
  assert.match(res.stdout, /^[0-9a-f]{40}\s+HEAD/m);
  assert.ok(ticks >= 3, `expected event loop timer ticks >= 3 during async git call, got ${ticks}`);

  const calls = readFileSync(gitLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(calls[0].argv[0], '-c');
  assert.match(calls[0].argv[1], /^credential\.helper=!/);

  // 2. Auth failure includes gh auth login remediation hint; non-auth failure omits it
  await assert.rejects(
    () => runGitAsync(['ls-remote', httpsPrivate, 'HEAD'], { env, checkGhAuth: () => false }),
    err => {
      assert.match(err.message, /terminal prompts disabled/);
      assert.match(err.message, /Run `gh auth login`/);
      return true;
    }
  );
  await assert.rejects(
    () => runGitAsync(['ls-remote', httpsDnsFail, 'HEAD'], { env }),
    err => {
      assert.match(err.message, /Could not resolve host/);
      assert.doesNotMatch(err.message, /gh auth login/);
      return true;
    }
  );

  // 3. allowFailure returns status/stdout/stderr without throwing
  const allowed = await runGitAsync(['ls-remote', httpsDnsFail, 'HEAD'], { env, allowFailure: true });
  assert.equal(allowed.status, 128);
  assert.match(allowed.stderr, /Could not resolve host/);

  // 4. Timeout kills hanging child process promptly
  const startedAt = Date.now();
  await assert.rejects(
    () => runGitAsync(['ls-remote', httpsHang, 'HEAD'], { env, timeout: 80 }),
    err => {
      assert.match(err.message, /timed out|ETIMEDOUT/i);
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 2000, 'timed out runGitAsync should reject promptly');

  // 5. Spawn error surfaces clearly
  await assert.rejects(
    () => runGitAsync(['--version'], { env: { AGEAR_GIT_BIN: '/nonexistent/agear-git-bin' } }),
    /git failed to start/
  );
});

test('resolveRemoteHeadAsync and shallowCloneAsync run concurrently, forward auth opts, and clean up temp dirs', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-upstream-async-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const makeRepo = (name, branch = 'main') => {
    const bare = join(root, `${name}.git`);
    const seed = join(root, `${name}-seed`);
    spawnSync(REAL_GIT, ['init', '--bare', '-b', branch, bare], { stdio: 'ignore' });
    spawnSync(REAL_GIT, ['clone', bare, seed], { stdio: 'ignore' });
    spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
    spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
    writeFileSync(join(seed, 'SKILL.md'), `---\nname: ${name}\n---\n# ${name}\n`);
    spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
    spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'v1'], { stdio: 'ignore' });
    spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', branch], { stdio: 'ignore' });
    const head = spawnSync(REAL_GIT, ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    return { bare, head };
  };

  const repoA = makeRepo('alpha', 'main');
  const repoB = makeRepo('beta', 'dev');
  const urlA = 'https://github.com/org/alpha.git';
  const urlB = 'https://github.com/org/beta.git';
  const failUrl = 'https://github.com/org/missing.git';

  const fakeGh = createMockGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createMockGit(join(root, 'git-bin'), {
    remoteMap: { [urlA]: repoA.bare, [urlB]: repoB.bare },
    delayMs: 220,
    requireAuthFor: [urlA, urlB],
    failWith: {
      [failUrl]: { status: 128, stderr: `remote: Repository not found.\nfatal: repository '${failUrl}' not found\n` },
    },
  });

  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'no-such.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
  };

  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 40);
  t.after(() => clearInterval(ticker));
  const [headA, headB] = await Promise.all([
    resolveRemoteHeadAsync(urlA, null, { env, checkGhAuth: () => true }),
    resolveRemoteHeadAsync(urlB, 'dev', { env, checkGhAuth: () => true }),
  ]);
  clearInterval(ticker);

  assert.equal(headA, repoA.head);
  assert.equal(headB, repoB.head);
  assert.ok(ticks >= 3, `expected non-blocking timer ticks during concurrent resolveRemoteHeadAsync, got ${ticks}`);

  const cloned = await shallowCloneAsync(urlA, null, { env, checkGhAuth: () => true });
  const clonedDir = cloned.dir;
  assert.equal(cloned.commit, repoA.head);
  assert.match(readFileSync(join(clonedDir, 'SKILL.md'), 'utf8'), /# alpha/);
  cloned.cleanup();
  assert.equal(existsSync(clonedDir), false);

  const customTmp = join(root, 'tmp');
  mkdirSync(customTmp, { recursive: true });
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = customTmp;
  t.after(() => {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  });

  await assert.rejects(
    () => shallowCloneAsync(failUrl, null, { env }),
    /Run `gh auth login`/
  );
  assert.deepEqual(readdirSync(customTmp), []);
});

test('agear update --check and update --sync run concurrently with multi-skill deduplication and deterministic ordering', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-update-conc-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const r1 = makeUpstreamRepoWithSkills(root, 'repo-one', {
    'a-first': '---\nname: a-first\n---\n# a-first v1\n',
  });
  const r2 = makeUpstreamRepoWithSkills(root, 'repo-multi', {
    'b-multi-1': '---\nname: b-multi-1\n---\n# b-multi-1 v1\n',
    'b-multi-2': '---\nname: b-multi-2\n---\n# b-multi-2 v1\n',
  });
  const r3 = makeUpstreamRepoWithSkills(root, 'repo-three', {
    'c-third': '---\nname: c-third\n---\n# c-third v1\n',
  });
  const r4 = makeUpstreamRepoWithSkills(root, 'repo-four', {
    'd-fourth': '---\nname: d-fourth\n---\n# d-fourth v1\n',
  });

  const url1 = 'https://github.com/org/repo-one.git';
  const url2 = 'https://github.com/org/repo-multi.git';
  const url3 = 'https://github.com/org/repo-three.git';
  const url4 = 'https://github.com/org/repo-four.git';

  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);

  const gitLog = join(root, 'git.log');
  const fakeGh = createMockGh(join(root, 'gh-bin'), { authenticated: true });
  // Delays reversed from alphabetical order so slowest finishes last while output stays deterministic.
  const fakeGit = createMockGit(join(root, 'git-bin'), {
    remoteMap: { [url1]: r1.bare, [url2]: r2.bare, [url3]: r3.bare, [url4]: r4.bare },
    delayByUrl: { [url1]: 260, [url2]: 180, [url3]: 100, [url4]: 20 },
    requireAuthFor: [url1, url2, url3, url4],
    logFile: gitLog,
  });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init', personalRemote]);
  await runCli(['add', 'org/repo-one', '--no-apply']);
  await runCli(['add', 'org/repo-multi', '--no-apply']);
  await runCli(['add', 'org/repo-three', '--no-apply']);
  await runCli(['add', 'org/repo-four', '--no-apply']);

  // Push upstream v2 updates to r1, r2 (only b-multi-1 content changes), and r4; leave r3 untouched.
  writeFileSync(join(r1.work, 'skills', 'a-first', 'SKILL.md'), '---\nname: a-first\n---\n# a-first v2\n');
  runGit(['add', '-A'], { cwd: r1.work });
  runGit(['commit', '-m', 'v2'], { cwd: r1.work });
  runGit(['push'], { cwd: r1.work });

  writeFileSync(join(r2.work, 'skills', 'b-multi-1', 'SKILL.md'), '---\nname: b-multi-1\n---\n# b-multi-1 v2\n');
  runGit(['add', '-A'], { cwd: r2.work });
  runGit(['commit', '-m', 'v2'], { cwd: r2.work });
  runGit(['push'], { cwd: r2.work });

  writeFileSync(join(r4.work, 'skills', 'd-fourth', 'SKILL.md'), '---\nname: d-fourth\n---\n# d-fourth v2\n');
  runGit(['add', '-A'], { cwd: r4.work });
  runGit(['commit', '-m', 'v2'], { cwd: r4.work });
  runGit(['push'], { cwd: r4.work });

  writeFileSync(gitLog, '');
  const checkOut = await runCli(['update', '--check']);
  assert.match(checkOut, /Checked 5 active upstream skill\(s\) across 4 repo\(s\)/);
  assert.match(checkOut, /Updates available \(4\)/);

  const checkOrder = [
    checkOut.indexOf('skill/a-first'),
    checkOut.indexOf('skill/b-multi-1'),
    checkOut.indexOf('skill/b-multi-2'),
    checkOut.indexOf('skill/d-fourth'),
  ];
  assert.ok(checkOrder.every(i => i >= 0) && checkOrder[0] < checkOrder[1] && checkOrder[1] < checkOrder[2] && checkOrder[2] < checkOrder[3]);

  const checkCalls = readCalls(gitLog);
  const checkLsRemotes = checkCalls.filter(c => c.subcmd === 'ls-remote');
  assert.equal(checkLsRemotes.length, 4, 'multi-skill repo should be ls-remote checked only once');
  assert.equal(checkCalls.filter(c => c.subcmd === 'clone').length, 0);
  assert.ok(maxOverlap(checkLsRemotes) > 1, `expected parallel ls-remote overlap > 1, got ${maxOverlap(checkLsRemotes)}`);

  // Now run update --sync
  writeFileSync(gitLog, '');
  const syncOut = await runCli(['update', '--sync']);
  assert.match(syncOut, /Updated \(3\)/);
  assert.match(syncOut, /Unchanged \/ up to date \(2\): b-multi-2, c-third/);
  assert.match(syncOut, /Pushed main to origin/);

  const updateOrder = [
    syncOut.indexOf('skill/a-first'),
    syncOut.indexOf('skill/b-multi-1'),
    syncOut.indexOf('skill/d-fourth'),
  ];
  assert.ok(updateOrder.every(i => i >= 0) && updateOrder[0] < updateOrder[1] && updateOrder[1] < updateOrder[2]);

  const syncCalls = readCalls(gitLog);
  const syncLsRemotes = syncCalls.filter(c => c.subcmd === 'ls-remote');
  const syncClones = syncCalls.filter(c => c.subcmd === 'clone');
  assert.equal(syncLsRemotes.length, 4);
  assert.equal(syncClones.length, 3, 'multi-skill repo cloned once; up-to-date repo skipped');
  assert.ok(maxOverlap(syncClones) > 1, `expected parallel clone overlap > 1, got ${maxOverlap(syncClones)}`);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  assert.match(readFileSync(join(repo, 'skills', 'a-first', 'SKILL.md'), 'utf8'), /a-first v2/);
  assert.match(readFileSync(join(repo, 'skills', 'b-multi-1', 'SKILL.md'), 'utf8'), /b-multi-1 v2/);
  assert.match(readFileSync(join(repo, 'skills', 'b-multi-2', 'SKILL.md'), 'utf8'), /b-multi-2 v1/);
  assert.match(readFileSync(join(repo, 'skills', 'd-fourth', 'SKILL.md'), 'utf8'), /d-fourth v2/);
});

test('agear update enforces bounded concurrency, emits [completed/total] progress, and keeps 80ms TTY spinner ticking', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-update-progress-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const repos = ['r1', 'r2', 'r3', 'r4', 'r5'].map(name =>
    makeUpstreamRepoWithSkills(root, name, { [name]: `---\nname: ${name}\n---\n# ${name} v1\n` })
  );
  const urls = repos.map((_, i) => `https://github.com/org/repo-${i + 1}.git`);
  const remoteMap = Object.fromEntries(urls.map((u, i) => [u, repos[i].bare]));
  const delayByUrl = Object.fromEntries(urls.map(u => [u, 220]));

  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);

  const gitLog = join(root, 'git.log');
  const fakeGh = createMockGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createMockGit(join(root, 'git-bin'), {
    remoteMap,
    delayByUrl,
    requireAuthFor: urls,
    logFile: gitLog,
  });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init', personalRemote]);
  for (let i = 0; i < repos.length; i++) {
    await runCli(['add', `org/repo-${i + 1}`, '--no-apply']);
    writeFileSync(join(repos[i].work, 'skills', `r${i + 1}`, 'SKILL.md'), `---\nname: r${i + 1}\n---\n# r${i + 1} v2\n`);
    runGit(['add', '-A'], { cwd: repos[i].work });
    runGit(['commit', '-m', 'v2'], { cwd: repos[i].work });
    runGit(['push'], { cwd: repos[i].work });
  }

  // 1. Bounded concurrency = 2 with onProgress reporting [0/5] .. [5/5]
  writeFileSync(gitLog, '');
  const checkEvents = [];
  const checkOut = await runCli(['update', '--check'], {
    concurrency: 2,
    onProgress: msg => checkEvents.push(msg),
  });
  assert.match(checkOut, /Updates available \(5\)/);

  const lsCalls = readCalls(gitLog).filter(c => c.subcmd === 'ls-remote');
  assert.equal(lsCalls.length, 5);
  assert.equal(maxOverlap(lsCalls), 2, 'concurrency: 2 must bound simultaneous git ls-remote calls to 2');

  const completedNums = checkEvents
    .map(m => /^\[(\d+)\/5\]/.exec(m)?.[1])
    .filter(Boolean)
    .map(Number);
  assert.ok(completedNums.length >= 6, `expected >= 6 [completed/5] events, got: ${checkEvents.join(' | ')}`);
  assert.equal(completedNums[0], 0);
  assert.equal(completedNums.at(-1), 5);
  for (let i = 1; i < completedNums.length; i++) {
    assert.ok(completedNums[i] >= completedNums[i - 1], `progress counts must be monotonic: ${completedNums}`);
  }
  assert.ok(checkEvents.some(m => /org\/repo-1/.test(m)), 'progress should mention active repo source');

  // 2. Live TTY 80ms spinner ticks continuously during non-blocking async update
  writeFileSync(gitLog, '');
  const updateEvents = [];
  const ttyWrites = [];
  const fakeStream = {
    isTTY: true,
    columns: 100,
    write(chunk) { ttyWrites.push(chunk); },
  };
  const progress = createProgress({
    stream: fakeStream,
    enabled: true,
    onUpdate: msg => updateEvents.push(msg),
  });
  t.after(() => progress.stop());

  const updateOut = await runCli(['update'], { progress, concurrency: 2 });
  const spinnerFramesBeforeStop = ttyWrites.filter(c => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(c));
  progress.stop();

  assert.match(updateOut, /Updated \(5\)/);
  const cloneCalls = readCalls(gitLog).filter(c => c.subcmd === 'clone');
  assert.equal(cloneCalls.length, 5);
  assert.equal(maxOverlap(cloneCalls), 2, 'concurrency: 2 must bound simultaneous git clone calls to 2');

  // 5 repos * 2 calls * 220ms at concurrency 2 ~= 1320ms, yielding many 80ms timer ticks beyond updateEvents.
  assert.ok(
    spinnerFramesBeforeStop.length > updateEvents.length + 3,
    `expected 80ms timer spinner ticks beyond update() calls (frames=${spinnerFramesBeforeStop.length}, updates=${updateEvents.length})`
  );
  assert.ok(ttyWrites.at(-1).endsWith('\r\x1b[2K'), 'stopping progress must clear transient TTY line');
});

test('agear update isolates failing upstreams (auth error and missing subpath) while updating healthy repos deterministically', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-update-err-iso-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const rA = makeUpstreamRepoWithSkills(root, 'ok-1', {
    'a-healthy': '---\nname: a-healthy\n---\n# a v1\n',
  });
  const rC = makeUpstreamRepoWithSkills(root, 'subpath-missing', {
    'c-subpath-missing': '---\nname: c-subpath-missing\n---\n# c v1\n',
  });
  const rD = makeUpstreamRepoWithSkills(root, 'ok-2', {
    'd-healthy': '---\nname: d-healthy\n---\n# d v1\n',
  });

  const urlA = 'https://github.com/org/ok-1.git';
  const urlB = 'https://github.com/org/auth-fail.git';
  const urlC = 'https://github.com/org/subpath-missing.git';
  const urlD = 'https://github.com/org/ok-2.git';

  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);

  const fakeGh = createMockGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createMockGit(join(root, 'git-bin'), {
    remoteMap: { [urlA]: rA.bare, [urlC]: rC.bare, [urlD]: rD.bare },
    delayByUrl: { [urlA]: 200, [urlB]: 220, [urlC]: 40, [urlD]: 60 },
    requireAuthFor: [urlA, urlC, urlD],
    failWith: {
      [urlB]: {
        status: 128,
        stderr: `remote: Repository not found.\nfatal: repository '${urlB}' not found\n`,
      },
    },
  });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init', personalRemote]);
  await runCli(['add', 'org/ok-1', '--no-apply']);
  await runCli(['add', 'org/subpath-missing', '--no-apply']);
  await runCli(['add', 'org/ok-2', '--no-apply']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'b-auth-fail'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'b-auth-fail', 'SKILL.md'), '---\nname: b-auth-fail\n---\n# b v1\n');
  const upstreamsPath = join(repo, 'upstreams.json');
  const upstreamsBefore = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
  upstreamsBefore.skills['b-auth-fail'] = {
    source: 'org/auth-fail',
    url: urlB,
    subpath: '.',
    ref: null,
    commit: '1111111111111111111111111111111111111111',
    treeHash: 'hash-b-v1',
    exclude: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  upstreamsBefore.skills = Object.fromEntries(
    Object.entries(upstreamsBefore.skills).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  writeFileSync(upstreamsPath, JSON.stringify(upstreamsBefore, null, 2));

  // Push v2 updates: healthy on A and D, remove SKILL.md on C.
  writeFileSync(join(rA.work, 'skills', 'a-healthy', 'SKILL.md'), '---\nname: a-healthy\n---\n# a v2\n');
  runGit(['add', '-A'], { cwd: rA.work });
  runGit(['commit', '-m', 'a v2'], { cwd: rA.work });
  runGit(['push'], { cwd: rA.work });

  rmSync(join(rC.work, 'skills', 'c-subpath-missing', 'SKILL.md'));
  writeFileSync(join(rC.work, 'skills', 'c-subpath-missing', 'README.md'), 'removed skill\n');
  runGit(['add', '-A'], { cwd: rC.work });
  runGit(['commit', '-m', 'remove skill'], { cwd: rC.work });
  runGit(['push'], { cwd: rC.work });

  writeFileSync(join(rD.work, 'skills', 'd-healthy', 'SKILL.md'), '---\nname: d-healthy\n---\n# d v2\n');
  runGit(['add', '-A'], { cwd: rD.work });
  runGit(['commit', '-m', 'd v2'], { cwd: rD.work });
  runGit(['push'], { cwd: rD.work });

  const checkOut = await runCli(['update', '--check']);
  assert.match(checkOut, /Updates available \(3\)/);
  assert.match(checkOut, /skill\/a-healthy/);
  assert.match(checkOut, /skill\/d-healthy/);
  assert.match(checkOut, /Errors:/);
  assert.match(checkOut, /org\/auth-fail:.*Repository not found/);
  assert.match(checkOut, /Run `gh auth login`/);

  const syncOut = await runCli(['update', '--sync']);
  assert.match(syncOut, /Updated \(2\)/);
  assert.ok(syncOut.indexOf('skill/a-healthy') < syncOut.indexOf('skill/d-healthy'));
  assert.match(syncOut, /Pushed main to origin/);
  assert.match(syncOut, /Errors:/);
  const authErrIdx = syncOut.indexOf('org/auth-fail:');
  const subpathErrIdx = syncOut.indexOf('skill/c-subpath-missing:');
  assert.ok(authErrIdx >= 0 && subpathErrIdx > authErrIdx, 'errors must preserve deterministic skill/group order');
  assert.match(syncOut, /no longer contains SKILL\.md/);

  assert.match(readFileSync(join(repo, 'skills', 'a-healthy', 'SKILL.md'), 'utf8'), /# a v2/);
  assert.match(readFileSync(join(repo, 'skills', 'b-auth-fail', 'SKILL.md'), 'utf8'), /# b v1/);
  assert.match(readFileSync(join(repo, 'skills', 'c-subpath-missing', 'SKILL.md'), 'utf8'), /# c v1/);
  assert.match(readFileSync(join(repo, 'skills', 'd-healthy', 'SKILL.md'), 'utf8'), /# d v2/);

  const upstreamsAfter = JSON.parse(readFileSync(upstreamsPath, 'utf8'));
  assert.notEqual(upstreamsAfter.skills['a-healthy'].commit, rA.commitV1);
  assert.equal(upstreamsAfter.skills['b-auth-fail'].commit, '1111111111111111111111111111111111111111');
  assert.equal(upstreamsAfter.skills['c-subpath-missing'].commit, rC.commitV1);
  assert.notEqual(upstreamsAfter.skills['d-healthy'].commit, rD.commitV1);
});
