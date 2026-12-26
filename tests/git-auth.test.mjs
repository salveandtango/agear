import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { formatGhCredentialHelper, runGit } from '../src/core/git.mjs';
import { resolveRemoteHead, shallowClone } from '../src/core/upstream.mjs';
import { createNodeScriptBin, resolveRealGit } from './_helpers/platform.mjs';

const REAL_GIT = resolveRealGit();

function withIsolatedEnv(t, overrides) {
  const keys = new Set([
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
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

function createFakeGh(dir, { filename = 'gh', authenticated = true, token = 'gho_test_token_123', logFile } = {}) {
  const script = `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile || null)};
if (logFile) {
  appendFileSync(logFile, JSON.stringify({ args }) + '\\n');
}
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
    : `process.exit(1);`}
}
process.exit(1);
`;
  return createNodeScriptBin(dir, filename, script);
}

function createFakeGit(dir, { remoteMap = {}, logFile, requireAuthFor = [], failWith = {} } = {}) {
  const script = `import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const REAL_GIT = ${JSON.stringify(REAL_GIT)};
const REMOTE_MAP = ${JSON.stringify(remoteMap)};
const LOG_FILE = ${JSON.stringify(logFile || null)};
const REQUIRE_AUTH_FOR = ${JSON.stringify(requireAuthFor)};
const FAIL_WITH = ${JSON.stringify(failWith)};

const argv = process.argv.slice(2);
if (LOG_FILE) {
  appendFileSync(LOG_FILE, JSON.stringify({ cwd: process.cwd(), argv }) + '\\n');
}

// Parse leading -c/-C/etc. options to identify the subcommand and credential helpers.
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

function findTargetUrl(map) {
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (Object.hasOwn(map, arg)) return arg;
    if (arg.startsWith('--repo=')) {
      const repoVal = arg.slice('--repo='.length);
      if (Object.hasOwn(map, repoVal)) return repoVal;
    }
    if (arg === '--repo' && i + 1 < rest.length && Object.hasOwn(map, rest[i + 1])) {
      return rest[i + 1];
    }
  }
  if ((subcmd === 'fetch' || subcmd === 'push' || subcmd === 'pull') && !rest.some(a => a.includes('://'))) {
    // Resolve remote name from git config in cwd
    const remotes = rest.filter(a => !a.startsWith('-'));
    const remoteName = remotes[0] || 'origin';
    const r = spawnSync(REAL_GIT, [...globalConfigArgs, 'remote', 'get-url', remoteName], { encoding: 'utf8' });
    if (r.status === 0) {
      const url = r.stdout.trim();
      if (Object.hasOwn(map, url)) return url;
    }
  }
  return null;
}

function checkAuth(targetUrl) {
  if (!REQUIRE_AUTH_FOR.includes(targetUrl)) return true;
  if (!credHelpers.length) {
    process.stderr.write("fatal: could not read Username for 'https://github.com': terminal prompts disabled\\n");
    return false;
  }
  const helperArgs = credHelpers.flatMap(h => ['-c', \`credential.helper=\${h}\`]);
  const res = spawnSync(REAL_GIT, [...helperArgs, 'credential', 'fill'], {
    input: 'protocol=https\\nhost=github.com\\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.status !== 0 || !/password=gho_test_token/i.test(res.stdout)) {
    process.stderr.write(\`fatal: Authentication failed for '\${targetUrl}'\\n\`);
    return false;
  }
  return true;
}

const isNetworkCmd = ['clone', 'ls-remote', 'fetch', 'push', 'pull'].includes(subcmd);
const failUrl = isNetworkCmd ? findTargetUrl(FAIL_WITH) : null;
if (failUrl) {
  const spec = FAIL_WITH[failUrl];
  if (spec.stderr) process.stderr.write(spec.stderr);
  if (spec.stdout) process.stdout.write(spec.stdout);
  process.exit(spec.status ?? 128);
}

const mappedUrl = isNetworkCmd ? findTargetUrl(REMOTE_MAP) : null;
if (mappedUrl) {
  if (!checkAuth(mappedUrl)) {
    process.exit(128);
  }
  const bareDir = REMOTE_MAP[mappedUrl];
  if (subcmd === 'clone') {
    const cleanRest = rest.map(a => (a === mappedUrl ? bareDir : a));
    const res = spawnSync(REAL_GIT, [...globalConfigArgs, 'clone', ...cleanRest], { stdio: 'inherit' });
    if (res.status === 0) {
      const targetDir = cleanRest.at(-1);
      spawnSync(REAL_GIT, ['-C', targetDir, 'remote', 'set-url', 'origin', mappedUrl], { stdio: 'inherit' });
    }
    process.exit(res.status ?? 1);
  }
  if (subcmd === 'ls-remote') {
    const cleanRest = rest.map(a => (a === mappedUrl ? bareDir : a));
    const res = spawnSync(REAL_GIT, [...globalConfigArgs, 'ls-remote', ...cleanRest], { stdio: 'inherit' });
    process.exit(res.status ?? 1);
  }
  if (subcmd === 'fetch' || subcmd === 'push' || subcmd === 'pull') {
    const res = spawnSync(
      REAL_GIT,
      [...globalConfigArgs, '-c', \`url.\${bareDir}.insteadOf=\${mappedUrl}\`, subcmd, ...rest],
      { stdio: 'inherit' }
    );
    process.exit(res.status ?? 1);
  }
}

const passthrough = spawnSync(REAL_GIT, argv, { stdio: 'inherit' });
process.exit(passthrough.status ?? 1);
`;
  return createNodeScriptBin(dir, 'git', script);
}

function readJsonLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

test('authenticated gh supplies -c credential.helper for agear init against private https://github.com remote without mutating gitconfig', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gh-init-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  // Prepare a real bare remote with one commit so clone succeeds
  const bareRemote = join(root, 'remote.git');
  const seedWork = join(root, 'seed');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', bareRemote, seedWork], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seedWork, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seedWork, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
  writeFileSync(join(seedWork, 'README.md'), 'seed\n');
  spawnSync(REAL_GIT, ['-C', seedWork, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seedWork, 'commit', '-m', 'init'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seedWork, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const httpsUrl = 'https://github.com/test-org/private-sync.git';
  const gitLog = join(root, 'git.log');
  const ghLog = join(root, 'gh.log');
  const fakeGh = createFakeGh(join(root, 'gh-bin'), { authenticated: true, logFile: ghLog });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bareRemote },
    requireAuthFor: [httpsUrl],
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

  const out = await runCli(['init', httpsUrl]);
  assert.match(out, /Workspace cloned/);
  assert.match(out, /https:\/\/github\.com\/test-org\/private-sync\.git/);

  // Verify credential.helper was injected on clone and NOT persisted in .git/config or ~/.gitconfig
  const gitCalls = readJsonLines(gitLog);
  const cloneCall = gitCalls.find(c => c.argv.includes('clone'));
  assert.ok(cloneCall, 'expected git clone invocation');
  assert.equal(cloneCall.argv[0], '-c');
  assert.equal(cloneCall.argv[1], `credential.helper=${formatGhCredentialHelper(fakeGh)}`);

  const repoGitConfig = readFileSync(join(home, '.local', 'state', 'agear', 'repo', '.git', 'config'), 'utf8');
  assert.doesNotMatch(repoGitConfig, /credential/i);
  assert.equal(existsSync(join(home, '.gitconfig')), false);
});

test('authenticated gh (via GH_BIN fallback and path with spaces) supplies credential.helper for agear sync fetch and push', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gh-sync-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const bareRemote = join(root, 'remote.git');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });

  const httpsUrl = 'https://github.com/test-org/sync-private.git';
  const gitLog = join(root, 'git.log');
  // Put fake gh inside a directory with spaces and filename with spaces!
  const fakeGh = createFakeGh(join(root, 'gh dir with spaces'), {
    filename: 'fake gh',
    authenticated: true,
  });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bareRemote },
    requireAuthFor: [httpsUrl],
    logFile: gitLog,
  });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: undefined,
    GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init', httpsUrl]);
  const repoDir = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repoDir, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(repoDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n# Demo\n');

  const syncOut = await runCli(['sync']);
  assert.match(syncOut, /Pushed main to origin/);

  const gitCalls = readJsonLines(gitLog);
  const fetchCall = gitCalls.find(c => c.argv.includes('fetch'));
  const pushCall = gitCalls.find(c => c.argv.includes('push'));
  assert.ok(fetchCall, 'expected git fetch invocation');
  assert.ok(pushCall, 'expected git push invocation');
  assert.equal(fetchCall.argv[0], '-c');
  assert.equal(pushCall.argv[0], '-c');
  assert.match(fetchCall.argv[1], /^credential\.helper=!'[^']+fake gh(?:\.cmd)?' auth git-credential$/);
  assert.equal(pushCall.argv[1], fetchCall.argv[1]);

  // Verify neither repo .git/config nor ~/.gitconfig was modified with credential helpers
  assert.doesNotMatch(readFileSync(join(repoDir, '.git', 'config'), 'utf8'), /credential/i);
  assert.equal(existsSync(join(home, '.gitconfig')), false);
});

test('authenticated gh (discovered on PATH) supplies credential.helper for agear add and agear update (ls-remote & shallowClone)', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gh-upstream-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  // Build upstream bare repo + working clone to publish v1 and v2
  const upBare = join(root, 'upstream.git');
  const upWork = join(root, 'upstream-work');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', upBare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', upBare, upWork], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'config', 'user.name', 'author'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'config', 'user.email', 'author@example.com'], { stdio: 'ignore' });
  mkdirSync(join(upWork, 'skills', 'priv-skill'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'priv-skill', 'SKILL.md'), '---\nname: priv-skill\n---\n# v1\n');
  spawnSync(REAL_GIT, ['-C', upWork, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'commit', '-m', 'v1'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const httpsUpstreamUrl = 'https://github.com/priv-org/skills.git';
  const gitLog = join(root, 'git.log');
  const fakeBinDir = join(root, 'path-bin');
  const fakeGh = createFakeGh(fakeBinDir, { authenticated: true });
  createFakeGit(fakeBinDir, {
    remoteMap: { [httpsUpstreamUrl]: upBare },
    requireAuthFor: [httpsUpstreamUrl],
    logFile: gitLog,
  });

  // Put fakeBinDir first on PATH and leave AGEAR_GH_BIN/GH_BIN/AGEAR_GIT_BIN unset
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const prevPath = process.env[pathKey] || '';
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    [pathKey]: `${fakeBinDir}${delimiter}${prevPath}`,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: undefined,
    GH_BIN: undefined,
    AGEAR_GIT_BIN: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  await runCli(['init']);
  const addOut = await runCli(['add', 'priv-org/skills', '--no-apply']);
  assert.match(addOut, /Added 1 skill\(s\)/);
  assert.match(addOut, /skill\/priv-skill/);

  // Publish v2 upstream
  writeFileSync(join(upWork, 'skills', 'priv-skill', 'SKILL.md'), '---\nname: priv-skill\n---\n# v2\n');
  spawnSync(REAL_GIT, ['-C', upWork, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'commit', '-m', 'v2'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'push'], { stdio: 'ignore' });

  const updateOut = await runCli(['update']);
  assert.match(updateOut, /Updated \(1\)/);
  assert.match(updateOut, /skill\/priv-skill/);
  assert.match(readFileSync(join(home, '.local', 'state', 'agear', 'repo', 'skills', 'priv-skill', 'SKILL.md'), 'utf8'), /# v2/);

  const gitCalls = readJsonLines(gitLog);
  const lsRemoteCalls = gitCalls.filter(c => c.argv.includes('ls-remote'));
  const cloneCalls = gitCalls.filter(c => c.argv.includes('clone'));
  assert.equal(lsRemoteCalls.length, 1);
  assert.equal(cloneCalls.length, 2); // 1 for `add`, 1 for `update`
  for (const call of [...lsRemoteCalls, ...cloneCalls]) {
    assert.equal(call.argv[0], '-c');
    assert.equal(call.argv[1], 'credential.helper=!gh auth git-credential');
  }
  assert.equal(existsSync(fakeGh), true);
  assert.equal(existsSync(join(home, '.gitconfig')), false);
});

test('missing or unauthenticated gh does NOT inject credential.helper (and AGEAR_GH_BIN overrides GH_BIN)', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-gh-unauth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const bareRemote = join(root, 'remote.git');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });
  const httpsUrl = 'https://github.com/test-org/public-or-open.git';
  const gitLog = join(root, 'git.log');

  const unauthGh = createFakeGh(join(root, 'gh-unauth'), { authenticated: false });
  const authGh = createFakeGh(join(root, 'gh-auth'), { authenticated: true });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bareRemote },
    requireAuthFor: [], // open remote succeeds without helper so we inspect git args cleanly
    logFile: gitLog,
  });

  // 1. Missing gh binary
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: '/nonexistent/gh',
    GH_BIN: authGh, // AGEAR_GH_BIN must take precedence over GH_BIN
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  runGit(['ls-remote', httpsUrl, 'HEAD']);

  // 2. Unauthenticated gh binary
  process.env.AGEAR_GH_BIN = unauthGh;
  runGit(['ls-remote', httpsUrl, 'HEAD']);

  const gitCalls = readJsonLines(gitLog);
  assert.equal(gitCalls.length, 2);
  for (const call of gitCalls) {
    assert.equal(call.argv.some(a => a.includes('credential.helper')), false);
    assert.deepEqual(call.argv, ['ls-remote', httpsUrl, 'HEAD']);
  }
});

test('non-GitHub, SSH, local bare remotes, and non-network git commands never inject gh credential.helper or invoke gh', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-non-gh-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const bareRemote = join(root, 'bare.git');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });

  const nonGhTargets = [
    'https://gitlab.com/org/repo.git',
    'https://github.com.evil.com/org/repo.git',
    'http://github.com/org/repo.git',
    'git@github.com:org/repo.git',
    'ssh://git@github.com/org/repo.git',
    bareRemote,
    `file://${bareRemote}`,
  ];

  const remoteMap = Object.fromEntries(nonGhTargets.map(u => [u, bareRemote]));
  const gitLog = join(root, 'git.log');
  const ghLog = join(root, 'gh.log');
  const fakeGh = createFakeGh(join(root, 'gh-bin'), { authenticated: true, logFile: ghLog });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap,
    requireAuthFor: [],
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

  // Network ops on non-GitHub / SSH / local remotes
  for (const target of nonGhTargets) {
    runGit(['ls-remote', target, 'HEAD'], { allowFailure: true });
  }

  // Non-network commands inside a repo whose origin IS https://github.com/...
  const workDir = join(root, 'work');
  spawnSync(REAL_GIT, ['init', '-b', 'main', workDir], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', workDir, 'remote', 'add', 'origin', 'https://github.com/org/repo.git'], { stdio: 'ignore' });
  runGit(['status', '--porcelain'], { cwd: workDir });
  runGit(['rev-parse', '--is-inside-work-tree'], { cwd: workDir });

  // Fetch on SSH origin inside repo
  spawnSync(REAL_GIT, ['-C', workDir, 'remote', 'set-url', 'origin', 'git@github.com:org/repo.git'], { stdio: 'ignore' });
  runGit(['fetch', '--prune', 'origin'], { cwd: workDir });

  // Fetch on local bare repo via agear init + sync
  await runCli(['init', bareRemote]);
  await runCli(['sync']);

  const gitCalls = readJsonLines(gitLog);
  for (const call of gitCalls) {
    assert.equal(
      call.argv.some(a => a.includes('credential.helper')),
      false,
      `unexpected credential.helper in git args: ${JSON.stringify(call.argv)}`
    );
  }
  assert.deepEqual(readJsonLines(ghLog), []);
});

test('Git auth failures surface copy-pasteable gh auth login / SSH remediation hints without breaking non-auth errors', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-auth-hints-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const httpsPrivate = 'https://github.com/test-org/private-sync.git';
  const httpsAuthFail = 'https://github.com/test-org/auth-fail.git';
  const httpsNotFound = 'https://github.com/test-org/missing-or-private.git';
  const httpsDnsFail = 'https://github.com/test-org/dns-fail.git';
  const sshFail = 'git@github.com:test-org/ssh-private.git';

  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    requireAuthFor: [httpsPrivate],
    failWith: {
      [httpsAuthFail]: {
        status: 128,
        stderr: `fatal: Authentication failed for '${httpsAuthFail}'\n`,
      },
      [httpsNotFound]: {
        status: 128,
        stderr: `remote: Repository not found.\nfatal: repository '${httpsNotFound}' not found\n`,
      },
      [httpsDnsFail]: {
        status: 128,
        stderr: `fatal: unable to access '${httpsDnsFail}': Could not resolve host: github.com\n`,
      },
      [sshFail]: {
        status: 128,
        stderr: "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n",
      },
    },
  });

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    AGEAR_GH_BIN: '/nonexistent/gh',
    AGEAR_GIT_BIN: fakeGit,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  // 1. HTTPS `terminal prompts disabled` on `agear init`
  await assert.rejects(
    () => runCli(['init', httpsPrivate]),
    err => {
      assert.match(err.message, /terminal prompts disabled/);
      assert.match(err.message, /Run `gh auth login`/);
      assert.match(err.message, /SSH key/i);
      return true;
    }
  );

  // 2. SSH `Permission denied (publickey)` on `agear init`
  await assert.rejects(
    () => runCli(['init', sshFail]),
    err => {
      assert.match(err.message, /Permission denied \(publickey\)/);
      assert.match(err.message, /Run `gh auth login`/);
      assert.match(err.message, /SSH key/i);
      return true;
    }
  );

  // 3. HTTPS `Authentication failed` on `agear sync` and `agear status`
  await runCli(['init']);
  const repoDir = join(home, '.local', 'state', 'agear', 'repo');
  spawnSync(REAL_GIT, ['-C', repoDir, 'remote', 'add', 'origin', httpsAuthFail], { stdio: 'ignore' });
  await assert.rejects(
    () => runCli(['sync']),
    err => {
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'REMOTE_AUTH_FAILED');
      assert.match(err.message, /Git authentication failed while contacting/);
      assert.match(err.message, /Local skills were not changed/);
      assert.match(err.message, /gh auth status/);
      assert.match(err.details?.stderr || '', /Authentication failed/);
      return true;
    }
  );
  const statusOut = await runCli(['status']);
  assert.match(statusOut, /Authentication failed/);
  assert.match(statusOut, /Run `gh auth login`/);

  // 4. `Repository not found` on HTTPS GitHub upstream during `agear update`
  writeFileSync(
    join(repoDir, 'upstreams.json'),
    JSON.stringify({
      version: 1,
      skills: {
        priv: { source: 'test-org/missing-or-private', url: httpsNotFound, subpath: '.', ref: null, commit: null },
      },
    })
  );
  const updateOut = await runCli(['update', '--check']);
  assert.match(updateOut, /Repository not found/);
  assert.match(updateOut, /Run `gh auth login`/);

  // 5. Negative check: DNS failure does NOT emit auth hint
  await assert.rejects(
    () => runCli(['add', httpsDnsFail, '--no-apply']),
    err => {
      assert.match(err.message, /Could not resolve host/);
      assert.doesNotMatch(err.message, /gh auth login/);
      return true;
    }
  );

  // 6. Negative check: missing local bare repository path does NOT emit auth hint
  const missingLocal = join(root, 'missing-local.git');
  assert.throws(
    () => runGit(['ls-remote', missingLocal, 'HEAD']),
    err => {
      assert.match(err.message, /does not appear to be a git repository/);
      assert.doesNotMatch(err.message, /gh auth login/);
      return true;
    }
  );

  // 7. Negative check: proxy/connection failure with "Could not read from remote repository" does NOT emit auth hint
  const proxyFailUrl = 'https://github.com/test-org/proxy-down.git';
  const proxyFakeGit = createFakeGit(join(root, 'git-proxy-fail'), {
    failWith: {
      [proxyFailUrl]: {
        status: 128,
        stderr: 'Connection closed by 127.0.0.1 port 7890\nfatal: Could not read from remote repository.\n',
      },
    },
  });
  assert.throws(
    () => runGit(['ls-remote', proxyFailUrl, 'HEAD'], { env: { AGEAR_GIT_BIN: proxyFakeGit } }),
    err => {
      assert.match(err.message, /Connection closed/);
      assert.doesNotMatch(err.message, /gh auth login/);
      return true;
    }
  );
});

test('resolveRemoteHead, shallowClone, and -C fetch / push --repo forward injectable auth & env options cleanly', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-helper-opts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'bare.git');
  const seed = join(root, 'seed');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', bare, seed], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'SKILL.md'), '---\nname: demo\n---\n');
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'v1'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const httpsUrl = 'https://github.com/test-org/direct-helpers.git';
  const gitLog = join(root, 'git.log');
  const fakeGh = createFakeGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bare },
    requireAuthFor: [httpsUrl],
    logFile: gitLog,
  });

  const env = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'no-such.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
  };

  const head = resolveRemoteHead(httpsUrl, null, { env, checkGhAuth: () => true });
  assert.match(head, /^[0-9a-f]{40}$/);

  const cloned = shallowClone(httpsUrl, null, { env, checkGhAuth: () => true });
  t.after(() => cloned.cleanup());
  assert.equal(cloned.commit, head);

  // `-C <dir> fetch origin` resolves origin URL via -C directory and injects credential.helper
  runGit(['-C', cloned.dir, 'fetch', 'origin'], { env, checkGhAuth: () => true });

  // If checkGhAuth returns false, credential.helper is NOT injected and auth-required remote fails with hint
  assert.throws(
    () => runGit(['push', `--repo=${httpsUrl}`, 'HEAD:main'], { cwd: cloned.dir, env, checkGhAuth: () => false }),
    err => {
      assert.match(err.message, /terminal prompts disabled/);
      assert.match(err.message, /Run `gh auth login`/);
      return true;
    }
  );
});

test('in-process runCli init, status, sync, add, and update --sync forward injected env, checkGhAuth, and secretsFile without mutating process.env', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-cli-forwarding-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  // Prepare personal bare remote + upstream skill bare remote
  const personalBare = join(root, 'personal.git');
  const seed = join(root, 'seed');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', personalBare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', personalBare, seed], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'fwd-prof': {
        vars: [
          { key: 'FWD_USER', secret: false, required: true },
          { key: 'FWD_TOKEN', secret: true, required: true },
        ],
      },
    },
  }));
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const upBare = join(root, 'up.git');
  const upWork = join(root, 'up-work');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', upBare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', upBare, upWork], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'config', 'user.name', 'up'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'config', 'user.email', 'up@local'], { stdio: 'ignore' });
  mkdirSync(join(upWork, 'skills', 'fwd-skill'), { recursive: true });
  writeFileSync(join(upWork, 'skills', 'fwd-skill', 'SKILL.md'), '---\nname: fwd-skill\n---\n# v1\n');
  spawnSync(REAL_GIT, ['-C', upWork, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'commit', '-m', 'v1'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const personalUrl = 'https://github.com/test-org/forwarded-sync.git';
  const upstreamUrl = 'https://github.com/test-org/forwarded-upstream.git';
  const gitLog = join(root, 'git.log');
  const fakeGh = createFakeGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: {
      [personalUrl]: personalBare,
      [upstreamUrl]: upBare,
    },
    requireAuthFor: [personalUrl, upstreamUrl],
    logFile: gitLog,
  });

  // Keep AGEAR_GIT_BIN, AGEAR_GH_BIN, GH_BIN, AGEAR_SECRETS_FILE unset in process.env!
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_GH_BIN: undefined,
    GH_BIN: undefined,
    AGEAR_GIT_BIN: undefined,
    AGEAR_SECRETS_FILE: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  const secretsFile = join(root, 'injected-secrets.env');
  await runCli(['env', 'set', 'FWD_TOKEN', '--stdin'], { secretsFile, stdinText: 'secret-val\n' });

  // Inject env WITHOUT spreading process.env (and without PATH) to verify child env handling too
  const injectedEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    AGEAR_GH_BIN: fakeGh,
    AGEAR_GIT_BIN: fakeGit,
    FWD_USER: 'alice',
  };

  const authCalls = [];
  const checkGhAuth = info => {
    authCalls.push(info);
    return true;
  };
  const envSnapshot = { ...process.env };

  // 1. `init` forwards env, checkGhAuth, and secretsFile (cloneRepo + inspectOnboarding)
  const initOut = await runCli(['init', personalUrl], { env: injectedEnv, checkGhAuth, secretsFile });
  assert.match(initOut, /Workspace cloned/);
  assert.doesNotMatch(initOut, /agear env setup fwd-prof/);
  assert.equal(authCalls.filter(c => c.targetUrl === personalUrl).length, 1);

  // 2. `status` forwards env, checkGhAuth, and secretsFile (fetchRemote + inspectOnboarding)
  writeFileSync(gitLog, '');
  authCalls.length = 0;
  const statusOut = await runCli(['status'], { env: injectedEnv, checkGhAuth, secretsFile });
  assert.match(statusOut, /State:\s+local uncommitted changes/);
  assert.doesNotMatch(statusOut, /could not fetch remote/);
  assert.doesNotMatch(statusOut, /agear env setup fwd-prof/);
  assert.equal(authCalls.filter(c => c.targetUrl === personalUrl).length, 1);
  assert.ok(readJsonLines(gitLog).some(c => c.argv.includes('fetch') && c.argv[1] === `credential.helper=${formatGhCredentialHelper(fakeGh)}`));

  // 3. `add` forwards env, checkGhAuth, and secretsFile into shallowClone and runApply -> inspectOnboarding
  writeFileSync(gitLog, '');
  authCalls.length = 0;
  const addOut = await runCli(['add', 'test-org/forwarded-upstream'], { env: injectedEnv, checkGhAuth, secretsFile });
  assert.match(addOut, /Added 1 skill\(s\)/);
  assert.doesNotMatch(addOut, /agear env setup fwd-prof/);
  assert.equal(authCalls.filter(c => c.targetUrl === upstreamUrl).length >= 1, true);

  // 4. `sync` forwards env, checkGhAuth, and secretsFile into fetchRemote, pushBranch, and runApply
  writeFileSync(gitLog, '');
  authCalls.length = 0;
  const syncOut = await runCli(['sync'], { env: injectedEnv, checkGhAuth, secretsFile });
  assert.match(syncOut, /Pushed main to origin/);
  assert.doesNotMatch(syncOut, /agear env setup fwd-prof/);
  assert.equal(authCalls.filter(c => c.targetUrl === personalUrl).length, 2); // fetch + push
  const syncGitCalls = readJsonLines(gitLog);
  assert.ok(syncGitCalls.some(c => c.argv.includes('fetch') && c.argv[1] === `credential.helper=${formatGhCredentialHelper(fakeGh)}`));
  assert.ok(syncGitCalls.some(c => c.argv.includes('push') && c.argv[1] === `credential.helper=${formatGhCredentialHelper(fakeGh)}`));

  // 5. `update --sync` forwards env, checkGhAuth, and secretsFile all the way through runSync -> runApply
  writeFileSync(join(upWork, 'skills', 'fwd-skill', 'SKILL.md'), '---\nname: fwd-skill\n---\n# v2\n');
  spawnSync(REAL_GIT, ['-C', upWork, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'commit', '-m', 'v2'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', upWork, 'push'], { stdio: 'ignore' });

  writeFileSync(gitLog, '');
  authCalls.length = 0;
  const updateOut = await runCli(['update', '--sync'], { env: injectedEnv, checkGhAuth, secretsFile });
  assert.match(updateOut, /Updated \(1\)/);
  assert.match(updateOut, /Pushed main to origin/);
  assert.doesNotMatch(updateOut, /agear env setup fwd-prof/);
  assert.ok(authCalls.some(c => c.targetUrl === upstreamUrl));
  assert.ok(authCalls.some(c => c.targetUrl === personalUrl));

  // Verify process.env was never mutated by any in-process runCli call
  assert.deepEqual({ ...process.env }, envSnapshot);
});





