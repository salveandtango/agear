import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatNotFoundWithSuggestions,
  levenshteinDistance,
  suggestClosestIds,
} from '../src/core/fuzzy.mjs';

test('levenshteinDistance handles exact, empty, edits, and >128 char truncation', () => {
  assert.equal(levenshteinDistance('', ''), 0);
  assert.equal(levenshteinDistance('abc', ''), 3);
  assert.equal(levenshteinDistance('', 'xyz'), 3);
  assert.equal(levenshteinDistance('alpha', 'alpha'), 0);
  assert.equal(levenshteinDistance('kitten', 'sitting'), 3);
  assert.equal(levenshteinDistance('a'.repeat(500), 'a'.repeat(500) + 'b'), 0);
});

test('suggestClosestIds ranks prefix > substring > Levenshtein, deduplicates, and respects limit/maxDistance', () => {
  const candidates = [
    'my-app-web',
    'alpha-app',
    'app-core',
    'App-Cli',
    'app-core',
    'apq',
    'totally-different-name',
  ];

  assert.deepEqual(
    suggestClosestIds('app', candidates, { limit: 3 }),
    ['App-Cli', 'app-core', 'alpha-app'],
  );

  // Prefix matches beat substring matches even when substring has larger dist
  assert.deepEqual(
    suggestClosestIds('app-', ['zz-app-zz', 'app-beta', 'app-alpha', 'x-app-y'], { limit: 3 }),
    ['app-beta', 'app-alpha', 'x-app-y'],
  );

  // Case-insensitive substring beats pure edit distance
  assert.deepEqual(
    suggestClosestIds('CORE', ['core-x', 'super-core-tool', 'cer'], { limit: 3 }),
    ['core-x', 'super-core-tool', 'cer'],
  );

  // Typo resolved by Levenshtein distance
  assert.deepEqual(
    suggestClosestIds('deploy-skil', ['deploy-skill', 'review-skill', 'lint'], { maxDistance: 2, limit: 2 }),
    ['deploy-skill'],
  );

  // Completely unrelated short strings must be rejected
  assert.deepEqual(suggestClosestIds('xyz', ['abc', 'def', 'ghi']), []);

  // Empty input / candidates / zero limit
  assert.deepEqual(suggestClosestIds('', ['abc']), []);
  assert.deepEqual(suggestClosestIds('abc', []), []);
  assert.deepEqual(suggestClosestIds('abc', ['abc'], { limit: 0 }), []);
  assert.deepEqual(suggestClosestIds('abc', null), []);

  // >128 char input truncates safely without hanging
  const longInput = 'a'.repeat(128) + 'z'.repeat(20000);
  const longMatch = 'a'.repeat(128) + 'x'.repeat(200);
  const started = Date.now();
  const res = suggestClosestIds(longInput, [longMatch, 'other']);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(res, [longMatch]);
});

test('formatNotFoundWithSuggestions prints Did you mean and truncates long available lists', () => {
  const many = Array.from({ length: 15 }, (_, i) => `skill-${String(i + 1).padStart(2, '0')}`);

  const withSug = formatNotFoundWithSuggestions({
    kind: 'skill',
    unknown: 'skil-01',
    candidates: many,
    scopeLabel: 'global skills',
    availableLimit: 5,
  });
  assert.match(withSug, /Skill "skil-01" not found in global skills\./);
  assert.match(withSug, /Did you mean: skill-01/);
  assert.match(withSug, /Available skills: skill-01, skill-02, skill-03, skill-04, skill-05 \(\+10 more\)/);

  const withoutSug = formatNotFoundWithSuggestions({
    kind: 'project',
    unknown: 'zzz',
    candidates: ['alpha', 'beta'],
  });
  assert.match(withoutSug, /Project "zzz" not found\./);
  assert.doesNotMatch(withoutSug, /Did you mean/);
  assert.match(withoutSug, /Available projects: alpha, beta/);

  const empty = formatNotFoundWithSuggestions({
    kind: 'project',
    unknown: 'demo',
    candidates: [],
  });
  assert.match(empty, /Available projects: \(none\)/);
});
