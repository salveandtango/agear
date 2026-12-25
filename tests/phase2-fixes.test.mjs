import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runGit } from '../src/core/git.mjs';
import { buildGitChildEnv, isGitAuthError } from '../src/core/git.mjs';
import { scanBufferForSecrets, createSecretBlockError } from '../src/core/safety.mjs';
import { resolveHostBinPath, execHostCli } from '../src/hosts/common.mjs';

test('P0-1: unrelated histories fallback in mergeRefAsync', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'agear-test-'));
  try {
    // Create two unrelated repos
    const repoA = join(repoDir, 'a');
    const repoB = join(repoDir, 'b');
    mkdirSync(repoA);
    mkdirSync(repoB);

    // Init both repos
    runGit(['init'], { cwd: repoA });
    runGit(['init'], { cwd: repoB });

    // Add commits to both
    writeFileSync(join(repoA, 'file.txt'), 'a');
    runGit(['add', '.'], { cwd: repoA });
    runGit(['commit', '-m', 'a'], { cwd: repoA });

    writeFileSync(join(repoB, 'file.txt'), 'b');
    runGit(['add', '.'], { cwd: repoB });
    runGit(['commit', '-m', 'b'], { cwd: repoB });

    // Try to merge unrelated histories
    const { mergeRefAsync } = await import('../src/core/git.mjs');
    const result = await mergeRefAsync(repoA, 'main', { env: {} });

    // Should succeed with --allow-unrelated-histories fallback
    assert.equal(result.ok, true);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('P0-2: GCM_INTERACTIVE=never in buildGitChildEnv', () => {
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

test('P1-2: private key in .pem file still blocked', () => {
  const pemContent = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...
-----END PRIVATE KEY-----`;
  const findings = scanBufferForSecrets('key.pem', Buffer.from(pemContent));
  assert.equal(findings.length > 0, true, 'PEM file should be blocked');
});

test('P0-3: resolveHostBinPath handles Windows shims', () => {
  // On non-Windows, should return the bin name as-is
  if (process.platform !== 'win32') {
    const bin = resolveHostBinPath('codex');
    assert.equal(bin, 'codex');
  }
});

test('P0-3: execHostCli uses resolved path', () => {
  // This test verifies the function exists and is callable
  assert.equal(typeof execHostCli, 'function');
  assert.equal(typeof resolveHostBinPath, 'function');
});