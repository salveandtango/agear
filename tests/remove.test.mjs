import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { loadApplied, saveApplied } from '../src/core/config.mjs';
import { runGit } from '../src/core/git.mjs';
import { loadUpstreams, saveUpstreams } from '../src/core/upstream.mjs';

function writeFakeCli(binDir, name, scriptBody) {
  const file = join(binDir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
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
  };
}

test('remove and rm expose help screens and validate workspace & targets', async t => {
  const mainHelp = await runCli(['--help']);
  assert.match(mainHelp, /remove/);
  assert.match(mainHelp, /\brm\b/);

  for (const argv of [
    ['remove', '-h'],
    ['rm', '-h'],
    ['remove', 'skill', '-h'],
    ['remove', 'skills', '-h'],
    ['rm', 'skill', '-h'],
    ['remove', 'extension', '-h'],
    ['remove', 'extensions', '-h'],
    ['rm', 'extension', '-h'],
  ]) {
    const help = await runCli(argv);
    assert.match(help, /Usage:\s+agear remove/);
    assert.doesNotMatch(help, /agent-sync/);
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-val-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  // Uninitialized workspace fails clearly
  await assert.rejects(() => runCli(['remove', 'demo-skill']), /Run `agear init` first/);

  await runCli(['init']);

  // Missing argument
  await assert.rejects(() => runCli(['remove']), /Usage: agear remove/);
  await assert.rejects(() => runCli(['rm', 'skill']), /Usage: agear remove skill/);
  await assert.rejects(() => runCli(['remove', 'extension']), /Usage: agear remove extension/);

  // Invalid IDs / unknown targets / unsupported host
  await assert.rejects(() => runCli(['remove', '../escape']), /Invalid skill id/);
  await assert.rejects(() => runCli(['remove', 'missing-skill']), /not managed|not found/i);
  await assert.rejects(() => runCli(['remove', 'extension', 'unknown-host/demo']), /Unknown host "unknown-host"/);
  await assert.rejects(() => runCli(['remove', 'extension', 'omp/missing-ext']), /not managed|not found/i);
  await assert.rejects(() => runCli(['remove', 'omp/demo-ext']), /agear remove extension omp\/demo-ext/);
  await assert.rejects(() => runCli(['remove', 'omp', 'demo-ext']), /agear remove extension omp\/demo-ext/);
});

test('remove/rm skill deletes repo dir, cleans upstreams.json, unlinks managed symlinks, updates ledger, and protects unmanaged entries', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-skill-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const agentsSkills = join(home, '.agents', 'skills');
  const claudeSkills = join(home, '.claude', 'skills');
  const extraSkills = join(home, '.extra', 'skills');
  mkdirSync(home, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  await runCli(['config', 'set', 'skillTargets', `${agentsSkills},${claudeSkills},${extraSkills}`]);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  for (const id of ['alpha', 'beta', 'gamma']) {
    const dir = join(repo, 'skills', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
  }

  saveUpstreams(repo, {
    version: 1,
    skills: {
      alpha: { source: 'owner/alpha', url: 'https://github.com/owner/alpha.git', subpath: '.', ref: null, commit: '11111111' },
      beta: { source: 'owner/beta', url: 'https://github.com/owner/beta.git', subpath: '.', ref: null, commit: '22222222' },
    },
  });

  await runCli(['apply']);

  // Replace claude/alpha with an unmanaged real directory and extra/alpha with an unmanaged foreign symlink
  rmSync(join(claudeSkills, 'alpha'));
  mkdirSync(join(claudeSkills, 'alpha'), { recursive: true });
  writeFileSync(join(claudeSkills, 'alpha', 'SKILL.md'), '# local-only alpha\n');

  const foreignTarget = join(root, 'foreign-alpha');
  mkdirSync(foreignTarget, { recursive: true });
  rmSync(join(extraSkills, 'alpha'));
  symlinkSync(foreignTarget, join(extraSkills, 'alpha'));

  // 1. Dry run previews removal without changing disk, upstreams, symlinks, or ledger
  const dryOut = await runCli(['remove', 'alpha', '--dry-run']);
  assert.match(dryOut, /Dry run/i);
  assert.match(dryOut, /skill\/alpha/);
  assert.match(dryOut, /upstreams\.json/);
  assert.match(dryOut, /unlink/);
  assert.match(dryOut, /Protected unmanaged/i);
  assert.match(dryOut, /agear sync/);

  assert.equal(existsSync(join(repo, 'skills', 'alpha')), true);
  assert.equal(Boolean(loadUpstreams(repo).skills.alpha), true);
  assert.equal(readlinkSync(join(agentsSkills, 'alpha')), join(repo, 'skills', 'alpha'));
  assert.equal(existsSync(join(claudeSkills, 'alpha', 'SKILL.md')), true);
  assert.equal(readlinkSync(join(extraSkills, 'alpha')), foreignTarget);
  assert.equal(Boolean(loadApplied().skills[agentsSkills]?.alpha), true);

  // 2. Real removal deletes repo dir, upstreams entry, managed symlink, updates ledger, protects unmanaged real dir & foreign symlink
  const rmOut = await runCli(['remove', 'alpha']);
  assert.match(rmOut, /Removed skill\/alpha/);
  assert.match(rmOut, /Protected unmanaged/i);
  assert.match(rmOut, /agear sync/);

  assert.equal(lstatSync(join(repo, 'skills', 'alpha'), { throwIfNoEntry: false }), undefined);
  assert.equal(loadUpstreams(repo).skills.alpha, undefined);
  assert.equal(loadUpstreams(repo).skills.beta.source, 'owner/beta');
  assert.equal(lstatSync(join(agentsSkills, 'alpha'), { throwIfNoEntry: false }), undefined);
  // Unmanaged entries preserved
  assert.equal(lstatSync(join(claudeSkills, 'alpha')).isDirectory(), true);
  assert.match(readFileSync(join(claudeSkills, 'alpha', 'SKILL.md'), 'utf8'), /local-only alpha/);
  assert.equal(readlinkSync(join(extraSkills, 'alpha')), foreignTarget);
  // Ledger cleaned for alpha across targets, beta preserved
  const ledgerAfterAlpha = loadApplied();
  assert.equal(ledgerAfterAlpha.skills[agentsSkills]?.alpha, undefined);
  assert.equal(ledgerAfterAlpha.skills[claudeSkills]?.alpha, undefined);
  assert.equal(ledgerAfterAlpha.skills[extraSkills]?.alpha, undefined);
  assert.equal(Boolean(ledgerAfterAlpha.skills[agentsSkills]?.beta), true);

  // Subsequent apply does NOT resurrect alpha
  await runCli(['apply']);
  assert.equal(lstatSync(join(agentsSkills, 'alpha'), { throwIfNoEntry: false }), undefined);

  // 3. Alias forms `rm skill <id>` and `remove skills <id>` also work
  const rmBeta = await runCli(['rm', 'skill', 'beta']);
  assert.match(rmBeta, /Removed skill\/beta/);
  assert.equal(lstatSync(join(repo, 'skills', 'beta'), { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(join(agentsSkills, 'beta'), { throwIfNoEntry: false }), undefined);
  assert.equal(loadUpstreams(repo).skills.beta, undefined);

  const rmGamma = await runCli(['remove', 'skills', 'gamma']);
  assert.match(rmGamma, /Removed skill\/gamma/);
  assert.equal(lstatSync(join(repo, 'skills', 'gamma'), { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(join(agentsSkills, 'gamma'), { throwIfNoEntry: false }), undefined);
});

test('remove handles legacy flat skill ledger and avoids creating upstreams.json when absent', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-legacy-ledger-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const agentsSkills = join(home, '.agents', 'skills');
  mkdirSync(agentsSkills, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  for (const id of ['legacy-one', 'legacy-two']) {
    const dir = join(repo, 'skills', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
    symlinkSync(dir, join(agentsSkills, id));
  }

  // Legacy flat ledger shape: { [id]: { target, treeHash } }
  saveApplied({
    version: 1,
    skills: {
      'legacy-one': { target: join(repo, 'skills', 'legacy-one'), treeHash: 'aaa' },
      'legacy-two': { target: join(repo, 'skills', 'legacy-two'), treeHash: 'bbb' },
    },
    extensions: {},
    projects: {},
  });

  const out = await runCli(['rm', 'legacy-one']);
  assert.match(out, /Removed skill\/legacy-one/);
  assert.equal(existsSync(join(repo, 'upstreams.json')), false);
  assert.equal(lstatSync(join(agentsSkills, 'legacy-one'), { throwIfNoEntry: false }), undefined);
  const ledger = loadApplied();
  assert.equal(ledger.skills[agentsSkills]?.['legacy-one'], undefined);
  assert.equal(ledger.skills[agentsSkills]?.['legacy-two']?.target, join(repo, 'skills', 'legacy-two'));
});

test('remove/rm extension supports <host>/<id> and <host> <id>, --dry-run, upstream cleanup, all host uninstalls, and unmanaged protection', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-ext-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });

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

  const opencodeBin = writeFakeCli(binDir, 'opencode', 'process.exit(0);');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    PI_CODING_AGENT_DIR: join(home, '.custom-pi'),
    DSH_HOME: join(home, '.custom-dsh'),
    CODEX_HOME: join(home, '.custom-codex'),
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    OMP_BIN: ompBin,
    PI_BIN: piBin,
    DSH_BIN: dshBin,
    CODEX_BIN: codexBin,
    OPENCODE_BIN: opencodeBin,
  });

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  const ompExt = join(repo, 'extensions', 'omp', 'demo-omp');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({ name: 'demo-omp', version: '1.0.0', omp: { extensions: ['./index.mjs'] } }));
  writeFileSync(join(ompExt, 'index.mjs'), 'export default () => {};\n');

  const ompDirExt = join(repo, 'extensions', 'omp', 'dir-ext');
  mkdirSync(ompDirExt, { recursive: true });
  writeFileSync(join(ompDirExt, 'package.json'), JSON.stringify({ name: 'dir-ext', version: '1.0.0' }));
  writeFileSync(join(ompDirExt, 'index.ts'), 'export default () => {};\n');

  const piExt = join(repo, 'extensions', 'pi', 'demo-pi');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({ name: 'demo-pi', version: '1.0.0', pi: { extensions: ['./index.mjs'] } }));

  const dshExt = join(repo, 'extensions', 'dsh-tui', 'demo-dsh');
  mkdirSync(dshExt, { recursive: true });
  writeFileSync(join(dshExt, 'package.json'), JSON.stringify({ name: 'demo-dsh', version: '1.0.0' }));

  const codexExt = join(repo, 'extensions', 'codex', 'demo-codex');
  mkdirSync(join(codexExt, '.codex-plugin'), { recursive: true });
  writeFileSync(join(codexExt, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'demo-codex', version: '1.0.0' }));

  const ocExt = join(repo, 'extensions', 'opencode', 'oc-mem');
  mkdirSync(ocExt, { recursive: true });
  writeFileSync(join(ocExt, 'package.json'), JSON.stringify({ name: 'oc-mem', version: '1.0.0' }));

  saveUpstreams(repo, {
    version: 1,
    skills: { 'keep-skill': { source: 'owner/keep', url: 'https://github.com/owner/keep.git', subpath: '.' } },
    extensions: {
      'omp/demo-omp': { source: 'owner/demo-omp' },
      'oc-mem': { source: 'owner/oc-mem' },
      'omp/dir-ext': { source: 'owner/dir-ext' },
    },
  });

  await runCli(['apply']);

  // Add an unrelated pending OMP extension in repo AFTER apply (must NOT be installed when removing demo-omp!)
  const pendingOmpExt = join(repo, 'extensions', 'omp', 'pending-omp');
  mkdirSync(pendingOmpExt, { recursive: true });
  writeFileSync(join(pendingOmpExt, 'package.json'), JSON.stringify({ name: 'pending-omp', version: '1.0.0', omp: { extensions: ['./index.mjs'] } }));

  // 1. Dry run on omp/demo-omp previews repo, upstreams.json, and host uninstall without modifying anything
  const dryOmp = await runCli(['remove', 'extension', 'omp/demo-omp', '--dry-run']);
  assert.match(dryOmp, /Dry run/i);
  assert.match(dryOmp, /extension\/omp\/demo-omp/);
  assert.match(dryOmp, /upstreams\.json/);
  assert.match(dryOmp, /uninstall/);
  assert.match(dryOmp, /agear sync/);

  assert.equal(existsSync(ompExt), true);
  assert.equal(Boolean(loadUpstreams(repo).extensions['omp/demo-omp']), true);
  assert.equal(existsSync(join(home, '.omp', 'plugins', 'node_modules', 'demo-omp')), true);
  assert.equal(Boolean(loadApplied().extensions.omp?.['demo-omp']), true);

  // 2. Real removal of omp/demo-omp: deletes repo dir, cleans upstream, uninstalls from OMP, surfaces reload hint, does NOT install pending-omp
  const rmOmp = await runCli(['remove', 'extension', 'omp/demo-omp']);
  assert.match(rmOmp, /Removed extension\/omp\/demo-omp/);
  assert.match(rmOmp, /uninstall/);
  assert.match(rmOmp, /Reopen OMP/);
  assert.match(rmOmp, /agear sync/);

  assert.equal(lstatSync(ompExt, { throwIfNoEntry: false }), undefined);
  assert.equal(loadUpstreams(repo).extensions['omp/demo-omp'], undefined);
  assert.equal(loadUpstreams(repo).skills['keep-skill'].source, 'owner/keep');
  assert.equal(lstatSync(join(home, '.omp', 'plugins', 'node_modules', 'demo-omp'), { throwIfNoEntry: false }), undefined);
  assert.equal(loadApplied().extensions.omp?.['demo-omp'], undefined);
  assert.equal(lstatSync(join(home, '.omp', 'plugins', 'node_modules', 'pending-omp'), { throwIfNoEntry: false }), undefined);

  // 3. OMP agent-dir mode using `rm extension omp dir-ext` (<host> <id> syntax): verifies symlink itself is completely unlinked (not dangling)
  const rmDirExt = await runCli(['rm', 'extension', 'omp', 'dir-ext']);
  assert.match(rmDirExt, /Removed extension\/omp\/dir-ext/);
  assert.match(rmDirExt, /unlink-dir/);
  assert.match(rmDirExt, /Reopen OMP/);
  assert.equal(lstatSync(ompDirExt, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(join(home, '.omp', 'agent', 'extensions', 'dir-ext'), { throwIfNoEntry: false }), undefined);
  assert.equal(loadUpstreams(repo).extensions['omp/dir-ext'], undefined);

  // 4. Pi (`<host> <id>`), DSH-TUI (`extensions <host>/<id>`), Codex (`rm extensions <host> <id>`), OpenCode (`<host>/<id>` + unprefixed upstream key)
  const rmPi = await runCli(['remove', 'extension', 'pi', 'demo-pi']);
  assert.match(rmPi, /Removed extension\/pi\/demo-pi/);
  assert.match(rmPi, /Pi/i);
  assert.equal(lstatSync(piExt, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.custom-pi', 'settings.json'), 'utf8')).packages, []);
  assert.equal(loadApplied().extensions.pi?.['demo-pi'], undefined);

  const rmDsh = await runCli(['remove', 'extensions', 'dsh-tui/demo-dsh']);
  assert.match(rmDsh, /Removed extension\/dsh-tui\/demo-dsh/);
  assert.match(rmDsh, /DSH-TUI/);
  assert.equal(lstatSync(dshExt, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.custom-dsh', 'profiles', 'dsh-tui', 'package.json'), 'utf8')).dsh.profile.bundles, []);

  const rmCodex = await runCli(['rm', 'extensions', 'codex', 'demo-codex']);
  assert.match(rmCodex, /Removed extension\/codex\/demo-codex/);
  assert.match(rmCodex, /Codex/);
  assert.equal(lstatSync(codexExt, { throwIfNoEntry: false }), undefined);
  assert.equal(existsSync(join(home, '.custom-codex', 'plugins', 'cache', 'agear-local', 'demo-codex')), false);

  const rmOc = await runCli(['remove', 'extension', 'opencode/oc-mem']);
  assert.match(rmOc, /Removed extension\/opencode\/oc-mem/);
  assert.match(rmOc, /OpenCode/);
  assert.equal(lstatSync(ocExt, { throwIfNoEntry: false }), undefined);
  assert.equal(loadUpstreams(repo).extensions['oc-mem'], undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).plugins, []);

  // 5. Unmanaged conflict protection: manual opencode plugin with same name in opencode.json is NOT removed
  const manualOcExt = join(root, 'manual-oc-ext');
  mkdirSync(manualOcExt, { recursive: true });
  writeFileSync(join(manualOcExt, 'package.json'), JSON.stringify({ name: 'oc-conflict', version: '1.0.0' }));
  writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ plugins: [manualOcExt] }, null, 2));
  const repoConflictOc = join(repo, 'extensions', 'opencode', 'oc-conflict');
  mkdirSync(repoConflictOc, { recursive: true });
  writeFileSync(join(repoConflictOc, 'package.json'), JSON.stringify({ name: 'oc-conflict', version: '1.0.0' }));

  const rmConflict = await runCli(['remove', 'extension', 'opencode/oc-conflict']);
  assert.match(rmConflict, /Removed extension\/opencode\/oc-conflict/);
  assert.match(rmConflict, /Protected unmanaged/i);
  assert.equal(lstatSync(repoConflictOc, { throwIfNoEntry: false }), undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config', 'opencode', 'opencode.json'), 'utf8')).plugins, [manualOcExt]);

  // 6. Unavailable host CLI still removes repo dir cleanly
  process.env.PI_BIN = '/nonexistent/pi';
  const offlinePi = join(repo, 'extensions', 'pi', 'offline-ext');
  mkdirSync(offlinePi, { recursive: true });
  writeFileSync(join(offlinePi, 'package.json'), JSON.stringify({ name: 'offline-ext', version: '1.0.0' }));
  const rmOffline = await runCli(['remove', 'extension', 'pi/offline-ext']);
  assert.match(rmOffline, /Removed extension\/pi\/offline-ext/);
  assert.match(rmOffline, /not available|skipped/i);
  assert.equal(lstatSync(offlinePi, { throwIfNoEntry: false }), undefined);
});

test('remove followed by sync propagates skill and extension deletion to a second machine', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const opencodeBin = writeFakeCli(binDir, 'opencode', 'process.exit(0);');

  const asMachine = async (home, fn) => {
    const env = {
      ...baseMachineEnv(home),
      OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
      OPENCODE_BIN: opencodeBin,
    };
    const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  // Machine A creates skill + extension, tracks upstream, syncs
  await asMachine(homeA, async () => {
    await runCli(['init', remote]);
    const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    mkdirSync(join(repoA, 'skills', 'to-remove'), { recursive: true });
    writeFileSync(join(repoA, 'skills', 'to-remove', 'SKILL.md'), '---\nname: to-remove\n---\n# Bye\n');
    mkdirSync(join(repoA, 'extensions', 'opencode', 'oc-bye'), { recursive: true });
    writeFileSync(join(repoA, 'extensions', 'opencode', 'oc-bye', 'package.json'), JSON.stringify({ name: 'oc-bye', version: '1.0.0' }));
    saveUpstreams(repoA, {
      version: 1,
      skills: { 'to-remove': { source: 'owner/to-remove', url: 'https://github.com/owner/to-remove.git', subpath: '.' } },
      extensions: { 'opencode/oc-bye': { source: 'owner/oc-bye' } },
    });
    await runCli(['sync']);
  });

  // Machine B clones & applies
  await asMachine(homeB, async () => {
    await runCli(['init', remote]);
    await runCli(['apply']);
    assert.equal(existsSync(join(homeB, '.agents', 'skills', 'to-remove', 'SKILL.md')), true);
    assert.deepEqual(
      JSON.parse(readFileSync(join(homeB, '.config', 'opencode', 'opencode.json'), 'utf8')).plugins,
      [join(homeB, '.local', 'state', 'agear', 'repo', 'extensions', 'opencode', 'oc-bye')]
    );
  });

  // Machine A removes both and syncs
  await asMachine(homeA, async () => {
    await runCli(['rm', 'to-remove']);
    await runCli(['rm', 'extension', 'opencode/oc-bye']);
    await runCli(['sync']);
  });

  // Machine B syncs -> both symlink, extension registration, and upstreams entries are gone
  await asMachine(homeB, async () => {
    const syncOut = await runCli(['sync']);
    assert.match(syncOut, /skill\/to-remove: unlink/);
    assert.match(syncOut, /extension\/opencode\/oc-bye: uninstall/);
    assert.equal(lstatSync(join(homeB, '.agents', 'skills', 'to-remove'), { throwIfNoEntry: false }), undefined);
    assert.deepEqual(JSON.parse(readFileSync(join(homeB, '.config', 'opencode', 'opencode.json'), 'utf8')).plugins, []);
    const upsB = loadUpstreams(join(homeB, '.local', 'state', 'agear', 'repo'));
    assert.equal(upsB.skills['to-remove'], undefined);
    assert.equal(upsB.extensions['opencode/oc-bye'], undefined);
  });
});

test('remove/rm project skill cleans repo, custom target copies, ledger, protects locally modified copies, and syncs deletion across machines', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  const projA = join(root, 'proj-a');
  const projB = join(root, 'proj-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });

  const asMachine = async (home, fn) => {
    const env = baseMachineEnv(home);
    const prev = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  // Machine A seeds 3 skills in project App with custom target dir (.agents/skills + docs/skills)
  await asMachine(homeA, async () => {
    await runCli(['init', remote]);
    for (const id of ['p-alpha', 'p-beta', 'p-gamma']) {
      mkdirSync(join(projA, '.agents', 'skills', id), { recursive: true });
      writeFileSync(join(projA, '.agents', 'skills', id, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
    }
    await runCli(['project', 'add', projA, '--name', 'App', '--skill-dirs', 'agents,docs/skills']);
    await runCli(['sync']);
  });

  // Machine B binds & syncs App
  await asMachine(homeB, async () => {
    await runCli(['init', remote]);
    await runCli(['project', 'bind', 'App', projB, '--skill-dirs', 'agents,docs/skills']);
    await runCli(['sync']);
    assert.equal(existsSync(join(projB, 'docs', 'skills', 'p-alpha', 'SKILL.md')), true);
  });

  // On Machine A: locally modify docs/skills/p-alpha so it must be protected, keep .agents/skills/p-alpha unmodified
  await asMachine(homeA, async () => {
    writeFileSync(join(projA, 'docs', 'skills', 'p-alpha', 'SKILL.md'), '---\nname: p-alpha\n---\n# Local custom edit\n');

    const dryOut = await runCli(['remove', 'project', 'App/p-alpha', '--dry-run']);
    assert.match(dryOut, /Dry run/i);
    assert.match(dryOut, /project\/App\/skill\/p-alpha/);
    assert.match(dryOut, /Protected local entry/);
    assert.equal(existsSync(join(projA, '.agents', 'skills', 'p-alpha', 'SKILL.md')), true);

    const rmAlpha = await runCli(['remove', 'project', 'App/p-alpha']);
    assert.match(rmAlpha, /Removed project\/App\/skill\/p-alpha/);
    assert.match(rmAlpha, /Protected local entry/);
    assert.equal(existsSync(join(homeA, '.local', 'state', 'agear', 'repo', 'projects', 'App', 'skills', 'p-alpha')), false);
    assert.equal(existsSync(join(projA, '.agents', 'skills', 'p-alpha')), false);
    // Locally modified copy in docs/skills was protected!
    assert.match(readFileSync(join(projA, 'docs', 'skills', 'p-alpha', 'SKILL.md'), 'utf8'), /Local custom edit/);

    // Test alternate CLI syntaxes: `rm project App p-beta` and `rm --project App p-gamma`
    const rmBeta = await runCli(['rm', 'project', 'App', 'p-beta']);
    assert.match(rmBeta, /Removed project\/App\/skill\/p-beta/);
    assert.equal(existsSync(join(projA, 'docs', 'skills', 'p-beta')), false);

    const rmGamma = await runCli(['rm', '--project', 'App', 'p-gamma']);
    assert.match(rmGamma, /Removed project\/App\/skill\/p-gamma/);
    assert.equal(existsSync(join(projA, '.agents', 'skills', 'p-gamma')), false);

    await runCli(['sync']);
  });

  // Machine B syncs -> all 3 project skills are pruned cleanly from both target dirs
  await asMachine(homeB, async () => {
    const syncB = await runCli(['sync']);
    assert.match(syncB, /project\/App\/skill\/p-alpha: remove/);
    assert.equal(existsSync(join(projB, '.agents', 'skills', 'p-alpha')), false);
    assert.equal(existsSync(join(projB, 'docs', 'skills', 'p-alpha')), false);
    assert.equal(existsSync(join(projB, '.agents', 'skills', 'p-beta')), false);
    assert.equal(existsSync(join(projB, 'docs', 'skills', 'p-gamma')), false);
  });
});

test('batch remove supports multi-target skills, mixed prefixed targets, --dry-run -j, and fail-fast validation for agents', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-batch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const projDir = join(root, 'MyApp');
  mkdirSync(home, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  for (const id of ['batch-a', 'batch-b', 'keep-c']) {
    mkdirSync(join(repo, 'skills', id), { recursive: true });
    writeFileSync(join(repo, 'skills', id, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
  }
  const ompExt = join(repo, 'extensions', 'omp', 'batch-ext');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({ name: 'batch-ext', version: '1.0.0' }));

  mkdirSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-a'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-a', 'SKILL.md'), '---\nname: proj-a\n---\n');
  mkdirSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-b'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-b', 'SKILL.md'), '---\nname: proj-b\n---\n');

  await runCli(['project', 'bind', 'MyApp', projDir]);
  await runCli(['apply']);

  // 1. Fail-fast validation: if any target in a batch is missing, NONE are deleted
  await assert.rejects(
    () => runCli(['remove', 'skill/batch-a', 'skill/nonexistent-skill']),
    /not managed/i,
  );
  assert.equal(existsSync(join(repo, 'skills', 'batch-a')), true);

  // 2. Mixed prefixed batch dry-run with -j (agent preview channel)
  const dryJson = JSON.parse(await runCli([
    'remove',
    'skill/batch-a',
    'extension/omp/batch-ext',
    'project/MyApp/proj-a',
    '--dry-run',
    '-j',
  ]));
  assert.equal(dryJson.schema_version, 1);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.count, 3);
  assert.deepEqual(dryJson.removed.map(r => r.id), ['batch-a', 'batch-ext', 'proj-a']);
  assert.equal(existsSync(join(repo, 'skills', 'batch-a')), true);

  // 3. Real mixed prefixed batch removal with -j
  const realJson = JSON.parse(await runCli([
    'remove',
    'skill/batch-a',
    'extension/omp/batch-ext',
    'project/MyApp/proj-a',
    '-j',
  ]));
  assert.equal(realJson.ok, true);
  assert.equal(realJson.dryRun, false);
  assert.equal(realJson.count, 3);
  assert.equal(existsSync(join(repo, 'skills', 'batch-a')), false);
  assert.equal(existsSync(ompExt), false);
  assert.equal(existsSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-a')), false);

  // 4. Scoped multi-id forms: `remove skill ...` and `remove --project ...`
  await runCli(['remove', 'skill', 'batch-b']);
  await runCli(['remove', '--project', 'MyApp', 'proj-b']);
  assert.equal(existsSync(join(repo, 'skills', 'batch-b')), false);
  assert.equal(existsSync(join(repo, 'projects', 'MyApp', 'skills', 'proj-b')), false);
  assert.equal(existsSync(join(repo, 'skills', 'keep-c')), true);
});
