import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildResolvedText,
  detectKeepBothRisks,
  getHunkBothText,
  parseConflictHunks,
  summarizeChoices,
} from '../src/tui/conflict-hunks.mjs';

test('parseConflictHunks parses a single standard hunk with context and local/remote labels', () => {
  const text = [
    'line-1',
    'line-2',
    '<<<<<<< HEAD',
    'local-a',
    'local-b',
    '=======',
    'remote-a',
    '>>>>>>> origin/main',
    'line-3',
    '',
  ].join('\n');
  const parsed = parseConflictHunks(text);
  assert.equal(parsed.binary, false);
  assert.equal(parsed.hasMarkers, true);
  assert.equal(parsed.parseable, true);
  assert.equal(parsed.hunks.length, 1);
  const [hunk] = parsed.hunks;
  assert.equal(hunk.local, 'local-a\nlocal-b\n');
  assert.equal(hunk.remote, 'remote-a\n');
  assert.equal(hunk.base, null);
  assert.equal(hunk.localLabel, 'HEAD');
  assert.equal(hunk.remoteLabel, 'origin/main');
  assert.deepEqual(hunk.contextBefore, ['line-1', 'line-2']);
  assert.deepEqual(hunk.contextAfter, ['line-3']);

  assert.equal(buildResolvedText(parsed, [{ choice: 'local' }]), 'line-1\nline-2\nlocal-a\nlocal-b\nline-3\n');
  assert.equal(buildResolvedText(parsed, [{ choice: 'remote' }]), 'line-1\nline-2\nremote-a\nline-3\n');
  assert.equal(buildResolvedText(parsed, [{ choice: 'both' }]), 'line-1\nline-2\nlocal-a\nlocal-b\nremote-a\nline-3\n');
  assert.equal(buildResolvedText(parsed, [{ choice: 'edited', text: 'manual\n' }]), 'line-1\nline-2\nmanual\nline-3\n');
});

test('parseConflictHunks handles multiple hunks and mixed per-hunk resolutions', () => {
  const text = [
    'header',
    '<<<<<<< HEAD',
    'local-1',
    '=======',
    'remote-1',
    '>>>>>>> origin/main',
    'middle',
    '<<<<<<< HEAD',
    'local-2',
    '=======',
    'remote-2',
    '>>>>>>> origin/main',
    'footer',
  ].join('\n');
  const parsed = parseConflictHunks(text);
  assert.equal(parsed.hunks.length, 2);
  assert.equal(parsed.hunks[0].local, 'local-1\n');
  assert.equal(parsed.hunks[1].remote, 'remote-2\n');
  assert.deepEqual(summarizeChoices([{ choice: 'both' }, { choice: 'remote' }]), 'both + remote');
  assert.equal(
    buildResolvedText(parsed, [{ choice: 'both' }, { choice: 'remote' }]),
    'header\nlocal-1\nremote-1\nmiddle\nremote-2\nfooter',
  );
  assert.equal(
    buildResolvedText(parsed, [{ choice: 'local' }, { choice: 'edited', text: 'manual-2\n' }]),
    'header\nlocal-1\nmiddle\nmanual-2\nfooter',
  );
});

test('parseConflictHunks supports diff3 base markers (|||||||)', () => {
  const text = [
    'before',
    '<<<<<<< HEAD',
    'ours',
    '||||||| merged common ancestors',
    'base',
    '=======',
    'theirs',
    '>>>>>>> feature',
    'after',
    '',
  ].join('\n');
  const parsed = parseConflictHunks(text);
  assert.equal(parsed.hunks.length, 1);
  const [hunk] = parsed.hunks;
  assert.equal(hunk.local, 'ours\n');
  assert.equal(hunk.base, 'base\n');
  assert.equal(hunk.remote, 'theirs\n');
  assert.equal(hunk.baseLabel, 'merged common ancestors');
  assert.equal(buildResolvedText(parsed, [{ choice: 'local' }]), 'before\nours\nafter\n');
  assert.equal(buildResolvedText(parsed, [{ choice: 'remote' }]), 'before\ntheirs\nafter\n');
});

test('parseConflictHunks preserves CRLF line endings across parsing and reassembly', () => {
  const text = 'top\r\n<<<<<<< HEAD\r\nlocal\r\n=======\r\nremote\r\n>>>>>>> origin/main\r\nbottom\r\n';
  const parsed = parseConflictHunks(text);
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].local, 'local\r\n');
  assert.equal(parsed.hunks[0].remote, 'remote\r\n');
  const resolved = buildResolvedText(parsed, [{ choice: 'both' }]);
  assert.equal(resolved, 'top\r\nlocal\r\nremote\r\nbottom\r\n');
  assert.equal(resolved.includes('\n\n'), false);
  const localOnly = buildResolvedText(parsed, [{ choice: 'local' }]);
  assert.equal(localOnly, 'top\r\nlocal\r\nbottom\r\n');
});

test('parseConflictHunks degrades gracefully for marker-less, binary, and malformed input', () => {
  const plain = parseConflictHunks('just a normal file\nsecond line\n');
  assert.equal(plain.binary, false);
  assert.equal(plain.hasMarkers, false);
  assert.equal(plain.parseable, false);
  assert.equal(plain.hunks.length, 0);
  assert.equal(buildResolvedText(plain, []), 'just a normal file\nsecond line\n');

  const binary = parseConflictHunks(Buffer.from([0x00, 0x01, 0x02, 0x41, 0x00]));
  assert.equal(binary.binary, true);
  assert.equal(binary.hasMarkers, false);
  assert.equal(binary.parseable, false);
  assert.equal(binary.hunks.length, 0);

  const malformed = parseConflictHunks('<<<<<<< HEAD\nunterminated local\n');
  assert.equal(malformed.hasMarkers, true);
  assert.equal(malformed.malformed, true);
  assert.equal(malformed.parseable, false);
  assert.equal(malformed.hunks.length, 0);

  const orphanMid = parseConflictHunks('<<<<<<< HEAD\nlocal\n=======\nremote\n>>>>>>> origin/main\nmiddle\n=======\ntrailing\n');
  assert.equal(orphanMid.hasMarkers, true);
  assert.equal(orphanMid.malformed, true);
  assert.equal(orphanMid.parseable, false);
  assert.equal(orphanMid.hunks.length, 0);

  const orphanEnd = parseConflictHunks('>>>>>>> stray\nplain text\n');
  assert.equal(orphanEnd.hasMarkers, true);
  assert.equal(orphanEnd.malformed, true);
  assert.equal(orphanEnd.parseable, false);
});

test('getHunkBothText and detectKeepBothRisks flag duplicate keys and conflicting JSON objects', () => {
  const kvText = [
    '<<<<<<< HEAD',
    'enabled: true',
    '=======',
    'enabled: false',
    '>>>>>>> origin/main',
    '',
  ].join('\n');
  const kv = parseConflictHunks(kvText);
  assert.equal(getHunkBothText(kv, kv.hunks[0]), 'enabled: true\nenabled: false\n');
  const risks = detectKeepBothRisks(kv.hunks[0]);
  assert.ok(risks.some(w => /same key "enabled"/u.test(w)), `expected duplicate key warning, got: ${risks.join('; ')}`);

  const jsonText = [
    '<<<<<<< HEAD',
    '{',
    '  "a": 1',
    '}',
    '=======',
    '{',
    '  "b": 2',
    '}',
    '>>>>>>> origin/main',
    '',
  ].join('\n');
  const json = parseConflictHunks(jsonText);
  const jsonRisks = detectKeepBothRisks(json.hunks[0]);
  assert.ok(jsonRisks.some(w => /JSON object/u.test(w)), `expected JSON warning, got: ${jsonRisks.join('; ')}`);

  const urlText = [
    '<<<<<<< HEAD',
    'https://local.example/one',
    '=======',
    'https://remote.example/two',
    '>>>>>>> origin/main',
    '',
  ].join('\n');
  const urls = parseConflictHunks(urlText);
  assert.deepEqual(detectKeepBothRisks(urls.hunks[0]), []);

  const nonJsonText = [
    '<<<<<<< HEAD',
    '{ not valid json',
    '=======',
    '{ also not valid json',
    '>>>>>>> origin/main',
    '',
  ].join('\n');
  const nonJson = parseConflictHunks(nonJsonText);
  assert.deepEqual(detectKeepBothRisks(nonJson.hunks[0]), []);
});
