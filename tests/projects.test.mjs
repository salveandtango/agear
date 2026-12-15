import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';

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

test('project bind/apply converts legacy symlinks into in-workspace managed copies (agy-compatible), updates, and prunes', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-project-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const legacyPi = join(root, 'pi-config', 'projects', 'DemoProj');
  const localProj = join(root, 'DemoProj');
  mkdirSync(join(legacyPi, '.agents', 'skills', 'proj-skill-a'), { recursive: true });
  writeFileSync(join(legacyPi, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A\n');
  writeFileSync(join(legacyPi, 'AGENTS.md'), '# Project Agents\n');
  writeFileSync(join(legacyPi, '.agents', 'README.md'), '# Agents Readme\n');

  mkdirSync(join(localProj, '.agents'), { recursive: true });
  mkdirSync(join(localProj, '.omp', 'extensions'), { recursive: true });
  symlinkSync(join(legacyPi, '.agents', 'skills'), join(localProj, '.agents', 'skills'));
  symlinkSync(join(legacyPi, '.agents', 'README.md'), join(localProj, '.agents', 'README.md'));
  symlinkSync(join(legacyPi, 'AGENTS.md'), join(localProj, 'AGENTS.md'));
  writeFileSync(join(localProj, '.omp', 'extensions', 'proj-git.ts'), 'export default () => 1;\n');
  writeFileSync(join(localProj, 'CUSTOM.md'), 'local modified version\n');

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

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  const repoProj = join(repo, 'projects', 'DemoProj');
  mkdirSync(join(repoProj, 'skills', 'proj-skill-a'), { recursive: true });
  writeFileSync(join(repoProj, 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A\n');
  mkdirSync(join(repoProj, 'extensions', 'omp'), { recursive: true });
  writeFileSync(join(repoProj, 'extensions', 'omp', 'proj-git.ts'), 'export default () => 1;\n');
  mkdirSync(join(repoProj, 'files', '.agents'), { recursive: true });
  writeFileSync(join(repoProj, 'files', 'AGENTS.md'), '# Project Agents\n');
  writeFileSync(join(repoProj, 'files', '.agents', 'README.md'), '# Agents Readme\n');
  writeFileSync(join(repoProj, 'files', 'CUSTOM.md'), 'repo version\n');

  assert.match(await runCli(['project', '-h']), /bind <name> <local-dir>/);
  assert.match(await runCli(['project', 'bind', '-h']), /in-workspace managed copies/);

  const bindOut = await runCli(['project', 'bind', 'DemoProj', localProj]);
  assert.match(bindOut, /Bound project "DemoProj"/);

  const applyDry = await runCli(['apply', '--dry-run']);
  assert.match(applyDry, /skipped-legacy-dir/);
  assert.equal(lstatSync(join(localProj, '.agents', 'skills')).isSymbolicLink(), true);

  // Apply with --adopt materializes real in-workspace copies so agy sees them with zero workspace-escape errors!
  const applyOut = await runCli(['apply', '--adopt']);
  assert.match(applyOut, /convert-dir-symlink/);
  assert.match(applyOut, /project\/DemoProj\/skill\/proj-skill-a: copy/);
  assert.match(applyOut, /project\/DemoProj\/omp-ext\/proj-git\.ts: adopt/);
  assert.match(applyOut, /project\/DemoProj\/file\/AGENTS\.md: materialize-copy/);
  assert.match(applyOut, /project\/DemoProj\/file\/\.agents\/README\.md: materialize-copy/);
  assert.match(applyOut, /project\/DemoProj\/file\/CUSTOM\.md: conflict/);
  assert.match(applyOut, /-local modified version/);
  assert.match(applyOut, /\+repo version/);

  assert.equal(lstatSync(join(localProj, '.agents', 'skills')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(localProj, '.agents', 'skills', 'proj-skill-a')).isSymbolicLink(), false);
  assert.equal(lstatSync(join(localProj, 'AGENTS.md')).isSymbolicLink(), false);
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), 'utf8'), /# Skill A/);

  // Updating skill in repo fast-forwards the managed local copy on next apply
  writeFileSync(join(repoProj, 'skills', 'proj-skill-a', 'SKILL.md'), '---\nname: proj-skill-a\n---\n# Skill A v2\n');
  const updateOut = await runCli(['apply']);
  assert.match(updateOut, /project\/DemoProj\/skill\/proj-skill-a: update/);
  assert.match(readFileSync(join(localProj, '.agents', 'skills', 'proj-skill-a', 'SKILL.md'), 'utf8'), /# Skill A v2/);

  // Removing skill & file in repo prunes unmodified managed local copies on next apply
  rmSync(join(repoProj, 'skills', 'proj-skill-a'), { recursive: true, force: true });
  rmSync(join(repoProj, 'files', 'AGENTS.md'));
  const pruneOut = await runCli(['apply']);
  assert.match(pruneOut, /project\/DemoProj\/skill\/proj-skill-a: remove/);
  assert.match(pruneOut, /project\/DemoProj\/file\/AGENTS\.md: remove/);
  assert.equal(existsSync(join(localProj, '.agents', 'skills', 'proj-skill-a')), false);
  assert.equal(existsSync(join(localProj, 'AGENTS.md')), false);

  const unbindOut = await runCli(['project', 'unbind', 'DemoProj']);
  assert.match(unbindOut, /Unbound project "DemoProj"/);
});
