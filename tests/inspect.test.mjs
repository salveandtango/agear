import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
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

test('agear path prints raw workspace directory without ANSI or extra prose', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-path-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const env = baseMachineEnv(home, { FORCE_COLOR: '1' });
  withIsolatedEnv(t, env);

  await runCli(['init']);
  const expectedRepo = join(home, '.local', 'state', 'agear', 'repo');

  const out = await runCli(['path']);
  assert.equal(out, expectedRepo);
  assert.doesNotMatch(out, /\x1b\[/);

  const sub = spawnSync(process.execPath, [BIN_PATH, 'path'], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, `${expectedRepo}\n`);
  assert.equal(sub.stderr, '');

  const help = await runCli(['path', '-h']);
  assert.match(help, /Usage:\s+agear path/);
  assert.match(help, /cd "\$\(agear path\)"/);
});

test('agear diff errors before init, reports clean state after sync, and exposes help text', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-diff-clean-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const mainHelp = await runCli(['-h']);
  assert.match(mainHelp, /diff \[filter\]/);
  assert.match(mainHelp, /\bpath\b/);

  const diffHelp = await runCli(['diff', '-h']);
  assert.match(diffHelp, /Usage:\s+agear diff \[filter\]/);

  await assert.rejects(() => runCli(['diff']), /Run `agear init` first/);

  await runCli(['init']);
  await runCli(['sync']);

  const cleanOut = await runCli(['diff']);
  assert.match(cleanOut, /No uncommitted workspace or bound-project changes/);
});

test('agear diff renders workspace edits, deletions, untracked files (pre- and post-commit), and binary placeholders', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-diff-repo-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // 1. Brand-new repo before first commit (!hasHead): untracked skill + binary + gitignored file
  mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v1\n');
  writeFileSync(join(repo, 'skills', 'alpha', 'extra.txt'), 'keep me\n');
  writeFileSync(join(repo, 'skills', 'alpha', '.DS_Store'), 'ignored-noise');
  writeFileSync(join(repo, 'skills', 'alpha', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

  const preCommitDiff = await runCli(['diff']);
  assert.match(preCommitDiff, /skills\/alpha\/SKILL\.md/);
  assert.match(preCommitDiff, /--- \/dev\/null/);
  assert.match(preCommitDiff, /\+\+\+ b\/skills\/alpha\/SKILL\.md/);
  assert.match(preCommitDiff, /\+# Alpha v1/);
  assert.match(preCommitDiff, /\[binary file added\]/);
  assert.doesNotMatch(preCommitDiff, /\x00/);
  assert.doesNotMatch(preCommitDiff, /skills\/alpha\/\.DS_Store/);
  assert.doesNotMatch(preCommitDiff, /ignored-noise/);
  assert.match(preCommitDiff, /agear sync/);

  // Commit everything via sync, then introduce modified, deleted, untracked, and modified binary files
  await runCli(['sync']);
  assert.match(await runCli(['diff']), /No uncommitted workspace or bound-project changes/);

  writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v2\n');
  rmSync(join(repo, 'skills', 'alpha', 'extra.txt'));
  writeFileSync(join(repo, 'skills', 'alpha', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99, 0x88, 0x77]));
  mkdirSync(join(repo, 'skills', 'beta'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n# Brand new beta\n');

  const postCommitDiff = await runCli(['diff']);
  assert.match(postCommitDiff, /--- a\/skills\/alpha\/SKILL\.md/);
  assert.match(postCommitDiff, /\+\+\+ b\/skills\/alpha\/SKILL\.md/);
  assert.match(postCommitDiff, /-# Alpha v1/);
  assert.match(postCommitDiff, /\+# Alpha v2/);

  assert.match(postCommitDiff, /--- a\/skills\/alpha\/extra\.txt/);
  assert.match(postCommitDiff, /\+\+\+ \/dev\/null/);
  assert.match(postCommitDiff, /-keep me/);

  assert.match(postCommitDiff, /skills\/alpha\/icon\.png/);
  assert.match(postCommitDiff, /\[binary file changed\]/);
  assert.doesNotMatch(postCommitDiff, /\x00/);

  assert.match(postCommitDiff, /--- \/dev\/null/);
  assert.match(postCommitDiff, /\+\+\+ b\/skills\/beta\/SKILL\.md/);
  assert.match(postCommitDiff, /\+# Brand new beta/);
});

test('agear diff shows bound-project local-modified (files & skill dirs) and unmanaged-conflict items', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-diff-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localProj = join(root, 'MyApp');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(localProj, '.claude'), { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoProj = join(repo, 'projects', 'MyApp');
  mkdirSync(join(repoProj, 'skills', 'app-skill'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v1\n');
  mkdirSync(join(repoProj, 'files'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Agents v1\n');
  writeFileSync(join(repoProj, 'files', 'NOTES.md'), '# Notes v1\n');

  await runCli(['project', 'bind', 'MyApp', localProj]);
  await runCli(['sync']);

  // 1. One-sided local edits (both file and skill dir; edit both .agents and .claude identically for app-skill)
  writeFileSync(join(localProj, 'AGENTS.md'), '# Agents v2 (local)\n');
  writeFileSync(join(localProj, '.agents', 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v2 (local)\n');
  writeFileSync(join(localProj, '.claude', 'skills', 'app-skill', 'SKILL.md'), '---\nname: app-skill\n---\n# Skill v2 (local)\n');

  const localModDiff = await runCli(['diff']);
  assert.match(localModDiff, /project\/MyApp\/file\/AGENTS\.md \(local-modified\)/);
  assert.match(localModDiff, /--- repo\/MyApp\/AGENTS\.md/);
  assert.match(localModDiff, /\+\+\+ local\/MyApp\/AGENTS\.md/);
  assert.match(localModDiff, /-# Agents v1/);
  assert.match(localModDiff, /\+# Agents v2 \(local\)/);

  assert.match(localModDiff, /project\/MyApp\/skill\/app-skill \(local-modified\)/);
  assert.match(localModDiff, /--- repo\/MyApp\/app-skill\/SKILL\.md/);
  assert.match(localModDiff, /\+\+\+ local\/MyApp\/app-skill\/SKILL\.md/);
  assert.match(localModDiff, /-# Skill v1/);
  assert.match(localModDiff, /\+# Skill v2 \(local\)/);
  // Deduplicated identical dual-target edit should appear once
  assert.equal(localModDiff.match(/project\/MyApp\/skill\/app-skill \(local-modified\)/g)?.length, 1);
  assert.match(localModDiff, /agear sync/);

  // 2. Two-sided divergent edit on NOTES.md triggers unmanaged-conflict in diff
  writeFileSync(join(repoProj, 'files', 'NOTES.md'), '# Notes repo v2\n');
  writeFileSync(join(localProj, 'NOTES.md'), '# Notes local v2\n');

  const conflictDiff = await runCli(['diff']);
  assert.match(conflictDiff, /projects\/MyApp\/files\/NOTES\.md/);
  assert.match(conflictDiff, /project\/MyApp\/file\/NOTES\.md \(unmanaged-conflict\)/);
  assert.match(conflictDiff, /-# Notes repo v2/);
  assert.match(conflictDiff, /\+# Notes local v2/);
  assert.match(conflictDiff, /agear apply --dry-run/);
});

test('agear diff [filter] narrows output case-insensitively across repo units and bound projects, and reports non-matches', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-diff-filter-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localProj = join(root, 'DemoProj');
  mkdirSync(home, { recursive: true });
  mkdirSync(localProj, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  mkdirSync(join(repo, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v1\n');
  mkdirSync(join(repo, 'skills', 'gamma'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'gamma', 'SKILL.md'), '---\nname: gamma\n---\n# Gamma v1\n');
  mkdirSync(join(repo, 'projects', 'DemoProj', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'DemoProj', 'files', 'AGENTS.md'), '# Demo v1\n');

  await runCli(['project', 'bind', 'DemoProj', localProj]);
  await runCli(['sync']);

  // Dirty both workspace skills AND bound-project file
  writeFileSync(join(repo, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n# Alpha v2\n');
  writeFileSync(join(repo, 'skills', 'gamma', 'SKILL.md'), '---\nname: gamma\n---\n# Gamma v2\n');
  writeFileSync(join(localProj, 'AGENTS.md'), '# Demo v2 (local)\n');

  // Filter by unit / skill id case-insensitively
  const alphaOnly = await runCli(['diff', 'SKILL/ALPHA']);
  assert.match(alphaOnly, /skills\/alpha\/SKILL\.md/);
  assert.doesNotMatch(alphaOnly, /skills\/gamma\/SKILL\.md/);
  assert.doesNotMatch(alphaOnly, /DemoProj/);

  // Filter by bound project name / file
  const projOnly = await runCli(['diff', 'demoproj']);
  assert.match(projOnly, /project\/DemoProj\/file\/AGENTS\.md \(local-modified\)/);
  assert.doesNotMatch(projOnly, /skills\/alpha/);
  assert.doesNotMatch(projOnly, /skills\/gamma/);

  // Non-matching filter reports cleanly and points back to unfiltered `agear diff`
  const noMatch = await runCli(['diff', 'does-not-exist']);
  assert.match(noMatch, /No changes matching "does-not-exist"/);
  assert.match(noMatch, /agear diff/);
});

test('agear diff respects FORCE_COLOR=1 and NO_COLOR uniformly across unified diffs and UI chrome', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-diff-color-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const envBase = baseMachineEnv(home);
  withIsolatedEnv(t, envBase);

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'color-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'color-skill', 'SKILL.md'), '---\nname: color-skill\n---\n# Old\n');
  await runCli(['sync']);

  writeFileSync(join(repo, 'skills', 'color-skill', 'SKILL.md'), '---\nname: color-skill\n---\n# New\n');

  const colored = spawnSync(process.execPath, [BIN_PATH, 'diff'], {
    encoding: 'utf8',
    env: { ...process.env, ...envBase, FORCE_COLOR: '1' },
  });
  assert.equal(colored.status, 0, colored.stderr);
  assert.match(colored.stdout, /\x1b\[32m\+# New\x1b\[0m/);
  assert.match(colored.stdout, /\x1b\[31m-# Old\x1b\[0m/);
  assert.match(colored.stdout, /\x1b\[36m@@/);

  const plain = spawnSync(process.execPath, [BIN_PATH, 'diff'], {
    encoding: 'utf8',
    env: { ...process.env, ...envBase, NO_COLOR: '1' },
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /\x1b\[/);
  assert.equal(plain.stdout, stripAnsi(colored.stdout));
});

test('agear update post-update review hint references agear diff instead of git -C diff', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-update-hint-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  const bare = join(root, 'up.git');
  const work = join(root, 'up-work');
  runGit(['init', '--bare', '-b', 'main', bare]);
  runGit(['clone', bare, work]);
  runGit(['config', 'user.name', 'author'], { cwd: work });
  runGit(['config', 'user.email', 'author@example.com'], { cwd: work });
  mkdirSync(join(work, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(work, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n# v1\n');
  runGit(['add', '-A'], { cwd: work });
  runGit(['commit', '-m', 'v1'], { cwd: work });
  runGit(['push', '-u', 'origin', 'main'], { cwd: work });

  await runCli(['init']);
  await runCli(['add', bare, '--name', 'demo']);
  await runCli(['sync']);

  writeFileSync(join(work, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n# v2\n');
  runGit(['add', '-A'], { cwd: work });
  runGit(['commit', '-m', 'v2'], { cwd: work });
  runGit(['push'], { cwd: work });

  const updateOut = await runCli(['update']);
  assert.match(updateOut, /Review changes with agear diff/);
  assert.doesNotMatch(updateOut, /git -C/);

  const diffAfterUpdate = await runCli(['diff', 'demo']);
  assert.match(diffAfterUpdate, /-# v1/);
  assert.match(diffAfterUpdate, /\+# v2/);
});





