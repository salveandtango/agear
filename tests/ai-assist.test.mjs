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

    // 2. Consent [Y], tweak [E], then apply [Y] records the tweaked merge in memory until Finish.
    const ioApply = createScriptedTuiIO([
      'enter', // open conflict
      'a',     // trigger AI assist
      'y',     // consent Yes
      'e',     // tweak in editor first
      'y',     // confirm & apply (stored in memory)
      'down',  // move to Preview merged diff (__preview__)
      'enter', // open preview
      'escape', // close preview
      'escape', // exit resolver WITHOUT committing
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io: ioApply, extraConflictActions });
    assert.equal(invokeCalls, 1);
    const out = stripAnsi(ioApply.frames.join('\n'));
    assert.match(out, /Tweaked by editor\./);
    assert.match(out, /1\/1 staged/);
    // File on disk MUST remain untouched because user exited without committing (Delta P1-1).
    assert.equal(readFileSync(notePath, 'utf8').includes('<<<<<<<'), true);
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
    const secretFrames = ioApply.frames.join('\n');
    assert.match(secretFrames, /1 env mapped/);
    assert.doesNotMatch(secretFrames, /2 env mapped/);
    const previewFrame = ioApply.frames.find(f => f.includes('AI Secret Refactor Preview')) || '';
    assert.doesNotMatch(previewFrame, /^(?:│\s+)?(?:---|\+\+\+|@@)\s/mu, 'Diff headers must be stripped in AI Secret Refactor Preview');
    assert.match(previewFrame, /-\s*const token =/u, 'Removed line must be visible in AI Secret Refactor Preview');
    assert.match(previewFrame, /\+\s*const token = process\.env\.OPENAI_API_KEY/u, 'Added line must be visible in AI Secret Refactor Preview');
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

import { defaultSpawnRunner } from '../src/core/ai-cli.mjs';
import { runConfig } from '../src/commands/config.mjs';
import { inspectMcp } from '../src/hosts/mcp.mjs';
import { setupSandbox } from '../scripts/demo-v030-sandbox.mjs';

test('P0-1: rejects complete & truncated PEM keys, throws on newline secret, masks compound/URL/comment repeats', () => {
  const fullPem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n';
  const pemRes = redactSecretsToPlaceholders(fullPem, 'skills/demo/key.txt');
  assert.equal(pemRes.ok, false);
  assert.equal(pemRes.code, 'PRIVATE_KEY_MANUAL_REQUIRED');

  const truncPem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n';
  const truncRes = redactSecretsToPlaceholders(truncPem, 'skills/demo/key.txt');
  assert.equal(truncRes.ok, false);
  assert.equal(truncRes.code, 'PRIVATE_KEY_MANUAL_REQUIRED');

  // Compound prefix secret, URL credential with embedded token, and repeated secret in comment
  const compoundVal = `my-prefix-${FAKE_OPENAI_KEY}`;
  const urlCreds = `realuser:prefix_${FAKE_GITHUB_TOKEN}`;
  const compoundSource = [
    `const api_key = "${compoundVal}";`,
    `// fallback comment: ${compoundVal}`,
    `const url = "https://${urlCreds}@api.example.invalid/v1";`,
    '',
  ].join('\n');
  const redacted = redactSecretsToPlaceholders(compoundSource, 'skills/demo/client.mjs');
  assert.equal(redacted.ok, true);
  assert.equal(redacted.redactedText.includes('my-prefix-'), false);
  assert.equal(redacted.redactedText.includes(FAKE_OPENAI_KEY), false);
  assert.equal(redacted.redactedText.includes('realuser:prefix_'), false);
  assert.equal(redacted.redactedText.includes(FAKE_GITHUB_TOKEN), false);
  // Repeated comment occurrence uses the same placeholder as line 1
  const ph1 = redacted.placeholders[0].placeholder;
  assert.equal(redacted.redactedText.split(ph1).length - 1, 2);
  assert.equal(redacted.placeholderMap.get(ph1).value, compoundVal);

  // applySecretRefactor refuses newline secret WITHOUT modifying targetAbs
  withIsolatedHome(({ xdgState, secretsFile }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const targetAbs = join(repoPath, 'skills', 'demo', 'run.mjs');
    mkdirSync(dirname(targetAbs), { recursive: true });
    writeFileSync(targetAbs, 'ORIGINAL_CONTENT', 'utf8');
    assert.throws(() => {
      applySecretRefactor({
        targetAbs,
        targetRel: 'skills/demo/run.mjs',
        repoPath,
        refactoredContent: 'NEW_CONTENT',
        envVars: [{ name: 'MY_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' }],
        placeholderMap: new Map([['<SECRET_PLACEHOLDER_1>', { value: 'line1\nline2', rule: 'private-key', line: 1 }]]),
        secretsFile,
      });
    }, /newline or NUL/i);
    assert.equal(readFileSync(targetAbs, 'utf8'), 'ORIGINAL_CONTENT');
  });
});

test('P0-2 & P2-1: verifies read-only CLI args for codex/pi/opencode, isolated temp cwd, and timeout cleanup', async () => {
  const codexInv = buildAiCliInvocation('codex', { platform: 'linux', binPath: '/usr/bin/codex' });
  assert.deepEqual(codexInv.args, ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-']);

  const piInv = buildAiCliInvocation('pi', { platform: 'linux', binPath: '/usr/bin/pi' });
  assert.deepEqual(piInv.args, ['-p', '--no-tools', '--no-session', '--no-context-files', '--no-skills', '--no-extensions']);

  const ocInv = buildAiCliInvocation('opencode', { platform: 'linux', binPath: '/usr/bin/opencode' });
  assert.deepEqual(ocInv.args, ['run', '--archived']);

  // Verify defaultSpawnRunner uses a fresh empty temp cwd and deletes it on exit
  const cwdRes = await defaultSpawnRunner({
    command: process.execPath,
    args: ['-e', 'const fs = require("node:fs"); console.log(JSON.stringify({ cwd: process.cwd(), files: fs.readdirSync(process.cwd()) }));'],
    timeoutMs: 5000,
  });
  assert.equal(cwdRes.status, 0);
  const info = JSON.parse(cwdRes.stdout.trim());
  assert.deepEqual(info.files, []);
  assert.equal(existsSync(info.cwd), false);

  // Verify timeout terminates cleanly
  const timeoutRes = await defaultSpawnRunner({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 10000);'],
    timeoutMs: 120,
  });
  assert.equal(timeoutRes.timedOut, true);
});

test('P0-3: dashboard sandbox produces 3 valid MCP templates, strips AGEAR_*, and sets XDG_DATA_HOME', () => {
  const prevMcp = process.env.AGEAR_CLAUDE_MCP_CONFIG;
  process.env.AGEAR_CLAUDE_MCP_CONFIG = '/tmp/host-should-be-stripped.json';
  let sandbox;
  try {
    sandbox = setupSandbox('dashboard', { withMockAi: true });
    assert.equal(sandbox.env.AGEAR_CLAUDE_MCP_CONFIG, undefined);
    assert.ok(sandbox.env.XDG_DATA_HOME.startsWith(sandbox.home));
    const report = inspectMcp(sandbox.repoDir, { version: 1, mcp: {} }, { env: sandbox.env });
    assert.equal(report.servers.length, 3);
    assert.equal(report.invalidTemplates.length, 0);
  } finally {
    if (prevMcp === undefined) delete process.env.AGEAR_CLAUDE_MCP_CONFIG;
    else process.env.AGEAR_CLAUDE_MCP_CONFIG = prevMcp;
    if (sandbox?.sandboxRoot) rmSync(sandbox.sandboxRoot, { recursive: true, force: true });
  }
});

test('P1-1: validateAiMergedContent uses fullTextForFrontmatter for SKILL.md hunks containing --- dividers', () => {
  const hunkFragment = '## Section\n\n---\n\nDivider text.\n';
  const fullReassembled = `---\nname: divider-demo\ndescription: Valid frontmatter\n---\n\n${hunkFragment}`;
  const res = validateAiMergedContent(hunkFragment, 'skills/divider-demo/SKILL.md', null, {
    checkFrontmatter: true,
    fullTextForFrontmatter: fullReassembled,
  });
  assert.equal(res.ok, true);
  assert.equal(res.gates[1].ok, true);
});

test('P1-2: parseStructuredAiResponse handles ANSI codes, prose preamble, and nested triple-backticks', () => {
  const nestedContent = '# Demo\n\n```sh\necho hi\n```\n';
  const noisy = `\u001b[32mSure! Here is your result:\u001b[0m\n${JSON.stringify({
    summary: 'Merged fenced snippet cleanly.',
    mergedContent: nestedContent,
  })}\nHope that helps!`;
  const parsed = parseStructuredAiResponse(noisy, 'conflict-merge');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.mergedContent, nestedContent);
});

test('P1-4: projection pre-checks non-SKILL.md divergence & applySecretRefactor isolates global scope and rolls back', async () => {
  await withIsolatedHome(async ({ home, xdgState, secretsFile }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const repoSkillDir = join(repoPath, 'skills', 'multi-demo');
    const localSkillRoot = join(home, '.agents', 'skills');
    const localSkillDir = join(localSkillRoot, 'multi-demo');
    mkdirSync(repoSkillDir, { recursive: true });
    mkdirSync(localSkillDir, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    writeFileSync(join(repoPath, 'sync.json'), JSON.stringify({ version: 2, allowSecrets: [] }), 'utf8');
    writeFileSync(join(repoSkillDir, 'SKILL.md'), '---\nname: multi-demo\ndescription: r\n---\n\nRepo.\n', 'utf8');
    writeFileSync(join(repoSkillDir, 'helper.mjs'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(localSkillDir, 'SKILL.md'), '---\nname: multi-demo\ndescription: l\n---\n\nLocal.\n', 'utf8');
    writeFileSync(join(localSkillDir, 'helper.mjs'), 'export const v = 2;\n', 'utf8');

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

    let called = 0;
    const actions = buildAiConflictAction({
      env: { CLAUDECODE: '1' },
      whichFn: (bin) => (bin === 'claude' ? '/usr/bin/claude' : null),
      invokeFn: async () => {
        called += 1;
        return { ok: true, cli: 'claude', data: { summary: 'x', mergedContent: 'y' } };
      },
    });
    const io = createScriptedTuiIO(['enter', 'a', 'escape', 'escape'], { columns: 100, rows: 30 });
    await runConflictResolver({ io, extraConflictActions: actions });
    assert.equal(called, 0);

    // Explicit global skills/<id>/ must NOT write into projects/P1/skills/<id> env-profiles.json
    const projSkillDir = join(repoPath, 'projects', 'P1', 'skills', 'shared-id');
    mkdirSync(projSkillDir, { recursive: true });
    writeFileSync(join(projSkillDir, 'SKILL.md'), '---\nname: shared-id\ndescription: p\n---\n', 'utf8');
    const globalScript = join(repoPath, 'skills', 'shared-id', 'run.mjs');
    mkdirSync(dirname(globalScript), { recursive: true });
    writeFileSync(globalScript, `const k = '${FAKE_OPENAI_KEY}';\n`, 'utf8');
    applySecretRefactor({
      targetAbs: globalScript,
      targetRel: 'skills/shared-id/run.mjs',
      repoPath,
      refactoredContent: 'const k = process.env.OPENAI_API_KEY;\n',
      envVars: [{ name: 'OPENAI_API_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' }],
      placeholderMap: new Map([['<SECRET_PLACEHOLDER_1>', { value: FAKE_OPENAI_KEY, rule: 'openai-key', line: 1 }]]),
      secretsFile,
    });
    assert.equal(existsSync(join(repoPath, 'projects', 'P1', 'env-profiles.json')), false);
    const rootProfiles = JSON.parse(readFileSync(join(repoPath, 'env-profiles.json'), 'utf8'));
    assert.deepEqual(rootProfiles.profiles['shared-id'].keys, ['OPENAI_API_KEY']);

    // Corrupt env-profiles.json must abort BEFORE modifying targetAbs
    writeFileSync(join(repoPath, 'env-profiles.json'), '{not-valid-json', 'utf8');
    writeFileSync(globalScript, 'KEEP_ME', 'utf8');
    assert.throws(() => {
      applySecretRefactor({
        targetAbs: globalScript,
        targetRel: 'skills/shared-id/run.mjs',
        repoPath,
        refactoredContent: 'OVERWRITE_ME',
        envVars: [{ name: 'OPENAI_API_KEY', placeholder: '<SECRET_PLACEHOLDER_1>' }],
        placeholderMap: new Map([['<SECRET_PLACEHOLDER_1>', { value: FAKE_OPENAI_KEY, rule: 'openai-key', line: 1 }]]),
        secretsFile,
      });
    });
    assert.equal(readFileSync(globalScript, 'utf8'), 'KEEP_ME');
  });
});

test('P2-2: preferredCli config command and multi-CLI label behavior', async () => {
  await withIsolatedHome(async ({ xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    mkdirSync(repoPath, { recursive: true });
    saveConfig({ repoPath, remote: 'origin', branch: 'main', syncMode: 'read-write', hosts: 'auto', projects: {} });

    const setRes = await runConfig(['set', 'preferredCli', 'codex'], { json: true });
    assert.equal(JSON.parse(setRes.text).value, 'codex');
    assert.equal(loadConfig().aiAssist.preferredCli, 'codex');

    const getRes = await runConfig(['get', 'preferredCli'], { json: true });
    assert.equal(JSON.parse(getRes.text).value, 'codex');

    const multiUnconfigured = buildAiConflictAction({
      env: {},
      whichFn: (bin) => (bin === 'claude' || bin === 'codex' ? `/usr/bin/${bin}` : null),
    });
    assert.match(multiUnconfigured[0].label, /Ask local AI CLI to assist/);

    const multiPreferred = buildAiConflictAction({
      env: {},
      whichFn: (bin) => (bin === 'claude' || bin === 'codex' ? `/usr/bin/${bin}` : null),
      preferredCli: 'codex',
    });
    assert.match(multiPreferred[0].label, /Ask Codex to assist/);

    await runConfig(['set', 'preferredCli', 'auto'], { json: true });
    assert.equal(loadConfig().aiAssist, undefined);
  });
});

import { buildDashboardMenuItems } from '../src/tui/dashboard.mjs';
import { runInteractiveDoctor } from '../src/tui/index.mjs';
import { textPrompt } from '../src/tui/terminal.mjs';
import { stripAnsi } from '../src/core/ui.mjs';

test('Owner Fix 1: textPrompt places cursor at column 0 right after › and shows Example hint below', async () => {
  const io = createScriptedTuiIO(['escape'], { columns: 100, rows: 24 });
  const res = await textPrompt({
    title: 'Step 1/2 — Sync Repository',
    promptLabel: 'Git repo (owner/repo or URL):',
    placeholder: 'you/agent-skills (blank = local-only)',
    allowEmpty: true,
    io,
  });
  assert.equal(res.cancelled, true);
  const frame = stripAnsi(io.frames[0]);
  // Cursor sits immediately after `› `, NOT after the placeholder text.
  assert.match(frame, /› ▏/u);
  assert.doesNotMatch(frame, /local-only\)▏/u);
  assert.match(frame, /Example: you\/agent-skills/u);
});

test('Owner Fix 2 & 6: runInteractiveDoctor renders 1 row per check and Esc pops 1 level back from sub-view', async () => {
  await withIsolatedHome(async () => {
    const io = createScriptedTuiIO([
      'enter',  // enter first check detail sub-view
      'escape', // Esc returns to Doctor summary (1 level)
      'escape', // Esc exits Doctor summary back to caller (1 level)
    ], { columns: 100, rows: 24 });
    const res = await runInteractiveDoctor({ io, noFetch: true, backLabel: 'Back to dashboard' });
    assert.equal(res.quit, false);
    const out = stripAnsi(io.frames.join('\n'));
    assert.match(out, /Diagnostics \(doctor · read-only\)/);
    assert.match(out, /Back to Doctor summary/);
  });
});

test('Owner Fix 4: projection Keep local / Use repo requires inline confirm and Esc leaves disk untouched', async () => {
  await withIsolatedHome(async ({ home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const repoSkillDir = join(repoPath, 'skills', 'esc-guard');
    const localSkillRoot = join(home, '.agents', 'skills');
    const localSkillDir = join(localSkillRoot, 'esc-guard');
    mkdirSync(repoSkillDir, { recursive: true });
    mkdirSync(localSkillDir, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    const repoOriginal = '---\nname: esc-guard\ndescription: Repo original\n---\n\nRepo.\n';
    const localOriginal = '---\nname: esc-guard\ndescription: Local original\n---\n\nLocal.\n';
    writeFileSync(join(repoSkillDir, 'SKILL.md'), repoOriginal, 'utf8');
    writeFileSync(join(localSkillDir, 'SKILL.md'), localOriginal, 'utf8');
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

    const io = createScriptedTuiIO([
      'enter',  // open projection conflict
      '1',      // select Keep local
      'escape', // cancel inline confirmation (MUST NOT write!)
      '2',      // select Use repo
      'n',      // decline inline confirmation (MUST NOT write!)
      'escape', // back to conflict list
      'escape', // exit resolver
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io });
    assert.equal(readFileSync(join(repoSkillDir, 'SKILL.md'), 'utf8'), repoOriginal);
    assert.equal(readFileSync(join(localSkillDir, 'SKILL.md'), 'utf8'), localOriginal);
    assert.equal(collectConflicts(loadConfig(), loadApplied()).length, 1);
  });
});

test('Owner Fix 5 & 7: compact Home has <= 10 rows, no duplicate Attention for local changes, Settings › sub-menu', () => {
  const baseState = {
    initialized: true,
    cfg: { syncMode: 'read-write' },
    merging: false,
    totalConflicts: 0,
    localUnits: ['skills/a/SKILL.md'],
    hasPendingSync: true,
    hasPendingApply: false,
    hasAdoptOrLegacy: false,
    onboarding: { unenabledTargets: [], unboundProjects: [], missingEnvProfiles: [] },
    danglingEnvProfiles: [],
    audit: { invalidEntries: [] },
    counts: {
      totalSkills: 2,
      syncedSkills: 2,
      totalProjectSkills: 1,
      boundProjects: 1,
      projectLocalModified: 0,
      locallyDeleted: 0,
      adoptNew: 0,
      upstreamUpdates: 0,
      projectUntrackedSkills: 0,
      mcpServers: 3,
      mcpMissingEnv: 1,
      mcpConflicts: 0,
      mcpPending: 0,
      danglingEnvProfiles: 0,
      hostCount: 3,
    },
  };
  const items = buildDashboardMenuItems(baseState);
  const realItems = items.filter(i => !i.spacer && !i.separator);
  assert.ok(realItems.length <= 10, `Expected <= 10 Home items for 0-scroll 24-row terminal, got ${realItems.length}`);
  const values = realItems.map(i => i.value);
  assert.equal(values.includes('diff'), false);
  assert.equal(values.includes('ai-tools'), false);
  assert.equal(values.includes('self-update'), false);
  assert.ok(values.includes('settings'));
  assert.equal(values.filter(v => v === 'sync').length, 1, 'Ordinary local changes must not duplicate Sync row');
  const syncItem = items.find(i => i.value === 'sync');
  assert.match(syncItem.badge || '', /1 local/u);
});

import { EventEmitter } from 'node:events';
import { splitDoctorDetailItems, runTui } from '../src/tui/index.mjs';
import { renderDashboardHeader } from '../src/tui/dashboard.mjs';
import { runSkillBrowser } from '../src/tui/browser.mjs';
import { createTuiIO, selectMenu } from '../src/tui/terminal.mjs';

test('Delta P1-1: git merge resolution is deferred in memory so Esc before Commit leaves file & index untouched', async () => {
  await withIsolatedHome(async ({ home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    const notePath = join(repoPath, 'notes.md');
    writeFileSync(notePath, '# Notes\n\nBase.\n', 'utf8');
    git(['add', '.'], repoPath);
    git(['commit', '-m', 'base'], repoPath);
    git(['checkout', '-b', 'remote'], repoPath);
    writeFileSync(notePath, '# Notes\n\nRemote.\n', 'utf8');
    git(['commit', '-am', 'remote'], repoPath);
    git(['checkout', 'main'], repoPath);
    writeFileSync(notePath, '# Notes\n\nLocal.\n', 'utf8');
    git(['commit', '-am', 'local'], repoPath);
    try { git(['merge', 'remote'], repoPath); } catch { /* expected */ }

    const conflictedBefore = readFileSync(notePath, 'utf8');
    const unmergedBefore = git(['diff', '--name-only', '--diff-filter=U'], repoPath).trim();
    assert.equal(unmergedBefore, 'notes.md');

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

    const io = createScriptedTuiIO([
      'enter',  // open notes.md
      '1',      // Keep local (in memory only!)
      'escape', // leave resolver WITHOUT committing
    ], { columns: 100, rows: 30 });
    await runConflictResolver({ io });

    assert.equal(readFileSync(notePath, 'utf8'), conflictedBefore);
    assert.equal(git(['diff', '--name-only', '--diff-filter=U'], repoPath).trim(), 'notes.md');
  });
});

test('Delta P1-2: 10-item Home dashboard fits completely inside 80x24 with zero more-below truncation', async () => {
  const conflictState = {
    initialized: true,
    cfg: { syncMode: 'read-write', repoPath: '/tmp/demo' },
    remoteUrl: 'https://github.com/acme/skills.git',
    branch: 'main',
    merging: true,
    conflicts: ['skills/a/SKILL.md'],
    totalConflicts: 1,
    localUnits: ['skills/b/SKILL.md'],
    hasPendingSync: true,
    hasPendingApply: false,
    hasAdoptOrLegacy: false,
    onboarding: { unenabledTargets: [], unboundProjects: [], missingEnvProfiles: [] },
    danglingEnvProfiles: [],
    audit: { invalidEntries: [] },
    counts: {
      totalSkills: 2,
      syncedSkills: 2,
      totalProjectSkills: 1,
      boundProjects: 1,
      projectLocalModified: 0,
      locallyDeleted: 0,
      adoptNew: 0,
      upstreamUpdates: 0,
      projectUntrackedSkills: 0,
      mcpServers: 3,
      mcpMissingEnv: 1,
      mcpConflicts: 0,
      mcpPending: 0,
      danglingEnvProfiles: 0,
      hostCount: 3,
      estimatedTokens: 120,
    },
  };
  const headerLines = renderDashboardHeader(conflictState, '0.2.1', { columns: 80, rows: 24 });
  const items = buildDashboardMenuItems(conflictState);
  assert.equal(items.filter(i => !i.spacer && !i.separator).length, 10);

  const io = createScriptedTuiIO(['escape'], { columns: 80, rows: 24 });
  await selectMenu({
    headerLines,
    items,
    footerHint: '↑/↓ Move · Enter Select · Esc Exit',
    io,
  });
  const frame = stripAnsi(io.frames[0]);
  assert.match(frame, /Resolve 1 merge conflict/);
  assert.match(frame, /Settings ›/);
  assert.match(frame, /Exit/);
  assert.doesNotMatch(frame, /↓ \d+ more below/);
});

test('Delta P1-3: splitDoctorDetailItems preserves parenthesized commas', () => {
  assert.deepEqual(
    splitDoctorDetailItems('Git ok (offline check, --no-fetch), Node ok'),
    ['Git ok (offline check, --no-fetch)', 'Node ok'],
  );
  assert.deepEqual(
    splitDoctorDetailItems('Single item (a, b)'),
    [],
  );
});

test('Delta P1-4: Settings Esc chain returns to Settings, rapid double ESC coalesces, and Skills [a] navigates to add', async () => {
  // 1. Rapid double \x1b\x1b chunk emits a single escape key.
  const stdin = new EventEmitter();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = () => {};
  stdin.resume = () => {};
  stdin.pause = () => {};
  const stdout = { isTTY: true, columns: 80, rows: 24, write: () => {} };
  const rawIo = createTuiIO({ stdin, stdout });
  rawIo.enterRaw();
  const received = [];
  const p = rawIo.readKey().then(k => received.push(k));
  stdin.emit('data', '\x1b\x1b');
  await p;
  await new Promise(r => setTimeout(r, 60));
  rawIo.exitRaw();
  assert.equal(received.length, 1);
  assert.equal(received[0].name, 'escape');

  // 2. Skills Browser normal mode pressing `a` returns navigateTo: 'add' (does NOT mark all).
  await withIsolatedHome(async ({ home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const skillDir = join(repoPath, 'skills', 'alpha');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: alpha\ndescription: A\n---\n', 'utf8');
    git(['init', '-b', 'main'], repoPath);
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

    const browserIo = createScriptedTuiIO(['a'], { columns: 100, rows: 28 });
    const browseRes = await runSkillBrowser({ io: browserIo });
    assert.equal(browseRes.navigateTo, 'add');

    // 3. Settings › -> AI tools -> Esc returns to Settings ›; Shell completion -> Esc returns to Settings ›.
    const tuiIo = createScriptedTuiIO([
      'down', 'down', 'down', 'down', 'down', 'down', 'down', 'enter', // Settings › (index 7)
      'enter',  // AI tools (index 0)
      'escape', // cancel AI tools -> MUST land back on Settings ›
      'down', 'down', 'enter', // Shell completion (index 2 inside Settings)
      'escape', // close completion viewer -> MUST land back on Settings ›
      'escape', // exit Settings › -> Home
      'escape', // exit Home
    ], { columns: 100, rows: 30 });
    await runTui({ io: tuiIo, checkGhAuth: false, updateCheck: { skip: true } });
    const allOut = stripAnsi(tuiIo.frames.join('\n'));
    assert.match(allOut, /Shell Completion Setup/);
    assert.match(allOut, /Back to settings/);
  });
});

test('Fiky fix 1: secret --mock-ai strips enclosing quotes so refactored output passes validation with 0 findings', () => {
  const sandbox = setupSandbox('secret', { withMockAi: true });
  try {
    const scriptPath = join(sandbox.repoDir, 'skills', 'demo-api', 'run.mjs');
    const rawText = readFileSync(scriptPath, 'utf8');
    const redacted = redactSecretsToPlaceholders(rawText, 'skills/demo-api/run.mjs');
    assert.equal(redacted.ok, true);

    const payload = JSON.stringify({
      task: 'secret-refactor',
      file: {
        filePath: 'skills/demo-api/run.mjs',
        redactedContent: redacted.redactedText,
        placeholders: redacted.placeholders,
      },
    });
    const mockScript = join(sandbox.sandboxRoot, 'mock-bin', 'mock-claude-impl.mjs');
    const out = execFileSync(process.execPath, [mockScript], {
      input: payload,
      encoding: 'utf8',
      env: sandbox.env,
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.refactoredContent.includes("'process.env.OPENAI_API_KEY'"), false);
    assert.ok(parsed.refactoredContent.includes('process.env.OPENAI_API_KEY'));
    const validation = validateRefactoredSecretOutput(parsed, 'skills/demo-api/run.mjs', redacted.placeholderMap);
    assert.equal(validation.ok, true);
    assert.equal(validation.gates.find(g => g.name === 'Zero secret findings')?.ok, true);
  } finally {
    rmSync(sandbox.sandboxRoot, { recursive: true, force: true });
  }
});

test('Fiky fix 2: SKILL.md body hunk runs frontmatter gate and reports PASS (not N/A)', async () => {
  await withIsolatedHome(async ({ home, xdgState }) => {
    const repoPath = join(xdgState, 'agear', 'repo');
    const skillPath = join(repoPath, 'skills', 'body-hunk', 'SKILL.md');
    mkdirSync(dirname(skillPath), { recursive: true });
    git(['init', '-b', 'main'], repoPath);
    const fm = '---\nname: body-hunk\ndescription: Body hunk test\n---\n\n';
    writeFileSync(skillPath, `${fm}# Body\n\nBase text.\n`, 'utf8');
    git(['add', '.'], repoPath);
    git(['commit', '-m', 'base'], repoPath);
    git(['checkout', '-b', 'remote'], repoPath);
    writeFileSync(skillPath, `${fm}# Body\n\nRemote text.\n`, 'utf8');
    git(['commit', '-am', 'remote'], repoPath);
    git(['checkout', 'main'], repoPath);
    writeFileSync(skillPath, `${fm}# Body\n\nLocal text.\n`, 'utf8');
    git(['commit', '-am', 'local'], repoPath);
    try { git(['merge', 'remote'], repoPath); } catch { /* expected */ }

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

    const extraConflictActions = buildAiConflictAction({
      env: { CLAUDECODE: '1' },
      whichFn: (bin) => (bin === 'claude' ? '/usr/bin/claude' : null),
      invokeFn: async () => ({
        ok: true,
        cli: 'claude',
        data: { summary: 'Merged body.', mergedContent: 'Local text.\nRemote text.\n' },
      }),
    });
    const io = createScriptedTuiIO(['enter', 'a', 'y', 'n', 'escape', 'escape'], { columns: 100, rows: 30 });
    await runConflictResolver({ io, extraConflictActions });
    const out = stripAnsi(io.frames.join('\n'));
    assert.match(out, /Checks passed · no secrets · no placeholders/);
    assert.doesNotMatch(out, /N\/A \(not a SKILL\.md file\)/);
  });
});
