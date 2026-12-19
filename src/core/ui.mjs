// Lightweight zero-dependency terminal styling helper.
// Automatically disables ANSI codes in non-TTY / test / NO_COLOR environments
// unless FORCE_COLOR is explicitly enabled.

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  underline: '\x1b[4m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
};

export function isColorEnabled(stream = process.stdout) {
  const force = process.env.FORCE_COLOR;
  if (force !== undefined && force !== '') {
    return force !== '0' && force.toLowerCase() !== 'false';
  }
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.TERM === 'dumb') return false;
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
 * Wrap a potentially ANSI-styled line to a visible width, preferring spaces as
 * break points. Returns an array of lines (without adding trailing newlines).
 */
export function wrapVisible(text, width, { maxLines = Infinity } = {}) {
  const max = Math.max(1, Math.floor(Number(width) || 1));
  const raw = String(text ?? '');
  if (!raw) return [''];
  const ansiRe = /^\x1b\[[0-9;]*m$/u;
  const out = [];
  const renderChars = (chars) => {
    let result = '';
    let currentStyle = '';
    for (const ch of chars) {
      if (ch.style !== currentStyle) {
        result += `\x1b[0m${ch.style}`;
        currentStyle = ch.style;
      }
      result += ch.text;
    }
    if (currentStyle) result += ANSI.reset;
    return result;
  };

  for (const segment of raw.split(/\r?\n/u)) {
    if (out.length >= maxLines) break;
    if (stripAnsi(segment).length <= max) {
      out.push(segment);
      continue;
    }
    const chars = [];
    let style = '';
    for (const match of segment.matchAll(/\x1b\[[0-9;]*m|[\s\S]/gu)) {
      const token = match[0];
      if (ansiRe.test(token)) {
        if (token === ANSI.reset || token === '\x1b[m') style = '';
        else style += token;
        continue;
      }
      chars.push({ text: token, style });
    }
    let idx = 0;
    while (idx < chars.length && out.length < maxLines) {
      let end = Math.min(chars.length, idx + max);
      if (end < chars.length && !/\s/u.test(chars[end].text)) {
        let space = -1;
        for (let j = end - 1; j > idx; j -= 1) {
          if (/\s/u.test(chars[j].text)) {
            space = j;
            break;
          }
        }
        if (space > idx) end = space;
      }
      out.push(renderChars(chars.slice(idx, end)));
      idx = end;
      while (idx < chars.length && /\s/u.test(chars[idx].text)) idx += 1;
    }
  }
  return out.length ? out : [''];
}

export const style = {
  bold: text => wrap(ANSI.bold, text),
  dim: text => wrap(ANSI.dim, text),
  gray: text => wrap(ANSI.gray, text),
  cyan: text => wrap(ANSI.cyan, text),
  green: text => wrap(ANSI.green, text),
  yellow: text => wrap(ANSI.yellow, text),
  red: text => wrap(ANSI.red, text),
  magenta: text => wrap(ANSI.magenta, text),
  title: text => wrap(ANSI.bold + ANSI.cyan, text),
  focus: text => wrap(ANSI.bold + ANSI.cyan, text),
  heading: text => wrap(ANSI.bold + ANSI.white, text),
  cmd: text => wrap(ANSI.bold + ANSI.cyan, text),
  path: text => wrap(ANSI.dim + ANSI.cyan, text),
  ok: text => wrap(ANSI.green, text),
  warn: text => wrap(ANSI.yellow, text),
  err: text => wrap(ANSI.red, text),
  boldGreen: text => wrap(ANSI.bold + ANSI.green, text),
  boldYellow: text => wrap(ANSI.bold + ANSI.yellow, text),
  boldRed: text => wrap(ANSI.bold + ANSI.red, text),
};

export const icon = {
  ok: () => style.ok('✓'),
  warn: () => style.warn('!'),
  err: () => style.err('✗'),
  info: () => style.cyan('›'),
  bullet: () => style.dim('•'),
  arrow: () => style.dim('→'),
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

export function callout(title, bodyLines, tone = 'info') {
  const colorBar = tone === 'warn'
    ? style.yellow('│')
    : tone === 'err'
      ? style.red('│')
      : tone === 'ok'
        ? style.green('│')
        : style.cyan('│');
  const titleStyled = tone === 'warn'
    ? style.boldYellow(title)
    : tone === 'err'
      ? style.boldRed(title)
      : tone === 'ok'
        ? style.boldGreen(title)
        : style.title(title);

  const out = [`${colorBar} ${titleStyled}`];
  for (const line of bodyLines) {
    out.push(line ? `${colorBar} ${line}` : colorBar);
  }
  return out.join('\n');
}

export function kv(label, value) {
  return `${style.dim(label)} ${value}`;
}

export function aiPromptLine(prompt) {
  return `${style.bold('Ask AI:')}  ${style.cyan(`"${prompt}"`)}`;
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
      return style.green(action);
    case 'updated':
    case 'refresh':
    case 'relink':
    case 'update':
      return style.cyan(action);
    case 'unlink':
    case 'uninstall':
    case 'remove':
      return style.magenta(action);
    case 'skipped-adoptable':
    case 'skipped-legacy':
    case 'stale-kept':
    case 'local-modified':
      return style.yellow(action);
    case 'conflict':
      return style.boldRed(action);
    default:
      return style.dim(action);
  }
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Lightweight live progress indicator written to stderr (only when TTY or explicit
 * custom writer is provided). Advances frames on every `update()` call (so even
 * synchronous subprocess loops show visible motion) and also ticks on a timer
 * during async operations. Always clears its transient line on `stop()`.
 */
export function createProgress({ stream = process.stderr, enabled, onUpdate } = {}) {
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
    frameIdx += 1;
    const useColor = isColorEnabled(stream);
    const prefix = useColor ? `${ANSI.cyan}${frame}${ANSI.reset}` : frame;
    const maxCols = Math.max(40, (stream?.columns || 100) - 4);
    const clipped = currentText.length > maxCols
      ? `${currentText.slice(0, maxCols - 1)}…`
      : currentText;
    const line = useColor ? `${prefix} ${ANSI.dim}${clipped}${ANSI.reset}` : `${prefix} ${clipped}`;
    stream.write(`\r\x1b[2K${line}`);
    rendered = true;
  };

  const clearLine = () => {
    if (active && rendered) {
      stream.write('\r\x1b[2K');
      rendered = false;
    }
  };

  return {
    update(message) {
      currentText = String(message ?? '');
      if (onUpdate) onUpdate(currentText);
      if (!active) return;
      paused = false;
      render();
      if (!timer) {
        timer = setInterval(render, 80);
        if (typeof timer.unref === 'function') timer.unref();
      }
    },
    pause() {
      paused = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      clearLine();
    },
    stop() {
      currentText = '';
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      clearLine();
    },
  };
}
