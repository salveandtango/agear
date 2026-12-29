import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { prepareNpmSpawn, resolveNpmBinPath, runSelfUpdate } from '../src/commands/self-update.mjs';
import { formatGhCredentialHelper, runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import { createNodeScriptBin, resolveRealGit } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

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

function baseMachineEnv(home, extra = {}) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    ...extra,
  };
}

function createFakeGh(dir, { authenticated = true, token = 'gho_doctor_test_token' } = {}) {
  const script = `import { readFileSync } from 'node:fs';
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
  return createNodeScriptBin(dir, 'gh', script);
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
  for (const arg of rest) {
    if (Object.hasOwn(map, arg)) return arg;
  }
  if ((subcmd === 'fetch' || subcmd === 'push' || subcmd === 'pull') && !rest.some(a => a.includes('://'))) {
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
  if (res.status !== 0 || !/password=gho_doctor_test_token/i.test(res.stdout)) {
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
  if (subcmd === 'clone' || subcmd === 'ls-remote') {
    const cleanRest = rest.map(a => (a === mappedUrl ? bareDir : a));
    const res = spawnSync(REAL_GIT, [...globalConfigArgs, subcmd, ...cleanRest], { stdio: 'inherit' });
    if (subcmd === 'clone' && res.status === 0) {
      const targetDir = cleanRest.at(-1);
      spawnSync(REAL_GIT, ['-C', targetDir, 'remote', 'set-url', 'origin', mappedUrl], { stdio: 'inherit' });
    }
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

test('CLI help exposes doctor and self-update with expected options', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-help-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const mainHelp = await runCli(['-h']);
  assert.match(mainHelp, /\bdoctor\b/);
  assert.match(mainHelp, /\bself-update\b/);
  assert.doesNotMatch(mainHelp, /agent-sync/);

  const doctorHelp = await runCli(['doctor', '-h']);
  assert.match(doctorHelp, /Usage:\s+agear doctor/);
  assert.match(doctorHelp, /--no-fetch/);
  assert.match(doctorHelp, /--json/);
  assert.doesNotMatch(doctorHelp, /agent-sync/);

  const selfUpdateHelp = await runCli(['self-update', '-h']);
  assert.match(selfUpdateHelp, /Usage:\s+agear self-update/);
  assert.match(selfUpdateHelp, /--check/);
  assert.match(selfUpdateHelp, /--json/);
  assert.doesNotMatch(selfUpdateHelp, /agent-sync/);
});

test('agear doctor fails on uninitialized workspace or bad runtime and passes on healthy synced workspace', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-core-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home);
  withIsolatedEnv(t, env);

  // 1. Uninitialized workspace fails with exit code 1 via binary entrypoint
  const uninitSub = spawnSync(process.execPath, [BIN_PATH, 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(uninitSub.status, 1);
  assert.match(uninitSub.stdout, /Sync workspace/);
  assert.match(uninitSub.stdout, /agear init <git-remote-url>/);
  assert.match(uninitSub.stdout, /Remediation/);

  const uninitJsonSub = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ...env, FORCE_COLOR: '1' },
  });
  assert.equal(uninitJsonSub.status, 1);
  assert.doesNotMatch(uninitJsonSub.stdout, /\x1b\[/);
  const uninitData = JSON.parse(uninitJsonSub.stdout);
  assert.equal(uninitData.ok, false);
  assert.ok(uninitData.summary.fail >= 1);
  const wsCheck = uninitData.checks.find(c => c.id === 'workspace.init');
  assert.equal(wsCheck.status, 'fail');
  assert.match(wsCheck.fix, /agear init/);

  // 2. Runtime check catches Node < 20 and missing git cleanly without throwing
  const badRuntimeRaw = await runCli(['doctor', '--json'], {
    noExitCode: true,
    nodeVersion: '18.20.0',
    env: { ...process.env, AGEAR_GIT_BIN: '/nonexistent/git' },
  });
  const badRuntime = JSON.parse(badRuntimeRaw);
  assert.equal(badRuntime.ok, false);
  assert.equal(badRuntime.checks.find(c => c.id === 'runtime.node')?.status, 'fail');
  assert.equal(badRuntime.checks.find(c => c.id === 'runtime.git')?.status, 'fail');

  // 3. Healthy initialized workspace with bare remote passes cleanly
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);
  await runCli(['init', remote]);
  await runCli(['sync']);

  const okSub = spawnSync(process.execPath, [BIN_PATH, 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, ...env, FORCE_COLOR: '1' },
  });
  assert.equal(okSub.status, 0, okSub.stderr);
  assert.match(okSub.stdout, /\x1b\[/);
  const plainOk = stripAnsi(okSub.stdout);
  assert.match(plainOk, /✓\s+Node\.js runtime/);
  assert.match(plainOk, /✓\s+Git CLI/);
  assert.match(plainOk, /✓\s+Sync workspace/);
  assert.match(plainOk, /✓\s+Git remote/);
  assert.doesNotMatch(plainOk, /Remediation/);

  const okJsonRaw = await runCli(['doctor', '--json'], { noExitCode: true });
  const okJson = JSON.parse(okJsonRaw);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.summary.fail, 0);
  assert.equal(okJson.summary.warn, 0);
});

test('agear doctor tests remote connectivity via gh fallback, skips network on --no-fetch, and flags auth/merge/no-remote issues', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-remote-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Local-only workspace (no remote) emits warn (exit 0) with copyable remote setup command
  const localHome = join(root, 'local-home');
  mkdirSync(localHome, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(localHome));
  await runCli(['init']);
  await runCli(['sync']);

  const localOnlyData = JSON.parse(await runCli(['doctor', '--json'], { noExitCode: true }));
  assert.equal(localOnlyData.ok, true);
  assert.equal(localOnlyData.summary.fail, 0);
  const noRemoteCheck = localOnlyData.checks.find(c => c.id === 'workspace.remote');
  assert.equal(noRemoteCheck.status, 'warn');
  assert.match(noRemoteCheck.fix, /agear config set remote <git-url>/);

  // 2. Private HTTPS GitHub remote with authenticated gh passes doctor, unauthenticated fails with gh auth login
  const bareRemote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bareRemote], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', bareRemote, seed], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'seed'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'seed@local'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'init'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  const httpsUrl = 'https://github.com/test-org/doctor-sync.git';
  const gitLog = join(root, 'git.log');
  const fakeGhAuthed = createFakeGh(join(root, 'gh-ok'), { authenticated: true });
  const fakeGhUnauthed = createFakeGh(join(root, 'gh-bad'), { authenticated: false });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bareRemote },
    requireAuthFor: [httpsUrl],
    logFile: gitLog,
  });

  const ghHome = join(root, 'gh-home');
  mkdirSync(ghHome, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(ghHome, {
    AGEAR_GH_BIN: fakeGhAuthed,
    AGEAR_GIT_BIN: fakeGit,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(ghHome, '.gitconfig'),
  }));

  await runCli(['init', httpsUrl]);
  await runCli(['sync']);

  writeFileSync(gitLog, '');
  const authedDoctor = JSON.parse(await runCli(['doctor', '--json'], { noExitCode: true }));
  assert.equal(authedDoctor.ok, true);
  assert.equal(authedDoctor.checks.find(c => c.id === 'workspace.remote')?.status, 'pass');
  const authedCalls = readJsonLines(gitLog);
  assert.equal(authedCalls.some(c => c.argv.includes('ls-remote')), false);
  assert.ok(authedCalls.some(c => c.argv.includes('fetch') && c.argv.some(a => a.includes('credential.helper='))));

  // --no-fetch skips ls-remote and fetch completely
  writeFileSync(gitLog, '');
  const offlineDoctor = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], {
    noExitCode: true,
    env: { ...process.env, AGEAR_GH_BIN: fakeGhUnauthed },
  }));
  assert.equal(offlineDoctor.ok, true);
  assert.equal(offlineDoctor.checks.find(c => c.id === 'workspace.remote')?.status, 'pass');
  const offlineCalls = readJsonLines(gitLog);
  assert.equal(offlineCalls.some(c => c.argv.includes('ls-remote') || c.argv.includes('fetch')), false);

  // Unauthenticated remote fails with exit code 1 and gh auth login remediation
  const failSub = spawnSync(process.execPath, [BIN_PATH, 'doctor'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ...baseMachineEnv(ghHome, {
        AGEAR_GH_BIN: fakeGhUnauthed,
        AGEAR_GIT_BIN: fakeGit,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(ghHome, '.gitconfig'),
      }),
    },
  });
  assert.equal(failSub.status, 1);
  assert.match(failSub.stdout, /Git remote/);
  assert.match(failSub.stdout, /gh auth login/);
});

test('agear doctor inspects hosts, skillTargets, messy skills, projects, and env profiles with copyable fixes and no secret leaks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-full-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const remote = join(root, 'remote.git');
  const alphaDir = join(root, 'alpha-local');
  const betaDir = join(root, 'beta-local');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  runGit(['init', '--bare', '-b', 'main', remote]);

  const ompBin = join(binDir, 'omp');
  writeFileSync(ompBin, '#!/usr/bin/env node\nprocess.exit(0);\n');
  chmodSync(ompBin, 0o755);

  const secretsFile = join(home, '.config', 'agear', 'secrets.env');
  const env = baseMachineEnv(home, { OMP_BIN: ompBin });
  withIsolatedEnv(t, env);

  await runCli(['init', remote]);
  mkdirSync(join(home, '.claude'), { recursive: true });
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Seed repo skill (conflicting local dir), local untracked skill, and messy entry
  mkdirSync(join(repo, 'skills', 'conflict-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'conflict-skill', 'SKILL.md'), '---\nname: conflict-skill\n---\n# Repo\n');
  mkdirSync(join(home, '.agents', 'skills', 'conflict-skill'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'conflict-skill', 'SKILL.md'), '---\nname: conflict-skill\n---\n# Local\n');

  mkdirSync(join(home, '.agents', 'skills', 'untracked-one'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'untracked-one', 'SKILL.md'), '---\nname: untracked-one\n---\n# Untracked\n');
  mkdirSync(join(home, '.agents', 'skills', 'messy-folder'), { recursive: true });
  writeFileSync(join(home, '.agents', 'skills', 'messy-folder', 'notes.txt'), 'no skill md\n');
  symlinkSync('/nonexistent/target', join(home, '.agents', 'skills', 'dangling-link'));

  // Seed OMP extension (needs-install)
  mkdirSync(join(repo, 'extensions', 'omp', 'hello-ext'), { recursive: true });
  writeFileSync(join(repo, 'extensions', 'omp', 'hello-ext', 'package.json'), JSON.stringify({
    name: 'hello-ext',
    version: '1.0.0',
  }));
  writeFileSync(join(repo, 'extensions', 'omp', 'hello-ext', 'index.js'), 'export default {};\n');

  // Seed bound project AlphaProj (with file pending copy) and unbound BetaProj
  mkdirSync(join(repo, 'projects', 'AlphaProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'AlphaProj', 'files', 'AGENTS.md'), '# Alpha rules\n');
  mkdirSync(join(repo, 'projects', 'BetaProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'BetaProj', 'files', 'AGENTS.md'), '# Beta rules\n');
  await runCli(['project', 'bind', 'AlphaProj', alphaDir]);

  // Seed env-profiles.json with one present secret (must NEVER leak) and one missing secret
  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'mail-imap': {
        description: 'Mailbox credentials',
        vars: [
          { key: 'TEST_PRESENT_SECRET', secret: true, required: true },
          { key: 'TEST_MISSING_TOKEN', secret: true, required: true },
        ],
      },
    },
  }));
  await runCli(['env', 'set', 'TEST_PRESENT_SECRET', '--stdin'], {
    secretsFile,
    stdinText: 'super-secret-do-not-leak',
  });

  await runCli(['sync', '--no-apply', '--no-adopt-new']);

  const diagRaw = await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true, secretsFile });
  assert.doesNotMatch(diagRaw, /super-secret-do-not-leak/);
  const diag = JSON.parse(diagRaw);
  assert.equal(diag.ok, false);

  const byId = Object.fromEntries(diag.checks.map(c => [c.id, c]));
  assert.equal(byId['hosts.detected'].status, 'pass');
  assert.match(byId['hosts.detected'].detail, /\bomp\b/);

  assert.equal(byId['hosts.extensions'].status, 'warn');
  assert.match(byId['hosts.extensions'].fix, /agear apply/);

  assert.equal(byId['skills.targets'].status, 'warn');
  assert.match(byId['skills.targets'].fix, /agear config set skillTargets all-detected/);

  assert.equal(byId['skills.hygiene'].status, 'warn');
  assert.match(byId['skills.hygiene'].detail, /untracked-one/);
  assert.match(byId['skills.hygiene'].detail, /messy-folder/);
  assert.match(byId['skills.hygiene'].detail, /adopted on next sync/);
  assert.match(byId['skills.hygiene'].fix, /agear sync/);

  assert.equal(byId['skills.projection'].status, 'fail');
  assert.match(byId['skills.projection'].detail, /conflict-skill/);
  assert.match(byId['skills.projection'].fix, /agear apply --dry-run/);

  assert.equal(byId['projects.bound'].status, 'warn');
  assert.match(byId['projects.bound'].fix, /agear apply/);

  assert.equal(byId['projects.unbound'].status, 'warn');
  assert.match(byId['projects.unbound'].detail, /BetaProj/);
  assert.match(byId['projects.unbound'].fix, /agear project bind BetaProj/);

  assert.equal(byId['env.credentials'].status, 'warn');
  assert.match(byId['env.credentials'].detail, /mail-imap/);
  assert.match(byId['env.credentials'].detail, /TEST_MISSING_TOKEN/);
  assert.match(byId['env.credentials'].fix, /agear env setup mail-imap/);

  // Human-readable text also surfaces Remediation commands without leaking secrets
  const diagText = await runCli(['doctor', '--no-fetch'], { noExitCode: true, secretsFile });
  assert.doesNotMatch(diagText, /super-secret-do-not-leak/);
  assert.match(diagText, /Remediation/);
  assert.match(diagText, /agear env setup mail-imap/);
  assert.match(diagText, /agear config set skillTargets all-detected/);

  // Verify missing bound project dir is a hard fail
  rmSync(alphaDir, { recursive: true, force: true });
  const missingProjDiag = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true, secretsFile }));
  const projCheck = missingProjDiag.checks.find(c => c.id === 'projects.bound');
  assert.equal(projCheck.status, 'fail');
  assert.match(projCheck.detail, /AlphaProj/);

  // Fix everything and verify doctor reports all green
  mkdirSync(alphaDir, { recursive: true });
  rmSync(join(home, '.agents', 'skills', 'conflict-skill'), { recursive: true, force: true });
  rmSync(join(home, '.agents', 'skills', 'messy-folder'), { recursive: true, force: true });
  rmSync(join(home, '.agents', 'skills', 'dangling-link'), { force: true });
  await runCli(['config', 'set', 'skillTargets', 'all-detected']);
  await runCli(['import', 'skills', '--link']);
  await runCli(['project', 'bind', 'BetaProj', betaDir]);
  await runCli(['env', 'set', 'TEST_MISSING_TOKEN', '--stdin'], {
    secretsFile,
    stdinText: 'another-secret-never-printed',
  });
  await runCli(['sync']);

  const cleanRaw = await runCli(['doctor', '--json'], { noExitCode: true, secretsFile });
  assert.doesNotMatch(cleanRaw, /another-secret-never-printed/);
  const cleanDiag = JSON.parse(cleanRaw);
  assert.equal(cleanDiag.ok, true);
  assert.equal(cleanDiag.summary.fail, 0);
  assert.equal(cleanDiag.summary.warn, 0);
});

test('agear self-update (npm mode) compares semver, handles --check, upgrades via npm install -g, and handles E404', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-self-update-npm-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const installRoot = join(root, 'npm-global-agear');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'package.json'), JSON.stringify({ name: 'agear', version: '2.0.2' }));

  // 1. Already up to date (semver: 2.0.2 > 2.0.1 is NOT triggered, 2.0.2 == 2.0.2, 2.0.1 > 2.0.2-rc.1)
  const upToDateCalls = [];
  const upToDateOut = await runCli(['self-update', '--check'], {
    installRoot,
    runner: (cmd, args) => {
      upToDateCalls.push({ cmd, args });
      if (cmd === 'npm' && args[0] === 'view') {
        return { status: 0, stdout: '2.0.2\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    },
  });
  assert.match(upToDateOut, /agear v2\.0\.2 is already up to date/);
  assert.deepEqual(upToDateCalls, [{ cmd: 'npm', args: ['view', 'agear', 'version'] }]);

  // 2. Semver check: 2.0.10 > 2.0.2 (string comparison would fail here!), --check previews without install
  const checkCalls = [];
  const checkOut = await runCli(['self-update', '--check'], {
    installRoot,
    runner: (cmd, args) => {
      checkCalls.push({ cmd, args });
      return { status: 0, stdout: '2.0.10\n', stderr: '' };
    },
  });
  assert.match(checkOut, /v2\.0\.2 → v2\.0\.10/);
  assert.match(checkOut, /agear self-update/);
  assert.equal(checkCalls.length, 1);

  // 3. Full upgrade runs npm install -g agear@latest, emits progress, and supports --json
  const upgradeCalls = [];
  const progressMsgs = [];
  const upgradeOut = await runCli(['self-update'], {
    installRoot,
    onProgress: msg => progressMsgs.push(msg),
    runner: (cmd, args) => {
      upgradeCalls.push({ cmd, args });
      if (cmd === 'npm' && args[0] === 'view') {
        return { status: 0, stdout: '2.0.10\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'install') {
        return { status: 0, stdout: 'added 1 package\n', stderr: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    },
  });
  assert.match(upgradeOut, /Updated agear: v2\.0\.2 → v2\.0\.10/);
  assert.deepEqual(upgradeCalls, [
    { cmd: 'npm', args: ['view', 'agear', 'version'] },
    { cmd: 'npm', args: ['install', '-g', 'agear@latest'] },
  ]);
  assert.ok(progressMsgs.length >= 2, 'expected spinner progress updates');

  const jsonOut = JSON.parse(await runCli(['self-update', '--check', '--json'], {
    installRoot,
    currentVersion: '2.0.2',
    runner: () => ({ status: 0, stdout: '2.1.0\n', stderr: '' }),
  }));
  assert.equal(jsonOut.schema_version, 1);
  assert.equal(jsonOut.mode, 'npm');
  assert.equal(jsonOut.status, 'update-available');
  assert.equal(jsonOut.currentVersion, '2.0.2');
  assert.equal(jsonOut.latestVersion, '2.1.0');

  // 4. E404 / unpublished package surfaces clear guidance
  await assert.rejects(
    () => runCli(['self-update'], {
      installRoot,
      runner: () => ({ status: 1, stdout: '', stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/agear\n' }),
    }),
    /E404|not published/i,
  );
});

test('agear self-update (git checkout mode) checks commits behind, guards dirty tree, pulls ff-only, reinstalls globally, and detects worktree .git file', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-self-update-git-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const checkout = join(root, 'checkout');
  spawnSync(REAL_GIT, ['init', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['clone', bare, seed], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.name', 'release'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'config', 'user.email', 'release@local'], { stdio: 'ignore' });
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'agear', version: '2.0.0' }, null, 2));
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'v2.0.0'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });

  spawnSync(REAL_GIT, ['clone', bare, checkout], { stdio: 'ignore' });
  const oldSha = spawnSync(REAL_GIT, ['-C', checkout, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

  // Hybrid runner: execute real git in checkout, intercept npm install -g
  const npmCalls = [];
  const hybridRunner = (cmd, args, spawnOpts = {}) => {
    if (cmd === 'npm') {
      npmCalls.push({ cmd, args });
      return { status: 0, stdout: 'installed\n', stderr: '' };
    }
    const res = spawnSync(REAL_GIT, args, {
      cwd: spawnOpts.cwd,
      encoding: 'utf8',
      env: spawnOpts.env ?? process.env,
    });
    return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  };

  // 1. Up to date
  const upToDate = await runCli(['self-update', '--check'], {
    installRoot: checkout,
    runner: hybridRunner,
  });
  assert.match(upToDate, /agear v2\.0\.0 \(git checkout\) is already up to date/);
  assert.equal(npmCalls.length, 0);

  // 2. Push new commit bumping version to 2.1.0 on remote
  writeFileSync(join(seed, 'package.json'), JSON.stringify({ name: 'agear', version: '2.1.0' }, null, 2));
  spawnSync(REAL_GIT, ['-C', seed, 'add', '-A'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'commit', '-m', 'v2.1.0'], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', seed, 'push', 'origin', 'main'], { stdio: 'ignore' });
  const newSha = spawnSync(REAL_GIT, ['-C', seed, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

  // --check reports behind count and oldSha -> newSha without pulling
  const checkOut = await runCli(['self-update', '--check'], {
    installRoot: checkout,
    runner: hybridRunner,
  });
  assert.match(checkOut, /1 commit\(s\) behind/);
  assert.match(checkOut, new RegExp(`${oldSha}.*→.*${newSha}`));
  assert.match(checkOut, /agear self-update/);
  assert.equal(JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version, '2.0.0');
  assert.equal(npmCalls.length, 0);

  // 3. Dirty working tree blocks self-update cleanly
  writeFileSync(join(checkout, 'dirty.txt'), 'uncommitted\n');
  await assert.rejects(
    () => runCli(['self-update'], { installRoot: checkout, runner: hybridRunner }),
    /uncommitted changes/i,
  );
  rmSync(join(checkout, 'dirty.txt'));

  // 4. Clean checkout pulls fast-forward, runs npm install -g <checkout>, and reports transitions
  const progressSteps = [];
  const updateOut = await runCli(['self-update'], {
    installRoot: checkout,
    onProgress: msg => progressSteps.push(msg),
    runner: hybridRunner,
  });
  assert.match(updateOut, /v2\.0\.0 → v2\.1\.0/);
  assert.match(updateOut, new RegExp(`${oldSha} → ${newSha}`));
  assert.equal(JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).version, '2.1.0');
  assert.deepEqual(npmCalls, [{ cmd: 'npm', args: ['install', '-g', checkout] }]);
  assert.ok(progressSteps.length >= 2);

  // 5. Linked worktree (.git is a file, not a directory) is also recognized as git-checkout mode
  const worktreeDir = join(root, 'wt-checkout');
  spawnSync(REAL_GIT, ['-C', checkout, 'worktree', 'add', '-b', 'wt-branch', worktreeDir], { stdio: 'ignore' });
  const wtJson = JSON.parse(await runCli(['self-update', '--check', '--json'], {
    installRoot: worktreeDir,
    runner: (cmd, args, spawnOpts = {}) => {
      if (cmd === 'git' && args[0] === 'fetch') {
        return { status: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return { status: 1, stdout: '', stderr: 'no upstream' };
      }
      if (cmd === 'git' && args[0] === 'rev-parse' && args[2] === 'origin/wt-branch') {
        return { status: 0, stdout: `${newSha}\n`, stderr: '' };
      }
      if (cmd === 'git' && args[0] === 'rev-list') {
        return { status: 0, stdout: '0\n', stderr: '' };
      }
      return hybridRunner(cmd, args, spawnOpts);
    },
  }));
  assert.equal(wtJson.mode, 'git');
  assert.equal(wtJson.status, 'up-to-date');

  // 6. Default runner (no opts.runner) uses runGitAsync with gh credential helper for HTTPS GitHub remotes
  const httpsUrl = 'https://github.com/progressive-2026/agear.git';
  const ghClone = join(root, 'gh-checkout');
  spawnSync(REAL_GIT, ['clone', bare, ghClone], { stdio: 'ignore' });
  spawnSync(REAL_GIT, ['-C', ghClone, 'remote', 'set-url', 'origin', httpsUrl], { stdio: 'ignore' });
  const gitLog = join(root, 'self-update-git.log');
  const fakeGh = createFakeGh(join(root, 'gh-bin'), { authenticated: true });
  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    remoteMap: { [httpsUrl]: bare },
    requireAuthFor: [httpsUrl],
    logFile: gitLog,
  });

  const ghSelfOut = await runCli(['self-update', '--check'], {
    installRoot: ghClone,
    env: {
      ...process.env,
      AGEAR_GH_BIN: fakeGh,
      AGEAR_GIT_BIN: fakeGit,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
    },
  });
  assert.match(ghSelfOut, /is already up to date/);
  const ghGitCalls = readJsonLines(gitLog);
  const fetchCall = ghGitCalls.find(c => c.argv.includes('fetch'));
  assert.ok(fetchCall, 'expected git fetch invocation');
  assert.equal(fetchCall.argv[0], '-c');
  assert.equal(fetchCall.argv[1], `credential.helper=${formatGhCredentialHelper(fakeGh)}`);
});

test('agear doctor flags host extension conflicts, bound project local-modified/conflict, and unresolved merge conflicts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-edges-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  const projDir = join(root, 'proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(projDir, { recursive: true });

  const ompBin = join(binDir, 'omp');
  writeFileSync(ompBin, '#!/usr/bin/env node\nprocess.exit(0);\n');
  chmodSync(ompBin, 0o755);

  withIsolatedEnv(t, baseMachineEnv(home, { OMP_BIN: ompBin }));
  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Seed OMP agent-dir extension conflict
  mkdirSync(join(repo, 'extensions', 'omp', 'bad-ext'), { recursive: true });
  writeFileSync(join(repo, 'extensions', 'omp', 'bad-ext', 'package.json'), JSON.stringify({ name: 'bad-ext', version: '1.0.0' }));
  mkdirSync(join(home, '.omp', 'agent', 'extensions', 'bad-ext'), { recursive: true });

  // Seed bound project with initial sync, then local-modified edit
  mkdirSync(join(repo, 'projects', 'App', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'App', 'files', 'AGENTS.md'), '# v1\n');
  await runCli(['project', 'bind', 'App', projDir]);
  await runCli(['apply']);

  writeFileSync(join(projDir, 'AGENTS.md'), '# local edit\n');
  const modDiag = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  assert.equal(modDiag.ok, false); // host extension conflict is fail
  assert.equal(modDiag.checks.find(c => c.id === 'hosts.extensions')?.status, 'fail');
  assert.match(modDiag.checks.find(c => c.id === 'hosts.extensions')?.fix, /agear apply --dry-run/);
  assert.equal(modDiag.checks.find(c => c.id === 'projects.bound')?.status, 'warn');
  assert.match(modDiag.checks.find(c => c.id === 'projects.bound')?.fix, /agear sync/);

  // Simulate merge-in-progress state
  writeFileSync(join(repo, '.git', 'MERGE_HEAD'), '0000000000000000000000000000000000000000\n');
  const mergeDiag = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  assert.equal(mergeDiag.ok, false);
  const mergeCheck = mergeDiag.checks.find(c => c.id === 'workspace.merge');
  assert.equal(mergeCheck.status, 'fail');
  assert.match(mergeCheck.fix, /agear sync --continue/);
});

test('agear doctor recommends Git credentials or SSH instead of gh auth login for non-GitHub HTTPS auth failures', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-nongh-auth-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const gitlabUrl = 'https://gitlab.com/team/agear-sync.git';
  const sshUrl = 'git@gitlab.com:team/agear-sync.git';

  const fakeGit = createFakeGit(join(root, 'git-bin'), {
    failWith: {
      [gitlabUrl]: {
        status: 128,
        stderr: `fatal: Authentication failed for '${gitlabUrl}'\n`,
      },
      [sshUrl]: {
        status: 128,
        stderr: 'git@gitlab.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n',
      },
    },
  });

  const env = baseMachineEnv(home, {
    AGEAR_GH_BIN: '/nonexistent/gh',
    AGEAR_GIT_BIN: fakeGit,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
  });
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  spawnSync(REAL_GIT, ['-C', repo, 'remote', 'add', 'origin', gitlabUrl], { stdio: 'ignore' });

  const gitlabDiag = JSON.parse(await runCli(['doctor', '--json'], { noExitCode: true }));
  assert.equal(gitlabDiag.ok, false);
  const remoteCheck = gitlabDiag.checks.find(c => c.id === 'workspace.remote');
  assert.equal(remoteCheck.status, 'fail');
  assert.doesNotMatch(remoteCheck.fix, /gh auth login/i);
  assert.match(remoteCheck.fix, /credentials?/i);
  assert.match(remoteCheck.fix, /SSH|agear config set remote/i);

  const gitlabText = await runCli(['doctor'], { noExitCode: true });
  assert.doesNotMatch(gitlabText, /gh auth login/i);
  assert.match(gitlabText, /credentials?/i);

  // SSH remote continues to recommend checking SSH keys
  spawnSync(REAL_GIT, ['-C', repo, 'remote', 'set-url', 'origin', sshUrl], { stdio: 'ignore' });
  const sshDiag = JSON.parse(await runCli(['doctor', '--json'], { noExitCode: true }));
  const sshCheck = sshDiag.checks.find(c => c.id === 'workspace.remote');
  assert.equal(sshCheck.status, 'fail');
  assert.doesNotMatch(sshCheck.fix, /gh auth login/i);
  assert.match(sshCheck.fix, /SSH key/i);
});

test('agear doctor reports all applicable bound-project issues across mixed severities while keeping highest status', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-doctor-multi-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const alphaDir = join(root, 'alpha-local');
  const betaDir = join(root, 'beta-local');
  const gammaDir = join(root, 'gamma-local');
  const deltaDir = join(root, 'delta-local');
  mkdirSync(home, { recursive: true });
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  mkdirSync(gammaDir, { recursive: true });
  mkdirSync(deltaDir, { recursive: true });

  withIsolatedEnv(t, baseMachineEnv(home));
  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  mkdirSync(join(repo, 'projects', 'AlphaProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'AlphaProj', 'files', 'AGENTS.md'), '# Alpha\n');
  mkdirSync(join(repo, 'projects', 'BetaProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'BetaProj', 'files', 'AGENTS.md'), '# Beta v1\n');

  await runCli(['project', 'bind', 'AlphaProj', alphaDir]);
  await runCli(['project', 'bind', 'BetaProj', betaDir]);
  await runCli(['apply']);

  // Create mixed fail + warn issues across four bound projects:
  // 1) AlphaProj: missing local dir (fail)
  rmSync(alphaDir, { recursive: true, force: true });
  // 2) BetaProj: local-modified edit (warn)
  writeFileSync(join(betaDir, 'AGENTS.md'), '# Beta local edit\n');
  // 3) GammaProj: pending copy (warn)
  mkdirSync(join(repo, 'projects', 'GammaProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'GammaProj', 'files', 'AGENTS.md'), '# Gamma\n');
  await runCli(['project', 'bind', 'GammaProj', gammaDir]);
  // 4) DeltaProj: bound locally but missing in repo (warn)
  await runCli(['project', 'bind', 'DeltaProj', deltaDir]);

  const diag = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  assert.equal(diag.ok, false);
  const projCheck = diag.checks.find(c => c.id === 'projects.bound');
  assert.equal(projCheck.status, 'fail');
  assert.match(projCheck.detail, /AlphaProj/);
  assert.match(projCheck.detail, /BetaProj\/AGENTS\.md/);
  assert.match(projCheck.detail, /GammaProj\/AGENTS\.md/);
  assert.match(projCheck.detail, /DeltaProj/);
  assert.match(projCheck.fix, /agear project bind AlphaProj/);
  assert.match(projCheck.fix, /agear sync/);
  assert.match(projCheck.fix, /agear apply/);
  assert.match(projCheck.fix, /agear project unbind DeltaProj/);

  // Also verify unmanaged-conflict (fail) + local-modified (warn) both surface together
  mkdirSync(alphaDir, { recursive: true });
  writeFileSync(join(repo, 'projects', 'AlphaProj', 'files', 'AGENTS.md'), '# Alpha repo edit\n');
  writeFileSync(join(alphaDir, 'AGENTS.md'), '# Alpha conflicting local edit\n');
  const conflictDiag = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  const conflictProjCheck = conflictDiag.checks.find(c => c.id === 'projects.bound');
  assert.equal(conflictProjCheck.status, 'fail');
  assert.match(conflictProjCheck.detail, /AlphaProj\/AGENTS\.md/);
  assert.match(conflictProjCheck.detail, /BetaProj\/AGENTS\.md/);
  assert.match(conflictProjCheck.fix, /agear apply --dry-run/);
  assert.match(conflictProjCheck.fix, /agear sync/);
});

test('self-update resolves Windows npm.cmd shims via PATHEXT/AGEAR_NPM_BIN and prepares cmd.exe spawn cleanly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-npm-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const binDir = join(root, 'npm bin with spaces');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'npm'), '#!/bin/sh\necho posix\n', 'utf8');
  const npmCmd = join(binDir, 'npm.cmd');
  writeFileSync(npmCmd, '@echo off\r\nif "%~1"=="view" echo 0.1.5\r\nexit /b 0\r\n', 'utf8');

  // 1. Prefers npm.cmd over extensionless POSIX npm shim on win32
  const winEnv = { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.equal(resolveNpmBinPath({ env: winEnv, platform: 'win32' }), npmCmd);

  // 2. Honors PATHEXT priority (.EXE before .CMD)
  const exeDir = join(root, 'exe-first');
  mkdirSync(exeDir, { recursive: true });
  const npmExe = join(exeDir, 'npm.exe');
  writeFileSync(npmExe, 'stub', 'utf8');
  writeFileSync(join(exeDir, 'npm.cmd'), '@echo off\r\n', 'utf8');
  assert.equal(
    resolveNpmBinPath({ env: { PATH: exeDir, PATHEXT: '.EXE;.CMD' }, platform: 'win32' }),
    npmExe,
  );
  const exeSpec = prepareNpmSpawn(['view', '@salveandtango/agear', 'version'], {
    env: { PATH: exeDir, PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
  });
  assert.equal(exeSpec.isCmdShim, false);
  assert.equal(exeSpec.command, npmExe);
  assert.deepEqual(exeSpec.options, {});

  // 3. Honors AGEAR_NPM_BIN (explicit .cmd path and extensionless path where .cmd exists)
  const customDir = join(root, 'custom bin');
  mkdirSync(customDir, { recursive: true });
  const customCmd = join(customDir, 'my-npm.cmd');
  writeFileSync(customCmd, '@echo off\r\n', 'utf8');
  assert.equal(
    resolveNpmBinPath({ env: { AGEAR_NPM_BIN: customCmd, PATH: '' }, platform: 'win32' }),
    customCmd,
  );
  assert.equal(
    resolveNpmBinPath({ env: { AGEAR_NPM_BIN: join(customDir, 'my-npm'), PATH: '' }, platform: 'win32' }),
    customCmd,
  );

  // 4. Falls back to npm.cmd when bare npm is absent from PATH on win32
  assert.equal(
    resolveNpmBinPath({ env: { PATH: join(root, 'empty-path'), PATHEXT: '.CMD' }, platform: 'win32' }),
    'npm.cmd',
  );

  // 5. prepareNpmSpawn wraps .cmd via cmd.exe /d /s /c with windowsVerbatimArguments
  const cmdSpec = prepareNpmSpawn(['view', '@salveandtango/agear', 'version'], {
    env: { ...winEnv, ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    platform: 'win32',
  });
  assert.equal(cmdSpec.isCmdShim, true);
  assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdSpec.args[0], '/d');
  assert.equal(cmdSpec.args[1], '/s');
  assert.equal(cmdSpec.args[2], '/v:off');
  assert.equal(cmdSpec.args[3], '/c');
  assert.ok(cmdSpec.args[4].includes(npmCmd));
  assert.equal(cmdSpec.options.windowsVerbatimArguments, true);

  // 6. POSIX leaves bare npm untouched without cmd.exe
  const posixSpec = prepareNpmSpawn(['view', '@salveandtango/agear', 'version'], {
    env: { PATH: binDir },
    platform: 'linux',
  });
  assert.equal(posixSpec.isCmdShim, false);
  assert.equal(posixSpec.command, 'npm');

  // 7. On live Windows runner, execute runSelfUpdate without opts.runner against real npm.cmd
  if (process.platform === 'win32') {
    const installRoot = join(root, 'npm-install');
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(join(installRoot, 'package.json'), JSON.stringify({ name: '@salveandtango/agear', version: '0.1.5' }));
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    const winLiveEnv = {
      ...process.env,
      [pathKey]: `${binDir};${process.env[pathKey] || ''}`,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
    };
    const res = await runSelfUpdate({
      installRoot,
      check: true,
      json: true,
      env: winLiveEnv,
    });
    assert.equal(res.mode, 'npm');
    assert.equal(res.status, 'up-to-date');
    assert.equal(res.latestVersion, '0.1.5');
  }
});
