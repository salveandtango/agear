import { runDiff } from '../commands/inspect.mjs';
import { runList } from '../commands/list.mjs';
import { runRemove } from '../commands/remove.mjs';
import { runUpdateSkills } from '../commands/update.mjs';
import {
  icon,
  matchesQuery,
  padVisible,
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

/**
 * Interactive searchable browser for managed Skills, Extensions, and Project Skills.
 * Supports live `/` search, `f` filter cycling, detail view, upstream check, diff, and previewed removal.
 */
export async function runSkillBrowser({ io, envOpts = {}, onMutated = null, initialFilter = 'all', initialQuery = '' }) {
  let query = String(initialQuery ?? '');
  let searching = false;
  let searchEnteredFromTop = false;
  let statusBanner = '';
  let filterIdx = Math.max(0, FILTER_MODES.findIndex(m => m.id === initialFilter));
  let cursor = 0;

  async function runRemoveFlow(item) {
    const rmArgs = item.kind === 'skill'
      ? ['skill', item.id]
      : item.kind === 'project-skill'
        ? ['project', `${item.project}/${item.id}`]
        : ['extension', `${item.host}/${item.id}`];
    const dryRes = runRemove(rmArgs, { dryRun: true });
    const okDel = await confirmAction({
      title: `Confirm Removal: ${item.label}`,
      willDo: [
        `Delete ${item.label} from your local sync repo`,
        'Clean any upstream tracking entry and unlink/uninstall local projection',
      ],
      willNotTouch: [
        'Unmanaged local directories not managed by agear',
        'Remote Git repository until you run `agear sync`',
      ],
      previewText: dryRes.text,
      confirmLabel: `Delete ${item.label}`,
      cancelLabel: 'Cancel (stay in list)',
      dangerous: true,
      io,
    });
    if (okDel) {
      runRemove(rmArgs, {});
      if (onMutated) onMutated();
      statusBanner = `${icon.ok()} ${t.ok(`Removed ${item.label}`)}`;
    }
    return { quit: false };
  }

  while (true) {
    const mode = FILTER_MODES[filterIdx];
    const listed = runList([], {});
    const allItems = [
      ...(listed.skills ?? []).map(s => ({
        kind: 'skill',
        id: s.id,
        label: `skill/${s.id}`,
        status: s.status,
        upstream: s.upstream,
        description: s.description,
        path: s.path,
      })),
      ...(listed.extensions ?? []).map(e => ({
        kind: 'extension',
        host: e.host,
        id: e.id,
        version: e.version,
        label: `extension/${e.host}/${e.id}`,
        status: e.status,
        upstream: e.upstream,
        description: e.description || '',
        path: e.path,
      })),
      ...(listed.projectSkills ?? []).map(ps => ({
        kind: 'project-skill',
        project: ps.project,
        id: ps.id,
        label: `project/${ps.project}/${ps.id}`,
        status: ps.status,
        upstream: null,
        description: ps.description || '',
        path: ps.path,
      })),
    ];

    const queryMatched = allItems.filter(it => (
      matchesQuery(query, [it.id, it.label, it.kind, it.host, it.project, it.description, it.upstream, it.status])
    ));
    const filtered = queryMatched.filter(it => matchesCategory(it, mode.id));

    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);

    const viewHeight = Math.max(6, io.rows - 14);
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
      const nameCap = Math.max(20, Math.min(40, io.columns - 36));
      const nameWidth = Math.min(
        nameCap,
        Math.max(...filtered.map(it => visibleLength(it.label))),
      );
      const statusWidth = Math.max(...filtered.map(it => statusText(it.status).length));
      if (start > 0) rows.push(t.muted(`  ↑ ${start} more above`));
      for (let i = start; i < end; i++) {
        const it = filtered[i];
        const sel = !searching && i === cursor;
        const pointer = sel ? t.focus('❯') : (searching && i === 0 ? t.muted('·') : ' ');
        const fittedName = visibleLength(it.label) > nameWidth
          ? clipVisible(it.label, nameWidth)
          : it.label;
        const nameStyled = sel
          ? t.focus(padVisible(fittedName, nameWidth))
          : padVisible(fittedName, nameWidth);
        const statusStyled = padVisible(statusBadge(it.status), statusWidth);
        const source = t.muted(it.upstream || 'local');
        rows.push(`  ${pointer} ${nameStyled}   ${statusStyled}   ${source}`);
      }
      if (end < filtered.length) rows.push(t.muted(`  ↓ ${filtered.length - end} more below`));
    }

    const current = searching ? filtered[0] : filtered[cursor];
    const detailLines = current
      ? [
          `${t.heading(current.label)}  ${statusBadge(current.status)}`,
          ...(current.description ? [t.muted(current.description)] : []),
          `${t.muted('Source')} ${current.upstream || 'local'}  ${t.muted('·')}  ${t.muted('Path')} ${t.muted(current.path)}`,
        ]
      : [t.muted('Press `/` to search, `←/→` or `Tab` to switch category, or `Esc` to return to the dashboard.')];

    const searchPointer = searching ? t.focus('❯') : ' ';
    const searchLabel = searching ? t.focus('Search') : t.muted('Search');
    const searchDisplay = searching
      ? `${query ? t.heading(query) : ''}${t.accent('▏')}`
      : query
        ? `${t.heading(query)}  ${t.muted('(/ or ↑ at top to edit · c clear)')}`
        : t.muted('(press / or ↑ at top to search)');
    const footerHint = searching
      ? 'Type to filter live · ↓/↑ Jump to list · Enter Open top · Backspace Delete · Esc Leave search'
      : '↑/↓ Navigate (↑ top → Search) · ←/→/Tab/f Category · Enter Actions · d Remove · / Search · c Clear · Esc Back';

    const screen = [
      `  ${t.heading('Browse Skills & Extensions')}  ${t.muted(`(${filtered.length}/${allItems.length})`)}`,
      ...(statusBanner ? [`  ${statusBanner}`] : []),
      `  ${categoryTabs}`,
      `  ${searchPointer} ${searchLabel}  ${searchDisplay}`,
      '',
      ...rows,
      '',
      `  ${divider(io.columns - 4)}`,
      ...detailLines.map(l => `  ${l}`),
      '',
      `  ${t.muted(footerHint)}`,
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
      if (key.name === 'enter') {
        searching = false;
        searchEnteredFromTop = false;
        cursor = 0;
        if (!filtered.length) continue;
        openCurrentActions = true;
      } else if (key.name === 'down') {
        // Blur search input immediately and focus the first item in the list
        searching = false;
        searchEnteredFromTop = false;
        cursor = 0;
        continue;
      } else if (key.name === 'up') {
        // Climbing up from the list clamps cleanly at the search bar;
        // pressing up right after `/` or typing blurs into the list immediately.
        if (searchEnteredFromTop) {
          continue;
        }
        searching = false;
        cursor = Math.max(0, filtered.length - 1);
        continue;
      } else if (key.name === 'tab') {
        filterIdx = (filterIdx + 1) % FILTER_MODES.length;
        cursor = 0;
        statusBanner = '';
        continue;
      } else if (key.name === 'backspace') {
        query = query.slice(0, -1);
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      } else if (key.name === 'space') {
        query += ' ';
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      } else if (key.name === 'char' && key.char) {
        query += key.char;
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      } else {
        continue;
      }
    }

    if (!openCurrentActions) {
      if (key.name === 'escape' || (key.name === 'char' && key.char === 'q')) {
        return { quit: false };
      }
      if (key.name === 'up' || (key.name === 'char' && key.char === 'k')) {
        if (!filtered.length || cursor <= 0) {
          // Pressing Up at the top of the list seamlessly returns focus to the search bar
          searching = true;
          searchEnteredFromTop = true;
          statusBanner = '';
        } else {
          cursor -= 1;
        }
        continue;
      }
      if (key.name === 'down' || (key.name === 'char' && key.char === 'j')) {
        if (filtered.length && cursor < filtered.length - 1) {
          cursor += 1;
        }
        continue;
      }
      if (key.name === 'right' || key.name === 'tab' || (key.name === 'char' && key.char === 'f')) {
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
      if (key.name === 'char' && key.char >= '1' && key.char <= String(FILTER_MODES.length)) {
        filterIdx = Number(key.char) - 1;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'char' && key.char === 'c') {
        query = '';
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
      if (key.name === 'char' && key.char === 'd' && current) {
        statusBanner = '';
        const res = await runRemoveFlow(current);
        if (res.quit) return { quit: true };
        continue;
      }
      if (key.name === 'enter' && current) {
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
        ...(current.kind === 'skill' && current.upstream ? [{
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
          description: 'Preview dry-run deletion and double-confirm removal from sync repo & local projections.',
          safetyNote: 'Requires two-step confirmation; both steps default to Cancel.',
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
        const chk = await runUpdateSkills([current.id], { check: true, ...envOpts });
        if (chk.available?.length > 0) {
          const okPull = await confirmAction({
            title: `Pull Upstream Update for skill/${current.id}`,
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
            const pulled = await runUpdateSkills([current.id], { ...envOpts });
            if (onMutated) onMutated();
            const v = await outputViewer({
              title: `Updated skill/${current.id}`,
              content: pulled.text,
              tone: 'ok',
              backLabel: 'Back to search results',
              io,
            });
            if (v.action === 'quit') return { quit: true };
            statusBanner = `${icon.ok()} ${t.ok(`Updated skill/${current.id}`)}`;
          }
        } else {
          const v = await outputViewer({
            title: `Upstream Check: skill/${current.id}`,
            content: chk.text,
            tone: 'ok',
            backLabel: 'Back to search results',
            io,
          });
          if (v.action === 'quit') return { quit: true };
        }
      } else if (pick.value === 'remove') {
        const res = await runRemoveFlow(current);
        if (res.quit) return { quit: true };
      }
    }
  }
}
