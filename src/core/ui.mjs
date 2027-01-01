// Lightweight zero-dependency terminal styling helper.
// Automatically disables ANSI codes in non-TTY / test / NO_COLOR environments
// unless FORCE_COLOR is explicitly enabled.

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  white: '\x1b[37m',
};

let stdoutColorOverride = null;

export function setStdoutColorOverride(enabled) {
  stdoutColorOverride = enabled === null || enabled === undefined ? null : Boolean(enabled);
}

export function isColorEnabled(stream = process.stdout) {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== '') {
    return force !== '0' && force.toLowerCase() !== 'false';
  }
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.TERM === 'dumb') return false;
  if (stream === process.stdout && stdoutColorOverride !== null) {
    return stdoutColorOverride;
  }
  return Boolean(stream?.isTTY);
}

function wrap(codes, text) {
  if (!text) return '';
  if (!isColorEnabled()) return String(text);
  return `${codes}${text}${ANSI.reset}`;
}

/** Strip terminal control sequences (OSC, DCS/PM/APC, CSI, 2-byte ESC, and C0/C1 control characters). */
export function stripControlChars(value, { preserveNewlines = false } = {}) {
  let out = String(value ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b[P^_][\s\S]*?(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\x1b[@-Z\\-_]/gu, '');
  if (preserveNewlines) {
    return out.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, '');
  }
  return out.replace(/[\x00-\x1f\x7f-\x9f]/gu, '');
}

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b[P^_][\s\S]*?(?:\x07|\x1b\\)/gu, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '')
    .replace(/\x1b[@-Z\\-_]/gu, '');
}

export function visibleLength(text) {
  return stripAnsi(text ?? '').length;
}

/** Pad a (possibly ANSI-styled) string to a visible column width. */
export function padVisible(text, width, align = 'left') {
  const str = String(text ?? '');
  const pad = Math.max(0, width - visibleLength(str));
  if (pad === 0) return str;
  const spaces = ' '.repeat(pad);
  return align === 'right' ? `${spaces}${str}` : `${str}${spaces}`;
}

/** Truncate a string to a visible width while preserving ANSI SGR styling when possible. */
export function truncateVisible(text, maxWidth) {
  const str = String(text ?? '');
  const cap = Math.max(0, maxWidth);
  if (cap === 0) return '';
  const plain = stripAnsi(str);
  if (plain.length <= cap) return str;
  if (cap === 1) return '…';

  const limit = cap - 1;
  const sgrRe = /\x1b\[[0-9;]*m/gu;
  let out = '';
  let visible = 0;
  let hasSgr = false;
  let lastIndex = 0;

  for (const m of str.matchAll(sgrRe)) {
    const chunk = stripAnsi(str.slice(lastIndex, m.index));
    for (const ch of chunk) {
      if (visible >= limit) break;
      out += ch;
      visible += 1;
    }
    if (visible >= limit) break;
    out += m[0];
    hasSgr = true;
    lastIndex = m.index + m[0].length;
  }

  if (visible < limit && lastIndex < str.length) {
    const tail = stripAnsi(str.slice(lastIndex));
    for (const ch of tail) {
      if (visible >= limit) break;
      out += ch;
      visible += 1;
    }
  }

  return `${out}…${hasSgr ? ANSI.reset : ''}`;
}

/**
 * Resolve usable terminal column width for CLI wrapping (falls back cleanly for non-TTY).
 */
export function getTerminalWidth({ columns, stream = process.stdout, fallback = 80, min = 40, max = 140 } = {}) {
  const raw = columns ?? stream?.columns;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.max(min, Math.min(Math.floor(parsed), max));
  }
  return fallback;
}

const ORPHAN_LEADING_PUNCT_RE = /^[,.;:)\]}]/u;

function tokenizeStyledLine(segment) {
  const ansiRe = /^\x1b\[[0-9;]*m$/u;
  const chars = [];
  let currentStyle = '';
  for (const match of segment.matchAll(/\x1b\[[0-9;]*m|[\s\S]/gu)) {
    const token = match[0];
    if (ansiRe.test(token)) {
      if (token === ANSI.reset || token === '\x1b[m') currentStyle = '';
      else currentStyle += token;
      continue;
    }
    chars.push({ text: token, style: currentStyle });
  }
  return chars;
}

function renderStyledChars(chars) {
  let result = '';
  let currentStyle = '';
  for (const ch of chars) {
    if (ch.style !== currentStyle) {
      if (currentStyle) result += ANSI.reset;
      if (ch.style) result += ch.style;
      currentStyle = ch.style;
    }
    result += ch.text;
  }
  if (currentStyle) result += ANSI.reset;
  return result;
}

function findWordWrapEnd(chars, idx, end) {
  if (end >= chars.length || /\s/u.test(chars[end].text)) return end;
  let firstNonSpace = idx;
  while (firstNonSpace < end && /\s/u.test(chars[firstNonSpace].text)) {
    firstNonSpace += 1;
  }
  let searchFrom = end - 1;
  while (searchFrom > firstNonSpace) {
    let space = -1;
    for (let j = searchFrom; j > firstNonSpace; j -= 1) {
      if (/\s/u.test(chars[j].text)) {
        space = j;
        break;
      }
    }
    if (space <= firstNonSpace) break;
    let nextNonSpace = space + 1;
    while (nextNonSpace < chars.length && /\s/u.test(chars[nextNonSpace].text)) {
      nextNonSpace += 1;
    }
    if (nextNonSpace < chars.length && ORPHAN_LEADING_PUNCT_RE.test(chars[nextNonSpace].text)) {
      let prevWordEnd = space;
      while (prevWordEnd > firstNonSpace && /\s/u.test(chars[prevWordEnd - 1].text)) {
        prevWordEnd -= 1;
      }
      searchFrom = prevWordEnd - 1;
      continue;
    }
    return space;
  }
  return end;
}

/**
 * Wrap a potentially ANSI-styled line to a visible width, preferring whitespace
 * boundaries, avoiding orphaned leading punctuation, and optionally applying a
 * hanging indent on continuation lines.
 */
export function wrapVisible(text, width, { maxLines = Infinity, hangingIndent = 0 } = {}) {
  const max = Math.max(1, Math.floor(Number(width) || 1));
  const hang = Math.max(0, Math.floor(Number(hangingIndent) || 0));
  const contPrefix = hang > 0 ? ' '.repeat(hang) : '';
  const contWidth = hang > 0 ? Math.max(12, max - hang) : max;
  const raw = String(text ?? '');
  if (!raw) return [''];

  const out = [];
  for (const segment of raw.split(/\r?\n/u)) {
    if (out.length >= maxLines) break;
    if (stripAnsi(segment).length <= max) {
      out.push(segment);
      continue;
    }
    const chars = tokenizeStyledLine(segment);
    let idx = 0;
    let isFirst = true;
    while (idx < chars.length && out.length < maxLines) {
      const avail = isFirst ? max : contWidth;
      const limit = Math.min(chars.length, idx + avail);
      const end = findWordWrapEnd(chars, idx, limit);
      let sliceEnd = end;
      if (end < chars.length) {
        while (sliceEnd > idx && /\s/u.test(chars[sliceEnd - 1].text)) {
          sliceEnd -= 1;
        }
      }
      const rendered = renderStyledChars(chars.slice(idx, sliceEnd));
      out.push(isFirst ? rendered : `${contPrefix}${rendered}`);
      isFirst = false;
      idx = end;
      while (idx < chars.length && /\s/u.test(chars[idx].text)) idx += 1;
    }
  }
  return out.length ? out : [''];
}

/**
 * Wrap `body` after `prefix` so continuation lines align to `continuationIndent`.
 */
export function wrapIndented(prefix, body, { width = getTerminalWidth(), continuationIndent } = {}) {
  const max = Math.max(12, Math.floor(Number(width) || 80));
  const pre = String(prefix ?? '');
  const text = String(body ?? '');
  const preWidth = visibleLength(pre);
  const cont = continuationIndent !== undefined ? String(continuationIndent) : ' '.repeat(preWidth);
  const contWidth = visibleLength(cont);

  if (!text) return [pre.trimEnd()];
  if (preWidth + visibleLength(text) <= max) return [`${pre}${text}`];

  const firstAvail = Math.max(12, max - preWidth);
  const nextAvail = Math.max(12, max - contWidth);

  if (contWidth === preWidth) {
    const wrapped = wrapVisible(text, firstAvail);
    return wrapped.map((line, idx) => (idx === 0 ? `${pre}${line}` : `${cont}${line}`));
  }

  const chars = tokenizeStyledLine(text);
  const firstTokenEnd = (() => {
    let i = 0;
    while (i < chars.length && /\s/u.test(chars[i].text)) i += 1;
    while (i < chars.length && !/\s/u.test(chars[i].text)) i += 1;
    return i;
  })();

  if (pre.trim() && firstTokenEnd > firstAvail && firstTokenEnd <= nextAvail) {
    const wrapped = wrapVisible(text, nextAvail);
    return [pre.trimEnd(), ...wrapped.map(line => `${cont}${line}`)];
  }

  const out = [];
  let idx = 0;
  let isFirst = true;
  while (idx < chars.length) {
    const avail = isFirst ? firstAvail : nextAvail;
    const limit = Math.min(chars.length, idx + avail);
    const end = findWordWrapEnd(chars, idx, limit);
    let sliceEnd = end;
    if (end < chars.length) {
      while (sliceEnd > idx && /\s/u.test(chars[sliceEnd - 1].text)) sliceEnd -= 1;
    }
    const rendered = renderStyledChars(chars.slice(idx, sliceEnd));
    out.push(isFirst ? `${pre}${rendered}` : `${cont}${rendered}`);
    isFirst = false;
    idx = end;
    while (idx < chars.length && /\s/u.test(chars[idx].text)) idx += 1;
  }
  return out.length ? out : [pre.trimEnd()];
}

/**
 * Pack indivisible ANSI-styled tokens after `prefix`, wrapping cleanly between
 * tokens onto continuation lines prefixed with `continuationIndent`.
 */
export function wrapTokenList(prefix, tokens, { width = getTerminalWidth(), continuationIndent, joiner = ' ' } = {}) {
  const max = Math.max(12, Math.floor(Number(width) || 80));
  const pre = String(prefix ?? '');
  const list = (tokens ?? []).map(tok => String(tok ?? '')).filter(Boolean);
  if (!list.length) return [pre.trimEnd()];

  const preWidth = visibleLength(pre);
  const cont = continuationIndent !== undefined ? String(continuationIndent) : ' '.repeat(preWidth);
  const contWidth = visibleLength(cont);
  const joinerWidth = visibleLength(joiner);

  const lines = [];
  let current = pre;
  let currentWidth = preWidth;
  let hasTokenOnLine = false;

  for (const tok of list) {
    const tokWidth = visibleLength(tok);
    const needed = hasTokenOnLine ? joinerWidth + tokWidth : tokWidth;

    if (currentWidth + needed <= max) {
      current += hasTokenOnLine ? `${joiner}${tok}` : tok;
      currentWidth += needed;
      hasTokenOnLine = true;
      continue;
    }

    if (!hasTokenOnLine) {
      if (pre.trim() && contWidth + tokWidth <= max) {
        lines.push(pre.trimEnd());
        current = `${cont}${tok}`;
        currentWidth = contWidth + tokWidth;
        hasTokenOnLine = true;
        continue;
      }
      const fallbackAvail = Math.max(12, max - contWidth);
      const chunks = wrapVisible(tok, fallbackAvail);
      if (pre.trim()) {
        lines.push(pre.trimEnd());
        for (const chunk of chunks.slice(0, -1)) lines.push(`${cont}${chunk}`);
        const last = chunks.at(-1);
        current = `${cont}${last}`;
        currentWidth = contWidth + visibleLength(last);
      } else {
        for (const chunk of chunks.slice(0, -1)) lines.push(`${cont}${chunk}`);
        const last = chunks.at(-1);
        current = `${cont}${last}`;
        currentWidth = contWidth + visibleLength(last);
      }
      hasTokenOnLine = true;
      continue;
    }

    lines.push(current);
    if (contWidth + tokWidth <= max) {
      current = `${cont}${tok}`;
      currentWidth = contWidth + tokWidth;
    } else {
      const chunks = wrapVisible(tok, Math.max(12, max - contWidth));
      for (const chunk of chunks.slice(0, -1)) lines.push(`${cont}${chunk}`);
      const last = chunks.at(-1);
      current = `${cont}${last}`;
      currentWidth = contWidth + visibleLength(last);
    }
    hasTokenOnLine = true;
  }

  if (current) lines.push(current);
  return lines;
}

export const style = {
  bold: text => wrap(ANSI.bold, text),
  dim: text => wrap(ANSI.dim, text),
  white: text => wrap(ANSI.white, text),
  gray: text => wrap(ANSI.dim, text),
  cyan: text => wrap(ANSI.white, text),
  green: text => wrap(ANSI.green, text),
  yellow: text => wrap(ANSI.yellow, text),
  red: text => wrap(ANSI.red, text),
  magenta: text => wrap(ANSI.yellow, text),
  title: text => wrap(ANSI.bold + ANSI.white, text),
  focus: text => wrap(ANSI.bold + ANSI.yellow, text),
  heading: text => wrap(ANSI.bold + ANSI.white, text),
  cmd: text => wrap(ANSI.white, text),
  path: text => wrap(ANSI.white, text),
  ok: text => wrap(ANSI.green, text),
  warn: text => wrap(ANSI.yellow, text),
  err: text => wrap(ANSI.red, text),
  boldGreen: text => wrap(ANSI.green, text),
  boldYellow: text => wrap(ANSI.yellow, text),
  boldRed: text => wrap(ANSI.red, text),
};

export const SYMBOLS = Object.freeze({
  ok: '✓',
  warn: '!',
  err: '×',
  info: '•',
  bullet: '•',
  arrow: '→',
});

export const icon = {
  ok: () => style.ok(SYMBOLS.ok),
  warn: () => style.warn(SYMBOLS.warn),
  err: () => style.err(SYMBOLS.err),
  info: () => style.white(SYMBOLS.info),
  bullet: () => style.dim(SYMBOLS.bullet),
  arrow: () => style.dim(SYMBOLS.arrow),
};

/**
 * 2-line geometric block-pixel wordmark for `agear` (2 lines tall, 19 columns wide).
 */
export const AGEAR_ASCII_ICON_LINES = Object.freeze([
  '▄▀█ █▀▀ █▀▀ ▄▀█ █▀█',
  '█▀█ █▄█ ██▄ █▀█ █▀▄',
]);

export const AGEAR_ASCII_ICON_WIDTH = 19;

/** Render one styled line of the canonical `agear` pixel wordmark without trailing whitespace. */
export function renderStyledAsciiIconLine(index) {
  const line = AGEAR_ASCII_ICON_LINES[index];
  return line ? style.title(line) : '';
}

/**
 * Pair the 2-line `agear` pixel wordmark with aligned right-hand metadata lines,
 * automatically stacking vertically on narrow terminals (< 64 columns).
 */
export function renderAsciiBrandLines(rightLines = [], { indent = '  ', gap = '   ', columns = 100 } = {}) {
  const rows = [];
  if (columns && columns < 64) {
    for (let i = 0; i < AGEAR_ASCII_ICON_LINES.length; i += 1) {
      rows.push(`${indent}${renderStyledAsciiIconLine(i)}`);
    }
    const cleanRight = rightLines.filter(Boolean);
    if (cleanRight.length > 0) {
      for (const line of cleanRight) {
        rows.push(`${indent}${line}`);
      }
    }
    return rows;
  }

  const total = Math.max(AGEAR_ASCII_ICON_LINES.length, rightLines.length);
  for (let i = 0; i < total; i += 1) {
    const rawIcon = AGEAR_ASCII_ICON_LINES[i] ?? '';
    const styledIcon = i < AGEAR_ASCII_ICON_LINES.length ? renderStyledAsciiIconLine(i) : '';
    const right = rightLines[i] ?? '';
    if (right) {
      const pad = ' '.repeat(Math.max(0, AGEAR_ASCII_ICON_WIDTH - rawIcon.length));
      rows.push(`${indent}${styledIcon}${pad}${gap}${right}`);
    } else if (styledIcon) {
      rows.push(`${indent}${styledIcon}`);
    } else {
      rows.push('');
    }
  }
  return rows;
}

export function section(title) {
  return style.heading(title);
}

export function callout(title, bodyLines, tone = 'info', { width = getTerminalWidth() } = {}) {
  const colorBar = tone === 'warn'
    ? style.yellow('│')
    : tone === 'err'
      ? style.red('│')
      : tone === 'ok'
        ? style.green('│')
        : style.dim('│');
  const titleStyled = tone === 'warn'
    ? style.yellow(title)
    : tone === 'err'
      ? style.red(title)
      : tone === 'ok'
        ? style.green(title)
        : style.white(title);

  const innerWidth = Math.max(20, width - 2);
  const out = wrapVisible(titleStyled, innerWidth).map(line => `${colorBar} ${line}`);
  for (const rawLine of bodyLines) {
    for (const line of String(rawLine ?? '').split(/\r?\n/u)) {
      if (!line) {
        out.push(colorBar);
        continue;
      }
      const plain = stripAnsi(line);
      let hangingIndent = 0;
      const labelMatch = /^(\s*(?:Manual|Ask AI):\s+)/u.exec(plain)
        ?? /^(\s*(?:[•!×✓→\-]\s+|\d+\.\s+))/u.exec(plain)
        ?? /^(\s+)/u.exec(plain);
      if (labelMatch && innerWidth - labelMatch[1].length >= 24) {
        hangingIndent = labelMatch[1].length;
      }
      for (const wrapped of wrapVisible(line, innerWidth, { hangingIndent })) {
        out.push(`${colorBar} ${wrapped}`);
      }
    }
  }
  return out.join('\n');
}

export function kv(label, value) {
  return `${style.dim(label)} ${value}`;
}

export function aiPromptLine(prompt) {
  return `${style.dim('Ask AI:')}  ${style.white(`"${prompt}"`)}`;
}

/** Return true when `needle` is empty or matches all whitespace-separated tokens across fields case-insensitively. */
export function matchesQuery(needle, fields) {
  if (!needle) return true;
  const tokens = String(needle).trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!tokens.length) return true;
  const haystacks = fields
    .filter(field => typeof field === 'string' && field.length > 0)
    .map(field => field.toLowerCase());
  return tokens.every(tok => haystacks.some(h => h.includes(tok)));
}

/** Format up to `limit` items joined by `separator`, appending ` (+N more)` when truncated. */
export function formatSampleList(
  items,
  limit = 5,
  formatItem = item => String(item),
  { separator = ', ', dimMore = false } = {},
) {
  const head = items.slice(0, limit).map(formatItem).join(separator);
  if (items.length <= limit) return head;
  const more = ` (+${items.length - limit} more)`;
  return `${head}${dimMore ? style.dim(more) : more}`;
}

/**
 * Format items as a clean vertical bulleted list with optional truncation cap
 * and hanging-indent wrapping. Pass `width: null` when feeding into `callout(...)`
 * so lines wrap once without double-wrapping.
 */
export function formatBulletList(
  items,
  {
    width = getTerminalWidth(),
    indent = '',
    limit = 10,
    bullet = icon.bullet(),
    formatItem = item => style.white(stripControlChars(item)),
  } = {},
) {
  if (!items?.length) return [];
  const shown = Number.isFinite(limit) ? items.slice(0, limit) : items;
  const lines = [];
  const prefix = `${indent}  ${bullet} `;
  const cont = `${indent}    `;
  for (const item of shown) {
    const formatted = formatItem(item);
    if (width === null) {
      lines.push(`${prefix}${formatted}`);
    } else {
      lines.push(...wrapIndented(prefix, formatted, { width, continuationIndent: cont }));
    }
  }
  if (items.length > shown.length) {
    lines.push(`${indent}  ${style.dim(`… (+${items.length - shown.length} more)`)}`);
  }
  return lines;
}

/**
 * Render single-item summaries inline (compact) and multi-item lists vertically
 * with `•` bullets and a cap so hyphenated names never wrap into comma walls.
 */
export function formatInlineOrBulletList(
  header,
  items,
  {
    width = getTerminalWidth(),
    indent = '',
    limit = 8,
    inlineMax = 1,
    bullet = icon.bullet(),
    formatItem = item => style.white(stripControlChars(item)),
  } = {},
) {
  if (!items?.length) return [];
  if (items.length <= inlineMax) {
    const formatted = items.map(formatItem).join(style.dim(', '));
    const head = `${indent}${header}`;
    if (width === null) return [`${head} ${formatted}`];
    return wrapIndented(`${head} `, formatted, { width, continuationIndent: `${indent}  ` });
  }
  return [
    `${indent}${header}`,
    ...formatBulletList(items, { width, indent, limit, bullet, formatItem }),
  ];
}

/**
 * Format upstream update entries as an aligned vertical list on wide terminals
 * and clean 2-line hanging-indent entries on narrow terminals (hashes never split).
 */
export function formatUpstreamUpdateList(
  updates,
  { width = getTerminalWidth(), indent = '', limit = 10, formatLabel = id => id, showSource = false } = {},
) {
  if (!updates?.length) return [];
  const shown = Number.isFinite(limit) ? updates.slice(0, limit) : updates;
  const rows = shown.map(u => {
    const label = stripControlChars(formatLabel(u.id));
    const from = stripControlChars(u.from);
    const to = stripControlChars(u.to);
    const source = showSource && u.source ? stripControlChars(u.source) : '';
    const revPlain = `${from} ${SYMBOLS.arrow} ${to}`;
    const sourcePlain = source ? `(${source})` : '';
    return { label, from, to, revPlain, sourcePlain };
  });

  const nameColWidth = Math.min(32, Math.max(...rows.map(r => r.label.length)));
  const revColWidth = Math.max(...rows.map(r => r.revPlain.length));
  const rowPrefixLen = indent.length + 4; // `${indent}  • `
  const subIndent = `${indent}    `;
  const maxAlignedRowLen = Math.max(...rows.map(r =>
    rowPrefixLen
      + Math.max(nameColWidth, r.label.length)
      + 2
      + (r.sourcePlain ? revColWidth + 2 + r.sourcePlain.length : r.revPlain.length),
  ));
  const useWideTable = maxAlignedRowLen <= width;
  const lines = [];

  for (const r of rows) {
    const namePad = ' '.repeat(Math.max(0, nameColWidth - r.label.length));
    const revPad = ' '.repeat(Math.max(0, revColWidth - r.revPlain.length));
    const revStyled = `${style.dim(r.from)} ${icon.arrow()} ${style.yellow(r.to)}`;
    if (useWideTable) {
      const tail = r.sourcePlain ? `${revPad}  ${style.dim(r.sourcePlain)}` : '';
      lines.push(`${indent}  ${icon.bullet()} ${style.white(r.label)}${namePad}  ${revStyled}${tail}`);
    } else {
      lines.push(...wrapIndented(`${indent}  ${icon.bullet()} `, style.white(r.label), {
        width,
        continuationIndent: subIndent,
      }));
      const detailTokens = [revStyled, ...(r.sourcePlain ? [style.dim(r.sourcePlain)] : [])];
      lines.push(...wrapTokenList(subIndent, detailTokens, {
        width,
        continuationIndent: subIndent,
      }));
    }
  }

  if (updates.length > shown.length) {
    lines.push(`${indent}  ${style.dim(`… (+${updates.length - shown.length} more)`)}`);
  }
  return lines;
}

export function formatActionTag(action) {
  switch (action) {
    case 'link':
    case 'adopt-link':
    case 'migrate-link':
    case 'install':
    case 'copy':
    case 'adopt-copy':
    case 'copy-dir':
    case 'relink-dir':
    case 'restore-copy':
    case 'keep-copy':
    case 'add':
      return style.green(action);
    case 'updated':
    case 'refresh':
    case 'relink':
    case 'update':
    case 'force-update':
    case 'unlink':
    case 'uninstall':
    case 'remove':
    case 'prune':
    case 'clear-state':
    case 'skipped-adoptable':
    case 'skipped-legacy':
    case 'skipped-jsonc':
    case 'stale-kept':
    case 'local-modified':
      return style.yellow(action);
    case 'conflict':
    case 'mcp-modified':
    case 'mcp-conflict':
      return style.red(action);
    default:
      return style.dim(action);
  }
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** Yield control back to the Node event loop so timer-driven UI spinners can render. */
export function yieldEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * Create a cooperative yield helper that only yields after `budgetMs` has elapsed
 * so tight loops stay fast while keeping timer-driven spinners smooth.
 */
export function createYielder(budgetMs = 25) {
  let lastYield = Date.now();
  return async function maybeYield(force = false) {
    const now = Date.now();
    if (force || now - lastYield >= budgetMs) {
      await yieldEventLoop();
      lastYield = Date.now();
    }
  };
}

/**
 * Lightweight live progress indicator written to stderr (only when TTY or explicit
 * `enabled: true` is passed). Frames advance strictly on the async timer interval
 * (never fake-stepping once per finished item). Always clears its transient line
 * on `stop()`, `succeed()`, or `fail()`.
 */
export function createProgress({ stream = process.stderr, enabled, onUpdate, intervalMs = 80 } = {}) {
  const active = enabled !== undefined
    ? Boolean(enabled)
    : Boolean(stream?.isTTY) && process.env.TERM !== 'dumb';

  let frameIdx = 0;
  let currentText = '';
  let timer = null;
  let rendered = false;
  let paused = false;

  const render = () => {
    if (!active || paused || !currentText) return;
    const frame = SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length];
    const useColor = isColorEnabled(stream);
    const prefix = useColor ? `${ANSI.white}${frame}${ANSI.reset}` : frame;
    const maxCols = Math.max(20, (stream?.columns || 80) - 4);
    const clipped = currentText.length > maxCols
      ? `${currentText.slice(0, maxCols - 1)}…`
      : currentText;
    const line = useColor ? `${prefix} ${ANSI.dim}${clipped}${ANSI.reset}` : `${prefix} ${clipped}`;
    stream.write(`\r\x1b[2K${line}`);
    rendered = true;
  };

  const tick = () => {
    if (!active || paused || !currentText) return;
    frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length;
    render();
  };

  const startTimer = () => {
    if (!timer) {
      timer = setInterval(tick, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
  };

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const clearLine = () => {
    if (active && rendered) {
      stream.write('\r\x1b[2K');
      rendered = false;
    }
  };

  const stop = () => {
    currentText = '';
    stopTimer();
    clearLine();
  };

  const finishLine = (glyph, colorCode, message) => {
    stop();
    if (!active || !message) return;
    const useColor = isColorEnabled(stream);
    const mark = useColor ? `${colorCode}${glyph}${ANSI.reset}` : glyph;
    stream.write(`${mark} ${message}\n`);
  };

  return {
    start(message) {
      frameIdx = 0;
      currentText = String(message ?? '');
      if (onUpdate) onUpdate(currentText);
      if (!active) return;
      paused = false;
      render();
      startTimer();
    },
    update(message) {
      currentText = String(message ?? '');
      if (onUpdate) onUpdate(currentText);
      if (!active) return;
      paused = false;
      render();
      startTimer();
    },
    pause() {
      paused = true;
      stopTimer();
      clearLine();
    },
    stop,
    succeed(message) {
      finishLine(SYMBOLS.ok, ANSI.green, message);
    },
    fail(message) {
      finishLine(SYMBOLS.err, ANSI.red, message);
    },
  };
}

/**
 * Simple singular/plural helper eliminating `(s)` hacks in user-facing text.
 */
export function plural(count, singular, pluralForm = `${singular}s`) {
  return Number(count) === 1 ? singular : pluralForm;
}

/**
 * Human-friendly path display helper for TUI chrome:
 * - Replaces `$HOME` prefix with `~`
 * - Strips `/private/var/.../T/...` and `/tmp/...` noise cleanly
 * - Middle-truncates long paths while preserving the last 2 segments
 */
export function displayPath(rawPath, homeDir = process.env.HOME || process.env.USERPROFILE || '', maxLen = 48) {
  let s = String(rawPath ?? '').replace(/\\/gu, '/');
  if (!s) return '';
  if (homeDir) {
    const normHome = String(homeDir).replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (normHome && s === normHome) return '~';
    if (normHome && s.startsWith(`${normHome}/`)) {
      s = `~${s.slice(normHome.length)}`;
    }
  }
  // Strip noisy OS temp prefixes (/private/var/folders/.../T/..., /var/folders/.../T/..., /tmp/...)
  s = s.replace(/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/(?:[^/]+\/)?/u, '…/');
  s = s.replace(/^\/(?:private\/)?tmp\/(?:[^/]+\/)?/u, '…/');
  if (s.length <= maxLen) return s;
  const parts = s.split('/').filter(Boolean);
  if (parts.length <= 2) return truncateVisible(s, maxLen);
  const tail = parts.slice(-2).join('/');
  const head = s.startsWith('~/') ? '~/' : (s.startsWith('…/') ? '…/' : (s.startsWith('/') ? '/' : ''));
  const candidate = `${head}…/${tail}`;
  return candidate.length <= maxLen ? candidate : truncateVisible(candidate, maxLen);
}

/**
 * Format R4 command-first "Next steps" lines:
 *   Next steps
 *     <command>   <short explanation>
 */
export function formatNextSteps(entries = [], { indent = '  ' } = {}) {
  const valid = (Array.isArray(entries) ? entries : []).filter(e => e && e.command);
  if (!valid.length) return [];
  const maxCmd = Math.max(...valid.map(e => String(e.command).length));
  return [
    `${indent}${style.dim('Next steps')}`,
    ...valid.map(e => {
      const cmd = String(e.command).padEnd(maxCmd);
      return `${indent}  ${style.cmd(cmd)}${e.note ? `   ${style.dim(e.note)}` : ''}`;
    }),
  ];
}

const INTENTIONAL_ELLIPSIS_WORDS = new Set([
  'project', 'skill', 'share', 'repo', 'file', 'files', 'more', 'progress',
  'loading', 'checking', 'scanning', 'probing', 'syncing', 'fetching',
  'building', 'cloning', 'applying', 'join', 'search', 'add', 'edit',
  'remove', 'rename', 'move', 'create', 'open', 'settings', 'connect',
  'import', 'export', 'update', 'updating', 'wait', 'please',
]);

/**
 * Lint a rendered plain-text TUI frame for R2 violations:
 * - `(s)` placeholder plurals
 * - leaked internal enums (`needs-`, `stdio/`)
 * - shell env jargon (`$VISUAL`, `$EDITOR`)
 * - raw OS temp paths (`/private/`, `/tmp/`)
 * - mid-word truncation clipping (`(local-…`, `GITHUB_PERSO…`, etc.)
 * - vertical overflow beyond `maxRows`
 */
export function lintTuiFrame(text, { maxRows = 24 } = {}) {
  const plain = stripAnsi(String(text ?? ''));
  const errors = [];
  const forbidden = [
    { re: /\(s\)/u, name: 'placeholder plural "(s)"' },
    { re: /\bneeds-/u, name: 'internal enum "needs-*"' },
    { re: /stdio\//u, name: 'internal transport "stdio/"' },
    { re: /\$VISUAL/u, name: 'env jargon "$VISUAL"' },
    { re: /\$EDITOR/u, name: 'env jargon "$EDITOR"' },
    { re: /\/private\//u, name: 'raw path "/private/"' },
    { re: /\/tmp\//u, name: 'raw path "/tmp/"' },
  ];
  for (const rule of forbidden) {
    if (rule.re.test(plain)) {
      errors.push(`forbidden ${rule.name}`);
    }
  }
  // Detect mid-word truncation clipping (`local-…`, `GITHUB_PERSO…`, `footpri…`) while allowing intentional action ellipses.
  const ellipsisMatches = plain.matchAll(/([A-Za-z0-9_-]+)([…])/gu);
  for (const m of ellipsisMatches) {
    const token = m[1];
    const endsWithPunct = token.endsWith('-') || token.endsWith('_');
    const isAllCaps = /^[A-Z0-9_]{3,}$/u.test(token);
    const isAllowedWord = INTENTIONAL_ELLIPSIS_WORDS.has(token.toLowerCase());
    if (endsWithPunct || isAllCaps || !isAllowedWord) {
      errors.push(`mid-word clip "${token}…"`);
    }
  }
  if (maxRows > 0) {
    const lines = plain.replace(/\n$/u, '').split('\n');
    if (lines.length > maxRows) {
      errors.push(`frame height ${lines.length} exceeds ${maxRows} rows`);
    }
  }
  return errors;
}
