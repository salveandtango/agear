import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { hasConflictMarkers } from '../src/core/conflicts.mjs';
import { formatUnifiedDiff } from '../src/core/diff.mjs';
import { validateGitRemoteUrl } from '../src/core/git.mjs';
import { ALLOW_MARKER, formatSecretFindings, isBinaryBuffer, scanBufferForSecrets } from '../src/core/safety.mjs';

test('secret scanner detects real secrets with rule name and line number, skips CSS tokens and binary files', () => {
  const sample = [
    '# Sample file',
    'const theme = { token: "color-surface-primary-500" };',
    `const key = "AKIA1234567890ABCDEF";`,
    `const okExample = "AKIA1234567890ABCDEF"; // ${ALLOW_MARKER}`,
    'api_key = "super_secret_value_1234567890"',
    '-----BEGIN RSA PRIVATE KEY-----',
  ].join('\n');

  const findings = scanBufferForSecrets('skills/demo/script.js', Buffer.from(sample, 'utf8'));
  assert.deepEqual(findings, [
    { file: 'skills/demo/script.js', line: 3, rule: 'aws-access-key' },
    { file: 'skills/demo/script.js', line: 5, rule: 'generic-secret' },
    { file: 'skills/demo/script.js', line: 6, rule: 'private-key' },
  ]);

  // Sensitive filename check even for binary/empty files
  const envFindings = scanBufferForSecrets('skills/demo/.env.local', Buffer.from('FOO=bar'));
  assert.equal(envFindings.length, 1);
  assert.equal(envFindings[0].rule, 'sensitive-filename');

  // Binary files (containing NUL) are skipped for regex scanning
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, ...Buffer.from('AKIA1234567890ABCDEF')]);
  assert.equal(isBinaryBuffer(binary), true);
  assert.deepEqual(scanBufferForSecrets('skills/demo/icon.png', binary), []);
});

test('formatSecretFindings documents both inline agear:allow-secret and sync.json allowSecrets remediation', () => {
  const findings = [
    { file: 'skills/demo/fixture.json', line: 3, rule: 'generic-secret' },
    { file: 'skills/demo/device.json', line: 0, rule: 'sensitive-filename' },
  ];
  const msg = formatSecretFindings(findings, { repoDir: '/tmp/demo-repo' });
  assert.match(msg, /skills\/demo\/fixture\.json:3 \[generic-secret\]/);
  assert.match(msg, /skills\/demo\/device\.json \[sensitive-filename\]/);
  assert.match(msg, /agear:allow-secret/);
  assert.match(msg, /allowSecrets/);
  assert.match(msg, /[\\/]tmp[\\/]demo-repo[\\/]sync\.json/);
  assert.match(msg, /"file":\s*"skills\/demo\/fixture\.json"/);
  assert.match(msg, /"rule":\s*"generic-secret"/);
  assert.equal(formatSecretFindings([]), '');
});

test('unified diff formats hunks clearly', () => {
  const diff = formatUnifiedDiff('line1\nline2\nline3\n', 'line1\nline2-changed\nline3\n', {
    oldLabel: 'local/a.md',
    newLabel: 'merged/a.md',
  });
  assert.match(diff, /--- local\/a\.md/);
  assert.match(diff, /\+\+\+ merged\/a\.md/);
  assert.match(diff, /-line2/);
  assert.match(diff, /\+line2-changed/);
});

test('conflict marker detector recognizes Git conflict markers and accepts clean content', () => {
  const clean = [
    '# Skill',
    '- local item',
    '- remote item',
  ].join('\n');
  assert.equal(hasConflictMarkers(clean), false);

  const broken = [
    '<<<<<<< HEAD',
    'foo',
    '=======',
    'bar',
    '>>>>>>> origin/main',
  ].join('\n');
  assert.equal(hasConflictMarkers(broken), true);
});

test('validateGitRemoteUrl accepts valid HTTPS/SSH URLs and owner/repo shorthand, and rejects typos like "t"', () => {
  assert.equal(validateGitRemoteUrl('https://github.com/user/repo.git'), 'https://github.com/user/repo.git');
  assert.equal(validateGitRemoteUrl('git@github.com:user/repo.git'), 'git@github.com:user/repo.git');
  assert.equal(validateGitRemoteUrl('ssh://git@example.com/team/repo.git'), 'ssh://git@example.com/team/repo.git');
  assert.equal(validateGitRemoteUrl('acme/agent-skills'), 'https://github.com/acme/agent-skills.git');
  assert.equal(validateGitRemoteUrl('acme/agent-skills.git'), 'https://github.com/acme/agent-skills.git');
  assert.equal(validateGitRemoteUrl('github.com/acme/agent-skills'), 'https://github.com/acme/agent-skills.git');
  assert.throws(() => validateGitRemoteUrl('t'), /Invalid Git remote URL/);
  assert.throws(() => validateGitRemoteUrl('not-a-url'), /Invalid Git remote URL/);
  assert.throws(() => validateGitRemoteUrl('owner/..'), /Invalid Git remote URL/);
  assert.throws(() => validateGitRemoteUrl('https://github.com/has space/repo.git'), /Invalid Git remote URL/);
  assert.throws(() => validateGitRemoteUrl('/nonexistent/path/to/repo.git'), /Invalid Git remote URL/);
});

test('-h and help work at every command hierarchy level (L0, L1, L2, L3)', async () => {
  assert.match(await runCli(['-h']), /Usage:\s+agear <command>/);
  assert.match(await runCli(['import', '-h']), /Subcommands:/);
  assert.match(await runCli(['import', 'skills', '-h']), /--link/);
  assert.match(await runCli(['import', 'extension', '-h']), /omp\|pi\|dsh-tui\|codex\|opencode/);
  assert.match(await runCli(['upstream', '-h']), /import-lock/);
  assert.match(await runCli(['upstream', 'import-lock', '-h']), /\.skill-lock\.json/);
  assert.match(await runCli(['config', '-h']), /agear config <subcommand>/);
  assert.match(await runCli(['config', 'set', '-h']), /Pass `-h` after a key/);
  assert.match(await runCli(['config', 'set', 'skillTargets', '-h']), /Well-known & detected Agent Skill directories/);
  assert.match(await runCli(['help', 'config', 'set', 'remote']), /Supported Git remote formats/);
  assert.match(await runCli(['list', '-h']), /List managed Skills and\/or Extensions/);
  assert.match(await runCli(['list', 'skills', '-h']), /List all Skills/);
  assert.match(await runCli(['list', 'extensions', '-h']), /List all Extensions/);
  assert.match(await runCli(['remove', '-h']), /Cleanly remove a managed skill, host extension, project skill, or env profile/);
  assert.match(await runCli(['rm', '-h']), /Alias: rm/);
  assert.match(await runCli(['remove', 'skill', '-h']), /Remove <repo>\/skills\/<skill-id>/);
  assert.match(await runCli(['remove', 'extension', '-h']), /Remove <repo>\/extensions\/<host>\/<id>/);
});
