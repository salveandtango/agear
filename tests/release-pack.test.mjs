import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareCommandSpawn } from '../src/core/exec.mjs';
import { scanFilesForSecrets } from '../src/core/safety.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runNpmSync(args, { cwd = ROOT } = {}) {
  const spec = prepareCommandSpawn('npm', args, { fallbackWinExt: '.cmd' });
  const res = spawnSync(spec.command, spec.args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...spec.options,
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, res.stderr || res.stdout || `npm ${args.join(' ')} failed (${res.status})`);
  return res.stdout;
}

test('package.json and LICENSE satisfy public MIT npmjs release metadata', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@salveandtango/agear');
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=20.0.0');
  assert.equal(pkg.repository?.url, 'git+https://github.com/salveandtango/agear.git');
  assert.equal(pkg.homepage, 'https://agear.cc');
  assert.equal(pkg.bugs?.url, 'https://github.com/salveandtango/agear/issues');
  assert.equal(typeof pkg.description, 'string');
  assert.ok(pkg.description.length > 10);
  assert.match(pkg.description, /Agent Skills/i);
  assert.deepEqual(pkg.bin, {
    agear: 'bin/agear.mjs',
  });
  assert.ok(Array.isArray(pkg.keywords));
  for (const kw of ['ai', 'agent', 'skills', 'sync', 'dotfiles', 'claude-code', 'codex', 'opencode', 'omp', 'cli']) {
    assert.ok(pkg.keywords.includes(kw), `missing keyword: ${kw}`);
  }
  assert.deepEqual(pkg.files, ['bin/', 'src/', 'skills/', 'README.md', 'LICENSE']);
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies ?? {}).length, 0);

  const licensePath = join(ROOT, 'LICENSE');
  assert.equal(existsSync(licensePath), true, 'LICENSE file must exist');
  const license = readFileSync(licensePath, 'utf8');
  assert.match(license, /^MIT License/m);
  assert.match(license, /Permission is hereby granted, free of charge/);
  assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('README.md documents public npmjs installation, all CLI commands, and excludes private/personal artifacts', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /^# agear/m);

  // Leads with scoped npm install and npx quick start
  const npmInstallIdx = readme.indexOf('npm install -g @salveandtango/agear');
  const npxIdx = readme.indexOf('npx @salveandtango/agear');
  assert.ok(npmInstallIdx > 0, 'README must include `npm install -g @salveandtango/agear`');
  assert.ok(npxIdx > 0, 'README must include `npx @salveandtango/agear`');
  assert.ok(npmInstallIdx < 1200 && npxIdx < 1200, 'README must lead with npmjs quick start');

  const requiredCommands = [
    'agear init',
    'agear import',
    'agear sync',
    'agear apply',
    'agear add',
    'agear update',
    'agear remove',
    'agear list',
    'agear diff',
    'agear path',
    'agear doctor',
    'agear self-update',
    'agear env',
    'agear config',
    'agear project',
    'agear:allow-secret',
  ];
  for (const cmd of requiredCommands) {
    assert.ok(readme.includes(cmd), `README must document \`${cmd}\``);
  }
  assert.match(readme, /bidirectional|harvest/i, 'README should explain bidirectional bound-project sync');

  // No private bootstrap URLs or personal machine paths
  assert.doesNotMatch(readme, /gh api\s+repos\/progressive-2026/i);
  assert.doesNotMatch(readme, /contents\/install\.sh/i);
  assert.doesNotMatch(readme, /git\+ssh:\/\/git@github\.com\/progressive-2026/i);
  assert.doesNotMatch(readme, /\/(?:Users|home)\/[A-Za-z0-9_.-]+/);
});

test('npm pack --dry-run --json includes only minimal runtime files and zero secrets or personal paths', () => {
  const packRaw = runNpmSync(['pack', '--dry-run', '--json'], { cwd: ROOT });
  const packInfo = JSON.parse(packRaw);
  const packEntry = Array.isArray(packInfo)
    ? (assert.equal(packInfo.length, 1), packInfo[0])
    : (assert.equal(Boolean(packInfo && typeof packInfo === 'object'), true), packInfo.agear ?? Object.values(packInfo)[0]);
  assert.ok(packEntry && Array.isArray(packEntry.files));

  const packedFiles = packEntry.files;
  const packedPaths = packedFiles.map(f => f.path);
  for (const f of packedFiles) {
    const expectedMode = process.platform === 'win32'
      ? 0o644
      : (f.path.startsWith('bin/') ? 0o755 : 0o644);
    assert.equal(f.mode, expectedMode, `packaged file ${f.path} should have mode ${expectedMode.toString(8)}, found ${f.mode?.toString?.(8)}`);
  }
  assert.ok(packedPaths.includes('package.json'));
  assert.ok(packedPaths.includes('README.md'));
  assert.ok(packedPaths.includes('LICENSE'));
  assert.ok(packedPaths.includes('bin/agear.mjs'));
  assert.ok(packedPaths.includes('src/cli.mjs'));
  assert.ok(packedPaths.includes('skills/agear/SKILL.md'));

  const allowedPattern = /^(?:package\.json|README(?:\.zh-CN)?\.md|LICENSE|bin\/agear\.mjs|src\/.+\.mjs|skills\/agear\/SKILL\.md)$/;
  for (const relPath of packedPaths) {
    assert.match(relPath, allowedPattern, `unexpected packaged file: ${relPath}`);
  }

  for (const forbiddenPrefix of ['tests/', 'backups/', 'legacy/', 'docs/', '.scratch/', '.git/', 'node_modules/']) {
    assert.equal(
      packedPaths.some(p => p.startsWith(forbiddenPrefix)),
      false,
      `packaged tarball must exclude ${forbiddenPrefix}`,
    );
  }
  assert.equal(packedPaths.includes('install.sh'), false, 'packaged tarball must exclude install.sh');

  const secretFindings = scanFilesForSecrets(ROOT, packedPaths);
  assert.deepEqual(secretFindings, [], `packaged files must be secret-free: ${JSON.stringify(secretFindings)}`);

  const legacyBrandRe = new RegExp('agent[-_]' + 'sync', 'i');
  for (const relPath of packedPaths) {
    const text = readFileSync(join(ROOT, relPath), 'utf8');
    assert.doesNotMatch(text, /\/(?:Users|home)\//, `personal path leaked in ${relPath}`);
    assert.doesNotMatch(text, /progressive-2026\/(?:agear|agent-sync)\/contents\/install\.sh/i, `private bootstrap URL leaked in ${relPath}`);
    assert.doesNotMatch(text, /gh api\s+repos\/progressive-2026/i, `private gh api bootstrap leaked in ${relPath}`);
    assert.doesNotMatch(text, legacyBrandRe, `legacy brand reference found in ${relPath}`);
  }
});

test('packed agear tarball runs --version, --help, and builtin skill standalone without repo/test files', t => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agear-pack-smoke-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const packRaw = runNpmSync(['pack', '--pack-destination', tmp, '--json'], { cwd: ROOT });
  const packInfo = JSON.parse(packRaw);
  const packEntry = Array.isArray(packInfo)
    ? (assert.equal(packInfo.length, 1), packInfo[0])
    : (assert.equal(Boolean(packInfo && typeof packInfo === 'object'), true), packInfo.agear ?? Object.values(packInfo)[0]);
  assert.ok(packEntry && typeof packEntry.filename === 'string');
  const tgzPath = join(tmp, packEntry.filename);
  assert.equal(existsSync(tgzPath), true);

  const extractDir = join(tmp, 'extract');
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir]);

  const packedRoot = join(extractDir, 'package');
  assert.equal(existsSync(join(packedRoot, 'package.json')), true);
  assert.equal(existsSync(join(packedRoot, 'README.md')), true);
  assert.equal(existsSync(join(packedRoot, 'LICENSE')), true);
  assert.equal(existsSync(join(packedRoot, 'bin', 'agear.mjs')), true);
  assert.equal(existsSync(join(packedRoot, 'skills', 'agear', 'SKILL.md')), true);
  assert.equal(existsSync(join(packedRoot, 'tests')), false);
  assert.equal(existsSync(join(packedRoot, 'install.sh')), false);

  const home = join(tmp, 'home');
  mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    NO_COLOR: '1',
  };
  delete env.FORCE_COLOR;

  const verRes = spawnSync(process.execPath, ['./bin/agear.mjs', '--version'], {
    cwd: packedRoot,
    env,
    encoding: 'utf8',
  });
  assert.equal(verRes.status, 0, verRes.stderr);
  assert.equal(verRes.stdout.trim(), `agear ${pkg.version}`);

  const helpRes = spawnSync(process.execPath, ['./bin/agear.mjs', '--help'], {
    cwd: packedRoot,
    env,
    encoding: 'utf8',
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, new RegExp(`agear ${pkg.version.replace(/\./g, '\\.')}`));
  assert.match(helpRes.stdout, /Usage:/);
  assert.match(helpRes.stdout, /doctor/);
  assert.match(helpRes.stdout, /self-update/);
  assert.doesNotMatch(helpRes.stdout, /agent-sync/);

  const isolatedEnv = {
    ...env,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
  const initRes = spawnSync(process.execPath, ['./bin/agear.mjs', 'init'], {
    cwd: packedRoot,
    env: isolatedEnv,
    encoding: 'utf8',
  });
  assert.equal(initRes.status, 0, initRes.stderr);

  const addBuiltinRes = spawnSync(process.execPath, ['./bin/agear.mjs', 'add', 'agear'], {
    cwd: packedRoot,
    env: isolatedEnv,
    encoding: 'utf8',
  });
  assert.equal(addBuiltinRes.status, 0, addBuiltinRes.stderr);
  assert.equal(
    existsSync(join(home, '.local', 'state', 'agear', 'repo', 'skills', 'agear', 'SKILL.md')),
    true,
    'packed binary should install bundled agear skill into sync repo',
  );
  assert.equal(
    existsSync(join(home, '.agents', 'skills', 'agear', 'SKILL.md')),
    true,
    'packed binary should project bundled agear skill into local skill target',
  );
});
