import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';

export const DEFAULT_MAX_SKILL_MD_BYTES = 1024 * 1024;
export const WRAPPER_OVERHEAD_TOKENS_PER_SKILL = 20;
export const SKILL_TOKEN_ESTIMATE_METHOD = 'frontmatter-name-description-ascii-cjk-v1';

const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/u;
const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_.-]+)[ \t]*:(.*)$/u;
const BLOCK_SCALAR_RE = /^([>|])([+-]?\d*|\d*[+-]?)(?:[ \t]+#.*)?$/u;

function leadingIndentWidth(line) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  return i;
}

function unescapeDoubleQuoted(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === '"') out += '"';
      else if (next === '\\') out += '\\';
      else if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function findClosingDoubleQuote(str, startIdx = 1) {
  for (let i = startIdx; i < str.length; i += 1) {
    if (str[i] === '\\') {
      i += 1;
      continue;
    }
    if (str[i] === '"') return i;
  }
  return -1;
}

function findClosingSingleQuote(str, startIdx = 1) {
  for (let i = startIdx; i < str.length; i += 1) {
    if (str[i] === "'") {
      if (str[i + 1] === "'") {
        i += 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

function parseBlockScalar(lines, startIndex, styleChar, modifier) {
  const rawBlock = [];
  let idx = startIndex;
  while (idx < lines.length) {
    const line = lines[idx];
    if (/^[ \t]*$/u.test(line)) {
      rawBlock.push('');
      idx += 1;
      continue;
    }
    if (line[0] === ' ' || line[0] === '\t') {
      rawBlock.push(line);
      idx += 1;
      continue;
    }
    break;
  }

  // Drop trailing blank lines before computing/joining (outer trim normalizes chomp modes for metadata).
  while (rawBlock.length > 0 && rawBlock[rawBlock.length - 1] === '') {
    rawBlock.pop();
  }

  const indentDigitMatch = /[1-9]/u.exec(modifier || '');
  let indent = indentDigitMatch ? Number(indentDigitMatch[0]) : null;
  if (indent === null) {
    let minIndent = Infinity;
    for (const line of rawBlock) {
      if (!line) continue;
      minIndent = Math.min(minIndent, leadingIndentWidth(line));
    }
    indent = Number.isFinite(minIndent) ? minIndent : 0;
  }

  const stripped = rawBlock.map(line => (line ? line.slice(Math.min(indent, leadingIndentWidth(line))) : ''));
  let value;
  if (styleChar === '|') {
    value = stripped.join('\n').trim();
  } else {
    // Folded scalar (`>`): join consecutive non-empty lines with a single space, preserve paragraph breaks.
    const paragraphs = [];
    let current = [];
    for (const line of stripped) {
      if (line === '') {
        if (current.length) {
          paragraphs.push(current.join(' '));
          current = [];
        }
      } else {
        current.push(line);
      }
    }
    if (current.length) paragraphs.push(current.join(' '));
    value = paragraphs.join('\n').trim();
  }

  return { value, nextIndex: idx };
}

function parseQuotedScalar(lines, startIndex, initialRest, quoteChar) {
  let buf = initialRest;
  let idx = startIndex;
  const findClose = quoteChar === '"' ? findClosingDoubleQuote : findClosingSingleQuote;

  while (true) {
    const closeIdx = findClose(buf, 1);
    if (closeIdx !== -1) {
      const inner = buf.slice(1, closeIdx);
      const value = quoteChar === '"'
        ? unescapeDoubleQuoted(inner)
        : inner.replaceAll("''", "'");
      return { value: value.trim(), nextIndex: idx };
    }
    if (idx >= lines.length) break;
    const nextLine = lines[idx];
    if (nextLine && nextLine[0] !== ' ' && nextLine[0] !== '\t') break;
    buf += ` ${nextLine.trim()}`;
    idx += 1;
  }

  const fallback = buf.slice(1);
  const value = quoteChar === '"'
    ? unescapeDoubleQuoted(fallback)
    : fallback.replaceAll("''", "'");
  return { value: value.trim(), nextIndex: idx };
}

function parsePlainScalar(lines, startIndex, initialRest) {
  const parts = [];
  if (initialRest) parts.push(initialRest);
  let idx = startIndex;
  while (idx < lines.length) {
    const line = lines[idx];
    if (/^[ \t]+\S/u.test(line)) {
      parts.push(line.trim());
      idx += 1;
      continue;
    }
    if (/^[ \t]*$/u.test(line) && !parts.length) {
      idx += 1;
      continue;
    }
    break;
  }
  return { value: parts.join(' ').trim(), nextIndex: idx };
}

function skipIndentedLines(lines, startIndex) {
  let idx = startIndex;
  while (idx < lines.length) {
    const line = lines[idx];
    if (/^[ \t]*$/u.test(line) || line[0] === ' ' || line[0] === '\t') {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

/**
 * Safely parse only top-level `name` and `description` from a SKILL.md YAML frontmatter block.
 * Zero external dependencies; never throws on missing, symlinked, oversized, or binary files.
 */
export function parseSkillFrontmatterMeta(filePath, { maxBytes = DEFAULT_MAX_SKILL_MD_BYTES } = {}) {
  const empty = { name: null, description: null };
  try {
    if (typeof filePath !== 'string' || !filePath) return empty;
    const st = safeLstat(filePath);
    if (!st || !st.isFile() || st.size > maxBytes) return empty;
    const buf = readFileSync(filePath);
    if (buf.length > maxBytes || buf.includes(0)) return empty;
    const text = buf.toString('utf8').replace(/^\uFEFF/u, '');
    const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
    if (!fmMatch) return empty;

    const lines = fmMatch[1].split(/\r?\n/u);
    let name = null;
    let description = null;
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const keyMatch = TOP_LEVEL_KEY_RE.exec(line);
      if (!keyMatch) {
        i += 1;
        continue;
      }
      const key = keyMatch[1];
      const trimmedRest = keyMatch[2].trim();
      i += 1;

      if (key !== 'name' && key !== 'description') {
        i = skipIndentedLines(lines, i);
        continue;
      }

      const blockMatch = BLOCK_SCALAR_RE.exec(trimmedRest);
      let parsed;
      if (blockMatch) {
        parsed = parseBlockScalar(lines, i, blockMatch[1], blockMatch[2]);
      } else if (trimmedRest.startsWith('"')) {
        parsed = parseQuotedScalar(lines, i, trimmedRest, '"');
      } else if (trimmedRest.startsWith("'")) {
        parsed = parseQuotedScalar(lines, i, trimmedRest, "'");
      } else {
        parsed = parsePlainScalar(lines, i, trimmedRest);
      }
      i = parsed.nextIndex;
      const normalized = parsed.value ? parsed.value : null;
      if (key === 'name') name = normalized;
      else description = normalized;
    }

    return { name, description };
  } catch {
    return empty;
  }
}

/**
 * Estimate resident system-prompt token overhead for one skill using ONLY `name || id`,
 * `description`, and a fixed wrapper overhead (never SKILL.md body or other frontmatter keys).
 */
export function estimateSkillMetadataTokens({ id = '', name = '', description = '' } = {}) {
  const effectiveName = String(name || id || '').trim();
  const effectiveDesc = String(description || '').trim();
  const text = effectiveName && effectiveDesc
    ? `${effectiveName} ${effectiveDesc}`
    : (effectiveName || effectiveDesc);

  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) cjkCount += 1;
    else otherCount += 1;
  }

  return WRAPPER_OVERHEAD_TOKENS_PER_SKILL
    + Math.ceil(cjkCount * 1.6)
    + Math.ceil(otherCount / 4);
}

/**
 * Summarize resident metadata token footprint across unique skills with optional project-split hints.
 */
export function summarizeSkillsTokenFootprint(entries = [], {
  scope = 'global-unique',
  thresholdSkills = 25,
  thresholdTokens = 1800,
  topLimit = 5,
} = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const items = [];
  let estimated_metadata_tokens = 0;

  for (const entry of list) {
    const id = String(entry?.id ?? '');
    let name = entry?.name;
    let description = entry?.description;
    if (name === undefined || description === undefined) {
      const mdPath = entry?.skillMdPath
        ?? (entry?.skillDir ? join(safeRealpath(entry.skillDir) ?? entry.skillDir, 'SKILL.md') : null);
      const parsed = mdPath ? parseSkillFrontmatterMeta(mdPath) : { name: null, description: null };
      if (name === undefined) name = parsed.name;
      if (description === undefined) description = parsed.description;
    }
    const estimated_tokens = estimateSkillMetadataTokens({ id, name, description });
    estimated_metadata_tokens += estimated_tokens;
    items.push({ id, estimated_tokens });
  }

  const limit = Number.isFinite(topLimit) ? Math.max(0, Math.floor(topLimit)) : 5;
  const top_heavy_skills = [...items]
    .sort((a, b) => (
      b.estimated_tokens !== a.estimated_tokens
        ? b.estimated_tokens - a.estimated_tokens
        : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ))
    .slice(0, limit);

  return {
    scope,
    skill_count: items.length,
    estimated_metadata_tokens,
    wrapper_overhead_tokens_per_skill: WRAPPER_OVERHEAD_TOKENS_PER_SKILL,
    method: SKILL_TOKEN_ESTIMATE_METHOD,
    suggest_project_split: items.length >= thresholdSkills || estimated_metadata_tokens >= thresholdTokens,
    threshold_skills: thresholdSkills,
    threshold_tokens: thresholdTokens,
    top_heavy_skills,
  };
}
