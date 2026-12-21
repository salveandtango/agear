import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IGNORED_DIR_NAMES, isBinaryBuffer } from './safety.mjs';
import { formatInlineOrBulletList, isColorEnabled, stripControlChars } from './ui.mjs';

/**
 * Pure-JS unified diff generator for readable previews of AI merge proposals and local edits.
 */

function colorize(line, code) {
  return isColorEnabled() ? `\x1b[${code}m${line}\x1b[0m` : line;
}

function lcsOps(a, b) {
  const n = a.length;
  const m = b.length;
  // Guard against extreme files in diff preview by falling back to whole-file replace.
  if (n * m > 4_000_000) {
    return [
      ...a.map(line => ({ type: '-', line })),
      ...b.map(line => ({ type: '+', line })),
    ];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const next = dp[i + 1];
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) row[j] = next[j + 1] + 1;
      else row[j] = next[j] >= row[j + 1] ? next[j] : row[j + 1];
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i], aLine: i + 1, bLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: '-', line: a[i], aLine: i + 1, bLine: j + 1 });
      i++;
    } else {
      ops.push({ type: '+', line: b[j], aLine: i + 1, bLine: j + 1 });
      j++;
    }
  }
  while (i < n) ops.push({ type: '-', line: a[i++], aLine: i, bLine: j + 1 });
  while (j < m) ops.push({ type: '+', line: b[j++], aLine: i + 1, bLine: j });
  return ops;
}

function toDiffLines(text) {
  if (!text.length) return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function formatUnifiedDiff(oldText, newText, { oldLabel = 'before', newLabel = 'after', context = 3 } = {}) {
  const safeOld = stripControlChars(oldText, { preserveNewlines: true });
  const safeNew = stripControlChars(newText, { preserveNewlines: true });
  const safeOldLabel = stripControlChars(oldLabel);
  const safeNewLabel = stripControlChars(newLabel);
  if (safeOld === safeNew) return '(no changes)';
  let a = toDiffLines(safeOld);
  let b = toDiffLines(safeNew);
  if (a.length === b.length && a.every((line, idx) => line === b[idx])) {
    a = safeOld.length ? safeOld.split('\n') : [];
    b = safeNew.length ? safeNew.split('\n') : [];
  }
  const ops = lcsOps(a, b);

  // Find changed indices and group into hunks with context lines.
  const changed = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== ' ') changed.push(idx);
  }
  if (!changed.length) return '(no changes)';

  const hunks = [];
  let start = Math.max(0, changed[0] - context);
  let end = Math.min(ops.length - 1, changed[0] + context);
  for (let k = 1; k < changed.length; k++) {
    const nextStart = Math.max(0, changed[k] - context);
    const nextEnd = Math.min(ops.length - 1, changed[k] + context);
    if (nextStart <= end + 1) {
      end = nextEnd;
    } else {
      hunks.push([start, end]);
      start = nextStart;
      end = nextEnd;
    }
  }
  hunks.push([start, end]);

  const out = [
    colorize(`--- ${safeOldLabel}`, '37'),
    colorize(`+++ ${safeNewLabel}`, '37'),
  ];

  for (const [hStart, hEnd] of hunks) {
    const slice = ops.slice(hStart, hEnd + 1);
    const aStart = slice[0].aLine ?? 1;
    const bStart = slice[0].bLine ?? 1;
    const aCount = slice.filter(o => o.type !== '+').length;
    const bCount = slice.filter(o => o.type !== '-').length;
    out.push(colorize(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`, '33'));
    for (const op of slice) {
      const text = `${op.type}${op.line}`;
      if (op.type === '+') out.push(colorize(text, '32'));
      else if (op.type === '-') out.push(colorize(text, '31'));
      else out.push(text);
    }
  }

  return out.join('\n');
}

function collectFiles(rootDir) {
  const map = new Map();
  function walk(dir, prefix) {
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      const full = join(dir, name);
      const info = lstatSync(full);
      if (info.isDirectory()) walk(full, rel);
      else if (info.isFile()) map.set(rel, full);
    }
  }
  walk(rootDir, '');
  return map;
}

/**
 * Produce a concise human-readable diff summary + unified text diffs between two directories
 * (used to explain unmanaged-conflict on apply without overwriting anything).
 */
export function formatDirectoryDiff(localDir, repoDir, { localLabel = 'local', repoLabel = 'repo', maxDiffLines = 36 } = {}) {
  const localFiles = collectFiles(localDir);
  const repoFiles = collectFiles(repoDir);
  const allNames = [...new Set([...localFiles.keys(), ...repoFiles.keys()])].sort();

  const onlyLocal = [];
  const onlyRepo = [];
  const modified = [];

  for (const rel of allNames) {
    const l = localFiles.get(rel);
    const r = repoFiles.get(rel);
    if (l && !r) {
      onlyLocal.push(rel);
    } else if (!l && r) {
      onlyRepo.push(rel);
    } else {
      const lb = readFileSync(l);
      const rb = readFileSync(r);
      if (!lb.equals(rb)) {
        modified.push({ rel, lb, rb });
      }
    }
  }

  const lines = [];
  if (onlyLocal.length) {
    lines.push(...formatInlineOrBulletList(`only in ${localLabel}:`, onlyLocal, {
      width: null,
      indent: '    ',
      limit: 6,
      inlineMax: 1,
      formatItem: rel => stripControlChars(rel),
    }));
  }
  if (onlyRepo.length) {
    lines.push(...formatInlineOrBulletList(`only in ${repoLabel}:`, onlyRepo, {
      width: null,
      indent: '    ',
      limit: 6,
      inlineMax: 1,
      formatItem: rel => stripControlChars(rel),
    }));
  }
  if (modified.length) {
    lines.push(...formatInlineOrBulletList(`modified (${modified.length}):`, modified, {
      width: null,
      indent: '    ',
      limit: 6,
      inlineMax: 1,
      formatItem: m => stripControlChars(m.rel),
    }));
    let budget = maxDiffLines;
    for (const item of modified) {
      if (budget <= 0) break;
      if (isBinaryBuffer(item.lb) || isBinaryBuffer(item.rb)) {
        lines.push(`    [binary diff] ${item.rel} (${item.lb.length} B vs ${item.rb.length} B)`);
        continue;
      }
      const diff = formatUnifiedDiff(item.lb.toString('utf8'), item.rb.toString('utf8'), {
        oldLabel: `${localLabel}/${item.rel}`,
        newLabel: `${repoLabel}/${item.rel}`,
        context: 2,
      });
      const diffLines = diff.split('\n');
      const shown = diffLines.slice(0, budget);
      for (const dl of shown) lines.push(`    ${dl}`);
      if (diffLines.length > budget) {
        lines.push(`    ... (${diffLines.length - budget} more diff lines truncated)`);
      }
      budget -= shown.length;
    }
  }
  return lines.join('\n');
}
