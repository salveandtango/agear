import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { createProgress, formatSampleList, matchesQuery, stripAnsi, style } from '../src/core/ui.mjs';

test('ui helpers matchesQuery and formatSampleList handle filtering, custom formatters, and truncation', t => {
  assert.equal(matchesQuery(null, ['anything']), true);
  assert.equal(matchesQuery('', ['anything']), true);
  assert.equal(matchesQuery('sql', [null, 123, 'SQLite runner']), true);
  assert.equal(matchesQuery('SQL', ['sqlite runner']), true);
  assert.equal(matchesQuery('missing', ['alpha', undefined]), false);

  assert.equal(formatSampleList(['a', 'b', 'c']), 'a, b, c');
  assert.equal(formatSampleList(['a', 'b', 'c', 'd', 'e', 'f']), 'a, b, c, d, e (+1 more)');
  assert.equal(
    formatSampleList([{ id: 'x' }, { id: 'y' }, { id: 'z' }], 2, item => item.id),
    'x, y (+1 more)'
  );

  const prevForce = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  });

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const styled = formatSampleList(['a', 'b', 'c'], 2, item => style.bold(item), {
    separator: style.dim(', '),
    dimMore: true,
  });
  assert.match(styled, /\x1b\[/);
  assert.equal(stripAnsi(styled), 'a, b (+1 more)');
});

test('ui module emits ANSI styles when FORCE_COLOR=1 and stays plain when disabled', t => {
  const prevForce = process.env.FORCE_COLOR;
  const prevNoColor = process.env.NO_COLOR;
  t.after(() => {
    if (prevForce === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = prevForce;
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
  });

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const colored = style.title('agear');
  assert.match(colored, /\x1b\[/);
  assert.equal(stripAnsi(colored), 'agear');

  process.env.FORCE_COLOR = '0';
  const plain = style.title('agear');
  assert.equal(plain, 'agear');
});

test('init, status, import, and apply guide users clearly when local skills dir is messy', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-onboard-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const skillsDir = join(home, '.agents', 'skills');
  mkdirSync(skillsDir, { recursive: true });

  // 1. A valid untracked local skill
  mkdirSync(join(skillsDir, 'useful-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'useful-skill', 'SKILL.md'), '---\nname: useful-skill\n---\n# Useful\n');

  // 2. A messy folder missing SKILL.md
  mkdirSync(join(skillsDir, 'random-folder'), { recursive: true });
  writeFileSync(join(skillsDir, 'random-folder', 'notes.txt'), 'not a skill\n');

  // 3. A broken symlink
  symlinkSync('/nonexistent/target/dir', join(skillsDir, 'dead-link'));

  // 4. A stray file
  writeFileSync(join(skillsDir, 'README.txt'), 'stray file\n');

  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  delete process.env.AGEAR_REPO;
  delete process.env.AGEAR_SKILLS_DIR;
  delete process.env.AGEAR_SECRETS_FILE;
  delete process.env.AGENT_SYNC_REPO;
  delete process.env.AGENT_SYNC_SKILLS_DIR;
  delete process.env.AGENT_SYNC_SECRETS_FILE;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // `init` surfaces untracked skills, messy entries, and exact repo/skills path guidance
  const initOut = await runCli(['init']);
  assert.match(initOut, /Local skills directory notice/);
  assert.match(initOut, /useful-skill/);
  assert.match(initOut, /random-folder \(missing-SKILL\.md\)/);
  assert.match(initOut, /dead-link \(broken-symlink\)/);
  assert.match(initOut, /README\.txt \(not-a-directory\)/);
  assert.match(initOut, /agear import skills --link/);
  assert.match(initOut, /repo\/skills/);

  // `status` also audits messy & untracked local skills
  const statusOut = await runCli(['status']);
  assert.match(statusOut, /Local skills audit/);
  assert.match(statusOut, /Untracked local skills \(1\): useful-skill/);
  assert.match(statusOut, /Non-skill \/ messy entries \(3\)/);

  // `import skills --link` imports the valid skill and explicitly reports ignored messy entries
  const importOut = await runCli(['import', 'skills', '--link']);
  assert.match(importOut, /Imported 1 skill/);
  assert.match(importOut, /Ignored 3 non-skill \/ messy entry/);
  assert.match(importOut, /random-folder \(missing-SKILL\.md\)/);

  // `apply` still reminds about remaining messy entries cleanly
  const applyOut = await runCli(['apply']);
  assert.match(applyOut, /Tips & Next steps/);
  assert.match(applyOut, /3 non-skill \/ messy local entry/);
});

test('status and apply surface project unmanaged-conflict with dry-run & AI prompt and ignore __pycache__', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-conflict-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const projectDir = join(root, 'my-proj');
  mkdirSync(home, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  delete process.env.AGEAR_REPO;
  delete process.env.AGEAR_SKILLS_DIR;
  delete process.env.AGEAR_SECRETS_FILE;
  delete process.env.AGENT_SYNC_REPO;
  delete process.env.AGENT_SYNC_SKILLS_DIR;
  delete process.env.AGENT_SYNC_SECRETS_FILE;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const repoSkill = join(repo, 'projects', 'demo', 'skills', 'demo-skill');
  mkdirSync(repoSkill, { recursive: true });
  writeFileSync(join(repoSkill, 'SKILL.md'), '---\nname: demo-skill\n---\n# Repo version\n');

  await runCli(['project', 'bind', 'demo', projectDir]);
  await runCli(['sync']);

  // Creating __pycache__ inside local skill copy must NOT trigger unmanaged-conflict
  const pycacheDir = join(projectDir, '.agents', 'skills', 'demo-skill', 'scripts', '__pycache__');
  mkdirSync(pycacheDir, { recursive: true });
  writeFileSync(join(pycacheDir, 'mod.cpython-314.pyc'), 'fake-pyc');
  const cleanStatus = await runCli(['status', '--no-fetch']);
  assert.match(cleanStatus, /1 synced/);
  assert.doesNotMatch(cleanStatus, /unmanaged-conflict/);

  // Independent edits on both repo and local sides trigger unmanaged-conflict in status and apply with copyable AI prompt
  writeFileSync(join(repoSkill, 'SKILL.md'), '---\nname: demo-skill\n---\n# Repo edit\n');
  writeFileSync(join(projectDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\n---\n# Local edit\n');
  const conflictStatus = await runCli(['status', '--no-fetch']);
  assert.match(conflictStatus, /unmanaged-conflict/);
  assert.match(conflictStatus, /skill\/demo-skill/);
  assert.doesNotMatch(conflictStatus, /Everything is synced and projected/);
  assert.match(conflictStatus, /agear apply --dry-run/);
  assert.match(conflictStatus, /Help me inspect and resolve these agear conflicts/);

  const conflictApply = await runCli(['apply', '--dry-run']);
  assert.match(conflictApply, /1 conflict\(s\) protected/);
  assert.match(conflictApply, /Help me inspect and resolve these agear conflicts/);
});

test('createProgress renders spinner frames and clears cleanly, and sync/apply emit progress steps', async t => {
  const chunks = [];
  const fakeStream = {
    isTTY: true,
    columns: 80,
    write(chunk) { chunks.push(chunk); },
  };
  const prog = createProgress({ stream: fakeStream, enabled: true });
  prog.update('Step 1...');
  prog.update('Step 2...');
  prog.stop();
  const joined = chunks.join('');
  assert.match(joined, /⠋.*Step 1/);
  assert.match(joined, /⠙.*Step 2/);
  assert.ok(joined.endsWith('\r\x1b[2K'));

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-prog-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });

  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  delete process.env.AGEAR_REPO;
  delete process.env.AGEAR_SKILLS_DIR;
  delete process.env.AGEAR_SECRETS_FILE;
  delete process.env.AGENT_SYNC_REPO;
  delete process.env.AGENT_SYNC_SKILLS_DIR;
  delete process.env.AGENT_SYNC_SECRETS_FILE;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await runCli(['init']);
  const events = [];
  await runCli(['sync'], { onProgress: msg => events.push(msg) });
  assert.ok(events.some(m => /Checking local workspace changes/.test(m)), `expected sync check event, got: ${events.join(' | ')}`);
  assert.ok(events.some(m => /Projecting skills/.test(m)), `expected apply skills event, got: ${events.join(' | ')}`);
  assert.ok(events.some(m => /Auditing local skills/.test(m)), `expected audit event, got: ${events.join(' | ')}`);
});
