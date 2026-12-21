import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli, runCliResult } from '../src/cli.mjs';
import { loadConfig } from '../src/core/config.mjs';
import { resolveConflictById } from '../src/core/conflicts.mjs';
import {
  loadAllEnvProfiles,
  pruneEnvProfileSkills,
  removeEnvProfile,
  upsertSkillEnvProfile,
} from '../src/core/env.mjs';
import {
  normalizeGitRemoteUrl,
  redactGitCredentials,
  runGit,
  validateGitRefName,
  validateGitRemoteName,
  validateGitRemoteUrl,
} from '../src/core/git.mjs';
import {
  isValidExtensionId,
  isValidId,
  isValidProjectName,
  scanBufferForSecrets,
} from '../src/core/safety.mjs';
import { FileSecretStore } from '../src/core/secret-store.mjs';
import {
  discoverSkillsInClone,
  getKnownUpstreamUpdates,
  loadUpstreams,
  normalizeRepoSpec,
  normalizeSubpath,
  resolveCloneSubdir,
  resolveRemoteHead,
  resolveRemoteHeadAsync,
  saveUpstreams,
  saveUpstreamUpdateCache,
  shallowClone,
  shallowCloneAsync,
  upstreamsFile,
} from '../src/core/upstream.mjs';
import { copyTreeDereference, discoverHostExtensions } from '../src/hosts/common.mjs';
import { applyProjects, inspectProjects } from '../src/hosts/projects.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempRoot(t, prefix = 'agear-sec-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function withIsolatedEnv(t, root) {
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AGEAR_REPO: process.env.AGEAR_REPO,
    NO_COLOR: process.env.NO_COLOR,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  delete process.env.AGEAR_REPO;
  process.env.NO_COLOR = '1';

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  return { home, xdgConfig, xdgState };
}

function initBareRepo(dir, initialFiles = { 'README.md': '# repo\n' }) {
  const work = `${dir}-seed`;
  mkdirSync(work, { recursive: true });
  runGit(['init', '-b', 'main'], { cwd: work });
  runGit(['config', 'user.email', 'sec@example.test'], { cwd: work });
  runGit(['config', 'user.name', 'Sec Test'], { cwd: work });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = join(work, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  runGit(['add', '.'], { cwd: work });
  runGit(['commit', '-m', 'init'], { cwd: work });
  runGit(['init', '--bare', '-b', 'main', dir]);
  runGit(['push', dir, 'HEAD:refs/heads/main'], { cwd: work });
  rmSync(work, { recursive: true, force: true });
}

test('git URL, ref, remote name, and normalizeRepoSpec reject option injection and ext:: transport', async t => {
  const root = makeTempRoot(t);
  const marker = join(root, 'pwned');

  const maliciousUrls = [
    `--upload-pack=touch ${marker}`,
    '-oProxyCommand=id',
    '-ugit@github.com:org/repo.git',
    'ext::sh -c id',
    '-owner/repo',
    'https://github.com/org/repo.git\n--upload-pack=evil',
  ];

  for (const url of maliciousUrls) {
    assert.throws(() => validateGitRemoteUrl(url), /./, `Expected reject: ${url}`);
    assert.equal(normalizeGitRemoteUrl(url), null, `Expected null normalize: ${url}`);
    assert.throws(() => normalizeRepoSpec(url), /./, `Expected reject spec: ${url}`);
    assert.throws(() => resolveRemoteHead(url, 'main'), /./);
    await assert.rejects(() => resolveRemoteHeadAsync(url, 'main'));
    assert.throws(() => shallowClone(url, 'main', { targetDir: join(root, 'c1') }), /./);
    await assert.rejects(() => shallowCloneAsync(url, 'main', { targetDir: join(root, 'c2') }));
  }

  for (const badRef of ['-main', '-bad', '--exec=evil', 'bad..ref', 'bad.lock', 'bad\0ref', 'bad ref']) {
    assert.throws(() => validateGitRefName(badRef, 'branch'), /./, `Expected reject ref: ${badRef}`);
    assert.throws(() => resolveRemoteHead('https://github.com/acme/skills.git', badRef), /./);
    await assert.rejects(() => resolveRemoteHeadAsync('https://github.com/acme/skills.git', badRef));
  }

  for (const badRemote of ['-origin', '--all', 'bad\nremote', '']) {
    assert.throws(() => validateGitRemoteName(badRemote), /./);
  }

  // Shorthand cannot match path traversal
  assert.throws(() => normalizeRepoSpec('../evil'), /./);
  assert.throws(() => normalizeRepoSpec('https://github.com/owner/repo/tree/-evil'), /./);
  assert.equal(existsSync(marker), false);
});

test('upstream subpath traversal, encoded traversal URLs, and symlinked skills in clones are blocked', t => {
  const root = makeTempRoot(t);

  for (const badSub of ['../evil', 'a/../b', '/..', 'foo\0bar']) {
    assert.throws(() => normalizeSubpath(badSub), /./, `Expected reject subpath: ${badSub}`);
  }

  assert.throws(
    () => normalizeRepoSpec('https://github.com/owner/repo/tree/main/%2e%2e/outside'),
    /./,
  );
  assert.throws(
    () => normalizeRepoSpec('https://github.com/owner/repo/blob/main/skills/..%2f..%2fetc/SKILL.md'),
    /./,
  );

  const outsideDir = join(root, 'outside-skill');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'SKILL.md'), '---\nname: outside\n---\n', 'utf8');
  writeFileSync(join(root, 'outside-file.md'), '---\nname: outside-file\n---\n', 'utf8');

  const cloneDir = join(root, 'clone');
  mkdirSync(join(cloneDir, 'skills', 'safe-skill'), { recursive: true });
  writeFileSync(join(cloneDir, 'skills', 'safe-skill', 'SKILL.md'), '---\nname: safe-skill\n---\n', 'utf8');

  // Symlinked directory escaping cloneDir
  symlinkSync(outsideDir, join(cloneDir, 'skills', 'link-dir'));

  // Symlinked SKILL.md escaping cloneDir
  mkdirSync(join(cloneDir, 'skills', 'link-file'), { recursive: true });
  symlinkSync(join(root, 'outside-file.md'), join(cloneDir, 'skills', 'link-file', 'SKILL.md'));

  assert.throws(() => resolveCloneSubdir(cloneDir, 'skills/link-dir'), /./);
  assert.throws(() => resolveCloneSubdir(cloneDir, 'skills/link-file'), /./);

  const discovered = discoverSkillsInClone(cloneDir);
  assert.deepEqual(discovered.map(d => d.id), ['safe-skill']);
});

test('agear update ignores poisoned upstreams.json keys/projects/subpaths and does not touch outside files', async t => {
  const root = makeTempRoot(t);
  withIsolatedEnv(t, root);

  const syncBare = join(root, 'sync-bare.git');
  initBareRepo(syncBare);

  const upBare = join(root, 'up-bare.git');
  initBareRepo(upBare, {
    'skills/valid-skill/SKILL.md': '---\nname: valid-skill\ndescription: valid\n---\nbody\n',
  });

  const repoDir = join(root, 'sync-repo');
  await runCli(['init', syncBare, '--path', repoDir]);

  const victimDir = join(root, 'victim-secret');
  mkdirSync(victimDir, { recursive: true });
  const victimFile = join(victimDir, 'keep.txt');
  writeFileSync(victimFile, 'DO_NOT_DELETE', 'utf8');

  writeFileSync(
    join(repoDir, 'upstreams.json'),
    JSON.stringify(
      {
        version: 1,
        skills: {
          '../../victim-secret': {
            source: upBare,
            url: upBare,
            ref: 'main',
            subpath: 'skills/valid-skill',
            commit: '0000000000000000000000000000000000000000',
          },
          'project:../../victim-secret/skill/pwn': {
            source: upBare,
            url: upBare,
            ref: 'main',
            subpath: '../../outside',
            project: '../../victim-secret',
            skillId: 'pwn',
            commit: '0000000000000000000000000000000000000000',
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  await runCli(['update', '-j'], { noExitCode: true });
  assert.equal(readFileSync(victimFile, 'utf8'), 'DO_NOT_DELETE');
});

test('IDs, env profiles, and project config keys block traversal and prototype pollution', t => {
  const root = makeTempRoot(t);
  withIsolatedEnv(t, root);
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });

  for (const bad of ['__proto__', 'constructor', '../evil', 'a/b', 'a\\b', '']) {
    assert.equal(isValidId(bad), false, `isValidId(${bad})`);
    assert.equal(isValidProjectName(bad), false, `isValidProjectName(${bad})`);
    assert.equal(isValidExtensionId(bad, { allowScoped: true }), false, `isValidExtensionId(${bad})`);
  }

  // Legitimate skill name "prototype" is allowed safely without polluting Object.prototype.
  assert.equal(isValidId('prototype'), true);
  assert.equal(isValidProjectName('prototype'), true);
  assert.equal(isValidExtensionId('prototype', { allowScoped: true }), true);
  saveUpstreams(repoDir, {
    skills: {
      prototype: {
        source: 'mattpocock/skills',
        url: 'https://github.com/mattpocock/skills.git',
        subpath: 'skills/engineering/prototype',
        commit: '0cf239c800000000000000000000000000000000',
      },
    },
  });
  const loadedProto = loadUpstreams(repoDir);
  assert.equal(Object.getPrototypeOf(loadedProto.skills), null);
  assert.equal(Object.getPrototypeOf(loadedProto.extensions), null);
  assert.equal(loadedProto.skills.prototype.source, 'mattpocock/skills');
  assert.equal(({}).prototype, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  const protoProfile = upsertSkillEnvProfile(repoDir, 'prototype', ['PROTO_KEY'], { profileId: 'prototype' });
  assert.equal(protoProfile.profile, 'prototype');
  assert.equal(({}).prototype, undefined);

  // Poisoned __proto__ / constructor keys in upstreams.json are stripped on load and ignored in cache lookups.
  writeFileSync(
    upstreamsFile(repoDir),
    '{"version":1,"skills":{"__proto__":{"polluted":true,"url":"https://evil.example/r.git"},"constructor":{"url":"https://evil.example/c.git","commit":"11111111"},"prototype":{"source":"mattpocock/skills","url":"https://github.com/mattpocock/skills.git","commit":"0cf239c800000000000000000000000000000000"}}}',
    'utf8',
  );
  saveUpstreamUpdateCache(repoDir, [
    { id: '__proto__', source: 'evil/p', to: '22222222', toCommit: '22222222' },
    { id: 'constructor', source: 'evil/c', to: '33333333', toCommit: '33333333' },
  ]);
  const sanitized = loadUpstreams(repoDir);
  assert.equal(Object.getPrototypeOf(sanitized.skills), null);
  assert.equal(Object.hasOwn(sanitized.skills, '__proto__'), false);
  assert.equal(Object.hasOwn(sanitized.skills, 'constructor'), false);
  assert.equal(Object.hasOwn(sanitized.skills, 'prototype'), true);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(getKnownUpstreamUpdates(repoDir), []);

  assert.throws(
    () => upsertSkillEnvProfile(repoDir, 'safe-skill', ['API_KEY'], { profileId: 'constructor' }),
    /./,
  );
  assert.throws(
    () => upsertSkillEnvProfile(repoDir, 'safe-skill', ['API_KEY'], { profileId: '__proto__' }),
    /./,
  );
  assert.throws(
    () => upsertSkillEnvProfile(repoDir, 'safe-skill', ['API_KEY'], { project: '../../outside' }),
    /./,
  );
  assert.throws(
    () => upsertSkillEnvProfile(repoDir, '../evil', ['API_KEY'], { profileId: 'safe-profile' }),
    /./,
  );

  assert.throws(() => removeEnvProfile(repoDir, '__proto__', 'global'), /./);
  assert.throws(() => removeEnvProfile(repoDir, 'safe', '../../outside'), /./);
  assert.throws(() => removeEnvProfile(repoDir, 'safe', 'project/../../outside'), /./);
  assert.throws(() => pruneEnvProfileSkills(repoDir, 'constructor', ['safe'], 'global'), /./);
  assert.throws(() => pruneEnvProfileSkills(repoDir, 'safe', ['safe'], '../../outside'), /./);
  assert.throws(() => pruneEnvProfileSkills(repoDir, 'safe', ['safe'], 'project/../../outside'), /./);

  // Poisoned project directory names inside .agear/env/projects or config.json are ignored safely
  mkdirSync(join(repoDir, '.agear', 'env', 'projects', 'constructor', 'profiles'), { recursive: true });
  writeFileSync(
    join(repoDir, '.agear', 'env', 'projects', 'constructor', 'profiles', 'bad.json'),
    JSON.stringify({ id: 'bad', keys: { SECRET_KEY: { required: true } }, skills: ['s'] }),
    'utf8',
  );
  const profiles = loadAllEnvProfiles(repoDir);
  assert.equal([...profiles.values()].some(p => p.scope === 'project/constructor'), false);
});

test('config.json loader drops unsafe project and projectSkillTargets keys', t => {
  const root = makeTempRoot(t);
  const { xdgConfig } = withIsolatedEnv(t, root);
  const cfgDir = join(xdgConfig, 'agear');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, 'v2-config.json'),
    JSON.stringify({
      version: 1,
      repoPath: join(root, 'repo'),
      projects: {
        validProj: join(root, 'p1'),
        '../../outside': join(root, 'p2'),
        constructor: join(root, 'p3'),
      },
      projectSkillTargets: {
        validProj: ['claude'],
        '../bad': ['claude'],
        __proto__: ['claude'],
      },
    }),
    'utf8',
  );

  const cfg = loadConfig();
  assert.ok('validProj' in cfg.projects);
  assert.equal(Object.hasOwn(cfg.projects, '../../outside'), false);
  assert.equal(Object.hasOwn(cfg.projects, 'constructor'), false);
  assert.ok('validProj' in cfg.projectSkillTargets);
  assert.equal(Object.hasOwn(cfg.projectSkillTargets, '../bad'), false);
  assert.equal(Object.hasOwn(cfg.projectSkillTargets, '__proto__'), false);
});

test('copyTreeDereference prevents symlink loops and external file exfiltration', t => {
  const root = makeTempRoot(t);
  const srcDir = join(root, 'src-skill');
  const dstDir = join(root, 'dst-skill');
  mkdirSync(srcDir, { recursive: true });

  const outsideSecret = join(root, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET=123', 'utf8');
  writeFileSync(join(srcDir, 'SKILL.md'), '---\nname: loop-test\n---\n', 'utf8');

  // Symlink loop and external symlink
  symlinkSync('.', join(srcDir, 'loop'));
  symlinkSync(outsideSecret, join(srcDir, 'leak.txt'));

  let threw = false;
  try {
    copyTreeDereference(srcDir, dstDir);
  } catch {
    threw = true;
  }

  // Either rejected with an error or safely skipped without leaking the outside file
  if (!threw && existsSync(join(dstDir, 'leak.txt'))) {
    assert.notEqual(readFileSync(join(dstDir, 'leak.txt'), 'utf8'), 'TOP_SECRET=123');
  } else {
    assert.ok(threw || !existsSync(join(dstDir, 'leak.txt')));
  }
});

test('bound project intermediate symlink escape, poisoned ledger keys, and conflict traversal are blocked', t => {
  const root = makeTempRoot(t);
  const repoDir = join(root, 'repo');
  const localProj = join(root, 'local-proj');
  const outsideVictim = join(root, 'outside-victim');
  mkdirSync(join(repoDir, 'projects', 'demo', 'skills', 's1'), { recursive: true });
  writeFileSync(
    join(repoDir, 'projects', 'demo', 'skills', 's1', 'SKILL.md'),
    '---\nname: s1\ndescription: demo skill\n---\n',
    'utf8',
  );
  mkdirSync(localProj, { recursive: true });
  mkdirSync(outsideVictim, { recursive: true });
  const stayFile = join(outsideVictim, 'stay.txt');
  writeFileSync(stayFile, 'KEEP_ME', 'utf8');

  // Intermediate directory symlink escape: <localProj>/.claude -> <outsideVictim>
  symlinkSync(outsideVictim, join(localProj, '.claude'));

  const cfg = {
    repoPath: repoDir,
    projects: { demo: localProj },
    projectSkillTargets: { demo: ['.claude/skills'] },
  };
  const ledger = {
    version: 1,
    projects: {
      demo: {
        files: {
          '../../outside-victim/stay.txt': { hash: 'deadbeef', mode: 'copy' },
        },
      },
    },
  };

  const res = applyProjects(repoDir, cfg, ledger, { onlyProject: 'demo' });
  assert.ok(res.actions.some(a => a.action === 'conflict' && /symbolic link/i.test(a.hint)));

  // Victim file must not be touched or deleted, and no skills dir created inside outsideVictim
  assert.equal(readFileSync(stayFile, 'utf8'), 'KEEP_ME');
  assert.equal(existsSync(join(outsideVictim, 'skills')), false);

  // Even without symlink escape, tampered ledger keys outside localProj are never deleted
  rmSync(join(localProj, '.claude'));
  applyProjects(repoDir, cfg, ledger, { onlyProject: 'demo' });
  assert.equal(readFileSync(stayFile, 'utf8'), 'KEEP_ME');

  // inspectProjects also flags/handles safely without crashing outside
  const inspected = inspectProjects(repoDir, cfg, ledger, { onlyProject: 'demo' });
  assert.ok(Array.isArray(inspected));

  // resolveConflictById refuses file paths escaping cfg.repoPath or pointing inside .git/
  assert.throws(
    () =>
      resolveConflictById(
        cfg,
        ledger,
        'git:outside',
        'repo',
        {
          conflicts: [{ id: 'git:outside', kind: 'git', file: '../../outside-victim/stay.txt' }],
        },
      ),
    /./,
  );
  assert.throws(
    () =>
      resolveConflictById(
        cfg,
        ledger,
        'git:dotgit',
        'local',
        {
          conflicts: [{ id: 'git:dotgit', kind: 'git', file: '.git/config' }],
          stdinText: '[core]\n\tbare = false\n',
        },
      ),
    /./,
  );
  assert.equal(readFileSync(stayFile, 'utf8'), 'KEEP_ME');
});

test('host extension discovery skips unsafe IDs and sanitizes control characters in metadata', t => {
  const root = makeTempRoot(t);
  const repoDir = join(root, 'repo');

  const safeExtDir = join(repoDir, 'extensions', 'omp', 'clean-ext');
  mkdirSync(safeExtDir, { recursive: true });
  writeFileSync(
    join(safeExtDir, 'package.json'),
    JSON.stringify({ name: 'clean-ext', version: '1.2.3\x1b]2;pwn\x07\n' }),
    'utf8',
  );

  // Unsafe manifest id / directory names
  for (const badId of ['constructor', '--flag', '../evil']) {
    const dirName = badId === '../evil' ? 'dotdot-folder' : badId;
    const badDir = join(repoDir, 'extensions', 'omp', dirName);
    mkdirSync(badDir, { recursive: true });
    writeFileSync(
      join(badDir, 'package.json'),
      JSON.stringify({ name: badId, version: '1.0.0' }),
      'utf8',
    );
  }

  const found = discoverHostExtensions(repoDir, 'omp');
  const ids = found.map(e => e.id);
  assert.equal(ids.includes('constructor'), false);
  assert.equal(ids.includes('--flag'), false);
  assert.equal(ids.includes('../evil'), false);

  const clean = found.find(e => e.id === 'clean-ext');
  assert.ok(clean);
  assert.equal(clean.version.includes('\x1b'), false);
  assert.equal(clean.version.includes('\x07'), false);
});

test('list strips terminal ANSI/OSC escapes and redacts URL credentials in status/config/errors', async t => {
  const root = makeTempRoot(t);
  withIsolatedEnv(t, root);

  const bare = join(root, 'bare.git');
  initBareRepo(bare, {
    'skills/ansi-skill/SKILL.md':
      '---\nname: ansi-skill\ndescription: "Hello \\u001b[31mRED\\u001b[0m \\u001b]52;c;ZXZpbA==\\u0007 world"\n---\nbody\n',
  });

  const repoDir = join(root, 'repo');
  await runCli(['init', bare, '--path', repoDir]);

  // Overwrite SKILL.md directly with real ESC bytes to be sure raw ESC sequences in file are stripped
  writeFileSync(
    join(repoDir, 'skills', 'ansi-skill', 'SKILL.md'),
    '---\nname: ansi-skill\ndescription: "Hi \x1b[31mFAKE_RED\x1b[0m \x1b]52;c;ZXZpbA==\x07 end"\n---\nbody\n',
    'utf8',
  );

  const listJson = await runCli(['list', '-j']);
  assert.equal(listJson.includes('\x1b'), false);
  assert.equal(listJson.includes('\\u001b'), false);
  assert.equal(listJson.includes('FAKE_RED'), true);

  const listText = await runCli(['list']);
  assert.equal(listText.includes('\x1b]52;'), false);
  assert.equal(listText.includes('\x1b[31mFAKE_RED'), false);

  // Redact credentials from git error messages and status/config output
  const errMsg = redactGitCredentials(
    'fatal: Authentication failed for https://x-access-token:ghp_SecretToken999@github.com/org/repo.git',
  );
  assert.equal(errMsg.includes('ghp_SecretToken999'), false);
  assert.match(errMsg, /https:\/\/x-access-token:\*\*\*@github\.com\/org\/repo\.git/);

  // Inject URL with embedded password into repo remote and inspect status -j & config list -j
  runGit(['remote', 'set-url', 'origin', 'https://alice:SuperSecretPass123@example.com/org/repo.git'], {
    cwd: repoDir,
  });
  const statusJson = await runCli(['status', '-j'], { noExitCode: true });
  assert.equal(statusJson.includes('SuperSecretPass123'), false);

  const cfgList = await runCli(['config', 'list', '-j'], { noExitCode: true });
  assert.equal(cfgList.includes('SuperSecretPass123'), false);
});

test('secret-store flags symlinked secrets.env and SECRET_RULES catches Google/npm/URL tokens', t => {
  const root = makeTempRoot(t);
  const realSecret = join(root, 'real-secrets.env');
  const linkSecret = join(root, 'secrets.env');
  writeFileSync(realSecret, 'OPENAI_API_KEY=sk-test\n', 'utf8');
  chmodSync(realSecret, 0o600);
  symlinkSync(realSecret, linkSecret);

  const store = new FileSecretStore({ filePath: linkSecret });
  const perm = store.inspectPermissions();
  assert.equal(perm.exists, true);
  assert.equal(perm.tooPermissive, true);
  assert.equal(perm.isSymlink, true);
  assert.match(perm.warning ?? '', /symbolic link|symlink/i);

  const googleHits = scanBufferForSecrets('cfg.txt', Buffer.from('KEY=AIzaSyD0123456789abcdefghijABCDEFGHIJKL\n'));
  assert.ok(googleHits.some(h => h.rule === 'google-api-key'));

  const npmHits = scanBufferForSecrets('npmrc.txt', Buffer.from('//registry.npmjs.org/:_authToken=npm_1234567890abcdefghijklmnopqrstuvwxyz\n'));
  assert.ok(npmHits.some(h => h.rule === 'npm-token'));

  const urlHits = scanBufferForSecrets('remote.txt', Buffer.from('url = https://alice:my_secret_pw@github.com/org/repo.git\n'));
  assert.ok(urlHits.some(h => h.rule === 'url-credentials'));
});

test('install.sh passes sh -n and refuses unsafe AGEAR_CLI_DIR="$HOME" and unsafe repo slugs offline', t => {
  const scriptPath = join(ROOT, 'install.sh');
  const syntax = spawnSync('sh', ['-n', scriptPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const root = makeTempRoot(t);
  const fakeHome = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const keepFile = join(fakeHome, 'keep.txt');
  writeFileSync(keepFile, 'SAFE_HOME', 'utf8');

  // Create fake shims for node, git, npm, gh so install.sh never touches network
  const realNode = process.execPath;
  writeFileSync(join(binDir, 'node'), `#!/bin/sh\nexec "${realNode}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(binDir, 'git'), '#!/bin/sh\necho "git version 2.40.0"\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(binDir, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const safePath = `${binDir}:/usr/bin:/bin`;

  // 1. Refuses AGEAR_CLI_DIR=$HOME without wiping $HOME
  const resHome = spawnSync('sh', [scriptPath], {
    env: {
      PATH: safePath,
      HOME: fakeHome,
      AGEAR_CLI_DIR: fakeHome,
      NO_COLOR: '1',
    },
    encoding: 'utf8',
  });
  assert.notEqual(resHome.status, 0);
  assert.equal(readFileSync(keepFile, 'utf8'), 'SAFE_HOME');

  // 2. Refuses unsafe AGEAR_CLI_REPO and unsafe REPO_INIT ($1) option injection before attempting git/init
  const cliDir = join(root, 'cli-install');
  const resCliRepo = spawnSync('sh', [scriptPath], {
    env: {
      PATH: safePath,
      HOME: fakeHome,
      AGEAR_CLI_REPO: '--upload-pack=evil/repo',
      AGEAR_CLI_DIR: cliDir,
      NO_COLOR: '1',
    },
    encoding: 'utf8',
  });
  assert.notEqual(resCliRepo.status, 0);

  const resSlug = spawnSync('sh', [scriptPath, '--upload-pack=evil/repo'], {
    env: {
      PATH: safePath,
      HOME: fakeHome,
      AGEAR_CLI_DIR: cliDir,
      NO_COLOR: '1',
    },
    encoding: 'utf8',
  });
  assert.notEqual(resSlug.status, 0);
});
