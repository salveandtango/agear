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

export function stripAnsi(text) {
  return String(text).replace(/\x1b\[[0-9;]*m/g, '');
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

/** Truncate a string to a visible width, keeping ANSI styling when possible. */
export function truncateVisible(text, maxWidth) {
  const str = String(text ?? '');
  const plain = stripAnsi(str);
  if (plain.length <= maxWidth) return str;
  return `${plain.slice(0, Math.max(1, maxWidth - 1))}…`;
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

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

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
