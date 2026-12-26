import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runGit } from '../src/core/git.mjs';
import { buildGitChildEnv, isGitAuthError, mergeRefAsync } from '../src/core/git.mjs';
import { scanBufferForSecrets, createSecretBlockError } from '../src/core/safety.mjs';
import { resolveHostBinPath } from '../src/hosts/common.mjs';

test('P0-1: unrelated histories fallback in mergeRefAsync', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agear-test-'));
  try {
    // Create two separate repos
    const repoA = join(baseDir, 'a');
    const repoB = join(baseDir, 'b');
    mkdirSync(repoA);
    mkdirSync(repoB);

    // Init both repos with proper identity and branch name
    runGit(['init', '-b', 'main'], { cwd: repoA });
    runGit(['config', 'user.name', 'Test'], { cwd: repoA });
    runGit(['config', 'user.email', 'test@example.com'], { cwd: repoA });

    runGit(['init', '-b', 'main'], { cwd: repoB });
    runGit(['config', 'user.name', 'Test'], { cwd: repoB });
    runGit(['config', 'user.email', 'test@example.com'], { cwd: repoB });

    // Add commits to both
    writeFileSync(join(repoA, 'file-a.txt'), 'a');
    runGit(['add', '.'], { cwd: repoA });
    runGit(['commit', '-m', 'a'], { cwd: repoA });

    writeFileSync(join(repoB, 'file-b.txt'), 'b');
    runGit(['add', '.'], { cwd: repoB });
    runGit(['commit', '-m', 'b'], { cwd: repoB });

    // Add repoB as remote of repoA and fetch
    runGit(['remote', 'add', 'origin', repoB], { cwd: repoA });
    runGit(['fetch', 'origin'], { cwd: repoA });

    // Now try to merge unrelated histories
    const result = await mergeRefAsync(repoA, 'origin/main');

    // Should succeed with --allow-unrelated-histories fallback
    assert.equal(result.ok, true);
    // Both files should exist
    assert.ok(result.output.includes('file-a.txt') || result.output.includes('file-b.txt'));
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P0-2: GCM_INTERACTIVE=never in buildGitChildEnv', t => {
  const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
  const prevGcm = process.env.GCM_INTERACTIVE;
  delete process.env.GIT_TERMINAL_PROMPT;
  delete process.env.GCM_INTERACTIVE;
  t.after(() => {
    if (prevPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
    else process.env.GIT_TERMINAL_PROMPT = prevPrompt;
    if (prevGcm === undefined) delete process.env.GCM_INTERACTIVE;
    else process.env.GCM_INTERACTIVE = prevGcm;
  });

  const env = buildGitChildEnv({});
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.GCM_INTERACTIVE, 'never');

  // Should respect external override
  const env2 = buildGitChildEnv({ GCM_INTERACTIVE: 'always' });
  assert.equal(env2.GCM_INTERACTIVE, 'always');
});

test('P0-2: 401 auth error detection', () => {
  assert.equal(isGitAuthError('Authentication failed'), true);
  assert.equal(isGitAuthError('could not read Username'), true);
  assert.equal(isGitAuthError('terminal prompts disabled'), true);
  assert.equal(isGitAuthError('returned error: 401'), true);
  assert.equal(isGitAuthError('Logon failed'), true);
  assert.equal(isGitAuthError('some other error'), false);
});

test('P1-1: AI prompt includes false positive check', () => {
  const findings = [{ file: 'test.md', line: 1, rule: 'private-key' }];
  const error = createSecretBlockError(findings, { repoDir: '/tmp' });
  const message = error.message;

  assert.match(message, /agear:allow-secret/);
  assert.match(message, /agear env add/);
  assert.match(message, /without echoing secret values/);
  assert.match(message, /agear env setup/);
});

test('P1-2: markdown inline example not blocked', () => {
  const mdContent = `
# Documentation

| Private keys | \`-----BEGIN PRIVATE KEY-----\` |

Some text here.
`;
  const findings = scanBufferForSecrets('doc.md', Buffer.from(mdContent));
  assert.equal(findings.length, 0, 'Markdown inline example should not be blocked');
});

test('P1-2: real PEM key in markdown still blocked', () => {
  const mdContent = `
# Documentation

\`\`\`
-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...
-----END PRIVATE KEY-----
\`\`\`
`;
  const findings = scanBufferForSecrets('doc.md', Buffer.from(mdContent));
  assert.equal(findings.length > 0, true, 'Real PEM key should be blocked');
});

test('P1-2: truncated PEM (no END) in markdown still blocked', () => {
  const mdContent = `
# Documentation

-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...
`;
  const findings = scanBufferForSecrets('doc.md', Buffer.from(mdContent));
  assert.equal(findings.length > 0, true, 'Truncated PEM should be blocked');
});

test('P1-2: private key in .pem file still blocked', () => {
  const pemContent = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...
-----END PRIVATE KEY-----`;
  const findings = scanBufferForSecrets('key.pem', Buffer.from(pemContent));
  assert.equal(findings.length > 0, true, 'PEM file should be blocked');
});

test('P0-3: resolveHostBinPath handles Windows shims with correct order', () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'agear-test-'));
  try {
    const binDir = join(baseDir, 'bin');
    mkdirSync(binDir);

    // Create both codex (no extension) and codex.cmd
    writeFileSync(join(binDir, 'codex'), '#!/bin/bash\necho codex');
    writeFileSync(join(binDir, 'codex.cmd'), '@echo off\necho codex');

    const env = { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    const resolved = resolveHostBinPath('codex', { env, platform: 'win32' });

    // Should return codex.cmd (or .exe if present), not the no-extension file
    const resolvedLower = resolved.toLowerCase();
    assert.ok(resolvedLower.endsWith('.cmd') || resolvedLower.endsWith('.exe'), `Expected .cmd or .exe, got: ${resolved}`);
    assert.ok(!resolvedLower.endsWith('codex'), `Expected extension, got bare name: ${resolved}`);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('P2-1: SECRET_DETECTED exit code is 3', () => {
  const cliPath = join(process.cwd(), 'bin', 'agear.mjs');
  const repoDir = mkdtempSync(join(tmpdir(), 'agear-test-'));
  try {
    // Initialize a minimal git repo with a secret
    runGit(['init', '-b', 'main'], { cwd: repoDir });
    runGit(['config', 'user.name', 'Test'], { cwd: repoDir });
    runGit(['config', 'user.email', 'test@example.com'], { cwd: repoDir });

    mkdirSync(join(repoDir, 'skills', 'test-skill'), { recursive: true });
    writeFileSync(join(repoDir, 'skills', 'test-skill', 'SKILL.md'), `
# Test Skill

api_key = "sk-1234567890abcdefghijklmnopqrstuvwx"
`);

    const res = spawnSync(process.execPath, [cliPath, 'sync', '-j'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: { ...process.env, AGEAR_REPO: repoDir },
    });

    // Should exit with code 3 (SECRET_BLOCKED)
    assert.equal(res.status, 3, `Expected exit code 3, got ${res.status}`);

    // Parse JSON output
    const output = JSON.parse(res.stdout);
    assert.equal(output.code, 'SECRET_DETECTED');
    assert.equal(output.ok, false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
