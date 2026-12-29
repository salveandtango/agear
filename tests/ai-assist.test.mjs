import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildAiCliInvocation,
  detectLocalAiClis,
  invokeLocalAiCli,
  parseStructuredAiResponse,
} from '../src/core/ai-cli.mjs';
import {
  applySecretRefactor,
  assertZeroSecretEgress,
  redactSecretsToPlaceholders,
  validateRefactoredSecretOutput,
} from '../src/core/ai-secret-refactor.mjs';
import { loadApplied, loadConfig, saveApplied, saveConfig } from '../src/core/config.mjs';
import { collectConflicts } from '../src/core/conflicts.mjs';
import {
  buildAiConflictAction,
  buildAiSecretAction,
  validateAiMergedContent,
} from '../src/tui/ai-assist.mjs';
import { runConflictResolver } from '../src/tui/conflict-flow.mjs';
import { runSecretRecoveryLoop } from '../src/tui/index.mjs';
import { createScriptedTuiIO } from '../src/tui/terminal.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEMO_SCRIPT = join(REPO_ROOT, 'scripts', 'demo-v030-sandbox.mjs');

const FAKE_OPENAI_KEY = 'sk-proj-test0000111122223333444455556666777788889999';
const FAKE_GITHUB_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzABCD';

function withIsolatedHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'agear-ai-test-'));
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  const secretsFile = join(xdgConfig, 'agear', 'secrets.env');
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const prev = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AGEAR_SECRETS_FILE: process.env.AGEAR_SECRETS_FILE,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  process.env.AGEAR_SECRETS_FILE = secretsFile;
  process.env.GIT_AUTHOR_NAME = 'Agear Test';
  process.env.GIT_AUTHOR_EMAIL = 'test@agear.local';
  process.env.GIT_COMMITTER_NAME = 'Agear Test';
  process.env.GIT_COMMITTER_EMAIL = 'test@agear.local';

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  };

  try {
    const out = fn({ root, home, xdgConfig, xdgState, secretsFile });
    if (out && typeof out.then === 'function') {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

test('detectLocalAiClis prioritizes active host marker (Tier 1) and persisted preferredCli', () => {
  const installed = new Set(['claude', 'codex', 'gemini']);
  const whichFn = (bin) => (installed.has(bin) ? `/usr/local/bin/${bin}` : null);

  // Active host CODEX_* sorts codex first when no preferredCli is saved.
  const activeCodex = detectLocalAiClis({
    env: { CODEX_SANDBOX: '1', PATH: '/usr/local/bin' },
    whichFn,
  });
  assert.deepEqual(activeCodex.map(c => c.id), ['codex', 'claude', 'gemini']);
  assert.equal(activeCodex[0].active, true);
  assert.equal(activeCodex[0].tier, 1);
  assert.equal(activeCodex[0].recommended, true);
  assert.equal(activeCodex[1].active, false);
  assert.equal(activeCodex[1].tier, 2);

  // Persisted preferredCli overrides active host ordering.
  const withPref = detectLocalAiClis({
    env: { CODEX_SANDBOX: '1', PATH: '/usr/local/bin' },
    whichFn,
    preferredCli: 'gemini',
  });
  assert.equal(withPref[0].id, 'gemini');
  assert.equal(withPref[0].preferred, true);
  assert.equal(withPref[1].id, 'codex');
  assert.equal(withPref[1].active, true);

  // Empty when no AI CLI is on PATH.
  assert.deepEqual(detectLocalAiClis({ env: { CLAUDECODE: '1' }, whichFn: () => null }), []);
});

test('buildAiCliInvocation wraps Windows .cmd shims safely without shell:true', () => {
  const inv = buildAiCliInvocation('codex', {
    platform: 'win32',
    binPath: 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\codex.cmd',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  });
  assert.equal(inv.isCmdShim, true);
  assert.equal(inv.options.windowsVerbatimArguments, true);
  assert.match(inv.command, /cmd\.exe$/iu);
  assert.ok(inv.args.includes('/d'));
  assert.ok(inv.args.some(a => a.includes('read-only')));
});

test('saveConfig / loadConfig persists optional aiAssist.preferredCli cleanly', () => {
  withIsolatedHome(({ xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    mkdirSync(repoPath, { recursive: true });
    saveConfig({
      repoPath,
      remote: 'origin',
      branch: 'main',
      syncMode: 'read-write',
      hosts: 'auto',
      projects: {},
      aiAssist: { preferredCli: 'Codex' },
    });
    const loaded = loadConfig();
    assert.deepEqual(loaded.aiAssist, { preferredCli: 'codex' });
  });
});

test('parseStructuredAiResponse supports raw JSON, single fenced block, and rejects invalid shapes', () => {
  const raw = parseStructuredAiResponse(
    JSON.stringify({ summary: 'Kept both notes.', mergedContent: 'hello\n' }),
    'conflict-merge',
  );
  assert.equal(raw.ok, true);
  assert.equal(raw.data.summary, 'Kept both notes.');
  assert.equal(raw.data.mergedContent, 'hello\n');

  const fenced = parseStructuredAiResponse(
    'Here is the merge:\n```json\n{"summary":"Merged","mergedContent":"ok\\n"}\n```\n',
    'conflict-merge',
  );
  assert.equal(fenced.ok, true);
  assert.equal(fenced.data.mergedContent, 'ok\n');

  const badJson = parseStructuredAiResponse('not json at all', 'conflict-merge');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'AI_INVALID_JSON');

  const missingField = parseStructuredAiResponse('{"summary":"only summary"}', 'conflict-merge');
  assert.equal(missingField.ok, false);
  assert.equal(missingField.code, 'AI_SCHEMA_INVALID');
});

test('invokeLocalAiCli handles success, non-zero exit, malformed JSON, and timeout cleanly', async () => {
  let seenStdin = '';
  const okRes = await invokeLocalAiCli('claude', '{"task":"conflict-merge"}', {
    schema: 'conflict-merge',
    runner: async ({ stdin }) => {
      seenStdin = stdin;
      return {
        status: 0,
        stdout: '{"summary":"Merged cleanly","mergedContent":"line1\\nline2\\n"}',
        stderr: '',
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(seenStdin, '{"task":"conflict-merge"}');
  assert.equal(okRes.data.mergedContent, 'line1\nline2\n');

  const exitErr = await invokeLocalAiCli('claude', 'prompt', {
    runner: async () => ({ status: 1, stdout: '', stderr: 'Not logged in' }),
  });
  assert.equal(exitErr.ok, false);
  assert.equal(exitErr.code, 'AI_NON_ZERO_EXIT');
  assert.match(exitErr.stderrSnippet, /Not logged in/);

  const timeoutErr = await invokeLocalAiCli('codex', 'prompt', {
    timeoutMs: 500,
    runner: async () => ({ status: null, stdout: '', stderr: '', timedOut: true }),
  });
  assert.equal(timeoutErr.ok, false);
  assert.equal(timeoutErr.code, 'AI_TIMEOUT');

  const badOut = await invokeLocalAiCli('gemini', 'prompt', {
    runner: async () => ({ status: 0, stdout: 'sorry I cannot help', stderr: '' }),
  });
  assert.equal(badOut.ok, false);
  assert.equal(badOut.code, 'AI_INVALID_JSON');
});

test('zero-egress secret redaction masks secrets, blocks leakage, validates output, and stores 0600 secrets.env', () => {
  withIsolatedHome(({ xdgState, secretsFile }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const skillDir = join(repoPath, 'skills', 'demo-api');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(repoPath, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }), 'utf8');

    const source = [
      `const openai = '${FAKE_OPENAI_KEY}';`,
      `const gh = '${FAKE_GITHUB_TOKEN}';`,
      'export { openai, gh };',
      '',
    ].join('\n');

    const redacted = redactSecretsToPlaceholders(source, 'skills/demo-api/run.mjs');
    assert.equal(redacted.ok, true);
    assert.ok(redacted.redactedText.includes('<SECRET_PLACEHOLDER_1>'));
    assert.ok(redacted.redactedText.includes('<SECRET_PLACEHOLDER_2>'));
    assert.equal(redacted.redactedText.includes(FAKE_OPENAI_KEY), false);
    assert.equal(redacted.redactedText.includes(FAKE_GITHUB_TOKEN), false);

    // Pre-send guard passes on clean redacted payload.
    assert.equal(
      assertZeroSecretEgress(redacted.redactedText, 'skills/demo-api/run.mjs', {
        knownSecretValues: redacted.knownSecretValues,
      }).ok,
      true,
    );

    // Pre-send guard ABORTS if any real secret literal sneaks in.
    const leaked = assertZeroSecretEgress(
      `${redacted.redactedText}\n// oops ${FAKE_OPENAI_KEY}`,
      'skills/demo-api/run.mjs',
      { knownSecretValues: redacted.knownSecretValues },
    );
    assert.equal(leaked.ok, false);
    assert.equal(leaked.code, 'SECRET_EGRESS_BLOCKED');

    // Post-response validation rejects leftover placeholders, residual secrets, and bad env var names.
    const badPlaceholder = validateRefactoredSecretOutput(
      {
        summary: 'oops',
        refactoredContent: 'const openai = "<SECRET_PLACEHOLDER_1>";',
        envVars: [
          { name: 'OPENAI_API_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' },
          { name: 'GITHUB_TOKEN', placeholder: '<SECRET_PLACEHOLDER_2>' },
        ],
      },
      'skills/demo-api/run.mjs',
      redacted.placeholderMap,
    );
    assert.equal(badPlaceholder.ok, false);

    const badEnvName = validateRefactoredSecretOutput(
      {
        summary: 'oops',
        refactoredContent: 'const openai = process.env.bad_name;\nconst gh = process.env.GH;\n',
        envVars: [
          { name: 'bad_name', placeholder: '<SECRET_PLACEHOLDER_1>' },
          { name: 'GH', placeholder: '<SECRET_PLACEHOLDER_2>' },
        ],
      },
      'skills/demo-api/run.mjs',
      redacted.placeholderMap,
    );
    assert.equal(badEnvName.ok, false);

    const validResult = {
      summary: 'Replaced hardcoded secrets with process.env reads.',
      refactoredContent: [
        'const openai = process.env.OPENAI_API_KEY;',
        'const gh = process.env.GITHUB_TOKEN;',
        'export { openai, gh };',
        '',
      ].join('\n'),
      envVars: [
        { name: 'OPENAI_API_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' },
        { name: 'GITHUB_TOKEN', placeholder: '<SECRET_PLACEHOLDER_2>' },
      ],
    };
    const validCheck = validateRefactoredSecretOutput(
      validResult,
      'skills/demo-api/run.mjs',
      redacted.placeholderMap,
    );
    assert.equal(validCheck.ok, true);

    const targetAbs = join(skillDir, 'run.mjs');
    const applied = applySecretRefactor({
      targetAbs,
      targetRel: 'skills/demo-api/run.mjs',
      repoPath,
      refactoredContent: validResult.refactoredContent,
      envVars: validResult.envVars,
      placeholderMap: redacted.placeholderMap,
      secretsFile,
    });
    assert.equal(applied.ok, true);
    assert.deepEqual(applied.storedKeys, ['OPENAI_API_KEY', 'GITHUB_TOKEN']);
    assert.equal(readFileSync(targetAbs, 'utf8'), validResult.refactoredContent);

    const envProfiles = JSON.parse(readFileSync(join(repoPath, 'env-profiles.json'), 'utf8'));
    assert.deepEqual(envProfiles.profiles['demo-api'].keys, ['OPENAI_API_KEY', 'GITHUB_TOKEN']);

    const secretsContent = readFileSync(secretsFile, 'utf8');
    assert.ok(secretsContent.includes(FAKE_OPENAI_KEY));
    assert.ok(secretsContent.includes(FAKE_GITHUB_TOKEN));
    if (process.platform !== 'win32') {
      const mode = statSync(secretsFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  });
});

test('validateAiMergedContent enforces 3 deterministic gates', () => {
  const clean = validateAiMergedContent(
    '---\nname: demo\ndescription: Clean skill\n---\n\n# Demo\n\nBody.\n',
    'skills/demo/SKILL.md',
  );
  assert.equal(clean.ok, true);
  assert.equal(clean.gates.length, 3);

  const withMarker = validateAiMergedContent(
    '---\nname: demo\ndescription: x\n---\n<<<<<<< HEAD\nlocal\n=======\nremote\n>>>>>>> main\n',
    'skills/demo/SKILL.md',
  );
  assert.equal(withMarker.ok, false);
  assert.equal(withMarker.gates[0].ok, false);

  const badFm = validateAiMergedContent('# No frontmatter here\n', 'skills/demo/SKILL.md');
  assert.equal(badFm.ok, false);
  assert.equal(badFm.gates[1].ok, false);

  const withSecret = validateAiMergedContent(
    `---\nname: demo\ndescription: x\n---\n\n${FAKE_OPENAI_KEY}\n`,
    'skills/demo/SKILL.md',
  );
  assert.equal(withSecret.ok, false);
  assert.equal(withSecret.gates[2].ok, false);
});

test('TUI git-hunk AI assist supports consent [N], consent [Y] + apply [Y], and [E] tweak', async () => {
  await withIsolatedHome(async ({ root, home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    writeFileSync(join(repoPath, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }), 'utf8');
    const notePath = join(repoPath, 'notes.md');
    writeFileSync(notePath, '# Notes\n\nBase line.\n', 'utf8');
    git(['add', '.'], repoPath);
    git(['commit', '-m', 'base'], repoPath);

    git(['checkout', '-b', 'remote'], repoPath);
    writeFileSync(notePath, '# Notes\n\nRemote line.\n', 'utf8');
    git(['commit', '-am', 'remote'], repoPath);

    git(['checkout', 'main'], repoPath);
    writeFileSync(notePath, '# Notes\n\nLocal line.\n', 'utf8');
    git(['commit', '-am', 'local'], repoPath);

    try {
      git(['merge', 'remote'], repoPath);
    } catch {
      // expected conflict
    }

    saveConfig({
      repoPath,
      remote: 'origin',
      branch: 'main',
      syncMode: 'read-write',
      hosts: 'auto',
      skillTargets: [join(home, '.agents', 'skills')],
      projects: {},
    });
    saveApplied({ version: 1, skills: {}, extensions: {}, projects: {}, mcp: {} });

    let invokeCalls = 0;
    const extraConflictActions = buildAiConflictAction({
      env: { CLAUDECODE: '1' },
      whichFn: (bin) => (bin === 'claude' ? '/usr/bin/claude' : null),
      invokeFn: async () => {
        invokeCalls += 1;
        return {
          ok: true,
          cli: 'claude',
          data: {
            summary: 'Combined local and remote lines.',
            mergedContent: 'Local line.\nRemote line.\n',
          },
        };
      },
      editFn: async (_io, text) => ({ ok: true, text: `${text}Tweaked by editor.\n` }),
    });

    // 1. Consent [N] does NOT call AI CLI or mutate file.
    const ioDecline = createScriptedTuiIO([
      'enter', // open conflict
      'a',     // trigger AI assist
      'escape', // decline consent (confirmAction defaultConfirm=false or esc)
      'escape', // back to conflicts list
      'escape', // exit resolver
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io: ioDecline, extraConflictActions });
    assert.equal(invokeCalls, 0);

    // 2. Consent [Y], tweak [E], then apply [Y] stages the tweaked merged content.
    const ioApply = createScriptedTuiIO([
      'enter', // open conflict
      'a',     // trigger AI assist
      'y',     // consent Yes
      'e',     // tweak in editor first
      'y',     // confirm & apply
      'escape', // exit resolver
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io: ioApply, extraConflictActions });
    assert.equal(invokeCalls, 1);
    const merged = readFileSync(notePath, 'utf8');
    assert.match(merged, /Local line\./);
    assert.match(merged, /Remote line\./);
    assert.match(merged, /Tweaked by editor\./);
    assert.equal(merged.includes('<<<<<<<'), false);
    assert.ok(root);
  });
});

test('TUI projection conflict AI assist persists merged content to BOTH repo and local disk before returning resolved', async () => {
  await withIsolatedHome(async ({ home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const repoSkillDir = join(repoPath, 'skills', 'proj-ai-demo');
    const localSkillRoot = join(home, '.agents', 'skills');
    const localSkillDir = join(localSkillRoot, 'proj-ai-demo');
    mkdirSync(repoSkillDir, { recursive: true });
    mkdirSync(localSkillDir, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    writeFileSync(join(repoPath, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }), 'utf8');

    writeFileSync(
      join(repoSkillDir, 'SKILL.md'),
      '---\nname: proj-ai-demo\ndescription: Repo version\n---\n\n# Demo\n\nRepo line.\n',
      'utf8',
    );
    writeFileSync(
      join(localSkillDir, 'SKILL.md'),
      '---\nname: proj-ai-demo\ndescription: Local version\n---\n\n# Demo\n\nLocal line.\n',
      'utf8',
    );

    saveConfig({
      repoPath,
      remote: 'origin',
      branch: 'main',
      syncMode: 'read-write',
      hosts: 'auto',
      skillTargets: [localSkillRoot],
      projects: {},
    });
    saveApplied({ version: 1, skills: {}, extensions: {}, projects: {}, mcp: {} });

    const conflictsBefore = collectConflicts(loadConfig(), loadApplied());
    assert.equal(conflictsBefore.length, 1);
    assert.equal(conflictsBefore[0].kind, 'skill-unmanaged');

    const mergedSkillMd = '---\nname: proj-ai-demo\ndescription: Merged version\n---\n\n# Demo\n\nLocal line.\nRepo line.\n';
    const extraConflictActions = buildAiConflictAction({
      env: { CLAUDECODE: '1' },
      whichFn: (bin) => (bin === 'claude' ? '/usr/bin/claude' : null),
      invokeFn: async () => ({
        ok: true,
        cli: 'claude',
        data: {
          summary: 'Merged both SKILL.md bodies.',
          mergedContent: mergedSkillMd,
        },
      }),
    });

    const io = createScriptedTuiIO([
      'enter',  // open projection conflict
      'a',      // ask AI
      'y',      // consent Yes
      'y',      // apply merged result
      'escape', // exit resolver
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io, extraConflictActions });

    // Both repo and local path must now contain the AI-merged content (and no conflict remains).
    assert.equal(readFileSync(join(repoSkillDir, 'SKILL.md'), 'utf8'), mergedSkillMd);
    assert.equal(readFileSync(join(localSkillDir, 'SKILL.md'), 'utf8'), mergedSkillMd);
    assert.equal(lstatSync(localSkillDir).isSymbolicLink() || existsSync(join(localSkillDir, 'SKILL.md')), true);
    assert.equal(collectConflicts(loadConfig(), loadApplied()).length, 0);
  });
});

test('TUI secret recovery AI assist enforces zero-egress stdin and applies refactored code + env + secrets.env', async () => {
  await withIsolatedHome(async ({ xdgState, secretsFile }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const skillDir = join(repoPath, 'skills', 'secret-demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(repoPath, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }), 'utf8');
    const scriptPath = join(skillDir, 'run.mjs');
    writeFileSync(scriptPath, `const token = '${FAKE_OPENAI_KEY}';\nconsole.log(token.length);\n`, 'utf8');

    let capturedPrompt = '';
    const extraSecretActions = buildAiSecretAction({
      env: { CLAUDECODE: '1' },
      whichFn: (bin) => (bin === 'claude' ? '/usr/bin/claude' : null),
      invokeFn: async (_cli, prompt) => {
        capturedPrompt = prompt;
        return {
          ok: true,
          cli: 'claude',
          data: {
            summary: 'Moved secret to process.env.OPENAI_API_KEY.',
            refactoredContent: 'const token = process.env.OPENAI_API_KEY;\nconsole.log(token.length);\n',
            envVars: [{ name: 'OPENAI_API_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' }],
          },
        };
      },
    });

    const findings = [{ file: 'skills/secret-demo/run.mjs', path: scriptPath, line: 1, rule: 'openai-key' }];

    // First decline consent -> zero calls, file untouched.
    const ioDecline = createScriptedTuiIO(['a', 'escape', 'escape'], { columns: 100, rows: 30 });
    const declined = await runSecretRecoveryLoop({
      io: ioDecline,
      repoPath,
      findings,
      envOpts: { secretsFile },
      extraSecretActions,
    });
    assert.equal(declined.resolved, false);
    assert.equal(capturedPrompt, '');
    assert.ok(readFileSync(scriptPath, 'utf8').includes(FAKE_OPENAI_KEY));

    // Then accept consent + apply -> ZERO chars of real secret sent over stdin.
    const ioApply = createScriptedTuiIO(['a', 'y', 'y'], { columns: 100, rows: 30 });
    const resolved = await runSecretRecoveryLoop({
      io: ioApply,
      repoPath,
      findings,
      envOpts: { secretsFile },
      extraSecretActions,
    });
    assert.equal(resolved.resolved, true);
    assert.ok(capturedPrompt.includes('<SECRET_PLACEHOLDER_1>'));
    assert.equal(capturedPrompt.includes(FAKE_OPENAI_KEY), false);
    assert.equal(readFileSync(scriptPath, 'utf8').includes(FAKE_OPENAI_KEY), false);
    assert.ok(readFileSync(scriptPath, 'utf8').includes('process.env.OPENAI_API_KEY'));
    assert.ok(readFileSync(secretsFile, 'utf8').includes(FAKE_OPENAI_KEY));
    const profiles = JSON.parse(readFileSync(join(repoPath, 'env-profiles.json'), 'utf8'));
    assert.deepEqual(profiles.profiles['secret-demo'].keys, ['OPENAI_API_KEY']);
  });
});

test('demo-v030-sandbox.mjs --setup-only builds all 4 isolated sandbox fixtures cleanly', () => {
  for (const scenario of ['first-run', 'dashboard', 'conflict', 'secret']) {
    const out = execFileSync(
      process.execPath,
      [DEMO_SCRIPT, scenario, '--mock-ai', '--setup-only'],
      { encoding: 'utf8' },
    );
    const info = JSON.parse(out.trim());
    assert.equal(info.scenario, scenario);
    assert.ok(existsSync(info.sandboxRoot));
    assert.ok(existsSync(info.home));
    rmSync(info.sandboxRoot, { recursive: true, force: true });
  }
});
