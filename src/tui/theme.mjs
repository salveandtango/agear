import { icon, style } from '../core/ui.mjs';

// Restrained 4-color TUI visual language (white, red, green, yellow):
// - yellow highlights the active cursor row and small accents
// - semantic colors only mark status words that need attention
// - muted labels, paths, hints and dividers stay dim

const BADGE_TONES = {
  muted: style.dim,
  info: style.white,
  ok: style.green,
  warn: style.yellow,
  err: style.red,
};

export const t = {
  brand: text => style.title(text),
  heading: text => style.heading(text),
  muted: text => style.dim(text),
  focus: text => style.focus(text),
  accent: text => style.yellow(text),
  ok: text => style.green(text),
  warn: text => style.yellow(text),
  err: text => style.red(text),
  danger: text => style.red(text),
  bold: text => style.bold(text),
  rowHighlight(text) {
    const s = String(text ?? '');
    if (style.dim('x') === 'x' || process.env.NO_COLOR) return s;
    return `\x1b[48;5;236m\x1b[1;97m${s}\x1b[0m`;
  },
  badge(text, tone = 'muted') {
    if (text === undefined || text === null || text === '') return '';
    const fn = BADGE_TONES[tone] ?? style.dim;
    return fn(String(text));
  },
  statusTone(status) {
    const value = String(status ?? '');
    if (value === 'synced' || value === 'ready' || value === 'bound' || value === 'clean') return 'ok';
    if (value.includes('conflict') || value === 'missing' || value.includes('failed')) return 'err';
    return 'warn';
  },
  status(status) {
    const value = String(status ?? '');
    return t.badge(value, t.statusTone(value));
  },
};

export function modeLabel(mode) {
  if (mode === 'confirm') return '[Preview first · confirms before writing]';
  if (mode === 'read-only') return '[Read-only · no file changes]';
  if (mode === 'wizard') return '[Preview first · confirms before writing]';
  return '';
}

/** Lightweight block used in TUI detail/summary screens (no heavy bar or bold color). */
export function panel(title, bodyLines = [], tone = 'info') {
  const mark = tone === 'err'
    ? icon.err()
    : tone === 'warn'
      ? icon.warn()
      : tone === 'ok'
        ? icon.ok()
        : icon.info();
  const out = [`${mark} ${t.heading(title)}`];
  for (const line of bodyLines) {
    out.push(line ? `  ${line}` : '');
  }
  return out.join('\n');
}
