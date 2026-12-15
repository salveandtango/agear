import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';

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

function makeUpstreamRepo(root, name) {
  const bare = join(root, `${name}.git`);
  const work = join(root, `${name}-work`);
  runGit(['init', '--bare', '-b', 'main', bare]);
  runGit(['clone', bare, work]);
  runGit(['config', 'user.name', 'author'], { cwd: work });
  runGit(['config', 'user.email', 'author@example.com'], { cwd: work });
  return { bare, work };
}

test('add, update --check, update (with exclude preservation), and upstream import-lock work end-to-end', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-upstream-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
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

  // Create a multi-skill upstream Git repo (like mattpocock/skills)
  const up = makeUpstreamRepo(root, 'author-skills');
  mkdirSync(join(up.work, 'skills', 'alpha', 'assets'), { recursive: true });
  writeFileSync(join(up.work, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v1\n');
  writeFileSync(join(up.work, 'skills', 'alpha', 'assets', 'huge.bin'), 'should-be-excluded');
  mkdirSync(join(up.work, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(up.work, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n# Beta v1\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'v1'], { cwd: up.work });
  runGit(['push', '-u', 'origin', 'main'], { cwd: up.work });

  // Initialize user's personal sync repo + remote
  const personalRemote = join(root, 'personal.git');
  runGit(['init', '--bare', '-b', 'main', personalRemote]);
  await runCli(['init', personalRemote]);

  // 1. Add alpha with --exclude assets
  const addOut = await runCli(['add', up.bare, '--name', 'alpha', '--exclude', 'assets']);
  assert.match(addOut, /Added 1 skill\(s\)/);
  assert.match(addOut, /skill\/alpha/);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  assert.equal(existsSync(join(repo, 'skills', 'alpha', 'assets')), false);
  assert.match(readFileSync(join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf8'), /Alpha v1/);

  // 2. Also simulate an existing skill imported from ~/.agents/.skill-lock.json (beta)
  mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n# Beta v1\n');
  const lockPath = join(home, '.agents', '.skill-lock.json');
  writeFileSync(lockPath, JSON.stringify({
    version: 3,
    skills: {
      beta: {
        source: 'author/skills',
        sourceType: 'github',
        sourceUrl: up.bare,
        skillPath: 'skills/beta/SKILL.md',
        skillFolderHash: 'abc123',
      },
      missing: {
        source: 'author/skills',
        sourceType: 'github',
        sourceUrl: up.bare,
        skillPath: 'skills/missing/SKILL.md',
      },
    },
  }));
  const lockOut = await runCli(['upstream', 'import-lock']);
  assert.match(lockOut, /Imported 1 upstream source/);
  assert.match(lockOut, /Skipped 1 entry/);

  // Check list
  const listOut = await runCli(['upstream', 'list']);
  assert.match(listOut, /alpha:/);
  assert.match(listOut, /beta:/);

  // 3. Upstream author updates alpha to v2 (leaving beta unchanged!)
  writeFileSync(join(up.work, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v2 from author!\n');
  runGit(['add', '-A'], { cwd: up.work });
  runGit(['commit', '-m', 'alpha v2'], { cwd: up.work });
  runGit(['push'], { cwd: up.work });

  // 4. `update --check` reports available updates without touching local files
  const checkOut = await runCli(['update', '--check']);
  assert.match(checkOut, /Updates available \(2\)/);
  assert.match(readFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), 'utf8'), /Alpha v1/);

  // 5. `update --sync` fetches once for both skills, updates alpha (still excluding assets!), marks beta unchanged, and pushes!
  const updateOut = await runCli(['update', '--sync']);
  assert.match(updateOut, /Updated \(1\)/);
  assert.match(updateOut, /skill\/alpha/);
  assert.match(updateOut, /Unchanged \/ up to date \(1\): beta/);
  assert.match(updateOut, /Pushed main to origin/);
  assert.match(readFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), 'utf8'), /Alpha v2 from author!/);
  assert.equal(existsSync(join(repo, 'skills', 'alpha', 'assets')), false);

  // 6. Second `update --check` reports everything up to date
  const checkAfter = await runCli(['update', '--check']);
  assert.match(checkAfter, /All tracked upstream skills are up to date/);
});
