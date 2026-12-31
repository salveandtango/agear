#!/usr/bin/env node
/**
 * Isolated real-terminal sandbox demo for Agear v0.3.0 UX overhaul (PR-1 + PR-2).
 * NEVER touches your real ~/.agear, ~/.config/agear, or ~/FWDProject.
 *
 * Usage:
 *   node scripts/demo-v030-sandbox.mjs [first-run|dashboard|conflict|secret] [--mock-ai] [--keep] [--setup-only]
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const AGEAR_BIN = join(REPO_ROOT, 'bin', 'agear.mjs');

const DEMO_SECRET = 'sk-proj-demo0000000000000000000000000000000000000000';
const SCENARIOS = ['first-run', 'dashboard', 'conflict', 'secret', 'detach-join', 'share'];

function git(args, cwd, env) {
  const res = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error?.message || res.stderr || res.stdout || `exit ${res.status}`}`);
  }
  return res.stdout.trim();
}

function copyHostAiAuthFiles(hostHome, hostXdgData, sandboxHome, sandboxXdgData) {
  const candidates = [
    [join(hostHome, '.codex', 'auth.json'), join(sandboxHome, '.codex', 'auth.json')],
    [join(hostHome, '.pi', 'agent', 'auth.json'), join(sandboxHome, '.pi', 'agent', 'auth.json')],
    [join(hostXdgData, 'opencode', 'auth.json'), join(sandboxXdgData, 'opencode', 'auth.json')],
    [join(hostHome, '.claude', '.credentials.json'), join(sandboxHome, '.claude', '.credentials.json')],
    [join(hostHome, '.claude.json'), join(sandboxHome, '.claude.json')],
    [join(hostHome, '.gemini', 'oauth_creds.json'), join(sandboxHome, '.gemini', 'oauth_creds.json')],
  ];
  for (const [src, dst] of candidates) {
    try {
      if (!existsSync(src)) continue;
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      if (process.platform !== 'win32') {
        chmodSync(dst, 0o600);
      }
    } catch {
      // ignore unreadable or missing host auth files
    }
  }
}

function makeSandboxEnv(root, { withMockAi = false } = {}) {
  const hostHome = process.env.HOME || process.env.USERPROFILE || '';
  const hostXdgData = process.env.XDG_DATA_HOME || (hostHome ? join(hostHome, '.local', 'share') : '');

  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  const xdgData = join(home, '.local', 'share');
  const secretsFile = join(xdgConfig, 'agear', 'secrets.env');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });
  mkdirSync(xdgData, { recursive: true });

  const env = { ...process.env };
  // Strip ALL inherited AGEAR_* env vars so sandbox cannot leak into or read host config/MCP paths.
  for (const key of Object.keys(env)) {
    if (key.startsWith('AGEAR_')) delete env[key];
  }

  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_DATA_HOME: xdgData,
    AGEAR_SECRETS_FILE: secretsFile,
    GIT_AUTHOR_NAME: 'Agear Demo',
    GIT_AUTHOR_EMAIL: 'demo@agear.local',
    GIT_COMMITTER_NAME: 'Agear Demo',
    GIT_COMMITTER_EMAIL: 'demo@agear.local',
  });

  // Clear active AI host markers so mock CLI or clean PATH behaves predictably when --mock-ai is requested.
  if (withMockAi) {
    for (const key of Object.keys(env)) {
      if (
        key === 'CLAUDECODE'
        || key.startsWith('CLAUDE_CODE_')
        || key.startsWith('CODEX_')
        || key.startsWith('GEMINI_CLI_')
        || key.startsWith('OPENCODE_')
        || key.startsWith('PI_')
      ) {
        delete env[key];
      }
    }
    const mockBinDir = join(root, 'mock-bin');
    installMockAiCli(mockBinDir);
    const existingPath = env.PATH ?? env.Path ?? Object.entries(env).find(([k]) => k.toLowerCase() === 'path')?.[1] ?? '';
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.PATH = `${mockBinDir}${delimiter}${existingPath}`;
    env.CLAUDECODE = '1';
  } else if (hostHome) {
    // Copy only existing AI CLI auth credential files (never symlink host skills or MCP configs).
    copyHostAiAuthFiles(hostHome, hostXdgData, home, xdgData);
  }

  return { env, home, xdgConfig, xdgState, xdgData, secretsFile };
}

function installMockAiCli(mockBinDir) {
  mkdirSync(mockBinDir, { recursive: true });
  const scriptPath = join(mockBinDir, 'mock-claude-impl.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
let payload = {};
try { payload = JSON.parse(input); } catch {}
if (payload.task === 'secret-refactor') {
  const placeholders = Array.isArray(payload.file?.placeholders) ? payload.file.placeholders : [];
  let refactored = String(payload.file?.redactedContent ?? '');
  const envVars = placeholders.map((p, idx) => {
    const name = idx === 0 ? 'OPENAI_API_KEY' : 'DEMO_SECRET_' + (idx + 1);
    const expr = 'process.env.' + name;
    refactored = refactored
      .replaceAll("'" + p.placeholder + "'", expr)
      .replaceAll('"' + p.placeholder + '"', expr)
      .replaceAll('\`' + p.placeholder + '\`', expr)
      .replaceAll(p.placeholder, expr);
    return { name, placeholder: p.placeholder, description: 'Demo refactored secret variable' };
  });
  process.stdout.write(JSON.stringify({
    summary: 'Replaced ' + placeholders.length + ' placeholder ' + (placeholders.length === 1 ? 'secret' : 'secrets') + ' with process.env lookups.',
    refactoredContent: refactored,
    envVars,
  }));
} else {
  const localText = String(payload.conflict?.localContent ?? '');
  const remoteText = String(payload.conflict?.remoteContent ?? '');
  const merged = localText && remoteText
    ? localText.trimEnd() + '\\n' + remoteText.split(/\\r?\\n/).filter(l => !l.startsWith('---') && !l.startsWith('name:') && !l.startsWith('description:')).join('\\n').trimStart()
    : (localText || remoteText);
  process.stdout.write(JSON.stringify({
    summary: 'Merged local and remote sections while keeping SKILL.md frontmatter intact.',
    mergedContent: merged.endsWith('\\n') ? merged : merged + '\\n',
  }));
}
`, 'utf8');

  const binPath = join(mockBinDir, 'claude');
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(binPath, 0o755);

  if (process.platform === 'win32') {
    const cmdPath = join(mockBinDir, 'claude.cmd');
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
  }
}

function writeSkill(dir, id, description, body = '') {
  const skillDir = join(dir, id);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${id}\ndescription: ${description}\n---\n\n# ${id}\n\n${body || `Demo instructions for ${id}.`}\n`,
    'utf8',
  );
  return skillDir;
}

function initBareAndRepo(root, env) {
  const bareDir = join(root, 'remote.git');
  const repoDir = join(root, 'home', '.local', 'state', 'agear', 'repo');
  mkdirSync(bareDir, { recursive: true });
  git(['init', '--bare', '-b', 'main'], bareDir, env);

  mkdirSync(repoDir, { recursive: true });
  git(['init', '-b', 'main'], repoDir, env);
  git(['remote', 'add', 'origin', bareDir], repoDir, env);
  writeFileSync(join(repoDir, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }, null, 2) + '\n', 'utf8');
  writeFileSync(join(repoDir, 'env-profiles.json'), JSON.stringify({ version: 1, profiles: {} }, null, 2) + '\n', 'utf8');
  return { bareDir, repoDir };
}

function writeAgearConfig(xdgConfig, { repoDir, home, projects = {}, tools = ['claude', 'codex', 'opencode'] }) {
  const cfgDir = join(xdgConfig, 'agear');
  mkdirSync(cfgDir, { recursive: true });
  const cfg = {
    version: 2,
    repoPath: repoDir,
    remote: 'origin',
    branch: 'main',
    syncMode: 'read-write',
    tools,
    hosts: 'auto',
    skillTargets: [
      join(home, '.agents', 'skills'),
      join(home, '.claude', 'skills'),
    ],
    projects,
  };
  writeFileSync(join(cfgDir, 'v2-config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return cfg;
}

function setupFirstRun(root, envCtx) {
  const { home } = envCtx;
  const agentsSkills = join(home, '.agents', 'skills');
  const claudeSkills = join(home, '.claude', 'skills');
  const codexSkills = join(home, '.codex', 'skills');

  // 6 realistic skills with 2 duplicate pairs across hosts
  writeSkill(agentsSkills, 'db-report', 'Generate weekly SQL report summaries.');
  writeSkill(agentsSkills, 'pdf-generate', 'Build branded PDF documents from markdown.');
  writeSkill(agentsSkills, 'smart', 'Core SMART / GroupAsia development reference.');
  writeSkill(claudeSkills, 'db-report', 'Generate weekly SQL report summaries (Claude copy).');
  writeSkill(claudeSkills, 'eprint-knowledge', 'Architecture guide for ePrint services.');
  writeSkill(codexSkills, 'humanizer-zh', 'Polish Chinese prose into natural phrasing.');
  writeSkill(codexSkills, 'server-log', 'Inspect production server logs safely.');
  writeSkill(codexSkills, 'smart', 'Core SMART / GroupAsia development reference (Codex copy).');

  return { scenario: 'first-run', sandboxRoot: root, home };
}

function setupDashboard(root, envCtx) {
  const { home, xdgConfig, env } = envCtx;
  const { repoDir } = initBareAndRepo(root, env);
  const projectDir = join(home, 'FWDProject');
  mkdirSync(join(projectDir, '.claude', 'skills'), { recursive: true });

  // Global skills
  writeSkill(join(repoDir, 'skills'), 'db-report', 'Generate weekly SQL report summaries.');
  writeSkill(join(repoDir, 'skills'), 'humanizer-zh', 'Polish Chinese prose into natural phrasing.');

  // Bound project skill
  writeSkill(join(repoDir, 'projects', 'FWDProject', 'skills'), 'eprint-knowledge', 'ePrint architecture notes.');

  // 3 valid schema_version: 1 MCP templates (1 missing env var)
  const mcpDir = join(repoDir, 'mcp');
  mkdirSync(mcpDir, { recursive: true });
  writeFileSync(join(mcpDir, 'filesystem.json'), JSON.stringify({
    schema_version: 1,
    id: 'filesystem',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    env: [],
    secretDelivery: 'wrap',
    enabled: true,
  }, null, 2) + '\n', 'utf8');
  writeFileSync(join(mcpDir, 'sqlite.json'), JSON.stringify({
    schema_version: 1,
    id: 'sqlite',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sqlite'],
    env: [],
    secretDelivery: 'wrap',
    enabled: true,
  }, null, 2) + '\n', 'utf8');
  writeFileSync(join(mcpDir, 'github.json'), JSON.stringify({
    schema_version: 1,
    id: 'github',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
    secretDelivery: 'wrap',
    enabled: true,
  }, null, 2) + '\n', 'utf8');

  // 1 missing secret declared in env-profiles.json
  writeFileSync(join(repoDir, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'db-report': {
        description: 'Database report credentials',
        skills: ['db-report'],
        keys: ['DB_REPORT_TOKEN'],
      },
      'mcp-github': {
        description: 'GitHub MCP token',
        mcp: ['github'],
        keys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
      },
    },
  }, null, 2) + '\n', 'utf8');

  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'chore: seed dashboard demo'], repoDir, env);
  git(['push', '-u', 'origin', 'main'], repoDir, env);

  // Create 1 unmanaged projection conflict in ~/.agents/skills/db-report
  writeSkill(join(home, '.agents', 'skills'), 'db-report', 'LOCAL unmanaged copy of db-report.', 'Local diverging edit.');
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });

  writeAgearConfig(xdgConfig, {
    repoDir,
    home,
    projects: { FWDProject: projectDir },
  });

  return { scenario: 'dashboard', sandboxRoot: root, home, repoDir };
}

function setupConflict(root, envCtx) {
  const { home, xdgConfig, env } = envCtx;
  const { bareDir, repoDir } = initBareAndRepo(root, env);

  const skillPath = join(repoDir, 'skills', 'merge-demo', 'SKILL.md');
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(
    skillPath,
    '---\nname: merge-demo\ndescription: Demo skill for conflict resolution.\n---\n\n# Merge Demo\n\nShared intro.\n',
    'utf8',
  );
  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'chore: seed merge-demo'], repoDir, env);
  git(['push', '-u', 'origin', 'main'], repoDir, env);

  // Clone a peer repo to create a real remote diverging commit
  const peerDir = join(root, 'peer');
  git(['clone', bareDir, peerDir], root, env);
  writeFileSync(
    join(peerDir, 'skills', 'merge-demo', 'SKILL.md'),
    '---\nname: merge-demo\ndescription: Demo skill for conflict resolution.\n---\n\n# Merge Demo\n\nRemote update: added retry policy and timeout notes.\n',
    'utf8',
  );
  git(['add', '.'], peerDir, env);
  git(['commit', '-m', 'docs: remote edit to merge-demo'], peerDir, env);
  git(['push', 'origin', 'main'], peerDir, env);

  // Local diverging commit on main
  writeFileSync(
    skillPath,
    '---\nname: merge-demo\ndescription: Demo skill for conflict resolution.\n---\n\n# Merge Demo\n\nLocal update: added Windows path handling notes.\n',
    'utf8',
  );
  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'docs: local edit to merge-demo'], repoDir, env);

  // Leave local ahead & behind so hitting Sync produces a real two-sided merge conflict.
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  writeAgearConfig(xdgConfig, { repoDir, home });

  return { scenario: 'conflict', sandboxRoot: root, home, repoDir };
}

function setupSecret(root, envCtx) {
  const { home, xdgConfig, env } = envCtx;
  const { repoDir } = initBareAndRepo(root, env);

  const skillDir = writeSkill(
    join(repoDir, 'skills'),
    'demo-api',
    'Calls a demo API endpoint (contains a fake demo secret).',
    'Run `node run.mjs` to test the demo endpoint.',
  );
  writeFileSync(
    join(skillDir, 'run.mjs'),
    `// Demo script with a fake secret for testing zero-egress placeholder refactoring\nconst apiKey = '${DEMO_SECRET}';\nconsole.log('key length:', apiKey.length);\n`,
    'utf8',
  );

  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'chore: seed initial demo-api'], repoDir, env);
  git(['push', '-u', 'origin', 'main'], repoDir, env);

  // Modify run.mjs unstaged so Sync scans and blocks with SECRET_DETECTED
  writeFileSync(
    join(skillDir, 'run.mjs'),
    `// Updated demo script with a fake secret for testing zero-egress placeholder refactoring\nconst apiKey = '${DEMO_SECRET}';\nconst endpoint = 'https://api.example.invalid/v1/ping';\nconsole.log(endpoint, apiKey.length);\n`,
    'utf8',
  );

  mkdirSync(join(home, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  writeAgearConfig(xdgConfig, { repoDir, home });

  return { scenario: 'secret', sandboxRoot: root, home, repoDir, demoSecret: DEMO_SECRET };
}

function setupDetachJoin(root, envCtx) {
  const { home, xdgConfig, env } = envCtx;
  const { bareDir, repoDir } = initBareAndRepo(root, env);
  const extBare = join(root, 'external-project-remote.git');
  git(['init', '--bare', '--initial-branch=main', extBare], root, env);

  // Machine A: personal repo with embedded FWDProject ready to detach.
  const fwdSkills = join(repoDir, 'projects', 'FWDProject', 'skills');
  writeSkill(fwdSkills, 'fwd-lint', 'FWDProject linting rules.', 'Run lint checks.');
  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'chore: seed FWDProject in personal repo'], repoDir, env);
  git(['push', '-u', 'origin', 'main'], repoDir, env);

  const projDirA = join(home, 'FWDProject');
  mkdirSync(join(projDirA, '.agents', 'skills'), { recursive: true });
  writeSkill(join(projDirA, '.agents', 'skills'), 'fwd-lint', 'FWDProject linting rules.', 'Run lint checks.');
  writeAgearConfig(xdgConfig, { repoDir, home, projects: { FWDProject: projDirA } });

  // Machine B: separate HOME + repo clone with an unpushed local draft ready to auto-switch on `agear sync`.
  const homeB = join(root, 'home-b');
  const xdgConfigB = join(homeB, '.config');
  const repoB = join(root, 'repo-b');
  mkdirSync(xdgConfigB, { recursive: true });
  git(['clone', bareDir, repoB], root, env);
  const projDirB = join(homeB, 'FWDProject');
  mkdirSync(join(projDirB, '.agents', 'skills'), { recursive: true });
  writeSkill(join(projDirB, '.agents', 'skills'), 'fwd-lint', 'FWDProject linting rules.', 'Run lint checks + local Machine B draft.');
  writeAgearConfig(xdgConfigB, { repoDir: repoB, home: homeB, projects: { FWDProject: projDirB } });

  // Colleague sandbox: fresh HOME with NO `agear init` ready for `agear join`.
  const homeColleague = join(root, 'home-colleague');
  const projDirC = join(homeColleague, 'FWDProject');
  mkdirSync(projDirC, { recursive: true });
  mkdirSync(join(homeColleague, '.agents', 'skills'), { recursive: true });

  return {
    scenario: 'detach-join',
    sandboxRoot: root,
    home,
    repoDir,
    externalRemote: extBare,
    machineB: { home: homeB, repoDir: repoB, projectDir: projDirB },
    colleague: { home: homeColleague, projectDir: projDirC },
  };
}

function setupShare(root, envCtx) {
  const { home, xdgConfig, env } = envCtx;
  const { repoDir } = initBareAndRepo(root, env);
  const vendorBare = join(root, 'vendor-skills.git');
  mkdirSync(vendorBare, { recursive: true });
  git(['init', '--bare', '-b', 'main'], vendorBare, env);

  // Global skills (1 clean + 1 with clearly fake demo secret to demonstrate exit-3 push block)
  writeSkill(join(repoDir, 'skills'), 'code-review', 'Review PRs concisely and accurately.');
  writeSkill(join(repoDir, 'skills'), 'tailwind-v4', 'Tailwind v4 theme and token conventions.');
  const leakyDir = writeSkill(join(repoDir, 'skills'), 'leaky-demo', 'Demo skill carrying a fake secret for push block.');
  writeFileSync(join(leakyDir, 'demo-config.js'), `export const apiKey = '${DEMO_SECRET}';\n`, 'utf8');

  // Bound FWDProject skill
  const fwdSkills = join(repoDir, 'projects', 'FWDProject', 'skills');
  writeSkill(fwdSkills, 'fwd-lint', 'FWDProject linting rules.');
  git(['add', '.'], repoDir, env);
  git(['commit', '-m', 'chore: seed owner share sandbox'], repoDir, env);
  git(['push', '-u', 'origin', 'main'], repoDir, env);

  const projDir = join(home, 'FWDProject');
  mkdirSync(join(projDir, '.agents', 'skills'), { recursive: true });
  writeSkill(join(projDir, '.agents', 'skills'), 'fwd-lint', 'FWDProject linting rules.');
  writeAgearConfig(xdgConfig, { repoDir, home, projects: { FWDProject: projDir } });

  // Colleague sandbox: fresh HOME with NO `agear init`, ready for `agear join` & tombstone tests.
  const homeColleague = join(root, 'home-colleague');
  mkdirSync(join(homeColleague, '.agents', 'skills'), { recursive: true });

  return {
    scenario: 'share',
    sandboxRoot: root,
    home,
    repoDir,
    vendorRemote: vendorBare,
    colleague: { home: homeColleague },
  };
}

export function setupSandbox(scenario, { withMockAi = false } = {}) {
  if (!SCENARIOS.includes(scenario)) {
    throw new Error(`Unknown scenario "${scenario}". Expected one of: ${SCENARIOS.join(', ')}.`);
  }
  const root = mkdtempSync(join(tmpdir(), `agear-demo-${scenario}-`));
  const envCtx = makeSandboxEnv(root, { withMockAi });
  let info;
  if (scenario === 'first-run') info = setupFirstRun(root, envCtx);
  else if (scenario === 'dashboard') info = setupDashboard(root, envCtx);
  else if (scenario === 'conflict') info = setupConflict(root, envCtx);
  else if (scenario === 'detach-join') info = setupDetachJoin(root, envCtx);
  else if (scenario === 'share') info = setupShare(root, envCtx);
  else info = setupSecret(root, envCtx);
  return { ...info, env: envCtx.env, secretsFile: envCtx.secretsFile };
}

async function promptScenario() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\nAgear v0.3.0 Isolated Sandbox Demo (never touches real ~/.agear or ~/FWDProject)\n');
    console.log('  [1] first-run  — Uninitialized HOME, 3 AI hosts, 6 skills (2 duplicate pairs)');
    console.log('  [2] dashboard  — Bare Git remote, bound FWDProject, 3 MCPs, 1 conflict, 1 missing secret');
    console.log('  [3] conflict   — Real 2-sided SKILL.md merge conflict (test [a] AI / [e] / [o])');
    console.log('  [4] secret     — Fake demo secret in skill script (test [a] zero-egress AI refactor)');
    console.log('  [5] detach-join — Machine A detach, Machine B dirty draft auto-switch & colleague join');
    console.log('  [6] share       — Selective subset share, fake-secret push block & colleague join/tombstone');
    console.log('');
    const ans = (await rl.question('Choose scenario [1-6]: ')).trim();
    const map = { '1': 'first-run', '2': 'dashboard', '3': 'conflict', '4': 'secret', '5': 'detach-join', '6': 'share' };
    return map[ans] || (SCENARIOS.includes(ans) ? ans : null);
  } finally {
    rl.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter(a => a.startsWith('--')));
  const positional = args.filter(a => !a.startsWith('--'));
  const withMockAi = flags.has('--mock-ai');
  const keep = flags.has('--keep');
  const setupOnly = flags.has('--setup-only');

  let scenario = positional[0] || null;
  if (!scenario) {
    if (!process.stdin.isTTY) {
      console.error('Usage: node scripts/demo-v030-sandbox.mjs <first-run|dashboard|conflict|secret> [--mock-ai] [--keep] [--setup-only]');
      process.exit(1);
    }
    scenario = await promptScenario();
    if (!scenario) {
      console.error('Cancelled.');
      process.exit(1);
    }
  }

  const sandbox = setupSandbox(scenario, { withMockAi });
  if (setupOnly) {
    console.log(JSON.stringify({
      scenario: sandbox.scenario,
      sandboxRoot: sandbox.sandboxRoot,
      home: sandbox.home,
      repoDir: sandbox.repoDir || null,
    }));
    return;
  }

  console.log(`\nStarting Agear sandbox: ${sandbox.scenario}${withMockAi ? ' (with mock AI CLI)' : ''}`);
  console.log(`Isolated HOME: ${sandbox.home}`);
  console.log(keep ? 'Note: --keep set; sandbox directory will remain after exit.\n' : 'Sandbox directory will be deleted automatically when you exit.\n');

  const exitCode = await new Promise((res) => {
    const child = spawn(process.execPath, [AGEAR_BIN], {
      cwd: sandbox.home,
      env: sandbox.env,
      stdio: 'inherit',
    });
    child.on('exit', code => res(code ?? 0));
    child.on('error', err => {
      console.error(err.message);
      res(1);
    });
  });

  if (keep) {
    console.log(`\nKept sandbox at: ${sandbox.sandboxRoot}`);
  } else {
    rmSync(sandbox.sandboxRoot, { recursive: true, force: true });
    console.log('\nCleaned up sandbox directory.');
  }
  process.exit(exitCode);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch(err => {
    console.error(err.message || err);
    process.exit(1);
  });
}
