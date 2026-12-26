import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { parseEnvFile } from '../src/core/env.mjs';

test('agear env supports keys/vars normalization, dangling_skills, atomic 0600 storage, and zero plaintext leaks', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agear-env-test-'));
  const repoPath = join(root, 'repo');
  const secretsFile = join(root, 'config', 'secrets.env');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(repoPath, 'skills', '263-imap-readonly-review'), { recursive: true });
  writeFileSync(join(repoPath, 'skills', '263-imap-readonly-review', 'SKILL.md'), '---\nname: 263-imap-readonly-review\n---\n');
  mkdirSync(join(repoPath, 'projects', 'DemoProj', 'skills', 'fwd-db-query'), { recursive: true });
  writeFileSync(join(repoPath, 'projects', 'DemoProj', 'skills', 'fwd-db-query', 'SKILL.md'), '---\nname: fwd-db-query\n---\n');

  // New canonical `keys` format (string shorthand + { name, required })
  writeFileSync(
    join(repoPath, 'env-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        'mail-imap': {
          description: 'Read-only mailbox credentials',
          skills: ['263-imap-readonly-review'],
          keys: [
            'TEST_IMAP_USER',
            { name: 'TEST_IMAP_PASSWORD', required: true, hint: 'App password' },
            { name: 'TEST_IMAP_PROXY', required: false },
          ],
        },
      },
    }),
    'utf8',
  );

  // Legacy `vars` format remains backward-compatible; also include a dangling skill ref
  writeFileSync(
    join(repoPath, 'projects', 'DemoProj', 'env-profiles.json'),
    JSON.stringify({
      version: 1,
      profiles: {
        'demo-db': {
          description: 'Demo DB executor',
          skills: ['fwd-db-query', 'fwd-db-qury'],
          vars: [
            { key: 'TEST_DEMO_DB_TOKEN', secret: true, required: true, hint: 'SQL executor token' },
            { key: 'TEST_DEMO_ENV_TOKEN', secret: true, required: false, hint: 'Optional env token' },
          ],
        },
      },
    }),
    'utf8',
  );

  const envSecret = 'AGEAR_SENTINEL_ENV_VALUE_987654';
  const deps = {
    repoPath,
    secretsFile,
    env: { TEST_DEMO_ENV_TOKEN: envSecret },
  };

  // 1) Help at all env levels
  assert.match(await runCli(['env', '-h']), /list.*check.*setup.*set.*unset/);
  assert.match(await runCli(['env', 'setup', '-h']), /masked TTY input/);
  assert.match(await runCli(['env', 'set', '-h']), /--stdin/);

  // 2) List shows global & project profiles, associated skills, and schema_version: 1
  const listOut = await runCli(['env', 'list'], deps);
  assert.match(listOut, /mail-imap/);
  assert.match(listOut, /263-imap-readonly-review/);
  assert.match(listOut, /demo-db/);
  assert.match(listOut, /project\/DemoProj/);
  assert.match(listOut, /fwd-db-qury.*fwd-db-query/);

  // 3) Check reports missing required key, inherited optional key, dangling_skills, and owner_guidance without --stdin
  const checkRes = await runCliResult(['env', 'check', 'demo-db', '-j'], deps);
  assert.equal(checkRes.exitCode, 2);
  assert.doesNotMatch(checkRes.text, new RegExp(envSecret));
  const check = JSON.parse(checkRes.text);
  assert.equal(check.schema_version, 1);
  assert.equal(check.ok, false);
  assert.equal(check.ready, false);
  assert.deepEqual(check.missingRequired, ['TEST_DEMO_DB_TOKEN']);
  assert.equal(check.setupCommand, 'agear env setup demo-db');
  assert.match(check.owner_guidance, /agear env set TEST_DEMO_DB_TOKEN/);
  assert.doesNotMatch(check.owner_guidance, /--stdin/);
  const envItem = check.items.find(i => i.key === 'TEST_DEMO_ENV_TOKEN');
  assert.equal(envItem.present, true);
  assert.equal(envItem.status, 'inherited');
  assert.equal(envItem.source, 'inherited');
  const dangling = check.dangling_skills.find(d => d.skill_id === 'fwd-db-qury');
  assert.ok(dangling);
  assert.ok(dangling.candidates.includes('fwd-db-query'));

  // 4) Refuse positional argv value for ALL keys (both formerly non-secret and secret)
  await assert.rejects(
    () => runCli(['env', 'set', 'TEST_IMAP_USER', 'alice@example.com'], deps),
    /Refusing to accept value/,
  );
  await assert.rejects(
    () => runCli(['env', 'set', 'TEST_DEMO_DB_TOKEN', 'plaintext-on-argv'], deps),
    /Refusing to accept value/,
  );
  await assert.rejects(
    () => runCli(['env', 'set', 'TEST_IMAP_USER=alice@example.com'], deps),
    /Refusing to accept value/,
  );

  // 5) Save via --stdin (with single quotes & special chars) without echoing value
  const setUserOut = await runCli(['env', 'set', 'TEST_IMAP_USER', '--stdin'], {
    ...deps,
    stdinText: 'alice@example.com\n',
  });
  assert.match(setUserOut, /Saved TEST_IMAP_USER/);
  assert.doesNotMatch(setUserOut, /alice@example\.com/);

  const trickySecret = "s3cr3t'with$chars&spaces!";
  const setSecretOut = await runCli(['env', 'set', 'TEST_DEMO_DB_TOKEN', '--stdin'], {
    ...deps,
    stdinText: `${trickySecret}\n`,
  });
  assert.match(setSecretOut, /Saved TEST_DEMO_DB_TOKEN/);
  assert.doesNotMatch(setSecretOut, /s3cr3t/);

  // Verify 0600 file and 0700 directory permissions on POSIX + exact round-trip parsing
  if (process.platform !== 'win32') {
    const mode = statSync(secretsFile).mode & 0o777;
    assert.equal(mode, 0o600);
    const dirMode = statSync(join(root, 'config')).mode & 0o777;
    assert.equal(dirMode, 0o700);
  }
  const parsed = parseEnvFile(secretsFile);
  assert.equal(parsed.TEST_IMAP_USER, 'alice@example.com');
  assert.equal(parsed.TEST_DEMO_DB_TOKEN, trickySecret);

  // 6) Wide permissions (>0600) emit warning on stderr on POSIX while keeping secrets hidden
  chmodSync(secretsFile, 0o644);
  let stderrOut = '';
  const stderrStream = { write: chunk => { stderrOut += String(chunk); } };
  const permCheck = JSON.parse(await runCli(['env', 'check', 'demo-db', '-j'], { ...deps, stderr: stderrStream }));
  if (process.platform !== 'win32') {
    assert.match(stderrOut, /wider than 0600/);
    assert.match(permCheck.permissions_warning, /wider than 0600/);
  } else {
    assert.equal(permCheck.permissions_warning, null);
  }
  assert.doesNotMatch(stderrOut, /s3cr3t|alice@example\.com|AGEAR_SENTINEL/);

  // Restore 0600 via interactive setup (only prompts for missing required/optional vars in mail-imap)
  const secretPrompts = [];
  const setupOut = await runCli(['env', 'setup', 'mail-imap'], {
    ...deps,
    promptSecret: async (p) => {
      secretPrompts.push(p);
      return p.includes('TEST_IMAP_PASSWORD') ? 'imap-pass-999' : '';
    },
  });
  assert.equal(secretPrompts.length, 2); // TEST_IMAP_PASSWORD + optional TEST_IMAP_PROXY
  assert.match(secretPrompts[0], /TEST_IMAP_PASSWORD/);
  assert.match(setupOut, /Saved 1 variable/);
  assert.doesNotMatch(setupOut, /imap-pass-999/);
  if (process.platform !== 'win32') {
    assert.equal(statSync(secretsFile).mode & 0o777, 0o600);
  }

  // 7) `env check` via skill shorthand (`--skill`) and direct profile alias (`agear env mail-imap -j`)
  const readyRes = await runCliResult(['env', 'mail-imap', '-j'], deps);
  assert.equal(readyRes.exitCode, 0);
  const readyCheck = JSON.parse(readyRes.text);
  assert.equal(readyCheck.ready, true);
  assert.equal(readyCheck.missingRequired.length, 0);

  const skillReady = JSON.parse(await runCli(['env', 'check', '--skill', '263-imap-readonly-review', '-j'], deps));
  assert.equal(skillReady.schema_version, 1);
  assert.equal(skillReady.ready, true);
  assert.equal(skillReady.retry_prefix, 'agear run --skill 263-imap-readonly-review --');

  // 8) Unset removes key cleanly and skill check returns retry_prefix: null
  const unsetOut = await runCli(['env', 'unset', 'TEST_IMAP_PASSWORD'], deps);
  assert.match(unsetOut, /Removed TEST_IMAP_PASSWORD/);
  const afterUnsetRes = await runCliResult(['env', 'check', '--skill', '263-imap-readonly-review', '-j'], deps);
  assert.equal(afterUnsetRes.exitCode, 2);
  const afterUnset = JSON.parse(afterUnsetRes.text);
  assert.equal(afterUnset.ready, false);
  assert.equal(afterUnset.retry_prefix, null);
  assert.deepEqual(afterUnset.missingRequired, ['TEST_IMAP_PASSWORD']);
});
