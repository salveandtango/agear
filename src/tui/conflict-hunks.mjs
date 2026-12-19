// Pure, dependency-free parser and merger for Git conflict marker blocks.
// Supports standard two-way markers (`<<<<<<<` / `=======` / `>>>>>>>`),
// diff3 base markers (`|||||||`), multiple hunks, and CRLF line endings.

const START_RE = /^<<<<<<<(?:[ \t]|$)/u;
const BASE_RE = /^\|\|\|\|\|\|\|(?:[ \t]|$)/u;
const MID_RE = /^=======(?:[ \t]|$)/u;
const END_RE = /^>>>>>>>(?:[ \t]|$)/u;

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function splitLinesWithEol(text) {
  const lines = [];
  let idx = 0;
  while (idx < text.length) {
    const nl = text.indexOf('\n', idx);
    if (nl === -1) {
      lines.push({ content: text.slice(idx), eol: '' });
      break;
    }
    let content = text.slice(idx, nl);
    let eol = '\n';
    if (content.endsWith('\r')) {
      content = content.slice(0, -1);
      eol = '\r\n';
    }
    lines.push({ content, eol });
    idx = nl + 1;
  }
  return lines;
}

function linesToString(lines) {
  return lines.map(line => `${line.content}${line.eol}`).join('');
}

function hasMarkerLine(lines) {
  return lines.some(line => (
    START_RE.test(line.content)
    || MID_RE.test(line.content)
    || END_RE.test(line.content)
  ));
}

function fallbackResult({ binary, hasMarkers, malformed, text, eol }) {
  return {
    binary,
    hasMarkers,
    malformed,
    parseable: false,
    hunks: [],
    segments: text ? [{ type: 'text', lines: splitLinesWithEol(text) }] : [],
    text,
    eol,
  };
}

/**
 * Parse a conflicted file into hunks plus lossless segments.
 * Binary input, marker-less input, and malformed marker blocks degrade gracefully
 * (`parseable: false`, `hunks: []`) so callers can offer whole-file resolution.
 */
export function parseConflictHunks(input) {
  if (Buffer.isBuffer(input) && isBinaryBuffer(input)) {
    return fallbackResult({ binary: true, hasMarkers: false, malformed: false, text: '', eol: '\n' });
  }
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  if (text.includes('\0')) {
    return fallbackResult({ binary: true, hasMarkers: false, malformed: false, text, eol: '\n' });
  }
  const lines = splitLinesWithEol(text);
  const eol = lines.find(line => line.eol)?.eol ?? '\n';

  if (!hasMarkerLine(lines)) {
    return fallbackResult({ binary: false, hasMarkers: false, malformed: false, text, eol });
  }

  const segments = [];
  const hunks = [];
  let plain = [];
  let i = 0;
  let malformed = false;

  const flushPlain = () => {
    if (plain.length) {
      segments.push({ type: 'text', lines: plain });
      plain = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!START_RE.test(line.content)) {
      if (MID_RE.test(line.content) || END_RE.test(line.content) || BASE_RE.test(line.content)) {
        malformed = true;
        break;
      }
      plain.push(line);
      i += 1;
      continue;
    }

    const startLine = i;
    const localLabel = line.content.slice('<<<<<<<'.length).trim() || 'HEAD';
    flushPlain();
    i += 1;

    const localLines = [];
    let baseLines = null;
    let remoteLines = null;
    let baseLabel = null;
    let remoteLabel = 'remote';
    let stage = 'local';
    let hunkClosed = false;

    while (i < lines.length) {
      const current = lines[i];
      const content = current.content;
      if (stage === 'local') {
        if (BASE_RE.test(content)) {
          baseLabel = content.slice('|||||||'.length).trim() || null;
          baseLines = [];
          stage = 'base';
          i += 1;
          continue;
        }
        if (MID_RE.test(content)) {
          remoteLines = [];
          stage = 'remote';
          i += 1;
          continue;
        }
        if (START_RE.test(content) || END_RE.test(content)) {
          malformed = true;
          break;
        }
        localLines.push(current);
        i += 1;
        continue;
      }
      if (stage === 'base') {
        if (MID_RE.test(content)) {
          remoteLines = [];
          stage = 'remote';
          i += 1;
          continue;
        }
        if (START_RE.test(content) || END_RE.test(content)) {
          malformed = true;
          break;
        }
        baseLines.push(current);
        i += 1;
        continue;
      }
      // stage === 'remote'
      if (END_RE.test(content)) {
        remoteLabel = content.slice('>>>>>>>'.length).trim() || 'remote';
        i += 1;
        const hunk = {
          index: hunks.length,
          local: linesToString(localLines),
          remote: linesToString(remoteLines ?? []),
          base: baseLines ? linesToString(baseLines) : null,
          localLabel,
          remoteLabel,
          baseLabel,
          localLines,
          remoteLines: remoteLines ?? [],
          baseLines: baseLines ?? [],
          startLine,
          endLine: i,
          contextBefore: [],
          contextAfter: [],
        };
        hunks.push(hunk);
        segments.push({ type: 'hunk', index: hunk.index });
        hunkClosed = true;
        break;
      }
      if (START_RE.test(content) || MID_RE.test(content)) {
        malformed = true;
        break;
      }
      remoteLines.push(current);
      i += 1;
    }

    if (malformed || !hunkClosed) {
      malformed = true;
      break;
    }
  }

  if (malformed) {
    return fallbackResult({ binary: false, hasMarkers: true, malformed: true, text, eol });
  }

  flushPlain();

  for (const hunk of hunks) {
    hunk.contextBefore = lines
      .slice(Math.max(0, hunk.startLine - 3), hunk.startLine)
      .map(l => l.content);
    hunk.contextAfter = lines
      .slice(hunk.endLine, Math.min(lines.length, hunk.endLine + 3))
      .map(l => l.content);
  }

  return {
    binary: false,
    hasMarkers: hunks.length > 0,
    malformed: false,
    parseable: hunks.length > 0,
    hunks,
    segments,
    text,
    eol,
  };
}

function hunkEol(hunk, fallbackEol) {
  const first = hunk.localLines?.[0]?.eol
    || hunk.remoteLines?.[0]?.eol
    || hunk.baseLines?.[0]?.eol
    || '';
  return first || fallbackEol || '\n';
}

/** Text inserted when keeping both sides of one hunk (local first, then remote). */
export function getHunkBothText(parsed, hunk) {
  const local = hunk.local ?? '';
  const remote = hunk.remote ?? '';
  if (!local && !remote) return '';
  let head = local;
  if (head && remote && !head.endsWith('\n')) {
    head += hunkEol(hunk, parsed?.eol);
  }
  return `${head}${remote}`;
}

function resolveHunk(hunk, resolution, parsed) {
  if (resolution && typeof resolution === 'object') {
    if (resolution.choice === 'edited' || typeof resolution.text === 'string') {
      return String(resolution.text ?? '');
    }
    return resolveHunk(hunk, resolution.choice, parsed);
  }
  if (resolution === 'local') return hunk.local;
  if (resolution === 'remote') return hunk.remote;
  if (resolution === 'both') return getHunkBothText(parsed, hunk);
  throw new Error(`Unknown conflict hunk resolution: ${String(resolution)}`);
}

/** Reassemble the complete file from per-hunk resolutions. */
export function buildResolvedText(parsed, resolutions = []) {
  if (!parsed?.parseable) return parsed?.text ?? '';
  const out = [];
  for (const segment of parsed.segments) {
    if (segment.type === 'text') {
      out.push(linesToString(segment.lines));
    } else if (segment.type === 'hunk') {
      const hunk = parsed.hunks[segment.index];
      const resolution = resolutions[segment.index];
      if (resolution === null || resolution === undefined) {
        throw new Error(`Missing resolution for conflict hunk ${segment.index + 1}`);
      }
      out.push(resolveHunk(hunk, resolution, parsed));
    }
  }
  return out.join('');
}

function extractKeyValues(lines = []) {
  const values = new Map();
  for (const line of lines) {
    const content = typeof line === 'string' ? line : line.content ?? '';
    const trimmed = content.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed === '---') continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) continue;
    let key = null;
    let value = null;
    let match = content.match(/^\s*(?:export\s+)?["']([^"']+)["']\s*[:=]\s*(.+?)\s*,?\s*$/u);
    if (match) {
      [, key, value] = match;
    } else {
      match = content.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*(.+?)\s*,?\s*$/u);
      if (!match) continue;
      [, key, value] = match;
    }
    if (!key || value === undefined) continue;
    if (!values.has(key)) values.set(key, value);
  }
  return values;
}

/**
 * Heuristic warnings for keeping both sides of a hunk: duplicate config keys with
 * differing values, or two JSON fragments that would be invalid when concatenated.
 */
export function detectKeepBothRisks(hunk) {
  const warnings = [];
  const localKeys = extractKeyValues(hunk.localLines);
  const remoteKeys = extractKeyValues(hunk.remoteLines);
  for (const [key, localValue] of localKeys.entries()) {
    if (!remoteKeys.has(key)) continue;
    const remoteValue = remoteKeys.get(key);
    if (localValue !== remoteValue) {
      warnings.push(`same key "${key}" modified differently on both sides`);
    }
  }
  const localTrim = (hunk.local ?? '').trim();
  const remoteTrim = (hunk.remote ?? '').trim();
  if (localTrim.startsWith('{') && remoteTrim.startsWith('{')) {
    let localValid = false;
    let remoteValid = false;
    try {
      JSON.parse(localTrim);
      localValid = true;
    } catch {
      // local fragment alone is not valid JSON
    }
    try {
      JSON.parse(remoteTrim);
      remoteValid = true;
    } catch {
      // remote fragment alone is not valid JSON
    }
    if (localValid && remoteValid) {
      let combinedValid = false;
      try {
        JSON.parse(getHunkBothText({ eol: '\n' }, hunk).trim());
        combinedValid = true;
      } catch {
        // concatenating two valid JSON values is usually invalid
      }
      if (!combinedValid) {
        warnings.push('both sides edit the same JSON object — keeping both may be invalid syntax');
      }
    }
  }
  return warnings;
}

/** Concise per-hunk choices summary used in the Level 1 staged badge. */
export function summarizeChoices(choices = []) {
  const labels = {
    local: 'local',
    remote: 'remote',
    both: 'both',
    edited: 'edited',
  };
  const seen = [];
  for (const raw of choices) {
    const choice = typeof raw === 'string' ? raw : raw?.choice;
    const label = labels[choice] ?? (choice ? String(choice) : null);
    if (label && !seen.includes(label)) seen.push(label);
  }
  return seen.join(' + ') || 'resolved';
}
