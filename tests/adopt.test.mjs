import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { configFile, loadApplied, loadConfig } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';

function withIsolatedEnv(t, home, extra = {}) {
  const overrides = {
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
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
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

function writeSkill(dir, id, body = `# ${id}\n`) {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(join(dir, id, 'SKILL.md'), `---\nname: ${id}\n---\n${body}`);
}

function setup(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, home);
  return { root, home, repo: join(home, '.local', 'state', 'agear', 'repo') };
}

test('sync auto-adopts new skills from every global skillTarget, links them back, inherits npx skills upstreams, and pushes', async t => {
  const { root, home, repo } = setup(t, 'agear-adopt-global-');
  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);
  await runCli(['init', remote, '--no-agear-skill']);
  await runCli(['config', 'set', 'skillTargets', 'agents,claude']);

  const agents = join(home, '.agents', 'skills');
  const claude = join(home, '.claude', 'skills');
  // `npx skills add` style: canonical copy in ~/.agents/skills, alias symlink in ~/.claude/skills, lockfile entry
  writeSkill(agents, 'npx-skill', '# From npx skills\n');
  mkdirSync(claude, { recursive: true });
  symlinkSync(join(agents, 'npx-skill'), join(claude, 'npx-skill'));
  writeFileSync(join(home, '.agents', '.skill-lock.json'), JSON.stringify({
    version: 3,
    skills: {
      'npx-skill': {
        source: 'acme/agent-skills',
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/agent-skills.git',
        skillPath: 'skills/npx-skill/SKILL.md',
        skillFolderHash: 'abc123',
      },
    },
  }));
  // AI-created skill dropped straight into the Claude Code target only
  writeSkill(claude, 'ai-made', '# Created by an agent\n');
  // Messy entries are never adopted
  mkdirSync(join(agents, 'not-a-skill'), { recursive: true });
  writeFileSync(join(agents, 'not-a-skill', 'notes.txt'), 'nope\n');

  // Preview via status (human + JSON)
  const statusText = await runCli(['status', '--no-fetch']);
  assert.match(statusText, /Next sync will adopt/);
  assert.match(statusText, /2 new skill\(s\):[\s\S]*• ai-made[\s\S]*• npx-skill/);
  assert.match(statusText, /It will also adopt 2 new skill\(s\)/);
  const statusJson = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  assert.deepEqual(statusJson.will_adopt.map(w => w.id).sort(), ['ai-made', 'npx-skill']);
  assert.equal(statusJson.next_actions[0].command, 'agear sync');

  const res = await runCliResult(['sync', '-j']);
  assert.equal(res.exitCode, 0);
  const payload = JSON.parse(res.text);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.adopted.map(a => `${a.scope}:${a.id}`).sort(), ['global:ai-made', 'global:npx-skill']);
  assert.equal(payload.adopted.find(a => a.id === 'ai-made').source, join(claude, 'ai-made'));
  assert.deepEqual(payload.inherited_upstreams.map(u => u.id), ['npx-skill']);

  // Repo has the copies; local dirs became managed symlinks; alias symlink still resolves to the repo
  assert.match(readFileSync(join(repo, 'skills', 'npx-skill', 'SKILL.md'), 'utf8'), /From npx skills/);
  assert.match(readFileSync(join(repo, 'skills', 'ai-made', 'SKILL.md'), 'utf8'), /Created by an agent/);
  assert.equal(lstatSync(join(agents, 'npx-skill')).isSymbolicLink(), true);
  assert.equal(realpathSync(join(agents, 'npx-skill')), realpathSync(join(repo, 'skills', 'npx-skill')));
  assert.equal(realpathSync(join(claude, 'npx-skill')), realpathSync(join(repo, 'skills', 'npx-skill')));
  assert.equal(lstatSync(join(claude, 'ai-made')).isSymbolicLink(), true);
  assert.equal(realpathSync(join(agents, 'ai-made')), realpathSync(join(repo, 'skills', 'ai-made')));
  assert.equal(existsSync(join(repo, 'skills', 'not-a-skill')), false);

  const upstreams = JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8'));
  assert.equal(upstreams.skills['npx-skill'].source, 'acme/agent-skills');
  assert.equal(upstreams.skills['npx-skill'].subpath, 'skills/npx-skill');
  assert.equal(upstreams.skills['ai-made'], undefined);

  // Committed and pushed
  const remoteFiles = runGit(['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main']).stdout;
  assert.match(remoteFiles, /skills\/ai-made\/SKILL\.md/);
  assert.match(remoteFiles, /skills\/npx-skill\/SKILL\.md/);

  // Idempotent: nothing left to adopt
  const again = JSON.parse(await runCli(['sync', '-j']));
  assert.deepEqual(again.adopted, []);
  const after = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  assert.deepEqual(after.will_adopt, []);

  // Human output wording
  writeSkill(agents, 'third-one');
  const human = await runCli(['sync']);
  assert.match(human, /Adopted 1 new skill\(s\): third-one/);
});

test('auto-adopt never overwrites repo skills, skips same-id copies that differ, honors --no-adopt-new, and blocks secrets with exit 3', async t => {
  const { home, repo } = setup(t, 'agear-adopt-conflict-');
  await runCli(['init']);
  await runCli(['config', 'set', 'skillTargets', 'agents,claude']);
  const agents = join(home, '.agents', 'skills');
  const claude = join(home, '.claude', 'skills');

  // 1. Repo already has "shared"; local copy differs -> not overwritten, existing conflict flow (exit 2)
  writeSkill(join(repo, 'skills'), 'shared', '# Repo version\n');
  runGit(['add', '-A'], { cwd: repo });
  runGit(['commit', '-m', 'seed shared'], { cwd: repo });
  writeSkill(agents, 'shared', '# Local version\n');

  // 2. Same id in two targets with different content -> reported conflict, skipped
  writeSkill(agents, 'twin', '# Twin A\n');
  writeSkill(claude, 'twin', '# Twin B\n');

  // 3. Same id in two targets with identical content -> adopted once, both linked
  writeSkill(agents, 'same', '# Same\n');
  writeSkill(claude, 'same', '# Same\n');

  // --no-adopt-new leaves everything alone
  const skipped = JSON.parse((await runCliResult(['sync', '--no-adopt-new', '--no-apply', '-j'])).text);
  assert.equal(skipped.adopted, undefined);
  assert.equal(existsSync(join(repo, 'skills', 'same')), false);

  const status = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  assert.deepEqual(status.will_adopt.map(w => w.id), ['same']);
  assert.deepEqual(status.adopt_conflicts.map(c => c.id), ['twin']);

  const res = await runCliResult(['sync', '-j']);
  const payload = JSON.parse(res.text);
  assert.deepEqual(payload.adopted.map(a => a.id), ['same']);
  assert.deepEqual(payload.adopt_conflicts.map(c => c.id), ['twin']);
  assert.equal(payload.adopt_conflicts[0].reason, 'conflicting-local-copies');
  assert.equal(res.exitCode, 2, 'differing local copy of an existing repo skill stays in the conflict flow');
  assert.ok(payload.conflicts.some(c => /shared/.test(c.id)), JSON.stringify(payload.conflicts));

  assert.match(readFileSync(join(repo, 'skills', 'shared', 'SKILL.md'), 'utf8'), /Repo version/);
  assert.match(readFileSync(join(agents, 'shared', 'SKILL.md'), 'utf8'), /Local version/);
  assert.equal(lstatSync(join(agents, 'shared')).isSymbolicLink(), false);
  assert.equal(existsSync(join(repo, 'skills', 'twin')), false);
  assert.equal(lstatSync(join(agents, 'twin')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(agents, 'same')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(claude, 'same')).isSymbolicLink(), true);

  const human = await runCli(['sync']);
  assert.match(human, /Not adopted — different local copies of the same skill \(1\): twin/);

  // 4. A secret inside a new skill blocks the sync (exit 3) before anything is copied or relinked
  writeSkill(agents, 'leaky', `# Leaky\nconst key = "AKIA${'A'.repeat(16)}";\n`);
  await assert.rejects(
    () => runCliResult(['sync', '-j']),
    err => err.exitCode === 3 && err.code === 'SECRET_DETECTED' && /skills\/leaky\/SKILL\.md/.test(err.message),
  );
  assert.equal(existsSync(join(repo, 'skills', 'leaky')), false);
  assert.equal(lstatSync(join(agents, 'leaky')).isSymbolicLink(), false);
});

test('ignore list is machine-local: ignore/unignore/--list/-j and config get|set hide skills from adoption and untracked reports', async t => {
  const { home, repo } = setup(t, 'agear-adopt-ignore-');
  await runCli(['init']);
  assert.match(await runCli(['ignore', '-h']), /machine-local config/);
  assert.match(await runCli(['unignore', '-h']), /adopts them again/);
  assert.match(await runCli(['sync', '-h']), /--no-adopt-new/);
  assert.match(await runCli(['project', 'add', '-h']), /--targets/);
  assert.match(await runCli(['--help']), /ignore \[id\.\.\.\|--list\]/);
  const agents = join(home, '.agents', 'skills');
  writeSkill(agents, 'scratch');
  writeSkill(agents, 'keeper');

  const added = JSON.parse(await runCli(['ignore', 'scratch', 'project/demo/wip', '-j']));
  assert.equal(added.ok, true);
  assert.deepEqual(added.added, ['scratch', 'project/demo/wip']);
  assert.deepEqual(loadConfig().ignoredSkills, ['project/demo/wip', 'scratch']);
  assert.deepEqual(JSON.parse(readFileSync(configFile(), 'utf8')).ignoredSkills, ['project/demo/wip', 'scratch']);
  assert.match(await runCli(['ignore', '--list']), /scratch/);
  assert.deepEqual(JSON.parse(await runCli(['ignore', '--list', '-j'])).ignoredSkills, ['project/demo/wip', 'scratch']);
  assert.equal(await runCli(['config', 'get', 'ignoredSkills']), 'project/demo/wip,scratch');
  await assert.rejects(() => runCli(['ignore', 'Bad Id!']), /Invalid ignore entry/);

  const status = await runCli(['status', '--no-fetch']);
  assert.doesNotMatch(status, /Untracked local skills \(\d+\):[^\n]*scratch/);
  assert.match(status, /1 ignored on this machine/);
  const doctor = JSON.parse(await runCli(['doctor', '--no-fetch', '--json'], { noExitCode: true }));
  const hygiene = doctor.checks.find(c => c.id === 'skills.hygiene');
  assert.doesNotMatch(hygiene.detail, /scratch/);
  assert.match(hygiene.detail, /keeper/);

  const synced = JSON.parse(await runCli(['sync', '-j']));
  assert.deepEqual(synced.adopted.map(a => a.id), ['keeper']);
  assert.equal(existsSync(join(repo, 'skills', 'scratch')), false);
  assert.equal(lstatSync(join(agents, 'scratch')).isSymbolicLink(), false);
  // Never committed to the synced repo
  assert.doesNotMatch(runGit(['ls-files'], { cwd: repo }).stdout, /ignored|v2-config/);
  assert.doesNotMatch(runGit(['grep', '-l', 'scratch'], { cwd: repo, allowFailure: true }).stdout ?? '', /./);

  // config set supports +/- and none
  await runCli(['config', 'set', 'ignoredSkills', '+other,-project/demo/wip']);
  assert.deepEqual(loadConfig().ignoredSkills, ['other', 'scratch']);

  const removed = JSON.parse(await runCli(['unignore', 'scratch', 'missing', '-j']));
  assert.deepEqual(removed.removed, ['scratch']);
  assert.deepEqual(removed.notFound, ['missing']);
  const adoptedNow = JSON.parse(await runCli(['sync', '-j']));
  assert.deepEqual(adoptedNow.adopted.map(a => a.id), ['scratch']);

  await runCli(['config', 'set', 'ignoredSkills', 'none']);
  assert.deepEqual(loadConfig().ignoredSkills, []);
  assert.equal(JSON.parse(readFileSync(configFile(), 'utf8')).ignoredSkills, undefined);
});

test('sync adopts new skills in bound project skill dirs as managed copies; project/<name>/<id> ignore entries apply per project', async t => {
  const { root, repo } = setup(t, 'agear-adopt-project-');
  const app = join(root, 'app');
  mkdirSync(join(app, '.git'), { recursive: true });
  writeSkill(join(app, '.agents', 'skills'), 'existing');
  mkdirSync(join(app, '.claude', 'skills'), { recursive: true });

  await runCli(['init']);
  const addOut = await runCli(['project', 'add', app]);
  assert.match(addOut, /Configured project "app"/);
  // Detected dirs equal the auto default (.agents/skills + .claude/skills), so the project stays in auto mode
  assert.match(addOut, /\.agents\/skills, \.claude\/skills \(auto\)/);
  assert.equal(loadConfig().projectSkillTargets.app, undefined);
  await runCli(['sync']);

  // An AI tool writes a new skill into the project's Claude dir, plus one the user wants to keep local
  writeSkill(join(app, '.claude', 'skills'), 'fresh-proj', '# Fresh\n');
  writeSkill(join(app, '.claude', 'skills'), 'local-only');
  await runCli(['ignore', 'project/app/local-only']);

  const payload = JSON.parse(await runCli(['sync', '-j']));
  assert.deepEqual(payload.adopted.map(a => `${a.scope}:${a.project}/${a.id}`), ['project:app/fresh-proj']);
  assert.equal(payload.adopted[0].repoPath, 'projects/app/skills/fresh-proj');
  assert.match(readFileSync(join(repo, 'projects', 'app', 'skills', 'fresh-proj', 'SKILL.md'), 'utf8'), /Fresh/);
  assert.equal(existsSync(join(repo, 'projects', 'app', 'skills', 'local-only')), false);
  // Mirrored to the other project skill dir by apply, and tracked in the ledger as a managed copy
  assert.equal(existsSync(join(app, '.agents', 'skills', 'fresh-proj', 'SKILL.md')), true);
  const ledgerKeys = Object.keys(loadApplied().projects.app.skills);
  assert.ok(ledgerKeys.includes(`${join(app, '.claude', 'skills')}:fresh-proj`));
  assert.ok(ledgerKeys.includes(`${join(app, '.agents', 'skills')}:fresh-proj`));

  const status = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  assert.deepEqual(status.will_adopt, []);
  assert.equal(status.ok, true);

  // Removing a project skill whose local copy was edited keeps the copy and ignores it, so sync does not resurrect it
  writeFileSync(join(app, '.claude', 'skills', 'fresh-proj', 'SKILL.md'), '---\nname: fresh-proj\n---\n# Local edit\n');
  writeFileSync(join(app, '.agents', 'skills', 'fresh-proj', 'SKILL.md'), '---\nname: fresh-proj\n---\n# Local edit\n');
  const rm = await runCli(['remove', 'project', 'app/fresh-proj']);
  assert.match(rm, /ignored on this machine/);
  assert.ok(loadConfig().ignoredSkills.includes('project/app/fresh-proj'));
  const afterRm = JSON.parse(await runCli(['sync', '-j']));
  assert.deepEqual(afterRm.adopted, []);
  assert.equal(existsSync(join(repo, 'projects', 'app', 'skills', 'fresh-proj')), false);
});

test('auto-adopt handles a skillTarget that is a symlink to another target (same physical skill adopted once)', async t => {
  const { root, home, repo } = setup(t, 'agear-adopt-linked-target-');
  await runCli(['init']);
  const agents = join(home, '.agents', 'skills');
  mkdirSync(agents, { recursive: true });
  const linkedTarget = join(root, 'linked-skills');
  symlinkSync(agents, linkedTarget);
  await runCli(['config', 'set', 'skillTargets', `agents,${linkedTarget}`]);
  writeSkill(agents, 'shared-phys');

  const res = await runCliResult(['sync', '-j']);
  const payload = JSON.parse(res.text);
  assert.equal(res.exitCode, 0, res.text);
  assert.deepEqual(payload.adopted.map(a => a.id), ['shared-phys']);
  assert.equal(realpathSync(join(linkedTarget, 'shared-phys')), realpathSync(join(repo, 'skills', 'shared-phys')));
});

test('import skills records npx skills GitHub upstreams from ~/.agents/.skill-lock.json automatically', async t => {
  const { root, home, repo } = setup(t, 'agear-import-lock-');
  await runCli(['init']);
  const src = join(root, 'elsewhere');
  writeSkill(src, 'gh-skill');
  writeSkill(src, 'plain-skill');
  mkdirSync(join(home, '.agents'), { recursive: true });
  writeFileSync(join(home, '.agents', '.skill-lock.json'), JSON.stringify({
    version: 3,
    skills: {
      'gh-skill': { source: 'org/repo', sourceType: 'github', sourceUrl: 'https://github.com/org/repo.git', skillPath: 'gh-skill/SKILL.md' },
      'plain-skill': { source: './local', sourceType: 'local' },
    },
  }));
  const out = await runCli(['import', 'skills', src]);
  assert.match(out, /Imported 2 skill/);
  assert.match(out, /Tracked upstream from ~\/\.agents\/\.skill-lock\.json: gh-skill \(org\/repo\)/);
  const upstreams = JSON.parse(readFileSync(join(repo, 'upstreams.json'), 'utf8'));
  assert.equal(upstreams.skills['gh-skill'].url, 'https://github.com/org/repo.git');
  assert.equal(upstreams.skills['gh-skill'].subpath, 'gh-skill');
  assert.equal(upstreams.skills['plain-skill'], undefined);
});

test('project add infers the project from one path: root, ".", .claude/skills, custom skill dir, single skill, re-run, and errors', async t => {
  const { root, home, repo } = setup(t, 'agear-proj-infer-');
  await runCli(['init']);

  // a) Root with no skill dirs -> name = basename, auto default (.agents/skills)
  const bare = join(root, 'bare-app');
  mkdirSync(join(bare, '.git'), { recursive: true });
  const prevCwd = process.cwd();
  process.chdir(bare);
  t.after(() => process.chdir(prevCwd));
  const dotOut = await runCli(['project', 'add', '.']);
  process.chdir(prevCwd);
  assert.match(dotOut, /Configured project "bare-app"/);
  assert.match(dotOut, /\.agents\/skills \(auto\)/);
  assert.equal(loadConfig().projects['bare-app'], bare);
  assert.equal(loadConfig().projectSkillTargets['bare-app'], undefined);

  // b) Root with only .claude/skills -> that dir detected
  const claudeOnly = join(root, 'claude-only');
  writeSkill(join(claudeOnly, '.claude', 'skills'), 'c-skill');
  await runCli(['project', 'add', claudeOnly]);
  assert.deepEqual(loadConfig().projectSkillTargets['claude-only'], ['.claude/skills']);
  assert.equal(existsSync(join(repo, 'projects', 'claude-only', 'skills', 'c-skill', 'SKILL.md')), true);

  // c) Pasting <root>/.cursor/skills infers <root> (no .git needed) and registers the dir
  const cursorApp = join(root, 'cursor-app');
  writeSkill(join(cursorApp, '.cursor', 'skills'), 'cur-skill');
  const cursorJson = JSON.parse(await runCli(['project', 'add', join(cursorApp, '.cursor', 'skills'), '-j']));
  assert.equal(cursorJson.name, 'cursor-app');
  assert.equal(cursorJson.localDir, cursorApp);
  assert.equal(cursorJson.inferredFrom, 'skills-dir');
  assert.deepEqual(cursorJson.skillTargets, ['.cursor/skills']);

  // d) Custom skill dir -> nearest .git ancestor is the root; default .agents/skills kept alongside
  const mono = join(root, 'mono');
  mkdirSync(join(mono, '.git'), { recursive: true });
  writeSkill(join(mono, 'docs', 'ai-skills'), 'doc-skill');
  const monoOut = await runCli(['project', 'add', join(mono, 'docs', 'ai-skills')]);
  assert.match(monoOut, /Inferred root:/);
  assert.deepEqual(loadConfig().projectSkillTargets.mono, ['.agents/skills', 'docs/ai-skills']);
  assert.equal(existsSync(join(mono, '.agents', 'skills', 'doc-skill', 'SKILL.md')), true);

  // e) Single skill folder inside an already-bound project's new dir -> adds the dir, idempotent re-import
  writeSkill(join(mono, 'tools', 'skills'), 'tool-skill');
  const singleOut = await runCli(['project', 'add', join(mono, 'tools', 'skills', 'tool-skill')]);
  assert.match(singleOut, /Updated project "mono"/);
  assert.deepEqual(loadConfig().projectSkillTargets.mono, ['.agents/skills', 'docs/ai-skills', 'tools/skills']);
  assert.equal(existsSync(join(repo, 'projects', 'mono', 'skills', 'tool-skill', 'SKILL.md')), true);
  const rerun = await runCli(['project', 'add', mono]);
  assert.match(rerun, /Updated project "mono"/);
  assert.deepEqual(loadConfig().projectSkillTargets.mono, ['.agents/skills', 'docs/ai-skills', 'tools/skills']);
  assert.equal(Object.keys(loadConfig().projects).filter(n => n === 'mono').length, 1);

  // f) --name and --targets still override inference
  const custom = join(root, 'custom-root');
  mkdirSync(custom, { recursive: true });
  await runCli(['project', 'add', custom, '--name', 'Renamed', '--targets', 'agents,opencode']);
  assert.equal(loadConfig().projects.Renamed, custom);
  assert.deepEqual(loadConfig().projectSkillTargets.Renamed, ['.agents/skills', '.opencode/skills']);
  await assert.rejects(() => runCli(['project', 'add', mono, '--name', 'other']), /already bound as project "mono"/);

  // g) Errors: global skill target, and a skill dir whose root cannot be inferred
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  await assert.rejects(() => runCli(['project', 'add', join(home, '.agents', 'skills')]), /global skill target/);
  const orphan = join(root, 'loose', 'my-skills');
  writeSkill(orphan, 'lonely');
  await assert.rejects(() => runCli(['project', 'add', orphan]), /Could not infer the project root/);

  // h) rename keeps binding, skill dirs, and repo folder in sync
  const renamed = await runCli(['project', 'rename', 'mono', 'monorepo']);
  assert.match(renamed, /Renamed project "mono" → "monorepo"/);
  const cfg = loadConfig();
  assert.equal(cfg.projects.monorepo, mono);
  assert.equal(cfg.projects.mono, undefined);
  assert.deepEqual(cfg.projectSkillTargets.monorepo, ['.agents/skills', 'docs/ai-skills', 'tools/skills']);
  assert.equal(existsSync(join(repo, 'projects', 'monorepo', 'skills', 'doc-skill', 'SKILL.md')), true);
  assert.equal(existsSync(join(repo, 'projects', 'mono')), false);
  assert.ok(loadApplied().projects.monorepo);
  const statusAfter = JSON.parse(await runCli(['status', '--no-fetch', '-j']));
  const monoReport = statusAfter.projects.find(p => p.name === 'monorepo');
  assert.ok(monoReport.items.every(i => i.status === 'synced'), JSON.stringify(monoReport.items));
});
