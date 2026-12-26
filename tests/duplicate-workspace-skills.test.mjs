import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';
import { MAX_SKILL_MD_BYTES } from '../src/core/workspace-skills.mjs';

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
  assert.match(statusHuman.text, /Content differs from the global db-report \(local: \d{4}-\d{2}-\d{2}, global: \d{4}-\d{2}-\d{2}\); this workspace is not bound to Agear and local files were not changed\./);
  assert.match(statusHuman.text, /Next: bind it with `agear project add \.`, or rename\/remove the local copy\./);

  const statusJsonRes = await runCliResult(['status', '--no-fetch', '-j'], { cwd: workspace });
  assert.equal(statusJsonRes.exitCode, EXIT_CODES.OK);
  const statusJson = JSON.parse(statusJsonRes.text);
  assert.equal(statusJson.duplicateWorkspaceSkills.length, 1);
  const hit0 = statusJson.duplicateWorkspaceSkills[0];
  assert.equal(hit0.id, 'db-report');
  assert.equal(hit0.path, '.claude/skills/db-report/SKILL.md');
  assert.equal(hit0.content, 'diverged');
  assert.equal(hit0.local_hash, sha(crlfBytes));
  assert.equal(hit0.global_hash, sha(lfBytes));
  assert.ok(hit0.local_mtime !== undefined);
  assert.ok(hit0.global_mtime !== undefined);
  assert.ok(['git', 'fs'].includes(hit0.global_mtime_source));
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
