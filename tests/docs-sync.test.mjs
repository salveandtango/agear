import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCompanionSkillContract,
  checkPackageMetadata,
  checkPackedFiles,
  extractCliCommandsFromSource,
  findStaleUnscopedInstallCommands,
  findUnknownReadmeCommands,
} from '../scripts/check-docs-sync.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = join(ROOT, 'scripts', 'check-docs-sync.mjs');

test('scripts/check-docs-sync.mjs passes cleanly and quickly', () => {
  const started = Date.now();
  const res = spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  const elapsed = Date.now() - started;
  assert.equal(res.status, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /\[PASS\] CLI help outputs/);
  assert.match(res.stdout, /\[PASS\] README\.md & README\.zh-CN\.md sync/);
  assert.match(res.stdout, /\[PASS\] Companion SKILL\.md contract/);
  assert.match(res.stdout, /\[PASS\] npmjs package & tarball integrity/);
  assert.match(res.stdout, /docs-sync passed cleanly/);
  assert.ok(elapsed < 15_000, `expected fast execution, took ${elapsed}ms`);
});

test('docs-sync validators catch stale installs, hallucinated commands, skill drift, and bad package/tarball metadata', () => {
  const staleHits = findStaleUnscopedInstallCommands([
    'npm install -g agear',
    'npm i -g agear@latest',
    'npm install agear -g',
    'npx agear doctor',
    'npm install -g @salveandtango/agear@latest',
    'npx @salveandtango/agear --help',
  ].join('\n'));
  assert.equal(staleHits.length, 4, `expected 4 stale hits, got ${JSON.stringify(staleHits)}`);

  const cliSource = readFileSync(join(ROOT, 'src', 'cli.mjs'), 'utf8');
  const validCommands = extractCliCommandsFromSource(cliSource);
  assert.ok(validCommands.has('sync'));
  assert.ok(validCommands.has('upgrade'));
  assert.ok(validCommands.has('self-update'));
  assert.ok(validCommands.has('eject'));
  assert.ok(validCommands.has('unlink'));

  const unknown = findUnknownReadmeCommands([
    '```sh',
    'agear sync && agear hallucinate --flag',
    '# agear commented-out',
    'npx @salveandtango/agear bogus',
    'agear add "npx skills add owner/repo --skill foo"',
    '```',
    'Also try `agear phantom` or `agear:allow-secret` and `agear status --no-fetch`.',
  ].join('\n'), validCommands);
  assert.deepEqual(
    unknown.map(u => u.command),
    ['hallucinate', 'bogus', 'phantom'],
  );

  const skillErrors = checkCompanionSkillContract('---\nname: wrong\n---\n- `0` ok\n', validCommands);
  assert.ok(skillErrors.some(e => /name: agear/.test(e)));
  assert.ok(skillErrors.some(e => /schema_version/.test(e)));
  assert.ok(skillErrors.some(e => /exit code `3`/.test(e)));
  assert.ok(skillErrors.some(e => /agear sync/.test(e)));

  const pkgErrors = checkPackageMetadata({
    name: '@salveandtango/agear',
    description: '',
    keywords: ['ai', 'mcp', 'agent-mcp'],
    bin: { agear: './bin/does-not-exist.mjs' },
    repository: { url: 'https://github.com/other/repo.git' },
    homepage: 'https://github.com/salveandtango/agear#readme',
  }, ROOT);
  assert.ok(pkgErrors.some(e => /description/.test(e)));
  assert.ok(pkgErrors.some(e => /mcp/.test(e)));
  assert.ok(pkgErrors.some(e => /bin\.agear/.test(e)));
  assert.ok(pkgErrors.some(e => /repository/.test(e)));
  assert.ok(pkgErrors.some(e => /https:\/\/agear\.cc/.test(e)));

  const packErrors = checkPackedFiles([
    'package.json',
    'bin/agear.mjs',
    'secrets.env',
    'media/demo.gif',
    'media/demo.mp4',
    'tests/fixtures/sample.txt',
  ]);
  assert.ok(packErrors.some(e => /README\.md/.test(e)));
  assert.ok(packErrors.some(e => /LICENSE/.test(e)));
  assert.ok(packErrors.some(e => /secrets\.env/.test(e)));
  assert.ok(packErrors.some(e => /demo\.gif/.test(e)));
  assert.ok(packErrors.some(e => /demo\.mp4/.test(e)));
  assert.ok(packErrors.some(e => /fixtures/.test(e)));
});
