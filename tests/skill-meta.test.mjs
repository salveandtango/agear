import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseSkillFrontmatterMeta,
  estimateSkillMetadataTokens,
  summarizeSkillsTokenFootprint,
} from '../src/core/skill-meta.mjs';

test('parseSkillFrontmatterMeta extracts key-value pairs from valid frontmatter', () => {
  const content = '---\nname: my-skill\ndescription: A test skill\n---\n# Body\n';
  const meta = parseSkillFrontmatterMeta(content);
  assert.deepEqual(meta, { name: 'my-skill', description: 'A test skill' });
});

test('parseSkillFrontmatterMeta handles CRLF line endings', () => {
  const content = '---\r\nname: my-skill\r\ndescription: A test skill\r\n---\r\n# Body\r\n';
  const meta = parseSkillFrontmatterMeta(content);
  assert.deepEqual(meta, { name: 'my-skill', description: 'A test skill' });
});

test('parseSkillFrontmatterMeta handles BOM prefix', () => {
  const content = '\uFEFF---\nname: my-skill\n---\n# Body\n';
  const meta = parseSkillFrontmatterMeta(content);
  assert.deepEqual(meta, { name: 'my-skill' });
});

test('parseSkillFrontmatterMeta returns null when no frontmatter', () => {
  assert.equal(parseSkillFrontmatterMeta('# Just a heading\n'), null);
  assert.equal(parseSkillFrontmatterMeta(''), null);
  assert.equal(parseSkillFrontmatterMeta(null), null);
  assert.equal(parseSkillFrontmatterMeta(undefined), null);
});

test('parseSkillFrontmatterMeta skips lines without colon', () => {
  const content = '---\nname: my-skill\nsome random line\n---\n';
  const meta = parseSkillFrontmatterMeta(content);
  assert.deepEqual(meta, { name: 'my-skill' });
});

test('parseSkillFrontmatterMeta handles empty frontmatter block', () => {
  const content = '---\n\n---\n# Body\n';
  const meta = parseSkillFrontmatterMeta(content);
  assert.deepEqual(meta, {});
});

test('estimateSkillMetadataTokens returns 0 for null/undefined', () => {
  assert.equal(estimateSkillMetadataTokens(null), 0);
  assert.equal(estimateSkillMetadataTokens(undefined), 0);
  assert.equal(estimateSkillMetadataTokens({}), 0);
});

test('estimateSkillMetadataTokens estimates tokens from meta values', () => {
  const meta = { name: 'abcd', description: 'efgh' };
  // total chars = 8, / 4 = 2
  assert.equal(estimateSkillMetadataTokens(meta), 2);
});

test('estimateSkillMetadataTokens rounds up for odd character counts', () => {
  const meta = { name: 'abc' };
  // total chars = 3, / 4 = 0.75, ceil = 1
  assert.equal(estimateSkillMetadataTokens(meta), 1);
});

test('summarizeSkillsTokenFootprint sums tokens across skills', () => {
  const skills = [
    { content: '---\nname: abcd\n---\n' },
    { content: '---\nname: efgh\n---\n' },
  ];
  const result = summarizeSkillsTokenFootprint(skills);
  assert.equal(result.count, 2);
  assert.equal(result.total, 2); // each has 4 chars -> 1 token each
});

test('summarizeSkillsTokenFootprint handles empty array', () => {
  const result = summarizeSkillsTokenFootprint([]);
  assert.deepEqual(result, { total: 0, count: 0 });
});

test('summarizeSkillsTokenFootprint handles non-array input', () => {
  const result = summarizeSkillsTokenFootprint(null);
  assert.deepEqual(result, { total: 0, count: 0 });
});

test('summarizeSkillsTokenFootprint skips skills without frontmatter', () => {
  const skills = [
    { content: '# No frontmatter\n' },
    { content: '---\nname: abcd\n---\n' },
  ];
  const result = summarizeSkillsTokenFootprint(skills);
  assert.equal(result.count, 2);
  assert.equal(result.total, 1); // only the second skill has frontmatter
});