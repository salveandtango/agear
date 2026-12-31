import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildGhCreateRepoArgs,
  computeShareCacheId,
  loadShares,
  parseGitHubOwnerRepo,
  renderShareReadme,
  shareCacheDir,
  sharesFilePath,
} from '../src/core/shares.mjs';
import { readSourceManifest } from '../src/core/sources.mjs';
import { runShare } from '../src/commands/share.mjs';
import { runJoin } from '../src/commands/sources.mjs';
import { runSync } from '../src/commands/sync.mjs';
import { loadConfig, saveConfig } from '../src/core/config.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { runTui } from '../src/tui/index.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import { stripAnsi } from '../src/core/ui.mjs';

function createScriptedIO(keys, { columns = 80, rows = 24 } = {}) {
  const queue = keys.map(k => (typeof k === 'string'
    ? (['escape', 'enter', 'up', 'down', 'left', 'right', 'tab', 'space', 'backspace', 'ctrl-c'].includes(k)
      ? { name: k }
      : { name: 'char', char: k })
    : k));
  let idx = 0;
  const frames = [];
  return {
    interactive: true,
    columns,
    rows,
    frames,
    render(text) {
      frames.push(stripAnsi(String(text ?? '')));
    },
    async readKey() {
      if (idx >= queue.length) return { name: 'ctrl-c' };
      return queue[idx++];
    },
    enterRaw() {},
    exitRaw() {},
    clear() {},
    write() {},
    close() {},
  };
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const BIN = join(REPO_ROOT, 'bin', 'agear.mjs');
const DEMO_SCRIPT = join(REPO_ROOT, 'scripts', 'demo-v030-sandbox.mjs');
const FAKE_SECRET = 'sk-proj-test0000000000000000000000000000000000000000';

function git(args, cwd, env) {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

function makeEnv(root) {
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });
  return {
    home,
    xdgConfig,
    xdgState,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_STATE_HOME: xdgState,
      AGEAR_CONFIG_DIR: join(xdgConfig, 'agear'),
      AGEAR_SECRETS_FILE: join(xdgConfig, 'agear', 'secrets.env'),
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@agear.local',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@agear.local',
      GIT_CONFIG_NOSYSTEM: '1',
      NO_COLOR: '1',
    },
  };
}

function withEnv(env, fn) {
  const saved = {};
  const keys = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'AGEAR_CONFIG_DIR', 'AGEAR_SECRETS_FILE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CONFIG_NOSYSTEM', 'NO_COLOR'];
  for (const k of keys) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  const done = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(done);
    }
    done();
    return out;
  } catch (err) {
    done();
    throw err;
  }
}

function writeSkill(baseDir, id, description, body = '') {
  const dir = join(baseDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\n${body || `Instructions for ${id}.`}\n`,
    'utf8',
  );
  return dir;
}

function createInitializedOwner(t) {
  const root = mkdtempSync(join(tmpdir(), 'agear-share-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = makeEnv(root);
  const personalBare = join(root, 'personal.git');
  const shareBare = join(root, 'team-share.git');
  const repoDir = join(ctx.xdgState, 'agear', 'repo');
  mkdirSync(personalBare, { recursive: true });
  mkdirSync(shareBare, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  git(['init', '--bare', '-b', 'main'], personalBare, ctx.env);
  git(['init', '--bare', '-b', 'main'], shareBare, ctx.env);
  git(['init', '-b', 'main'], repoDir, ctx.env);
  git(['remote', 'add', 'origin', personalBare], repoDir, ctx.env);
  git(['config', 'core.autocrlf', 'false'], repoDir, ctx.env);
  writeFileSync(join(repoDir, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }, null, 2) + '\n');
  writeSkill(join(repoDir, 'skills'), 'alpha', 'Alpha skill');
  writeSkill(join(repoDir, 'skills'), 'beta', 'Beta skill');
  writeSkill(join(repoDir, 'skills'), 'gamma', 'Gamma skill');
  git(['add', '.'], repoDir, ctx.env);
  git(['commit', '-m', 'init'], repoDir, ctx.env);
  git(['push', '-u', 'origin', 'main'], repoDir, ctx.env);

  const skillTarget = join(ctx.home, '.agents', 'skills');
  mkdirSync(skillTarget, { recursive: true });
  const cfg = {
    version: 2,
    repoPath: repoDir,
    remote: 'origin',
    branch: 'main',
    syncMode: 'read-write',
    tools: ['codex'],
    hosts: 'auto',
    skillTargets: [skillTarget],
    projects: {},
    projectSkillTargets: {},
    ignoredSkills: [],
    sources: {},
  };
  withEnv(ctx.env, () => saveConfig(cfg));
  return { root, ...ctx, personalBare, shareBare, repoDir, skillTarget, cfg };
}

test('shares.json resolves to personal repo when initialized and configDir when uninitialized', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, () => {
    assert.equal(sharesFilePath(owner.cfg, { env: owner.env }), join(owner.repoDir, 'shares.json'));
    assert.equal(sharesFilePath({ repoPath: null }, { env: owner.env }), join(owner.xdgConfig, 'agear', 'shares.json'));
  });
});

test('share GitHub URL parser, gh command builder, and README never emit unscoped npx agear', () => {
  assert.equal(parseGitHubOwnerRepo('https://github.com/acme/fe-skills.git'), 'acme/fe-skills');
  assert.equal(parseGitHubOwnerRepo('git@github.com:acme/fe-skills.git'), 'acme/fe-skills');
  assert.equal(parseGitHubOwnerRepo('acme/fe-skills'), 'acme/fe-skills');
  assert.equal(parseGitHubOwnerRepo('/tmp/local.git'), null);
  assert.deepEqual(buildGhCreateRepoArgs('acme/fe-skills', { description: 'Shared' }), [
    'repo', 'create', 'acme/fe-skills', '--private', '--description', 'Shared',
  ]);
  const readme = renderShareReadme({
    name: 'team-fe',
    repo: 'https://github.com/acme/fe-skills.git',
    source: { kind: 'global' },
    skills: ['alpha'],
  });
  assert.match(readme, /@salveandtango\/agear/);
  assert.doesNotMatch(readme, /npx\s+agear\b/);
  assert.match(readme, /agear join https:\/\/github\.com\/acme\/fe-skills\.git/);
});

test('share create, dry-run, push, list, remove lifecycle works cleanly', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    // 1. Dry-run creates no remote commit and no shares.json
    const dry = await runShare(['create', 'team-fe', owner.shareBare], {
      skills: 'alpha,beta',
      dryRun: true,
      json: true,
      env: owner.env,
    });
    assert.equal(dry.exitCode, EXIT_CODES.OK);
    const dryJson = JSON.parse(dry.text);
    assert.equal(dryJson.dry_run, true);
    assert.deepEqual(dryJson.diff.added, ['alpha', 'beta']);
    assert.equal(existsSync(join(owner.repoDir, 'shares.json')), false);

    // 2. Real create + push
    const created = await runShare(['create', 'team-fe', owner.shareBare], {
      skills: 'alpha,beta',
      json: true,
      env: owner.env,
    });
    assert.equal(created.exitCode, EXIT_CODES.OK);
    const cJson = JSON.parse(created.text);
    assert.equal(cJson.pushed, true);
    assert.equal(existsSync(join(owner.repoDir, 'shares.json')), true);
    const loaded = loadShares(owner.cfg, { env: owner.env });
    assert.deepEqual(loaded.shares['team-fe'].skills, ['alpha', 'beta']);

    // Verify pushed target repo has unified agear-source.json & README.md
    const verifyClone = join(owner.root, 'verify-clone');
    git(['clone', owner.shareBare, verifyClone], owner.root, owner.env);
    const manifest = readSourceManifest(verifyClone);
    assert.equal(manifest.kind, 'share');
    assert.equal(manifest.name, 'team-fe');
    assert.deepEqual(manifest.skills, ['alpha', 'beta']);
    assert.ok(existsSync(join(verifyClone, 'README.md')));
    assert.ok(existsSync(join(verifyClone, 'skills', 'alpha', 'SKILL.md')));

    // 3. List
    const listRes = await runShare(['list'], { json: true, env: owner.env });
    assert.equal(JSON.parse(listRes.text).shares.length, 1);

    // 4. Completion fast path resolves share name
    const comp = spawnSync(process.execPath, [BIN, '__complete', '--shell', 'zsh', '--cword', '3', '--', 'agear', 'share', 'push', ''], {
      env: owner.env,
      encoding: 'utf8',
    });
    assert.equal(comp.status, 0);
    assert.match(comp.stdout, /^team-fe\t/mu);

    // 5. Remove cleans local cache & config, never touches remote
    const cacheDir = shareCacheDir(computeShareCacheId('team-fe', owner.shareBare, 'main'));
    assert.equal(existsSync(cacheDir), true);
    const rmRes = await runShare(['remove', 'team-fe'], { json: true, env: owner.env });
    assert.equal(JSON.parse(rmRes.text).remote_untouched, true);
    assert.equal(existsSync(cacheDir), false);
    assert.equal(loadShares(owner.cfg, { env: owner.env }).shares['team-fe'], undefined);
    // Remote still has commits
    assert.ok(git(['ls-remote', '--heads', owner.shareBare], owner.root, owner.env).includes('refs/heads/main'));
  });
});

test('share blocks secrets from dirty local project files and ignores personal sync.json allowSecrets', async t => {
  const owner = createInitializedOwner(t);
  // Add a personal allowSecrets rule for skills/alpha/secret.js — share MUST NOT inherit it!
  writeFileSync(
    join(owner.repoDir, 'sync.json'),
    JSON.stringify({ version: 2, allowSecrets: [{ file: 'skills/alpha/secret.js', rule: 'openai-key' }] }, null, 2) + '\n',
  );
  writeFileSync(join(owner.repoDir, 'skills', 'alpha', 'secret.js'), `const k = '${FAKE_SECRET}';\n`, 'utf8');

  await withEnv(owner.env, async () => {
    await assert.rejects(
      () => runShare(['create', 'leaky', owner.shareBare], { skills: 'alpha', env: owner.env }),
      err => err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
    );
  });

  // Inline agear:allow-secret comment IS honored
  writeFileSync(join(owner.repoDir, 'skills', 'alpha', 'secret.js'), `const k = '${FAKE_SECRET}'; // agear:allow-secret\n`, 'utf8');
  await withEnv(owner.env, async () => {
    const ok = await runShare(['create', 'inline-ok', owner.shareBare], { skills: 'alpha', dryRun: true, env: owner.env });
    assert.equal(ok.exitCode, EXIT_CODES.OK);
  });

  // Dirty local project skill secret blocks even in --dry-run
  const projDir = join(owner.home, 'FWDProject');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(owner.repoDir, 'projects', 'FWDProject', 'skills'), 'proj-skill', 'Clean repo version');
  writeSkill(join(projDir, '.agents', 'skills'), 'proj-skill', 'Dirty local version');
  writeFileSync(join(projDir, '.agents', 'skills', 'proj-skill', 'token.js'), `export const key = '${FAKE_SECRET}';\n`, 'utf8');
  owner.cfg.projects.FWDProject = projDir;
  withEnv(owner.env, () => saveConfig(owner.cfg));

  await withEnv(owner.env, async () => {
    await assert.rejects(
      () => runShare(['create', 'proj-share', owner.shareBare], {
        project: 'FWDProject',
        skills: 'proj-skill',
        dryRun: true,
        env: owner.env,
      }),
      err => err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
    );
  });
});

test('deselected skill emits deprecated tombstone, re-selection clears it, and missing remote exits 2', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    // 1. Missing remote exits 2 SHARE_REMOTE_NOT_FOUND
    const missingBare = join(owner.root, 'does-not-exist.git');
    await assert.rejects(
      () => runShare(['create', 'missing', missingBare], { skills: 'alpha', env: owner.env }),
      err => err.exitCode === EXIT_CODES.ACTION_REQUIRED && err.code === 'SHARE_REMOTE_NOT_FOUND',
    );

    // 2. Push alpha + beta
    await runShare(['create', 'team', owner.shareBare], { skills: 'alpha,beta', env: owner.env });

    // 3. Deselect beta -> deprecated tombstone
    const depRes = await runShare(['push', 'team'], { skills: 'alpha', json: true, env: owner.env });
    assert.deepEqual(JSON.parse(depRes.text).diff.deprecated, ['beta']);

    const checkDir = join(owner.root, 'check-dep');
    git(['clone', owner.shareBare, checkDir], owner.root, owner.env);
    const m1 = readSourceManifest(checkDir);
    assert.deepEqual(m1.skills, ['alpha']);
    assert.ok(m1.deprecated.beta);
    assert.equal(existsSync(join(checkDir, 'skills', 'beta')), false);

    // 4. Re-select beta -> clears deprecated
    await runShare(['push', 'team'], { skills: 'alpha,beta', env: owner.env });
    git(['pull'], checkDir, owner.env);
    const m2 = readSourceManifest(checkDir);
    assert.deepEqual(m2.skills, ['alpha', 'beta']);
    assert.equal(m2.deprecated.beta, undefined);
  });

  // 5. Colleague joins share without agear init (read-only consumer)
  const colleagueRoot = mkdtempSync(join(tmpdir(), 'agear-share-colleague-'));
  t.after(() => rmSync(colleagueRoot, { recursive: true, force: true }));
  const cCtx = makeEnv(colleagueRoot);
  await withEnv(cCtx.env, async () => {
    const joined = await runJoin([owner.shareBare], { env: cCtx.env });
    assert.equal(joined.exitCode, EXIT_CODES.OK);
    assert.ok(existsSync(join(cCtx.home, '.agents', 'skills', 'alpha')));
    assert.ok(existsSync(join(cCtx.home, '.agents', 'skills', 'beta')));
  });
});

test('share pull blocks incoming secrets (exit 3) and back-ports clean edits', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    await runShare(['create', 'team', owner.shareBare], { skills: 'alpha', env: owner.env });
  });

  // External collaborator pushes a clean update to alpha
  const collab = join(owner.root, 'collab');
  git(['clone', owner.shareBare, collab], owner.root, owner.env);
  writeSkill(join(collab, 'skills'), 'alpha', 'Alpha skill', 'Updated by teammate.');
  git(['add', '.'], collab, owner.env);
  git(['commit', '-m', 'update alpha'], collab, owner.env);
  git(['push'], collab, owner.env);

  await withEnv(owner.env, async () => {
    const pulled = await runShare(['pull', 'team'], { json: true, env: owner.env });
    assert.deepEqual(JSON.parse(pulled.text).imported, ['alpha']);
    const content = readFileSync(join(owner.repoDir, 'skills', 'alpha', 'SKILL.md'), 'utf8');
    assert.match(content, /Updated by teammate\./);
  });

  // External collaborator pushes a dirty secret -> share pull MUST abort exit 3
  writeFileSync(join(collab, 'skills', 'alpha', 'leak.js'), `export const tok = '${FAKE_SECRET}';\n`, 'utf8');
  git(['add', '.'], collab, owner.env);
  git(['commit', '-m', 'accidental leak'], collab, owner.env);
  git(['push'], collab, owner.env);

  await withEnv(owner.env, async () => {
    await assert.rejects(
      () => runShare(['pull', 'team'], { env: owner.env }),
      err => err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
    );
  });
});

test('sync --pull-only JSON includes externalSources when configured', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    await runShare(['create', 'team', owner.shareBare], { skills: 'alpha', env: owner.env });
    await runJoin([owner.shareBare], { env: owner.env });
    const res = await runSync({ pullOnly: true, json: true, noApply: true, env: owner.env });
    const parsed = JSON.parse(res.text);
    assert.ok(Array.isArray(parsed.externalSources), 'expected externalSources in --pull-only JSON');
    assert.ok(parsed.externalSources.length >= 1);
  });
});

test('TUI initialized Home stays 0-scroll on 80x24 and Skills browser [s] Share footer < 62 cols', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    // 1. Initialized Home at 80x24: <= 24 lines (0 scrolling)
    const homeIo = createScriptedIO(['q'], { columns: 80, rows: 24 });
    await runTui({ io: homeIo, envOpts: { env: owner.env } });
    const homeFrame = homeIo.frames[0] || '';
    assert.ok(homeFrame.split('\n').length <= 24, `Home menu exceeded 24 lines: ${homeFrame.split('\n').length}`);

    // 2. Skills browser [s] opens Shares menu and Esc pops strictly 1 level
    const browserIo = createScriptedIO(['s', 'escape', 'escape'], { columns: 80, rows: 24 });
    await runSkillBrowser({ io: browserIo, envOpts: { env: owner.env } });
    const browserFrame = browserIo.frames[0] || '';
    assert.match(browserFrame, /s Share/);
    const lastLine = browserFrame.split('\n').at(-1) || '';
    assert.ok(lastLine.trim().length < 62, `Footer hint too wide (${lastLine.trim().length}): ${lastLine}`);
    assert.ok(browserIo.frames.some(f => f.includes('Create new share')), 'expected Shares menu after pressing s');
  });
});

test('demo-v030-sandbox share --setup-only builds isolated owner & colleague sandboxes', () => {
  const res = spawnSync(process.execPath, [DEMO_SCRIPT, 'share', '--setup-only'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const info = JSON.parse(res.stdout);
  assert.equal(info.scenario, 'share');
  assert.ok(existsSync(info.sandboxRoot));
  rmSync(info.sandboxRoot, { recursive: true, force: true });
});

test('P0-1: Share Skills Wizard Step 1/4 Esc returns 1 level without crashing', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    const io = createScriptedIO(['s', 'enter', 'escape', 'escape', 'escape'], { columns: 80, rows: 24 });
    const res = await runSkillBrowser({ io, envOpts: { env: owner.env } });
    assert.equal(res.quit, false);
    assert.ok(io.frames.some(f => f.includes('Share Skills Wizard')), 'expected Step 1/4 Scope wizard');
    assert.ok(io.frames.some(f => f.includes('Create new share')), 'expected return to Shares menu');
    assert.ok(io.frames.at(-1).includes('Browse Skills'), 'expected return to Skills browser');
  });
});

test('P0-2: UNSUPPORTED_OPTION allowlist, share remove --dry-run, and share push --skills "" guard', async t => {
  const owner = createInitializedOwner(t);
  await withEnv(owner.env, async () => {
    await runShare(['create', 'team', owner.shareBare], { skills: 'alpha,beta', env: owner.env });
    const cacheDir = shareCacheDir(computeShareCacheId('team', owner.shareBare, 'main'));
    assert.equal(existsSync(cacheDir), true);

    // 1. share remove --dry-run leaves shares.json and cache intact
    const dryRm = await runShare(['remove', 'team'], { dryRun: true, json: true, env: owner.env });
    assert.equal(dryRm.exitCode, EXIT_CODES.OK);
    assert.equal(JSON.parse(dryRm.text).dry_run, true);
    assert.equal(existsSync(cacheDir), true);
    assert.ok(loadShares(owner.cfg, { env: owner.env }).shares.team);

    // 2. share list --create-repo throws UNSUPPORTED_OPTION exit 1
    const badFlag = spawnSync(process.execPath, [BIN, 'share', 'list', '--create-repo', '-j'], {
      env: owner.env,
      encoding: 'utf8',
    });
    assert.equal(badFlag.status, EXIT_CODES.ERROR);
    const badJson = JSON.parse(badFlag.stdout || badFlag.stderr);
    assert.equal(badJson.code, 'UNSUPPORTED_OPTION');

    // 3. share push team --skills "" throws USAGE_ERROR exit 1 and leaves remote intact
    await assert.rejects(
      () => runShare(['push', 'team'], { skills: '', env: owner.env }),
      err => err.exitCode === EXIT_CODES.ERROR && err.code === 'USAGE_ERROR',
    );
    await assert.rejects(
      () => runShare(['push', 'team'], { skills: ' , ', env: owner.env }),
      err => err.exitCode === EXIT_CODES.ERROR && err.code === 'USAGE_ERROR',
    );
    const verifyDir = join(owner.root, 'verify-p02');
    git(['clone', owner.shareBare, verifyDir], owner.root, owner.env);
    assert.deepEqual(readSourceManifest(verifyDir).skills, ['alpha', 'beta']);
  });
});

test('P0-3: read-only guard, bound-project dirty protection, and zero-side-effect pull --dry-run', async t => {
  const owner = createInitializedOwner(t);
  const projDir = join(owner.home, 'FWDProject');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(owner.repoDir, 'projects', 'FWDProject', 'skills'), 'proj-a', 'Project skill A', 'v1');
  writeSkill(join(projDir, '.agents', 'skills'), 'proj-a', 'Project skill A', 'v1');
  git(['add', '.'], owner.repoDir, owner.env);
  git(['commit', '-m', 'seed proj-a'], owner.repoDir, owner.env);
  owner.cfg.projects.FWDProject = projDir;
  withEnv(owner.env, () => saveConfig(owner.cfg));

  await withEnv(owner.env, async () => {
    // 1. sharesFilePath falls back to configDir in read-only mode
    assert.equal(
      sharesFilePath({ ...owner.cfg, syncMode: 'read-only' }, { env: owner.env }),
      join(owner.xdgConfig, 'agear', 'shares.json'),
    );

    // 2. read-only mode blocks share pull with READ_ONLY_MODE (exit 2)
    await runShare(['create', 'proj-team', owner.shareBare], { project: 'FWDProject', skills: 'proj-a', env: owner.env });
    await assert.rejects(
      () => runShare(['pull', 'proj-team'], { cfg: { ...owner.cfg, syncMode: 'read-only' }, env: owner.env }),
      err => err.exitCode === EXIT_CODES.ACTION_REQUIRED && err.code === 'READ_ONLY_MODE',
    );

    // 3. share pull --dry-run does not create or mutate permanent share cache
    const rmCache = shareCacheDir(computeShareCacheId('proj-team', owner.shareBare, 'main'));
    rmSync(rmCache, { recursive: true, force: true });
    assert.equal(existsSync(rmCache), false);
    const collab = join(owner.root, 'collab-p03');
    git(['clone', owner.shareBare, collab], owner.root, owner.env);
    writeSkill(join(collab, 'skills'), 'proj-a', 'Project skill A', 'v2 from remote');
    git(['add', '.'], collab, owner.env);
    git(['commit', '-m', 'remote v2'], collab, owner.env);
    git(['push'], collab, owner.env);
    const dryPull = await runShare(['pull', 'proj-team'], { dryRun: true, json: true, env: owner.env });
    assert.equal(dryPull.exitCode, EXIT_CODES.OK);
    assert.equal(existsSync(rmCache), false, 'dry-run must not populate permanent share cache');
    assert.deepEqual(JSON.parse(dryPull.text).imported, ['proj-a']);

    // 4. unharvested dirty local bound-project edit is preserved (skipped_diverged)
    writeSkill(join(projDir, '.agents', 'skills'), 'proj-a', 'Project skill A', 'dirty local draft');
    const dirtyPull = await runShare(['pull', 'proj-team'], { json: true, env: owner.env });
    const dpJson = JSON.parse(dirtyPull.text);
    assert.deepEqual(dpJson.skipped_diverged, ['proj-a']);
    assert.match(readFileSync(join(projDir, '.agents', 'skills', 'proj-a', 'SKILL.md'), 'utf8'), /dirty local draft/);
  });
});

test('P1-2: probeRemoteRepo fails closed on SSH/network/403 errors with SHARE_REMOTE_UNREACHABLE', async t => {
  const owner = createInitializedOwner(t);
  const { probeRemoteRepo } = await import('../src/commands/share.mjs');
  const fakeBinDir = join(owner.root, 'fake-git-bin');
  mkdirSync(fakeBinDir, { recursive: true });
  const fakeGit = join(fakeBinDir, 'git');
  const cases = [
    ['Permission denied (publickey).', 'SSH auth error'],
    ['fatal: Could not resolve host: github.com', 'DNS/network error'],
    ['remote: error: 403 Forbidden', 'HTTP 403'],
  ];
  const pathKey = Object.keys(owner.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  for (const [stderrMsg, label] of cases) {
    if (process.platform === 'win32') continue;
    writeFileSync(fakeGit, `#!/bin/sh\necho ${JSON.stringify(stderrMsg)} >&2\nexit 128\n`, { mode: 0o755 });
    const envWithFake = { ...owner.env, [pathKey]: `${fakeBinDir}:${owner.env[pathKey] || ''}` };
    const probe = await probeRemoteRepo('https://github.com/acme/private-repo.git', { env: envWithFake });
    assert.equal(probe.exists, false, `${label}: exists`);
    assert.equal(probe.notFound, false, `${label}: must not be classified as notFound`);
  }
});

test('P1-3 & P2-2: TUI cross-scope marking guard and confirm before Share remove', async t => {
  const owner = createInitializedOwner(t);
  const projDir = join(owner.home, 'FWDProject');
  mkdirSync(projDir, { recursive: true });
  writeSkill(join(owner.repoDir, 'projects', 'FWDProject', 'skills'), 'proj-a', 'Project skill A');
  owner.cfg.projects.FWDProject = projDir;
  withEnv(owner.env, () => saveConfig(owner.cfg));

  await withEnv(owner.env, async () => {
    // 1. P1-3: mark alpha (global) + proj-a (project) across tabs -> press s -> warning banner, marks preserved
    const crossIo = createScriptedIO([
      'space',                    // mark skill/alpha
      'right', 'right', 'right',  // switch to Projects tab
      'space',                    // mark project/FWDProject/proj-a
      's',                        // attempt share across scopes
      'escape',
    ], { columns: 80, rows: 24 });
    await runSkillBrowser({ io: crossIo, envOpts: { env: owner.env } });
    assert.ok(
      crossIo.frames.some(f => f.includes('Mark skills from a single scope')),
      'expected cross-scope warning banner',
    );

    // 2. P2-2: Shares -> team -> Remove share config asks confirmation (Esc cancels safely)
    await runShare(['create', 'team', owner.shareBare], { skills: 'alpha', env: owner.env });
    const rmCancelIo = createScriptedIO([
      's',                // open Shares menu
      'down', 'enter',    // select team
      'down', 'down', 'enter', // select Remove share config
      'escape',           // cancel confirmAction
      'escape', 'escape', 'escape',
    ], { columns: 80, rows: 24 });
    await runSkillBrowser({ io: rmCancelIo, envOpts: { env: owner.env } });
    assert.ok(
      rmCancelIo.frames.some(f => f.includes('Remove Share Config: team')),
      'expected confirmation dialog before removing share config',
    );
    assert.ok(loadShares(owner.cfg, { env: owner.env }).shares.team, 'Esc on confirm must preserve share config');
  });
});
