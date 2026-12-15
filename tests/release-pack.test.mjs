import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { scanFilesForSecrets } from '../src/core/safety.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('package.json and LICENSE satisfy public MIT npmjs release metadata', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'agear');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=24.0.0');
  assert.equal(typeof pkg.description, 'string');
  assert.ok(pkg.description.length > 10);
  assert.match(pkg.description, /Agent Skills/i);
  assert.deepEqual(pkg.bin, {
    agear: './bin/agear.mjs',
    'agent-sync': './bin/agear.mjs',
  });
  assert.ok(Array.isArray(pkg.keywords));
  for (const kw of ['ai', 'agent', 'skills', 'sync', 'dotfiles', 'claude-code', 'codex', 'opencode', 'omp', 'cli']) {
    assert.ok(pkg.keywords.includes(kw), `missing keyword: ${kw}`);
  }
  assert.deepEqual(pkg.files, ['bin/', 'src/', 'README.md', 'LICENSE']);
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

  // Leads with npm install -g agear and npx agear quick start
  const npmInstallIdx = readme.indexOf('npm install -g agear');
  const npxIdx = readme.indexOf('npx agear');
  assert.ok(npmInstallIdx > 0, 'README must include `npm install -g agear`');
  assert.ok(npxIdx > 0, 'README must include `npx agear`');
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
  const packRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8' });
  const packInfo = JSON.parse(packRaw);
  assert.equal(Array.isArray(packInfo), true);
  assert.equal(packInfo.length, 1);

  const packedPaths = packInfo[0].files.map(f => f.path);
  assert.ok(packedPaths.includes('package.json'));
  assert.ok(packedPaths.includes('README.md'));
  assert.ok(packedPaths.includes('LICENSE'));
  assert.ok(packedPaths.includes('bin/agear.mjs'));
  assert.ok(packedPaths.includes('src/cli.mjs'));

  const allowedPattern = /^(?:package\.json|README\.md|LICENSE|bin\/agear\.mjs|src\/.+\.mjs)$/;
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

  for (const relPath of packedPaths) {
    const text = readFileSync(join(ROOT, relPath), 'utf8');
    assert.doesNotMatch(text, /\/(?:Users|home)\//, `personal path leaked in ${relPath}`);
    assert.doesNotMatch(text, /progressive-2026\/agent-sync\/contents\/install\.sh/i, `private bootstrap URL leaked in ${relPath}`);
    assert.doesNotMatch(text, /gh api\s+repos\/progressive-2026/i, `private gh api bootstrap leaked in ${relPath}`);
  }
});

test('packed agear tarball runs --version, --help, and agent-sync alias standalone without repo/test files', t => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'agear-pack-smoke-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const packRaw = execFileSync('npm', ['pack', '--pack-destination', tmp, '--json'], { cwd: ROOT, encoding: 'utf8' });
  const packInfo = JSON.parse(packRaw);
  const tgzPath = join(tmp, packInfo[0].filename);
  assert.equal(existsSync(tgzPath), true);

  const extractDir = join(tmp, 'extract');
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir]);

  const packedRoot = join(extractDir, 'package');
  assert.equal(existsSync(join(packedRoot, 'package.json')), true);
  assert.equal(existsSync(join(packedRoot, 'README.md')), true);
  assert.equal(existsSync(join(packedRoot, 'LICENSE')), true);
  assert.equal(existsSync(join(packedRoot, 'bin', 'agear.mjs')), true);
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

  const aliasDir = join(tmp, 'bin-alias');
  mkdirSync(aliasDir, { recursive: true });
  const aliasBin = join(aliasDir, 'agent-sync');
  symlinkSync(join(packedRoot, 'bin', 'agear.mjs'), aliasBin);
  const aliasRes = spawnSync(aliasBin, ['--version'], {
    cwd: packedRoot,
    env,
    encoding: 'utf8',
  });
  assert.equal(aliasRes.status, 0, aliasRes.stderr);
  assert.equal(aliasRes.stdout.trim(), `agear ${pkg.version}`);
});
