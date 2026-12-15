import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { buildMergePrompt, extractMergedContent } from '../src/ai/resolver.mjs';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { ALLOW_MARKER, formatSecretFindings, scanBufferForSecrets } from '../src/core/safety.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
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

test('package.json and bin/agear.mjs expose agear primary CLI and agent-sync alias', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'agear');
  assert.deepEqual(pkg.bin, {
    agear: './bin/agear.mjs',
    'agent-sync': './bin/agear.mjs',
  });

  const binPath = join(ROOT, 'bin', 'agear.mjs');
  assert.equal(existsSync(binPath), true);
  assert.equal(existsSync(join(ROOT, 'bin', 'agent-sync.mjs')), false);
  const mode = lstatSync(binPath).mode & 0o777;
  assert.notEqual(mode & 0o111, 0, 'bin/agear.mjs must be executable');

  const verRes = spawnSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), `agear ${pkg.version}`);

  const aliasRoot = realpathSync(mkdtempSync(join(tmpdir(), 'agear-alias-bin-')));
  try {
    const aliasPath = join(aliasRoot, 'agent-sync');
    symlinkSync(binPath, aliasPath);
    const aliasRes = spawnSync(aliasPath, ['--version'], { encoding: 'utf8' });
    assert.equal(aliasRes.status, 0);
    assert.equal(aliasRes.stdout.trim(), `agear ${pkg.version}`);
  } finally {
    rmSync(aliasRoot, { recursive: true, force: true });
  }

  const errRes = spawnSync(process.execPath, [binPath, 'nonexistent-subcommand'], { encoding: 'utf8' });
  assert.equal(errRes.status, 1);
  assert.match(errRes.stderr, /agear:/);
  assert.match(errRes.stderr, /agear --help/);

  const packRaw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: ROOT, encoding: 'utf8' });
  const packInfo = JSON.parse(packRaw);
  const files = packInfo[0].files.map(f => f.path);
  assert.equal(files.includes('bin/agear.mjs'), true);
  assert.equal(files.includes('bin/agent-sync.mjs'), false);
});

test('fresh machine uses agear XDG config, state, and secrets directories even if empty legacy dirs exist', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-fresh-xdg-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  // Empty legacy directories without config/state/secrets markers must NOT hijack fresh agear setup
  mkdirSync(join(home, '.config', 'agent-sync'), { recursive: true });
  mkdirSync(join(home, '.local', 'state', 'agent-sync'), { recursive: true });

  withIsolatedEnv(t, baseMachineEnv(home));

  const initOut = await runCli(['init']);
  const expectedRepo = join(home, '.local', 'state', 'agear', 'repo');
  assert.match(initOut, new RegExp(expectedRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(existsSync(join(home, '.config', 'agear', 'v2-config.json')), true);
  assert.equal(existsSync(join(expectedRepo, '.git')), true);

  await runCli(['apply']);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear', 'v2-applied.json')), true);

  await runCli(['env', 'set', 'FRESH_CFG_VAR', 'hello']);
  assert.equal(existsSync(join(home, '.config', 'agear', 'secrets.env')), true);
  assert.equal(existsSync(join(home, '.config', 'agent-sync', 'secrets.env')), false);
});

test('existing machine with legacy agent-sync config, state, secrets, and v1 cloud links is reused seamlessly', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-legacy-xdg-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const legacyCfgDir = join(home, '.config', 'agent-sync');
  const legacyStateDir = join(home, '.local', 'state', 'agent-sync');
  const legacyRepo = join(legacyStateDir, 'repo');
  mkdirSync(legacyCfgDir, { recursive: true });
  mkdirSync(join(legacyRepo, 'skills', 'legacy-synced'), { recursive: true });
  writeFileSync(join(legacyRepo, 'skills', 'legacy-synced', 'SKILL.md'), '---\nname: legacy-synced\n---\n# Synced\n');
  runGit(['init', '-b', 'main', legacyRepo]);
  runGit(['config', 'user.name', 'tester'], { cwd: legacyRepo });
  runGit(['config', 'user.email', 'tester@local'], { cwd: legacyRepo });
  runGit(['add', '-A'], { cwd: legacyRepo });
  runGit(['commit', '-m', 'init'], { cwd: legacyRepo });

  writeFileSync(join(legacyCfgDir, 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath: legacyRepo,
    remote: 'origin',
    branch: 'main',
    hosts: 'auto',
    skillTargets: null,
    projects: {},
    ai: { provider: 'auto', model: null, command: null },
  }, null, 2));
  writeFileSync(join(legacyCfgDir, 'secrets.env'), "export LEGACY_TOKEN='tok-123'\n", { mode: 0o600 });
  writeFileSync(join(legacyStateDir, 'v2-applied.json'), JSON.stringify({ version: 1, skills: {}, extensions: {}, projects: {} }));

  withIsolatedEnv(t, baseMachineEnv(home));

  const cfgList = await runCli(['config', 'list']);
  assert.match(cfgList, new RegExp(`repo: ${legacyRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /skill\/legacy-synced: link/);
  assert.equal(readlinkSync(join(home, '.agents', 'skills', 'legacy-synced')), join(legacyRepo, 'skills', 'legacy-synced'));

  await runCli(['env', 'set', 'EXTRA_CFG', 'ok']);
  assert.match(readFileSync(join(legacyCfgDir, 'secrets.env'), 'utf8'), /LEGACY_TOKEN/);
  assert.match(readFileSync(join(legacyCfgDir, 'secrets.env'), 'utf8'), /EXTRA_CFG/);

  // Must not split into ~/.config/agear or ~/.local/state/agear
  assert.equal(existsSync(join(home, '.config', 'agear')), false);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear')), false);
});

test('secrets-only and ledger-only legacy agent-sync markers are detected automatically', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-partial-legacy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const legacyCfgDir = join(home, '.config', 'agent-sync');
  const legacyStateDir = join(home, '.local', 'state', 'agent-sync');
  mkdirSync(legacyCfgDir, { recursive: true });
  mkdirSync(legacyStateDir, { recursive: true });

  // Only secrets.env in legacy config, and only v2-applied.json in legacy state
  writeFileSync(join(legacyCfgDir, 'secrets.env'), "export EXIST_KEY='val'\n", { mode: 0o600 });
  writeFileSync(join(legacyStateDir, 'v2-applied.json'), JSON.stringify({ version: 1, skills: {}, extensions: {}, projects: {} }));

  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  assert.equal(existsSync(join(legacyCfgDir, 'v2-config.json')), true);
  assert.equal(existsSync(join(legacyStateDir, 'repo', '.git')), true);
  assert.equal(existsSync(join(home, '.config', 'agear')), false);
  assert.equal(existsSync(join(home, '.local', 'state', 'agear')), false);
});

test('v1 agent-sync cloud symlinks are still migrated when stateDir is agear, and both project skills.json paths are cleaned', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-v1-compat-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const skillsDir = join(home, '.agents', 'skills');
  const cloudTree = join(home, '.local', 'state', 'agent-sync', 'cloud', 'versions', 'skill', 'v1-skill', 'b'.repeat(64), 'tree');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(cloudTree, { recursive: true });
  writeFileSync(join(cloudTree, 'SKILL.md'), '---\nname: v1-skill\n---\n# V1\n');
  symlinkSync(cloudTree, join(skillsDir, 'v1-skill'));

  const projA = join(root, 'proj-a');
  const projB = join(root, 'proj-b');
  mkdirSync(join(projA, '.agents'), { recursive: true });
  mkdirSync(join(projB, '.agents'), { recursive: true });
  writeFileSync(join(projA, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: '/x/.local/state/agent-sync/repo/projects/proj-a/skills/s' }] }));
  writeFileSync(join(projB, '.agents', 'skills.json'), JSON.stringify({ entries: [{ path: '/x/.local/state/agear/repo/projects/proj-b/skills/s' }] }));

  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const agearRepo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(agearRepo, 'skills', 'v1-skill'), { recursive: true });
  writeFileSync(join(agearRepo, 'skills', 'v1-skill', 'SKILL.md'), '---\nname: v1-skill\n---\n# V1\n');
  mkdirSync(join(agearRepo, 'projects', 'proj-a'), { recursive: true });
  mkdirSync(join(agearRepo, 'projects', 'proj-b'), { recursive: true });

  await runCli(['project', 'bind', 'proj-a', projA]);
  await runCli(['project', 'bind', 'proj-b', projB]);

  const applyDry = await runCli(['apply', '--dry-run']);
  assert.match(applyDry, /skill\/v1-skill: skipped-legacy/);

  const applyOut = await runCli(['apply', '--migrate-legacy']);
  assert.match(applyOut, /skill\/v1-skill: migrate-link/);
  assert.equal(readlinkSync(join(skillsDir, 'v1-skill')), join(agearRepo, 'skills', 'v1-skill'));
  assert.equal(existsSync(join(projA, '.agents', 'skills.json')), false);
  assert.equal(existsSync(join(projB, '.agents', 'skills.json')), false);
});

test('AGEAR_* env overrides work and take precedence over legacy AGENT_SYNC_* fallbacks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-env-overrides-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeLegacy = join(root, 'home-legacy');
  const homeAgear = join(root, 'home-agear');
  mkdirSync(homeLegacy, { recursive: true });
  mkdirSync(homeAgear, { recursive: true });

  // 1) Legacy AGENT_SYNC_* fallbacks still work when AGEAR_* are unset
  const legacyRepo = join(root, 'legacy-repo');
  const legacySkills = join(root, 'legacy-skills');
  const legacySecrets = join(root, 'legacy-secrets.env');
  await (async () => {
    withIsolatedEnv(t, {
      ...baseMachineEnv(homeLegacy),
      AGENT_SYNC_REPO: legacyRepo,
      AGENT_SYNC_SKILLS_DIR: legacySkills,
      AGENT_SYNC_SECRETS_FILE: legacySecrets,
    });
    await runCli(['init']);
    mkdirSync(join(legacyRepo, 'skills', 's1'), { recursive: true });
    writeFileSync(join(legacyRepo, 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\n# S1\n');
    await runCli(['apply']);
    assert.equal(readlinkSync(join(legacySkills, 's1')), join(legacyRepo, 'skills', 's1'));
    await runCli(['env', 'set', 'CFG_LEGACY', 'v1']);
    assert.equal(existsSync(legacySecrets), true);
  })();

  // 2) AGEAR_* take precedence when both AGEAR_* and AGENT_SYNC_* are set
  const agearRepo = join(root, 'agear-repo');
  const agearSkills = join(root, 'agear-skills');
  const agearSecrets = join(root, 'agear-secrets.env');
  withIsolatedEnv(t, {
    ...baseMachineEnv(homeAgear),
    AGEAR_REPO: agearRepo,
    AGENT_SYNC_REPO: legacyRepo,
    AGEAR_SKILLS_DIR: agearSkills,
    AGENT_SYNC_SKILLS_DIR: legacySkills,
    AGEAR_SECRETS_FILE: agearSecrets,
    AGENT_SYNC_SECRETS_FILE: legacySecrets,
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
  assert.equal(existsSync(join(legacySkills, 's2')), false);

  await runCli(['env', 'set', 'CFG_AGEAR', 'v2']);
  assert.equal(existsSync(agearSecrets), true);
  const check = JSON.parse(await runCli(['env', 'check', 'demo', '--json'], { noExitCode: true }));
  assert.equal(check.secretsFile, agearSecrets);
  assert.equal(check.setupCommand, 'agear env setup demo');
  assert.equal(check.items.find(i => i.key === 'CFG_AGEAR').source, 'agear');
});

test('agear:allow-secret and legacy agent-sync:allow-secret are both honored while findings suggest agear:allow-secret', () => {
  assert.equal(ALLOW_MARKER, 'agear:allow-secret');
  const buf = Buffer.from([
    'const k1 = "AKIA1234567890ABCDEF"; // agear:allow-secret',
    'const k2 = "AKIA1234567890ABCDEF"; // agent-sync:allow-secret',
    'const k3 = "AKIA1234567890ABCDEF";',
  ].join('\n'), 'utf8');

  const findings = scanBufferForSecrets('skills/demo/example.js', buf);
  assert.deepEqual(findings, [
    { file: 'skills/demo/example.js', line: 3, rule: 'aws-access-key' },
  ]);
  const msg = formatSecretFindings(findings);
  assert.match(msg, /agear:allow-secret/);
  assert.doesNotMatch(msg, /agent-sync:allow-secret/);
});

test('AI resolver emits AGEAR merge markers and extracts both AGEAR and legacy AGENT_SYNC markers', () => {
  const prompt = buildMergePrompt({
    file: 'skills/demo/SKILL.md',
    base: 'base',
    ours: 'ours',
    theirs: 'theirs',
    working: 'working',
  });
  assert.match(prompt, /<<<AGEAR_MERGED_START>>>/);
  assert.match(prompt, /<<<AGEAR_MERGED_END>>>/);
  assert.doesNotMatch(prompt, /<<<AGENT_SYNC_MERGED_START>>>/);

  const agearParsed = extractMergedContent([
    'Merged cleanly.',
    '<<<AGEAR_MERGED_START>>>',
    'resolved content',
    '<<<AGEAR_MERGED_END>>>',
  ].join('\n'));
  assert.equal(agearParsed.rationale, 'Merged cleanly.');
  assert.equal(agearParsed.merged, 'resolved content\n');

  const legacyParsed = extractMergedContent([
    'Legacy merged.',
    '<<<AGENT_SYNC_MERGED_START>>>',
    'legacy content',
    '<<<AGENT_SYNC_MERGED_END>>>',
  ].join('\n'));
  assert.equal(legacyParsed.rationale, 'Legacy merged.');
  assert.equal(legacyParsed.merged, 'legacy content\n');
});

test('all CLI help screens and onboarding outputs use agear without stale agent-sync text', async t => {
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
    ['apply', '-h'],
    ['env', '-h'],
    ['env', 'list', '-h'],
    ['env', 'check', '-h'],
    ['env', 'setup', '-h'],
    ['env', 'set', '-h'],
    ['env', 'unset', '-h'],
    ['config', '-h'],
    ['config', 'list', '-h'],
    ['config', 'get', '-h'],
    ['config', 'set', '-h'],
    ['config', 'set', 'skillTargets', '-h'],
    ['config', 'set', 'remote', '-h'],
    ['config', 'set', 'hosts', '-h'],
    ['config', 'set', 'ai.provider', '-h'],
  ];

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-help-check-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  for (const argv of helpTargets) {
    const out = await runCli(argv);
    assert.match(out, /agear/, `expected "agear" in help for ${argv.join(' ')}`);
    assert.doesNotMatch(out, /agent-sync/, `unexpected stale "agent-sync" in help for ${argv.join(' ')}`);
  }

  // Also check uninitialized errors/status use agear
  const st = await runCli(['status']);
  assert.match(st, /agear init/);
  assert.doesNotMatch(st, /agent-sync/);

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
});
