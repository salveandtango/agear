import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { buildEnvLookup, FileSecretStore } from '../src/core/env.mjs';
import {
  analyzeNetworkCommand,
  looksLikeExplicitTarget,
  normalizeGitRemoteUrl,
  runGit,
  validateGitRemoteUrl,
} from '../src/core/git.mjs';

const ISOLATED_KEYS = [
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'AGEAR_REPO',
  'AGEAR_SKILLS_DIR',
  'AGEAR_SECRETS_FILE',
  'AGEAR_GIT_BIN',
  'OMP_BIN',
  'PI_BIN',
  'DSH_BIN',
  'CODEX_BIN',
  'OPENCODE_BIN',
];

function withIsolatedEnv(t, overrides) {
  const prev = Object.fromEntries(ISOLATED_KEYS.map(k => [k, process.env[k]]));
  for (const k of ISOLATED_KEYS) {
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

test('looksLikeExplicitTarget recognizes Windows drive, relative backslash, UNC, and URL targets while rejecting names and injection', () => {
  const validTargets = [
    'C:\\Users\\me\\remote.git',
    'C:/Users/me/remote.git',
    'D:\\My Repos\\remote.git',
    '\\\\server\\share\\repo.git',
    '//server/share/repo.git',
    '\\\\?\\C:\\repo.git',
    '.\\repo.git',
    '..\\repo.git',
    './repo.git',
    '../repo.git',
    '/tmp/repo.git',
    'file:///C:/repo.git',
    'https://github.com/org/repo.git',
    'ssh://git@example.com/org/repo.git',
    'git@github.com:org/repo.git',
  ];
  for (const target of validTargets) {
    assert.equal(looksLikeExplicitTarget(target), true, `expected explicit target: ${JSON.stringify(target)}`);
  }

  const invalidTargets = [
    'origin',
    'upstream',
    '',
    '-origin',
    '--upload-pack=https://evil.com/x.git',
    '-uhttps://evil.com/x.git',
    '-C:\\repo.git',
    'ext::sh -c id',
    'ext::https://evil.com/x.git',
    'C:\\repo.git\n',
    'C:\\repo.git\r\n',
    'C:\\repo.git\0',
    'https://github.com/org/repo.git\n--exec=id',
  ];
  for (const target of invalidTargets) {
    assert.equal(looksLikeExplicitTarget(target), false, `expected non-explicit/rejected: ${JSON.stringify(target)}`);
  }
});

test('analyzeNetworkCommand routes Windows/UNC/relative backslash paths as explicit targets without remoteLookup', () => {
  const cwd = 'C:\\Users\\me\\.local\\state\\agear\\repo';
  for (const target of [
    'C:\\Users\\me\\remote.git',
    'C:/Users/me/remote.git',
    '\\\\server\\share\\remote.git',
    '//server/share/remote.git',
    '.\\remote.git',
    '..\\remote.git',
  ]) {
    const info = analyzeNetworkCommand(['ls-remote', '--heads', '--', target], { cwd });
    assert.deepEqual(info, {
      isNetwork: true,
      hasCredentialHelper: false,
      targetUrl: target,
      remoteLookup: null,
    });
  }

  assert.deepEqual(analyzeNetworkCommand(['fetch', '--prune', 'origin'], { cwd }), {
    isNetwork: true,
    hasCredentialHelper: false,
    targetUrl: null,
    remoteLookup: { dir: cwd, remote: 'origin' },
  });

  // Leading-dash option-like token must NOT be treated as an explicit URL target.
  assert.deepEqual(analyzeNetworkCommand(['ls-remote', '--', '-evil'], { cwd }), {
    isNetwork: true,
    hasCredentialHelper: false,
    targetUrl: null,
    remoteLookup: { dir: cwd, remote: '-evil' },
  });
});

test('normalizeGitRemoteUrl and validateGitRemoteUrl accept existing Windows/UNC/backslash paths and preserve security guards', () => {
  const existing = new Set([
    'C:\\Users\\me\\remote.git',
    'C:/Users/me/remote.git',
    'D:\\My Repos\\remote.git',
    '\\\\server\\share\\repo.git',
    '//server/share/repo.git',
    '.\\repo.git',
    '..\\repo.git',
  ]);
  const exists = p => existing.has(p);

  for (const target of existing) {
    assert.equal(normalizeGitRemoteUrl(target, { exists }), target);
    assert.equal(validateGitRemoteUrl(target, { exists }), target);
  }

  assert.equal(normalizeGitRemoteUrl('file:///C:/Users/me/remote.git', { exists }), 'file:///C:/Users/me/remote.git');
  assert.equal(validateGitRemoteUrl('file:///C:/Users/me/remote.git', { exists }), 'file:///C:/Users/me/remote.git');

  // Non-existent Windows/UNC paths remain rejected.
  for (const missing of [
    'C:\\Missing\\remote.git',
    '\\\\server\\share\\missing.git',
    '.\\missing.git',
    '..\\missing.git',
  ]) {
    assert.equal(normalizeGitRemoteUrl(missing, { exists }), null);
    assert.throws(() => validateGitRemoteUrl(missing, { exists }), /Invalid Git remote URL/);
  }

  // Security guards remain intact.
  for (const bad of [
    'https://github.com/has space/repo.git',
    '--upload-pack=calc.exe',
    '-origin',
    'ext::sh -c id',
    'C:\\Users\\me\\remote.git\n',
    'C:\\Users\\me\\remote.git\r\n',
    'C:\\Users\\me\\remote.git\0',
  ]) {
    assert.equal(normalizeGitRemoteUrl(bad, { exists }), null, `expected null for ${JSON.stringify(bad)}`);
    assert.throws(() => validateGitRemoteUrl(bad, { exists }), /Invalid Git remote URL/);
  }
});

test('Windows local bare repo target works end-to-end in runGit and agear doctor without Invalid Git remote name', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-doctor-remote-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  if (process.platform === 'win32') {
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    withIsolatedEnv(t, {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      OMP_BIN: 'C:\\nonexistent\\omp',
      PI_BIN: 'C:\\nonexistent\\pi',
      DSH_BIN: 'C:\\nonexistent\\dsh',
      CODEX_BIN: 'C:\\nonexistent\\codex',
      OPENCODE_BIN: 'C:\\nonexistent\\opencode',
    });

    const remote = join(root, 'remote.git');
    runGit(['init', '--bare', '-b', 'main', remote]);
    await runCli(['init', remote]);
    await runCli(['sync']);

    const doctor = JSON.parse(await runCli(['doctor', '--json'], { noExitCode: true }));
    assert.equal(doctor.ok, true);
    assert.equal(doctor.checks.find(c => c.id === 'workspace.remote')?.status, 'pass');
    return;
  }

  // On POSIX, verify with a fake AGEAR_GIT_BIN that a Windows drive path target bypasses
  // `git remote get-url` (which would throw `Invalid Git remote name`), while `-evil` is still rejected.
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const logFile = join(root, 'git-calls.jsonl');
  const fakeGit = join(root, 'fake-git.mjs');
  writeFileSync(
    fakeGit,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'remote' && args[1] === 'get-url') {
  process.stderr.write('unexpected remote get-url\\n');
  process.exit(1);
}
process.exit(0);
`,
    'utf8',
  );
  chmodSync(fakeGit, 0o755);

  const winTarget = 'C:\\Users\\demo\\remote.git';
  const res = runGit(['ls-remote', '--heads', '--', winTarget], {
    cwd: repoDir,
    env: { AGEAR_GIT_BIN: fakeGit },
  });
  assert.equal(res.status, 0);

  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls, [['ls-remote', '--heads', '--', winTarget]]);

  assert.throws(
    () => runGit(['ls-remote', '--', '-evil'], { cwd: repoDir, env: { AGEAR_GIT_BIN: fakeGit } }),
    /Invalid Git remote name/,
  );
});

test('FileSecretStore.inspectPermissions respects platform for POSIX modes and keeps symlink checks active', () => {
  const makeStat = (mode, isLink = false) => () => ({
    mode,
    isSymbolicLink: () => isLink,
  });

  for (const mode of [0o644, 0o666]) {
    for (const platform of ['darwin', 'linux']) {
      const store = new FileSecretStore({
        filePath: '/tmp/fake-secrets.env',
        platform,
        lstat: makeStat(0o100000 | mode),
      });
      const perm = store.inspectPermissions();
      assert.equal(perm.exists, true);
      assert.equal(perm.tooPermissive, true, `${platform} mode 0${mode.toString(8)}`);
      assert.match(perm.warning ?? '', /wider than 0600/);
      assert.match(perm.warning ?? '', /chmod 600/);
    }

    const winStore = new FileSecretStore({
      filePath: '/tmp/fake-secrets.env',
      platform: 'win32',
      lstat: makeStat(0o100000 | mode),
    });
    const winPerm = winStore.inspectPermissions();
    assert.equal(winPerm.exists, true);
    assert.equal(winPerm.tooPermissive, false, `win32 mode 0${mode.toString(8)}`);
    assert.equal(winPerm.warning, null);
  }

  for (const platform of ['darwin', 'linux', 'win32']) {
    const cleanStore = new FileSecretStore({
      filePath: '/tmp/fake-secrets.env',
      platform,
      lstat: makeStat(0o100600),
    });
    const cleanPerm = cleanStore.inspectPermissions();
    assert.equal(cleanPerm.tooPermissive, false, `${platform} mode 0600`);
    assert.equal(cleanPerm.warning, null);

    const linkStore = new FileSecretStore({
      filePath: '/tmp/fake-secrets.env',
      platform,
      lstat: makeStat(0o120777, true),
    });
    const linkPerm = linkStore.inspectPermissions();
    assert.equal(linkPerm.tooPermissive, true, `${platform} symlink`);
    assert.equal(linkPerm.isSymlink, true);
    if (platform === 'win32') {
      assert.match(linkPerm.warning ?? '', /regular local file/);
      assert.doesNotMatch(linkPerm.warning ?? '', /0600/);
    } else {
      assert.match(linkPerm.warning ?? '', /regular 0600 file/);
    }
  }
});

test('win32 silences secrets.env 0666/chmod warnings across env, doctor, status, and run while keeping POSIX output identical', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-secrets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  const repo = join(home, '.local', 'state', 'agear', 'repo');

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
  mkdirSync(join(repo, 'skills', 'win-tool'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'win-tool', 'SKILL.md'), '---\nname: win-tool\n---\n# Win Tool\n', 'utf8');
  writeFileSync(
    join(repo, 'env-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        'win-prof': {
          description: 'Windows secret test profile',
          skills: ['win-tool'],
          keys: ['TEST_WIN_KEY', { name: 'TEST_WIN_OPT', required: false }],
        },
      },
    }),
    'utf8',
  );

  // `env set` messaging differs cleanly between win32 and POSIX.
  const winSetOut = await runCli(['env', 'set', 'TEST_WIN_KEY', '--stdin'], {
    secretsFile,
    platform: 'win32',
    stdinText: 'win-secret-1\n',
  });
  assert.match(winSetOut, /\(local-only\)/);
  assert.doesNotMatch(winSetOut, /mode 0600/);

  const posixSetOut = await runCli(['env', 'set', 'TEST_WIN_KEY', '--stdin'], {
    secretsFile,
    platform: 'linux',
    stdinText: 'win-secret-1\n',
  });
  assert.match(posixSetOut, /\(mode 0600, local-only\)/);

  const darwinSetOut = await runCli(['env', 'set', 'TEST_WIN_KEY', '--stdin'], {
    secretsFile,
    platform: 'darwin',
    stdinText: 'win-secret-1\n',
  });
  assert.match(darwinSetOut, /\(mode 0600, local-only\)/);

  // `env setup` messaging also omits `mode 0600` on win32 and preserves POSIX text.
  const winSetupOut = await runCli(['env', 'setup', 'win-prof'], {
    secretsFile,
    platform: 'win32',
    promptSecret: async () => 'win-opt-1',
  });
  assert.match(winSetupOut, /\(local-only\):/);
  assert.doesNotMatch(winSetupOut, /mode 0600/);

  const linuxSetupOut = await runCli(['env', 'setup', 'win-prof', '--all'], {
    secretsFile,
    platform: 'linux',
    promptSecret: async () => 'win-val-2',
  });
  assert.match(linuxSetupOut, /\(mode 0600, local-only\):/);

  // Simulate NTFS 0666 mode across all callers.
  try {
    chmodSync(secretsFile, 0o666);
  } catch {
    // ignore on filesystems that disallow chmod
  }

  let stderrOut = '';
  const stderr = { write: chunk => { stderrOut += String(chunk); } };
  const winOpts = { secretsFile, platform: 'win32', stderr };

  const lookup = buildEnvLookup(winOpts);
  assert.equal(lookup.permissions.tooPermissive, false);
  assert.equal(lookup.permissions.warning, null);

  const envCheck = JSON.parse(await runCli(['env', 'check', 'win-prof', '-j'], winOpts));
  assert.equal(envCheck.ready, true);
  assert.equal(envCheck.permissions_warning, null);

  const doctorRes = await runCliResult(['doctor', '--no-fetch', '--json'], winOpts);
  const doctorJson = JSON.parse(doctorRes.text);
  assert.equal(doctorJson.checks.find(c => c.id === 'env.credentials')?.status, 'pass');

  const statusJson = JSON.parse(await runCli(['status', '--no-fetch', '--json'], { ...winOpts, noExitCode: true }));
  assert.equal(statusJson.permissions_warning, null);

  const runRes = await runCliResult(
    ['run', '-p', 'win-prof', '--', process.execPath, '-e', 'process.exit(0)'],
    winOpts,
  );
  assert.equal(runRes.exitCode, 0);
  assert.equal(stderrOut, '');

  // On POSIX, real-disk 0644/0666 still emits the warning.
  if (process.platform !== 'win32') {
    let posixErr = '';
    const posixStderr = { write: chunk => { posixErr += String(chunk); } };
    const posixCheck = JSON.parse(
      await runCli(['env', 'check', 'win-prof', '-j'], {
        secretsFile,
        platform: process.platform,
        stderr: posixStderr,
      }),
    );
    assert.match(posixErr, /wider than 0600/);
    assert.match(posixCheck.permissions_warning ?? '', /wider than 0600/);
  }
});
