import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { configDir, stateDir } from '../src/core/config.mjs';
import { ALLOW_MARKER, formatSecretFindings, scanBufferForSecrets } from '../src/core/safety.mjs';
import { runNpmPackSync } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

function baseMachineEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
}

function listFilesRecursive(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('package.json and bin/agear.mjs expose only agear CLI without legacy alias', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@salveandtango/agear');
  assert.deepEqual(pkg.bin, {
    agear: './bin/agear.mjs',
  });

  const binPath = join(ROOT, 'bin', 'agear.mjs');
  assert.equal(existsSync(binPath), true);
  assert.equal(existsSync(join(ROOT, 'bin', 'agent-sync.mjs')), false);
  if (process.platform !== 'win32') {
    const mode = lstatSync(binPath).mode & 0o777;
    assert.notEqual(mode & 0o111, 0, 'bin/agear.mjs must be executable');
  }

  const verRes = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), `agear ${pkg.version}`);

  const errRes = spawnSync(process.execPath, [binPath, 'nonexistent-subcommand'], { encoding: 'utf8' });
  assert.equal(errRes.status, 1);
  assert.match(errRes.stderr, /agear:/);
  assert.match(errRes.stderr, /agear --help/);

  const packRaw = runNpmPackSync(['pack', '--dry-run', '--json'], { cwd: ROOT });
  const packInfo = JSON.parse(packRaw);
  const packEntry = Array.isArray(packInfo)
    ? (assert.equal(packInfo.length, 1), packInfo[0])
    : (assert.equal(Boolean(packInfo && typeof packInfo === 'object'), true), packInfo.agear ?? Object.values(packInfo)[0]);
  assert.ok(packEntry && Array.isArray(packEntry.files));
  const files = packEntry.files.map(f => f.path);
  assert.equal(files.includes('bin/agear.mjs'), true);
  assert.equal(files.includes('bin/agent-sync.mjs'), false);
});

test('configDir and stateDir always resolve to agear XDG directories', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-xdg-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const legacyCfg = join(home, '.config', 'agent-sync');
  const legacyState = join(home, '.local', 'state', 'agent-sync');
  mkdirSync(legacyCfg, { recursive: true });
  mkdirSync(legacyState, { recursive: true });
  writeFileSync(join(legacyCfg, 'v2-config.json'), JSON.stringify({ version: 2 }));
  writeFileSync(join(legacyCfg, 'secrets.env'), "export OLD='1'\n", { mode: 0o600 });
  writeFileSync(join(legacyState, 'v2-applied.json'), JSON.stringify({ version: 1 }));

  withIsolatedEnv(t, baseMachineEnv(home));

  assert.equal(configDir(), join(home, '.config', 'agear'));
  assert.equal(stateDir(), join(home, '.local', 'state', 'agear'));

  const initOut = await runCli(['init']);
  const expectedRepo = join(home, '.local', 'state', 'agear', 'repo');
  assert.match(initOut, new RegExp(expectedRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(existsSync(join(home, '.config', 'agear', 'v2-config.json')), true);
  assert.equal(existsSync(join(expectedRepo, '.git')), true);

  await runCli(['apply']);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear', 'v2-applied.json')), true);

  await runCli(['env', 'set', 'FRESH_CFG_VAR', '--stdin'], { stdinText: 'hello\n' });
  assert.equal(existsSync(join(home, '.config', 'agear', 'secrets.env')), true);
});

test('v1 agear cloud symlinks are migrated and external project skills.json files are cleaned', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-v1-compat-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const skillsDir = join(home, '.agents', 'skills');
  const cloudTree = join(home, '.local', 'state', 'agear', 'cloud', 'versions', 'skill', 'v1-skill', 'b'.repeat(64), 'tree');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(cloudTree, { recursive: true });
  writeFileSync(join(cloudTree, 'SKILL.md'), '---\nname: v1-skill\n---\n# V1\n');
  symlinkSync(cloudTree, join(skillsDir, 'v1-skill'));

  const projA = join(root, 'proj-a');
  mkdirSync(join(projA, '.agents'), { recursive: true });
  writeFileSync(join(projA, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: '/x/.local/state/agear/repo/projects/proj-a/skills/s' }] }));

  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const agearRepo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(agearRepo, 'skills', 'v1-skill'), { recursive: true });
  writeFileSync(join(agearRepo, 'skills', 'v1-skill', 'SKILL.md'), '---\nname: v1-skill\n---\n# V1\n');
  mkdirSync(join(agearRepo, 'projects', 'proj-a'), { recursive: true });

  await runCli(['project', 'bind', 'proj-a', projA]);

  const applyDry = await runCli(['apply', '--dry-run']);
  assert.match(applyDry, /skill\/v1-skill: migrate-link/);

  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /skill\/v1-skill: migrate-link/);
  assert.equal(readlinkSync(join(skillsDir, 'v1-skill')), join(agearRepo, 'skills', 'v1-skill'));
  assert.equal(existsSync(join(projA, '.agents', 'skills.json')), false);
});

test('AGEAR_* env overrides control repo, skills dir, and secrets file', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-env-overrides-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeAgear = join(root, 'home-agear');
  mkdirSync(homeAgear, { recursive: true });

  const agearRepo = join(root, 'agear-repo');
  const agearSkills = join(root, 'agear-skills');
  const agearSecrets = join(root, 'agear-secrets.env');
  withIsolatedEnv(t, {
    ...baseMachineEnv(homeAgear),
    AGEAR_REPO: agearRepo,
    AGEAR_SKILLS_DIR: agearSkills,
    AGEAR_SECRETS_FILE: agearSecrets,
  });

  await runCli(['init']);
  mkdirSync(join(agearRepo, 'skills', 's2'), { recursive: true });
  writeFileSync(join(agearRepo, 'skills', 's2', 'SKILL.md'), '---\nname: s2\n---\n# S2\n');
  writeFileSync(join(agearRepo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      demo: {
        vars: [
          { key: 'CFG_AGEAR', secret: false, required: true },
          { key: 'API_TOKEN_AGEAR', secret: true, required: true },
        ],
      },
    },
  }));
  await runCli(['apply']);
  assert.equal(readlinkSync(join(agearSkills, 's2')), join(agearRepo, 'skills', 's2'));

  await runCli(['env', 'set', 'CFG_AGEAR', '--stdin'], { stdinText: 'v2\n' });
  assert.equal(existsSync(agearSecrets), true);
  const check = JSON.parse(await runCli(['env', 'check', 'demo', '--json'], { noExitCode: true }));
  assert.equal(check.schema_version, 1);
  assert.equal(check.secretsFile, agearSecrets);
  assert.equal(check.setupCommand, 'agear env setup demo');
  assert.equal(check.items.find(i => i.key === 'CFG_AGEAR').source, 'configured');
});

test('agear:allow-secret suppresses findings and formatSecretFindings suggests agear:allow-secret', () => {
  assert.equal(ALLOW_MARKER, 'agear:allow-secret');
  const buf = Buffer.from([
    'const k1 = "AKIA1234567890ABCDEF"; // agear:allow-secret',
    'const k3 = "AKIA1234567890ABCDEF";',
  ].join('\n'), 'utf8');

  const findings = scanBufferForSecrets('skills/demo/example.js', buf);
  assert.deepEqual(findings, [
    { file: 'skills/demo/example.js', line: 2, rule: 'aws-access-key' },
  ]);
  const msg = formatSecretFindings(findings);
  assert.match(msg, /agear:allow-secret/);
});

test('all CLI help screens, runtime sources, docs, and installer use agear without legacy branding', async t => {
  const helpTargets = [
    ['-h'],
    ['init', '-h'],
    ['import', '-h'],
    ['import', 'skills', '-h'],
    ['import', 'extension', '-h'],
    ['add', '-h'],
    ['update', '-h'],
    ['remove', '-h'],
    ['rm', '-h'],
    ['remove', 'skill', '-h'],
    ['remove', 'extension', '-h'],
    ['eject', '-h'],
    ['unlink', '-h'],
    ['upstream', '-h'],
    ['upstream', 'list', '-h'],
    ['upstream', 'import-lock', '-h'],
    ['upstream', 'remove', '-h'],
    ['list', '-h'],
    ['list', 'skills', '-h'],
    ['list', 'extensions', '-h'],
    ['project', '-h'],
    ['project', 'list', '-h'],
    ['project', 'bind', '-h'],
    ['project', 'unbind', '-h'],
    ['status', '-h'],
    ['diff', '-h'],
    ['path', '-h'],
    ['sync', '-h'],
    ['resolve', '-h'],
    ['apply', '-h'],
    ['remove', 'env', '-h'],
    ['env', '-h'],
    ['env', 'list', '-h'],
    ['env', 'check', '-h'],
    ['env', 'setup', '-h'],
    ['env', 'set', '-h'],
    ['env', 'unset', '-h'],
    ['env', 'remove', '-h'],
    ['run', '-h'],
    ['config', '-h'],
    ['config', 'list', '-h'],
    ['config', 'get', '-h'],
    ['config', 'set', '-h'],
    ['config', 'set', 'skillTargets', '-h'],
    ['config', 'set', 'remote', '-h'],
    ['config', 'set', 'hosts', '-h'],
  ];

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-help-check-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const legacyRe = new RegExp('agent[-_]' + 'sync', 'i');

  for (const argv of helpTargets) {
    const out = await runCli(argv);
    assert.match(out, /agear/, `expected "agear" in help for ${argv.join(' ')}`);
    assert.doesNotMatch(out, legacyRe, `unexpected legacy branding in help for ${argv.join(' ')}`);
  }

  // Also check uninitialized errors/status use agear
  const st = await runCli(['status']);
  assert.match(st, /agear init/);
  assert.doesNotMatch(st, legacyRe);

  await assert.rejects(() => runCli(['apply']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['diff']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['sync']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['list']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['project', 'list']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['upstream', 'list']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['add', 'owner/repo']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['update']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['remove', 'demo']), /Run `agear init` first/);
  await assert.rejects(() => runCli(['import', 'skills']), /Run `agear init` first/);

  // Install script syntax & branding check
  const installSh = readFileSync(join(ROOT, 'install.sh'), 'utf8');
  assert.match(installSh, /AGEAR_CLI_REPO/);
  assert.match(installSh, /AGEAR_CLI_DIR/);
  assert.match(installSh, /salveandtango\/agear/);
  assert.match(installSh, /agear installer/);
  assert.match(installSh, /agear init/);
  const shCheck = spawnSync('sh', ['-n', join(ROOT, 'install.sh')], { encoding: 'utf8' });
  assert.equal(shCheck.status, 0, shCheck.stderr);

  // README branding check
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /^# agear/m);
  assert.match(readme, /agear:allow-secret/);
  assert.match(readme, /agear sync/);
  assert.match(readme, /agear apply/);

  // Runtime sources, docs, and package metadata must be completely free of legacy branding
  const runtimeFiles = [
    join(ROOT, 'package.json'),
    join(ROOT, 'README.md'),
    join(ROOT, 'install.sh'),
    ...listFilesRecursive(join(ROOT, 'bin')),
    ...listFilesRecursive(join(ROOT, 'src')),
    ...listFilesRecursive(join(ROOT, 'skills')),
  ];
  for (const file of runtimeFiles) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), legacyRe, `legacy branding found in ${file}`);
  }
});
