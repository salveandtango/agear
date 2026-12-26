import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { runGit } from '../src/core/git.mjs';
import { stripAnsi } from '../src/core/ui.mjs';
import {
  formatDuplicateWorkspaceSkillsText,
  latestTreeMtimeIso,
  MAX_SKILL_MD_BYTES,
  resolveGlobalSkillMtime,
} from '../src/core/workspace-skills.mjs';
import { createNodeScriptBin } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withIsolatedEnv(t, overrides) {
  const keys = new Set([
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
    'NO_COLOR', 'FORCE_COLOR', 'AGEAR_NO_UPDATE_CHECK',
    ...Object.keys(overrides),
  ]);
  const prev = Object.fromEntries([...keys].map(k => [k, process.env[k]]));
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
    NO_COLOR: '1',
    AGEAR_NO_UPDATE_CHECK: '1',
  };
}

function sha(content) {
  return `sha256:${createHash('sha256').update(Buffer.from(content)).digest('hex')}`;
}

test('duplicateWorkspaceSkills detects identical vs diverged raw bytes (LF vs CRLF), skips safely, emits POSIX paths, and never enters next_actions', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-dup-ws-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'unbound-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  const exactBytes = '---\nname: code-review\n---\n# Review\n';
  const lfBytes = '---\nname: db-report\n---\n# DB\n';
  const crlfBytes = '---\r\nname: db-report\r\n---\r\n# DB\r\n';
  const ignoredBytes = '---\nname: ignored-one\n---\n# Ignored\n';

  mkdirSync(join(repo, 'skills', 'code-review'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'code-review', 'SKILL.md'), exactBytes);
  mkdirSync(join(repo, 'skills', 'db-report'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'db-report', 'SKILL.md'), lfBytes);
  mkdirSync(join(repo, 'skills', 'ignored-one'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'ignored-one', 'SKILL.md'), ignoredBytes);
  mkdirSync(join(repo, 'skills', 'big-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'big-skill', 'SKILL.md'), '---\nname: big-skill\n---\n');
  await runCli(['ignore', 'ignored-one']);

  // Single duplicate in .claude/skills (CRLF vs LF -> diverged!).
  mkdirSync(join(workspace, '.claude', 'skills', 'db-report'), { recursive: true });
  writeFileSync(join(workspace, '.claude', 'skills', 'db-report', 'SKILL.md'), crlfBytes);
  // Ignored skill must not warn.
  mkdirSync(join(workspace, '.agents', 'skills', 'ignored-one'), { recursive: true });
  writeFileSync(join(workspace, '.agents', 'skills', 'ignored-one', 'SKILL.md'), ignoredBytes);
  // Oversized SKILL.md (> 1 MiB) must be skipped safely.
  mkdirSync(join(workspace, '.cursor', 'skills', 'big-skill'), { recursive: true });
  writeFileSync(join(workspace, '.cursor', 'skills', 'big-skill', 'SKILL.md'), 'x'.repeat(MAX_SKILL_MD_BYTES + 16));
  // Nested under node_modules must never be scanned.
  mkdirSync(join(workspace, 'node_modules', 'pkg', '.claude', 'skills', 'code-review'), { recursive: true });
  writeFileSync(join(workspace, 'node_modules', 'pkg', '.claude', 'skills', 'code-review', 'SKILL.md'), exactBytes);
  // Broken / cyclic symlink must be skipped safely.
  mkdirSync(join(workspace, '.opencode', 'skills'), { recursive: true });
  try {
    symlinkSync(join(workspace, '.opencode', 'skills', 'code-review'), join(workspace, '.opencode', 'skills', 'code-review'));
  } catch {
    // Ignore on restricted environments without symlink permissions.
  }

  // Single-item human output across status, doctor, sync, sync --pull-only.
  const statusHuman = await runCliResult(['status', '--no-fetch'], { cwd: workspace });
  assert.equal(statusHuman.exitCode, EXIT_CODES.OK);
  assert.match(statusHuman.text, /! Duplicate workspace skill: db-report \(\.claude\/skills\/db-report\/SKILL\.md\)/);
  assert.match(statusHuman.text, /Content differs from the global db-report; this workspace is not bound to Agear and local files were not changed\./);
  assert.match(statusHuman.text, /Next: bind it with `agear project add \.`, or rename\/remove the local copy\./);

  const statusJsonRes = await runCliResult(['status', '--no-fetch', '-j'], { cwd: workspace });
  assert.equal(statusJsonRes.exitCode, EXIT_CODES.OK);
  const statusJson = JSON.parse(statusJsonRes.text);
  assert.equal(statusJson.duplicateWorkspaceSkills.length, 1);
  const firstHit = statusJson.duplicateWorkspaceSkills[0];
  assert.equal(firstHit.id, 'db-report');
  assert.equal(firstHit.path, '.claude/skills/db-report/SKILL.md');
  assert.equal(firstHit.content, 'diverged');
  assert.equal(firstHit.local_hash, sha(crlfBytes));
  assert.equal(firstHit.global_hash, sha(lfBytes));
  assert.match(firstHit.local_mtime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.match(firstHit.global_mtime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(['git', 'fs'].includes(firstHit.global_mtime_source));
  assert.ok(statusJson.warnings.some(w => w.includes('db-report')));
  assert.ok(!(statusJson.next_actions ?? []).some(a => /project add/i.test(a.command)));

  // Now add identical duplicate in .agents/skills -> multi-item output.
  mkdirSync(join(workspace, '.agents', 'skills', 'code-review'), { recursive: true });
  writeFileSync(join(workspace, '.agents', 'skills', 'code-review', 'SKILL.md'), exactBytes);

  const syncRes = await runCliResult(['sync', '--pull-only', '-j'], { cwd: workspace });
  assert.equal(syncRes.exitCode, EXIT_CODES.OK);
  const syncJson = JSON.parse(syncRes.text);
  assert.equal(syncJson.duplicateWorkspaceSkills.length, 2);
  assert.equal(syncJson.duplicateWorkspaceSkills[0].content, 'identical');
  assert.equal(syncJson.duplicateWorkspaceSkills[1].content, 'diverged');
  assert.ok(syncJson.duplicateWorkspaceSkills.every(d => !d.path.includes('\\')));
  assert.ok(!(syncJson.next_actions ?? []).some(a => /project add/i.test(a.command)));
  // Local files remain untouched.
  assert.equal(readFileSync(join(workspace, '.claude', 'skills', 'db-report', 'SKILL.md'), 'utf8'), crlfBytes);

  // Skip conditions: $HOME, inside repoPath, bound project root & subdir.
  mkdirSync(join(home, '.claude', 'skills', 'code-review'), { recursive: true });
  writeFileSync(join(home, '.claude', 'skills', 'code-review', 'SKILL.md'), exactBytes);
  const homeStatus = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'], { cwd: home })).text);
  assert.deepEqual(homeStatus.duplicateWorkspaceSkills, []);

  const repoStatus = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'], { cwd: repo })).text);
  assert.deepEqual(repoStatus.duplicateWorkspaceSkills, []);

  const boundDir = join(root, 'bound-proj');
  const boundSub = join(boundDir, 'packages', 'web');
  mkdirSync(join(boundDir, '.claude', 'skills', 'code-review'), { recursive: true });
  writeFileSync(join(boundDir, '.claude', 'skills', 'code-review', 'SKILL.md'), exactBytes);
  mkdirSync(join(boundSub, '.claude', 'skills', 'db-report'), { recursive: true });
  writeFileSync(join(boundSub, '.claude', 'skills', 'db-report', 'SKILL.md'), lfBytes);
  await runCli(['project', 'bind', 'bound-proj', boundDir]);
  const boundStatus = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'], { cwd: boundSub })).text);
  assert.deepEqual(boundStatus.duplicateWorkspaceSkills, []);
});

test('duplicateWorkspaceSkills caps status/sync output at 5 entries while doctor shows all entries without altering exit code', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-dup-cap-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'many-dups');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  for (let i = 1; i <= 7; i += 1) {
    const id = `dup-skill-${i}`;
    mkdirSync(join(repo, 'skills', id), { recursive: true });
    writeFileSync(join(repo, 'skills', id, 'SKILL.md'), `---\nname: ${id}\n---\n# global\n`);
    const targetSub = i % 2 === 0 ? '.cursor/skills' : '.opencode/skills';
    mkdirSync(join(workspace, targetSub, id), { recursive: true });
    writeFileSync(join(workspace, targetSub, id, 'SKILL.md'), `---\nname: ${id}\n---\n# ${i <= 3 ? 'global' : 'local'}\n`);
  }
  await runCli(['sync'], { cwd: home });

  const statusText = await runCli(['status', '--no-fetch'], { cwd: workspace });
  assert.match(statusText, /! Duplicate workspace skills found \(not bound to Agear; files left untouched\):/);
  assert.match(statusText, /… and 2 more \(run agear doctor for the full list\)\./);
  assert.match(statusText, /Next: bind this project with `agear project add \.`, or rename\/remove the local copies\./);
  assert.doesNotMatch(statusText, /dup-skill-7/);

  const syncRes = await runCliResult(['sync', '--pull-only'], { cwd: workspace });
  assert.equal(syncRes.exitCode, EXIT_CODES.OK);
  assert.match(syncRes.text, /… and 2 more \(run agear doctor for the full list\)\./);

  const doctorRes = await runCliResult(['doctor', '--no-fetch'], { cwd: workspace });
  assert.match(doctorRes.text, /dup-skill-1/);
  assert.match(doctorRes.text, /dup-skill-7/);
  assert.doesNotMatch(doctorRes.text, /… and 2 more/);

  const doctorJson = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'], { cwd: workspace })).text);
  assert.equal(doctorJson.duplicateWorkspaceSkills.length, 7);
  assert.equal(doctorJson.warnings.length, 7);
  assert.equal(doctorJson.next_actions, undefined);
});

test('bundled skills/agear/SKILL.md includes collaborator sharing and duplicate workspace skill sections', () => {
  const text = readFileSync(join(ROOT, 'skills', 'agear', 'SKILL.md'), 'utf8');
  assert.match(text, /^## Share a repo with collaborators \(optional, GitHub \+ `gh`\)$/m);
  assert.match(text, /agear init <url> --read-only/);
  assert.match(text, /agear config set syncMode read-only/);
  assert.match(text, /DELETE repos\/<owner>\/<repo>\/collaborators\/<username>/);
  assert.match(text, /^## Duplicate workspace skill warnings$/m);
  assert.match(text, /duplicateWorkspaceSkills/);
  assert.match(text, /explicit consent/i);
});

test('duplicateWorkspaceSkills reports tree-max local_mtime, git vs fs global_mtime, guards NaN, and dims dates on diverged items only', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-dup-mtime-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'app');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Seed committed global skill with explicit Git committer date
  const gitSkillDir = join(repo, 'skills', 'git-dated');
  mkdirSync(gitSkillDir, { recursive: true });
  writeFileSync(join(gitSkillDir, 'SKILL.md'), '---\nname: git-dated\n---\n# global v1\n');
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'seed git-dated'], {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2026-12-20T08:30:00+08:00',
      GIT_COMMITTER_DATE: '2026-12-20T08:30:00+08:00',
    },
  });
  const committedFsTime = new Date('2026-12-01T00:00:00.000Z');
  utimesSync(join(gitSkillDir, 'SKILL.md'), committedFsTime, committedFsTime);

  // Seed uncommitted global skill -> must fall back to 'fs'
  const fsSkillDir = join(repo, 'skills', 'fs-dated');
  mkdirSync(fsSkillDir, { recursive: true });
  const fsGlobalMd = join(fsSkillDir, 'SKILL.md');
  writeFileSync(fsGlobalMd, '---\nname: fs-dated\n---\n# global uncommitted\n');
  const fsGlobalTime = new Date('2026-12-18T12:00:00.000Z');
  utimesSync(fsGlobalMd, fsGlobalTime, fsGlobalTime);

  // Local workspace copies:
  // 1) git-dated diverged, with SKILL.md older than scripts/helper.sh
  const localGitDir = join(workspace, '.claude', 'skills', 'git-dated');
  mkdirSync(join(localGitDir, 'scripts'), { recursive: true });
  writeFileSync(join(localGitDir, 'SKILL.md'), '---\nname: git-dated\n---\n# local edit\n');
  writeFileSync(join(localGitDir, 'scripts', 'helper.sh'), '#!/bin/sh\necho hi\n');
  const olderTime = new Date('2026-12-10T00:00:00.000Z');
  const newerScriptTime = new Date('2026-12-25T15:00:00.000Z');
  utimesSync(join(localGitDir, 'SKILL.md'), olderTime, olderTime);
  utimesSync(join(localGitDir, 'scripts', 'helper.sh'), newerScriptTime, newerScriptTime);

  // 2) fs-dated identical -> no date hint in human output
  const localFsDir = join(workspace, '.claude', 'skills', 'fs-dated');
  mkdirSync(localFsDir, { recursive: true });
  writeFileSync(join(localFsDir, 'SKILL.md'), '---\nname: fs-dated\n---\n# global uncommitted\n');

  const statusJsonRes = await runCliResult(['status', '--no-fetch', '-j'], { cwd: workspace });
  assert.equal(statusJsonRes.exitCode, EXIT_CODES.OK);
  const statusJson = JSON.parse(statusJsonRes.text);
  const byId = Object.fromEntries(statusJson.duplicateWorkspaceSkills.map(d => [d.id, d]));

  assert.equal(byId['git-dated'].content, 'diverged');
  assert.equal(byId['git-dated'].local_mtime, '2026-12-25T15:00:00.000Z');
  assert.equal(byId['git-dated'].global_mtime, '2026-12-20T00:30:00.000Z');
  assert.equal(byId['git-dated'].global_mtime_source, 'git');

  assert.equal(byId['fs-dated'].content, 'identical');
  assert.equal(byId['fs-dated'].global_mtime, '2026-12-18T12:00:00.000Z');
  assert.equal(byId['fs-dated'].global_mtime_source, 'fs');

  // Verify latestTreeMtimeIso ignores node_modules/.git
  mkdirSync(join(localGitDir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(localGitDir, 'node_modules', 'dep', 'index.js'), 'x');
  const futureTime = new Date('2030-01-01T00:00:00.000Z');
  utimesSync(join(localGitDir, 'node_modules', 'dep', 'index.js'), futureTime, futureTime);
  assert.equal(latestTreeMtimeIso(localGitDir), '2026-12-25T15:00:00.000Z');

  // Garbage git output & non-zero exit must never throw RangeError (NaN guard -> fallback to fs)
  const garbageGit = createNodeScriptBin(
    join(root, 'garbage-git'),
    'git',
    "process.stdout.write('not-a-valid-iso-date\\n'); process.exit(0);\n",
  );
  const failGit = createNodeScriptBin(
    join(root, 'fail-git'),
    'git',
    "process.stderr.write('boom\\n'); process.exit(128);\n",
  );
  assert.deepEqual(
    resolveGlobalSkillMtime(repo, 'fs-dated', fsSkillDir, { env: { ...process.env, AGEAR_GIT_BIN: garbageGit } }),
    { mtime: '2026-12-18T12:00:00.000Z', source: 'fs' },
  );
  assert.deepEqual(
    resolveGlobalSkillMtime(repo, 'fs-dated', fsSkillDir, { env: { ...process.env, AGEAR_GIT_BIN: failGit } }),
    { mtime: '2026-12-18T12:00:00.000Z', source: 'fs' },
  );

  // Human output dims short dates for diverged items and omits dates for identical items
  const prevForce = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  });

  const multiText = formatDuplicateWorkspaceSkillsText(statusJson.duplicateWorkspaceSkills);
  const multiPlain = stripAnsi(multiText);
  assert.match(multiText, /\x1b\[2m\(local 2026-12-25 vs global 2026-12-20\)\x1b\[0m/);
  const fsLine = multiPlain.split('\n').find(l => l.includes('fs-dated'));
  assert.doesNotMatch(fsLine, /\(local /);

  const singleText = formatDuplicateWorkspaceSkillsText([byId['git-dated']]);
  assert.match(singleText, /\x1b\[2m\(local 2026-12-25 vs global 2026-12-20\)\x1b\[0m/);
});
