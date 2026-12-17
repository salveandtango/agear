import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, runCliResult } from '../src/cli.mjs';
import { parseSkillFrontmatterEnv } from '../src/core/env.mjs';
import { EXIT_CODES } from '../src/core/errors.mjs';

function setupEnv(t, prefix = 'agear-env-simple-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg-config');
  const xdgState = join(root, 'xdg-state');
  mkdirSync(home, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });

  const prev = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AGEAR_SECRETS_FILE: process.env.AGEAR_SECRETS_FILE,
  };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_STATE_HOME = xdgState;
  delete process.env.AGEAR_SECRETS_FILE;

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
    repo: join(xdgState, 'agear', 'repo'),
    secretsFile: join(xdgConfig, 'agear', 'secrets.env'),
  };
}

test('parseSkillFrontmatterEnv parses inline array and multiline YAML env declarations', () => {
  const inline = parseSkillFrontmatterEnv('---\nname: foo\nenv: [API_KEY, OPT_KEY?]\n---\nBody\n');
  assert.deepEqual(inline, ['API_KEY', { name: 'OPT_KEY', required: false }]);

  const multi = parseSkillFrontmatterEnv([
    '---',
    'name: bar',
    'env:',
    '  - TOKEN_A',
    '  - name: TOKEN_B',
    '    required: false',
    '    hint: optional token',
    '---',
    'Body',
  ].join('\n'));
  assert.deepEqual(multi, [
    'TOKEN_A',
    { name: 'TOKEN_B', required: false, hint: 'optional token' },
  ]);
});

test('SKILL.md frontmatter env: automatically creates a default profile equal to skill ID', async t => {
  const { repo } = setupEnv(t, 'agear-env-fm-');
  await runCli(['init']);

  mkdirSync(join(repo, 'skills', 'weather-cli'), { recursive: true });
  writeFileSync(
    join(repo, 'skills', 'weather-cli', 'SKILL.md'),
    '---\nname: weather-cli\nenv: [WEATHER_API_KEY, WEATHER_UNIT?]\n---\n# Weather\n',
  );

  // env check --skill works without any env-profiles.json!
  const checkMissing = await runCliResult(['env', 'check', '--skill', 'weather-cli', '-j']);
  assert.equal(checkMissing.exitCode, EXIT_CODES.ACTION_REQUIRED);
  const parsed = JSON.parse(checkMissing.text);
  assert.equal(parsed.profile, 'weather-cli');
  assert.deepEqual(parsed.missingRequired, ['WEATHER_API_KEY']);

  // Set value and verify ready
  await runCli(['env', 'set', 'WEATHER_API_KEY', '--stdin'], { stdinText: 'secret-weather-123' });
  const checkReady = await runCliResult(['env', 'check', '--skill', 'weather-cli', '-j']);
  assert.equal(checkReady.exitCode, EXIT_CODES.OK);
});

test('agear env add generates env-profiles.json with default profile = skill ID and agear run prompts on TTY when missing', async t => {
  const { root, repo, secretsFile } = setupEnv(t, 'agear-env-add-run-');
  await runCli(['init']);
  mkdirSync(join(repo, 'skills', 'deploy-bot'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'deploy-bot', 'SKILL.md'), '---\nname: deploy-bot\n---\n# Deploy\n');

  const addOut = await runCli(['env', 'add', 'deploy-bot', 'DEPLOY_TOKEN', 'DEPLOY_ENV?']);
  assert.match(addOut, /Declared env for deploy-bot/);
  assert.ok(existsSync(join(repo, 'env-profiles.json')));
  const doc = JSON.parse(readFileSync(join(repo, 'env-profiles.json'), 'utf8'));
  assert.deepEqual(doc.profiles['deploy-bot'].skills, ['deploy-bot']);

  // Non-interactive run without prompt fails with exit 2
  const outFile = join(root, 'out.txt');
  await assert.rejects(
    () => runCliResult(['run', '--skill', 'deploy-bot', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(outFile)}, process.env.DEPLOY_TOKEN || '')`], {
      env: { PATH: process.env.PATH },
      noPrompt: true,
    }),
    err => err.code === 'ENV_MISSING' && err.exitCode === EXIT_CODES.ACTION_REQUIRED,
  );

  // Interactive prompt collects missing secret, saves to secrets.env, and executes command seamlessly
  const promptedKeys = [];
  const runRes = await runCliResult(
    ['run', '--skill', 'deploy-bot', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(outFile)}, process.env.DEPLOY_TOKEN || '')`],
    {
      env: { PATH: process.env.PATH },
      stdio: 'pipe',
      promptSecret: async (_promptText, kSpec) => {
        promptedKeys.push(kSpec.name);
        return 'tok_live_987654';
      },
    },
  );
  assert.equal(runRes.exitCode, EXIT_CODES.OK);
  assert.deepEqual(promptedKeys, ['DEPLOY_TOKEN']);
  assert.equal(readFileSync(outFile, 'utf8'), 'tok_live_987654');
  assert.match(readFileSync(secretsFile, 'utf8'), /DEPLOY_TOKEN=/);
});

test('agear run prompts for multiple missing keys across profiles and persists them without duplicate prompts', async t => {
  const { root, repo } = setupEnv(t, 'agear-env-multi-');
  await runCli(['init']);
  mkdirSync(join(repo, 'skills', 's1'), { recursive: true });
  writeFileSync(join(repo, 'skills', 's1', 'SKILL.md'), '---\nname: s1\nenv:\n  - KEY_A\n  - KEY_B\n---\n');

  const prompted = [];
  const outFile = join(root, 'multi.txt');
  await runCliResult(
    ['run', '--skill', 's1', '--', process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(outFile)}, [process.env.KEY_A, process.env.KEY_B].join(':'))`],
    {
      env: { PATH: process.env.PATH },
      stdio: 'pipe',
      promptSecret: async (_text, kSpec) => {
        prompted.push(kSpec.name);
        return `val-${kSpec.name}`;
      },
    },
  );
  assert.deepEqual(prompted, ['KEY_A', 'KEY_B']);
  assert.equal(readFileSync(outFile, 'utf8'), 'val-KEY_A:val-KEY_B');
});

test('agear upgrade is an alias for agear self-update --help', async () => {
  const helpOut = await runCli(['upgrade', '--help']);
  assert.match(helpOut, /agear self-update \(alias: agear upgrade\)/);
});

test('agear env remove and agear remove env clean profiles and exclusive secrets cleanly', async t => {
  const { repo, secretsFile } = setupEnv(t, 'agear-env-remove-');

  await runCli(['init']);
  mkdirSync(join(repo, 'skills', 'live-skill'), { recursive: true });
  writeFileSync(join(repo, 'skills', 'live-skill', 'SKILL.md'), '---\nname: live-skill\n---\n# live\n');

  writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: {
      'stale-prof': { skills: ['dead-a'], keys: ['STALE_KEY', 'SHARED_KEY'] },
      'shared-prof': { skills: ['live-skill', 'dead-b'], keys: ['SHARED_KEY', 'LIVE_KEY'] },
      'extra-prof': { skills: ['dead-c'], keys: ['EXTRA_KEY'] },
    },
  }, null, 2));
  for (const [k, v] of [['STALE_KEY', 's1'], ['SHARED_KEY', 'shared-val'], ['LIVE_KEY', 'l1'], ['EXTRA_KEY', 'e1']]) {
    await runCli(['env', 'set', k, '--stdin'], { stdinText: v });
  }

  const dryJson = JSON.parse(await runCli(['env', 'remove', 'stale-prof', 'shared-prof', '--dry-run', '-j']));
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.ok(dryJson.keysToUnset.includes('STALE_KEY'));
  assert.ok(!dryJson.keysToUnset.includes('SHARED_KEY'));

  // Non-forced remove deletes stale-prof + STALE_KEY, prunes dead-b from shared-prof, keeps SHARED_KEY
  const execJson = JSON.parse(await runCli(['env', 'remove', 'stale-prof', 'shared-prof', '-j']));
  assert.equal(execJson.ok, true);
  assert.deepEqual(execJson.removedProfiles, ['stale-prof']);
  assert.deepEqual(execJson.prunedProfiles, [
    { profile: 'shared-prof', removedSkills: ['dead-b'], remainingSkills: ['live-skill'] },
  ]);
  assert.deepEqual(execJson.unsetKeys, ['STALE_KEY']);
  assert.ok(execJson.sharedKeysKept.includes('SHARED_KEY'));

  // Force remove deletes shared-prof even with live-skill and cleans up SHARED_KEY + LIVE_KEY
  const forceJson = JSON.parse(await runCli(['env', 'remove', 'shared-prof', '--force', '-j']));
  assert.equal(forceJson.ok, true);
  assert.deepEqual(forceJson.removedProfiles, ['shared-prof']);
  assert.deepEqual(forceJson.unsetKeys.sort(), ['LIVE_KEY', 'SHARED_KEY']);

  // Verify agear remove env <profile> / env/<profile> parity
  const removeDryJson = JSON.parse(await runCli(['remove', 'env/extra-prof', '--dry-run', '-j']));
  assert.equal(removeDryJson.ok, true);
  assert.equal(removeDryJson.dryRun, true);
  assert.deepEqual(removeDryJson.keysToUnset, ['EXTRA_KEY']);

  const removeExecJson = JSON.parse(await runCli(['remove', 'env', 'extra-prof', '-j']));
  assert.equal(removeExecJson.ok, true);
  assert.equal(removeExecJson.kind, 'env');
  assert.equal(removeExecJson.profile, 'extra-prof');
  assert.deepEqual(removeExecJson.unsetKeys, ['EXTRA_KEY']);

  const listAfter = JSON.parse(await runCli(['env', 'list', '-j']));
  assert.equal(listAfter.profiles.length, 0);
  const secretsText = readFileSync(secretsFile, 'utf8');
  assert.doesNotMatch(secretsText, /STALE_KEY|SHARED_KEY|LIVE_KEY|EXTRA_KEY/);
});
