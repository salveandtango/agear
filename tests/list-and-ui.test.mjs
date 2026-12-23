import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.mjs';
import { stripAnsi } from '../src/core/ui.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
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

function writeFakeCli(binDir, name, scriptBody) {
  const file = join(binDir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

test('agear list [skills|extensions] [query] filters case-insensitively by id, description, host, and upstream source', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-list-query-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const ompBin = writeFakeCli(binDir, 'omp', 'process.exit(0);');

  withIsolatedEnv(t, baseMachineEnv(home, { OMP_BIN: ompBin }));
  await runCli(['init']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');

  // Seed skills with distinct IDs, descriptions, and upstreams
  const skillSpecs = [
    {
      id: 'react-patterns',
      desc: 'Composable hooks and state architecture for web apps',
    },
    {
      id: 'db-audit',
      desc: 'Read-only PostgreSQL query helper for analytics',
    },
    {
      id: 'k8s-helper',
      desc: 'Kubernetes pod diagnostics and rollouts',
    },
  ];
  for (const s of skillSpecs) {
    const dir = join(repo, 'skills', s.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${s.id}\ndescription: ${s.desc}\n---\n# ${s.id}\n`);
  }

  // Seed upstreams.json for k8s-helper
  writeFileSync(join(repo, 'upstreams.json'), JSON.stringify({
    version: 1,
    skills: {
      'k8s-helper': { source: 'cloud-ops/k8s-skills', url: 'https://github.com/cloud-ops/k8s-skills.git', subpath: '.' },
    },
    extensions: {},
  }, null, 2));

  // Seed OMP and Pi extensions
  const ompExt = join(repo, 'extensions', 'omp', 'git-lens');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({
    name: 'git-lens',
    version: '1.2.0',
    description: 'Interactive git blame panel',
    repository: 'https://github.com/octo-tools/omp-git-lens',
  }));

  const piExt = join(repo, 'extensions', 'pi', 'sql-runner');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({
    name: 'sql-runner',
    version: '0.9.0',
    description: 'Execute SQLite queries safely',
  }));

  // 1. Default query across all scopes (matches skill description & extension description case-insensitively)
  const qDesc = await runCli(['list', 'POSTGRESQL']);
  assert.match(qDesc, /db-audit/);
  assert.doesNotMatch(qDesc, /react-patterns/);
  assert.doesNotMatch(qDesc, /k8s-helper/);
  assert.doesNotMatch(qDesc, /git-lens/);

  // 2. Query matching upstream source
  const qUpstream = await runCli(['list', 'CLOUD-OPS']);
  assert.match(qUpstream, /k8s-helper/);
  assert.doesNotMatch(qUpstream, /db-audit/);

  const qExtUpstream = await runCli(['list', 'octo-tools']);
  assert.match(qExtUpstream, /git-lens/);
  assert.doesNotMatch(qExtUpstream, /sql-runner/);

  // 3. Query matching extension host
  const qHost = await runCli(['list', 'OMP']);
  assert.match(qHost, /git-lens/);
  assert.doesNotMatch(qHost, /sql-runner/);

  // 4. Scoped queries: `list skills <query>` and `list extensions <query>`
  const qSkillsOnly = await runCli(['list', 'skills', 'HOOKS']);
  assert.match(qSkillsOnly, /react-patterns/);
  assert.doesNotMatch(qSkillsOnly, /Extensions/);

  const qExtsOnly = await runCli(['list', 'extensions', 'sqlite']);
  assert.match(qExtsOnly, /sql-runner/);
  assert.doesNotMatch(qExtsOnly, /git-lens/);
  assert.doesNotMatch(qExtsOnly, /Skills/);

  // 5. Filtered `--json` output stays valid JSON and reflects the query filter
  const jsonFiltered = JSON.parse(await runCli(['list', 'React', '--json']));
  assert.deepEqual(jsonFiltered.skills.map(s => s.id), ['react-patterns']);
  assert.deepEqual(jsonFiltered.extensions, []);

  // 6. Help output documents [query] and --issues
  const helpList = await runCli(['list', '-h']);
  assert.match(helpList, /\[query\]/);
  assert.match(helpList, /--issues/);
  assert.match(await runCli(['list', 'skills', '-h']), /\[query\]/);
  assert.match(await runCli(['list', 'extensions', '-h']), /\[query\]/);
});

test('agear list --issues filters to non-synced skills and extensions across all non-synced states', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-list-issues-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const opencodeBin = writeFakeCli(binDir, 'opencode', 'process.exit(0);');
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
    }
  `);

  withIsolatedEnv(t, baseMachineEnv(home, {
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    CODEX_HOME: join(home, '.codex'),
    OPENCODE_BIN: opencodeBin,
    CODEX_BIN: codexBin,
  }));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const skillsTarget = join(home, '.agents', 'skills');

  // Seed synced skill + synced opencode ext + codex ext (which we will make needs-refresh)
  for (const id of ['clean-skill', 'adopt-skill', 'conflict-skill']) {
    mkdirSync(join(repo, 'skills', id), { recursive: true });
    writeFileSync(join(repo, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: Skill ${id}\n---\n# ${id}\n`);
  }
  const ocExt = join(repo, 'extensions', 'opencode', 'oc-clean');
  mkdirSync(ocExt, { recursive: true });
  writeFileSync(join(ocExt, 'package.json'), JSON.stringify({ name: 'oc-clean', version: '1.0.0' }));
  writeFileSync(join(ocExt, 'index.ts'), 'export default {};\n');

  const codexExt = join(repo, 'extensions', 'codex', 'cx-refresh');
  mkdirSync(join(codexExt, '.codex-plugin'), { recursive: true });
  writeFileSync(join(codexExt, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'cx-refresh', version: '1.0.0' }));
  writeFileSync(join(codexExt, 'cmd.mjs'), 'console.log("v1");\n');

  await runCli(['apply']);

  // Create adoptable skill, conflict skill, needs-link skill, needs-refresh codex ext, and host-not-installed pi ext
  mkdirSync(join(repo, 'skills', 'unlinked-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'unlinked-skill', 'SKILL.md'), '---\nname: unlinked-skill\ndescription: Pending link\n---\n');

  rmSync(join(skillsTarget, 'adopt-skill'), { recursive: true, force: true });
  mkdirSync(join(skillsTarget, 'adopt-skill'), { recursive: true });
  writeFileSync(join(skillsTarget, 'adopt-skill', 'SKILL.md'), '---\nname: adopt-skill\ndescription: Skill adopt-skill\n---\n# adopt-skill\n');

  rmSync(join(skillsTarget, 'conflict-skill'), { recursive: true, force: true });
  mkdirSync(join(skillsTarget, 'conflict-skill'), { recursive: true });
  writeFileSync(join(skillsTarget, 'conflict-skill', 'SKILL.md'), '---\nname: conflict-skill\n---\n# Diverged local\n');

  writeFileSync(join(codexExt, 'cmd.mjs'), 'console.log("v2");\n');

  const piExt = join(repo, 'extensions', 'pi', 'pi-missing-host');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({ name: 'pi-missing-host', version: '1.0.0' }));

  const issuesOut = await runCli(['list', '--issues']);
  assert.doesNotMatch(issuesOut, /clean-skill/);
  assert.doesNotMatch(issuesOut, /oc-clean/);
  assert.match(issuesOut, /unlinked-skill\s+needs-link/);
  assert.match(issuesOut, /adopt-skill\s+adoptable/);
  assert.match(issuesOut, /conflict-skill\s+unmanaged-conflict/);
  assert.match(issuesOut, /cx-refresh\s+v1\.0\.0\s+needs-refresh/);
  assert.match(issuesOut, /pi-missing-host\s+v1\.0\.0\s+host-not-installed/);

  // Combine --issues with scope & query & --json
  const combinedJson = JSON.parse(await runCli(['list', 'skills', 'adopt', '--issues', '--json']));
  assert.deepEqual(combinedJson.skills.map(s => s.id), ['adopt-skill']);
  assert.equal(combinedJson.extensions, undefined);

  // Scoped to clean-only host returns zero issues without throwing
  const cleanHostIssues = await runCli(['list', 'extensions', '--host', 'opencode', '--issues']);
  assert.doesNotMatch(cleanHostIssues, /oc-clean/);
});

test('agear list renders ANSI visual hierarchy under FORCE_COLOR=1, aligns columns, and stays plain in NO_COLOR / non-TTY / --json', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-list-ansi-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const opencodeBin = writeFakeCli(binDir, 'opencode', 'process.exit(0);');

  withIsolatedEnv(t, baseMachineEnv(home, {
    OPENCODE_CONFIG_DIR: join(home, '.config', 'opencode'),
    OPENCODE_BIN: opencodeBin,
  }));

  await runCli(['init', '--no-agear-skill']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const skillsTarget = join(home, '.agents', 'skills');

  for (const id of ['alpha', 'longer-conflict-skill']) {
    mkdirSync(join(repo, 'skills', id), { recursive: true });
    writeFileSync(join(repo, 'skills', id, 'SKILL.md'), `---\nname: ${id}\n---\n# ${id}\n`);
  }
  const ocExt = join(repo, 'extensions', 'opencode', 'oc-a');
  mkdirSync(ocExt, { recursive: true });
  writeFileSync(join(ocExt, 'package.json'), JSON.stringify({ name: 'oc-a', version: '1.0.0' }));
  writeFileSync(join(ocExt, 'index.ts'), 'export default {};\n');

  await runCli(['apply']);

  mkdirSync(join(repo, 'skills', 'pending-link'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'pending-link', 'SKILL.md'), '---\nname: pending-link\n---\n');
  rmSync(join(skillsTarget, 'longer-conflict-skill'), { recursive: true, force: true });
  mkdirSync(join(skillsTarget, 'longer-conflict-skill'), { recursive: true });
  writeFileSync(join(skillsTarget, 'longer-conflict-skill', 'SKILL.md'), '---\nname: longer-conflict-skill\n---\n# Conflict\n');

  const piExt = join(repo, 'extensions', 'pi', 'pi-ext-longer');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({ name: 'pi-ext-longer', version: '1.2.3' }));

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const colored = await runCli(['list']);
  assert.match(colored, /\x1b\[/);
  assert.match(stripAnsi(colored), /Next steps/);

  // `--json` remains pure valid JSON with zero ANSI even when FORCE_COLOR=1
  const jsonText = await runCli(['list', '--json']);
  assert.doesNotMatch(jsonText, /\x1b\[/);
  const parsedJson = JSON.parse(jsonText);
  assert.equal(parsedJson.skills.length, 3);
  assert.equal(parsedJson.extensions.length, 2);

  // `NO_COLOR=1` and `FORCE_COLOR=0` emit zero ANSI and match stripped colored text
  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const noColor = await runCli(['list']);
  assert.doesNotMatch(noColor, /\x1b\[/);
  assert.equal(stripAnsi(colored), noColor);

  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = '0';
  const forcedOff = await runCli(['list']);
  assert.doesNotMatch(forcedOff, /\x1b\[/);
  assert.equal(forcedOff, noColor);

  // Column alignment check on stripped ANSI lines
  const strippedLines = stripAnsi(colored).split('\n');
  const skillRows = strippedLines.filter(l => /^\s+(alpha|longer-conflict-skill|pending-link)\s+/.test(l));
  assert.equal(skillRows.length, 3);
  const skillSrcCols = skillRows.map(l => l.indexOf('[local]'));
  assert.ok(skillSrcCols.every(col => col === skillSrcCols[0] && col > 0), `misaligned skill rows:\n${skillRows.join('\n')}`);

  const extRows = strippedLines.filter(l => /^\s+(opencode|pi)\s+/.test(l));
  assert.equal(extRows.length, 2);
  const extSrcCols = extRows.map(l => l.indexOf('[local]'));
  assert.ok(extSrcCols.every(col => col === extSrcCols[0] && col > 0), `misaligned ext rows:\n${extRows.join('\n')}`);

  // Subprocess non-TTY piped test via bin/agear.mjs
  const binPath = join(ROOT, 'bin', 'agear.mjs');
  const pipedEnv = { ...process.env };
  delete pipedEnv.FORCE_COLOR;
  delete pipedEnv.NO_COLOR;
  const pipedRes = spawnSync(process.execPath, [binPath, 'list'], { env: pipedEnv, encoding: 'utf8' });
  assert.equal(pipedRes.status, 0);
  assert.doesNotMatch(pipedRes.stdout, /\x1b\[/);

  const forcedRes = spawnSync(process.execPath, [binPath, 'list'], {
    env: { ...pipedEnv, FORCE_COLOR: '1' },
    encoding: 'utf8',
  });
  assert.equal(forcedRes.status, 0);
  assert.match(forcedRes.stdout, /\x1b\[/);
  assert.equal(stripAnsi(forcedRes.stdout), pipedRes.stdout);
});

test('agear config list/set/help/key-guide emit ANSI under FORCE_COLOR=1, align columns, and keep config get clean', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-config-ansi-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);

  const runBoth = async (argv, deps) => {
    process.env.FORCE_COLOR = '1';
    delete process.env.NO_COLOR;
    const colored = await runCli(argv, deps);
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = '1';
    const plain = await runCli(argv, deps);
    return { colored, plain };
  };

  for (const [argv, deps] of [
    [['config', 'list'], undefined],
    [['config', '-h'], undefined],
    [['config', 'get', '-h'], undefined],
    [['config', 'set', '-h'], undefined],
    [['config', 'set', 'skillTargets', '-h'], undefined],
    [['config', 'set', 'hosts', '-h'], undefined],
    [['config', 'set', 'remote', '-h'], undefined],
    [['config', 'set', 'branch', 'develop'], undefined],
  ]) {
    const { colored, plain } = await runBoth(argv, deps);
    assert.match(colored, /\x1b\[/, `expected ANSI in: ${argv.join(' ')}`);
    assert.doesNotMatch(plain, /\x1b\[/, `unexpected ANSI in NO_COLOR: ${argv.join(' ')}`);
    assert.equal(stripAnsi(colored), plain, `plain/ANSI mismatch for: ${argv.join(' ')}`);
  }

  // `config set` aligned key rows & `skillTargets` guide aligned examples
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const guideColored = await runCli(['config', 'set', 'skillTargets', '-h']);
  const exCommentCols = stripAnsi(guideColored)
    .split('\n')
    .filter(l => l.includes('# '))
    .map(l => l.indexOf('# '));
  assert.ok(exCommentCols.length >= 4);
  assert.ok(exCommentCols.every(c => c === exCommentCols[0]));

  // `config get <key>` remains raw unstyled scalar even under FORCE_COLOR=1
  const branchVal = await runCli(['config', 'get', 'branch']);
  assert.equal(branchVal, 'develop');
  assert.doesNotMatch(branchVal, /\x1b\[/);
});

test('agear env list/check/setup/set/unset emit ANSI under FORCE_COLOR=1, align columns, keep --json pure, and never leak secrets', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-env-ansi-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const repoPath = join(root, 'repo');
  const secretsFile = join(root, 'config', 'secrets.env');
  mkdirSync(repoPath, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  writeFileSync(join(repoPath, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'short': {
        description: 'Short profile',
        vars: [
          { key: 'SHORT_USER', secret: false, required: true, hint: 'User email' },
        ],
      },
      'very-long-profile-identifier': {
        description: 'Longer profile with secret',
        vars: [
          { key: 'VERY_LONG_ENV_VARIABLE_API_TOKEN_NAME', secret: true, required: true, hint: 'API token' },
          { key: 'CFG_MODE', secret: false, required: false },
        ],
      },
    },
  }), 'utf8');

  const secretVal = 'super-secret-do-not-leak-xyz';
  const baseDeps = { repoPath, secretsFile, env: {}, noExitCode: true };

  // Check list, check, set, setup, unset under FORCE_COLOR=1 vs NO_COLOR=1
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const listColored = await runCli(['env', 'list'], baseDeps);
  const checkColored = await runCli(['env', 'check'], baseDeps);
  const listJson = await runCli(['env', 'list', '--json'], baseDeps);
  const checkJson = await runCli(['env', 'check', '--json'], baseDeps);

  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const listPlain = await runCli(['env', 'list'], baseDeps);
  const checkPlain = await runCli(['env', 'check'], baseDeps);

  assert.match(listColored, /\x1b\[/);
  assert.doesNotMatch(listPlain, /\x1b\[/);
  assert.equal(stripAnsi(listColored), listPlain);

  assert.match(checkColored, /\x1b\[/);
  assert.doesNotMatch(checkPlain, /\x1b\[/);
  assert.equal(stripAnsi(checkColored), checkPlain);

  assert.doesNotMatch(listJson, /\x1b\[/);
  assert.doesNotMatch(checkJson, /\x1b\[/);
  assert.equal(JSON.parse(listJson).profiles.length, 2);
  assert.equal(JSON.parse(checkJson).ready, false);

  // Verify column alignment in `env list` and `env check`
  const listRows = stripAnsi(listColored).split('\n').filter(l => l.includes('[global]'));
  assert.equal(listRows.length, 2);
  const scopeCols = listRows.map(l => l.indexOf('[global]'));
  assert.ok(scopeCols.every(c => c === scopeCols[0] && c > 0), `misaligned env list rows:\n${listRows.join('\n')}`);

  const checkRows = stripAnsi(checkColored).split('\n').filter(l => /^\s+[A-Z0-9_]+\s+MISSING/.test(l));
  assert.equal(checkRows.length, 3);
  const missingCols = checkRows.map(l => l.indexOf('MISSING'));
  assert.ok(missingCols.every(c => c === missingCols[0] && c > 0), `misaligned env check rows:\n${checkRows.join('\n')}`);

  // set, setup, unset under FORCE_COLOR=1 and NO_COLOR=1 with zero secret leaks
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const setColored = await runCli(['env', 'set', 'SHORT_USER', '--stdin'], { ...baseDeps, stdinText: 'alice@example.com\n' });
  const setupColored = await runCli(['env', 'setup', 'very-long-profile-identifier'], {
    ...baseDeps,
    promptSecret: async () => secretVal,
  });
  const unsetColored = await runCli(['env', 'unset', 'SHORT_USER'], baseDeps);

  assert.match(setColored, /\x1b\[/);
  assert.match(setupColored, /\x1b\[/);
  assert.match(unsetColored, /\x1b\[/);
  assert.doesNotMatch(setupColored, new RegExp(secretVal));
});

test('agear project and upstream subcommands emit ANSI under FORCE_COLOR=1, align columns, and match NO_COLOR plain text', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-proj-up-ansi-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const localApp = join(root, 'local-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(localApp, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  const runBoth = async (argv) => {
    process.env.FORCE_COLOR = '1';
    delete process.env.NO_COLOR;
    const colored = await runCli(argv);
    delete process.env.FORCE_COLOR;
    process.env.NO_COLOR = '1';
    const plain = await runCli(argv);
    return { colored, plain };
  };

  // Empty states for project list & upstream list
  for (const argv of [['project', 'list'], ['upstream', 'list']]) {
    const { colored, plain } = await runBoth(argv);
    assert.match(colored, /\x1b\[/, `expected ANSI in empty ${argv.join(' ')}`);
    assert.doesNotMatch(plain, /\x1b\[/, `unexpected ANSI in empty ${argv.join(' ')}`);
    assert.equal(stripAnsi(colored), plain);
  }

  // Seed two repo projects & bind one
  mkdirSync(join(repo, 'projects', 'a', 'skills', 's1'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'a', 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\n');
  mkdirSync(join(repo, 'projects', 'very-long-project-name', 'files'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'very-long-project-name', 'files', 'AGENTS.md'), '# Agents\n');

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const bindColored = await runCli(['project', 'bind', 'a', localApp]);
  assert.match(bindColored, /\x1b\[/);

  const projListRes = await runBoth(['project', 'list']);
  assert.match(projListRes.colored, /\x1b\[/);
  assert.doesNotMatch(projListRes.plain, /\x1b\[/);
  assert.equal(stripAnsi(projListRes.colored), projListRes.plain);

  // Align project names so status starts cleanly
  const projRows = stripAnsi(projListRes.colored)
    .split('\n')
    .filter(l => l.includes('bound') || l.includes('unbound'));
  assert.equal(projRows.length, 2);
  const statusCols = projRows.map(l => (l.includes('(unbound') ? l.indexOf('(unbound') : l.indexOf('bound')));
  assert.ok(statusCols.every(c => c === statusCols[0] && c > 0), `misaligned project rows:\n${projRows.join('\n')}`);

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const unbindColored = await runCli(['project', 'unbind', 'a']);
  assert.match(unbindColored, /\x1b\[/);

  // Seed skills + upstreams + lockfile for upstream list/import-lock/remove
  mkdirSync(join(repo, 'skills', 's-short'), { recursive: true });
  writeFileSync(join(repo, 'skills', 's-short', 'SKILL.md'), '---\nname: s-short\n---\n');
  mkdirSync(join(repo, 'skills', 's-much-longer-name'), { recursive: true });
  writeFileSync(join(repo, 'skills', 's-much-longer-name', 'SKILL.md'), '---\nname: s-much-longer-name\n---\n');

  const lockFile = join(root, 'skill-lock.json');
  writeFileSync(lockFile, JSON.stringify({
    version: 3,
    skills: {
      's-short': {
        source: 'org/repo-one',
        sourceType: 'github',
        sourceUrl: 'https://github.com/org/repo-one.git',
        skillPath: 'skills/s-short/SKILL.md',
        skillFolderHash: 'abcdef1234567890',
      },
      's-much-longer-name': {
        source: 'org/repo-two',
        sourceType: 'github',
        sourceUrl: 'https://github.com/org/repo-two.git',
        skillPath: 'skills/s-much-longer-name/SKILL.md',
        skillFolderHash: '1234567890abcdef',
      },
    },
  }));

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const importColored = await runCli(['upstream', 'import-lock', lockFile]);
  assert.match(importColored, /\x1b\[/);

  const upListRes = await runBoth(['upstream', 'list']);
  assert.match(upListRes.colored, /\x1b\[/);
  assert.doesNotMatch(upListRes.plain, /\x1b\[/);
  assert.equal(stripAnsi(upListRes.colored), upListRes.plain);

  const upRows = stripAnsi(upListRes.colored).split('\n').filter(l => l.includes('org/repo-'));
  assert.equal(upRows.length, 2);
  const srcCols = upRows.map(l => l.indexOf('org/repo-'));
  assert.ok(srcCols.every(c => c === srcCols[0] && c > 0), `misaligned upstream rows:\n${upRows.join('\n')}`);

  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const rmColored = await runCli(['upstream', 'remove', 's-short']);
  assert.match(rmColored, /\x1b\[/);
});

test('agear list supports project skills across projects scope, --project, query, --issues, --json, and ANSI/NO_COLOR parity', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-list-projects-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const alphaDir = join(root, 'alpha-app');
  mkdirSync(home, { recursive: true });
  mkdirSync(alphaDir, { recursive: true });
  withIsolatedEnv(t, baseMachineEnv(home));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  mkdirSync(join(repo, 'projects', 'alpha-app', 'skills', 'alpha-auth'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'alpha-app', 'skills', 'alpha-auth', 'SKILL.md'), '---\nname: alpha-auth\ndescription: OAuth session checks\n---\n# Auth\n');
  mkdirSync(join(repo, 'projects', 'alpha-app', 'skills', 'alpha-db'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'alpha-app', 'skills', 'alpha-db', 'SKILL.md'), '---\nname: alpha-db\ndescription: Postgres migrations\n---\n# DB\n');
  mkdirSync(join(repo, 'projects', 'beta-app', 'skills', 'beta-ops'), { recursive: true });
  writeFileSync(join(repo, 'projects', 'beta-app', 'skills', 'beta-ops', 'SKILL.md'), '---\nname: beta-ops\ndescription: Terraform helper\n---\n# Ops\n');

  await runCli(['project', 'bind', 'alpha-app', alphaDir]);
  await runCli(['apply']);

  // Create a local edit in alpha-db so it becomes local-modified
  writeFileSync(join(alphaDir, '.agents', 'skills', 'alpha-db', 'SKILL.md'), '---\nname: alpha-db\ndescription: Postgres migrations\n---\n# DB edited\n');

  // 1. Default `list` includes Project Skills section when project skills exist
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  const coloredAll = await runCli(['list']);
  delete process.env.FORCE_COLOR;
  process.env.NO_COLOR = '1';
  const plainAll = await runCli(['list']);
  assert.match(coloredAll, /\x1b\[/);
  assert.doesNotMatch(plainAll, /\x1b\[/);
  assert.equal(stripAnsi(coloredAll), plainAll);
  assert.match(plainAll, /Project Skills \(3\)/);
  assert.match(plainAll, /alpha-auth\s+synced/);
  assert.match(plainAll, /alpha-db\s+local-modified/);
  assert.match(plainAll, /beta-ops\s+unbound/);

  // 2. `list projects`, `--project`, query, `--issues`, and `--json`
  const scopedProj = await runCli(['list', 'projects', 'oauth']);
  assert.match(scopedProj, /alpha-auth/);
  assert.doesNotMatch(scopedProj, /alpha-db/);
  assert.doesNotMatch(scopedProj, /^Skills \(/m);

  const singleProjJson = JSON.parse(await runCli(['list', '--project', 'alpha-app', '--issues', '--json']));
  assert.equal(singleProjJson.project, 'alpha-app');
  assert.equal(singleProjJson.skills, undefined);
  assert.deepEqual(singleProjJson.projectSkills.map(s => [s.id, s.status]), [['alpha-db', 'local-modified']]);
});

test('agear search (and find alias) supports multi-token matching, extension descriptions, and JSON output', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-search-cli-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const binDir = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const ompBin = writeFakeCli(binDir, 'omp', 'process.exit(0);');
  withIsolatedEnv(t, baseMachineEnv(home, { OMP_BIN: ompBin }));

  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');

  mkdirSync(join(repo, 'skills', 'git-hygiene'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'git-hygiene', 'SKILL.md'), '---\nname: git-hygiene\ndescription: Clean branch workflow\n---\n# Git\n');

  const ompExt = join(repo, 'extensions', 'omp', 'git-lens');
  mkdirSync(ompExt, { recursive: true });
  writeFileSync(join(ompExt, 'package.json'), JSON.stringify({
    name: 'git-lens',
    version: '1.4.0',
    description: 'Interactive git blame panel',
  }));

  const piExt = join(repo, 'extensions', 'pi', 'sql-runner');
  mkdirSync(piExt, { recursive: true });
  writeFileSync(join(piExt, 'package.json'), JSON.stringify({
    name: 'sql-runner',
    version: '0.9.0',
    description: 'Execute SQLite queries safely',
  }));

  // Requires query or filter flag when invoked without args
  await assert.rejects(() => runCli(['search']), /Usage: agear search/);
  assert.match(await runCli(['search', '-h']), /Usage: agear search/);
  assert.match(await runCli(['find', '-h']), /Usage: agear search/);

  // Cross-scope query + multi-token across host + description/id + alias `find`
  const searchAll = await runCli(['search', 'git']);
  assert.match(searchAll, /git-hygiene/);
  assert.match(searchAll, /git-lens/);
  assert.doesNotMatch(searchAll, /sql-runner/);

  const multiTokenExt = JSON.parse(await runCli(['search', 'extensions', 'omp blame', '-j']));
  assert.equal(multiTokenExt.schema_version, 1);
  assert.equal(multiTokenExt.extensions.length, 1);
  assert.equal(multiTokenExt.extensions[0].id, 'git-lens');
  assert.equal(multiTokenExt.extensions[0].description, 'Interactive git blame panel');

  const findAlias = await runCli(['find', 'sqlite']);
  assert.match(findAlias, /sql-runner/);
  assert.doesNotMatch(findAlias, /git-lens/);
});





