import {
  icon,
  matchesQuery,
  padVisible,
  SPINNER_FRAMES,
  stripAnsi,
  truncateVisible as clipVisible,
  visibleLength,
  wrapIndented,
  wrapVisible,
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
  let pendingEscTimer = null;

  const dispatch = (ev) => {
    if (waiters.length > 0) {
      const resolve = waiters.shift();
      resolve(ev);
    } else {
      queue.push(ev);
    }
  };

  const flushPendingEsc = () => {
    if (pendingEscTimer) {
      clearTimeout(pendingEscTimer);
      pendingEscTimer = null;
    }
    dispatch({ name: 'escape', raw: '\x1b' });
  };

  const onData = (chunk) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    // If a previous bare ESC was buffered awaiting a split CSI sequence, flush or combine.
    if (pendingEscTimer) {
      clearTimeout(pendingEscTimer);
      pendingEscTimer = null;
      // Coalesce consecutive bare ESC bytes arriving in the same window into a single 'escape'.
      if (/^\x1b+$/u.test(str)) {
        dispatch({ name: 'escape', raw: '\x1b' });
        return;
      }
      const combined = `\x1b${str}`;
      const events = parseKeyChunk(combined);
      for (const ev of events) dispatch(ev);
      return;
    }
    // A lone ESC (or rapid repeated bare ESC bytes) waits briefly so split CSI sequences combine
    // and rapid double-taps coalesce into a single escape.
    if (/^\x1b+$/u.test(str)) {
      pendingEscTimer = setTimeout(flushPendingEsc, 35);
      return;
    }
    const events = parseKeyChunk(str);
    // Coalesce adjacent bare escape events within the same chunk (e.g. '\x1b\x1b').
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (ev.name === 'escape' && events[i - 1]?.name === 'escape') continue;
      dispatch(ev);
    }
  };

  return {
    interactive: Boolean(stdin?.isTTY && stdout?.isTTY),
    get columns() {
      return Math.max(40, stdout?.columns || 100);
    },
    get rows() {
      return Math.max(12, stdout?.rows || 30);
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
      if (pendingEscTimer) {
        clearTimeout(pendingEscTimer);
        pendingEscTimer = null;
      }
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

/**
 * Run a long asynchronous task while continuously redrawing a live spinner screen.
 * The first frame is rendered synchronously before `task` starts so Enter feedback
 * is immediate; progress messages update the phase text without waiting for a tick.
 */
export async function runTuiTask({
  io,
  title = 'Working',
  initialMessage = 'Loading…',
  footerHint = 'Please wait — updates automatically until finished',
  task,
}) {
  let message = String(initialMessage ?? '');
  let frameIndex = 0;
  const maxWidth = Math.max(24, io.columns - 4);

  const draw = () => {
    const glyph = SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length];
    frameIndex += 1;
    const shownMessage = visibleLength(message) > maxWidth ? clipVisible(message, maxWidth) : message;
    const screen = [
      `  ${t.accent(glyph)} ${t.heading(title)}  ${t.muted('in progress…')}`,
      '',
      `  ${t.muted(shownMessage)}`,
      '',
      `  ${divider(maxWidth)}`,
      `  ${t.muted(footerHint)}`,
    ].join('\n');
    io.render(screen);
  };

  draw();
  const timer = setInterval(draw, 80);
  const setMessage = next => {
    const text = String(next ?? '').trim();
    if (!text || text === message) return;
    message = text;
    draw();
  };

  try {
    return await task(setMessage);
  } finally {
    clearInterval(timer);
  }
}

export function divider(width = 72, { max = 140 } = {}) {
  return style.dim('─'.repeat(Math.max(4, Math.min(Number.isFinite(width) ? width : 72, max))));
}

/**
 * Indent and wrap raw CLI output uniformly for TUI viewers so titles, dividers,
 * body lines, bullets, and `│` callouts share the exact same left margin and width.
 */
export function formatOutputViewerLines(content, contentWidth, { margin = '  ' } = {}) {
  const width = Math.max(16, Math.floor(Number(contentWidth) || 76));
  const out = [];
  for (const raw of String(content || '(no output)').split(/\r?\n/u)) {
    if (!raw) {
      out.push('');
      continue;
    }
    const calloutMatch = /^((?:\x1b\[[0-9;]*m)*│(?:\x1b\[[0-9;]*m)*)( ?)(.*)$/u.exec(raw);
    if (calloutMatch) {
      const [, barStyled, , rest] = calloutMatch;
      if (!rest) {
        out.push(`${margin}${barStyled}`);
        continue;
      }
      const innerWidth = Math.max(12, width - 2);
      const plainRest = stripAnsi(rest);
      let hangingIndent = 0;
      const labelMatch = /^(\s*(?:Manual|Ask AI):\s+)/u.exec(plainRest)
        ?? /^(\s*(?:[•!×✓→\-]\s+|\d+\.\s+))/u.exec(plainRest)
        ?? /^(\s+)/u.exec(plainRest);
      if (labelMatch && innerWidth - labelMatch[1].length >= 20) {
        hangingIndent = labelMatch[1].length;
      }
      for (const wrapped of wrapVisible(rest, innerWidth, { hangingIndent })) {
        out.push(`${margin}${barStyled} ${wrapped}`);
      }
      continue;
    }
    const plain = stripAnsi(raw);
    let hangingIndent = 0;
    const prefixMatch = /^(\s*(?:[•!×✓→\-]\s+|\d+\.\s+))/u.exec(plain)
      ?? /^(\s+)/u.exec(plain);
    if (prefixMatch && width - prefixMatch[1].length >= 20) {
      hangingIndent = prefixMatch[1].length;
    }
    for (const wrapped of wrapVisible(raw, width, { hangingIndent })) {
      out.push(`${margin}${wrapped}`);
    }
  }
  return out;
}

function nextSelectableIndex(items, from, delta) {
  if (!items.length) return -1;
  let idx = from;
  for (let steps = 0; steps < items.length; steps++) {
    idx = (idx + delta + items.length) % items.length;
    if (!items[idx].separator && !items[idx].spacer && !items[idx].disabled) return idx;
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
  const searchableTotal = items.filter(it => !it.separator && !it.spacer && !it.pinned && !it.disabled).length;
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
    if (it.spacer) continue;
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
      description: 'Press Backspace or / to edit search, or Esc to go back.',
    });
    if (pinnedAfter.length) out.push(...pinnedAfter);
  } else if (pinnedAfter.length) {
    out.push(...pinnedAfter);
  }

  return { visibleItems: out, matchedCount, searchableTotal };
}

function pickSearchCursor(visibleItems, hasQuery) {
  if (hasQuery) {
    const firstMatch = visibleItems.findIndex(it => !it.separator && !it.spacer && !it.disabled && !it.pinned);
    if (firstMatch >= 0) return firstMatch;
  }
  const firstSelectable = visibleItems.findIndex(it => !it.separator && !it.spacer && !it.disabled);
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
  footerHint = '↑/↓ Move · Enter Select · Esc Back',
  searchable = false,
  multiMark = false,
  markBadge = 'marked',
  markedHint = 'marked for removal',
  submitMarkedLabel = n => `Enter Delete ${n} marked`,
  submitCurrentLabel = 'Enter Delete current',
  searchPlaceholder = 'press / to search',
  hotkeys = {},
  helpLines = null,
  showDetailBox = true,
  highlightRow = false,
  io,
}) {
  let query = searchable ? String(initialQuery ?? '') : '';
  let searching = false;
  let searchEnteredFromTop = false;
  const isNavigable = it => Boolean(it && !it.separator && !it.spacer && !it.disabled);
  const isMarkable = it => Boolean(it && !it.separator && !it.spacer && !it.pinned && !it.disabled && !it.unmarkable);
  const markableValues = new Set(items.filter(isMarkable).map(it => it.value));
  const marked = new Set(multiMark ? [...initialMarked].filter(v => markableValues.has(v)) : []);

  const initialView = searchable ? filterMenuItems(items, query) : { visibleItems: items };
  let cursor = initialIndex >= 0 && !query.trim() && isNavigable(items[initialIndex])
    ? initialIndex
    : pickSearchCursor(initialView.visibleItems, Boolean(query.trim()));
  if (!initialView.visibleItems.some(isNavigable)) {
    if (!searchable) return { type: 'cancel', query, markedValues: [...marked] };
  }

  const maxWidth = Math.max(24, Math.min(io.columns - 2, 88));

  while (true) {
    const rawView = searchable
      ? filterMenuItems(items, query)
      : { visibleItems: items, matchedCount: items.length, searchableTotal: items.length };
    const allowSpacers = io.rows >= 20 && !query.trim();
    const visibleItems = allowSpacers ? rawView.visibleItems : rawView.visibleItems.filter(it => !it.spacer);
    const { matchedCount, searchableTotal } = rawView;

    if (cursor < 0 || cursor >= visibleItems.length || !isNavigable(visibleItems[cursor])) {
      cursor = pickSearchCursor(visibleItems, Boolean(query.trim()));
    }

    const selected = visibleItems[cursor];
    const selectedMarked = Boolean(multiMark && selected && marked.has(selected.value));
    const detailLines = [];
    if (selected) {
      if (selectedMarked) {
        detailLines.push(`${t.muted(selected.label)}  ${t.muted(`${markedHint} (press Space to unmark)`)}`);
      } else {
        const mode = selected.safetyBadge || modeLabel(selected.mode);
        const heading = mode
          ? `${t.heading(selected.label)}  ${t.muted(mode)}`
          : t.heading(selected.label);
        detailLines.push(heading);
      }
      if (selected.description) {
        detailLines.push(t.muted(selected.description));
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
      const bannerWidth = Math.max(12, maxWidth - 2);
      const wrapped = String(statusBanner)
        .split(/\r?\n/u)
        .flatMap(line => wrapVisible(line, bannerWidth));
      const bannerLines = wrapped.slice(0, 3);
      if (wrapped.length > 3 && bannerLines.length > 0) {
        bannerLines[bannerLines.length - 1] = `${bannerLines[bannerLines.length - 1]}${t.muted('…')}`;
      }
      activeHeaderLines = [...activeHeaderLines, '', ...bannerLines.map(line => `  ${line}`)];
    }
    if (searchable) {
      let searchBar;
      if (searching) {
        searchBar = `  ${t.focus('❯')} ${t.focus('Search')}  ${query ? t.heading(query) : ''}${t.accent('▏')}  ${t.muted(`(${matchedCount}/${searchableTotal})`)}`;
      } else if (query) {
        searchBar = `    ${t.muted('Search')}  ${t.heading(query)}  ${t.muted(`(${matchedCount}/${searchableTotal} — / or Backspace to edit)`)}`;
      } else {
        searchBar = `    ${t.muted('Search')}  ${t.muted(`(${searchableTotal} — ${searchPlaceholder})`)}`;
      }
      if (multiMark) {
        const markCountText = marked.size > 0 ? t.warn(`${marked.size} selected`) : t.muted('0');
        searchBar += `   ${t.muted('Marked')}  ${markCountText}`;
      }
      activeHeaderLines = [...activeHeaderLines, ...(statusBanner ? [] : ['']), searchBar];
    }

    const compactRows = io.rows <= 25;
    const screenDetail = showDetailBox
      ? (compactRows ? detailLines.slice(0, 2) : detailLines)
        .map(l => `  ${visibleLength(l) > maxWidth ? clipVisible(l, maxWidth) : l}`)
      : [];
    const chromeLines = showDetailBox ? (compactRows ? 4 : 7) : (compactRows ? 3 : 4);
    const reservedLines = activeHeaderLines.length + screenDetail.length + chromeLines;
    const viewportHeight = Math.max(3, io.rows - reservedLines);

    // Keep cursor visible inside scrollable window
    let start = Math.max(0, cursor - Math.floor(viewportHeight / 2));
    if (start + viewportHeight > visibleItems.length) {
      start = Math.max(0, visibleItems.length - viewportHeight);
    }
    const end = Math.min(visibleItems.length, start + viewportHeight);

    const renderable = visibleItems.filter(it => !it.separator && !it.spacer);
    const badges = renderable.filter(it => it.badge);
    const maxBadgeWidth = Math.max(
      multiMark ? visibleLength(markBadge) : 0,
      badges.length ? Math.max(...badges.map(it => visibleLength(it.badge))) : 0,
    );
    const markGutter = multiMark ? 2 : 0;
    const labelCap = Math.max(
      10,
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
    const rowWidth = maxWidth;
    for (let i = start; i < end; i++) {
      const item = visibleItems[i];
      if (item.spacer) {
        bodyLines.push('');
        continue;
      }
      if (item.separator) {
        if (bodyLines.length > 0) bodyLines.push('');
        bodyLines.push(`  ${t.muted(item.separator)}`);
        continue;
      }
      const isSelected = !searching && i === cursor && !item.disabled;
      const isMarked = Boolean(multiMark && isMarkable(item) && marked.has(item.value));
      const pointer = isSelected
        ? (highlightRow ? t.accent('❯') : t.focus('❯'))
        : (searching && i === cursor && !item.disabled)
          ? t.muted('·')
          : item.recommended
            ? t.muted('★')
            : ' ';
      const markPrefix = multiMark ? (isMarked ? `${t.muted('×')} ` : '  ') : '';
      const rawLabel = String(item.label ?? '');
      const plainLabel = stripAnsi(rawLabel);
      const fittedLabel = plainLabel.length > labelCap
        ? clipVisible(plainLabel, labelCap)
        : rawLabel;

      if (highlightRow && isSelected) {
        const plainLabel = stripAnsi(fittedLabel);
        const plainBadge = item.badge ? stripAnsi(String(item.badge)) : '';
        const leftPart = plainBadge
          ? `${pointer} ${markPrefix}${padVisible(plainLabel, labelColumnWidth)}  ${plainBadge}`
          : `${pointer} ${markPrefix}${plainLabel}`;
        const clippedLeft = visibleLength(leftPart) > rowWidth ? clipVisible(leftPart, rowWidth) : leftPart;
        const trailingPad = Math.max(0, rowWidth - visibleLength(clippedLeft));
        bodyLines.push(`  ${t.rowHighlight(`${clippedLeft}${' '.repeat(trailingPad)}`)}`);
        continue;
      }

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
    if (searching) {
      effectiveFooter = 'Type to filter · ↓/Enter Focus list · Backspace Delete · Esc Leave search';
    } else if (multiMark) {
      const footerParts = [
        '↑/↓ Move',
        'Space Mark',
        'a All',
        ...(marked.size > 0 ? ['u Unmark'] : []),
        marked.size > 0 ? submitMarkedLabel(marked.size) : submitCurrentLabel,
        ...(searchable ? ['/ Search'] : []),
        'Esc Back',
      ];
      effectiveFooter = footerParts.join(' · ');
    } else if (searchable && !effectiveFooter.includes('/ Search')) {
      const escIdx = effectiveFooter.lastIndexOf('· Esc');
      effectiveFooter = escIdx >= 0
        ? `${effectiveFooter.slice(0, escIdx)}· / Search ${effectiveFooter.slice(escIdx)}`
        : `${effectiveFooter} · / Search`;
    }

    const screen = [
      ...activeHeaderLines.map(l => (visibleLength(l) > maxWidth + 2 ? clipVisible(l, maxWidth + 2) : l)),
      ...(!showDetailBox || !compactRows ? [''] : []),
      ...bodyLines,
      ...(showDetailBox ? [
        '',
        `  ${divider(Math.max(4, maxWidth))}`,
        ...screenDetail,
      ] : []),
      ...(compactRows && showDetailBox ? [] : ['']),
      `  ${t.muted(visibleLength(effectiveFooter) > maxWidth ? clipVisible(effectiveFooter, maxWidth) : effectiveFooter)}`,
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
      if (key.name === 'enter' || key.name === 'down') {
        searching = false;
        searchEnteredFromTop = false;
        cursor = pickSearchCursor(visibleItems, Boolean(query.trim()));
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

    if (key.name === 'escape') {
      return { type: 'cancel', query, markedValues: [...marked] };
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
    if (multiMark && key.name === 'space') {
      if (isMarkable(selected)) {
        if (marked.has(selected.value)) marked.delete(selected.value);
        else marked.add(selected.value);
      }
      continue;
    }
    if (multiMark && key.name === 'char' && key.char === 'a') {
      const visibleMarkable = visibleItems.filter(isMarkable);
      if (visibleMarkable.length > 0) {
        const allMarked = visibleMarkable.every(it => marked.has(it.value));
        for (const it of visibleMarkable) {
          if (allMarked) marked.delete(it.value);
          else marked.add(it.value);
        }
      }
      continue;
    }
    if (multiMark && marked.size > 0 && key.name === 'char' && key.char === 'u') {
      marked.clear();
      continue;
    }
    if (helpLines && !searching && key.name === 'char' && key.char === '?') {
      const helpScreen = [
        `  ${t.heading('Keyboard Shortcuts')}`,
        '',
        ...helpLines.map(line => `  ${line}`),
        '',
        `  ${divider(Math.max(4, maxWidth))}`,
        `  ${t.muted('Press any key to return')}`,
      ].join('\n');
      io.render(helpScreen);
      const hk = await io.readKey();
      if (hk.name === 'ctrl-c') return { type: 'quit', query, markedValues: [...marked] };
      continue;
    }
    if (hotkeys && key.name === 'char' && key.char) {
      const hotkeyKey = Object.prototype.hasOwnProperty.call(hotkeys, key.char)
        ? key.char
        : key.char.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(hotkeys, hotkeyKey)) {
        const targetValue = hotkeys[hotkeyKey];
        const targetItem = visibleItems.find(it => !it.separator && !it.disabled && it.value === targetValue);
        if (targetItem) {
          return { type: 'select', value: targetItem.value, item: targetItem, index: items.indexOf(targetItem), query, markedValues: [...marked], hotkey: hotkeyKey };
        }
        continue;
      }
    }
    if (key.name === 'up') {
      const firstIdx = visibleItems.findIndex(it => !it.separator && !it.disabled);
      if (searchable && (firstIdx < 0 || cursor <= firstIdx)) {
        searching = true;
        searchEnteredFromTop = true;
      } else {
        cursor = nextSelectableIndex(visibleItems, cursor, -1);
      }
      continue;
    }
    if (key.name === 'down') {
      cursor = nextSelectableIndex(visibleItems, cursor, 1);
      continue;
    }
    if (key.name === 'enter') {
      if (selected?.pinned && selected.value === '__back__') {
        return { type: 'cancel', query, markedValues: [...marked] };
      }
      if (multiMark && marked.size > 0) {
        const markedItems = items.filter(it => marked.has(it.value));
        return { type: 'submit-marked', items: markedItems, values: [...marked], query };
      }
      if (selected && !selected.disabled && !selected.separator) {
        return { type: 'select', value: selected.value, item: selected, index: items.indexOf(selected), query, markedValues: [...marked] };
      }
    }
  }
}

/**
 * Interactive multi-select checkbox list (Space toggles, a toggles all, u unmarks all, Enter confirms, Esc cancels).
 */
export async function multiSelect({
  headerLines = [],
  title,
  subtitle = '',
  items = [],
  minSelected = 0,
  footerHint = '↑/↓ Move · Space Toggle · a All · u Unmark · Enter Confirm · Esc Back',
  io,
}) {
  if (!items.length) return { cancelled: false, values: [] };
  const checked = new Set(items.filter(it => it.checked).map(it => it.value));
  let cursor = 0;
  let errorMsg = '';

  while (true) {
    const maxWidth = Math.max(24, Math.min(io.columns - 2, 88));
    const clippedSub = subtitle ? clipVisible(String(subtitle), Math.max(16, maxWidth - 2)) : '';
    const lines = [
      ...(headerLines.length ? [...headerLines, ''] : []),
      `  ${t.heading(title)}`,
      ...(clippedSub ? [`  ${t.muted(clippedSub)}`] : []),
      '',
    ];

    const reserved = lines.length + (errorMsg ? 2 : 0) + 4;
    const viewHeight = Math.max(3, io.rows - reserved);
    let start = Math.max(0, cursor - Math.floor(viewHeight / 2));
    if (start + viewHeight > items.length) {
      start = Math.max(0, items.length - viewHeight);
    }
    const end = Math.min(items.length, start + viewHeight);
    if (start > 0) {
      lines.push(t.muted(`  ↑ ${start} more above`));
    }
    for (let i = start; i < end; i++) {
      const item = items[i];
      const isSelected = i === cursor;
      const box = checked.has(item.value) ? t.ok('[x]') : t.muted('[ ]');
      const pointer = isSelected ? t.focus('❯') : ' ';
      const label = isSelected ? t.focus(item.label) : item.label;
      const hint = item.hint ? `  ${t.muted(item.hint)}` : '';
      let row = `  ${pointer} ${box} ${label}${hint}`;
      if (visibleLength(row) > maxWidth) row = clipVisible(row, maxWidth);
      lines.push(row);
    }
    if (end < items.length) {
      lines.push(t.muted(`  ↓ ${items.length - end} more below`));
    }

    if (errorMsg) {
      lines.push('', `  ${icon.warn()} ${t.warn(errorMsg)}`);
    }

    lines.push(
      '',
      `  ${divider(Math.max(4, maxWidth - 2))}`,
      `  ${t.muted(visibleLength(footerHint) > maxWidth ? clipVisible(footerHint, maxWidth) : footerHint)}`
    );

    io.render(lines.join('\n'));
    const key = await io.readKey();
    errorMsg = '';

    if (key.name === 'ctrl-c' || key.name === 'escape') {
      return { cancelled: true, values: [] };
    }
    if (key.name === 'up') {
      cursor = (cursor - 1 + items.length) % items.length;
      continue;
    }
    if (key.name === 'down') {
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
    if (key.name === 'char' && key.char === 'u') {
      checked.clear();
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
  headerLines = [],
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
    // Cursor always sits at the actual insertion point right after `› `, NEVER at the end of a placeholder.
    const inputLine = value
      ? `  ${t.accent('›')} ${t.heading(value)}${t.accent('▏')}`
      : `  ${t.accent('›')} ${t.accent('▏')}`;

    const hintParts = [];
    if (defaultValue) {
      hintParts.push(`Enter keep "${defaultValue}" · Backspace edit`);
    } else if (placeholder) {
      hintParts.push(`Example: ${placeholder}`);
    }
    const hintLine = hintParts.length ? `  ${t.muted(hintParts.join(' · '))}` : null;

    const lines = [
      ...(headerLines.length ? [...headerLines, ''] : []),
      `  ${t.heading(title)}`,
      ...(subtitle ? [`  ${t.muted(subtitle)}`] : []),
      '',
      ...(promptLabel ? [`  ${t.muted(promptLabel)}`] : []),
      inputLine,
      ...(hintLine ? [hintLine] : []),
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
 * Preview-then-confirm gate for mutating actions.
 * Defaults to highlighting Confirm (`defaultConfirm = true`): Enter confirms, ↑/↓ switches, Esc cancels.
 */
export async function confirmAction({
  title,
  willDo = [],
  willNotTouch = [],
  notices = [],
  previewText = '',
  confirmLabel = 'Proceed',
  cancelLabel = 'Cancel (go back)',
  dangerous = false,
  defaultConfirm = true,
  io,
}) {
  let choice = defaultConfirm ? 1 : 0;
  const contentWidth = Math.max(24, Math.min((io?.columns || 80) - 4, 140));
  const previewWrapped = previewText
    ? formatOutputViewerLines(previewText, Math.max(20, contentWidth - 2), { margin: '    ' })
    : [];
  const previewLines = previewWrapped.slice(0, Math.max(3, io.rows - 16));
  const totalPreview = previewWrapped.length;

  while (true) {
    const lines = [
      `  ${dangerous ? icon.err() : icon.info()} ${t.heading(title)}`,
      '',
    ];

    if (willDo.length) {
      lines.push(`  ${t.muted('What will happen')}`);
      for (const l of willDo) {
        lines.push(...wrapIndented(`    ${icon.bullet()} `, l, { width: contentWidth + 2, continuationIndent: '      ' }));
      }
      lines.push('');
    }
    if (willNotTouch.length) {
      lines.push(`  ${t.muted('What will NOT be touched')}`);
      for (const l of willNotTouch) {
        lines.push(...wrapIndented(`    ${icon.ok()} `, l, { width: contentWidth + 2, continuationIndent: '      ' }));
      }
      lines.push('');
    }
    if (notices.length) {
      lines.push(`  ${t.muted('Notes')}`);
      for (const l of notices) {
        lines.push(...wrapIndented(`    ${icon.warn()} `, l, { width: contentWidth + 2, continuationIndent: '      ' }));
      }
      lines.push('');
    }
    if (previewLines.length) {
      lines.push(`  ${t.muted('Preview')}`);
      for (const pl of previewLines) lines.push(pl);
      if (totalPreview > previewLines.length) {
        lines.push(t.muted(`    … (${totalPreview - previewLines.length} more line(s))`));
      }
      lines.push('');
    }

    const cancelBtn = choice === 0 ? t.focus(`❯ ${cancelLabel}`) : `  ${t.muted(cancelLabel)}`;
    const okBtn = choice === 1
      ? (dangerous ? `${t.focus('❯')} ${t.danger(confirmLabel)}` : t.focus(`❯ ${confirmLabel}`))
      : `  ${t.muted(confirmLabel)}`;

    lines.push(
      `  ${divider(contentWidth)}`,
      `  ${okBtn}`,
      `  ${cancelBtn}`,
      '',
      `  ${t.muted(choice === 1 ? 'Enter/y Confirm · ↑/↓ Switch · n/Esc Cancel' : 'Enter/n Cancel · ↑/↓ Switch · y Confirm')}`
    );

    io.render(lines.join('\n'));
    const key = await io.readKey();

    if (key.name === 'ctrl-c' || key.name === 'escape') {
      return false;
    }
    if (key.name === 'char' && (key.char === 'y' || key.char === 'Y')) {
      return true;
    }
    if (key.name === 'char' && (key.char === 'n' || key.char === 'N')) {
      return false;
    }
    if (['up', 'down', 'left', 'right', 'tab'].includes(key.name)) {
      choice = choice === 0 ? 1 : 0;
      continue;
    }
    if (key.name === 'enter') {
      return choice === 1;
    }
  }
}

/**
 * Scrollable viewer for command output or diagnostics, returning cleanly to caller.
 */
export async function outputViewer({
  title,
  content = '',
  tone = 'info',
  backLabel = 'Back to dashboard',
  io,
}) {
  const contentWidth = Math.max(24, Math.min((io?.columns || 80) - 4, 140));
  const allLines = formatOutputViewerLines(content, contentWidth, { margin: '  ' });
  let offset = 0;

  while (true) {
    const viewHeight = Math.max(4, io.rows - 7);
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
      `Enter / Esc ${backLabel}`,
    ];

    const screen = [
      header,
      ...(scrollNote ? [scrollNote] : []),
      `  ${divider(contentWidth)}`,
      ...slice,
      '',
      `  ${divider(contentWidth)}`,
      `  ${t.muted(footerParts.join(' · '))}`,
    ].join('\n');

    io.render(screen);
    const key = await io.readKey();

    if (key.name === 'ctrl-c') return { action: 'quit' };
    if (key.name === 'enter' || key.name === 'escape') {
      return { action: 'back' };
    }
    if (key.name === 'down') {
      offset = Math.min(maxOffset, offset + 1);
      continue;
    }
    if (key.name === 'up') {
      offset = Math.max(0, offset - 1);
      continue;
    }
    if (key.name === 'pagedown') {
      offset = Math.min(maxOffset, offset + Math.max(1, viewHeight - 2));
      continue;
    }
    if (key.name === 'pageup') {
      offset = Math.max(0, offset - Math.max(1, viewHeight - 2));
      continue;
    }
  }
}
