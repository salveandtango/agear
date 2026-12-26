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
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, runCliResult } from '../src/cli.mjs';
import { ensureNodeDirInPath } from '../src/commands/run.mjs';
import { loadApplied, loadConfig } from '../src/core/config.mjs';
import { inspectDanglingProfileSkills, loadAllEnvProfiles } from '../src/core/env.mjs';
import { AgearError, EXIT_CODES } from '../src/core/errors.mjs';
import { buildWindowsCmdInvocation } from '../src/core/exec.mjs';
import { runGit } from '../src/core/git.mjs';
import { hashMcpEntry, validateMcpTemplate } from '../src/core/mcp.mjs';
import { scanBufferForSecrets } from '../src/core/safety.mjs';
import { applyMcp, renderMcpEntryForHost, writeFileAtomicSafe } from '../src/hosts/mcp.mjs';
import { apply as applyOpenCodeExt, inspect as inspectOpenCodeExt } from '../src/hosts/opencode.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';
import { resolveRealGit } from './_helpers/platform.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');
const REAL_GIT = resolveRealGit();

const ENV_KEYS = [
  'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
  'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
  'AGEAR_GIT_BIN', 'AGEAR_CLAUDE_MCP_CONFIG', 'AGEAR_CURSOR_MCP_CONFIG',
  'OPENCODE_CONFIG_DIR', 'AGEAR_MCP_NODE_BIN', 'AGEAR_MCP_BIN',
  'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  'NO_COLOR', 'FORCE_COLOR', 'AGEAR_NO_UPDATE_CHECK',
];

function setupMachine(t, prefix = 'agear-mcp-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const envMap = {
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    AGEAR_GIT_BIN: REAL_GIT,
    AGEAR_REPO: undefined,
    AGEAR_SKILLS_DIR: undefined,
    AGEAR_SECRETS_FILE: undefined,
    AGEAR_CLAUDE_MCP_CONFIG: undefined,
    AGEAR_CURSOR_MCP_CONFIG: undefined,
    OPENCODE_CONFIG_DIR: undefined,
    AGEAR_MCP_NODE_BIN: undefined,
    AGEAR_MCP_BIN: undefined,
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
    NO_COLOR: '1',
    FORCE_COLOR: undefined,
    AGEAR_NO_UPDATE_CHECK: '1',
  };

  const prev = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(envMap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    home,
    xdgConfig,
    xdgState,
    envMap,
    repo: join(xdgState, 'agear', 'repo'),
    secretsFile: join(xdgConfig, 'agear', 'secrets.env'),
    claudeFile: join(home, '.claude.json'),
    cursorFile: join(home, '.cursor', 'mcp.json'),
    opencodeDir: join(xdgConfig, 'opencode'),
    opencodeFile: join(xdgConfig, 'opencode', 'opencode.json'),
    opencodeJsonc: join(xdgConfig, 'opencode', 'opencode.jsonc'),
  };
}

function runBin(args, envOverrides = {}, opts = {}) {
  const env = { ...process.env, NO_COLOR: '1', AGEAR_NO_UPDATE_CHECK: '1' };
  delete env.FORCE_COLOR;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env,
    cwd: opts.cwd,
    input: opts.input,
  });
}

test('1. mcp add / list / remove lifecycle, schema_version: 1 JSON, env-profiles isolation, validation, and read-only guard', async t => {
  const m = setupMachine(t, 'agear-mcp-life-');
  mkdirSync(join(m.home, '.claude'), { recursive: true });
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  mkdirSync(m.opencodeDir, { recursive: true });
  writeFileSync(m.claudeFile, JSON.stringify({ mcpServers: {} }, null, 2) + '\n');

  await runCli(['init', '--no-agear-skill']);

  // Help outputs work at L1 and L2
  assert.match(await runCli(['--help']), /\bmcp\b/);
  assert.match(await runCli(['mcp', '--help']), /Usage:\s+agear mcp/);
  assert.match(await runCli(['mcp', 'add', '--help']), /--command/);
  assert.match(await runCli(['mcp', 'import', '--help']), /--dry-run/);

  // Empty list returns schema_version: 1
  const emptyRes = await runCliResult(['mcp', 'list', '-j']);
  assert.equal(emptyRes.exitCode, EXIT_CODES.OK);
  const emptyJson = JSON.parse(emptyRes.text);
  assert.equal(emptyJson.schema_version, 1);
  assert.equal(emptyJson.ok, true);
  assert.deepEqual(emptyJson.servers, []);

  // Reject unsupported sse transport and http + wrap
  assert.throws(
    () => validateMcpTemplate({ schema_version: 1, id: 'legacy-sse', transport: 'sse', url: 'https://example.com/sse' }),
    err => err instanceof AgearError && err.code === 'UNSUPPORTED_MCP_TRANSPORT',
  );
  assert.throws(
    () => validateMcpTemplate({ schema_version: 1, id: 'bad-http', transport: 'http', url: 'https://example.com/mcp', secretDelivery: 'wrap' }),
    err => err instanceof AgearError && /env-ref/.test(err.message),
  );

  // Add a stdio server with leading-dash --arg and env variable
  const addRes = await runCliResult([
    'mcp', 'add', 'github',
    '--command', 'npx',
    '--arg', '-y',
    '--arg', '@modelcontextprotocol/server-github',
    '--env', 'GITHUB_TOKEN',
    '-j',
  ]);
  assert.equal(addRes.exitCode, EXIT_CODES.OK);
  const addJson = JSON.parse(addRes.text);
  assert.equal(addJson.schema_version, 1);
  assert.equal(addJson.ok, true);
  assert.equal(addJson.server.id, 'github');
  assert.equal(addJson.server.transport, 'stdio');
  assert.deepEqual(addJson.server.args, ['-y', '@modelcontextprotocol/server-github']);
  assert.equal(addJson.server.envProfile, 'mcp-github');
  assert.equal(addJson.server.secretDelivery, 'wrap');
  assert.deepEqual(addJson.missingEnv, [{ id: 'github', profile: 'mcp-github', missingKeys: ['GITHUB_TOKEN'], delivery: 'wrap' }]);

  // Canonical repo template exists with clean schema (no local filePath/repoRel leaked)
  const tplPath = join(m.repo, 'mcp', 'github.json');
  assert.equal(existsSync(tplPath), true);
  const tpl = JSON.parse(readFileSync(tplPath, 'utf8'));
  assert.equal(tpl.schema_version, 1);
  assert.equal(tpl.envProfile, 'mcp-github');
  assert.deepEqual(tpl.env, ['GITHUB_TOKEN']);
  assert.equal(tpl.filePath, undefined);
  assert.equal(tpl.repoRel, undefined);

  // env-profiles.json registers mcp-github with skills: [] (ZERO dangling skill warnings!)
  const envProfilesDoc = JSON.parse(readFileSync(join(m.repo, 'env-profiles.json'), 'utf8'));
  assert.deepEqual(envProfilesDoc.profiles['mcp-github'].skills, []);
  assert.deepEqual(envProfilesDoc.profiles['mcp-github'].mcp, ['github']);
  assert.deepEqual(envProfilesDoc.profiles['mcp-github'].keys, ['GITHUB_TOKEN']);
  const profilesMap = loadAllEnvProfiles(m.repo);
  assert.deepEqual(inspectDanglingProfileSkills(m.repo, profilesMap), []);

  // All 3 host files received wrapped stdio command with absolute node + absolute bin/agear.mjs
  const claudeDoc = JSON.parse(readFileSync(m.claudeFile, 'utf8'));
  assert.equal(claudeDoc.mcpServers.github.command, process.execPath);
  assert.equal(isAbsolute(claudeDoc.mcpServers.github.command), true);
  assert.equal(isAbsolute(claudeDoc.mcpServers.github.args[0]), true);
  assert.deepEqual(claudeDoc.mcpServers.github.args.slice(1), ['run', '-p', 'mcp-github', '--', 'npx', '-y', '@modelcontextprotocol/server-github']);

  const cursorDoc = JSON.parse(readFileSync(m.cursorFile, 'utf8'));
  assert.equal(cursorDoc.mcpServers.github.command, process.execPath);

  const ocDoc = JSON.parse(readFileSync(m.opencodeFile, 'utf8'));
  assert.equal(ocDoc.mcp.github.type, 'local');
  assert.equal(ocDoc.mcp.github.command[0], process.execPath);
  assert.equal(ocDoc.mcp.github.enabled, true);

  // List reports synced across 3 hosts + missing env name (no value!)
  const listJson = JSON.parse((await runCliResult(['mcp', 'list', '-j'])).text);
  assert.equal(listJson.schema_version, 1);
  assert.equal(listJson.hosts.claude.items[0].status, 'synced');
  assert.equal(listJson.hosts.cursor.items[0].status, 'synced');
  assert.equal(listJson.hosts.opencode.items[0].status, 'synced');

  // Read-only mode blocks mcp add & mcp remove with READ_ONLY_MODE (exit 2)
  await runCli(['config', 'set', 'syncMode', 'read-only']);
  await assert.rejects(
    () => runCliResult(['mcp', 'add', 'ro-test', '--command', 'echo']),
    err => err instanceof AgearError && err.code === 'READ_ONLY_MODE' && err.exitCode === EXIT_CODES.ACTION_REQUIRED,
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'remove', 'github']),
    err => err instanceof AgearError && err.code === 'READ_ONLY_MODE' && err.exitCode === EXIT_CODES.ACTION_REQUIRED,
  );
  await runCli(['config', 'set', 'syncMode', 'read-write']);

  // Remove cleans repo template, env-profiles.json, ledger, and host configs
  const rmDry = JSON.parse((await runCliResult(['mcp', 'remove', 'github', '--dry-run', '-j'])).text);
  assert.equal(rmDry.dryRun, true);
  assert.equal(existsSync(tplPath), true);

  const rmJson = JSON.parse((await runCliResult(['mcp', 'remove', 'github', '-j'])).text);
  assert.equal(rmJson.ok, true);
  assert.equal(existsSync(tplPath), false);
  assert.equal(rmJson.envProfileCleanup.removedProfile, true);
  assert.equal(JSON.parse(readFileSync(m.claudeFile, 'utf8')).mcpServers.github, undefined);
  assert.equal(JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.github, undefined);
  assert.equal(JSON.parse(readFileSync(m.opencodeFile, 'utf8')).mcp.github, undefined);
  assert.deepEqual(loadApplied().mcp, {});
});

test('2. surgical merge preserves ~/.claude.json fields, user MCPs, 4-space CRLF, .agear.bak, absent-dir guard, and OpenCode mcp.servers', async t => {
  const m = setupMachine(t, 'agear-mcp-merge-');
  await runCli(['init', '--no-agear-skill']);

  // When ~/.claude and ~/.claude.json do NOT exist, implicit projection must NOT create ~/.claude.json
  await runCli(['mcp', 'add', 'no-claude', '--command', 'node', '--arg', 'srv.mjs']);
  assert.equal(existsSync(m.claudeFile), false);

  // Explicit --hosts claude creates it intentionally
  await runCli(['mcp', 'remove', 'no-claude']);

  // Create rich ~/.claude.json with 4-space indentation, CRLF line endings, unrelated keys, and user-managed MCP
  const claudeInitialObj = {
    numStartups: 42,
    oauthAccount: { emailAddress: 'dev@example.com', organizationUuid: 'org-123' },
    projects: { '/work/demo': { hasTrustDialogAccepted: true, history: ['hi'] } },
    tipsHistory: { 'new-user-warmup': 3 },
    mcpServers: {
      'user-custom': { command: 'python3', args: ['-m', 'my_mcp'], env: { FOO: 'bar' } },
    },
  };
  const claudeRawInitial = JSON.stringify(claudeInitialObj, null, 4).replace(/\n/g, '\r\n') + '\r\n';
  writeFileSync(m.claudeFile, claudeRawInitial, 'utf8');

  // OpenCode uses nested mcp.servers object
  mkdirSync(m.opencodeDir, { recursive: true });
  writeFileSync(m.opencodeFile, JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    theme: 'dark',
    mcp: {
      servers: {
        'manual-oc': { type: 'local', command: ['echo', 'manual'], enabled: true },
      },
    },
  }, null, 2) + '\n');

  await runCli(['mcp', 'add', 'shared', '--command', 'node', '--arg', 'index.mjs', '--hosts', 'claude,opencode']);

  // One-time backup matches original bytes verbatim
  const bakFile = `${m.claudeFile}.agear.bak`;
  assert.equal(existsSync(bakFile), true);
  assert.equal(readFileSync(bakFile, 'utf8'), claudeRawInitial);

  // Formatting preserved (CRLF + 4-space indent)
  const claudeRawAfter = readFileSync(m.claudeFile, 'utf8');
  assert.ok(claudeRawAfter.includes('\r\n'));
  assert.match(claudeRawAfter, /^\{\r\n    "numStartups": 42,/);
  const claudeAfter = JSON.parse(claudeRawAfter);
  assert.equal(claudeAfter.numStartups, 42);
  assert.deepEqual(claudeAfter.oauthAccount, claudeInitialObj.oauthAccount);
  assert.deepEqual(claudeAfter.projects, claudeInitialObj.projects);
  assert.deepEqual(claudeAfter.tipsHistory, claudeInitialObj.tipsHistory);
  assert.deepEqual(claudeAfter.mcpServers['user-custom'], claudeInitialObj.mcpServers['user-custom']);
  assert.deepEqual(claudeAfter.mcpServers.shared, { command: 'node', args: ['index.mjs'] });

  // OpenCode detected mcp.servers container and kept manual-oc + theme
  const ocAfter = JSON.parse(readFileSync(m.opencodeFile, 'utf8'));
  assert.equal(ocAfter.theme, 'dark');
  assert.deepEqual(ocAfter.mcp.servers['manual-oc'], { type: 'local', command: ['echo', 'manual'], enabled: true });
  assert.deepEqual(ocAfter.mcp.servers.shared, { type: 'local', command: ['node', 'index.mjs'], enabled: true });
  assert.equal(ocAfter.mcp.shared, undefined);

  // Subsequent apply does NOT overwrite the one-time .agear.bak
  writeFileSync(bakFile, 'SENTINEL_ORIGINAL_BACKUP');
  await runCli(['mcp', 'add', 'second', '--command', 'node', '--arg', 'two.mjs', '--hosts', 'claude']);
  assert.equal(readFileSync(bakFile, 'utf8'), 'SENTINEL_ORIGINAL_BACKUP');
});

test('3. JSONC comments/trailing commas and .jsonc-only OpenCode configs skip cleanly without modifying bytes', async t => {
  const m = setupMachine(t, 'agear-mcp-jsonc-');
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  mkdirSync(m.opencodeDir, { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  // Case A: .jsonc-only opencode.jsonc
  const jsoncOnlyContent = '{\n  // user comment\n  "mcp": {},\n}\n';
  writeFileSync(m.opencodeJsonc, jsoncOnlyContent, 'utf8');

  const addA = JSON.parse((await runCliResult([
    'mcp', 'add', 'alpha', '--command', 'node', '--arg', 'a.mjs', '--hosts', 'cursor,opencode', '-j',
  ])).text);
  const expectedWarnA = `Skipped opencode MCP config (JSONC comments unsupported in v1; use plain JSON): ${m.opencodeJsonc}`;
  assert.ok(addA.warnings.includes(expectedWarnA), `warnings: ${JSON.stringify(addA.warnings)}`);
  assert.equal(readFileSync(m.opencodeJsonc, 'utf8'), jsoncOnlyContent);
  assert.equal(existsSync(`${m.opencodeJsonc}.agear.bak`), false);
  assert.equal(existsSync(m.opencodeFile), false);
  // Cursor still projected cleanly
  assert.deepEqual(JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.alpha, { command: 'node', args: ['a.mjs'] });

  // Case B: opencode.json containing JSONC comments and trailing comma
  rmSync(m.opencodeJsonc);
  const commentedJson = '{\n  /* block comment */\n  "mcp": {\n    "keep": { "type": "local", "command": ["x"], },\n  }\n}\n';
  writeFileSync(m.opencodeFile, commentedJson, 'utf8');

  const applyB = JSON.parse((await runCliResult(['apply', '-j'])).text);
  const expectedWarnB = `Skipped opencode MCP config (JSONC comments unsupported in v1; use plain JSON): ${m.opencodeFile}`;
  assert.ok(applyB.warnings.includes(expectedWarnB), `warnings: ${JSON.stringify(applyB.warnings)}`);
  assert.ok(applyB.mcpWarnings.includes(expectedWarnB));
  assert.equal(readFileSync(m.opencodeFile, 'utf8'), commentedJson);
  assert.equal(existsSync(`${m.opencodeFile}.agear.bak`), false);

  // status & doctor also surface the skip warning without touching the file
  const statusJson = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'])).text);
  assert.ok(statusJson.warnings.includes(expectedWarnB));
  const doctorJson = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'])).text);
  assert.equal(doctorJson.checks.find(c => c.id === 'mcp.config')?.status, 'warn');
  assert.ok(doctorJson.warnings.includes(expectedWarnB));
});

test('4. mcp-modified conflict protection, --force / --force-mcp override, safe auto-prune, and two-machine Git sync', async t => {
  const m = setupMachine(t, 'agear-mcp-conflict-');
  const bare = join(m.root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', bare]);
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', bare, '--no-agear-skill']);

  await runCli(['mcp', 'add', 'srv', '--command', 'node', '--arg', 'v1.mjs', '--hosts', 'cursor']);
  await runCli(['mcp', 'add', 'temp-srv', '--command', 'node', '--arg', 'tmp.mjs', '--hosts', 'cursor']);

  // Locally modify `srv` in Cursor config
  const cursorDoc = JSON.parse(readFileSync(m.cursorFile, 'utf8'));
  cursorDoc.mcpServers.srv.args = ['local-edit.mjs'];
  writeFileSync(m.cursorFile, JSON.stringify(cursorDoc, null, 2) + '\n');

  // Update repo template for `srv` to v2, and remove `temp-srv` template from repo
  const srvTpl = JSON.parse(readFileSync(join(m.repo, 'mcp', 'srv.json'), 'utf8'));
  srvTpl.args = ['v2.mjs'];
  writeFileSync(join(m.repo, 'mcp', 'srv.json'), JSON.stringify(srvTpl, null, 2) + '\n');
  rmSync(join(m.repo, 'mcp', 'temp-srv.json'));

  // Normal apply protects `srv` (mcp-modified, exit 2) and auto-prunes unmodified `temp-srv`
  const applyRes = await runCliResult(['apply', '-j']);
  assert.equal(applyRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const applyJson = JSON.parse(applyRes.text);
  assert.equal(applyJson.ok, false);
  assert.equal(applyJson.code, 'CONFLICTS_FOUND');
  assert.ok(applyJson.conflicts.some(c => c.id === 'mcp:cursor/srv' && c.kind === 'mcp-modified'));

  const afterProtected = JSON.parse(readFileSync(m.cursorFile, 'utf8'));
  assert.deepEqual(afterProtected.mcpServers.srv.args, ['local-edit.mjs']);
  assert.equal(afterProtected.mcpServers['temp-srv'], undefined);

  // `mcp remove srv` protects modified entry unless --force
  const rmProt = JSON.parse((await runCliResult(['mcp', 'remove', 'srv', '-j'])).text);
  assert.equal(rmProt.protectedHosts.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.srv.args, ['local-edit.mjs']);

  // Re-add template, force-overwrite via `agear apply --force-mcp`
  await runCli(['mcp', 'add', 'srv', '--command', 'node', '--arg', 'v2.mjs', '--hosts', 'cursor', '--no-apply']);
  const forceRes = await runCliResult(['apply', '--force-mcp', '-j']);
  assert.equal(forceRes.exitCode, EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.srv.args, ['v2.mjs']);

  // Commit & push via `agear sync`
  const syncRes = await runCliResult(['sync', '-j']);
  assert.equal(syncRes.exitCode, EXIT_CODES.OK);

  // Also test `agear mcp apply --force` against a manual edit
  const cur2 = JSON.parse(readFileSync(m.cursorFile, 'utf8'));
  cur2.mcpServers.srv.args = ['another-local.mjs'];
  writeFileSync(m.cursorFile, JSON.stringify(cur2, null, 2) + '\n');
  assert.equal((await runCliResult(['mcp', 'apply', '-j'])).exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.equal((await runCliResult(['mcp', 'apply', '--force', '-j'])).exitCode, EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.srv.args, ['v2.mjs']);

  // Second machine clones from bare remote and automatically projects `srv`
  const m2Home = join(m.root, 'home-m2');
  mkdirSync(join(m2Home, '.cursor'), { recursive: true });
  const m2Env = {
    ...m.envMap,
    HOME: m2Home,
    XDG_CONFIG_HOME: join(m2Home, '.config'),
    XDG_STATE_HOME: join(m2Home, '.local', 'state'),
  };
  const init2 = runBin(['init', bare, '--no-agear-skill', '-j'], m2Env);
  assert.equal(init2.status, 0, init2.stderr);
  assert.deepEqual(
    JSON.parse(readFileSync(join(m2Home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.srv.args,
    ['v2.mjs'],
  );
});

test('5. Red Lines 1 & 2: wrapped stdio JSON-RPC handshake has 100% pure stdout and works without git on PATH', async t => {
  const m = setupMachine(t, 'agear-mcp-rpc-');
  mkdirSync(join(m.home, '.claude'), { recursive: true });
  const sentinelSecret = 'mcp_rpc_' + 'Z9x7C5v3B1n0M8q6W4e2';

  await runCli(['init', '--no-agear-skill']);

  // Lightweight mock MCP server that replies with one clean JSON-RPC line
  const mockServer = join(m.root, 'mock-mcp-server.mjs');
  writeFileSync(mockServer, [
    "import { createInterface } from 'node:readline';",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  const req = JSON.parse(line);",
    "  const res = {",
    "    jsonrpc: '2.0',",
    "    id: req.id,",
    "    result: {",
    "      protocolVersion: '2024-11-05',",
    "      serverInfo: { name: 'mock', version: '1.0.0' },",
    "      hasSecret: process.env.MOCK_MCP_KEY === process.argv[2],",
    "      secretLen: (process.env.MOCK_MCP_KEY || '').length,",
    "    },",
    "  };",
    "  process.stdout.write(JSON.stringify(res) + '\\n');",
    "  process.exit(0);",
    "});",
  ].join('\n'), 'utf8');

  // Store secret locally (mode 0600 on POSIX, never in Git or host JSON)
  const setRes = runBin(['env', 'set', 'MOCK_MCP_KEY', '--stdin'], m.envMap, { input: `${sentinelSecret}\n` });
  assert.equal(setRes.status, 0, setRes.stderr);

  // Mock server verifies injected env var via SHA-256 digest so the repo template stays 100% secret-free
  const { createHash } = await import('node:crypto');
  const expectedDigest = createHash('sha256').update(sentinelSecret).digest('hex');
  writeFileSync(mockServer, [
    "import { createHash } from 'node:crypto';",
    "import { createInterface } from 'node:readline';",
    "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "rl.on('line', (line) => {",
    "  const req = JSON.parse(line);",
    "  const digest = createHash('sha256').update(process.env.MOCK_MCP_KEY || '').digest('hex');",
    "  process.stdout.write(JSON.stringify({",
    "    jsonrpc: '2.0',",
    "    id: req.id,",
    "    result: { protocolVersion: '2024-11-05', digestMatch: digest === process.argv[2] },",
    "  }) + '\\n');",
    "  process.exit(0);",
    "});",
  ].join('\n'), 'utf8');
  await runCli([
    'mcp', 'add', 'mock-rpc',
    '--command', process.execPath,
    '--arg', mockServer,
    '--arg', expectedDigest,
    '--env', 'MOCK_MCP_KEY',
    '--hosts', 'claude',
  ]);

  const claudeRaw = readFileSync(m.claudeFile, 'utf8');
  assert.equal(claudeRaw.includes(sentinelSecret), false, 'secret must never appear in host config');
  const entry = JSON.parse(claudeRaw).mcpServers['mock-rpc'];
  assert.equal(entry.command, process.execPath);
  assert.equal(isAbsolute(entry.command), true);
  assert.equal(isAbsolute(entry.args[0]), true);

  // Strip PATH completely (no `git` on PATH!) to simulate GUI host environment
  const guiEnv = {
    HOME: m.home,
    XDG_CONFIG_HOME: m.xdgConfig,
    XDG_STATE_HOME: m.xdgState,
    PATH: '',
    ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };

  const rpcReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';
  const child = spawnSync(entry.command, entry.args, {
    env: guiEnv,
    input: rpcReq,
    encoding: 'utf8',
    timeout: 15_000,
  });

  assert.equal(child.status, 0, `stderr:\n${child.stderr}\nstdout:\n${child.stdout}`);
  assert.equal(child.stderr.includes(sentinelSecret), false, 'secret must never appear on stderr');
  // stdout MUST be 100% pure single JSON-RPC object with zero banners or noise!
  const lines = child.stdout.trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 1, `expected single JSON-RPC line, got: ${JSON.stringify(child.stdout)}`);
  const rpcRes = JSON.parse(child.stdout);
  assert.equal(rpcRes.jsonrpc, '2.0');
  assert.equal(rpcRes.id, 1);
  assert.equal(rpcRes.result.protocolVersion, '2024-11-05');
  assert.equal(rpcRes.result.digestMatch, true);
});

test('6. Red Line 3: http ${VAR} rewriting across 3 hosts, zero-leak env check, and exit 3 secret scanner', async t => {
  const m = setupMachine(t, 'agear-mcp-http-');
  mkdirSync(join(m.home, '.claude'), { recursive: true });
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  mkdirSync(m.opencodeDir, { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  const addHttp = JSON.parse((await runCliResult([
    'mcp', 'add', 'docs',
    '--url', 'https://mcp.example.com/v1?tenant=${DOCS_TENANT}',
    '--header', 'Authorization=Bearer ${DOCS_TOKEN}',
    '-j',
  ])).text);
  assert.equal(addHttp.ok, true);
  assert.deepEqual(addHttp.server.env, ['DOCS_TENANT', 'DOCS_TOKEN']);

  // Verify host-specific placeholder syntax
  const claudeEntry = JSON.parse(readFileSync(m.claudeFile, 'utf8')).mcpServers.docs;
  assert.equal(claudeEntry.type, 'http');
  assert.equal(claudeEntry.url, 'https://mcp.example.com/v1?tenant=${DOCS_TENANT}');
  assert.equal(claudeEntry.headers.Authorization, 'Bearer ${DOCS_TOKEN}');

  const cursorEntry = JSON.parse(readFileSync(m.cursorFile, 'utf8')).mcpServers.docs;
  assert.equal(cursorEntry.url, 'https://mcp.example.com/v1?tenant=${env:DOCS_TENANT}');
  assert.equal(cursorEntry.headers.Authorization, 'Bearer ${env:DOCS_TOKEN}');

  const ocEntry = JSON.parse(readFileSync(m.opencodeFile, 'utf8')).mcp.docs;
  assert.equal(ocEntry.type, 'remote');
  assert.equal(ocEntry.url, 'https://mcp.example.com/v1?tenant={env:DOCS_TENANT}');
  assert.equal(ocEntry.headers.Authorization, 'Bearer {env:DOCS_TOKEN}');
  assert.equal(ocEntry.oauth, false);
  assert.equal(ocEntry.enabled, true);

  // status & doctor report missing env var names only, never values (env-ref ignores secrets.env-only keys!)
  const secretVal = 'secret_docs_' + 'K2m9P4r7T1w5Y8b3';
  runBin(['env', 'set', 'DOCS_TOKEN', '--stdin'], m.envMap, { input: `${secretVal}\n` });
  const statusOut = await runCliResult(['status', '--no-fetch', '-j']);
  assert.doesNotMatch(statusOut.text, new RegExp(secretVal));
  const statusJson = JSON.parse(statusOut.text);
  assert.deepEqual(statusJson.mcp.missingEnv, [{
    id: 'docs',
    profile: 'mcp-docs',
    missingKeys: ['DOCS_TENANT', 'DOCS_TOKEN'],
    delivery: 'env-ref',
    inSecretsOnly: ['DOCS_TOKEN'],
  }]);
  const doctorOut = await runCliResult(['doctor', '--no-fetch', '-j']);
  assert.doesNotMatch(doctorOut.text, new RegExp(secretVal));
  assert.match(doctorOut.text, /DOCS_TENANT/);
  assert.match(doctorOut.text, /DOCS_TOKEN/);
  assert.match(doctorOut.text, /host shell|export/i);

  // Plaintext secret in --header blocked with exit 3 (SECRET_DETECTED)
  const leakedToken = 'tok_' + 'Ab3Cd5Ef7Gh9Jk2Lm4Np6Qr8';
  await assert.rejects(
    () => runCliResult([
      'mcp', 'add', 'bad-hdr',
      '--url', 'https://api.example.com/mcp',
      '--header', `Authorization=Bearer ${leakedToken}`,
    ]),
    err => err instanceof AgearError && err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
  );
  assert.equal(existsSync(join(m.repo, 'mcp', 'bad-hdr.json')), false);

  // Plaintext KEY=VAL in --env blocked with exit 3
  await assert.rejects(
    () => runCliResult(['mcp', 'add', 'bad-env', '--command', 'node', '--env', `API_KEY=${leakedToken}`]),
    err => err instanceof AgearError && err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
  );

  // Secret scanner blocks committed mcp/*.json containing plaintext headers, env, query param, or secret CLI flag
  const cases = [
    { name: 'hdr', body: { schema_version: 1, id: 'h', transport: 'http', url: 'https://e.com', headers: { Authorization: `Bearer ${leakedToken}` }, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-header' },
    { name: 'hi-ent', body: { schema_version: 1, id: 'h2', transport: 'http', url: 'https://e.com', headers: { 'X-Custom': '9f8e7d6c5b4a39281726354455667788' }, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-header' },
    { name: 'env-obj', body: { schema_version: 1, id: 'e', transport: 'stdio', command: 'node', env: { API_TOKEN: leakedToken } }, rule: 'mcp-plaintext-env' },
    { name: 'env-arr', body: { schema_version: 1, id: 'e2', transport: 'stdio', command: 'node', env: [`API_TOKEN=${leakedToken}`] }, rule: 'mcp-plaintext-env' },
    { name: 'url-q', body: { schema_version: 1, id: 'u', transport: 'http', url: `https://e.com/mcp?api_key=${leakedToken}`, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-url-secret' },
    { name: 'arg-s', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'node', args: ['--token', leakedToken], env: [] }, rule: 'mcp-plaintext-arg' },
  ];
  for (const tc of cases) {
    const findings = scanBufferForSecrets(`mcp/${tc.name}.json`, Buffer.from(JSON.stringify(tc.body, null, 2), 'utf8'));
    assert.ok(findings.some(f => f.rule === tc.rule), `expected ${tc.rule} for ${tc.name}, got ${JSON.stringify(findings)}`);
  }

  // `agear sync` blocks plaintext secret in mcp/*.json with exit 3
  writeFileSync(join(m.repo, 'mcp', 'leak.json'), JSON.stringify({
    schema_version: 1,
    id: 'leak',
    transport: 'http',
    url: 'https://mcp.example.com',
    headers: { 'X-Api-Key': leakedToken },
    env: [],
    secretDelivery: 'env-ref',
    enabled: true,
  }, null, 2) + '\n');
  await assert.rejects(
    () => runCliResult(['sync', '--no-push', '--no-apply']),
    err => err instanceof AgearError && err.exitCode === EXIT_CODES.SECRET_BLOCKED && err.code === 'SECRET_DETECTED',
  );
  rmSync(join(m.repo, 'mcp', 'leak.json'));
});

test('7. mcp import --dry-run is strictly read-only with zero plaintext echo; without --dry-run refuses write', async t => {
  const m = setupMachine(t, 'agear-mcp-import-');
  const sentinels = [
    'CLAUDE_SENTINEL_' + '998877665544',
    'CURSOR_SENTINEL_' + '443322110099',
    'OC_SENTINEL_' + '123456abcdef7890',
    'QUERY_SENTINEL_' + '776655443322',
    'ARG_SENTINEL_' + '554433221100',
  ];

  mkdirSync(join(m.home, '.claude'), { recursive: true });
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  mkdirSync(m.opencodeDir, { recursive: true });

  const claudeRaw = JSON.stringify({
    mcpServers: {
      gh: {
        command: 'npx',
        args: ['-y', 'server-gh', '--token', sentinels[4]],
        env: { GITHUB_TOKEN: sentinels[0] },
      },
    },
  }, null, 2) + '\n';
  const cursorRaw = JSON.stringify({
    mcpServers: {
      docs: {
        url: `https://mcp.example.com?api_key=${sentinels[3]}`,
        headers: { Authorization: `Bearer ${sentinels[1]}` },
      },
    },
  }, null, 2) + '\n';
  const ocRaw = JSON.stringify({
    mcp: {
      remoteSrv: {
        type: 'remote',
        url: 'https://oc.example.com/mcp',
        headers: { 'X-Custom-Token': sentinels[2] },
      },
    },
  }, null, 2) + '\n';

  writeFileSync(m.claudeFile, claudeRaw);
  writeFileSync(m.cursorFile, cursorRaw);
  writeFileSync(m.opencodeFile, ocRaw);

  await runCli(['init', '--no-agear-skill']);

  // Without --dry-run refuses write with clear guidance
  const refuse = runBin(['mcp', 'import', '-j'], m.envMap);
  assert.equal(refuse.status, 1);
  assert.equal(JSON.parse(refuse.stdout).code, 'IMPORT_WRITE_NOT_SUPPORTED');

  // With --dry-run (JSON and human) returns redacted preview & suggested ${VAR} names with zero leaks
  const dryJsonRun = runBin(['mcp', 'import', '--dry-run', '-j'], m.envMap);
  assert.equal(dryJsonRun.status, 0, dryJsonRun.stderr);
  const dryHumanRun = runBin(['mcp', 'import', '--dry-run'], m.envMap);
  assert.equal(dryHumanRun.status, 0, dryHumanRun.stderr);

  const allOut = `${dryJsonRun.stdout}\n${dryJsonRun.stderr}\n${dryHumanRun.stdout}\n${dryHumanRun.stderr}`;
  for (const s of sentinels) {
    assert.equal(allOut.includes(s), false, `plaintext sentinel leaked in import --dry-run: ${s}`);
  }

  const parsed = JSON.parse(dryJsonRun.stdout);
  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.servers.length, 3);
  const ghPreview = parsed.servers.find(s => s.host === 'claude' && s.id === 'gh');
  assert.equal(ghPreview.preview.env.GITHUB_TOKEN, '<REDACTED>');
  assert.ok(ghPreview.suggestedEnvVars.includes('GITHUB_TOKEN'));
  const docsPreview = parsed.servers.find(s => s.host === 'cursor' && s.id === 'docs');
  assert.equal(docsPreview.preview.headers.Authorization, 'Bearer <REDACTED>');
  assert.match(docsPreview.preview.url, /api_key=<REDACTED>/);

  // Strictly read-only: no mcp/ dir created, host files byte-identical
  assert.equal(existsSync(join(m.repo, 'mcp')), false);
  assert.equal(readFileSync(m.claudeFile, 'utf8'), claudeRaw);
  assert.equal(readFileSync(m.cursorFile, 'utf8'), cursorRaw);
  assert.equal(readFileSync(m.opencodeFile, 'utf8'), ocRaw);
});

test('8. Windows atomic rename retry, cleanup on failure, spaced wrapper paths, CRLF, and case-insensitive ledger matching', async t => {
  const m = setupMachine(t, 'agear-mcp-win-');
  const target = join(m.root, 'win-cursor.json');
  writeFileSync(target, '{\r\n  "old": true\r\n}\r\n', 'utf8');

  // Transient EBUSY/EPERM succeeds on 3rd attempt
  let attempts = 0;
  writeFileAtomicSafe(target, '{\r\n  "new": true\r\n}\r\n', {
    platform: 'win32',
    retryDelays: [1, 1, 1],
    renameSyncImpl: (src, dst) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      if (attempts === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
      writeFileSync(dst, readFileSync(src, 'utf8'), 'utf8');
      rmSync(src, { force: true });
    },
  });
  assert.equal(attempts, 3);
  assert.equal(readFileSync(target, 'utf8'), '{\r\n  "new": true\r\n}\r\n');

  // Persistent EPERM throws and cleans temp file cleanly
  assert.throws(
    () => writeFileAtomicSafe(target, '{\r\n  "fail": true\r\n}\r\n', {
      platform: 'win32',
      retryDelays: [1],
      renameSyncImpl: () => { throw Object.assign(new Error('locked'), { code: 'EPERM' }); },
    }),
    err => err.code === 'EPERM',
  );
  const leftovers = readdirSync(m.root).filter(f => f.includes('.agear-tmp-'));
  assert.deepEqual(leftovers, []);

  // Windows absolute paths with spaces & backslashes in wrapper args
  const rendered = renderMcpEntryForHost({
    schema_version: 1,
    id: 'win-srv',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo-mcp'],
    env: ['WIN_TOKEN'],
    envProfile: 'mcp-win-srv',
    secretDelivery: 'wrap',
    enabled: true,
  }, 'cursor', {
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    binPath: 'C:\\Users\\Demo User\\agear\\bin\\agear.mjs',
  });
  assert.equal(rendered.entry.command, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(rendered.entry.args[0], 'C:\\Users\\Demo User\\agear\\bin\\agear.mjs');
  assert.deepEqual(rendered.entry.args.slice(1), ['run', '-p', 'mcp-win-srv', '--', 'npx', '-y', 'demo-mcp']);

  // Case-insensitive ledger lookup on platform: 'win32'
  await runCli(['init', '--no-agear-skill']);
  mkdirSync(join(m.repo, 'mcp'), { recursive: true });
  const tpl = {
    schema_version: 1,
    id: 'case-srv',
    transport: 'stdio',
    command: 'node',
    args: ['a.mjs'],
    env: [],
    secretDelivery: 'wrap',
    hosts: ['cursor'],
    enabled: true,
  };
  writeFileSync(join(m.repo, 'mcp', 'case-srv.json'), JSON.stringify(tpl, null, 2) + '\n');
  const winCursorFile = join(m.root, 'WinConfig', 'mcp.json');
  mkdirSync(dirname(winCursorFile), { recursive: true });
  writeFileSync(winCursorFile, '{\r\n  "mcpServers": {\r\n    "case-srv": {\r\n      "command": "node",\r\n      "args": ["edited.mjs"]\r\n    }\r\n  }\r\n}\r\n');
  const upperKey = winCursorFile.toUpperCase();
  const ledger = {
    version: 1,
    skills: {},
    extensions: {},
    projects: {},
    mcp: {
      [upperKey]: {
        'case-srv': {
          entryHash: hashMcpEntry({ command: 'node', args: ['a.mjs'] }),
          adapter: 'cursor',
          deliveryMode: 'none',
          managedAt: new Date().toISOString(),
        },
      },
    },
  };
  const winApply = applyMcp(m.repo, loadConfig(), ledger, {
    platform: 'win32',
    hostPaths: { cursor: winCursorFile },
  });
  assert.ok(winApply.conflicts.some(c => c.id === 'mcp:cursor/case-srv' && c.kind === 'mcp-modified'));
  assert.match(readFileSync(winCursorFile, 'utf8'), /edited\.mjs/);
});

test('9. P0-1: broadened CLI/query/header/URI redaction, null-safe redactHeaderValue, placeholder preservation, and safety scan', async t => {
  const m = setupMachine(t, 'agear-mcp-p01-');
  mkdirSync(join(m.home, '.claude'), { recursive: true });
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  mkdirSync(m.opencodeDir, { recursive: true });

  const secrets = [
    'brv_S3cr3tBraveKey98765',
    'ghp_G1thubTok3nValue65432',
    'slk_B0tTok3nSecret112233',
    'pat_P3rs0nalAcc3ss998877',
    'cls_Cl1entS3cr3tVal44556',
    'prk_Pr1vateK3yVal6677889',
    'cam_Cam3lAp1K3yVal223344',
    'dsn_Str1ngPassVal3344556',
    'con_C0nnStrVal7788990011',
    'dbu_DbUrlPassVal88990011',
    'tav_Tav1lyQryVal12345678',
    'brq_Brav3QryVal234567890',
    'ghq_G1thubQryVal34567890',
    'jwt_QryTokVal45678901234',
    'hdr_McpRem0teB3arer99112',
    'hdr_EqFlagXKey8822334455',
    'SuperSecretPgPass123456',
    'SuperSecretHttpPass6543',
    'prefixBearerSecret998877',
  ];

  writeFileSync(m.claudeFile, JSON.stringify({
    mcpServers: {
      flags: {
        command: 'npx',
        args: [
          '-y', 'mcp-flags',
          '--brave-api-key', secrets[0],
          '--github-token', secrets[1],
          '--slack-bot-token', secrets[2],
          '--personal-access-token', secrets[3],
          '--client-secret', secrets[4],
          '--private-key', secrets[5],
          `--apiKey=${secrets[6]}`,
          `--dsn=${secrets[7]}`,
          `--connection-string=${secrets[8]}`,
          `--database-url=${secrets[9]}`,
          '--token', '${ALREADY_PH}',
        ],
      },
      remoteWrap: {
        command: 'npx',
        args: [
          '-y', 'mcp-remote',
          `https://api.example.com/mcp?tavilyApiKey=${secrets[10]}&brave_api_key=${secrets[11]}&github_token=${secrets[12]}&jwt=${secrets[13]}`,
          '--header', `Authorization: Bearer ${secrets[14]}`,
          `-H=X-Api-Key:${secrets[15]}`,
        ],
      },
      pg: {
        command: 'node',
        args: ['pg.mjs', `postgresql://admin:${secrets[16]}@db.internal:5432/prod`],
      },
    },
  }, null, 2) + '\n');

  writeFileSync(m.cursorFile, JSON.stringify({
    mcpServers: {
      httpCreds: {
        url: `https://dbuser:${secrets[17]}@mcp.example.com/v1`,
        headers: {
          'X-Note': '${PREFIX}Bearer ' + secrets[18],
        },
      },
    },
  }, null, 2) + '\n');

  await runCli(['init', '--no-agear-skill']);

  const dryJson = runBin(['mcp', 'import', '--dry-run', '-j'], m.envMap);
  assert.equal(dryJson.status, 0, dryJson.stderr);
  const dryHuman = runBin(['mcp', 'import', '--dry-run'], m.envMap);
  assert.equal(dryHuman.status, 0, dryHuman.stderr);

  const combined = `${dryJson.stdout}\n${dryJson.stderr}\n${dryHuman.stdout}\n${dryHuman.stderr}`;
  for (const s of secrets) {
    assert.equal(combined.includes(s), false, `secret leaked in import --dry-run: ${s}`);
  }

  const parsed = JSON.parse(dryJson.stdout);
  const flagsSrv = parsed.servers.find(s => s.id === 'flags');
  // Placeholder after --token must not duplicate `--token`
  const tokenFlagCount = flagsSrv.preview.args.filter(a => a === '--token').length;
  assert.equal(tokenFlagCount, 1);
  assert.ok(flagsSrv.preview.args.includes('${ALREADY_PH}'));

  const httpCreds = parsed.servers.find(s => s.id === 'httpCreds');
  assert.match(httpCreds.preview.url, /^https:\/\/\*\*\*@mcp\.example\.com\/v1$/);
  assert.equal(httpCreds.preview.headers['X-Note'], 'Bearer <REDACTED>');

  // Safety scanner catches all new vectors (exit 3 rules)
  const scanCases = [
    { name: 'brave-flag', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'node', args: ['--brave-api-key', secrets[0]], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'camel-flag', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'node', args: [`--apiKey=${secrets[6]}`], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'dsn-flag', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'node', args: ['--connection-string', secrets[8]], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'header-arg', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'mcp-remote', 'https://e.com', '--header', `Authorization: Bearer ${secrets[14]}`], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'short-h-arg', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'npx', args: ['-H', `X-Api-Key: ${secrets[15]}`], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'pg-uri-arg', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'node', args: [`postgresql://admin:${secrets[16]}@db:5432/prod`], env: [] }, rule: 'mcp-plaintext-arg' },
    { name: 'url-creds', body: { schema_version: 1, id: 'u', transport: 'http', url: `https://dbuser:${secrets[17]}@mcp.example.com/v1`, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-url-secret' },
    { name: 'url-tavily', body: { schema_version: 1, id: 'u', transport: 'http', url: `https://mcp.example.com?tavilyApiKey=${secrets[10]}`, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-url-secret' },
    { name: 'url-jwt', body: { schema_version: 1, id: 'u', transport: 'http', url: `https://mcp.example.com?jwt=${secrets[13]}`, env: [], secretDelivery: 'env-ref' }, rule: 'mcp-plaintext-url-secret' },
    { name: 'arg-url-q', body: { schema_version: 1, id: 'a', transport: 'stdio', command: 'npx', args: [`https://mcp.example.com?brave_api_key=${secrets[11]}`], env: [] }, rule: 'mcp-plaintext-arg' },
  ];
  for (const tc of scanCases) {
    const findings = scanBufferForSecrets(`mcp/${tc.name}.json`, Buffer.from(JSON.stringify(tc.body, null, 2), 'utf8'));
    assert.ok(findings.some(f => f.rule === tc.rule), `expected ${tc.rule} for ${tc.name}, got ${JSON.stringify(findings)}`);
  }
});

test('10. P0-2: mcp-modified & pending MCP align across status (rw/ro), sync -j, and interactive TTY sync', async t => {
  const m = setupMachine(t, 'agear-mcp-p02-');
  const bare = join(m.root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', bare]);
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', bare, '--no-agear-skill']);

  await runCli(['mcp', 'add', 'srv', '--command', 'node', '--arg', 'v1.mjs', '--hosts', 'cursor']);
  await runCli(['sync']);

  // Create a committed pending MCP template (not yet projected, clean git tree) and check status in rw & ro
  await runCli(['mcp', 'add', 'pending-srv', '--command', 'node', '--arg', 'p.mjs', '--hosts', 'cursor', '--no-apply']);
  runGit(['add', 'mcp/pending-srv.json'], { cwd: m.repo });
  runGit(['commit', '-m', 'add pending-srv'], { cwd: m.repo });
  runGit(['push', 'origin', 'main'], { cwd: m.repo });
  const pendingStatusRw = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'])).text);
  assert.ok(pendingStatusRw.next_actions.some(a => a.command === 'agear apply'), `expected agear apply in rw: ${JSON.stringify(pendingStatusRw.next_actions)}`);
  await runCli(['config', 'set', 'syncMode', 'read-only']);
  const pendingStatusRo = JSON.parse((await runCliResult(['status', '--no-fetch', '-j'])).text);
  assert.ok(pendingStatusRo.next_actions.some(a => a.command === 'agear apply'), `expected agear apply in ro: ${JSON.stringify(pendingStatusRo.next_actions)}`);
  await runCli(['config', 'set', 'syncMode', 'read-write']);
  rmSync(join(m.repo, 'mcp', 'pending-srv.json'));
  runGit(['add', '-A'], { cwd: m.repo });
  runGit(['commit', '-m', 'remove pending-srv'], { cwd: m.repo });
  runGit(['push', 'origin', 'main'], { cwd: m.repo });

  // Locally modify `srv` in Cursor config to trigger mcp-modified
  const cursorDoc = JSON.parse(readFileSync(m.cursorFile, 'utf8'));
  cursorDoc.mcpServers.srv.args = ['edited.mjs'];
  writeFileSync(m.cursorFile, JSON.stringify(cursorDoc, null, 2) + '\n');

  // Read-write status (human + JSON)
  const stRwHuman = await runCliResult(['status', '--no-fetch']);
  assert.equal(stRwHuman.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.doesNotMatch(stRwHuman.text, /Everything is synced/);
  assert.match(stRwHuman.text, /agear mcp list|agear mcp apply --force/);
  assert.doesNotMatch(stRwHuman.text, /agear resolve/);

  const stRwJsonRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(stRwJsonRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const stRwJson = JSON.parse(stRwJsonRes.text);
  assert.ok(stRwJson.conflicts.some(c => c.id === 'mcp:cursor/srv' && c.kind === 'mcp-modified'));
  assert.ok(stRwJson.next_actions.some(a => a.command === 'agear mcp apply --force'));
  assert.equal(stRwJson.next_actions.some(a => a.command.startsWith('agear resolve')), false);

  // Read-only status (human + JSON)
  await runCli(['config', 'set', 'syncMode', 'read-only']);
  const stRoHuman = await runCliResult(['status', '--no-fetch']);
  assert.equal(stRoHuman.exitCode, EXIT_CODES.ACTION_REQUIRED);
  assert.doesNotMatch(stRoHuman.text, /Everything is synced/);
  assert.match(stRoHuman.text, /agear mcp list|agear mcp apply --force/);
  assert.doesNotMatch(stRoHuman.text, /agear resolve/);

  const stRoJsonRes = await runCliResult(['status', '--no-fetch', '-j']);
  assert.equal(stRoJsonRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const stRoJson = JSON.parse(stRoJsonRes.text);
  assert.ok(stRoJson.conflicts.some(c => c.id === 'mcp:cursor/srv' && c.kind === 'mcp-modified'));
  assert.equal(stRoJson.next_actions.some(a => a.command.startsWith('agear resolve')), false);

  // Read-only sync -j never emits `agear resolve mcp:...`
  const syncRoJsonRes = await runCliResult(['sync', '-j']);
  assert.equal(syncRoJsonRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const syncRoJson = JSON.parse(syncRoJsonRes.text);
  assert.equal(syncRoJson.next_actions.some(a => a.command.startsWith('agear resolve')), false);
  assert.ok(syncRoJson.next_actions.some(a => a.command === 'agear mcp apply --force'));

  // Read-write sync -j and interactive TTY sync never emit `agear resolve mcp:...` or launch empty 0/0 resolver
  await runCli(['config', 'set', 'syncMode', 'read-write']);
  const syncRwJsonRes = await runCliResult(['sync', '-j']);
  assert.equal(syncRwJsonRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const syncRwJson = JSON.parse(syncRwJsonRes.text);
  assert.equal(syncRwJson.next_actions.some(a => a.command.startsWith('agear resolve')), false);
  assert.ok(syncRwJson.next_actions.some(a => a.command === 'agear mcp apply --force'));

  const tuiIO = createScriptedTuiIO(['enter'], { columns: 100, rows: 30 });
  const ttySyncRes = await runCliResult(['sync'], { tuiIO });
  assert.equal(ttySyncRes.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const tuiFrames = tuiIO.frames.join('\n');
  assert.doesNotMatch(tuiFrames, /0\/0/);
  assert.doesNotMatch(ttySyncRes.text, /0\/0/);
});

test('11. P1-1: ensureNodeDirInPath prepends node dir, preserves Windows Path casing, and survives stripped PATH', async t => {
  const m = setupMachine(t, 'agear-mcp-p11-');
  const posixEnv = { PATH: '/usr/bin:/bin' };
  ensureNodeDirInPath(posixEnv, { nodeExecPath: '/opt/custom-node/bin/node', platform: 'linux' });
  assert.equal(posixEnv.PATH, '/opt/custom-node/bin:/usr/bin:/bin');
  // Calling again does not duplicate
  ensureNodeDirInPath(posixEnv, { nodeExecPath: '/opt/custom-node/bin/node', platform: 'linux' });
  assert.equal(posixEnv.PATH, '/opt/custom-node/bin:/usr/bin:/bin');

  const winEnv = { Path: 'C:\\Windows\\System32' };
  ensureNodeDirInPath(winEnv, { nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe', platform: 'win32' });
  assert.equal('Path' in winEnv && !('PATH' in winEnv), true);
  assert.equal(winEnv.Path, 'C:\\Program Files\\nodejs;C:\\Windows\\System32');

  // Live `agear run` under stripped PATH can spawn `node` from dirname(process.execPath)
  await runCli(['init', '--no-agear-skill']);
  await runCli(['mcp', 'add', 'p11-srv', '--command', 'echo', '--env', 'P11_TOKEN', '--hosts', 'cursor', '--no-apply']);
  const setRes = runBin(['env', 'set', 'P11_TOKEN', '--stdin'], m.envMap, { input: 'val-p11\n' });
  assert.equal(setRes.status, 0, setRes.stderr);

  const probeScript = join(m.root, 'probe-node.mjs');
  writeFileSync(probeScript, [
    "import { spawnSync } from 'node:child_process';",
    "const r = spawnSync('node', ['-e', 'console.log(\"NODE_FOUND\")'], { encoding: 'utf8' });",
    "console.log(JSON.stringify({ status: r.status, out: (r.stdout || '').trim(), path: process.env.PATH || process.env.Path || '' }));",
  ].join('\n'), 'utf8');

  const strippedPath = process.platform === 'win32' ? (process.env.SystemRoot ? `${process.env.SystemRoot}\\System32` : '') : '/usr/bin:/bin';
  const res = spawnSync(
    process.execPath,
    [BIN_PATH, 'run', '-p', 'mcp-p11-srv', '--', process.execPath, probeScript],
    {
      encoding: 'utf8',
      env: {
        HOME: m.home,
        XDG_CONFIG_HOME: m.xdgConfig,
        XDG_STATE_HOME: m.xdgState,
        PATH: strippedPath,
        ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const info = JSON.parse(res.stdout);
  assert.equal(info.status, 0);
  assert.equal(info.out, 'NODE_FOUND');
  assert.ok(info.path.startsWith(dirname(process.execPath)), `expected PATH to start with ${dirname(process.execPath)}, got ${info.path}`);
});

test('12. P1-2: wrap vs env-ref (http & stdio) env checking distinguishes secrets.env from host shell env', async t => {
  const m = setupMachine(t, 'agear-mcp-p12-');
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  await runCli(['mcp', 'add', 'wrap-srv', '--command', 'node', '--arg', 'w.mjs', '--env', 'WRAP_ONLY_KEY', '--delivery', 'wrap', '--hosts', 'cursor']);
  await runCli(['mcp', 'add', 'ref-srv', '--command', 'node', '--arg', 'r.mjs', '--env', 'REF_ONLY_KEY', '--delivery', 'env-ref', '--hosts', 'cursor']);
  await runCli(['mcp', 'add', 'http-srv', '--url', 'https://mcp.example.com', '--header', 'Authorization=Bearer ${HTTP_ONLY_KEY}', '--hosts', 'cursor']);

  // Put all three secrets ONLY in secrets.env (NOT exported into process.env)
  assert.equal(runBin(['env', 'set', 'WRAP_ONLY_KEY', '--stdin'], m.envMap, { input: 'secret-wrap-1\n' }).status, 0);
  assert.equal(runBin(['env', 'set', 'REF_ONLY_KEY', '--stdin'], m.envMap, { input: 'secret-ref-2\n' }).status, 0);
  assert.equal(runBin(['env', 'set', 'HTTP_ONLY_KEY', '--stdin'], m.envMap, { input: 'secret-http-3\n' }).status, 0);

  const listJson = JSON.parse((await runCliResult(['mcp', 'list', '-j'])).text);
  assert.equal(listJson.missingEnv.some(x => x.id === 'wrap-srv'), false, 'wrap-srv should be satisfied by secrets.env');
  const refMiss = listJson.missingEnv.find(x => x.id === 'ref-srv');
  assert.deepEqual(refMiss, { id: 'ref-srv', profile: 'mcp-ref-srv', missingKeys: ['REF_ONLY_KEY'], delivery: 'env-ref', inSecretsOnly: ['REF_ONLY_KEY'] });
  const httpMiss = listJson.missingEnv.find(x => x.id === 'http-srv');
  assert.deepEqual(httpMiss, { id: 'http-srv', profile: 'mcp-http-srv', missingKeys: ['HTTP_ONLY_KEY'], delivery: 'env-ref', inSecretsOnly: ['HTTP_ONLY_KEY'] });

  const listHuman = await runCliResult(['mcp', 'list']);
  assert.match(listHuman.text, /in secrets\.env only/);
  assert.match(listHuman.text, /export in host shell/);

  const applyHuman = await runCliResult(['apply']);
  assert.match(applyHuman.text, /REF_ONLY_KEY/);
  assert.match(applyHuman.text, /export/i);

  const doctorJson = JSON.parse((await runCliResult(['doctor', '--no-fetch', '-j'])).text);
  const envCheck = doctorJson.checks.find(c => c.id === 'mcp.config');
  assert.equal(envCheck?.status, 'warn');
  assert.match(JSON.stringify(doctorJson), /in secrets\.env only|export in host shell/i);

  // Exporting REF_ONLY_KEY into process env makes ref-srv ready
  const prevRef = process.env.REF_ONLY_KEY;
  process.env.REF_ONLY_KEY = 'exported-in-shell';
  try {
    const afterExport = JSON.parse((await runCliResult(['mcp', 'list', '-j'])).text);
    assert.equal(afterExport.missingEnv.some(x => x.id === 'ref-srv'), false);
    assert.equal(afterExport.missingEnv.some(x => x.id === 'http-srv'), true);
  } finally {
    if (prevRef === undefined) delete process.env.REF_ONLY_KEY;
    else process.env.REF_ONLY_KEY = prevRef;
  }
});

test('13. P1-3: mcp add --dry-run writes zero files, enforces exit 3 scan, and rejects invalid subcommand flags/positionals', async t => {
  const m = setupMachine(t, 'agear-mcp-p13-');
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  const dryRes = await runCliResult([
    'mcp', 'add', 'preview-only',
    '--command', 'npx',
    '--arg', '-y',
    '--arg', 'demo-srv',
    '--env', 'PREVIEW_KEY',
    '--hosts', 'cursor',
    '--dry-run',
    '-j',
  ]);
  assert.equal(dryRes.exitCode, EXIT_CODES.OK);
  const dryJson = JSON.parse(dryRes.text);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.server.id, 'preview-only');
  assert.equal(dryJson.envProfile.profile, 'mcp-preview-only');
  assert.equal(existsSync(join(m.repo, 'mcp', 'preview-only.json')), false);
  assert.equal(existsSync(join(m.repo, 'env-profiles.json')), false);
  assert.equal(existsSync(m.cursorFile), false);
  assert.deepEqual(loadApplied().mcp, {});

  // Secret scan still runs on --dry-run (exit 3)
  await assert.rejects(
    () => runCliResult([
      'mcp', 'add', 'dry-leak',
      '--url', 'https://api.example.com/mcp',
      '--header', 'Authorization=Bearer tok_Ab3Cd5Ef7Gh9Jk2Lm4Np6Qr8',
      '--dry-run',
    ]),
    err => err instanceof AgearError && err.exitCode === EXIT_CODES.SECRET_BLOCKED,
  );

  // Per-subcommand invalid flag and extra positional validation
  await assert.rejects(
    () => runCliResult(['mcp', 'list', '--dry-run']),
    err => err instanceof AgearError && err.code === 'UNSUPPORTED_OPTION',
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'import', '--force']),
    err => err instanceof AgearError && err.code === 'UNSUPPORTED_OPTION',
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'add', 'bad-h', '--command', 'node', '--header', 'X-Test=1']),
    err => err instanceof AgearError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'add', 'bad-a', '--url', 'https://e.com', '--arg', 'x']),
    err => err instanceof AgearError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'list', 'extra-pos']),
    err => err instanceof AgearError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => runCliResult(['mcp', 'add', 'id1', 'id2', '--command', 'echo']),
    err => err instanceof AgearError && err.code === 'INVALID_ARGS',
  );
});

test('14. P1-4: eject warns on ledger.mcp and withholds unconditional rm -rf / npm uninstall guidance', async t => {
  const m = setupMachine(t, 'agear-mcp-p14-');
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', '--no-agear-skill']);
  await runCli(['mcp', 'add', 'eject-srv', '--command', 'node', '--arg', 'e.mjs', '--env', 'EJ_KEY', '--hosts', 'cursor']);

  const dryEject = JSON.parse((await runCliResult(['eject', '--dry-run', '-j'])).text);
  assert.ok(dryEject.warnings.some(w => /MCP/i.test(w)));

  const ejectRes = await runCliResult(['eject']);
  assert.match(ejectRes.text, /agear mcp remove/);
  assert.doesNotMatch(ejectRes.text, /rm -rf "/);
  assert.doesNotMatch(ejectRes.text, /To uninstall the CLI:/);
});

test('15. P2-1 & P2-2: OpenCode skips .jsonc-only / array configs; UTF-8 BOM parses cleanly in host & repo MCP JSON', async t => {
  const m = setupMachine(t, 'agear-mcp-p21-');
  mkdirSync(m.opencodeDir, { recursive: true });
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  // P2-1: Only opencode.jsonc exists -> src/hosts/opencode.mjs must NOT create opencode.json
  const jsoncText = '{\n  // comment\n  "plugins": []\n}\n';
  writeFileSync(m.opencodeJsonc, jsoncText, 'utf8');
  assert.deepEqual(inspectOpenCodeExt(m.repo, loadApplied()), []);
  const ocApply1 = applyOpenCodeExt(m.repo, loadApplied(), { dryRun: false });
  assert.deepEqual(ocApply1.actions, []);
  assert.equal(existsSync(m.opencodeFile), false);
  assert.equal(readFileSync(m.opencodeJsonc, 'utf8'), jsoncText);

  // P2-1: opencode.json containing JSON array [] -> safely skipped
  rmSync(m.opencodeJsonc);
  writeFileSync(m.opencodeFile, '[]\n', 'utf8');
  assert.deepEqual(inspectOpenCodeExt(m.repo, loadApplied()), []);
  assert.deepEqual(applyOpenCodeExt(m.repo, loadApplied(), { dryRun: false }).actions, []);
  assert.equal(readFileSync(m.opencodeFile, 'utf8'), '[]\n');

  // P2-2: UTF-8 BOM in both repo mcp/<id>.json and host ~/.cursor/mcp.json parses & merges cleanly
  mkdirSync(join(m.repo, 'mcp'), { recursive: true });
  writeFileSync(
    join(m.repo, 'mcp', 'bom-srv.json'),
    '\uFEFF' + JSON.stringify({
      schema_version: 1,
      id: 'bom-srv',
      transport: 'stdio',
      command: 'node',
      args: ['bom.mjs'],
      env: [],
      secretDelivery: 'wrap',
      hosts: ['cursor'],
      enabled: true,
    }, null, 2) + '\n',
    'utf8',
  );
  writeFileSync(
    m.cursorFile,
    '\uFEFF' + JSON.stringify({ mcpServers: { keep: { command: 'echo', args: ['ok'] } } }, null, 2) + '\n',
    'utf8',
  );
  const applyRes = await runCliResult(['mcp', 'apply', '-j']);
  assert.equal(applyRes.exitCode, EXIT_CODES.OK);
  const applyJson = JSON.parse(applyRes.text);
  assert.equal((applyJson.warnings ?? []).length, 0, `unexpected warnings: ${JSON.stringify(applyJson.warnings)}`);
  const cursorAfter = JSON.parse(readFileSync(m.cursorFile, 'utf8').replace(/^\uFEFF/u, ''));
  assert.deepEqual(cursorAfter.mcpServers.keep, { command: 'echo', args: ['ok'] });
  assert.deepEqual(cursorAfter.mcpServers['bom-srv'], { command: 'node', args: ['bom.mjs'] });
});

test('16. P2-3: env remove guards active MCP profile; mcp add --force updates or cleans exclusive env profiles', async t => {
  const m = setupMachine(t, 'agear-mcp-p23-');
  mkdirSync(join(m.home, '.cursor'), { recursive: true });
  await runCli(['init', '--no-agear-skill']);

  await runCli(['mcp', 'add', 'prof-srv', '--command', 'node', '--arg', 'a.mjs', '--env', 'OLD_KEY', '--hosts', 'cursor']);
  assert.deepEqual(loadAllEnvProfiles(m.repo).get('mcp-prof-srv').keys.map(k => k.name), ['OLD_KEY']);

  // `agear env remove mcp-prof-srv` blocked while MCP server actively references it
  await assert.rejects(
    () => runCliResult(['env', 'remove', 'mcp-prof-srv']),
    err => err instanceof AgearError && err.code === 'SHARED_PROFILE_ACTIVE',
  );

  // Overwrite with --force and different --env replaces old key cleanly
  await runCli(['mcp', 'add', 'prof-srv', '--command', 'node', '--arg', 'a.mjs', '--env', 'NEW_KEY', '--hosts', 'cursor', '--force']);
  assert.deepEqual(loadAllEnvProfiles(m.repo).get('mcp-prof-srv').keys.map(k => k.name), ['NEW_KEY']);

  // Overwrite with --force and no --env removes residual exclusive profile
  await runCli(['mcp', 'add', 'prof-srv', '--command', 'node', '--arg', 'a.mjs', '--hosts', 'cursor', '--force']);
  assert.equal(loadAllEnvProfiles(m.repo).has('mcp-prof-srv'), false);

  // Re-add and verify --force allows env remove
  await runCli(['mcp', 'add', 'prof-srv', '--command', 'node', '--arg', 'a.mjs', '--env', 'FORCE_RM_KEY', '--hosts', 'cursor', '--force']);
  const rmForce = await runCliResult(['env', 'remove', 'mcp-prof-srv', '--force', '-j']);
  assert.equal(rmForce.exitCode, EXIT_CODES.OK);
  assert.equal(loadAllEnvProfiles(m.repo).has('mcp-prof-srv'), false);
});

test('17. P2-4: buildWindowsCmdInvocation uses /v:off and %-safe quoting; OpenCode server named "servers" is not treated as container', async t => {
  const m = setupMachine(t, 'agear-mcp-p24-');
  const inv = buildWindowsCmdInvocation('C:\\Tools\\demo.cmd', ['%OS%', '!OS!', '100% & ok'], { env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
  assert.ok(inv.args.includes('/v:off'), `expected /v:off in ${JSON.stringify(inv.args)}`);
  assert.equal(inv.options.windowsVerbatimArguments, true);
  assert.doesNotMatch(inv.args.at(-1), /"%OS%"/, 'must split around % to prevent cmd.exe expansion');

  if (process.platform === 'win32') {
    const dumpScript = join(m.root, 'dump-args.mjs');
    writeFileSync(dumpScript, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
    const cmdShim = join(m.root, 'echo-args.cmd');
    writeFileSync(cmdShim, `@"${process.execPath}" "${dumpScript}" %*\r\n`, 'utf8');
    const liveInv = buildWindowsCmdInvocation(cmdShim, ['%OS%', '!OS!', '100% & ok']);
    const liveRes = spawnSync(liveInv.command, liveInv.args, { encoding: 'utf8', ...liveInv.options });
    assert.equal(liveRes.status, 0, liveRes.stderr);
    assert.deepEqual(JSON.parse(liveRes.stdout), ['%OS%', '!OS!', '100% & ok']);
  }

  // OpenCode config with an actual server literally named "servers"
  mkdirSync(m.opencodeDir, { recursive: true });
  writeFileSync(m.opencodeFile, JSON.stringify({
    mcp: {
      servers: {
        type: 'local',
        command: ['echo', 'hi'],
        enabled: true,
      },
    },
  }, null, 2) + '\n');
  await runCli(['init', '--no-agear-skill']);
  await runCli(['mcp', 'add', 'neighbor', '--command', 'node', '--arg', 'n.mjs', '--hosts', 'opencode']);

  const ocAfter = JSON.parse(readFileSync(m.opencodeFile, 'utf8'));
  assert.deepEqual(ocAfter.mcp.servers, { type: 'local', command: ['echo', 'hi'], enabled: true });
  assert.deepEqual(ocAfter.mcp.neighbor, { type: 'local', command: ['node', 'n.mjs'], enabled: true });
  assert.equal(ocAfter.mcp.servers.neighbor, undefined);
});
