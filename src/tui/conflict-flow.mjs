import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runApply } from '../commands/apply.mjs';
import { runDiff } from '../commands/inspect.mjs';
import { runSync } from '../commands/sync.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { collectConflicts, resolveConflictById, validateTextResolution } from '../core/conflicts.mjs';
import { currentBranch, mergeInProgress } from '../core/git.mjs';
import { callout, icon, truncateVisible } from '../core/ui.mjs';
import {
  buildResolvedText,
  detectKeepBothRisks,
  getHunkBothText,
  parseConflictHunks,
  summarizeChoices,
} from './conflict-hunks.mjs';
import { executeSyncWithProgress } from './sync-worker-client.mjs';
import { confirmAction, outputViewer, runTuiTask, selectMenu } from './terminal.mjs';
import { t } from './theme.mjs';

function displayPath(conflict) {
  return conflict.file || conflict.id;
}

function splitDiffLines(text) {
  const raw = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n');
  const cleaned = raw.map(line => line.replace(/^ {4}/u, ''));
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  return cleaned;
}

function calloutLines(title, lines, tone = 'info', maxLines = 12) {
  const body = lines.slice(0, maxLines).map(line => truncateVisible(line, 220));
  if (lines.length > maxLines) body.push(`... (${lines.length - maxLines} more line(s))`);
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
  return [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more line(s))`];
}

function formatResolutionError(err) {
  if (err?.code === 'CONFLICT_MARKERS_PRESENT') {
    return 'CONFLICT_MARKERS_PRESENT: resolved content still has conflict markers (<<<<<<< / ======= / >>>>>>>).';
  }
  if (err?.code === 'SECRET_DETECTED') {
    const findings = Array.isArray(err.details?.findings) ? err.details.findings : [];
    const rules = [...new Set(findings.map(finding => finding.rule).filter(Boolean))];
    const where = findings
      .slice(0, 2)
      .map(finding => `${finding.file}${finding.line ? `:${finding.line}` : ''}`)
      .filter(Boolean)
      .join(', ');
    const count = findings.length || 1;
    return `SECRET_DETECTED: ${count} potential secret(s) [${rules.join(', ') || 'secret'}]${where ? ` at ${where}` : ''}.`;
  }
  const code = err?.code ? `${err.code}: ` : '';
  const message = String(err?.message ?? err ?? 'Resolution failed');
  const parts = message.split('\n').map(part => part.trim()).filter(Boolean);
  return `${code}${parts.slice(0, 3).join(' | ')}`;
}

function splitCommandLine(input) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      current += input[i];
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

async function editWithExternalEditor(io, initialText, { validate }) {
  const rawEditor = String(process.env.VISUAL || process.env.EDITOR || '').trim();
  if (!rawEditor) {
    return {
      ok: false,
      kind: 'notice',
      message: 'No $VISUAL or $EDITOR configured. Set one (for example: export EDITOR=vim) to edit manually.',
    };
  }
  const parts = splitCommandLine(rawEditor);
  if (!parts.length) {
    return { ok: false, kind: 'notice', message: 'Configured $VISUAL / $EDITOR is empty.' };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'agear-conflict-edit-'));
  const tmpFile = join(tmpDir, 'merge.txt');
  writeFileSync(tmpFile, initialText ?? '', 'utf8');
  let result;
  try {
    io.exitRaw();
    result = spawnSync(parts[0], [...parts.slice(1), tmpFile], { stdio: 'inherit', env: process.env });
  } catch (err) {
    result = { error: err };
  } finally {
    try {
      io.enterRaw();
    } catch {
      // restoring raw mode must never crash the resolver
    }
  }
  try {
    if (result?.error) {
      const detail = result.error.code === 'ENOENT'
        ? 'command not found'
        : (result.error.message || String(result.error));
      return { ok: false, kind: 'error', message: `Could not launch editor "${parts[0]}": ${detail}.` };
    }
    if (result?.status !== 0) {
      return {
        ok: false,
        kind: 'notice',
        message: `Editor exited with status ${result?.status ?? 'unknown'}; changes were not applied.`,
      };
    }
    const text = readFileSync(tmpFile, 'utf8');
    if (validate) validate(text);
    return { ok: true, text };
  } catch (err) {
    return { ok: false, kind: 'error', message: formatResolutionError(err) };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function resolveWithStrategy(ctx, entry, strategyRaw, extra = {}) {
  const freshCfg = loadConfig();
  const freshLedger = loadApplied();
  return resolveConflictById(freshCfg, freshLedger, entry.conflict.id, strategyRaw, {
    snapshot: entry.conflict,
    ...extra,
  });
}

function statusForEntry(entry) {
  if (entry.resolved) {
    return { text: `✓ staged (${entry.summary || 'resolved'})`, tone: 'ok' };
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
    return 'Staged for commit. Press Enter to reopen resolution choices before finishing.';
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
      return 'Binary or non-text conflict. Resolve the whole file with Keep local, Use remote, or Edit manually.';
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

function buildHunkHeaderLines(conflict, hunk, index, total) {
  const lines = [
    `  ${t.err('!')} ${t.heading(`Merge Conflicts › ${displayPath(conflict)}`)}`,
    `  ${t.muted(`Hunk ${index + 1}/${total} · local: ${hunk.localLabel} · remote: ${hunk.remoteLabel}`)}`,
  ];
  if (hunk.contextBefore.length) {
    lines.push('', ...hunk.contextBefore.map(line => `  ${t.muted(line)}`));
  }
  lines.push('', ...calloutLines('Local', textLines(hunk.local, 12), 'info', 12).map(line => `  ${line}`));
  lines.push('', ...calloutLines('Remote', textLines(hunk.remote, 12), 'info', 12).map(line => `  ${line}`));
  if (hunk.contextAfter.length) {
    lines.push('', ...hunk.contextAfter.map(line => `  ${t.muted(line)}`));
  }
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
        resolveWithStrategy(ctx, entry, '-', { stdinText: fullText });
        entry.resolved = true;
        entry.choices = resolutions.map(r => r.choice);
        entry.summary = summarizeChoices(resolutions);
        return { status: 'resolved' };
      } catch (err) {
        statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
        resolutions[total - 1] = null;
        hunkIndex = total - 1;
        continue;
      }
    }

    const hunk = parsed.hunks[hunkIndex];
    const items = [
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
        label: '[e] Edit manually',
        description: 'Open $VISUAL / $EDITOR to hand-merge this hunk.',
        safetyNote: 'Editor runs outside raw mode; markers and secrets are blocked before staging.',
      },
    ];

    const headerLines = buildHunkHeaderLines(conflict, hunk, hunkIndex, total);
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · 1/2/3/e Shortcut · Esc Back to conflicts',
      hotkeys: { 1: 'local', 2: 'remote', 3: 'both', e: 'edit', l: 'local', r: 'remote', b: 'both' },
      io: ctx.io,
    });
    statusBanner = '';

    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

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
        notices: risks.map(warning => `${warning} — cancel and press [e] Edit manually if needed.`),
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

    if (pick.value === 'edit') {
      const seed = getHunkBothText(parsed, hunk);
      const editRes = await editWithExternalEditor(ctx.io, seed, {
        validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
      });
      if (!editRes.ok) {
        statusBanner = editRes.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes.message)}`;
        continue;
      }
      let edited = editRes.text;
      if (edited && !edited.endsWith('\n')) edited += parsed.eol || '\n';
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
    `  ${t.err('!')} ${t.heading(`Merge Conflicts › ${displayPath(conflict)}`)}`,
    `  ${t.muted(`[${conflict.kind}${conflict.subkind ? ` · ${conflict.subkind}` : ''}]`)}`,
    `  ${t.warn('!')} ${t.warn(reason)}`,
    '',
    ...conflictDiffBlock(conflict, 10).map(line => `  ${line}`),
  ];
  const items = [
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
    {
      value: 'edit',
      label: '[e] Edit manually',
      description: 'Open $VISUAL / $EDITOR to edit the merged file content.',
      safetyNote: 'Validated for conflict markers and secrets before staging.',
    },
  ];

  while (true) {
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · 1/2/e Shortcut · Esc Back to conflicts',
      hotkeys: { 1: 'local', 2: 'remote', e: 'edit', l: 'local', r: 'remote' },
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    if (pick.value === 'local' || pick.value === 'remote') {
      try {
        resolveWithStrategy(ctx, entry, pick.value === 'local' ? 'local' : 'repo');
        entry.resolved = true;
        entry.choices = [pick.value];
        entry.summary = pick.value === 'local' ? 'local' : 'remote';
        return { status: 'resolved' };
      } catch (err) {
        statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
        continue;
      }
    }

    if (pick.value === 'edit') {
      const seed = conflict.stages?.working ?? conflict.stages?.ours ?? conflict.stages?.theirs ?? '';
      const editRes = await editWithExternalEditor(ctx.io, seed, {
        validate: text => validateTextResolution(text, conflict.file, loadConfig().repoPath),
      });
      if (!editRes.ok) {
        statusBanner = editRes.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes.message)}`;
        continue;
      }
      try {
        resolveWithStrategy(ctx, entry, '-', { stdinText: editRes.text });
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
    `  ${t.err('!')} ${t.heading(`Merge Conflicts › ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn(scenario)}`,
    '',
    ...conflictDiffBlock(conflict, 8).map(line => `  ${line}`),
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

  while (true) {
    const pick = await selectMenu({
      headerLines,
      items: options,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · 1/2 Shortcut · Esc Back to conflicts',
      hotkeys,
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    try {
      resolveWithStrategy(ctx, entry, pick.value === 'local' ? 'local' : 'repo');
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
    } catch (err) {
      statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
    }
  }
}

async function resolveProjectionEntry(ctx, entry) {
  const conflict = entry.conflict;
  let statusBanner = '';
  const kindLine = conflict.kind === 'skill-unmanaged'
    ? `Unmanaged local skill differs from repo: ${conflict.id}`
    : `Unmanaged local project item differs from repo: ${conflict.id}`;
  const headerLines = [
    `  ${t.err('!')} ${t.heading(`Merge Conflicts › ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn(kindLine)}`,
    ...(conflict.localPaths?.length
      ? [`  ${t.muted(`Local path(s): ${conflict.localPaths.join(', ')}`)}`]
      : []),
    '',
    ...conflictDiffBlock(conflict, 10).map(line => `  ${line}`),
  ];
  const items = [
    {
      value: 'local',
      label: '[1] Keep local (this machine)',
      description: 'Keep the local copy and write it into the sync repo.',
      safetyNote: 'Scans for secrets and conflict markers before staging.',
    },
    {
      value: 'repo',
      label: '[2] Use repo version (GitHub)',
      description: 'Replace the local copy with the version from the sync repo.',
      safetyNote: 'Removes the differing local copy and re-projects it.',
    },
  ];

  while (true) {
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · 1/2 Shortcut · Esc Back to conflicts',
      hotkeys: { 1: 'local', 2: 'repo', l: 'local', r: 'repo' },
      io: ctx.io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.type !== 'select') return { status: 'cancelled' };

    try {
      resolveWithStrategy(ctx, entry, pick.value === 'local' ? 'local' : 'repo');
      entry.resolved = true;
      entry.choices = [pick.value];
      entry.summary = pick.value === 'local' ? 'local' : 'remote';
      return { status: 'resolved' };
    } catch (err) {
      statusBanner = `${icon.err()} ${t.err(formatResolutionError(err))}`;
    }
  }
}

async function resolveUnsupportedEntry(ctx, entry) {
  const conflict = entry.conflict;
  const headerLines = [
    `  ${t.err('!')} ${t.heading(`Merge Conflicts › ${displayPath(conflict)}`)}`,
    `  ${t.warn('!')} ${t.warn('This conflict cannot be auto-resolved from the TUI.')}`,
    '',
    ...conflictDiffBlock(conflict, 10).map(line => `  ${line}`),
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
  if (conflict.kind === 'git-merge') {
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
  const res = runDiff([]);
  let content = res.text;
  if (!content || /No uncommitted workspace/u.test(content)) {
    content = entries
      .map(entry => `${entry.resolved ? '✓' : '!'} ${displayPath(entry.conflict)}  ${entry.resolved ? `staged (${entry.summary})` : 'unresolved'}`)
      .join('\n');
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

  if (merging) {
    const syncOpts = { ...ctx.envOpts, ...ctx.syncDeps };
    const res = await runTuiTask({
      io,
      title: 'Sync In Progress',
      initialMessage: 'Loading sync…',
      task: setMessage => executeSyncWithProgress(syncOpts, setMessage),
    });
    const ok = res.status !== 'conflicts' && (res.exitCode ?? 0) === 0;
    const viewer = await outputViewer({
      title: 'Sync Result',
      content: res.text,
      tone: ok ? 'ok' : 'warn',
      backLabel: viewerBack,
      io,
    });
    if (viewer.action === 'quit') return { action: 'quit', exitCode: 0 };
    return {
      action: 'finished',
      exitCode: res.exitCode ?? 0,
      text: res.text,
      status: res.status,
    };
  }

  const res = runApply({ adopt: true, migrateLegacy: true, ...ctx.envOpts });
  const ok = !(res.conflicts?.length) && (res.exitCode ?? 0) === 0;
  const viewer = await outputViewer({
    title: 'Sync Result',
    content: res.text,
    tone: ok ? 'ok' : 'warn',
    backLabel: viewerBack,
    io,
  });
  if (viewer.action === 'quit') return { action: 'quit', exitCode: 0 };
  return {
    action: 'finished',
    exitCode: res.exitCode ?? (ok ? 0 : 2),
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
  const ctx = { io, envOpts, syncDeps, backLabel, entries };
  let statusBanner = '';
  let preferredValue = null;

  try {
    while (true) {
      const cfg = loadConfig();
      const merging = mergeInProgress(cfg.repoPath);
      const remoteName = cfg.remote || 'origin';
      const branch = currentBranch(cfg.repoPath) || 'main';
      const remainingEntries = entries.filter(entry => !entry.resolved);
      const resolvedCount = entries.length - remainingEntries.length;
      const allStaged = remainingEntries.length === 0;

      const headerLines = [];
      if (allStaged) {
        headerLines.push(`  ${t.ok('✓')} ${t.heading(`Merge Conflicts Resolved (${resolvedCount}/${entries.length} staged)`)}`);
      } else {
        headerLines.push(`  ${t.err('!')} ${t.heading(`Merge Conflicts (${resolvedCount}/${entries.length} resolved)`)}`);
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
        entryItemIndex.set(entry.conflict.id, items.length);
        items.push({
          value: `entry:${entry.conflict.id}`,
          label: displayPath(entry.conflict),
          badge: status.text,
          badgeTone: status.tone,
          description: describeEntry(entry),
          safetyNote: entry.resolved
            ? 'Already staged; pressing Enter reopens choices without committing.'
            : entry.conflict.kind === 'git-merge'
              ? 'No changes are staged until this file is resolved.'
              : 'Asks before writing or deleting local files.',
        });
      }

      let finishItemIndex = -1;
      if (allStaged) {
        items.push({ separator: 'Finish sync' });
        finishItemIndex = items.length;
        items.push({
          value: '__finish__',
          label: merging
            ? `Commit merge & push to ${remoteName}/${branch}`
            : 'Apply projections',
          mode: 'confirm',
          recommended: true,
          description: merging
            ? `Scan for secrets, create the merge commit, push to ${remoteName}/${branch}, and apply projections.`
            : 'Apply resolved projections to this machine.',
          safetyNote: merging
            ? 'Runs secret scan before committing and pushing.'
            : 'Offline apply; no remote changes.',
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
        description: 'Leave remaining conflicts unresolved and return.',
        safetyNote: 'Makes no changes.',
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

      if (pick.type === 'quit') return { action: 'quit', exitCode: 0 };
      if (pick.type === 'cancel') {
        const unresolved = entries.filter(entry => !entry.resolved).map(entry => conflictSummary(entry.conflict));
        return { action: 'back', exitCode: unresolved.length ? 2 : 0, conflicts: unresolved };
      }

      const value = pick.value;
      if (typeof value === 'string' && value.startsWith('entry:')) {
        const id = value.slice('entry:'.length);
        const entry = entries.find(candidate => candidate.conflict.id === id);
        if (!entry) continue;
        const result = await resolveEntry(ctx, entry);
        if (result.status === 'quit') return { action: 'quit', exitCode: 0 };
        if (result.status === 'resolved') {
          statusBanner = `${t.ok('✓')} ${t.ok(`Staged ${displayPath(entry.conflict)}`)}`;
          const next = entries.find(candidate => !candidate.resolved);
          preferredValue = next ? `entry:${next.conflict.id}` : '__finish__';
        } else {
          preferredValue = value;
        }
        continue;
      }

      if (value === '__preview__') {
        const viewer = await previewMergedDiff(ctx, entries);
        if (viewer.action === 'quit') return { action: 'quit', exitCode: 0 };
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
        if (viewer.action === 'quit') return { action: 'quit', exitCode: 0 };
        return { action: 'aborted', exitCode: aborted.exitCode ?? 0, text: aborted.text };
      }

      if (value === '__finish__') {
        return await finishFlow(ctx);
      }

      if (value === '__back__') {
        const unresolved = entries.filter(entry => !entry.resolved).map(entry => conflictSummary(entry.conflict));
        return { action: 'back', exitCode: unresolved.length ? 2 : 0, conflicts: unresolved };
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
