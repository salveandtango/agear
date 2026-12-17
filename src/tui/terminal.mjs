import {
  icon,
  matchesQuery,
  padVisible,
  stripAnsi,
  truncateVisible as clipVisible,
  visibleLength,
  style,
} from '../core/ui.mjs';
import { modeLabel, t } from './theme.mjs';

const CLEAR_SCREEN = '\x1b[2J\x1b[H';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

/**
 * Parse raw terminal input chunks into normalized key events.
 */
export function parseKeyChunk(chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
  const events = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\u0003') {
      events.push({ name: 'ctrl-c', raw: ch });
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      // Collapse CRLF into a single enter event
      if (ch === '\r' && text[i + 1] === '\n') i += 2;
      else i += 1;
      events.push({ name: 'enter', raw: ch });
      continue;
    }
    if (ch === '\u007f' || ch === '\b') {
      events.push({ name: 'backspace', raw: ch });
      i += 1;
      continue;
    }
    if (ch === '\t') {
      events.push({ name: 'tab', raw: ch });
      i += 1;
      continue;
    }
    if (ch === '\x1b') {
      const rest = text.slice(i);
      if (rest.startsWith('\x1b[A') || rest.startsWith('\x1bOA')) {
        events.push({ name: 'up', raw: rest.slice(0, 3) });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[B') || rest.startsWith('\x1bOB')) {
        events.push({ name: 'down', raw: rest.slice(0, 3) });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[C') || rest.startsWith('\x1bOC')) {
        events.push({ name: 'right', raw: rest.slice(0, 3) });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[D') || rest.startsWith('\x1bOD')) {
        events.push({ name: 'left', raw: rest.slice(0, 3) });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[5~')) {
        events.push({ name: 'pageup', raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
      if (rest.startsWith('\x1b[6~')) {
        events.push({ name: 'pagedown', raw: rest.slice(0, 4) });
        i += 4;
        continue;
      }
      if (rest.startsWith('\x1b[')) {
        // Consume unknown CSI sequence cleanly
        let end = 2;
        while (end < rest.length && (rest.charCodeAt(end) < 0x40 || rest.charCodeAt(end) > 0x7e)) {
          end += 1;
        }
        i += Math.min(rest.length, end + 1);
        continue;
      }
      events.push({ name: 'escape', raw: ch });
      i += 1;
      continue;
    }
    if (ch === ' ') {
      events.push({ name: 'space', char: ' ', raw: ch });
      i += 1;
      continue;
    }
    if (ch >= ' ') {
      events.push({ name: 'char', char: ch, raw: ch });
    }
    i += 1;
  }

  return events;
}

/**
 * Create a live TTY I/O adapter (or test-injected virtual I/O).
 */
export function createTuiIO({ stdin = process.stdin, stdout = process.stdout } = {}) {
  const queue = [];
  const waiters = [];
  let listening = false;
  let wasRaw = false;

  const onData = (chunk) => {
    const events = parseKeyChunk(chunk);
    for (const ev of events) {
      if (waiters.length > 0) {
        const resolve = waiters.shift();
        resolve(ev);
      } else {
        queue.push(ev);
      }
    }
  };

  return {
    interactive: Boolean(stdin?.isTTY && stdout?.isTTY),
    get columns() {
      return Math.max(60, stdout?.columns || 100);
    },
    get rows() {
      return Math.max(18, stdout?.rows || 30);
    },
    render(screenText) {
      stdout.write(`${CLEAR_SCREEN}${screenText}\n`);
    },
    write(text) {
      stdout.write(text);
    },
    enterRaw() {
      if (listening) return;
      if (typeof stdin?.setRawMode === 'function') {
        wasRaw = Boolean(stdin.isRaw);
        stdin.setRawMode(true);
      }
      stdin.resume();
      stdin.on('data', onData);
      if (stdout?.isTTY) stdout.write(HIDE_CURSOR);
      listening = true;
    },
    exitRaw() {
      if (!listening) return;
      stdin.removeListener('data', onData);
      if (typeof stdin?.setRawMode === 'function') {
        try {
          stdin.setRawMode(wasRaw);
        } catch {
          // ignore
        }
      }
      stdin.pause();
      if (stdout?.isTTY) stdout.write(SHOW_CURSOR);
      listening = false;
    },
    async readKey() {
      if (queue.length > 0) return queue.shift();
      this.enterRaw();
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    clear() {
      if (stdout?.isTTY) stdout.write(CLEAR_SCREEN);
    },
  };
}

/**
 * Create a scripted in-memory TUI I/O adapter for deterministic automated testing.
 * Accepts normalized key names ('up', 'down', 'enter', 'escape', 'space', 'backspace', 'ctrl-c')
 * or single-character strings ('y', 'n', 'q', '/', 'a', etc.).
 */
export function createScriptedTuiIO(keys = [], { columns = 100, rows = 30 } = {}) {
  const frames = [];
  const rawQueue = [];
  for (const k of keys) {
    if (typeof k === 'object' && k !== null) {
      rawQueue.push(k);
    } else if (['up', 'down', 'left', 'right', 'enter', 'escape', 'space', 'backspace', 'tab', 'pageup', 'pagedown', 'ctrl-c'].includes(k)) {
      rawQueue.push({ name: k, char: k === 'space' ? ' ' : undefined });
    } else if (typeof k === 'string') {
      for (const ch of k) {
        if (ch === '\n' || ch === '\r') rawQueue.push({ name: 'enter' });
        else if (ch === ' ') rawQueue.push({ name: 'space', char: ' ' });
        else rawQueue.push({ name: 'char', char: ch });
      }
    }
  }
  let idx = 0;

  return {
    interactive: true,
    columns,
    rows,
    frames,
    render(screenText) {
      frames.push(screenText);
    },
    write(text) {
      frames.push(text);
    },
    enterRaw() {},
    exitRaw() {},
    clear() {},
    async readKey() {
      if (idx >= rawQueue.length) {
        return { name: 'escape' };
      }
      return rawQueue[idx++];
    },
  };
}

export function divider(width = 72) {
  return style.dim('─'.repeat(Math.min(width, 84)));
}

function nextSelectableIndex(items, from, delta) {
  if (!items.length) return -1;
  let idx = from;
  for (let steps = 0; steps < items.length; steps++) {
    idx = (idx + delta + items.length) % items.length;
    if (!items[idx].separator && !items[idx].disabled) return idx;
  }
  return from;
}

function itemMatchesSearch(item, query) {
  return matchesQuery(query, [
    stripAnsi(item.label ?? ''),
    typeof item.value === 'string' ? item.value : '',
    stripAnsi(item.badge ?? ''),
    stripAnsi(item.description ?? ''),
    ...(Array.isArray(item.searchTerms) ? item.searchTerms : []),
  ]);
}

function filterMenuItems(items, query) {
  const searchableTotal = items.filter(it => !it.separator && !it.pinned && !it.disabled).length;
  const trimmed = query.trim();
  if (!trimmed) {
    return { visibleItems: items, matchedCount: searchableTotal, searchableTotal };
  }

  const out = [];
  const pinnedBefore = [];
  const pinnedAfter = [];
  let seenMatched = false;
  let pendingSep = null;
  let matchedCount = 0;

  for (const it of items) {
    if (it.separator) {
      pendingSep = it;
      continue;
    }
    if (it.pinned) {
      if (seenMatched) pinnedAfter.push(it);
      else pinnedBefore.push(it);
      continue;
    }
    if (!it.disabled && itemMatchesSearch(it, trimmed)) {
      if (!seenMatched && pinnedBefore.length) {
        out.push(...pinnedBefore);
      }
      if (pendingSep) {
        out.push(pendingSep);
        pendingSep = null;
      }
      out.push(it);
      matchedCount += 1;
      seenMatched = true;
    }
  }

  if (matchedCount === 0) {
    if (pinnedBefore.length) out.push(...pinnedBefore);
    out.push({
      disabled: true,
      label: `No items match "${query}"`,
      description: 'Press Backspace to edit search, or Esc / c to clear.',
    });
    if (pinnedAfter.length) out.push(...pinnedAfter);
  } else if (pinnedAfter.length) {
    out.push(...pinnedAfter);
  }

  return { visibleItems: out, matchedCount, searchableTotal };
}

function pickSearchCursor(visibleItems, hasQuery) {
  if (hasQuery) {
    const firstMatch = visibleItems.findIndex(it => !it.separator && !it.disabled && !it.pinned);
    if (firstMatch >= 0) return firstMatch;
  }
  const firstSelectable = visibleItems.findIndex(it => !it.separator && !it.disabled);
  return firstSelectable >= 0 ? firstSelectable : 0;
}

/**
 * Interactive vertical selection menu with section headers, scrolling,
 * live item description footer, and optional inline `/` live search.
 */
export async function selectMenu({
  headerLines = [],
  items = [],
  initialIndex = -1,
  initialQuery = '',
  initialMarked = [],
  statusBanner = '',
  footerHint = '↑/↓ Navigate · Enter Select · q Quit',
  allowRefresh = false,
  allowQuitKey = true,
  searchable = false,
  multiMark = false,
  markBadge = 'marked',
  markedHint = 'marked for removal',
  submitMarkedLabel = n => `Enter Delete ${n} marked`,
  submitCurrentLabel = 'Enter Delete current',
  searchPlaceholder = 'press / to search',
  io,
}) {
  let query = searchable ? String(initialQuery ?? '') : '';
  let searching = false;
  let searchEnteredFromTop = false;
  const markableValues = new Set(items.filter(it => !it.separator && !it.pinned && !it.disabled).map(it => it.value));
  const marked = new Set(multiMark ? [...initialMarked].filter(v => markableValues.has(v)) : []);

  const initialView = searchable ? filterMenuItems(items, query) : { visibleItems: items };
  let cursor = initialIndex >= 0 && !query.trim() && items[initialIndex] && !items[initialIndex].separator && !items[initialIndex].disabled
    ? initialIndex
    : pickSearchCursor(initialView.visibleItems, Boolean(query.trim()));
  if (!initialView.visibleItems.some(it => !it.separator && !it.disabled)) {
    if (!searchable) return { type: 'cancel', query, markedValues: [...marked] };
  }

  const maxWidth = Math.max(56, io.columns - 2);

  while (true) {
    const { visibleItems, matchedCount, searchableTotal } = searchable
      ? filterMenuItems(items, query)
      : { visibleItems: items, matchedCount: items.length, searchableTotal: items.length };

    if (cursor < 0 || cursor >= visibleItems.length || visibleItems[cursor]?.separator || visibleItems[cursor]?.disabled) {
      cursor = pickSearchCursor(visibleItems, Boolean(query.trim()));
    }

    const selected = visibleItems[cursor];
    const selectedMarked = Boolean(multiMark && selected && marked.has(selected.value));
    const detailLines = [];
    if (selected) {
      if (selectedMarked) {
        detailLines.push(`${t.muted(selected.label)}  ${t.muted(`${markedHint} (press c / Space to unmark)`)}`);
      } else {
        const mode = modeLabel(selected.mode);
        const heading = mode
          ? `${t.heading(selected.label)}  ${t.muted(mode)}`
          : t.heading(selected.label);
        detailLines.push(heading);
      }
      if (selected.description) {
        detailLines.push(t.muted(selected.description));
      }
      if (selected.safetyNote) {
        detailLines.push(t.muted(`Safety: ${selected.safetyNote}`));
      }
    }
    if (multiMark && marked.size > 0) {
      const markedLabels = items.filter(it => marked.has(it.value)).map(it => stripAnsi(it.label ?? it.value));
      const preview = markedLabels.slice(0, 3).join(', ')
        + (markedLabels.length > 3 ? ` (+${markedLabels.length - 3} more)` : '');
      detailLines.push(`${t.warn(`Marked (${marked.size}):`)} ${t.muted(preview)}`);
    }

    let activeHeaderLines = headerLines;
    if (statusBanner) {
      activeHeaderLines = [...activeHeaderLines, '', `  ${statusBanner}`];
    }
    if (searchable) {
      const clearHint = multiMark ? 'r reset' : 'c clear';
      let searchBar;
      if (searching) {
        searchBar = `  ${t.focus('Search')}  ${query ? t.heading(query) : ''}${t.accent('▏')}  ${t.muted(`(${matchedCount}/${searchableTotal})`)}`;
      } else if (query) {
        searchBar = `  ${t.muted('Search')}  ${t.heading(query)}  ${t.muted(`(${matchedCount}/${searchableTotal} — / edit · ${clearHint})`)}`;
      } else {
        searchBar = `  ${t.muted('Search')}  ${t.muted(`(${searchableTotal} — ${searchPlaceholder})`)}`;
      }
      if (multiMark) {
        const markCountText = marked.size > 0 ? t.warn(`${marked.size} selected`) : t.muted('0');
        searchBar += `   ${t.muted('Marked')}  ${markCountText}`;
      }
      activeHeaderLines = [...activeHeaderLines, ...(statusBanner ? [] : ['']), searchBar];
    }

    const reservedLines = activeHeaderLines.length + detailLines.length + 7;
    const viewportHeight = Math.max(6, io.rows - reservedLines);

    // Keep cursor visible inside scrollable window
    let start = Math.max(0, cursor - Math.floor(viewportHeight / 2));
    if (start + viewportHeight > visibleItems.length) {
      start = Math.max(0, visibleItems.length - viewportHeight);
    }
    const end = Math.min(visibleItems.length, start + viewportHeight);

    const renderable = visibleItems.filter(it => !it.separator);
    const badges = renderable.filter(it => it.badge);
    const maxBadgeWidth = Math.max(
      multiMark ? visibleLength(markBadge) : 0,
      badges.length ? Math.max(...badges.map(it => visibleLength(it.badge))) : 0,
    );
    const markGutter = multiMark ? 2 : 0;
    const labelCap = Math.max(
      16,
      maxWidth - 4 - markGutter - (maxBadgeWidth > 0 ? maxBadgeWidth + 2 : 0),
    );
    const maxLabelWidth = renderable.length
      ? Math.max(...renderable.map(it => visibleLength(it.label)))
      : 0;
    const labelColumnWidth = Math.min(maxLabelWidth, labelCap);

    const bodyLines = [];
    if (start > 0) {
      bodyLines.push(t.muted(`  ↑ ${start} more above`));
    }
    for (let i = start; i < end; i++) {
      const item = visibleItems[i];
      if (item.separator) {
        if (bodyLines.length > 0) bodyLines.push('');
        bodyLines.push(`  ${t.muted(item.separator)}`);
        continue;
      }
      const isSelected = i === cursor && !item.disabled;
      const isMarked = Boolean(multiMark && !item.pinned && !item.disabled && marked.has(item.value));
      const pointer = isSelected ? t.focus('❯') : item.recommended ? t.muted('★') : ' ';
      const markPrefix = multiMark ? (isMarked ? `${t.muted('×')} ` : '  ') : '';
      const rawLabel = String(item.label ?? '');
      const plainLabel = stripAnsi(rawLabel);
      const fittedLabel = plainLabel.length > labelCap
        ? clipVisible(plainLabel, labelCap)
        : rawLabel;
      const label = item.disabled || isMarked
        ? t.muted(fittedLabel)
        : isSelected
          ? t.focus(fittedLabel)
          : fittedLabel;
      let row = `  ${pointer} ${markPrefix}${label}`;
      if (isMarked) {
        row = `  ${pointer} ${markPrefix}${padVisible(label, labelColumnWidth)}  ${t.muted(markBadge)}`;
      } else if (item.badge) {
        const badgeStyled = item.badgeTone
          ? t.badge(item.badge, item.badgeTone)
          : item.badge;
        row = `  ${pointer} ${markPrefix}${padVisible(label, labelColumnWidth)}  ${badgeStyled}`;
      }
      if (visibleLength(row) > maxWidth) row = clipVisible(row, maxWidth);
      bodyLines.push(row);
    }
    if (end < visibleItems.length) {
      bodyLines.push(t.muted(`  ↓ ${visibleItems.length - end} more below`));
    }

    let effectiveFooter = footerHint;
    if (multiMark) {
      if (searching) {
        effectiveFooter = 'Type to filter live · ↑/↓ Move · Enter / Esc Done typing · Backspace Delete';
      } else {
    const footerParts = [
      '↑/↓ Move',
      'Space/c Mark',
      marked.size > 0 ? submitMarkedLabel(marked.size) : submitCurrentLabel,
      ...(marked.size > 0 ? ['u Unmark all'] : []),
      ...(searchable ? ['/ Search'] : []),
      ...(query ? ['r Reset search'] : []),
      'Esc Back',
    ];
    effectiveFooter = footerParts.join(' · ');
      }
    } else if (searchable) {
      if (searching) {
        effectiveFooter = 'Type to filter live · ↑/↓ Move · Enter Select · Backspace Delete · Esc Stop typing';
      } else {
        if (!effectiveFooter.includes('/ Search')) effectiveFooter += ' · / Search';
        if (query && !effectiveFooter.includes('c Clear')) effectiveFooter += ' · c Clear';
      }
    }

    const screen = [
      ...activeHeaderLines,
      '',
      ...bodyLines,
      '',
      `  ${divider(Math.max(20, maxWidth - 2))}`,
      ...detailLines.map(l => `  ${l}`),
      '',
      `  ${t.muted(effectiveFooter)}`,
    ].join('\n');

    io.render(screen);
    const key = await io.readKey();

    if (key.name === 'ctrl-c') return { type: 'quit', query, markedValues: [...marked] };

    if (searching) {
      if (key.name === 'escape') {
        searching = false;
        searchEnteredFromTop = false;
        continue;
      }
      if (key.name === 'enter') {
        searchEnteredFromTop = false;
        if (multiMark) {
          searching = false;
          continue;
        }
        if (selected && !selected.disabled && !selected.separator && !selected.pinned) {
          return { type: 'select', value: selected.value, item: selected, index: items.indexOf(selected), query };
        }
        searching = false;
        continue;
      }
      if (key.name === 'up') {
        if (searchEnteredFromTop) {
          continue;
        }
        searching = false;
        const lastIdx = visibleItems.findLastIndex(it => !it.separator && !it.disabled);
        if (lastIdx >= 0) cursor = lastIdx;
        continue;
      }
      if (key.name === 'down') {
        searching = false;
        searchEnteredFromTop = false;
        cursor = pickSearchCursor(visibleItems, Boolean(query.trim()));
        continue;
      }
      if (key.name === 'backspace') {
        query = query.slice(0, -1);
        searchEnteredFromTop = false;
        const nextView = filterMenuItems(items, query);
        cursor = pickSearchCursor(nextView.visibleItems, Boolean(query.trim()));
        continue;
      }
      if (key.name === 'space') {
        query += ' ';
        searchEnteredFromTop = false;
        const nextView = filterMenuItems(items, query);
        cursor = pickSearchCursor(nextView.visibleItems, Boolean(query.trim()));
        continue;
      }
      if (key.name === 'char' && key.char) {
        query += key.char;
        searchEnteredFromTop = false;
        const nextView = filterMenuItems(items, query);
        cursor = pickSearchCursor(nextView.visibleItems, Boolean(query.trim()));
        continue;
      }
      continue;
    }

    if (key.name === 'escape' || (allowQuitKey && key.name === 'char' && key.char === 'q')) {
      return { type: 'cancel', query, markedValues: [...marked] };
    }
    if (allowRefresh && key.name === 'char' && key.char === 'r') {
      return { type: 'refresh', query, markedValues: [...marked] };
    }
    if (searchable && key.name === 'char' && key.char === '/') {
      searching = true;
      searchEnteredFromTop = false;
      continue;
    }
    if (searchable && query && key.name === 'backspace') {
      query = query.slice(0, -1);
      searching = true;
      searchEnteredFromTop = false;
      const nextView = filterMenuItems(items, query);
      cursor = pickSearchCursor(nextView.visibleItems, Boolean(query.trim()));
      continue;
    }
    if (multiMark && ((key.name === 'char' && key.char === 'c') || key.name === 'space')) {
      if (selected && !selected.disabled && !selected.separator && !selected.pinned) {
        if (marked.has(selected.value)) marked.delete(selected.value);
        else marked.add(selected.value);
      }
      continue;
    }
    if (multiMark && marked.size > 0 && key.name === 'char' && key.char === 'u') {
      marked.clear();
      continue;
    }
    if (multiMark && query && key.name === 'char' && key.char === 'r') {
      query = '';
      cursor = pickSearchCursor(items, false);
      continue;
    }
    if (!multiMark && searchable && query && key.name === 'char' && key.char === 'c') {
      query = '';
      cursor = pickSearchCursor(items, false);
      continue;
    }
    if (key.name === 'up' || (key.name === 'char' && key.char === 'k')) {
      const firstIdx = visibleItems.findIndex(it => !it.separator && !it.disabled);
      if (searchable && (firstIdx < 0 || cursor <= firstIdx)) {
        searching = true;
        searchEnteredFromTop = true;
      } else {
        cursor = nextSelectableIndex(visibleItems, cursor, -1);
      }
      continue;
    }
    if (key.name === 'down' || (key.name === 'char' && key.char === 'j')) {
      cursor = nextSelectableIndex(visibleItems, cursor, 1);
      continue;
    }
    if (key.name === 'enter') {
      if (multiMark) {
        if (selected?.pinned && selected.value === '__back__') {
          return { type: 'cancel', query, markedValues: [...marked] };
        }
        if (marked.size > 0) {
          const markedItems = items.filter(it => marked.has(it.value));
          return { type: 'submit-marked', items: markedItems, values: [...marked], query };
        }
      }
      if (selected && !selected.disabled && !selected.separator) {
        return { type: 'select', value: selected.value, item: selected, index: items.indexOf(selected), query, markedValues: [...marked] };
      }
    }
  }
}

/**
 * Interactive multi-select checkbox list (Space toggles, a toggles all, Enter confirms, Esc cancels).
 */
export async function multiSelect({
  title,
  subtitle = '',
  items = [],
  minSelected = 0,
  footerHint = '↑/↓ Move · Space Toggle · a Toggle all · Enter Confirm · Esc Cancel',
  io,
}) {
  if (!items.length) return { cancelled: false, values: [] };
  const checked = new Set(items.filter(it => it.checked).map(it => it.value));
  let cursor = 0;
  let errorMsg = '';

  while (true) {
    const lines = [
      `  ${t.heading(title)}`,
      ...(subtitle ? [`  ${t.muted(subtitle)}`] : []),
      '',
    ];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const isSelected = i === cursor;
      const box = checked.has(item.value) ? t.ok('[x]') : t.muted('[ ]');
      const pointer = isSelected ? t.focus('❯') : ' ';
      const label = isSelected ? t.focus(item.label) : item.label;
      const hint = item.hint ? `  ${t.muted(item.hint)}` : '';
      lines.push(`  ${pointer} ${box} ${label}${hint}`);
    }

    if (errorMsg) {
      lines.push('', `  ${icon.warn()} ${t.warn(errorMsg)}`);
    }

    lines.push(
      '',
      `  ${divider(io.columns - 4)}`,
      `  ${t.muted(footerHint)}`
    );

    io.render(lines.join('\n'));
    const key = await io.readKey();
    errorMsg = '';

    if (key.name === 'ctrl-c' || key.name === 'escape') {
      return { cancelled: true, values: [] };
    }
    if (key.name === 'up' || (key.name === 'char' && key.char === 'k')) {
      cursor = (cursor - 1 + items.length) % items.length;
      continue;
    }
    if (key.name === 'down' || (key.name === 'char' && key.char === 'j')) {
      cursor = (cursor + 1) % items.length;
      continue;
    }
    if (key.name === 'space') {
      const val = items[cursor].value;
      if (checked.has(val)) checked.delete(val);
      else checked.add(val);
      continue;
    }
    if (key.name === 'char' && key.char === 'a') {
      if (checked.size === items.length) checked.clear();
      else {
        for (const it of items) checked.add(it.value);
      }
      continue;
    }
    if (key.name === 'enter') {
      if (checked.size < minSelected) {
        errorMsg = `Please select at least ${minSelected} item(s).`;
        continue;
      }
      return { cancelled: false, values: items.filter(it => checked.has(it.value)).map(it => it.value) };
    }
  }
}

/**
 * Interactive single-line text input with default value, inline validation, and Esc cancel.
 */
export async function textPrompt({
  title,
  subtitle = '',
  promptLabel = 'Value:',
  defaultValue = '',
  placeholder = '',
  validate = null,
  allowEmpty = true,
  io,
}) {
  let value = String(defaultValue ?? '');
  let errorMsg = '';

  while (true) {
    const displayVal = value
      ? `${t.heading(value)}${t.accent('▏')}`
      : `${t.muted(placeholder || '(empty)')}${t.accent('▏')}`;

    const lines = [
      `  ${t.heading(title)}`,
      ...(subtitle ? [`  ${t.muted(subtitle)}`] : []),
      '',
      `  ${t.muted(promptLabel)} ${displayVal}`,
      ...(defaultValue ? [t.muted(`  Press Enter to keep "${defaultValue}", Backspace to edit, Esc to cancel.`)] : [t.muted('  Type your answer and press Enter, or Esc to cancel.')]),
    ];

    if (errorMsg) {
      lines.push('', `  ${icon.err()} ${t.err(errorMsg)}`);
    }

    io.render(lines.join('\n'));
    const key = await io.readKey();
    errorMsg = '';

    if (key.name === 'ctrl-c' || key.name === 'escape') {
      return { cancelled: true, value: '' };
    }
    if (key.name === 'backspace') {
      value = value.slice(0, -1);
      continue;
    }
    if (key.name === 'space') {
      value += ' ';
      continue;
    }
    if (key.name === 'char' && key.char) {
      value += key.char;
      continue;
    }
    if (key.name === 'enter') {
      const trimmed = value.trim();
      if (!trimmed && !allowEmpty) {
        errorMsg = 'A value is required (or press Esc to cancel).';
        continue;
      }
      if (validate) {
        try {
          const check = validate(trimmed);
          if (typeof check === 'string' && check) {
            errorMsg = check;
            continue;
          }
        } catch (err) {
          errorMsg = err instanceof Error ? err.message : String(err);
          continue;
        }
      }
      return { cancelled: false, value: trimmed };
    }
  }
}

/**
 * Preview-then-confirm gate (enforces Constraint C2 for all mutating actions).
 * Defaults to Cancel ("No") so accidental Enter presses never execute writes.
 */
export async function confirmAction({
  title,
  willDo = [],
  willNotTouch = [],
  previewText = '',
  confirmLabel = 'Proceed',
  cancelLabel = 'Cancel (go back)',
  dangerous = false,
  defaultConfirm = false,
  io,
}) {
  // Default selection is 0 = Cancel (safe default), or 1 = Confirm when explicitly opted in
  let choice = defaultConfirm ? 1 : 0;
  const previewLines = previewText
    ? previewText.split('\n').slice(0, Math.max(6, io.rows - 16))
    : [];
  const totalPreview = previewText ? previewText.split('\n').length : 0;

  while (true) {
    const lines = [
      `  ${dangerous ? t.err('!') : t.accent('›')} ${t.heading(title)}`,
      '',
    ];

    if (willDo.length) {
      lines.push(`  ${t.muted('What will happen')}`);
      for (const l of willDo) lines.push(`    ${t.muted('•')} ${l}`);
      lines.push('');
    }
    if (willNotTouch.length) {
      lines.push(`  ${t.muted('What will NOT be touched')}`);
      for (const l of willNotTouch) lines.push(`    ${t.ok('✓')} ${l}`);
      lines.push('');
    }
    if (previewLines.length) {
      lines.push(`  ${t.muted('Preview')}`);
      for (const pl of previewLines) lines.push(`    ${pl}`);
      if (totalPreview > previewLines.length) {
        lines.push(t.muted(`    ... (${totalPreview - previewLines.length} more line(s))`));
      }
      lines.push('');
    }

    const cancelBtn = choice === 0 ? t.focus(`❯ ${cancelLabel}`) : `  ${t.muted(cancelLabel)}`;
    const okBtn = choice === 1
      ? (dangerous ? `${t.focus('❯')} ${t.danger(confirmLabel)}` : t.focus(`❯ ${confirmLabel}`))
      : `  ${t.muted(confirmLabel)}`;

    lines.push(
      `  ${divider(io.columns - 4)}`,
      `  ${cancelBtn}`,
      `  ${okBtn}`,
      '',
      `  ${t.muted('↑/↓ or ←/→ Switch · y Confirm · n / Esc Cancel · Enter Submit')}`
    );

    io.render(lines.join('\n'));
    const key = await io.readKey();

    if (key.name === 'ctrl-c' || key.name === 'escape' || (key.name === 'char' && key.char.toLowerCase() === 'n')) {
      return false;
    }
    if (key.name === 'char' && key.char.toLowerCase() === 'y') {
      return true;
    }
    if (['up', 'down', 'left', 'right', 'tab'].includes(key.name) || (key.name === 'char' && ['j', 'k'].includes(key.char))) {
      choice = choice === 0 ? 1 : 0;
      continue;
    }
    if (key.name === 'enter') {
      return choice === 1;
    }
  }
}

/**
 * Two-stage confirmation gate for destructive removals (preview -> final confirmation).
 * Both stages default to Cancel so accidental Enter presses never delete files.
 */
export async function confirmDoubleDelete({
  label,
  labels = [],
  previewText = '',
  willDo = [],
  willNotTouch = [],
  io,
}) {
  const itemLabels = labels.length ? labels : (label ? [label] : []);
  const isBatch = itemLabels.length > 1;
  const targetSummary = isBatch
    ? `${itemLabels.length} items`
    : (itemLabels[0] ?? 'item');
  const listSummary = itemLabels.slice(0, 6).join(', ')
    + (itemLabels.length > 6 ? ` (+${itemLabels.length - 6} more)` : '');

  const step1 = await confirmAction({
    title: isBatch
      ? `Step 1/2 · Preview Removal (${itemLabels.length} items)`
      : `Step 1/2 · Preview Removal: ${targetSummary}`,
    willDo: willDo.length
      ? willDo
      : [
          isBatch
            ? `Delete ${itemLabels.length} selected items from your local sync repo: ${listSummary}`
            : `Delete ${targetSummary} from your local sync repo`,
          'Clean matching upstreams.json entries and unlink/uninstall local projections',
        ],
    willNotTouch: willNotTouch.length
      ? willNotTouch
      : ['Unmanaged local directories not managed by agear', 'Remote Git repository until you run agear sync'],
    previewText,
    confirmLabel: 'Continue to final confirmation',
    cancelLabel: 'Cancel (stay in list)',
    dangerous: true,
    io,
  });
  if (!step1) return false;

  return confirmAction({
    title: `Step 2/2 · Final Confirmation — Permanently Delete ${targetSummary}?`,
    willDo: [
      isBatch
        ? `Permanently delete ${itemLabels.length} items: ${listSummary}`
        : `Permanently delete ${targetSummary} from your local sync repo and local projections`,
      'Local files cannot be restored without recovering from Git history',
    ],
    willNotTouch: ['Unmanaged local directories not managed by agear', 'Remote Git repository until you run agear sync'],
    confirmLabel: `Yes, permanently delete ${targetSummary}`,
    cancelLabel: 'Cancel (keep items)',
    dangerous: true,
    io,
  });
}

/**
 * Scrollable viewer for command output or diagnostics, returning cleanly to caller.
 */
export async function outputViewer({
  title,
  content = '',
  tone = 'info',
  extraAction = null,
  backLabel = 'Back to dashboard',
  io,
}) {
  const allLines = String(content || '(no output)').split('\n');
  let offset = 0;

  while (true) {
    const viewHeight = Math.max(8, io.rows - 7);
    const maxOffset = Math.max(0, allLines.length - viewHeight);
    offset = Math.min(offset, maxOffset);
    const slice = allLines.slice(offset, offset + viewHeight);

    const mark = tone === 'err'
      ? icon.err()
      : tone === 'warn'
        ? icon.warn()
        : tone === 'ok'
          ? icon.ok()
          : icon.info();
    const header = `  ${mark} ${t.heading(title)}`;

    const scrollNote = allLines.length > viewHeight
      ? t.muted(`  Lines ${offset + 1}-${offset + slice.length} of ${allLines.length} (↑/↓ scroll)`)
      : '';

    const footerParts = [
      ...(allLines.length > viewHeight ? ['↑/↓ Scroll'] : []),
      ...(extraAction ? [`${extraAction.key} ${extraAction.label}`] : []),
      `Enter / Esc ${backLabel}`,
    ];

    const screen = [
      header,
      ...(scrollNote ? [scrollNote] : []),
      `  ${divider(io.columns - 4)}`,
      ...slice,
      '',
      `  ${divider(io.columns - 4)}`,
      `  ${t.muted(footerParts.join(' · '))}`,
    ].join('\n');

    io.render(screen);
    const key = await io.readKey();

    if (key.name === 'ctrl-c') return { action: 'quit' };
    if (key.name === 'enter' || key.name === 'escape' || (key.name === 'char' && key.char === 'q')) {
      return { action: 'back' };
    }
    if (extraAction && key.name === 'char' && key.char.toLowerCase() === extraAction.key.toLowerCase()) {
      return { action: extraAction.value };
    }
    if (key.name === 'down' || (key.name === 'char' && key.char === 'j')) {
      offset = Math.min(maxOffset, offset + 1);
      continue;
    }
    if (key.name === 'up' || (key.name === 'char' && key.char === 'k')) {
      offset = Math.max(0, offset - 1);
      continue;
    }
    if (key.name === 'pagedown' || key.name === 'space') {
      offset = Math.min(maxOffset, offset + Math.max(1, viewHeight - 2));
      continue;
    }
    if (key.name === 'pageup') {
      offset = Math.max(0, offset - Math.max(1, viewHeight - 2));
      continue;
    }
  }
}
