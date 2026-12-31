import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCliResult } from '../src/cli.mjs';
import {
  generateCompletionScript,
  getCompletionInstallHint,
  runCompletion,
  SUPPORTED_COMPLETION_SHELLS,
} from '../src/commands/completion.mjs';
import { parseCompleteArgv } from '../src/core/complete.mjs';
import { shouldSkipUpdateCheck } from '../src/core/update-check.mjs';
import { createNodeScriptBin } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'agear.mjs');

function makeTempDir(t, prefix = 'agear-completion-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBaseEnv(home, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    NO_COLOR: '1',
    AGEAR_NO_UPDATE_CHECK: '1',
    ...extra,
  };
}

function runCompleteBin(args, env, { cwd = ROOT } = {}) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [BIN, '__complete', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  });
  const elapsedMs = Date.now() - started;
  if (res.error) throw res.error;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    elapsedMs,
  };
}

function parseLines(stdout) {
  assert.ok(!stdout.includes('\r'), `output must use LF only, got CR in: ${JSON.stringify(stdout)}`);
  assert.ok(!stdout.includes('\u001b'), `output must contain zero ANSI escapes: ${JSON.stringify(stdout)}`);
  if (!stdout) return [];
  assert.ok(stdout.endsWith('\n'), 'non-empty output must end with LF');
  return stdout
    .slice(0, -1)
    .split('\n')
    .map(line => {
      const idx = line.indexOf('\t');
      assert.ok(idx > 0, `expected value\\tdescription line, got: ${JSON.stringify(line)}`);
      return { value: line.slice(0, idx), description: line.slice(idx + 1) };
    });
}

function hasExecutable(cmd) {
  const check = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  return !check.error && check.status === 0;
}

function resolvePowerShellExe() {
  for (const candidate of ['pwsh', 'powershell.exe', 'powershell']) {
    const res = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (!res.error && res.status === 0) return candidate;
  }
  return null;
}

function createFixtureWorkspace(t) {
  const root = makeTempDir(t, 'agear-comp-fix-');
  const home = join(root, 'home');
  const configDir = join(home, '.config', 'agear');
  const repoPath = join(root, 'repo');
  const localAppDir = join(root, 'work', 'alpha-app');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(localAppDir, { recursive: true });

  // Global skills
  const makeSkill = (base, id, frontmatterDesc) => {
    const dir = join(base, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${id}\ndescription: ${frontmatterDesc}\n---\n\n# ${id}\n`, 'utf8');
  };

  makeSkill(join(repoPath, 'skills'), 'alpha-helper', '"Helps with alpha\tworkflows"');
  makeSkill(join(repoPath, 'skills'), 'beta-lint', '>\n  Multi-line lint\n  guidance for repos');
  makeSkill(join(repoPath, 'skills'), 'gamma-tool', 'Gamma automation skill');
  mkdirSync(join(repoPath, 'skills', '.hidden-skill'), { recursive: true });

  // Bound project & repo-only project
  makeSkill(join(repoPath, 'projects', 'alpha-app', 'skills'), 'app-deploy', 'Deploy alpha app');
  makeSkill(join(repoPath, 'projects', 'alpha-app', 'skills'), 'app-db', 'Migrate alpha DB');
  makeSkill(join(repoPath, 'projects', 'cloud-ops', 'skills'), 'k8s-audit', 'Audit Kubernetes clusters');

  // Extensions
  mkdirSync(join(repoPath, 'extensions', 'omp', 'omp-git'), { recursive: true });
  mkdirSync(join(repoPath, 'extensions', 'codex', 'codex-helper'), { recursive: true });

  // upstreams.json
  writeFileSync(join(repoPath, 'upstreams.json'), JSON.stringify({
    version: 1,
    skills: {
      'alpha-helper': { source: 'owner/alpha-repo', url: 'https://github.com/owner/alpha-repo.git' },
      'project/alpha-app/app-deploy': { source: 'owner/deploy-skill', url: 'https://github.com/owner/deploy-skill.git' },
    },
  }, null, 2), 'utf8');

  // mcp templates
  mkdirSync(join(repoPath, 'mcp'), { recursive: true });
  writeFileSync(join(repoPath, 'mcp', 'github.json'), JSON.stringify({
    schema_version: 1,
    id: 'github',
    transport: 'stdio',
    command: 'npx',
  }, null, 2), 'utf8');
  writeFileSync(join(repoPath, 'mcp', 'docs-http.json'), JSON.stringify({
    schema_version: 1,
    id: 'docs-http',
    transport: 'http',
    url: 'https://mcp.example.com/mcp',
  }, null, 2), 'utf8');

  // env-profiles.json (global + project)
  writeFileSync(join(repoPath, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'openai-main': { description: 'Primary OpenAI token', keys: ['OPENAI_API_KEY'] },
      'mcp-github': { keys: ['GITHUB_TOKEN'] },
    },
  }, null, 2), 'utf8');
  writeFileSync(join(repoPath, 'projects', 'alpha-app', 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'app-prod': { description: 'Alpha production secrets', keys: ['DATABASE_URL', 'API_KEY'] },
    },
  }, null, 2), 'utf8');

  // v2-config.json
  writeFileSync(join(configDir, 'v2-config.json'), JSON.stringify({
    version: 2,
    repoPath,
    remote: 'origin',
    branch: 'main',
    syncMode: 'read-write',
    projects: {
      'alpha-app': localAppDir,
    },
    ignoredSkills: ['gamma-tool', 'project/alpha-app/old-local'],
  }, null, 2), 'utf8');

  const env = makeBaseEnv(home);
  delete env.AGEAR_REPO;
  delete env.AGEAR_CONFIG_DIR;
  return { root, home, configDir, repoPath, localAppDir, env };
}

test('src/core/complete.mjs strictly imports only node:fs, node:os, and node:path', () => {
  const src = readFileSync(join(ROOT, 'src', 'core', 'complete.mjs'), 'utf8');
  const staticImports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gmu)].map(m => m[1]);
  assert.deepEqual([...new Set(staticImports)].sort(), ['node:fs', 'node:os', 'node:path']);
  assert.doesNotMatch(src, /\bimport\s*\(/u, 'complete.mjs must not dynamically import any module');
  assert.doesNotMatch(src, /child_process/u, 'complete.mjs must never import child_process');
  const codeOnly = src.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/gu, '""');
  assert.doesNotMatch(codeOnly, /\bfetch\s*\(|node:http|node:https|\bhttps?:\/\//u, 'complete.mjs must not perform network calls');
  assert.doesNotMatch(codeOnly, /\b(?:writeFile|mkdir|unlink|rm|rename|appendFile)(?:Sync)?\s*\(/u, 'complete.mjs must be read-only');
});

test('completion command generates scripts, -j envelopes, works without git, skips update checks, and rejects invalid shells', async t => {
  assert.deepEqual([...SUPPORTED_COMPLETION_SHELLS], ['bash', 'zsh', 'fish', 'powershell']);

  for (const shell of SUPPORTED_COMPLETION_SHELLS) {
    const script = generateCompletionScript(shell);
    const hint = getCompletionInstallHint(shell);
    assert.ok(script.length > 50, `${shell} script should be non-empty`);
    assert.ok(!script.includes('\r'), `${shell} script must use LF line endings`);
    assert.ok(hint.length > 10, `${shell} install hint should be non-empty`);

    const jsonRes = runCompletion([shell], { json: true });
    assert.equal(jsonRes.exitCode, 0);
    const parsed = JSON.parse(jsonRes.text);
    assert.equal(parsed.schema_version, 1);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.code, 'OK');
    assert.equal(parsed.shell, shell);
    assert.equal(parsed.script, script);
    assert.equal(parsed.install_hint, hint);

    const cliRes = await runCliResult(['completion', shell], {
      env: { ...process.env, PATH: '', AGEAR_GIT_BIN: '/nonexistent/git' },
    });
    assert.equal(cliRes.exitCode, 0);
    assert.equal(`${cliRes.text}\n`, script);

    assert.equal(
      shouldSkipUpdateCheck({
        argv: ['completion', shell],
        isTTY: true,
        installRoot: makeTempDir(t),
      }).skip,
      true,
    );
  }

  // Zsh spelling & escaping sanity
  const zshScript = generateCompletionScript('zsh');
  assert.ok(zshScript.startsWith('#compdef agear\n'));
  assert.doesNotMatch(zshScript, /agEAr/);
  assert.match(zshScript, /_describe -t agear 'agear' completions/);
  assert.match(zshScript, /\$\{val\/\/:\/\\\\:\}/);

  // Fish must never interpolate user input into `string match -r`
  const fishScript = generateCompletionScript('fish');
  assert.doesNotMatch(fishScript, /string\s+match\s+-r/u);
  assert.match(fishScript, /commandline -opc/);
  assert.match(fishScript, /commandline -ct/);

  // Invalid / missing shell handling
  for (const args of [[], ['cmd'], ['tcsh']]) {
    assert.throws(
      () => runCompletion(args),
      err => err?.code === 'INVALID_SHELL'
        && err?.exitCode === 1
        && /bash, zsh, fish, powershell/.test(err.message),
    );
  }
  assert.throws(
    () => runCompletion(['bash', 'extra']),
    err => err?.code === 'INVALID_ARGS' && err?.exitCode === 1,
  );

  const badSub = spawnSync(process.execPath, [BIN, 'completion', 'cmd', '-j'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(badSub.status, 1);
  const badJson = JSON.parse(badSub.stdout);
  assert.equal(badJson.schema_version, 1);
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'INVALID_SHELL');
  assert.match(badJson.error, /bash, zsh, fish, powershell/);
});

test('POSIX shell syntax checks and live Bash completion harness handle descriptions, globs, and colons', { skip: process.platform === 'win32' }, t => {
  const dir = makeTempDir(t, 'agear-sh-syntax-');

  // Bash syntax check + live completion behavior
  const bashScript = generateCompletionScript('bash');
  const bashFile = join(dir, 'agear.bash');
  writeFileSync(bashFile, bashScript, 'utf8');
  const bashSyntax = spawnSync('bash', ['-n', bashFile], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(bashSyntax.status, 0, bashSyntax.stderr);
  assert.equal(bashSyntax.stderr, '');

  const harness = [
    `source "${bashFile}"`,
    'agear() {',
    '  printf "alpha*\\tglob test\\ngit:skills/foo/SKILL.md\\tmerge conflict\\nplain\\tdesc with spaces\\n"',
    '}',
    'COMP_WORDBREAKS=" \\t\\n\\"\'><=;|&(:"',
    'COMP_WORDS=(agear resolve "")',
    'COMP_CWORD=2',
    'COMP_LINE="agear resolve "',
    '_agear_complete',
    'printf "COUNT=%s\\n" "${#COMPREPLY[@]}"',
    'for r in "${COMPREPLY[@]}"; do printf "ITEM=%s\\n" "$r"; done',
    'COMP_WORDS=(agear resolve git : skills/f)',
    'COMP_CWORD=4',
    'COMP_LINE="agear resolve git:skills/f"',
    '_agear_complete',
    'for r in "${COMPREPLY[@]}"; do printf "COLON=%s\\n" "$r"; done',
  ].join('\n');
  const bashRun = spawnSync('bash', ['-c', harness], { cwd: dir, encoding: 'utf8', timeout: 5_000 });
  assert.equal(bashRun.status, 0, bashRun.stderr);
  assert.equal(bashRun.stderr, '');
  assert.match(bashRun.stdout, /COUNT=3/);
  assert.match(bashRun.stdout, /ITEM=alpha\*/);
  assert.match(bashRun.stdout, /ITEM=git:skills\/foo\/SKILL\.md/);
  assert.match(bashRun.stdout, /ITEM=plain/);
  assert.match(bashRun.stdout, /COLON=skills\/foo\/SKILL\.md/);

  // Zsh syntax check if installed
  if (hasExecutable('zsh')) {
    const zshFile = join(dir, '_agear');
    writeFileSync(zshFile, generateCompletionScript('zsh'), 'utf8');
    const zshSyntax = spawnSync('zsh', ['-n', zshFile], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(zshSyntax.status, 0, zshSyntax.stderr);
    assert.equal(zshSyntax.stderr, '');
  }

  // Fish syntax check if installed
  if (hasExecutable('fish')) {
    const fishFile = join(dir, 'agear.fish');
    writeFileSync(fishFile, generateCompletionScript('fish'), 'utf8');
    const fishSyntax = spawnSync('fish', ['--no-execute', fishFile], { encoding: 'utf8', timeout: 5_000 });
    assert.equal(fishSyntax.status, 0, fishSyntax.stderr);
    assert.equal(fishSyntax.stderr, '');
  }
});

test('Windows PowerShell parser and live CommandCompletion validate generated PowerShell script', { skip: process.platform !== 'win32' }, t => {
  const psExe = resolvePowerShellExe();
  assert.ok(psExe, 'Expected PowerShell executable on windows-latest');

  const dir = makeTempDir(t, 'agear-ps-comp-');
  const psFile = join(dir, 'agear.ps1');
  writeFileSync(psFile, generateCompletionScript('powershell'), 'utf8');

  const parseCmd = [
    `$code = Get-Content -Raw -LiteralPath '${psFile.replace(/'/g, "''")}'`,
    '$tokens = $null; $errors = $null',
    '[void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)',
    'if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.ToString() }; exit 1 }',
    'Write-Output "PARSE_OK"',
  ].join('\n');
  const parseRes = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(parseRes.status, 0, parseRes.stderr || parseRes.stdout);
  assert.match(parseRes.stdout, /PARSE_OK/);

  // Live CompleteInput test using an agear.cmd shim forwarding to bin/agear.mjs
  const binDir = join(dir, 'bin');
  const binPathEsc = BIN.replace(/\\/g, '/');
  createNodeScriptBin(binDir, 'agear', `import { pathToFileURL } from 'node:url';\nawait import(pathToFileURL(${JSON.stringify(binPathEsc)}).href);\n`);
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const liveCmd = [
    `. '${psFile.replace(/'/g, "''")}'`,
    "$res = [System.Management.Automation.CommandCompletion]::CompleteInput('agear completion ', 17, $null)",
    '$res.CompletionMatches | ForEach-Object { $_.CompletionText }',
  ].join('\n');
  const liveRes = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', liveCmd], {
    env: { ...makeBaseEnv(dir), [pathKey]: `${binDir};${process.env[pathKey] || ''}` },
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(liveRes.status, 0, liveRes.stderr || liveRes.stdout);
  const matches = liveRes.stdout.split(/\r?\n/u).map(s => s.trim()).filter(Boolean).sort();
  assert.deepEqual(matches, ['bash', 'fish', 'powershell', 'zsh']);
});

test('agear __complete fast path resolves dynamic contexts accurately across all commands', t => {
  const fx = createFixtureWorkspace(t);

  // 1. Top-level commands & prefix filter
  const topRes = runCompleteBin(['--shell', 'zsh', '--cword', '1', '--', 'agear', ''], fx.env);
  assert.equal(topRes.status, 0);
  assert.equal(topRes.stderr, '');
  const topItems = parseLines(topRes.stdout);
  const topVals = topItems.map(i => i.value);
  for (const cmd of [
    'init', 'status', 'diff', 'sync', 'resolve', 'apply', 'add', 'update',
    'list', 'search', 'remove', 'eject', 'unlink', 'project', 'mcp', 'ignore',
    'unignore', 'upstream', 'env', 'run', 'config', 'doctor', 'path',
    'upgrade', 'self-update', 'tui', 'completion', 'join', 'leave', 'share',
  ]) {
    assert.ok(topVals.includes(cmd), `missing top-level command: ${cmd}`);
  }

  const proPrefix = parseLines(runCompleteBin(['--shell', 'bash', '--cword', '1', '--', 'agear', 'pro'], fx.env).stdout);
  assert.deepEqual(proPrefix.map(i => i.value), ['project']);

  // 2. project subcommands & dynamic projects (bound path vs repo-only)
  const projSubs = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'project', ''], fx.env).stdout);
  for (const sub of ['list', 'add', 'bind', 'targets', 'import', 'move', 'rename', 'unbind', 'remove']) {
    assert.ok(projSubs.some(i => i.value === sub), `missing project subcommand: ${sub}`);
  }

  for (const sub of ['move', 'bind', 'targets', 'import', 'rename', 'unbind', 'remove']) {
    const projs = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'project', sub, ''], fx.env).stdout);
    const alpha = projs.find(i => i.value === 'alpha-app');
    const cloud = projs.find(i => i.value === 'cloud-ops');
    assert.ok(alpha && alpha.description.includes('alpha-app'), `project ${sub}: expected alpha-app binding desc`);
    assert.equal(cloud?.description, 'repo-only');
  }

  // 3. project move <proj> <TAB> (global skills, excluding entered, multiline/tab sanitized)
  const moveGlobal = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'move', 'alpha-app', ''],
    fx.env,
  ).stdout);
  assert.deepEqual(moveGlobal.map(i => i.value), ['alpha-helper', 'beta-lint', 'gamma-tool']);
  assert.equal(moveGlobal[0].description, 'Helps with alpha workflows');
  assert.equal(moveGlobal[1].description, 'Multi-line lint guidance for repos');

  const moveGlobalDedup = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '5', '--', 'agear', 'project', 'move', 'alpha-app', 'alpha-helper', ''],
    fx.env,
  ).stdout);
  assert.deepEqual(moveGlobalDedup.map(i => i.value), ['beta-lint', 'gamma-tool']);

  // --to-global before or after project name / cursor switches to project skills
  const moveToGlobalAfter = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '5', '--', 'agear', 'project', 'move', 'alpha-app', '--to-global', ''],
    fx.env,
  ).stdout);
  assert.deepEqual(moveToGlobalAfter.map(i => i.value), ['app-db', 'app-deploy']);

  const moveToGlobalTrailing = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'move', 'alpha-app', '', '--to-global'],
    fx.env,
  ).stdout);
  assert.deepEqual(moveToGlobalTrailing.map(i => i.value), ['app-db', 'app-deploy']);

  // project move flags
  const moveFlags = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'move', 'alpha-app', '--'],
    fx.env,
  ).stdout).map(i => i.value);
  for (const f of ['--to-global', '--dry-run', '--force', '--no-apply', '--yes', '--json']) {
    assert.ok(moveFlags.includes(f), `missing project move flag: ${f}`);
  }

  // 4. remove / rm
  const rmItems = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'remove', ''], fx.env).stdout).map(i => i.value);
  for (const expected of ['skill', 'extension', 'project', 'env', 'alpha-helper', 'project/alpha-app/app-deploy', 'project/cloud-ops/k8s-audit']) {
    assert.ok(rmItems.includes(expected), `missing remove completion: ${expected}`);
  }
  const rmFlags = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'rm', '--'], fx.env).stdout).map(i => i.value);
  for (const f of ['--keep-local', '--dry-run', '--force']) {
    assert.ok(rmFlags.includes(f), `missing rm flag: ${f}`);
  }

  // 5. ignore / unignore
  const ignoreItems = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'ignore', ''], fx.env).stdout).map(i => i.value);
  assert.ok(ignoreItems.includes('alpha-helper'));
  assert.ok(!ignoreItems.includes('gamma-tool'), 'already ignored skill should be excluded');
  const unignoreItems = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'unignore', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(unignoreItems, ['gamma-tool', 'project/alpha-app/old-local']);

  // 6. update / upstream
  const updateItems = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'update', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(updateItems, ['alpha-helper', 'project/alpha-app/app-deploy']);
  const upstreamSubs = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'upstream', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(upstreamSubs, ['import-lock', 'list', 'pin', 'remove']);
  const upstreamKeys = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'upstream', 'pin', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(upstreamKeys, ['alpha-helper', 'project/alpha-app/app-deploy']);

  // 7. mcp
  const mcpSubs = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'mcp', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(mcpSubs, ['add', 'apply', 'import', 'list', 'remove']);
  const mcpRemove = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'mcp', 'remove', ''], fx.env).stdout);
  assert.deepEqual(mcpRemove.map(i => i.value), ['docs-http', 'github']);

  // 8. env
  const envSubs = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'env', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(envSubs, ['add', 'check', 'list', 'remove', 'set', 'setup', 'unset']);
  const envSetup = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'env', 'setup', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(envSetup, ['mcp-github', 'openai-main', 'project/alpha-app:app-prod']);

  // 9. config
  const cfgKeys = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'config', 'set', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(cfgKeys, ['branch', 'hosts', 'ignoredSkills', 'preferredCli', 'remote', 'repo', 'skillTargets', 'syncMode', 'tools']);
  const syncModes = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '4', '--', 'agear', 'config', 'set', 'syncMode', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(syncModes, ['read-only', 'read-write']);
  const toolIds = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '4', '--', 'agear', 'config', 'set', 'tools', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(toolIds, [
    'auto', 'claude', 'cline', 'codebuddy', 'codex', 'copilot',
    'cursor', 'dsh-tui', 'omp', 'openclaw', 'opencode', 'pi', 'roo',
  ]);
  const commaTools = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '4', '--', 'agear', 'config', 'set', 'tools', 'claude,co'], fx.env).stdout).map(i => i.value);
  assert.deepEqual(commaTools, ['claude,codebuddy', 'claude,codex', 'claude,copilot']);

  // 10. completion subcommand
  const shells = parseLines(runCompleteBin(['--shell', 'fish', '--cword', '2', '--', 'agear', 'completion', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(shells, ['bash', 'fish', 'powershell', 'zsh']);

  // 11. AGEAR_CONFIG_DIR override
  const altCfgDir = makeTempDir(t, 'agear-alt-cfg-');
  const altRepo = join(altCfgDir, 'alt-repo');
  mkdirSync(join(altRepo, 'skills', 'custom-alt-skill'), { recursive: true });
  writeFileSync(join(altCfgDir, 'v2-config.json'), JSON.stringify({ version: 2, repoPath: altRepo, projects: {} }), 'utf8');
  const altRes = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '2', '--', 'agear', 'ignore', ''],
    { ...fx.env, AGEAR_CONFIG_DIR: altCfgDir },
  ).stdout);
  assert.deepEqual(altRes.map(i => i.value), ['custom-alt-skill']);

  // 12. PowerShell 5.1 style argv without `--` or trailing empty string
  const psParsed = parseCompleteArgv(['--shell', 'powershell', '--cword', '2', 'agear', 'completion']);
  assert.equal(psParsed.shell, 'powershell');
  assert.equal(psParsed.cword, 2);
  assert.deepEqual(psParsed.words, ['agear', 'completion']);
  const psDropRes = parseLines(runCompleteBin(['--shell', 'powershell', '--cword', '2', 'agear', 'completion'], fx.env).stdout);
  assert.deepEqual(psDropRes.map(i => i.value), ['bash', 'fish', 'powershell', 'zsh']);
});

test('agear __complete offers preferredCli config key and its six CLI values', t => {
  const fx = createFixtureWorkspace(t);
  const getKeys = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'config', 'get', ''], fx.env).stdout).map(i => i.value);
  assert.ok(getKeys.includes('preferredCli'), `config get <TAB> must include preferredCli, got: ${getKeys.join(',')}`);
  const setKeys = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'config', 'set', ''], fx.env).stdout).map(i => i.value);
  assert.ok(setKeys.includes('preferredCli'), `config set <TAB> must include preferredCli, got: ${setKeys.join(',')}`);
  const cliValues = parseLines(runCompleteBin(['--shell', 'zsh', '--cword', '4', '--', 'agear', 'config', 'set', 'preferredCli', ''], fx.env).stdout).map(i => i.value);
  assert.deepEqual(cliValues, ['auto', 'claude', 'codex', 'gemini', 'opencode', 'pi']);
});

test('agear __complete is fail-safe, read-only, injection-safe, and fast on missing/corrupt state', t => {
  // Uninitialized empty HOME
  const emptyHome = makeTempDir(t, 'agear-comp-empty-');
  const emptyEnv = makeBaseEnv(emptyHome);
  delete emptyEnv.AGEAR_REPO;
  delete emptyEnv.AGEAR_CONFIG_DIR;

  const emptyTop = runCompleteBin(['--shell', 'zsh', '--cword', '1', '--', 'agear', ''], emptyEnv);
  assert.equal(emptyTop.status, 0);
  assert.equal(emptyTop.stderr, '');
  assert.ok(parseLines(emptyTop.stdout).length > 10);

  const emptySkills = runCompleteBin(['--shell', 'zsh', '--cword', '2', '--', 'agear', 'ignore', ''], emptyEnv);
  assert.equal(emptySkills.status, 0);
  assert.equal(emptySkills.stderr, '');
  assert.equal(emptySkills.stdout, '');
  assert.deepEqual(readdirSync(emptyHome), [], '__complete must never create files in HOME');

  // Corrupt JSON config, upstreams, and env-profiles
  const corruptCfgDir = join(emptyHome, '.config', 'agear');
  const corruptRepo = join(emptyHome, 'corrupt-repo');
  mkdirSync(corruptCfgDir, { recursive: true });
  mkdirSync(corruptRepo, { recursive: true });
  writeFileSync(join(corruptCfgDir, 'v2-config.json'), '{broken json', 'utf8');
  writeFileSync(join(corruptRepo, 'upstreams.json'), 'not-json', 'utf8');
  writeFileSync(join(corruptRepo, 'env-profiles.json'), '[[[', 'utf8');

  const corruptEnv = makeBaseEnv(emptyHome, { AGEAR_REPO: corruptRepo });
  for (const args of [
    ['--shell', 'zsh', '--cword', '2', '--', 'agear', 'update', ''],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'env', 'setup', ''],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'project', 'move', ''],
  ]) {
    const res = runCompleteBin(args, corruptEnv);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout, '');
  }

  // Special characters / regex metacharacters / traversal must never crash
  for (const weird of ['[', '(', '*', 'git:skills', '../../etc', 'a\tb\nc', '$(whoami)']) {
    const res = runCompleteBin(['--shell', 'fish', '--cword', '4', '--', 'agear', 'project', 'move', weird, weird], corruptEnv);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    assert.ok(existsSync(corruptRepo));
  }

  // Warm fast-path latency budget (CI-safe upper bound)
  const warm = runCompleteBin(['--shell', 'zsh', '--cword', '1', '--', 'agear', ''], emptyEnv);
  assert.equal(warm.status, 0);
  const maxMs = process.platform === 'win32' ? 500 : 250;
  assert.ok(warm.elapsedMs < maxMs, `expected fast __complete (<${maxMs}ms), took ${warm.elapsedMs}ms`);
});

test('subcommand aliases normalize to exact flag tables without leaking parent options', t => {
  const fx = createFixtureWorkspace(t);

  const jsonHelpDoubleCases = [
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'project', 'list', '--'],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'project', 'ls', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'rename', 'app', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'mv', 'app', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'unbind', 'app', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'skill-dirs', 'app', '--'],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'mcp', 'list', '--'],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'mcp', 'ls', '--'],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'env', 'list', '--'],
    ['--shell', 'zsh', '--cword', '3', '--', 'agear', 'env', 'ls', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'env', 'unset', 'KEY', '--'],
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'env', 'rm', 'KEY', '--'],
  ];

  for (const args of jsonHelpDoubleCases) {
    const res = runCompleteBin(args, fx.env);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
    assert.deepEqual(parseLines(res.stdout).map(i => i.value), ['--help', '--json'], `unexpected flags for ${args.join(' ')}`);

    const shortArgs = [...args.slice(0, -1), '-'];
    const shortRes = runCompleteBin(shortArgs, fx.env);
    assert.equal(shortRes.status, 0);
    assert.equal(shortRes.stderr, '');
    assert.deepEqual(parseLines(shortRes.stdout).map(i => i.value), ['--help', '--json', '-h', '-j'], `unexpected short flags for ${shortArgs.join(' ')}`);
  }

  const projectRmFlags = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'project', 'rm', 'app', '--'],
    fx.env,
  ).stdout).map(i => i.value);
  assert.deepEqual(projectRmFlags, ['--dry-run', '--help', '--json']);

  const mcpRmFlags = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '4', '--', 'agear', 'mcp', 'rm', 'github', '--'],
    fx.env,
  ).stdout).map(i => i.value);
  assert.deepEqual(mcpRmFlags, ['--dry-run', '--force', '--help', '--json']);
});

test('readSkillDescription and listMcpServerIds skip non-regular files and files larger than 1 MiB', t => {
  const fx = createFixtureWorkspace(t);
  const oversizedBytes = 1024 * 1024 + 64;

  // Oversized SKILL.md with valid frontmatter at the top
  const bigSkillDir = join(fx.repoPath, 'skills', 'zzz-big-skill');
  mkdirSync(bigSkillDir, { recursive: true });
  const bigHeader = '---\nname: zzz-big-skill\ndescription: Should not be read\n---\n\n';
  writeFileSync(join(bigSkillDir, 'SKILL.md'), bigHeader + 'x'.repeat(oversizedBytes - bigHeader.length), 'utf8');

  // Non-regular SKILL.md (directory)
  const dirSkillDir = join(fx.repoPath, 'skills', 'zzz-dir-skill');
  mkdirSync(join(dirSkillDir, 'SKILL.md'), { recursive: true });

  const skillItems = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '2', '--', 'agear', 'ignore', 'zzz-'],
    fx.env,
  ).stdout);
  assert.deepEqual(skillItems, [
    { value: 'zzz-big-skill', description: 'global skill' },
    { value: 'zzz-dir-skill', description: 'global skill' },
  ]);

  // Oversized MCP template JSON
  const bigMcpPrefix = '{"schema_version":1,"id":"zzz-big-mcp","transport":"stdio","command":"npx","pad":"';
  const bigMcpSuffix = '"}';
  writeFileSync(
    join(fx.repoPath, 'mcp', 'zzz-big-mcp.json'),
    bigMcpPrefix + 'y'.repeat(oversizedBytes - bigMcpPrefix.length - bigMcpSuffix.length) + bigMcpSuffix,
    'utf8',
  );

  const mcpRes = runCompleteBin(['--shell', 'zsh', '--cword', '3', '--', 'agear', 'mcp', 'remove', 'zzz-'], fx.env);
  assert.equal(mcpRes.status, 0);
  assert.equal(mcpRes.stderr, '');
  assert.deepEqual(parseLines(mcpRes.stdout), [
    { value: 'zzz-big-mcp', description: 'MCP server template' },
  ]);
});

test('shouldSkipUpdateCheck skips doctor, completion, and __complete superset', t => {
  const installRoot = makeTempDir(t, 'agear-skip-root-');
  const stderr = { isTTY: true, write() { return true; } };
  for (const cmd of ['doctor', 'completion', '__complete']) {
    assert.deepEqual(
      shouldSkipUpdateCheck({ argv: [cmd], env: {}, stderr, installRoot }),
      { skip: true, reason: `command:${cmd}` },
    );
  }
});

test('agear __complete completes comma-separated --skills for share create/push', t => {
  const fx = createFixtureWorkspace(t);
  mkdirSync(join(fx.repoPath, '.git'), { recursive: true });
  mkdirSync(join(fx.repoPath, 'projects', 'alpha-app', 'skills', 'proj-one'), { recursive: true });
  writeFileSync(
    join(fx.repoPath, 'projects', 'alpha-app', 'skills', 'proj-one', 'SKILL.md'),
    '---\nname: proj-one\ndescription: Project skill one\n---\n',
    'utf8',
  );
  writeFileSync(
    join(fx.repoPath, 'shares.json'),
    JSON.stringify({
      schema_version: 1,
      shares: {
        'proj-share': {
          repo: 'https://github.com/acme/proj-share.git',
          branch: 'main',
          source: { kind: 'project', project: 'alpha-app' },
          skills: ['proj-one'],
          lastPushedAt: null,
        },
      },
    }, null, 2) + '\n',
    'utf8',
  );

  // 1. share create --skills alpha-helper,<TAB> (global scope)
  const createGlobal = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '6', '--', 'agear', 'share', 'create', 'team', 'https://example.com/r.git', '--skills', 'alpha-helper,'],
    fx.env,
  ).stdout);
  assert.ok(createGlobal.some(i => i.value === 'alpha-helper,beta-lint'), `expected comma-separated global skill, got: ${JSON.stringify(createGlobal)}`);
  assert.ok(!createGlobal.some(i => i.value === 'alpha-helper,alpha-helper'));

  // 2. share push proj-share --skills <TAB> (project scope inferred from shares.json)
  const pushProj = parseLines(runCompleteBin(
    ['--shell', 'zsh', '--cword', '5', '--', 'agear', 'share', 'push', 'proj-share', '--skills', ''],
    fx.env,
  ).stdout);
  assert.ok(pushProj.some(i => i.value === 'proj-one'), `expected project skill from shares.json, got: ${JSON.stringify(pushProj)}`);
});
