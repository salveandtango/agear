import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';

function makeMachineEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: undefined,
    AGENT_SYNC_REPO: undefined,
    AGENT_SYNC_SKILLS_DIR: undefined,
    AGENT_SYNC_SECRETS_FILE: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
}

async function asMachine(envOverrides, fn) {
  const keys = Object.keys(envOverrides);
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('E2E two-machine Git sync: editable push/pull, auto-merge, AI conflict resolution, secret block, and delete sync', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const envA = makeMachineEnv(homeA);
  const envB = makeMachineEnv(homeB);

  // 1. Machine A initializes workspace pointing at bare remote, creates a skill, syncs
  await asMachine(envA, async () => {
    const initOut = await runCli(['init', remote]);
    assert.match(initOut, /Workspace/);
    const skillDir = join(homeA, '.local', 'state', 'agear', 'repo', 'skills', 'demo-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\n---\n# Demo\nLine A\nLine B\nLine C\nLine D\nLine E\n');
    const syncOut = await runCli(['sync']);
    assert.match(syncOut, /Pushed main to origin/);
    assert.match(syncOut, /skill\/demo-skill: link/);
  });

  // 2. Machine B clones the remote and applies projection
  await asMachine(envB, async () => {
    const initOut = await runCli(['init', remote]);
    assert.match(initOut, /Workspace cloned/);
    const applyOut = await runCli(['apply']);
    assert.match(applyOut, /skill\/demo-skill: link/);
    const content = readFileSync(join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8');
    assert.match(content, /Line A/);
  });

  // 3. Machine A edits directly through ~/.agents/skills/demo-skill/SKILL.md and syncs
  await asMachine(envA, async () => {
    const target = join(homeA, '.agents', 'skills', 'demo-skill', 'SKILL.md');
    writeFileSync(target, '---\nname: demo-skill\n---\n# Demo\nLine A (from A)\nLine B\nLine C\nLine D\nLine E\n');
    await runCli(['sync']);
  });

  // 4. Machine B checks status (sees remote update), edits non-overlapping bottom line, and syncs -> auto-merges!
  await asMachine(envB, async () => {
    const st = await runCli(['status']);
    assert.match(st, /behind remote by 1 commit/);
    assert.match(st, /Remote updates.*skill\/demo-skill/);

    const target = join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md');
    writeFileSync(target, '---\nname: demo-skill\n---\n# Demo\nLine A\nLine B\nLine C\nLine D\nLine E (from B)\n');
    const syncOut = await runCli(['sync']);
    assert.match(syncOut, /Auto-merged origin\/main without conflicts/);
    const merged = readFileSync(target, 'utf8');
    assert.match(merged, /Line A \(from A\)/);
    assert.match(merged, /Line E \(from B\)/);
  });

  // 5. Pull merged state back on Machine A
  await asMachine(envA, async () => {
    const syncOut = await runCli(['sync']);
    assert.match(syncOut, /Fast-forwarded from origin\/main/);
  });

  // 6. Create a real overlapping conflict on the exact same line on A and B
  await asMachine(envA, async () => {
    const target = join(homeA, '.agents', 'skills', 'demo-skill', 'SKILL.md');
    writeFileSync(target, '---\nname: demo-skill\n---\n# Demo\nLine A (from A)\nLine B -> edited by A\nLine C\nLine D\nLine E (from B)\n');
    await runCli(['sync']);
  });

  await asMachine(envB, async () => {
    const target = join(homeB, '.agents', 'skills', 'demo-skill', 'SKILL.md');
    writeFileSync(target, '---\nname: demo-skill\n---\n# Demo\nLine A (from A)\nLine B -> edited by B\nLine C\nLine D\nLine E (from B)\n');

    const logs = [];
    const mockAi = () => [
      'Combined both A and B edits on Line B.',
      '<<<AGEAR_MERGED_START>>>',
      '---',
      'name: demo-skill',
      '---',
      '# Demo',
      'Line A (from A)',
      'Line B -> edited by A + B',
      'Line C',
      'Line D',
      'Line E (from B)',
      '',
      '<<<AGEAR_MERGED_END>>>',
    ].join('\n');

    // First: reject proposal ('n') -> leaves conflict, then --abort restores cleanly
    const rejectedOut = await runCli(['sync'], {
      detectAi: () => ({ provider: 'omp', model: 'mock' }),
      invokeAi: mockAi,
      io: { interactive: true, log: l => logs.push(l), ask: async () => 'n' },
    });
    assert.match(rejectedOut, /Unresolved conflicts remain/);
    const abortOut = await runCli(['sync', '--abort']);
    assert.match(abortOut, /Aborted in-progress merge/);

    // Second: accept AI proposal ('y') -> resolves, commits merge, pushes!
    const acceptedOut = await runCli(['sync'], {
      detectAi: () => ({ provider: 'omp', model: 'mock' }),
      invokeAi: mockAi,
      io: { interactive: true, log: l => logs.push(l), ask: async () => 'y' },
    });
    assert.match(acceptedOut, /Resolved 1 file.*ai:omp/);
    assert.match(acceptedOut, /Pushed main to origin/);
    assert.match(readFileSync(target, 'utf8'), /Line B -> edited by A \+ B/);
  });

  // 7. Secret scanner blocks accidental key leak before commit/push
  await asMachine(envA, async () => {
    await runCli(['sync']);
    assert.match(readFileSync(join(homeA, '.agents', 'skills', 'demo-skill', 'SKILL.md'), 'utf8'), /edited by A \+ B/);

    const leakFile = join(homeA, '.agents', 'skills', 'demo-skill', 'leak.txt');
    writeFileSync(leakFile, 'aws = "AKIA1234567890ABCDEF"\n');
    await assert.rejects(() => runCli(['sync']), /aws-access-key/);
    rmSync(leakFile);
  });

  // 8. Delete propagation: A deletes skill -> sync -> B syncs -> B's symlink is pruned!
  await asMachine(envA, async () => {
    rmSync(join(homeA, '.local', 'state', 'agear', 'repo', 'skills', 'demo-skill'), { recursive: true, force: true });
    const out = await runCli(['sync']);
    assert.match(out, /skill\/demo-skill: unlink/);
    assert.equal(existsSync(join(homeA, '.agents', 'skills', 'demo-skill')), false);
  });

  await asMachine(envB, async () => {
    const out = await runCli(['sync']);
    assert.match(out, /Fast-forwarded from origin\/main/);
    assert.match(out, /skill\/demo-skill: unlink/);
    assert.equal(existsSync(join(homeB, '.agents', 'skills', 'demo-skill')), false);
  });
});
