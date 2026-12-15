import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'PI_CODING_AGENT_DIR', 'DSH_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR',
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

function writeFakeCli(binDir, name, scriptBody) {
  const file = join(binDir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('skills projector links, protects unmanaged dirs, migrates legacy v1 symlinks, imports, and prunes', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-skills-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const skillsDir = join(home, '.agents', 'skills');
  const legacyTree = join(home, '.local', 'state', 'agent-sync', 'cloud', 'versions', 'skill', 'legacy-skill', 'a'.repeat(64), 'tree');
  mkdirSync(skillsDir, { recursive: true });
  mkdirSync(legacyTree, { recursive: true });
  writeFileSync(join(legacyTree, 'SKILL.md'), '---\nname: legacy-skill\n---\n# Legacy\n');
  writeFileSync(join(legacyTree, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  symlinkSync(legacyTree, join(skillsDir, 'legacy-skill'));

  // An unmanaged real skill directory that must never be overwritten
  mkdirSync(join(skillsDir, 'manual-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'manual-skill', 'SKILL.md'), '---\nname: manual-skill\n---\n# Manual\n');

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

  // Import skills dereferences the legacy symlink and preserves executable bit
  const importOut = await runCli(['import', 'skills']);
  assert.match(importOut, /Imported 2 skill/);
  assert.equal(lstatSync(join(repo, 'skills', 'legacy-skill')).isSymbolicLink(), false);
  assert.ok((lstatSync(join(repo, 'skills', 'legacy-skill', 'run.sh')).mode & 0o100) !== 0);

  // Add a brand-new skill in repo AND a diverged skill that differs from local real dir
  mkdirSync(join(repo, 'skills', 'fresh-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'fresh-skill', 'SKILL.md'), '---\nname: fresh-skill\n---\n# Fresh\n');
  mkdirSync(join(skillsDir, 'diverged-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'diverged-skill', 'SKILL.md'), '---\nname: diverged-skill\n---\n# Local only edits\n');
  mkdirSync(join(repo, 'skills', 'diverged-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'diverged-skill', 'SKILL.md'), '---\nname: diverged-skill\n---\n# Different repo version\n');

  // Default apply links fresh-skill, skips legacy-skill and identical manual-skill without flags, refuses diverged-skill
  const apply1 = await runCli(['apply']);
  assert.match(apply1, /skill\/fresh-skill: link/);
  assert.match(apply1, /skill\/legacy-skill: skipped-legacy/);
  assert.match(apply1, /skill\/manual-skill: skipped-adoptable/);
  assert.match(apply1, /skill\/diverged-skill: conflict/);
  assert.match(apply1, /-.*Local only edits/);
  assert.match(apply1, /\+.*Different repo version/);
  assert.equal(readlinkSync(join(skillsDir, 'fresh-skill')), join(repo, 'skills', 'fresh-skill'));

  // Apply with --migrate-legacy --adopt switches legacy-skill and identical manual-skill, STILL protects diverged-skill!
  const apply2 = await runCli(['apply', '--migrate-legacy', '--adopt']);
  assert.match(apply2, /skill\/legacy-skill: migrate-link/);
  assert.match(apply2, /skill\/manual-skill: adopt-link/);
  assert.match(apply2, /skill\/diverged-skill: conflict/);
  assert.equal(readlinkSync(join(skillsDir, 'legacy-skill')), join(repo, 'skills', 'legacy-skill'));
  assert.equal(readlinkSync(join(skillsDir, 'manual-skill')), join(repo, 'skills', 'manual-skill'));
  assert.equal(lstatSync(join(skillsDir, 'diverged-skill')).isSymbolicLink(), false);
  assert.match(readFileSync(join(skillsDir, 'diverged-skill', 'SKILL.md'), 'utf8'), /Local only edits/);

  // Test one-shot `import skills --link` on a newly added local skill
  mkdirSync(join(skillsDir, 'oneshot-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'oneshot-skill', 'SKILL.md'), '---\nname: oneshot-skill\n---\n# OneShot\n');
  const oneshotOut = await runCli(['import', 'skills', '--link']);
  assert.match(oneshotOut, /Imported 1 skill/);
  assert.match(oneshotOut, /Linked 1 skill/);
  assert.equal(readlinkSync(join(skillsDir, 'oneshot-skill')), join(repo, 'skills', 'oneshot-skill'));

  // Removing fresh-skill from repo prunes its symlink on next apply
  rmSync(join(repo, 'skills', 'fresh-skill'), { recursive: true, force: true });
  const apply3 = await runCli(['apply']);
  assert.match(apply3, /skill\/fresh-skill: unlink/);
  assert.equal(existsSync(join(skillsDir, 'fresh-skill')), false);
});

test('all four host extension projectors (OMP, Pi, DSH-TUI, Codex) install, refresh/update, and uninstall', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-hosts-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Fake OMP CLI
  const ompBin = writeFakeCli(binDir, 'omp', `
    import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const pluginsDir = join(process.env.HOME, '.omp', 'plugins');
    const nm = join(pluginsDir, 'node_modules');
    const lockPath = join(pluginsDir, 'omp-plugins.lock.json');
    mkdirSync(nm, { recursive: true });
    const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : { plugins: {} };
    if (args[0] === 'plugin' && args[1] === 'link') {
      const target = args.at(-1);
      const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
      const dest = join(nm, pkg.name);
      rmSync(dest, { force: true, recursive: true });
      symlinkSync(target, dest);
      lock.plugins[pkg.name] = { version: pkg.version, enabled: true };
      writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      console.log(JSON.stringify({ ok: true }));
    } else if (args[0] === 'plugin' && args[1] === 'uninstall') {
      const id = args[2];
      rmSync(join(nm, id), { force: true, recursive: true });
      delete lock.plugins[id];
      writeFileSync(lockPath, JSON.stringify(lock, null, 2));
      console.log(JSON.stringify({ ok: true }));
    }
  `);

  // Fake Pi CLI
  const piBin = writeFakeCli(binDir, 'pi', `
    import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const dir = process.env.PI_CODING_AGENT_DIR || join(process.env.HOME, '.pi', 'agent');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { packages: [] };
    if (args[0] === 'install') {
      if (!settings.packages.includes(args[1])) settings.packages.push(args[1]);
      writeFileSync(file, JSON.stringify(settings, null, 2));
    } else if (args[0] === 'remove') {
      settings.packages = settings.packages.filter(p => p !== args[1]);
      writeFileSync(file, JSON.stringify(settings, null, 2));
    }
  `);

  // Fake DSH CLI
  const dshBin = writeFakeCli(binDir, 'dsh', `
    import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const dshHome = process.env.DSH_HOME || join(process.env.HOME, '.dsh');
    const profile = join(dshHome, 'profiles', 'dsh-tui');
    const nm = join(profile, 'node_modules');
    mkdirSync(nm, { recursive: true });
    const pkgFile = join(profile, 'package.json');
    const manifest = existsSync(pkgFile) ? JSON.parse(readFileSync(pkgFile, 'utf8')) : { dependencies: {}, dsh: { profile: { bundles: [] } } };
    if (args.includes('add')) {
      const linkArg = args.find(a => a.startsWith('link:'));
      const target = linkArg.slice(5);
      const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
      manifest.dependencies[pkg.name] = linkArg;
      if (!manifest.dsh.profile.bundles.includes(pkg.name)) manifest.dsh.profile.bundles.push(pkg.name);
      rmSync(join(nm, pkg.name), { force: true, recursive: true });
      symlinkSync(target, join(nm, pkg.name));
      writeFileSync(pkgFile, JSON.stringify(manifest, null, 2));
    } else if (args.includes('remove')) {
      const id = args.at(-1);
      delete manifest.dependencies[id];
      manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter(b => b !== id);
      rmSync(join(nm, id), { force: true, recursive: true });
      writeFileSync(pkgFile, JSON.stringify(manifest, null, 2));
    }
  `);

  // Fake Codex CLI (copies plugin into CODEX_HOME/plugins/cache/<market>/<id>/<version>)
  const codexBin = writeFakeCli(binDir, 'codex', `
    import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const codexHome = process.env.CODEX_HOME || join(process.env.HOME, '.codex');
    const marketsFile = join(codexHome, 'marketplaces.json');
    mkdirSync(codexHome, { recursive: true });
    const markets = existsSync(marketsFile) ? JSON.parse(readFileSync(marketsFile, 'utf8')) : [];
    if (args[1] === 'marketplace' && args[2] === 'list') {
      console.log(JSON.stringify({ marketplaces: markets }));
    } else if (args[1] === 'marketplace' && args[2] === 'add') {
      const rootDir = args[3];
      const mf = JSON.parse(readFileSync(join(rootDir, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
      const next = markets.filter(m => m.name !== mf.name);
      next.push({ name: mf.name, root: rootDir });
      writeFileSync(marketsFile, JSON.stringify(next, null, 2));
      console.log(JSON.stringify({ ok: true }));
    } else if (args[1] === 'marketplace' && args[2] === 'remove') {
      const name = args[3];
      writeFileSync(marketsFile, JSON.stringify(markets.filter(m => m.name !== name), null, 2));
      console.log(JSON.stringify({ ok: true }));
    } else if (args[1] === 'add') {
      const [id, market] = args[2].split('@');
      const m = markets.find(x => x.name === market);
      const mf = JSON.parse(readFileSync(join(m.root, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
      const entry = mf.plugins.find(p => p.name === id);
      const src = join(m.root, entry.source.path);
      const pjson = JSON.parse(readFileSync(join(src, '.codex-plugin', 'plugin.json'), 'utf8'));
      const dst = join(codexHome, 'plugins', 'cache', market, id, pjson.version);
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dst, { recursive: true });
      cpSync(src, dst, { recursive: true });
      console.log(JSON.stringify({ pluginId: args[2], version: pjson.version, installedPath: dst }));
    } else if (args[1] === 'remove') {
      const [id, market] = args[2].split('@');
      rmSync(join(codexHome, 'plugins', 'cache', market, id), { recursive: true, force: true });
      console.log(JSON.stringify({ ok: true }));
    }
  `);

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PI_CODING_AGENT_DIR: join(home, '.custom-pi'),
    DSH_HOME: join(home, '.custom-dsh'),
    CODEX_HOME: join(home, '.custom-codex'),
    OMP_BIN: ompBin,
    PI_BIN: piBin,
    DSH_BIN: dshBin,
    CODEX_BIN: codexBin,
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Create one extension for each host inside repo/extensions/<host>/
  const ompExt = join(repo, 'extensions', 'omp', 'demo-omp');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({ name: 'demo-omp', version: '1.0.0', omp: { extensions: ['./index.mjs'] } }));
  writeFileSync(join(ompExt, 'index.mjs'), 'export default function() { return 1; }\n');

  const piExt = join(repo, 'extensions', 'pi', 'demo-pi');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({ name: 'demo-pi', version: '1.0.0', pi: { extensions: ['./index.mjs'] } }));
  writeFileSync(join(piExt, 'index.mjs'), 'export default function() { return 1; }\n');

  const dshExt = join(repo, 'extensions', 'dsh-tui', 'demo-dsh');
  mkdirSync(dshExt, { recursive: true });
  writeFileSync(join(dshExt, 'package.json'), JSON.stringify({ name: 'demo-dsh', version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
  writeFileSync(join(dshExt, 'index.js'), 'export const name = "demo-dsh";\n');

  const codexExt = join(repo, 'extensions', 'codex', 'demo-codex');
  mkdirSync(join(codexExt, '.codex-plugin'), { recursive: true });
  writeFileSync(join(codexExt, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo-codex', version: '1.0.0' }));
  writeFileSync(join(codexExt, 'cmd.mjs'), 'console.log("v1");\n');

  // 1. Initial apply installs all 4 hosts
  const out1 = await runCli(['apply']);
  assert.match(out1, /extension\/omp\/demo-omp: install/);
  assert.match(out1, /extension\/pi\/demo-pi: install/);
  assert.match(out1, /extension\/dsh-tui\/demo-dsh: install/);
  assert.match(out1, /extension\/codex\/demo-codex: install/);
  assert.match(readFileSync(join(home, '.custom-codex', 'plugins', 'cache', 'agent-sync-local', 'demo-codex', '1.0.0', 'cmd.mjs'), 'utf8'), /v1/);

  // 2. Edit code in all 4 extensions (bump OMP version to test relink; keep Codex version to test treeHash cache refresh!)
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({ name: 'demo-omp', version: '1.1.0', omp: { extensions: ['./index.mjs'] } }));
  writeFileSync(join(piExt, 'index.mjs'), 'export default function() { return 2; }\n');
  writeFileSync(join(dshExt, 'index.js'), 'export const name = "demo-dsh-v2";\n');
  writeFileSync(join(codexExt, 'cmd.mjs'), 'console.log("v2");\n');

  const out2 = await runCli(['apply']);
  assert.match(out2, /extension\/omp\/demo-omp: relink/);
  assert.match(out2, /extension\/pi\/demo-pi: updated/);
  assert.match(out2, /extension\/dsh-tui\/demo-dsh: updated/);
  assert.match(out2, /extension\/codex\/demo-codex: refresh-cache/);
  assert.match(readFileSync(join(home, '.custom-codex', 'plugins', 'cache', 'agent-sync-local', 'demo-codex', '1.0.0', 'cmd.mjs'), 'utf8'), /v2/);

  // 3. Delete all 4 extensions from repo -> apply uninstalls all 4 cleanly
  for (const dir of [ompExt, piExt, dshExt, codexExt]) {
    rmSync(dir, { recursive: true, force: true });
  }
  const out3 = await runCli(['apply']);
  assert.match(out3, /extension\/omp\/demo-omp: uninstall/);
  assert.match(out3, /extension\/pi\/demo-pi: uninstall/);
  assert.match(out3, /extension\/dsh-tui\/demo-dsh: uninstall/);
  assert.match(out3, /extension\/codex\/demo-codex: uninstall/);
  assert.equal(existsSync(join(home, '.custom-codex', 'plugins', 'cache', 'agent-sync-local', 'demo-codex')), false);
});

test('multi-target skillTargets (Claude + Agents), OMP agent-dir extension, and OpenCode projector work end-to-end', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-multi-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const ompBin = writeFakeCli(binDir, 'omp', 'process.exit(0);');
  const opencodeBin = writeFakeCli(binDir, 'opencode', 'process.exit(0);');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    OMP_BIN: ompBin,
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: opencodeBin,
  });

  await runCli(['init']);
  const agentsSkills = join(home, '.agents', 'skills');
  const claudeSkills = join(home, '.claude', 'skills');
  await runCli(['config', 'set', 'skillTargets', `${agentsSkills},${claudeSkills}`]);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  mkdirSync(join(repo, 'skills', 'shared-one'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'shared-one', 'SKILL.md'), '---\nname: shared-one\n---\n# Shared\n');

  // OMP directory-mode extension (no omp.extensions field)
  const ompDirExt = join(repo, 'extensions', 'omp', 'dir-ext');
  mkdirSync(ompDirExt, { recursive: true });
  writeFileSync(join(ompDirExt, 'package.json'), JSON.stringify({ name: 'dir-ext', version: '1.0.0' }));
  writeFileSync(join(ompDirExt, 'index.ts'), 'export default () => {};\n');

  // OpenCode extension
  const ocExt = join(repo, 'extensions', 'opencode', 'oc-mem');
  mkdirSync(ocExt, { recursive: true });
  writeFileSync(join(ocExt, 'package.json'), JSON.stringify({ name: 'oc-mem', version: '1.0.0' }));
  writeFileSync(join(ocExt, 'index.ts'), 'export default {};\n');

  const out = await runCli(['apply']);
  assert.equal(readlinkSync(join(agentsSkills, 'shared-one')), join(repo, 'skills', 'shared-one'));
  assert.equal(readlinkSync(join(claudeSkills, 'shared-one')), join(repo, 'skills', 'shared-one'));
  assert.match(out, /extension\/omp\/dir-ext: link-dir/);
  assert.equal(readlinkSync(join(home, '.omp', 'agent', 'extensions', 'dir-ext')), ompDirExt);
  assert.match(out, /extension\/opencode\/oc-mem: install/);
  const ocCfg = JSON.parse(readFileSync(join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
  assert.deepEqual(ocCfg.plugins, [ocExt]);

  // Verify `list`, `list skills`, `list extensions`, and `--json`
  const listAll = await runCli(['list']);
  assert.match(listAll, /Skills \(1\)/);
  assert.match(listAll, /shared-one\s+synced\s+\[local\]/);
  assert.match(listAll, /Extensions \(2\)/);
  assert.match(listAll, /omp\s+dir-ext\s+v1\.0\.0\s+synced/);
  assert.match(listAll, /opencode\s+oc-mem\s+v1\.0\.0\s+synced/);

  const listExtsOmp = JSON.parse(await runCli(['list', 'extensions', '--host', 'omp', '--json']));
  assert.equal(listExtsOmp.extensions.length, 1);
  assert.equal(listExtsOmp.extensions[0].id, 'dir-ext');

  // Remove skill & extensions -> prune cleans both targets, OMP dir link, and opencode.json
  rmSync(join(repo, 'skills', 'shared-one'), { recursive: true, force: true });
  rmSync(ompDirExt, { recursive: true, force: true });
  rmSync(ocExt, { recursive: true, force: true });
  await runCli(['apply']);
  assert.equal(existsSync(join(agentsSkills, 'shared-one')), false);
  assert.equal(existsSync(join(claudeSkills, 'shared-one')), false);
  assert.equal(existsSync(join(home, '.omp', 'agent', 'extensions', 'dir-ext')), false);
  const ocCfgAfter = JSON.parse(readFileSync(join(home, '.config', 'opencode', 'opencode.json'), 'utf8'));
  assert.deepEqual(ocCfgAfter.plugins, []);
});

test('config set provides guided detection, preset aliases, +alias/-alias, and rejects bad remote URL', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-cfg-guide-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });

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

  // Non-interactive guide lists detected targets
  const guide = await runCli(['config', 'set', 'skillTargets'], { io: { interactive: false, log() {}, ask: async () => null } });
  assert.match(guide, /\[1\] agents/);
  assert.match(guide, /\[2\] claude.*\[detected\]/);

  // Incremental +claude adds ~/.claude/skills without losing ~/.agents/skills
  const added = await runCli(['config', 'set', 'skillTargets', '+claude']);
  assert.match(added, /Saved skillTargets/);
  const got = await runCli(['config', 'get', 'skillTargets']);
  assert.equal(got, `${join(home, '.agents', 'skills')},${join(home, '.claude', 'skills')}`);

  // Interactive numbered selection "1" switches back to agents only
  const logs = [];
  await runCli(['config', 'set', 'skillTargets'], {
    io: { interactive: true, log: l => logs.push(l), ask: async () => '1' },
  });
  assert.equal(await runCli(['config', 'get', 'skillTargets']), join(home, '.agents', 'skills'));

  // Invalid remote URL "t" is rejected cleanly
  await assert.rejects(() => runCli(['config', 'set', 'remote', 't']), /Invalid Git remote URL/);
});
