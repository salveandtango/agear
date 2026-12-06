import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli } from '../src/cli.mjs';
import { parseEnvFile } from '../src/core/env.mjs';

test('agent-sync env list/check/setup/set/unset enforces secret safety and 0600 storage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-sync-env-test-'));
  const repoPath = join(root, 'repo');
  const secretsFile = join(root, 'config', 'secrets.env');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(repoPath, 'projects', 'DemoProj'), { recursive: true });

  writeFileSync(
    join(repoPath, 'env-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        'mail-imap': {
          description: 'Read-only mailbox credentials',
          skills: ['263-imap-readonly-review'],
          vars: [
            { key: 'TEST_IMAP_USER', secret: false, required: true, hint: 'Mailbox address' },
            { key: 'TEST_IMAP_PASSWORD', secret: true, required: true, hint: 'App password' },
          ],
        },
      },
    }),
    'utf8',
  );

  writeFileSync(
    join(repoPath, 'projects', 'DemoProj', 'env-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        'demo-db': {
          description: 'Demo DB executor',
          skills: ['fwd-db-query'],
          vars: [
            { key: 'TEST_DEMO_DB_TOKEN', secret: true, required: true, hint: 'SQL executor token' },
            { key: 'TEST_DEMO_ENV_TOKEN', secret: true, required: false, hint: 'Optional env token' },
          ],
        },
      },
    }),
    'utf8',
  );

  const deps = {
    repoPath,
    secretsFile,
    env: { TEST_DEMO_ENV_TOKEN: 'env-secret-value' },
    noExitCode: true,
  };

  // 1) Help at all env levels
  assert.match(await runCli(['env', '-h']), /agent-sync env <list\|check\|setup\|set\|unset>/);
  assert.match(await runCli(['env', 'setup', '-h']), /masked TTY input/);
  assert.match(await runCli(['env', 'set', '-h']), /--stdin/);

  // 2) List shows both global and project profiles
  const listOut = await runCli(['env', 'list'], deps);
  assert.match(listOut, /mail-imap/);
  assert.match(listOut, /demo-db/);
  assert.match(listOut, /project\/DemoProj/);

  // 3) Check reports missing secret & present env var without leaking secret value
  const checkRaw = await runCli(['env', 'check', 'demo-db', '--json'], deps);
  assert.doesNotMatch(checkRaw, /env-secret-value/);
  const check = JSON.parse(checkRaw);
  assert.equal(check.ready, false);
  assert.deepEqual(check.missingSecrets, ['TEST_DEMO_DB_TOKEN']);
  assert.equal(check.setupCommand, 'agent-sync env setup demo-db');
  const envItem = check.items.find((i) => i.key === 'TEST_DEMO_ENV_TOKEN');
  assert.equal(envItem.present, true);
  assert.equal(envItem.source, 'env');

  // 4) Refuse secret on CLI argv
  await assert.rejects(
    () => runCli(['env', 'set', 'TEST_DEMO_DB_TOKEN', 'plaintext-on-argv'], deps),
    /Refusing to accept secret/,
  );

  // 5) Allow non-secret on argv
  const setUserOut = await runCli(['env', 'set', 'TEST_IMAP_USER', 'alice@example.com'], deps);
  assert.match(setUserOut, /Saved TEST_IMAP_USER/);

  // 6) Allow secret via --stdin (with single quotes & special chars) without echoing value
  const trickySecret = "s3cr3t'with$chars&spaces!";
  const setSecretOut = await runCli(['env', 'set', 'TEST_DEMO_DB_TOKEN', '--stdin'], {
    ...deps,
    stdinText: `${trickySecret}\n`,
  });
  assert.match(setSecretOut, /Saved TEST_DEMO_DB_TOKEN/);
  assert.doesNotMatch(setSecretOut, /s3cr3t/);

  // Verify 0600 permissions and exact round-trip parsing
  const mode = statSync(secretsFile).mode & 0o777;
  assert.equal(mode, 0o600);
  const parsed = parseEnvFile(secretsFile);
  assert.equal(parsed.TEST_IMAP_USER, 'alice@example.com');
  assert.equal(parsed.TEST_DEMO_DB_TOKEN, trickySecret);

  // 7) Interactive setup only prompts for missing secret in mail-imap
  const visiblePrompts = [];
  const secretPrompts = [];
  const setupOut = await runCli(['env', 'setup', 'mail-imap'], {
    ...deps,
    promptVisible: async (p) => {
      visiblePrompts.push(p);
      return 'unused';
    },
    promptSecret: async (p) => {
      secretPrompts.push(p);
      return 'imap-pass-999';
    },
  });
  assert.equal(visiblePrompts.length, 0); // TEST_IMAP_USER already present
  assert.equal(secretPrompts.length, 1);
  assert.match(secretPrompts[0], /TEST_IMAP_PASSWORD/);
  assert.match(setupOut, /Saved 1 variable/);
  assert.doesNotMatch(setupOut, /imap-pass-999/);

  // 8) Re-check mail-imap is now READY
  const readyCheck = JSON.parse(await runCli(['env', 'check', 'mail-imap', '--json'], deps));
  assert.equal(readyCheck.ready, true);
  assert.equal(readyCheck.missingRequired.length, 0);

  // 9) Unset removes key cleanly
  const unsetOut = await runCli(['env', 'unset', 'TEST_IMAP_PASSWORD'], deps);
  assert.match(unsetOut, /Removed TEST_IMAP_PASSWORD/);
  const afterUnset = JSON.parse(await runCli(['env', 'check', 'mail-imap', '--json'], deps));
  assert.equal(afterUnset.ready, false);
  assert.deepEqual(afterUnset.missingSecrets, ['TEST_IMAP_PASSWORD']);
});
