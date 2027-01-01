import { existsSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { runApply } from '../commands/apply.mjs';
import { runDiff } from '../commands/inspect.mjs';
import { runSync } from '../commands/sync.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { collectConflicts, resolveConflictById, validateTextResolution } from '../core/conflicts.mjs';
import { formatUnifiedDiff } from '../core/diff.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import { currentBranch, getRemoteUrl, mergeInProgress, runGit } from '../core/git.mjs';
import { callout, icon, plural, section, stripAnsi, style, truncateVisible } from '../core/ui.mjs';
import {
  buildResolvedText,
  detectKeepBothRisks,
  getHunkBothText,
  parseConflictHunks,
  summarizeChoices,
} from './conflict-hunks.mjs';
import {
  editFileInExternalEditor,
  editTextWithExternalEditor,
  openFileInDefaultAppAndWait,
  openTextInDefaultAppAndWait,
  quoteCmdArgument,
  resolveEditorInvocation,
  splitCommandLine,
} from './external-edit.mjs';
import { executeSyncWithProgress } from './sync-worker-client.mjs';
import { confirmAction, outputViewer, runTuiTask, selectMenu } from './terminal.mjs';
import { t } from './theme.mjs';

export { splitCommandLine, quoteCmdArgument, resolveEditorInvocation };

/**
 * Modular action list builder for conflict prompts.
 * PR-2 can pass `extraActions` with `{ value, label, hotkey?, description?, safetyNote?, onSelect? }`.
 */
export function buildConflictActionItems(baseItems, { extraActions = [] } = {}) {
  const extras = Array.isArray(extraActions) ? extraActions.filter(Boolean) : [];
  return [...baseItems, ...extras];
}

function buildExtraHotkeys(baseHotkeys, extraActions = []) {
  const out = { ...baseHotkeys };
  for (const action of (Array.isArray(extraActions) ? extraActions : [])) {
    if (!action?.hotkey || !action?.value) continue;
    const key = String(action.hotkey).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(out, key)) {
      out[key] = action.value;
    }
  }
  return out;
}

async function dispatchExtraAction(pick, actionCtx) {
  if (typeof pick?.item?.onSelect !== 'function') {
    return { handled: false };
  }
  const outcome = await pick.item.onSelect(actionCtx);
  return { handled: true, outcome };
}

function findEditableLocalFile(conflict) {
  const candidates = Array.isArray(conflict?.localPaths) ? conflict.localPaths : [];
  for (const p of candidates) {
    if (!p || !existsSync(p)) continue;
    try {
      const st = statSync(p);
      if (st.isFile()) return p;
      if (st.isDirectory()) {
        const skillMd = join(p, 'SKILL.md');
        if (existsSync(skillMd)) return skillMd;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function displayPath(conflict) {
  return conflict.file || conflict.id;
}

function shortenHomePath(input) {
  const value = String(input ?? '');
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (!home) return value;
  if (value === home) return '~';
  if (value.startsWith(`${home}/`) || value.startsWith(`${home}\\`)) {
    return `~${value.slice(home.length)}`;
  }
  return value;
}

function hunkCalloutLimit(io, fallback = 12) {
  const rows = Number(io?.rows) || 30;
  return Math.max(2, Math.min(fallback, Math.floor((rows - 14) / 2)));
}

function splitDiffLines(text) {
  const raw = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const cleaned = raw
    .map(line => line.replace(/^ {4}/u, ''))
    .filter(line => !/^(?:---|\+\+\+|@@|diff --git |index )/u.test(stripAnsi(line).trimStart()));
  while (cleaned.length && !stripAnsi(cleaned[0]).trim()) cleaned.shift();
  while (cleaned.length && !stripAnsi(cleaned[cleaned.length - 1]).trim()) cleaned.pop();
  return cleaned;
}

function calloutLines(title, lines, tone = 'info', maxLines = 12) {
  const body = lines.slice(0, maxLines).map(line => truncateVisible(line, 220));
  if (lines.length > maxLines) body.push(`... (${lines.length - maxLines} more ${plural(lines.length - maxLines, 'line')})`);
  return callout(title, body, tone).split('\n');
}

function conflictDiffBlock(conflict, maxLines = 10) {
  return calloutLines('Diff', splitDiffLines(conflict.diff), 'info', maxLines);
}

function textLines(text, maxLines = 12) {
  const raw = String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\n$/u, '');
  if (!raw) return ['(empty)'];
  const lines = raw.split('\n');
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more ${plural(lines.length - maxLines, 'line')})`];
}

function formatResolutionError(err) {
  if (err?.code === 'CONFLICT_MARKERS_PRESENT') {
    return 'CONFLICT_MARKERS_PRESENT: resolved content still has conflict markers (<<<<<<< / ======= / >>>>>>>).';
  }
  if (err?.code === 'SECRET_DETECTED') {
    const findings = Array.isArray(err.details?.findings) ? err.details.findings : [];
    const rules = [...new Set(findings.map(finding => finding.rule).filter(Boolean))];
    const where = [...new Set(findings
      .map(finding => `${finding.file}${finding.line ? `:${finding.line}` : ''}`)
      .filter(Boolean))]
      .slice(0, 2)
      .join(', ');
    const count = findings.length || 1;
    return `SECRET_DETECTED: ${count} potential ${plural(count, 'secret')} [${rules.join(', ') || 'secret'}]${where ? ` at ${where}` : ''}.`;
  }
  const code = err?.code ? `${err.code}: ` : '';
  const message = String(err?.message ?? err ?? 'Resolution failed');
  const parts = message.split('\n').map(part => part.trim()).filter(Boolean);
  return `${code}${parts.slice(0, 3).join(' | ')}`;
}

async function editWithExternalEditor(io, initialText, {
  validate,
  fileExtension = '',
  env = undefined,
}) {
  return editTextWithExternalEditor(io, initialText, {
    validate,
    formatError: formatResolutionError,
    fileExtension,
    env,
  });
}

function isReadOnlyMode(ctx, cfg = loadConfig()) {
  return cfg?.syncMode === 'read-only' || Boolean(ctx?.syncDeps?.pullOnly);
}

function resolveWithStrategy(ctx, entry, strategyRaw, extra = {}) {
  const freshCfg = loadConfig();
  if (isReadOnlyMode(ctx, freshCfg) && (entry.conflict.kind === 'git-merge' || strategyRaw !== 'repo')) {
    throw new AgearError(
      'Read-only mode cannot write conflict resolutions back into the sync repo. Use the repo version or switch to read-write mode.',
      { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'READ_ONLY_MODE' },
    );
  }
  const freshLedger = loadApplied();
  return resolveConflictById(freshCfg, freshLedger, entry.conflict.id, strategyRaw, {
    snapshot: entry.conflict,
    ...extra,
  });
}

function statusForEntry(entry) {
  if (entry.resolved) {
    const verb = entry.conflict.kind === 'git-merge' ? 'staged' : 'applied';
    return { text: `✓ ${verb} (${entry.summary || 'resolved'})`, tone: 'ok' };
  }
  const conflict = entry.conflict;
  if (conflict.kind === 'git-merge') {
    if (conflict.subkind === 'deleted-locally') return { text: 'deleted locally', tone: 'warn' };
    if (conflict.subkind === 'deleted-remotely') return { text: 'deleted remotely', tone: 'warn' };
    if (conflict.subkind === 'both-deleted') return { text: 'deleted on both sides', tone: 'warn' };
    const parsed = parseConflictHunks(conflict.stages?.working ?? '');
    if (parsed.binary) return { text: 'binary · unresolved', tone: 'warn' };
    if (parsed.hunks.length > 0) {
      const count = parsed.hunks.length;
      return { text: `${count} hunk${count === 1 ? '' : 's'} · unresolved`, tone: 'warn' };
    }
    return { text: 'unresolved', tone: 'warn' };
  }
  if (conflict.kind === 'skill-unmanaged') return { text: 'unmanaged skill · unresolved', tone: 'warn' };
  if (conflict.kind === 'project-unmanaged') return { text: 'unmanaged project · unresolved', tone: 'warn' };
  if (conflict.kind === 'project-symlink-escape') return { text: 'symlink escape · unresolved', tone: 'err' };
  return { text: 'unresolved', tone: 'warn' };
}

function describeEntry(entry) {
  if (entry.resolved) {
    if (entry.conflict.kind === 'git-merge') {
      return 'Staged for commit. Press Enter to reopen resolution choices before finishing.';
    }
    return 'Applied to the sync repo. Re-entry is disabled to protect the synced copy.';
  }
  const conflict = entry.conflict;
  if (conflict.kind === 'git-merge') {
    if (conflict.subkind === 'deleted-remotely') {
      return 'Modified locally and deleted on remote. Choose keep modified file or accept deletion.';
    }
    if (conflict.subkind === 'deleted-locally') {
      return 'Deleted locally and modified on remote. Choose keep modified file or accept deletion.';
    }
    if (conflict.subkind === 'both-deleted') {
      return 'Deleted on both sides. Accept deletion to stage it.';
    }
    const parsed = parseConflictHunks(conflict.stages?.working ?? '');
    if (parsed.binary) {
      return 'Binary or non-text conflict. Resolve the whole file with Keep local or Use remote.';
    }
    if (parsed.hunks.length > 0) {
      return `Resolve ${parsed.hunks.length} conflict hunk${parsed.hunks.length === 1 ? '' : 's'} in ${displayPath(conflict)} one by one.`;
    }
    if (conflict.hasMarkers || parsed.malformed) {
      return 'Conflict markers are incomplete or malformed. Resolve the whole file with Keep local, Use remote, or Edit manually.';
    }
    return 'No conflict markers found. Resolve the whole file with Keep local, Use remote, or Edit manually.';
  }
  if (conflict.kind === 'skill-unmanaged') {
    return 'Unmanaged local skill differs from the sync repo. Keep local or use the repo version.';
  }
  if (conflict.kind === 'project-unmanaged') {
    return 'Unmanaged local project item differs from the sync repo. Keep local or use the repo version.';
  }
  return 'Review the conflict diff and resolve it manually.';
}

function trimBlankLines(lines) {
  const out = [...lines];
  while (out.length && !stripAnsi(String(out[0] ?? '')).trim()) out.shift();
  while (out.length && !stripAnsi(String(out[out.length - 1] ?? '')).trim()) out.pop();
  return out;
}

function buildHunkHeaderLines(conflict, hunk, index, total, io) {
  const lines = [
    `  ${icon.err()} ${t.heading(`Merge Conflicts · ${displayPath(conflict)}`)}`,
    `  ${t.muted(`Hunk ${index + 1}/${total} · local: ${hunk.localLabel} · remote: ${hunk.remoteLabel}`)}`,
  ];
  const ctxBefore = trimBlankLines(hunk.contextBefore ?? []);
  if (ctxBefore.length) {
    lines.push('', ...ctxBefore.map(line => `  ${t.muted(line)}`));
  }
  const maxCallout = hunkCalloutLimit(io, 12);
  lines.push('', ...calloutLines('Local', textLines(hunk.local, maxCallout), 'info', maxCallout).map(line => `  ${line}`));
  lines.push('', ...calloutLines('Remote', textLines(hunk.remote, maxCallout), 'info', maxCallout).map(line => `  ${line}`));
  const ctxAfter = trimBlankLines(hunk.contextAfter ?? []);
  if (ctxAfter.length) {
    lines.push('', ...ctxAfter.map(line => `  ${t.muted(line)}`));
  }
  lines.push('');
  return lines;
}

async function resolveGitContentEntry(ctx, entry) {
  const conflict = entry.conflict;
  const parsed = parseConflictHunks(conflict.stages?.working ?? '');
  if (parsed.binary || !parsed.parseable) {
    return resolveWholeFileGitEntry(ctx, entry, parsed);
  }
  const total = parsed.hunks.length;
  const resolutions = new Array(total).fill(null);
  let hunkIndex = 0;
  let statusBanner = '';

  while (true) {
    if (hunkIndex >= total) {
      const fullText = buildResolvedText(parsed, resolutions);
      try {
        // Validate in memory first; disk write & git staging are deferred until Finish (__finish__).
        validateTextResolution(fullText, conflict.file, loadConfig().repoPath);
        entry.pendingResolution = { kind: 'write', text: fullText };
        entry.resolved = true;
        entry.choices = resolutions.map(r => r.choice);
        entry.summary = summarizeChoices(resolutions);
        return { status: 'resolved' };
      } catch (err) {
        statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
        // Keep prior choices and restart from the first hunk so users can revise any hunk.
        hunkIndex = 0;
        continue;
      }
    }

    const hunk = parsed.hunks[hunkIndex];
    const items = buildConflictActionItems([
      {
        value: 'local',
        label: '[1] Keep local',
        description: `Keep the local (this machine) version of hunk ${hunkIndex + 1}/${total}.`,
        safetyNote: 'No file changes are written until every hunk is resolved.',
      },
      {
        value: 'remote',
        label: '[2] Use remote (GitHub)',
        description: `Use the remote version of hunk ${hunkIndex + 1}/${total}.`,
        safetyNote: 'No file changes are written until every hunk is resolved.',
      },
      {
        value: 'both',
        label: '[3] Keep both (preview merge)',
        description: 'Preview a merge that keeps both local and remote lines for this hunk.',
        safetyNote: 'Shows a preview and asks for confirmation before applying.',
      },
      {
        value: 'edit',
        label: '[e] Edit manually (this hunk only)',
        description: 'Open smart editor with only this conflict hunk (not the full file).',
        safetyNote: 'Surrounding file lines stay untouched; markers and secrets are blocked before staging.',
      },
      {
        value: 'open',
        label: '[o] Open in default app (wait & re-check)',
        description: 'Open this hunk in your OS default app, wait for save, and validate on Enter.',
        safetyNote: 'Markers and secrets are checked before staging.',
      },
    ], { extraActions: ctx.extraConflictActions });

    const headerLines = buildHunkHeaderLines(conflict, hunk, hunkIndex, total, ctx.io);
    const hotkeys = buildExtraHotkeys(
      { 1: 'local', 2: 'remote', 3: 'both', e: 'edit', o: 'open', l: 'local', r: 'remote', b: 'both' },
      ctx.extraConflictActions,
    );
    const hasAi = (Array.isArray(ctx.extraConflictActions) ? ctx.extraConflictActions : [])
      .some(a => String(a?.hotkey || '').toLowerCase() === 'a');
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: hasAi
        ? '↑/↓ Move · Enter Select · 1/2/3/e/o/a Shortcut · Esc Back'
        : '↑/↓ Move · Enter Select · 1/2/3/e/o Shortcut · Esc Back to conflicts',
      hotkeys,
      io: ctx.io,
    });
    statusBanner = '';

    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    const extra = await dispatchExtraAction(pick, {
      scope: 'git-hunk',
      conflict,
      entry,
      hunk,
      hunkIndex,
      totalHunks: total,
      assembleFullText(candidateHunkText) {
        const targetEol = parsed.eol === '\r\n' ? '\r\n' : '\n';
        let normalized = String(candidateHunkText ?? '').replace(/\r\n|\n/gu, targetEol);
        if (normalized && !normalized.endsWith(targetEol)) normalized += targetEol;
        const tempChoices = resolutions.map((r, idx) => {
          if (idx === hunkIndex) return { choice: 'edited', text: normalized };
          return r ?? { choice: 'local' };
        });
        return buildResolvedText(parsed, tempChoices);
      },
      io: ctx.io,
      envOpts: ctx.envOpts,
    });
    if (extra.handled) {
      const outcome = extra.outcome ?? {};
      if (outcome.status === 'quit' || outcome.quit) return { status: 'quit' };
      if (outcome.status === 'cancelled') return { status: 'cancelled' };
      if (outcome.status === 'resolved' && typeof outcome.text === 'string') {
        const targetEol = parsed.eol === '\r\n' ? '\r\n' : '\n';
        let edited = outcome.text.replace(/\r\n|\n/gu, targetEol);
        if (edited && !edited.endsWith(targetEol)) edited += targetEol;
        resolutions[hunkIndex] = { choice: 'edited', text: edited };
        hunkIndex += 1;
      } else if (outcome.message) {
        statusBanner = outcome.kind === 'error'
          ? `${icon.err()} ${t.err(outcome.message)}`
          : `${icon.warn()} ${t.warn(outcome.message)}`;
      }
      continue;
    }

    if (pick.value === 'local' || pick.value === 'remote') {
      resolutions[hunkIndex] = { choice: pick.value };
      hunkIndex += 1;
      continue;
    }

    if (pick.value === 'both') {
      const bothText = getHunkBothText(parsed, hunk);
      const risks = detectKeepBothRisks(hunk);
      const previewText = bothText
        .replace(/\r\n/gu, '\n')
        .replace(/\n$/u, '')
        .split('\n')
        .map(line => truncateVisible(line, Math.max(24, ctx.io.columns - 8)))
        .join('\n');
      const ok = await confirmAction({
        title: `Keep Both — Preview Merge (${displayPath(conflict)} · hunk ${hunkIndex + 1}/${total})`,
        willDo: [`Insert local + remote lines for hunk ${hunkIndex + 1} into ${displayPath(conflict)}`],
        willNotTouch: ['File is not staged until every hunk is resolved'],
        notices: risks.map(warning => `${warning} — cancel and press [e] Edit manually (this hunk only) if needed.`),
        previewText: previewText || '(empty)',
        confirmLabel: 'Keep both',
        cancelLabel: 'Cancel (back to hunk options)',
        io: ctx.io,
      });
      if (ok) {
        resolutions[hunkIndex] = { choice: 'both' };
        hunkIndex += 1;
      }
      continue;
    }

    if (pick.value === 'edit' || pick.value === 'open') {
      const seed = getHunkBothText(parsed, hunk);
      const editRes = pick.value === 'open'
        ? await openTextInDefaultAppAndWait(ctx.io, seed, {
            title: `Merge Conflict · ${displayPath(conflict)} (hunk ${hunkIndex + 1}/${total})`,
            validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
            formatError: formatResolutionError,
            fileExtension: extname(conflict.file),
            env: ctx.envOpts?.env,
          })
        : await editWithExternalEditor(ctx.io, seed, {
            validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
            fileExtension: extname(conflict.file),
            env: ctx.envOpts?.env,
          });
      if (editRes.quit) return { status: 'quit' };
      if (!editRes.ok) {
        statusBanner = editRes.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes.message)}`;
        continue;
      }
      const targetEol = parsed.eol === '\r\n' ? '\r\n' : '\n';
      let edited = editRes.text.replace(/\r\n|\n/gu, targetEol);
      if (edited && !edited.endsWith(targetEol)) edited += targetEol;
      resolutions[hunkIndex] = { choice: 'edited', text: edited };
      hunkIndex += 1;
      continue;
    }
  }
}

async function resolveWholeFileGitEntry(ctx, entry, parsed) {
  const conflict = entry.conflict;
  let statusBanner = '';
  const reason = parsed.binary
    ? 'Binary or non-text conflict — resolve the whole file.'
    : parsed.malformed || conflict.hasMarkers
      ? 'Conflict markers are incomplete or malformed — resolve the whole file.'
      : 'No conflict markers detected — resolve the whole file.';
  const headerLines = [
    `  ${icon.err()} ${t.heading(`Merge Conflicts · ${displayPath(conflict)}`)}`,
    `  ${t.muted(`[${conflict.kind}${conflict.subkind ? ` · ${conflict.subkind}` : ''}]`)}`,
    `  ${t.warn('!')} ${t.warn(reason)}`,
    '',
    ...conflictDiffBlock(conflict, hunkCalloutLimit(ctx.io, 10)).map(line => `  ${line}`),
  ];
  const items = buildConflictActionItems([
    {
      value: 'local',
      label: '[1] Keep local',
      description: 'Keep the local (this machine) version of the whole file.',
      safetyNote: 'Rewrites the file and stages it.',
    },
    {
      value: 'remote',
      label: '[2] Use remote (GitHub)',
      description: 'Use the remote version of the whole file.',
      safetyNote: 'Rewrites the file and stages it.',
    },
    ...(parsed.binary ? [] : [
      {
        value: 'edit',
        label: '[e] Edit manually (full file)',
        description: 'Open smart external editor to edit the full file content.',
        safetyNote: 'Validated for conflict markers and secrets before staging.',
      },
      {
        value: 'open',
        label: '[o] Open in default app (wait & re-check)',
        description: 'Open in your OS default app, wait for save, and validate on Enter.',
        safetyNote: 'Validated for conflict markers and secrets before staging.',
      },
    ]),
  ], { extraActions: ctx.extraConflictActions });
  const hotkeys = buildExtraHotkeys(
    parsed.binary
      ? { 1: 'local', 2: 'remote', l: 'local', r: 'remote' }
      : { 1: 'local', 2: 'remote', e: 'edit', o: 'open', l: 'local', r: 'remote' },
    ctx.extraConflictActions,
  );
  const footerHint = parsed.binary
    ? '↑/↓ Move · Enter Select · 1/2 Shortcut · Esc Back to conflicts'
    : '↑/↓ Move · Enter Select · 1/2/e/o Shortcut · Esc Back to conflicts';

  while (true) {
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint,
      hotkeys,
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    const extra = await dispatchExtraAction(pick, {
      scope: 'git-whole-file',
      conflict,
      entry,
      io: ctx.io,
      envOpts: ctx.envOpts,
    });
    if (extra.handled) {
      const outcome = extra.outcome ?? {};
      if (outcome.status === 'quit' || outcome.quit) return { status: 'quit' };
      if (outcome.status === 'cancelled') return { status: 'cancelled' };
      if (outcome.status === 'resolved' && typeof outcome.text === 'string') {
        const fileEol = parsed.eol === '\r\n' ? '\r\n' : '\n';
        let edited = outcome.text.replace(/\r\n|\n/gu, fileEol);
        if (edited && !edited.endsWith(fileEol)) edited += fileEol;
        try {
          validateTextResolution(edited, conflict.file, loadConfig().repoPath);
          entry.pendingResolution = { kind: 'write', text: edited };
          entry.resolved = true;
          entry.choices = ['edited'];
          entry.summary = 'edited';
          return { status: 'resolved' };
        } catch (err) {
          statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
          continue;
        }
      } else if (outcome.message) {
        statusBanner = outcome.kind === 'error'
          ? `${icon.err()} ${t.err(outcome.message)}`
          : `${icon.warn()} ${t.warn(outcome.message)}`;
      }
      continue;
    }

    if (pick.value === 'local' || pick.value === 'remote') {
      const strategy = pick.value === 'local' ? 'local' : 'repo';
      const candidateText = strategy === 'local' ? conflict.stages?.ours : conflict.stages?.theirs;
      try {
        if (typeof candidateText === 'string' && !parsed.binary) {
          validateTextResolution(candidateText, conflict.file, loadConfig().repoPath);
        }
        entry.pendingResolution = { kind: 'strategy', strategy };
        entry.resolved = true;
        entry.choices = [pick.value];
        entry.summary = pick.value === 'local' ? 'local' : 'remote';
        return { status: 'resolved' };
      } catch (err) {
        statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
        continue;
      }
    }

    if (pick.value === 'edit' || pick.value === 'open') {
      const seed = conflict.stages?.working ?? conflict.stages?.ours ?? conflict.stages?.theirs ?? '';
      const editRes = pick.value === 'open'
        ? await openTextInDefaultAppAndWait(ctx.io, seed, {
            title: `Merge Conflict · ${displayPath(conflict)}`,
            validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
            formatError: formatResolutionError,
            fileExtension: extname(conflict.file),
            env: ctx.envOpts?.env,
          })
        : await editWithExternalEditor(ctx.io, seed, {
            validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
            fileExtension: extname(conflict.file),
            env: ctx.envOpts?.env,
          });
      if (editRes.quit) return { status: 'quit' };
      if (!editRes.ok) {
        statusBanner = editRes.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes.message)}`;
        continue;
      }
      const fileEol = parsed.eol === '\r\n' ? '\r\n' : '\n';
      let edited = editRes.text.replace(/\r\n|\n/gu, fileEol);
      if (edited && !edited.endsWith(fileEol)) edited += fileEol;
      try {
        validateTextResolution(edited, conflict.file, loadConfig().repoPath);
        entry.pendingResolution = { kind: 'write', text: edited };
        entry.resolved = true;
        entry.choices = ['edited'];
        entry.summary = 'edited';
        return { status: 'resolved' };
      } catch (err) {
        statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
        continue;
      }
    }
  }
}

async function resolveDeleteModifyEntry(ctx, entry) {
  const conflict = entry.conflict;
  const subkind = conflict.subkind;
  let statusBanner = '';
  const scenario = subkind === 'deleted-remotely'
    ? 'Modified locally, deleted on remote.'
    : subkind === 'deleted-locally'
      ? 'Deleted locally, modified on remote.'
      : 'Deleted on both sides.';
  const headerLines = [
    `  ${icon.err()} ${t.heading(`Merge Conflicts · ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn(scenario)}`,
    '',
    ...conflictDiffBlock(conflict, hunkCalloutLimit(ctx.io, 8)).map(line => `  ${line}`),
    '',
  ];
  const options = subkind === 'deleted-remotely'
    ? [
        {
          value: 'local',
          label: '[1] Keep local (modified file)',
          description: 'Keep the file modified on this machine.',
          safetyNote: 'Stages the local file for the merge commit.',
        },
        {
          value: 'repo',
          label: '[2] Accept deletion (remote)',
          description: 'Accept the remote deletion and remove the file from the repo.',
          safetyNote: 'Deletes the local file and stages the removal.',
        },
      ]
    : subkind === 'deleted-locally'
      ? [
          {
            value: 'repo',
            label: '[1] Keep modified file (remote)',
            description: 'Restore the remote modified file instead of the local deletion.',
            safetyNote: 'Writes and stages the remote file.',
          },
          {
            value: 'local',
            label: '[2] Accept deletion (local)',
            description: 'Accept the local deletion and remove the file from the repo.',
            safetyNote: 'Removes the file and stages the deletion.',
          },
        ]
      : [
          {
            value: 'local',
            label: '[1] Accept deletion',
            description: 'Stage the deletion on both sides.',
            safetyNote: 'Removes any leftover file and stages the deletion.',
          },
        ];
  const hotkeys = {};
  options.forEach((opt, idx) => { hotkeys[String(idx + 1)] = opt.value; });
  const shortcutHint = options.length > 1 ? '1/2 Shortcut' : '1 Shortcut';

  while (true) {
    const pick = await selectMenu({
      headerLines,
      items: options,
      statusBanner,
      footerHint: `↑/↓ Move · Enter Select · ${shortcutHint} · Esc Back to conflicts`,
      hotkeys,
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    entry.pendingResolution = { kind: 'strategy', strategy: pick.value === 'local' ? 'local' : 'repo' };
    entry.resolved = true;
    entry.choices = [pick.value];
    if (subkind === 'both-deleted') {
      entry.summary = 'deleted';
    } else if (subkind === 'deleted-remotely') {
      entry.summary = pick.value === 'local' ? 'local' : 'deleted';
    } else {
      entry.summary = pick.value === 'repo' ? 'remote' : 'deleted';
    }
    return { status: 'resolved' };
  }
}

async function resolveProjectionEntry(ctx, entry) {
  let conflict = entry.conflict;
  let statusBanner = '';
  const cfg = loadConfig();
  const merging = mergeInProgress(cfg.repoPath);
  const readOnly = isReadOnlyMode(ctx, cfg);
  const buildHeader = (currentConflict) => {
    const kindLine = currentConflict.kind === 'skill-unmanaged'
      ? `Unmanaged local skill differs from repo: ${currentConflict.id}`
      : `Unmanaged local project item differs from repo: ${currentConflict.id}`;
    return [
      `  ${icon.err()} ${t.heading(`${merging ? 'Merge Conflicts' : 'Projection Conflicts'} · ${displayPath(currentConflict)}`)}`,
      `  ${t.warn('!')} ${t.warn(kindLine)}`,
      ...(readOnly ? [`  ${t.warn('!')} ${t.warn('Read-only mode: writing local changes back to the sync repo is disabled.')}`] : []),
      ...(currentConflict.localPaths?.length
        ? [`  ${t.muted(`Local path(s): ${currentConflict.localPaths.map(shortenHomePath).join(', ')}`)}`]
        : []),
      '',
      ...conflictDiffBlock(currentConflict, hunkCalloutLimit(ctx.io, 10)).map(line => `  ${line}`),
    ];
  };
  const editableLocalFile = findEditableLocalFile(conflict);
  const items = buildConflictActionItems([
    readOnly
      ? {
          value: 'local',
          label: '[1] Keep local (disabled in read-only mode)',
          disabled: true,
          description: 'Disabled in read-only / --pull-only mode so the sync repo stays clean for future read-only syncs.',
          safetyNote: 'Cannot write back into the sync repo while in read-only mode.',
        }
      : {
          value: 'local',
          label: '[1] Keep local (this machine)',
          description: 'Keep the local copy and write it into the sync repo.',
          safetyNote: 'Scans for secrets and conflict markers before applying.',
        },
    {
      value: 'repo',
      label: '[2] Use repo version (GitHub)',
      description: 'Replace the local copy with the version from the sync repo.',
      safetyNote: 'Removes the differing local copy and re-projects it.',
    },
    ...(editableLocalFile ? [
      {
        value: 'edit',
        label: '[e] Edit local file (external editor)',
        description: `Inspect and edit ${shortenHomePath(editableLocalFile)} before deciding.`,
        safetyNote: 'Re-checks conflict diff, markers, and secrets after saving.',
      },
      {
        value: 'open',
        label: '[o] Open local file (default app)',
        description: `Open ${shortenHomePath(editableLocalFile)} in your OS default app and wait for save.`,
        safetyNote: 'Re-checks conflict diff, markers, and secrets after Enter.',
      },
    ] : []),
  ], { extraActions: ctx.extraConflictActions });
  const hotkeys = buildExtraHotkeys({
    ...(readOnly ? { 2: 'repo', r: 'repo' } : { 1: 'local', 2: 'repo', l: 'local', r: 'repo' }),
    ...(editableLocalFile ? { e: 'edit', o: 'open' } : {}),
  }, ctx.extraConflictActions);
  const footerHint = readOnly
    ? `read-only: repo only · ↑/↓ Move · Enter Select · 2${editableLocalFile ? '/e/o' : ''} Shortcut · Esc Back to conflicts`
    : `↑/↓ Move · Enter Select · 1/2${editableLocalFile ? '/e/o' : ''} Shortcut · Esc Back to conflicts`;

  while (true) {
    const headerLines = buildHeader(conflict);
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint,
      hotkeys,
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    const extra = await dispatchExtraAction(pick, {
      scope: 'projection',
      conflict,
      entry,
      localFile: editableLocalFile,
      io: ctx.io,
      envOpts: ctx.envOpts,
    });
    if (extra.handled) {
      const outcome = extra.outcome ?? {};
      if (outcome.status === 'quit' || outcome.quit) return { status: 'quit' };
      if (outcome.status === 'cancelled') return { status: 'cancelled' };
      if (outcome.status === 'resolved') {
        entry.resolved = true;
        entry.summary = outcome.summary || 'custom';
        return { status: 'resolved' };
      }
      if (outcome.message) {
        statusBanner = outcome.kind === 'error'
          ? `${icon.err()} ${t.err(outcome.message)}`
          : `${icon.warn()} ${t.warn(outcome.message)}`;
      }
      continue;
    }

    if (readOnly && pick.value === 'local') {
      statusBanner = `${icon.warn()} ${t.warn('Read-only mode cannot write local changes back into the sync repo.')}`;
      continue;
    }
    if ((pick.value === 'edit' || pick.value === 'open') && editableLocalFile) {
      const editRes = pick.value === 'open'
        ? await openFileInDefaultAppAndWait(ctx.io, editableLocalFile, {
            title: `Projection Conflict · ${shortenHomePath(editableLocalFile)}`,
            env: ctx.envOpts?.env,
          })
        : await editFileInExternalEditor(ctx.io, editableLocalFile, {
            env: ctx.envOpts?.env,
          });
      if (editRes.quit) return { status: 'quit' };
      if (!editRes.ok) {
        statusBanner = editRes.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes.message)}`;
      } else {
        // Refresh the live conflict diff so the user sees updated content immediately.
        try {
          const refreshed = collectConflicts(loadConfig(), loadApplied())
            .find(c => c.id === entry.conflict.id);
          if (refreshed) {
            conflict = refreshed;
            entry.conflict = refreshed;
          }
        } catch {
          // keep previous snapshot if refresh fails
        }
        try {
          validateTextResolution(editRes.text ?? '', conflict.file || editableLocalFile, loadConfig().repoPath);
          if (editRes.changed) {
            statusBanner = `${icon.ok()} ${t.ok(`Saved ${shortenHomePath(editableLocalFile)} — choose [1] Keep local or [2] Use repo.`)}`;
          } else {
            statusBanner = `${t.muted('No changes made to local file.')}`;
          }
        } catch (valErr) {
          statusBanner = `${icon.err()} ${t.err(formatResolutionError(valErr))}`;
        }
      }
      continue;
    }

    if (pick.value !== 'local' && pick.value !== 'repo') {
      continue;
    }

    const isLocal = pick.value === 'local';
    const confirmed = await confirmAction({
      title: isLocal
        ? `Confirm Keep Local · ${displayPath(conflict)}`
        : `Confirm Use Repo Version · ${displayPath(conflict)}`,
      willDo: isLocal
        ? [
            `Copy local version into sync repo for ${displayPath(conflict)}`,
            'Re-link/re-project local path(s) to the sync repo copy',
          ]
        : [
            `Overwrite local copy of ${displayPath(conflict)} with the sync repo version`,
            'Re-link/re-project local path(s) cleanly',
          ],
      willNotTouch: isLocal
        ? ['Remote repository (until you run sync)']
        : ['Sync repo copy'],
      confirmLabel: isLocal ? 'Confirm Keep Local' : 'Confirm Use Repo',
      cancelLabel: 'Cancel (back to conflict)',
      dangerous: !isLocal,
      defaultConfirm: true,
      io: ctx.io,
    });
    if (!confirmed) {
      continue;
    }

    try {
      resolveWithStrategy(ctx, entry, isLocal ? 'local' : 'repo');
      entry.resolved = true;
      entry.choices = [pick.value];
      entry.summary = isLocal ? 'local' : 'repo';
      return { status: 'resolved' };
    } catch (err) {
      statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
    }
  }
}

async function resolveReadOnlyGitEntry(ctx, entry) {
  const conflict = entry.conflict;
  const headerLines = [
    `  ${icon.err()} ${t.heading(`Merge Conflicts · ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn('Read-only mode cannot resolve, stage, or commit Git merge conflicts.')}`,
    `  ${t.muted('Abort the paused merge with `agear sync --abort` or switch to read-write mode.')}`,
    '',
    ...conflictDiffBlock(conflict, hunkCalloutLimit(ctx.io, 10)).map(line => `  ${line}`),
  ];
  const pick = await selectMenu({
    headerLines,
    items: [{
      value: 'back',
      label: 'Back to conflicts',
      mode: 'read-only',
      description: 'Return without modifying the sync repository.',
      safetyNote: 'Makes no changes.',
    }],
    footerHint: 'read-only · Enter Select · Esc Back to conflicts',
    io: ctx.io,
  });
  if (pick.type === 'quit') return { status: 'quit' };
  return { status: 'cancelled' };
}

async function resolveUnsupportedEntry(ctx, entry) {
  const conflict = entry.conflict;
  const merging = mergeInProgress(loadConfig().repoPath);
  const headerLines = [
    `  ${icon.err()} ${t.heading(`${merging ? 'Merge Conflicts' : 'Projection Conflicts'} · ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn('This conflict cannot be auto-resolved from the TUI.')}`,
    '',
    ...conflictDiffBlock(conflict, hunkCalloutLimit(ctx.io, 10)).map(line => `  ${line}`),
  ];
  const pick = await selectMenu({
    headerLines,
    items: [{
      value: 'back',
      label: 'Back to conflicts',
      mode: 'read-only',
      description: 'Resolve this entry manually in the repository.',
      safetyNote: 'Makes no changes.',
    }],
    footerHint: 'Enter Select · Esc Back to conflicts',
    io: ctx.io,
  });
  if (pick.type === 'quit') return { status: 'quit' };
  return { status: 'cancelled' };
}

function resolveEntry(ctx, entry) {
  const conflict = entry.conflict;
  if (entry.resolved && conflict.kind !== 'git-merge') {
    return Promise.resolve({ status: 'cancelled' });
  }
  if (conflict.kind === 'git-merge') {
    if (isReadOnlyMode(ctx)) {
      return resolveReadOnlyGitEntry(ctx, entry);
    }
    if (['deleted-locally', 'deleted-remotely', 'both-deleted'].includes(conflict.subkind)) {
      return resolveDeleteModifyEntry(ctx, entry);
    }
    return resolveGitContentEntry(ctx, entry);
  }
  if (conflict.kind === 'skill-unmanaged' || conflict.kind === 'project-unmanaged') {
    return resolveProjectionEntry(ctx, entry);
  }
  return resolveUnsupportedEntry(ctx, entry);
}

async function previewMergedDiff(ctx, entries) {
  const cfg = loadConfig();
  const res = runDiff([], { includeNextSteps: false });
  const summaryLines = [section('Resolved in this session:')];
  const pendingDiffBlocks = [];
  for (const entry of entries) {
    const path = displayPath(entry.conflict);
    if (!entry.resolved) {
      summaryLines.push(`  ${icon.warn()} ${style.white(path)}  ${style.yellow('unresolved')}`);
      continue;
    }
    const summary = entry.summary || 'resolved';
    if (entry.conflict.kind === 'git-merge') {
      if (entry.pendingResolution) {
        summaryLines.push(`  ${icon.ok()} ${style.white(path)}  ${style.green(`staged (${summary})`)}${style.dim(' · pending commit')}`);
        if (entry.pendingResolution.kind === 'write') {
          const oldText = entry.conflict.stages?.ours ?? '';
          const diffStr = formatUnifiedDiff(oldText, entry.pendingResolution.text, {
            oldLabel: `local/${path}`,
            newLabel: `merged/${path}`,
            context: 2,
          });
          pendingDiffBlocks.push(diffStr);
        }
      } else {
        let matchesHead = false;
        try {
          const diffRes = runGit(['diff', '--quiet', 'HEAD', '--', entry.conflict.file], {
            cwd: cfg.repoPath,
            allowFailure: true,
          });
          matchesHead = diffRes.status === 0;
        } catch {
          matchesHead = false;
        }
        summaryLines.push(`  ${icon.ok()} ${style.white(path)}  ${style.green(`staged (${summary})`)}${matchesHead ? style.dim(' · matches HEAD (no diff below)') : ''}`);
      }
    } else {
      summaryLines.push(`  ${icon.ok()} ${style.white(path)}  ${style.green(`applied (${summary})`)}`);
    }
  }
  let content = summaryLines.join('\n');
  if (pendingDiffBlocks.length) {
    content += `\n\n${pendingDiffBlocks.join('\n\n')}`;
  } else if (res.text && !/No uncommitted workspace/u.test(res.text)) {
    content += `\n\n${res.text}`;
  }
  return outputViewer({
    title: 'Preview Merged Diff',
    content,
    tone: 'info',
    backLabel: 'Back to conflicts',
    io: ctx.io,
  });
}

async function finishFlow(ctx) {
  const { io } = ctx;
  const cfg = loadConfig();
  const merging = mergeInProgress(cfg.repoPath);
  const viewerBack = ctx.backLabel === 'Exit' ? 'Exit' : 'Back to dashboard';
  const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 140));

  if (merging) {
    if (isReadOnlyMode(ctx, cfg)) {
      return {
        action: 'back',
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        text: 'Read-only mode cannot commit or push a merge.',
      };
    }
    // Flush deferred in-memory Git merge resolutions to disk & stage ONLY when user commits.
    for (const entry of (ctx.entries ?? [])) {
      if (!entry.resolved || entry.conflict.kind !== 'git-merge' || !entry.pendingResolution) continue;
      if (entry.pendingResolution.kind === 'write') {
        resolveWithStrategy(ctx, entry, '-', { stdinText: entry.pendingResolution.text });
      } else {
        resolveWithStrategy(ctx, entry, entry.pendingResolution.strategy);
      }
      entry.pendingResolution = null;
    }
    const syncOpts = { columns: viewerCols, ...ctx.envOpts, ...ctx.syncDeps };
    const res = await runTuiTask({
      io,
      title: 'Sync In Progress',
      initialMessage: 'Loading sync…',
      task: setMessage => executeSyncWithProgress(syncOpts, setMessage),
    });
    const ok = res.status !== 'conflicts' && (res.exitCode ?? 0) === 0;
    const exitCode = res.exitCode ?? (ok ? 0 : 2);
    const viewer = await outputViewer({
      title: 'Sync Result',
      content: res.text,
      tone: ok ? 'ok' : 'warn',
      backLabel: viewerBack,
      io,
    });
    if (viewer.action === 'quit') {
      return { action: 'quit', exitCode, text: res.text, status: res.status };
    }
    return {
      action: 'finished',
      exitCode,
      text: res.text,
      status: res.status,
    };
  }

  const res = await runApply({ adopt: true, migrateLegacy: true, columns: viewerCols, ...ctx.envOpts, ...ctx.syncDeps });
  const ok = !(res.conflicts?.length) && (res.exitCode ?? 0) === 0;
  const exitCode = res.exitCode ?? (ok ? 0 : 2);
  const viewer = await outputViewer({
    title: 'Apply Result',
    content: res.text,
    tone: ok ? 'ok' : 'warn',
    backLabel: viewerBack,
    io,
  });
  if (viewer.action === 'quit') {
    return { action: 'quit', exitCode, text: res.text, status: ok ? 'synced' : 'conflicts' };
  }
  return {
    action: 'finished',
    exitCode,
    text: res.text,
    status: ok ? 'synced' : 'conflicts',
  };
}

function conflictSummary(conflict) {
  return {
    id: conflict.id,
    kind: conflict.kind,
    ...(conflict.file ? { file: conflict.file } : {}),
  };
}

/**
 * Two-level nested conflict resolution flow used by the TUI, interactive `agear sync`,
 * and interactive no-arg `agear resolve`.
 */
export async function runConflictResolver({
  io,
  envOpts = {},
  syncDeps = {},
  backLabel = 'Back',
  entries: providedConflicts = null,
  extraConflictActions = [],
} = {}) {
  if (!io || !io.interactive) {
    return { action: 'back', exitCode: 2, text: '' };
  }

  const initialConflicts = providedConflicts ?? collectConflicts(loadConfig(), loadApplied());
  const entries = initialConflicts.map(conflict => ({
    conflict,
    resolved: false,
    summary: '',
    choices: null,
  }));
  const ctx = { io, envOpts, syncDeps, backLabel, entries, extraConflictActions };
  let statusBanner = '';
  let preferredValue = null;
  const pendingExitCode = () => {
    const hasUnresolved = entries.some(entry => !entry.resolved);
    let merging = false;
    try {
      merging = mergeInProgress(loadConfig().repoPath);
    } catch {
      merging = false;
    }
    return hasUnresolved || merging ? 2 : 0;
  };

  try {
    while (true) {
      const cfg = loadConfig();
      const readOnly = isReadOnlyMode(ctx, cfg);
      const merging = mergeInProgress(cfg.repoPath);
      const remoteName = cfg.remote || 'origin';
      const branch = currentBranch(cfg.repoPath) || 'main';
      const remainingEntries = entries.filter(entry => !entry.resolved);
      const resolvedCount = entries.length - remainingEntries.length;
      const allStaged = remainingEntries.length === 0;

      const headerLines = [];
      if (allStaged && !(merging && readOnly)) {
        headerLines.push(merging
          ? `  ${t.ok('✓')} ${t.heading(`Merge Conflicts Resolved (${resolvedCount}/${entries.length} staged)`)}`
          : `  ${t.ok('✓')} ${t.heading(`Projection Conflicts Resolved (${resolvedCount}/${entries.length} applied)`)}`);
      } else {
        headerLines.push(merging
          ? `  ${icon.err()} ${t.heading(`Merge Conflicts (${resolvedCount}/${entries.length} resolved)`)}`
          : `  ${icon.err()} ${t.heading(`Projection Conflicts (${resolvedCount}/${entries.length} resolved)`)}`);
      }
      headerLines.push(
        merging
          ? `  ${t.muted(`Merge in progress · ${branch} · ${remoteName}`)}`
          : `  ${t.muted('Projection conflicts · local machine vs sync repo')}`,
      );

      const items = [];
      const entryItemIndex = new Map();
      items.push({ separator: 'Conflicts' });
      for (const entry of entries) {
        const status = statusForEntry(entry);
        const reentryDisabled = entry.resolved && entry.conflict.kind !== 'git-merge';
        entryItemIndex.set(entry.conflict.id, items.length);
        items.push({
          value: `entry:${entry.conflict.id}`,
          label: displayPath(entry.conflict),
          badge: status.text,
          badgeTone: status.tone,
          ...(reentryDisabled ? { disabled: true } : {}),
          description: describeEntry(entry),
          safetyNote: entry.resolved
            ? (entry.conflict.kind === 'git-merge'
              ? 'Already staged; pressing Enter reopens choices without committing.'
              : 'Already applied; re-entry is disabled to protect the synced copy.')
            : entry.conflict.kind === 'git-merge'
              ? 'No changes are staged until this file is resolved.'
              : 'Asks before writing or deleting local files.',
        });
      }

      let finishItemIndex = -1;
      const remoteUrl = merging ? getRemoteUrl(cfg.repoPath, remoteName, { env: ctx.envOpts?.env }) : null;
      const canPush = Boolean(remoteUrl) && !ctx.syncDeps?.noPush;
      const finishLabel = merging
        ? (canPush ? `Commit merge & push to ${remoteName}/${branch}` : 'Commit merge (local only)')
        : 'Apply projections';
      if (allStaged && !(merging && readOnly)) {
        items.push({ separator: merging ? 'Finish sync' : 'Finish apply' });
        finishItemIndex = items.length;
        items.push({
          value: '__finish__',
          label: finishLabel,
          recommended: true,
          description: merging
            ? (canPush
              ? `Scan for secrets, create the merge commit, push to ${remoteName}/${branch}, and apply projections.`
              : 'Scan for secrets, create the merge commit, and apply projections (no remote push).')
            : 'Apply resolved projections to this machine.',
          safetyNote: merging
            ? (canPush
              ? 'Runs immediately; Preview merged diff first if you want to inspect.'
              : 'Runs immediately (no push); Preview merged diff first to inspect.')
            : 'Applies immediately; Preview merged diff first to inspect.',
        });
        items.push({
          value: '__preview__',
          label: 'Preview merged diff',
          mode: 'read-only',
          description: 'Inspect the combined workspace diff before finishing.',
          safetyNote: 'Read-only — makes no changes.',
        });
      }

      items.push({ separator: 'Actions' });
      if (merging) {
        items.push({
          value: '__abort__',
          label: 'Abort in-progress merge (--abort)',
          mode: 'confirm',
          description: 'Cancel the paused Git merge and restore the pre-merge working tree.',
          safetyNote: 'Will not touch: Remote repository.',
        });
      }
      items.push({
        value: '__back__',
        label: backLabel,
        mode: 'read-only',
        description: merging && allStaged
          ? `Merge is staged but not committed yet. ${finishLabel} before leaving.`
          : 'Leave remaining conflicts unresolved and return.',
        safetyNote: merging && allStaged
          ? 'The merge stays uncommitted until you finish sync.'
          : 'Makes no changes.',
      });

      let initialIndex = preferredValue
        ? items.findIndex(item => item.value === preferredValue)
        : -1;
      if (initialIndex < 0) {
        const firstUnresolved = entries.find(entry => !entry.resolved);
        if (firstUnresolved) initialIndex = entryItemIndex.get(firstUnresolved.conflict.id) ?? -1;
        else if (finishItemIndex >= 0) initialIndex = finishItemIndex;
      }

      const banner = statusBanner;
      statusBanner = '';
      const pick = await selectMenu({
        headerLines,
        items,
        initialIndex,
        statusBanner: banner,
        footerHint: '↑/↓ Move · Enter Select · Esc Back',
        io,
      });

      if (pick.type === 'quit') return { action: 'quit', exitCode: pendingExitCode() };
      if (pick.type === 'cancel') {
        const unresolved = entries.filter(entry => !entry.resolved).map(entry => conflictSummary(entry.conflict));
        return { action: 'back', exitCode: pendingExitCode(), conflicts: unresolved };
      }

      const value = pick.value;
      if (typeof value === 'string' && value.startsWith('entry:')) {
        const id = value.slice('entry:'.length);
        const entry = entries.find(candidate => candidate.conflict.id === id);
        if (!entry) continue;
        const result = await resolveEntry(ctx, entry);
        if (result.status === 'quit') return { action: 'quit', exitCode: pendingExitCode() };
        if (result.status === 'resolved') {
          const verb = entry.conflict.kind === 'git-merge' ? 'Staged' : 'Applied';
          statusBanner = `${t.ok('✓')} ${t.ok(`${verb} ${displayPath(entry.conflict)}`)}`;
          const next = entries.find(candidate => !candidate.resolved);
          preferredValue = next ? `entry:${next.conflict.id}` : '__finish__';
        } else {
          preferredValue = value;
        }
        continue;
      }

      if (value === '__preview__') {
        const viewer = await previewMergedDiff(ctx, entries);
        if (viewer.action === 'quit') return { action: 'quit', exitCode: pendingExitCode() };
        preferredValue = '__preview__';
        continue;
      }

      if (value === '__abort__') {
        const ok = await confirmAction({
          title: 'Confirm Merge Abort',
          willDo: ['Abort the paused Git merge and restore the pre-merge working tree'],
          willNotTouch: ['Remote repository'],
          confirmLabel: 'Abort merge (--abort)',
          cancelLabel: 'Cancel (back to conflicts)',
          dangerous: true,
          defaultConfirm: false,
          io,
        });
        if (!ok) {
          preferredValue = '__abort__';
          continue;
        }
        const aborted = await runTuiTask({
          io,
          title: 'Aborting Merge',
          initialMessage: 'Restoring working tree…',
          task: async setMessage => {
            setMessage('Aborting in-progress merge…');
            return runSync({ abort: true, ...ctx.envOpts });
          },
        });
        const viewer = await outputViewer({
          title: 'Merge Aborted',
          content: aborted.text,
          tone: 'warn',
          backLabel: ctx.backLabel === 'Exit' ? 'Exit' : 'Back to dashboard',
          io,
        });
        if (viewer.action === 'quit') {
          return { action: 'quit', exitCode: aborted.exitCode ?? 0, text: aborted.text };
        }
        return { action: 'aborted', exitCode: aborted.exitCode ?? 0, text: aborted.text };
      }

      if (value === '__finish__') {
        return await finishFlow(ctx);
      }

      if (value === '__back__') {
        const unresolved = entries.filter(entry => !entry.resolved).map(entry => conflictSummary(entry.conflict));
        return { action: 'back', exitCode: pendingExitCode(), conflicts: unresolved };
      }
    }
  } finally {
    try {
      io.exitRaw();
    } catch {
      // ignore raw-mode restoration errors
    }
  }
}
