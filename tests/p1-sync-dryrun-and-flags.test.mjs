import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult, validateCommandFlags } from '../src/cli.mjs';
import { appliedFile, configFile } from '../src/core/config.mjs';
import { AgearError, EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');

const ISOLATED_ENV_KEYS = [
  'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
  'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
  'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  'NO_COLOR', 'FORCE_COLOR',
];

function setupEnv(t, prefix = 'agear-p1-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg-config');
  const xdgState = join(root, 'xdg-state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const prev = Object.fromEntries(ISOLATED_ENV_KEYS.map(k => [k, process.env[k]]));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  process.env.NO_COLOR = '1';
  delete process.env.FORCE_COLOR;
  for (const key of ['AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE']) {
    delete process.env[key];
  }
  process.env.OMP_BIN = '/nonexistent/omp';
  process.env.PI_BIN = '/nonexistent/pi';
  process.env.DSH_BIN = '/nonexistent/dsh';
  process.env.CODEX_BIN = '/nonexistent/codex';
  process.env.OPENCODE_BIN = '/nonexistent/opencode';

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    home,
    xdgConfig,
    xdgState,
    repo: join(xdgState, 'agear', 'repo'),
    agentsSkills: join(home, '.agents', 'skills'),
  };
}

const COMMAND_FLAG_CASES = {
  tui: {
    legal: ['--no-agear-skill'],
    illegal: [['-j'], ['--dry-run'], ['--force']],
  },
  onboard: {
    legal: ['--no-agear-skill'],
    illegal: [['-j'], ['--dry-run'], ['--no-fetch']],
  },
  init: {
    legal: ['--path', '/tmp/agear-x', '--path=/tmp/agear-y', '-b', 'dev', '--branch', 'dev', '--branch=inline', '--read-only', '--no-apply', '--no-agear-skill', '-j', '--json'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch'], ['-m', 'msg'], ['--pull-only']],
  },
  import: {
    legal: ['--project', 'p', '--link', '--overwrite', '--force', '-f', '-j'],
    illegal: [['--dry-run'], ['--no-fetch'], ['--adopt'], ['--no-push']],
  },
  add: {
    legal: ['--project', 'p', '--project=web', '--subpath', 'skills/foo', '--name', 'n', '--name=inline', '--ref', 'main', '--ref=main', '--branch', 'dev', '--branch=dev', '--exclude', 'a,b', '--exclude=x,y', '--no-apply', '--host', 'omp', '--skill', 's', '--skill=s', '-s', 's', '-j', '-a', 'claude-code', '-g', '-y', '--yes', '--global', '--all', '--copy'],
    illegal: [['--dry-run'], ['--force'], ['--overwrite'], ['--no-push'], ['--check']],
  },
  update: {
    legal: ['--check', '--sync', '--force', '--overwrite', '-f', '--host', 'omp', '-j'],
    illegal: [['--dry-run'], ['--no-fetch'], ['--no-push'], ['--project', 'p']],
  },
  upstream: {
    legal: ['--project', 'p', '-j'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch']],
  },
  ignore: {
    legal: ['--list', '-j'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch']],
  },
  unignore: {
    legal: ['-j'],
    illegal: [['--list'], ['--dry-run'], ['--force']],
  },
  remove: {
    legal: ['--dry-run', '--keep-local', '--project', 'p', '--force', '--overwrite', '-f', '-j'],
    illegal: [['--no-fetch'], ['--no-push'], ['--no-apply'], ['--adopt']],
  },
  eject: {
    legal: ['--restore-copies', '--dry-run', '-j', '--json'],
    illegal: [['--force'], ['--no-fetch'], ['--keep-local'], ['--no-push']],
  },
  list: {
    legal: ['--host', 'omp', '--project', 'p', '--issues', '-j', '--json'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch']],
  },
  search: {
    legal: ['--host', 'omp', '--project', 'p', '--issues', '-j', '--json'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch']],
  },
  project: {
    legal: ['--name', 'n', '--skill-dirs', 'agents', '--targets', 'agents', '--import', '--no-import', '--overwrite', '--force', '--no-apply', '--dry-run', '--to-global', '-y', '--yes', '-j'],
    illegal: [['--project', 'p'], ['--host', 'omp'], ['--no-fetch'], ['--no-push']],
  },
  env: {
    legal: ['--all', '--stdin', '--dry-run', '--force', '--overwrite', '--skill', 's', '--project', 'p', '-p', 'prof', '--profile', 'prof', '-j'],
    illegal: [['--host', 'omp'], ['--no-fetch'], ['--no-apply'], ['--delete-removed']],
  },
  status: {
    legal: ['--no-fetch', '--host', 'omp', '-j', '--json'],
    illegal: [['--overwrite'], ['--dry-run'], ['--force'], ['--no-push'], ['--read-only'], ['--pull-only']],
  },
  diff: {
    legal: ['-j', '--json'],
    illegal: [['--dry-run'], ['--no-fetch'], ['--force']],
  },
  path: {
    legal: ['-j', '--json'],
    illegal: [['--dry-run'], ['--no-fetch'], ['--host', 'omp']],
  },
  apply: {
    legal: ['--dry-run', '--host', 'omp', '--adopt', '--no-adopt', '--migrate-legacy', '--no-migrate-legacy', '--no-prune', '--force-mcp', '-j'],
    illegal: [['--force'], ['--overwrite'], ['--no-push'], ['--no-fetch'], ['--delete-removed']],
  },
  mcp: {
    legal: ['--command', 'npx', '--arg', '-y', '--url', 'https://example.com/mcp', '--header', 'Authorization=Bearer ${TOK}', '--env', 'TOK', '-p', 'mcp-demo', '--delivery', 'wrap', '--hosts', 'claude,cursor', '--no-apply', '--dry-run', '--force', '--overwrite', '-f', '-j'],
    illegal: [['--no-fetch'], ['--no-push'], ['--keep-local'], ['--delete-removed']],
  },
  sync: {
    legal: ['-m', 'msg', '--no-push', '--no-apply', '--no-adopt-new', '--delete-removed', '--restore-removed', '--with-updates', '--abort', '--no-adopt', '--adopt', '--no-prune', '--migrate-legacy', '--no-migrate-legacy', '--continue', '--host', 'omp', '-j'],
    illegal: [['--force'], ['--overwrite'], ['--no-fetch'], ['--list'], ['--stdin'], ['--dry-run'], ['--read-only']],
  },
  resolve: {
    legal: ['--dry-run', '--abort', '-j'],
    illegal: [['--force'], ['--no-fetch'], ['--stdin'], ['--no-apply']],
  },
  run: {
    legal: ['-p', 'prof', '--profile', 'prof', '--skill', 's', '-j'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch'], ['--host', 'omp']],
  },
  config: {
    legal: ['-j', '--json'],
    illegal: [['--dry-run'], ['--force'], ['--no-fetch'], ['--host', 'omp']],
  },
  doctor: {
    legal: ['--no-fetch', '-j', '--json'],
    illegal: [['--dry-run'], ['--force'], ['--host', 'omp']],
  },
  'self-update': {
    legal: ['--check', '-j', '--json'],
    illegal: [['--dry-run'], ['--no-fetch'], ['--force']],
  },
};

const COMMAND_ALIASES = {
  ls: 'list',
  find: 'search',
  rm: 'remove',
  setup: 'onboard',
  upgrade: 'self-update',
  unlink: 'eject',
};

test('command-level flag allowlist accepts legal flags and rejects unsupported flags for every command', () => {
  for (const [command, { legal, illegal }] of Object.entries(COMMAND_FLAG_CASES)) {
    assert.doesNotThrow(
      () => validateCommandFlags(command, legal),
      `legal flags were rejected for \`agear ${command}\`: ${legal.join(' ')}`,
    );
    assert.doesNotThrow(() => validateCommandFlags(command, ['-h']), `-h rejected for ${command}`);
    assert.doesNotThrow(() => validateCommandFlags(command, ['-v']), `-v rejected for ${command}`);
    for (const argv of illegal) {
      assert.throws(
        () => validateCommandFlags(command, argv),
        err => {
          assert.ok(err instanceof AgearError, `${command} ${argv.join(' ')} should throw AgearError`);
          assert.equal(err.exitCode, EXIT_CODES.ERROR);
          if (command === 'sync' && argv.includes('--dry-run')) {
            assert.equal(err.code, 'UNSUPPORTED_OPTION');
            assert.match(err.message, /agear sync --dry-run` is not supported/);
          } else {
            assert.equal(err.code, 'UNKNOWN_OPTION');
            assert.match(err.message, /Unknown option/);
            assert.match(err.message, /not supported by this command/);
          }
          return true;
        },
        `expected \`agear ${command} ${argv.join(' ')}\` to be rejected`,
      );
    }
  }

  for (const [alias, canonical] of Object.entries(COMMAND_ALIASES)) {
    const { legal, illegal } = COMMAND_FLAG_CASES[canonical];
    assert.doesNotThrow(() => validateCommandFlags(alias, legal), `legal flags rejected for alias ${alias}`);
    assert.throws(() => validateCommandFlags(alias, illegal[0]), /Unknown option|not supported/);
  }

  // Arguments after `--` belong to the child command and are never validated as agear flags.
  assert.doesNotThrow(() => validateCommandFlags('run', ['--skill', 's', '--', '--force', '--dry-run', '-j']));

  // `--pull-only` is valid on its own / with read-only-safe flags, and conflicts with write-only flags.
  assert.doesNotThrow(() => validateCommandFlags('sync', ['--pull-only', '--no-apply', '--no-prune', '--host', 'omp', '-j']));
  for (const writeFlag of [['-m', 'msg'], ['--with-updates'], ['--delete-removed'], ['--restore-removed'], ['--no-push']]) {
    assert.throws(
      () => validateCommandFlags('sync', ['--pull-only', ...writeFlag]),
      err => {
        assert.ok(err instanceof AgearError);
        assert.equal(err.code, 'UNSUPPORTED_OPTION');
        assert.equal(err.exitCode, EXIT_CODES.ERROR);
        return true;
      },
      `expected --pull-only ${writeFlag.join(' ')} to throw UNSUPPORTED_OPTION`,
    );
  }
});

test('unsupported flags fail fast through runCliResult with exit code 1 and clear guidance', async t => {
  setupEnv(t, 'agear-flag-reject-');

  const cases = [
    ['sync', '--force'],
    ['sync', '--dry-run'],
    ['add', '--dry-run'],
    ['add', '--force'],
    ['status', '--overwrite'],
    ['init', '--force'],
    ['list', '--dry-run'],
    ['doctor', '--no-push'],
    ['remove', 'skill', 'demo', '--no-fetch'],
    ['apply', '--force'],
    ['update', '--dry-run'],
    ['project', 'add', '.', '--project', 'demo'],
  ];

  for (const argv of cases) {
    await assert.rejects(
      () => runCliResult(argv),
      err => {
        assert.ok(err instanceof AgearError, `${argv.join(' ')} should throw AgearError`);
        assert.equal(err.exitCode, EXIT_CODES.ERROR);
        if (argv[0] === 'sync' && argv.includes('--dry-run')) {
          assert.equal(err.code, 'UNSUPPORTED_OPTION');
          assert.match(err.message, /not supported/);
          assert.match(err.message, /agear status --no-fetch/);
        } else {
          assert.equal(err.code, 'UNKNOWN_OPTION');
          assert.match(err.message, /Unknown option/);
          assert.match(err.message, /--help/);
        }
        return true;
      },
      `expected \`agear ${argv.join(' ')}\` to be rejected`,
    );
  }

  await assert.rejects(() => runCliResult(['status', '--totally-unknown']), /Unknown option: --totally-unknown/);
  assert.match(await runCli(['-v']), /^agear \d/);
  assert.match(await runCli(['sync', '-h']), /--no-adopt-new/);
  assert.match(await runCli(['sync', '--dry-run', '-h']), /--no-adopt-new/);
});

test('inline --key=value flags are tracked and validated by the command allowlist', async t => {
  setupEnv(t, 'agear-inline-flags-');

  assert.doesNotThrow(() => validateCommandFlags('init', ['--path=/tmp/agear-x', '--branch=dev']));
  assert.doesNotThrow(() => validateCommandFlags('add', ['--branch=dev', '--project=web', '--skill=foo', '--ref=main']));
  assert.doesNotThrow(() => validateCommandFlags('sync', ['--message=hello', '--no-push']));

  assert.throws(
    () => validateCommandFlags('status', ['--skill=foo']),
    err => {
      assert.ok(err instanceof AgearError);
      assert.equal(err.exitCode, EXIT_CODES.ERROR);
      assert.equal(err.code, 'UNKNOWN_OPTION');
      assert.match(err.message, /--skill=foo/);
      assert.match(err.message, /Unknown option/);
      return true;
    },
  );
  assert.throws(() => validateCommandFlags('sync', ['--project=x']), /--project=x/);

  // Inline boolean flags with a value still go through allowlist / validation rejection.
  assert.throws(
    () => validateCommandFlags('sync', ['--dry-run=x']),
    err => {
      assert.equal(err.code, 'UNSUPPORTED_OPTION');
      assert.match(err.message, /--dry-run=x/);
      assert.match(err.message, /not supported/);
      return true;
    },
  );
  assert.throws(
    () => validateCommandFlags('status', ['--overwrite=1']),
    err => {
      assert.equal(err.code, 'UNKNOWN_OPTION');
      assert.match(err.message, /--overwrite=1/);
      assert.match(err.message, /Unknown option/);
      return true;
    },
  );
  assert.throws(
    () => validateCommandFlags('apply', ['--dry-run=1']),
    err => {
      assert.equal(err.code, 'INVALID_OPTION_VALUE');
      assert.match(err.message, /--dry-run=1/);
      assert.match(err.message, /does not accept a value/);
      return true;
    },
  );

  await assert.rejects(
    () => runCliResult(['sync', '--dry-run=x']),
    err => {
      assert.equal(err.exitCode, 1);
      assert.equal(err.code, 'UNSUPPORTED_OPTION');
      assert.match(err.message, /--dry-run=x/);
      return true;
    },
  );
  await assert.rejects(
    () => runCliResult(['status', '--overwrite=1']),
    err => {
      assert.equal(err.exitCode, 1);
      assert.equal(err.code, 'UNKNOWN_OPTION');
      assert.match(err.message, /--overwrite=1/);
      return true;
    },
  );
});

test('legal flags still run common commands cleanly', async t => {
  const { repo } = setupEnv(t, 'agear-flag-legal-');
  const initRes = await runCliResult(['init', '--no-agear-skill', '--branch', 'main', '-j']);
  assert.equal(JSON.parse(initRes.text).ok, true);
  assert.equal(runGit(['branch', '--show-current'], { cwd: repo }).stdout.trim(), 'main');

  const statusRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(JSON.parse(statusRes.text).ok, true);
  const configRes = await runCliResult(['config', 'list', '-j']);
  assert.equal(JSON.parse(configRes.text).ok, true);
  const listRes = await runCliResult(['list', '--json']);
  assert.equal(JSON.parse(listRes.text).ok, true);
});

test('agear sync --dry-run exits 1 with zero workspace, Git, remote, config, or ledger changes', async t => {
  const { root, repo, agentsSkills } = setupEnv(t, 'agear-sync-dryrun-');
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote], { cwd: root });
  const seed = join(root, 'seed');
  runGit(['clone', remote, seed], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 't@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'base-skill'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'base-skill', 'SKILL.md'), '---\nname: base-skill\n---\n# Base v1\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'seed'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });

  await runCli(['init', remote]);

  // Pending local work that a real `agear sync` would adopt, commit, push, and apply.
  writeFileSync(
    join(repo, 'skills', 'base-skill', 'SKILL.md'),
    '---\nname: base-skill\n---\n# Base v2 local edit\n',
  );
  const pendingLocal = join(agentsSkills, 'pending-skill');
  mkdirSync(pendingLocal, { recursive: true });
  writeFileSync(join(pendingLocal, 'SKILL.md'), '---\nname: pending-skill\n---\n# Pending\n');

  const snapshot = () => ({
    head: runGit(['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(),
    repoRefs: runGit(['for-each-ref'], { cwd: repo }).stdout,
    repoStatus: runGit(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo }).stdout,
    remoteRefs: runGit(['for-each-ref'], { cwd: remote }).stdout,
    config: existsSync(configFile()) ? readFileSync(configFile(), 'utf8') : null,
    ledger: existsSync(appliedFile()) ? readFileSync(appliedFile(), 'utf8') : null,
  });

  const before = snapshot();
  assert.match(before.repoStatus, /skills\/base-skill\/SKILL\.md/, 'baseline should have a pending local edit');
  assert.equal(existsSync(join(repo, 'skills', 'pending-skill')), false);
  assert.equal(lstatSync(pendingLocal).isSymbolicLink(), false);

  await assert.rejects(
    () => runCliResult(['sync', '--dry-run']),
    err => {
      assert.ok(err instanceof AgearError);
      assert.equal(err.exitCode, EXIT_CODES.ERROR);
      assert.equal(err.code, 'UNSUPPORTED_OPTION');
      assert.match(err.message, /not supported/);
      assert.match(err.message, /agear status --no-fetch/);
      assert.match(err.message, /agear apply --dry-run/);
      return true;
    },
  );
  assert.deepEqual(snapshot(), before, 'sync --dry-run must not mutate Git, workspace, remote, config, or ledger');
  assert.equal(existsSync(join(repo, 'skills', 'pending-skill')), false, 'pending skill must not be adopted');
  assert.equal(lstatSync(pendingLocal).isSymbolicLink(), false, 'local pending skill must stay untouched');

  // CLI binary contract: exit code 1 and JSON error envelope.
  const binRes = spawnSync(process.execPath, [BIN_PATH, 'sync', '--dry-run', '-j'], {
    encoding: 'utf8',
    env: process.env,
  });
  assert.equal(binRes.status, 1);
  const payload = JSON.parse(binRes.stdout);
  assert.equal(payload.schema_version, 1);
  assert.equal(payload.ok, false);
  assert.equal(payload.code, 'UNSUPPORTED_OPTION');
  assert.match(payload.error, /not supported/);
  assert.deepEqual(payload.next_actions.map(a => a.command), ['agear status --no-fetch', 'agear apply --dry-run']);
  assert.deepEqual(snapshot(), before, 'CLI sync --dry-run must remain side-effect free');

  // The recommended read-only alternative keeps working.
  const statusRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(JSON.parse(statusRes.text).ok, true);
});

test('agear init -b <branch> sets the branch and keeps following flags intact', async t => {
  const { root, repo } = setupEnv(t, 'agear-init-flag-');

  await runCli(['init', '-b', 'feature-x', '--no-agear-skill']);
  assert.equal(runGit(['branch', '--show-current'], { cwd: repo }).stdout.trim(), 'feature-x');
  assert.equal((await runCli(['config', 'get', 'branch'])).trim(), 'feature-x');

  // Long-form --branch must keep working identically.
  const repo2 = join(root, 'repo-long-branch');
  await runCli(['init', '--branch', 'feature-y', '--path', repo2, '--no-agear-skill']);
  assert.equal(runGit(['branch', '--show-current'], { cwd: repo2 }).stdout.trim(), 'feature-y');
  assert.equal((await runCli(['config', 'get', 'branch'])).trim(), 'feature-y');

  // Missing or flag-like values fail cleanly instead of swallowing the next flag.
  await assert.rejects(() => runCliResult(['init', '-b']), /Missing value for option: -b/);
  await assert.rejects(() => runCliResult(['init', '-b', '--no-apply']), /Missing value for option: -b/);

  // Invalid branch names are rejected before creating any workspace directory.
  const badPath = join(root, 'bad-branch-repo');
  await assert.rejects(
    () => runCliResult(['init', '-b', 'bad..branch', '--path', badPath]),
    /Invalid Git branch/,
  );
  assert.equal(existsSync(badPath), false);
});

test('agear init -b <branch> clones the requested remote branch', async t => {
  const { root, repo } = setupEnv(t, 'agear-init-b-clone-');
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote], { cwd: root });
  const seed = join(root, 'seed');
  runGit(['clone', remote, seed], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 't@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'base-skill'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'base-skill', 'SKILL.md'), '---\nname: base-skill\n---\n# Main version\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'main seed'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });
  runGit(['checkout', '-b', 'dev'], { cwd: seed });
  writeFileSync(join(seed, 'skills', 'base-skill', 'SKILL.md'), '---\nname: base-skill\n---\n# Dev version\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'dev seed'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'dev'], { cwd: seed });

  const res = await runCliResult(['init', remote, '-b', 'dev', '--no-agear-skill', '-j']);
  assert.equal(JSON.parse(res.text).ok, true);
  assert.equal(runGit(['branch', '--show-current'], { cwd: repo }).stdout.trim(), 'dev');
  assert.match(readFileSync(join(repo, 'skills', 'base-skill', 'SKILL.md'), 'utf8'), /Dev version/);
});

test('agear add accepts --branch and --branch= and forwards the selected branch', async t => {
  const { root, repo } = setupEnv(t, 'agear-add-branch-p1-');
  await runCli(['init', '--no-agear-skill']);

  const bare = join(root, 'upstream.git');
  const seed = join(root, 'seed');
  runGit(['init', '--bare', '-b', 'main', bare], { cwd: root });
  runGit(['clone', bare, seed], { cwd: root });
  runGit(['config', 'user.name', 'tester'], { cwd: seed });
  runGit(['config', 'user.email', 't@example.com'], { cwd: seed });
  mkdirSync(join(seed, 'skills', 'from-main'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'from-main', 'SKILL.md'), '---\nname: from-main\n---\n# main\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'main skill'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'main'], { cwd: seed });
  runGit(['checkout', '-b', 'dev'], { cwd: seed });
  rmSync(join(seed, 'skills', 'from-main'), { recursive: true, force: true });
  mkdirSync(join(seed, 'skills', 'from-dev'), { recursive: true });
  writeFileSync(join(seed, 'skills', 'from-dev', 'SKILL.md'), '---\nname: from-dev\n---\n# dev\n');
  runGit(['add', '-A'], { cwd: seed });
  runGit(['commit', '-m', 'dev skill'], { cwd: seed });
  runGit(['push', '-u', 'origin', 'dev'], { cwd: seed });

  const devRes = await runCliResult(['add', bare, '--branch', 'dev', '--no-apply', '-j']);
  assert.equal(JSON.parse(devRes.text).ok, true);
  assert.match(readFileSync(join(repo, 'skills', 'from-dev', 'SKILL.md'), 'utf8'), /# dev/);
  assert.equal(existsSync(join(repo, 'skills', 'from-main')), false);
  let upstreams = JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8'));
  assert.equal(upstreams.skills['from-dev'].ref, 'dev');

  const mainRes = await runCliResult(['add', bare, '--branch=main', '--no-apply', '-j']);
  assert.equal(JSON.parse(mainRes.text).ok, true);
  assert.match(readFileSync(join(repo, 'skills', 'from-main', 'SKILL.md'), 'utf8'), /# main/);
  upstreams = JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8'));
  assert.equal(upstreams.skills['from-main'].ref, 'main');
});
