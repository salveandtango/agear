import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

/**
 * Parse the YAML-like frontmatter block from a SKILL.md file content string.
 * Returns a plain object of key→value pairs, or null when no frontmatter is present.
 */
export function parseSkillFrontmatterMeta(content) {
  if (typeof content !== 'string') return null;
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;

  const meta = {};
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    if (key) meta[key] = value;
  }
  return meta;
}

/**
 * Estimate the token count of a parsed frontmatter meta object.
 * Uses a rough character-count / 4 approximation (no external tokenizer).
 */
export function estimateSkillMetadataTokens(meta) {
  if (!meta || typeof meta !== 'object') return 0;
  const totalChars = Object.values(meta).join('').length;
  return Math.ceil(totalChars / 4);
}

/**
 * Summarize the total token footprint across an array of skill entries.
 * Each entry must have a `content` string (the raw SKILL.md text).
 * Returns { total: number, count: number }.
 */
export function summarizeSkillsTokenFootprint(skills) {
  if (!Array.isArray(skills)) return { total: 0, count: 0 };

  let total = 0;
  for (const skill of skills) {
    const meta = parseSkillFrontmatterMeta(skill?.content ?? '');
    total += estimateSkillMetadataTokens(meta);
  }

  return { total, count: skills.length };
}

/**
 * Read and parse frontmatter meta from a SKILL.md file at the given directory.
 * Returns null when the file is missing or unreadable.
 */
export function readSkillMetaFromDir(skillDir) {
  try {
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
    return parseSkillFrontmatterMeta(text);
  } catch {
    return null;
  }
}