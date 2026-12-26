import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_MAX_SKILL_MD_BYTES,
  estimateSkillMetadataTokens,
  parseSkillFrontmatterMeta,
  SKILL_TOKEN_ESTIMATE_METHOD,
  summarizeSkillsTokenFootprint,
  WRAPPER_OVERHEAD_TOKENS_PER_SKILL,
} from '../src/core/skill-meta.mjs';

function makeTempDir(t, prefix = 'agear-skill-meta-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseSkillFrontmatterMeta handles YAML folded/literal blocks with inline colons, quotes, BOM/CRLF, and ignores nested keys', t => {
  const dir = makeTempDir(t);

  // Folded block `>` with inline colons and trailing nested metadata key
  const foldedFile = join(dir, 'folded.md');
  writeFileSync(
    foldedFile,
    [
      '---',
      'name: my-folded-skill',
      'metadata:',
      '  name: wrong-nested-name',
      '  description: wrong-nested-desc',
      'description: >',
      '  Step 1: parse inputs: strictly',
      '  Step 2: emit output',
      '',
      '  Note: keep paragraphs separate',
      'allowed-tools: Bash, Read',
      '---',
      '# Body',
    ].join('\n'),
    'utf8',
  );
  assert.deepEqual(parseSkillFrontmatterMeta(foldedFile), {
    name: 'my-folded-skill',
    description: 'Step 1: parse inputs: strictly Step 2: emit output\nNote: keep paragraphs separate',
  });

  // Folded strip `>-` with CRLF + UTF-8 BOM + no trailing newline after closing ---
  const foldedStripFile = join(dir, 'folded-strip.md');
  writeFileSync(
    foldedStripFile,
    '\uFEFF---\r\nname: "bom-\\u0022skill\\u0022"\r\ndescription: >-\r\n  First: one\r\n  Second: two\r\n---',
    'utf8',
  );
  const bomMeta = parseSkillFrontmatterMeta(foldedStripFile);
  assert.equal(bomMeta.description, 'First: one Second: two');
  assert.ok(bomMeta.name.startsWith('bom-'));

  // Literal block `|` and `|-` with inline colons
  const literalFile = join(dir, 'literal.md');
  writeFileSync(
    literalFile,
    [
      '---',
      "name: 'single''quoted'",
      'description: |-',
      '  rule: alpha: 1',
      '  rule: beta: 2',
      'env:',
      '  - API_KEY',
      '---',
    ].join('\n'),
    'utf8',
  );
  assert.deepEqual(parseSkillFrontmatterMeta(literalFile), {
    name: "single'quoted",
    description: 'rule: alpha: 1\nrule: beta: 2',
  });

  // Double-quoted escapes
  const dblQuotedFile = join(dir, 'double.md');
  writeFileSync(
    dblQuotedFile,
    '---\nname: "quoted\\\\name"\ndescription: "say \\"hello\\": world"\n---\n',
    'utf8',
  );
  assert.deepEqual(parseSkillFrontmatterMeta(dblQuotedFile), {
    name: 'quoted\\name',
    description: 'say "hello": world',
  });

  // Plain multi-line continuation with inline colon
  const plainFile = join(dir, 'plain.md');
  writeFileSync(
    plainFile,
    '---\nname: plain-one\ndescription: Trigger on: deploy\n  and rollback: safe\nlicense: MIT\n---\n',
    'utf8',
  );
  assert.deepEqual(parseSkillFrontmatterMeta(plainFile), {
    name: 'plain-one',
    description: 'Trigger on: deploy and rollback: safe',
  });

  // Single-line literal `|` with no trailing newline after body
  const litFullFile = join(dir, 'lit-full.md');
  writeFileSync(
    litFullFile,
    '---\nname: lit-full\ndescription: |\n  line1: a\n  line2: b\n---\nbody\n',
    'utf8',
  );
  assert.deepEqual(parseSkillFrontmatterMeta(litFullFile), {
    name: 'lit-full',
    description: 'line1: a\nline2: b',
  });
});

test('parseSkillFrontmatterMeta safely returns nulls for missing, symlinked, directory, oversized, binary, and frontmatterless files', t => {
  const dir = makeTempDir(t);
  const empty = { name: null, description: null };

  assert.deepEqual(parseSkillFrontmatterMeta(join(dir, 'missing.md')), empty);
  assert.deepEqual(parseSkillFrontmatterMeta(''), empty);
  assert.deepEqual(parseSkillFrontmatterMeta(dir), empty);

  const noFm = join(dir, 'no-fm.md');
  writeFileSync(noFm, '# Just a heading\nname: ignored\n', 'utf8');
  assert.deepEqual(parseSkillFrontmatterMeta(noFm), empty);

  const binFile = join(dir, 'bin.md');
  writeFileSync(binFile, Buffer.from('---\nname: bin\ndescription: hi\x00world\n---\n'));
  assert.deepEqual(parseSkillFrontmatterMeta(binFile), empty);

  const bigFile = join(dir, 'big.md');
  writeFileSync(bigFile, `---\nname: big\ndescription: ok\n---\n${'x'.repeat(DEFAULT_MAX_SKILL_MD_BYTES + 8)}`, 'utf8');
  assert.deepEqual(parseSkillFrontmatterMeta(bigFile), empty);

  // Small custom maxBytes
  const smallFile = join(dir, 'small.md');
  writeFileSync(smallFile, '---\nname: small\ndescription: hello\n---\n', 'utf8');
  assert.deepEqual(parseSkillFrontmatterMeta(smallFile, { maxBytes: 10 }), empty);

  // Symlink rejected safely via safeLstat
  const linkPath = join(dir, 'link.md');
  try {
    symlinkSync(smallFile, linkPath);
    assert.deepEqual(parseSkillFrontmatterMeta(linkPath), empty);
  } catch {
    // Skip symlink assertion on restricted environments without symlink permission.
  }
});

test('estimateSkillMetadataTokens distinguishes ASCII vs CJK, falls back to id, and ignores body and extra fields', t => {
  const dir = makeTempDir(t);

  // Pure ASCII: "abcd efgh" = 9 chars -> Math.ceil(9 / 4) = 3 + 20 = 23
  assert.equal(estimateSkillMetadataTokens({ name: 'abcd', description: 'efgh' }), 23);

  // Fallback to id when name is empty/null
  assert.equal(estimateSkillMetadataTokens({ id: 'abcd', name: null, description: 'efgh' }), 23);

  // Pure CJK split across name + description ("中文 测试"): 4 CJK + 1 space -> 20 + ceil(6.4) + ceil(0.25) = 28
  assert.equal(estimateSkillMetadataTokens({ name: '中文', description: '测试' }), WRAPPER_OVERHEAD_TOKENS_PER_SKILL + Math.ceil(4 * 1.6) + Math.ceil(1 / 4));
  // Pure CJK without space (id/name only): 4 chars -> Math.ceil(6.4) = 7 + 20 = 27
  assert.equal(estimateSkillMetadataTokens({ name: '中文测试', description: '' }), 27);

  // Mixed CJK + ASCII: "中文 abcd" -> 2 CJK + 5 other (' abcd')
  assert.equal(
    estimateSkillMetadataTokens({ name: '中文', description: 'abcd' }),
    WRAPPER_OVERHEAD_TOKENS_PER_SKILL + Math.ceil(2 * 1.6) + Math.ceil(5 / 4),
  );

  // Huge body + env/allowed-tools/license must have ZERO impact on footprint
  const shortDir = join(dir, 'short');
  const hugeBodyDir = join(dir, 'huge');
  mkdirSync(shortDir, { recursive: true });
  mkdirSync(hugeBodyDir, { recursive: true });
  writeFileSync(join(shortDir, 'SKILL.md'), '---\nname: alpha\ndescription: short desc\n---\n# Hi\n', 'utf8');
  writeFileSync(
    join(hugeBodyDir, 'SKILL.md'),
    [
      '---',
      'name: alpha',
      'description: short desc',
      'license: Apache-2.0',
      'allowed-tools: Bash, Read, Write, Edit, Glob, Grep',
      'env:',
      '  - SUPER_LONG_ENV_VAR_ONE',
      '  - SUPER_LONG_ENV_VAR_TWO',
      '---',
      'HUGE BODY '.repeat(5000),
    ].join('\n'),
    'utf8',
  );

  const s1 = summarizeSkillsTokenFootprint([{ id: 'alpha', skillDir: shortDir }]);
  const s2 = summarizeSkillsTokenFootprint([{ id: 'alpha', skillDir: hugeBodyDir }]);
  assert.equal(s1.estimated_metadata_tokens, s2.estimated_metadata_tokens);
  assert.equal(s1.method, SKILL_TOKEN_ESTIMATE_METHOD);
});

test('summarizeSkillsTokenFootprint sorts top_heavy_skills deterministically and evaluates thresholds', () => {
  const entries = [
    { id: 'z-tie', name: 'z', description: 'abcdefgh' },
    { id: 'a-tie', name: 'a', description: 'abcdefgh' },
    { id: 'heavy', name: 'heavy', description: 'x'.repeat(200) },
    { id: 'mid', name: 'mid', description: 'y'.repeat(80) },
    { id: 'light', name: 'light', description: 'hi' },
    { id: 'tiny', name: 't', description: '' },
  ];

  const summary = summarizeSkillsTokenFootprint(entries, {
    scope: 'global-unique',
    thresholdSkills: 25,
    thresholdTokens: 100,
    topLimit: 5,
  });

  assert.equal(summary.scope, 'global-unique');
  assert.equal(summary.skill_count, 6);
  assert.equal(summary.wrapper_overhead_tokens_per_skill, 20);
  assert.equal(summary.method, 'frontmatter-name-description-ascii-cjk-v1');
  assert.equal(summary.threshold_skills, 25);
  assert.equal(summary.threshold_tokens, 100);
  assert.equal(summary.suggest_project_split, true);
  assert.equal(summary.top_heavy_skills.length, 5);
  assert.deepEqual(summary.top_heavy_skills.map(s => s.id), ['heavy', 'mid', 'a-tie', 'z-tie', 'light']);

  // Trigger via thresholdSkills even when tokens are below thresholdTokens
  const countTriggered = summarizeSkillsTokenFootprint(entries, {
    thresholdSkills: 6,
    thresholdTokens: 99999,
  });
  assert.equal(countTriggered.suggest_project_split, true);

  const belowBoth = summarizeSkillsTokenFootprint(entries, {
    thresholdSkills: 25,
    thresholdTokens: 99999,
  });
  assert.equal(belowBoth.suggest_project_split, false);
});
