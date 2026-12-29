import { runDiff } from '../commands/inspect.mjs';
import { runList } from '../commands/list.mjs';
import { runRemove } from '../commands/remove.mjs';
import { runUpdateSkills } from '../commands/update.mjs';
import {
  icon,
  matchesQuery,
  padVisible,
  stripControlChars,
  truncateVisible as clipVisible,
  visibleLength,
} from '../core/ui.mjs';
import {
  confirmAction,
  divider,
  outputViewer,
  selectMenu,
} from './terminal.mjs';
import { t } from './theme.mjs';

const FILTER_MODES = [
  { id: 'all', label: 'All' },
  { id: 'skills', label: 'Skills' },
  { id: 'extensions', label: 'Extensions' },
  { id: 'projects', label: 'Projects' },
  { id: 'issues', label: 'Issues' },
];

function matchesCategory(item, modeId) {
  if (modeId === 'skills') return item.kind === 'skill';
  if (modeId === 'extensions') return item.kind === 'extension';
  if (modeId === 'projects') return item.kind === 'project-skill';
  if (modeId === 'issues') return item.status !== 'synced';
  return true;
}

function itemRemoveArgs(item) {
  if (item.kind === 'skill') return ['skill', item.id];
  if (item.kind === 'project-skill') return ['project', `${item.project}/${item.id}`];
  return ['extension', `${item.host}/${item.id}`];
}

/**
 * Interactive searchable browser for managed Skills, Extensions, and Project Skills.
 * Supports live `/` search, `←/→/Tab` category tabs, `Space`/`a`/`u` multi-mark removal,
 * detail actions, upstream checks, diffs, and unified confirmation.
 */
export async function runSkillBrowser({ io, envOpts = {}, onMutated = null, initialFilter = 'all', initialQuery = '' }) {
  let query = String(initialQuery ?? '');
  let searching = false;
  let searchEnteredFromTop = false;
  let statusBanner = '';
  let filterIdx = Math.max(0, FILTER_MODES.findIndex(m => m.id === initialFilter));
  let cursor = 0;
  let needsReload = true;
  let allItems = [];
  const marked = new Set();

  async function runBatchRemoveFlow(targets) {
    if (!targets.length) return { quit: false };
    const labels = targets.map(it => it.label);
    const isBatch = labels.length > 1;
    const summary = isBatch ? `${labels.length} items` : labels[0];
    const listPreview = labels.slice(0, 6).join(', ')
      + (labels.length > 6 ? ` (+${labels.length - 6} more)` : '');
    const dryPreview = targets
      .map(it => runRemove(itemRemoveArgs(it), { dryRun: true }).text)
      .join('\n\n');
    const okDel = await confirmAction({
      title: isBatch ? `Confirm Removal (${labels.length} items)` : `Confirm Removal: ${labels[0]}`,
      willDo: [
        isBatch
          ? `Delete ${labels.length} selected items from your local sync repo: ${listPreview}`
          : `Delete ${labels[0]} from your local sync repo`,
        'Clean any upstream tracking entry and unlink/uninstall local projection',
      ],
      willNotTouch: [
        'Unmanaged local directories not managed by agear',
        'Remote Git repository until you run `agear sync`',
      ],
      previewText: dryPreview,
      confirmLabel: `Delete ${summary}`,
      cancelLabel: 'Cancel (stay in list)',
      dangerous: true,
      io,
    });
    if (okDel) {
      const succeeded = [];
      const failed = [];
      const errorBlocks = [];
      for (const it of targets) {
        try {
          runRemove(itemRemoveArgs(it), {});
          succeeded.push(it);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failed.push({ item: it, msg });
          errorBlocks.push(`${icon.err()} ${it.label}: ${msg}`);
        }
      }
      for (const it of succeeded) {
        marked.delete(it.label);
      }
      if (succeeded.length > 0) {
        needsReload = true;
        if (onMutated) onMutated();
      }
      if (failed.length > 0) {
        const v = await outputViewer({
          title: `Removed ${succeeded.length}/${targets.length} item(s) (${failed.length} failed)`,
          content: errorBlocks.join('\n\n'),
          tone: 'warn',
          backLabel: 'Back to search results',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
      if (succeeded.length > 0) {
        statusBanner = succeeded.length === 1
          ? `${icon.ok()} ${t.ok(`Removed ${succeeded[0].label}`)}`
          : `${icon.ok()} ${t.ok(`Removed ${succeeded.length} item(s)`)}`;
      }
    }
    return { quit: false };
  }

  while (true) {
    const mode = FILTER_MODES[filterIdx];
    if (needsReload) {
      const listed = runList([], {});
      allItems = [
        ...(listed.skills ?? []).map(s => ({
          kind: 'skill',
          id: s.id,
          label: `skill/${s.id}`,
          status: s.status,
          upstream: s.upstream ? stripControlChars(s.upstream) : null,
          description: stripControlChars(s.description),
          path: s.path,
        })),
        ...(listed.extensions ?? []).map(e => ({
          kind: 'extension',
          host: e.host,
          id: e.id,
          version: e.version,
          label: `extension/${e.host}/${e.id}`,
          status: e.status,
          upstream: e.upstream ? stripControlChars(e.upstream) : null,
          description: stripControlChars(e.description || ''),
          path: e.path,
        })),
        ...(listed.projectSkills ?? []).map(ps => ({
          kind: 'project-skill',
          project: ps.project,
          id: ps.id,
          label: `project/${ps.project}/${ps.id}`,
          status: ps.status,
          upstream: ps.upstream ? stripControlChars(ps.upstream) : null,
          description: stripControlChars(ps.description || ''),
          path: ps.path,
        })),
      ];
      needsReload = false;
    }

    const validLabels = new Set(allItems.map(it => it.label));
    for (const key of [...marked]) {
      if (!validLabels.has(key)) marked.delete(key);
    }

    const queryMatched = allItems.filter(it => (
      matchesQuery(query, [it.id, it.label, it.kind, it.host, it.project, it.description, it.upstream, it.status])
    ));
    const filtered = queryMatched.filter(it => matchesCategory(it, mode.id));

    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);

    const maxWidth = Math.max(24, io.columns - 2);
    const viewHeight = Math.max(3, io.rows - 14);
    let start = Math.max(0, cursor - Math.floor(viewHeight / 2));
    if (start + viewHeight > filtered.length) start = Math.max(0, filtered.length - viewHeight);
    const end = Math.min(filtered.length, start + viewHeight);

    const statusBadge = st => t.status(st);
    const statusText = st => String(st ?? '');

    const categoryTabs = FILTER_MODES.map((m, idx) => {
      const count = queryMatched.filter(it => matchesCategory(it, m.id)).length;
      const text = `${m.label} (${count})`;
      if (idx === filterIdx) return t.focus(`[${text}]`);
      if (m.id === 'issues' && count > 0) return t.warn(text);
      return t.muted(text);
    }).join('  ');

    const rows = [];
    if (!filtered.length) {
      rows.push(`  ${t.muted(query ? `No items match "${query}" in ${mode.label}.` : `No items in ${mode.label}.`)}`);
    } else {
      const nameCap = Math.max(12, Math.min(40, maxWidth - 22));
      const nameWidth = Math.min(
        nameCap,
        Math.max(...filtered.map(it => visibleLength(it.label))),
      );
      const statusWidth = Math.max(
        'marked'.length,
        ...filtered.map(it => statusText(it.status).length),
      );
      if (start > 0) rows.push(t.muted(`  ↑ ${start} more above`));
      for (let i = start; i < end; i++) {
        const it = filtered[i];
        const sel = !searching && i === cursor;
        const isMarked = marked.has(it.label);
        const pointer = sel ? t.focus('❯') : (searching && i === 0 ? t.muted('·') : ' ');
        const markPrefix = isMarked ? `${t.muted('×')} ` : '  ';
        const fittedName = visibleLength(it.label) > nameWidth
          ? clipVisible(it.label, nameWidth)
          : it.label;
        const nameStyled = isMarked
          ? t.muted(padVisible(fittedName, nameWidth))
          : sel
            ? t.focus(padVisible(fittedName, nameWidth))
            : padVisible(fittedName, nameWidth);
        const statusStyled = padVisible(isMarked ? t.muted('marked') : statusBadge(it.status), statusWidth);
        const source = t.muted(it.upstream || 'local');
        let row = `  ${pointer} ${markPrefix}${nameStyled}   ${statusStyled}   ${source}`;
        if (visibleLength(row) > maxWidth) row = clipVisible(row, maxWidth);
        rows.push(row);
      }
      if (end < filtered.length) rows.push(t.muted(`  ↓ ${filtered.length - end} more below`));
    }

    const current = searching ? filtered[0] : filtered[cursor];
    const detailLines = current
      ? [
          marked.has(current.label)
            ? `${t.muted(current.label)}  ${t.muted('marked for removal (press Space to unmark)')}`
            : `${t.heading(current.label)}  ${statusBadge(current.status)}`,
          ...(current.description ? [t.muted(current.description)] : []),
          `${t.muted('Source')} ${current.upstream || 'local'}  ${t.muted('·')}  ${t.muted('Path')} ${t.muted(current.path)}`,
        ]
      : [t.muted('Press `/` to search, `←/→` or `Tab` to switch category, or `Esc` to return to the dashboard.')];

    if (marked.size > 0) {
      const markedLabels = allItems.filter(it => marked.has(it.label)).map(it => it.label);
      const preview = markedLabels.slice(0, 3).join(', ')
        + (markedLabels.length > 3 ? ` (+${markedLabels.length - 3} more)` : '');
      detailLines.push(`${t.warn(`Marked (${marked.size}):`)} ${t.muted(preview)}`);
    }

    const searchPointer = searching ? t.focus('❯') : ' ';
    const searchLabel = searching ? t.focus('Search') : t.muted('Search');
    const markCountText = marked.size > 0 ? t.warn(`${marked.size} selected`) : t.muted('0');
    const searchDisplay = (searching
      ? `${query ? t.heading(query) : ''}${t.accent('▏')}  ${t.muted(`(${filtered.length}/${allItems.length})`)}`
      : query
        ? `${t.heading(query)}  ${t.muted(`(${filtered.length}/${allItems.length} — / or Backspace to edit)`)}`
        : t.muted(`(${filtered.length} — press / or ↑ at top to search)`))
      + `   ${t.muted('Marked')}  ${markCountText}`;

    const footerHint = searching
      ? 'Type to filter · ↓/Enter Focus list · Tab Category · Backspace Delete · Esc Leave search'
      : [
          '↑/↓ Move',
          '←/→/Tab Category',
          'Space Mark',
          'a All',
          ...(marked.size > 0 ? ['u Unmark'] : []),
          marked.size > 0 ? `Enter Delete ${marked.size} marked` : 'Enter Actions',
          '/ Search',
          'Esc Back',
        ].join(' · ');

    const clippedDetails = (io.rows <= 15 ? detailLines.slice(0, 2) : detailLines)
      .map(l => `  ${visibleLength(l) > maxWidth ? clipVisible(l, maxWidth) : l}`);
    const screen = [
      `  ${t.heading('Browse Skills & Extensions')}  ${t.muted(`(${filtered.length}/${allItems.length})`)}`,
      ...(statusBanner ? [`  ${statusBanner}`] : []),
      clipVisible(`  ${categoryTabs}`, maxWidth + 2),
      clipVisible(`  ${searchPointer} ${searchLabel}  ${searchDisplay}`, maxWidth + 2),
      '',
      ...rows,
      '',
      `  ${divider(Math.max(4, maxWidth - 2))}`,
      ...clippedDetails,
      '',
      `  ${t.muted(visibleLength(footerHint) > maxWidth ? clipVisible(footerHint, maxWidth) : footerHint)}`,
    ].join('\n');

    io.render(screen);
    const key = await io.readKey();

    if (key.name === 'ctrl-c') return { quit: true };

    let openCurrentActions = false;
    if (searching) {
      if (key.name === 'escape') {
        searching = false;
        searchEnteredFromTop = false;
        continue;
      }
      if (key.name === 'enter' || key.name === 'down') {
        searching = false;
        searchEnteredFromTop = false;
        cursor = 0;
        continue;
      }
      if (key.name === 'up') {
        if (searchEnteredFromTop) {
          continue;
        }
        searching = false;
        cursor = Math.max(0, filtered.length - 1);
        continue;
      }
      if (key.name === 'tab') {
        filterIdx = (filterIdx + 1) % FILTER_MODES.length;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'backspace') {
        query = query.slice(0, -1);
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'space') {
        query += ' ';
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'char' && key.char) {
        query += key.char;
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      continue;
    }

    if (key.name === 'escape') {
      return { quit: false };
    }
    if (key.name === 'up') {
      if (!filtered.length || cursor <= 0) {
        searching = true;
        searchEnteredFromTop = true;
        statusBanner = '';
      } else {
        cursor -= 1;
      }
      continue;
    }
    if (key.name === 'down') {
      if (filtered.length && cursor < filtered.length - 1) {
        cursor += 1;
      }
      continue;
    }
    if (key.name === 'right' || key.name === 'tab') {
      filterIdx = (filterIdx + 1) % FILTER_MODES.length;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'left') {
      filterIdx = (filterIdx - 1 + FILTER_MODES.length) % FILTER_MODES.length;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'char' && key.char === '/') {
      searching = true;
      searchEnteredFromTop = false;
      statusBanner = '';
      continue;
    }
    if (query && key.name === 'backspace') {
      query = query.slice(0, -1);
      searching = true;
      searchEnteredFromTop = false;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'space') {
      if (current) {
        if (marked.has(current.label)) marked.delete(current.label);
        else marked.add(current.label);
      }
      continue;
    }
    if (key.name === 'char' && key.char === 'a') {
      if (filtered.length > 0) {
        const allMarked = filtered.every(it => marked.has(it.label));
        for (const it of filtered) {
          if (allMarked) marked.delete(it.label);
          else marked.add(it.label);
        }
      }
      continue;
    }
    if (marked.size > 0 && key.name === 'char' && key.char === 'u') {
      marked.clear();
      continue;
    }
    if (key.name === 'enter') {
      if (marked.size > 0) {
        statusBanner = '';
        const targets = allItems.filter(it => marked.has(it.label));
        const res = await runBatchRemoveFlow(targets);
        if (res.quit) return { quit: true };
        continue;
      }
      if (current) {
        openCurrentActions = true;
      }
    }

    if (openCurrentActions && current) {
      statusBanner = '';
      const actions = [
        {
          value: 'diff',
          label: 'View diff for this item',
          mode: 'read-only',
          description: 'Show any uncommitted workspace or bound-project changes for this item.',
        },
        ...(current.upstream && (current.kind === 'skill' || current.kind === 'project-skill') ? [{
          value: 'check-update',
          label: current.upstream === 'builtin:agear'
            ? 'Check built-in agear update'
            : 'Check upstream GitHub update',
          mode: 'read-only',
          description: current.upstream === 'builtin:agear'
            ? 'Check whether your installed agear CLI bundles a newer version of this built-in skill.'
            : `Check ${current.upstream} for newer commits (asks before pulling).`,
        }] : []),
        {
          value: 'remove',
          label: `Remove ${current.label}`,
          mode: 'confirm',
          description: 'Preview dry-run deletion and confirm removal from sync repo & local projections.',
        },
        {
          value: 'back',
          label: 'Back to search results',
          mode: 'read-only',
          description: 'Return to the skills & extensions browser keeping current search.',
        },
      ];

      const detailHeader = [
        `  ${t.heading(current.label)}  ${statusBadge(current.status)}`,
        `  ${t.muted('Source')}  ${current.upstream || 'local'}`,
        `  ${t.muted('Path')}    ${t.muted(current.path)}`,
        ...(current.description ? [`  ${t.muted(current.description)}`] : []),
      ];

      const pick = await selectMenu({
        headerLines: detailHeader,
        items: actions,
        footerHint: '↑/↓ Move · Enter Select · Esc Back',
        io,
      });
      if (pick.type === 'quit') return { quit: true };
      if (pick.type !== 'select' || pick.value === 'back') continue;

      if (pick.value === 'diff') {
        const diffFilter = current.kind === 'project-skill'
          ? `${current.project}/${current.id}`
          : current.id;
        const diffRes = runDiff([diffFilter]);
        const v = await outputViewer({
          title: `Diff: ${current.label}`,
          content: diffRes.text,
          backLabel: 'Back to search results',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      } else if (pick.value === 'check-update') {
        const updateTargetId = current.kind === 'project-skill'
          ? `project/${current.project}/${current.id}`
          : current.id;
        const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 140));
        const chk = await runUpdateSkills([updateTargetId], { check: true, columns: viewerCols, ...envOpts });
        if (chk.available?.length > 0) {
          const okPull = await confirmAction({
            title: `Pull Upstream Update for ${current.label}`,
            willDo: [
              `Fetch latest commits from ${current.upstream} into your local sync repo`,
              'Update upstreams.json commit metadata',
            ],
            willNotTouch: ['Other skills', 'Your Git remote (until you run sync)'],
            previewText: chk.text,
            confirmLabel: 'Pull update now',
            io,
          });
          if (okPull) {
            const pulled = await runUpdateSkills([updateTargetId], { columns: viewerCols, ...envOpts });
            const pullTone = pulled.errors?.length ? 'err' : (pulled.skippedModified?.length ? 'warn' : 'ok');
            needsReload = true;
            if (onMutated) onMutated();
            const v = await outputViewer({
              title: pulled.updated?.length ? `Updated ${current.label}` : `Upstream Update Result: ${current.label}`,
              content: pulled.text,
              tone: pullTone,
              backLabel: 'Back to search results',
              io,
            });
            if (v.action === 'quit') return { quit: true };
            if (pulled.updated?.length) {
              statusBanner = `${icon.ok()} ${t.ok(`Updated ${current.label}`)}`;
            }
          }
        } else {
          const v = await outputViewer({
            title: `Upstream Check: ${current.label}`,
            content: chk.text,
            tone: 'ok',
            backLabel: 'Back to search results',
            io,
          });
          if (v.action === 'quit') return { quit: true };
        }
      } else if (pick.value === 'remove') {
        const res = await runBatchRemoveFlow([current]);
        if (res.quit) return { quit: true };
      }
    }
  }
}
