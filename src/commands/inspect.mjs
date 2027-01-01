import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { formatDirectoryDiff, formatUnifiedDiff } from '../core/diff.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { checkGitInstalled, dirtyPaths, hasHead, isGitRepo, mergeInProgress, readGitBlob, statusPorcelain } from '../core/git.mjs';
import { isBinaryBuffer } from '../core/safety.mjs';
import { callout, icon, matchesQuery, section, stripAnsi, style } from '../core/ui.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { inspectProjects } from '../hosts/projects.mjs';
import { groupPathsByUnit } from './status.mjs';

/**
 * Return the active sync workspace directory path without ANSI styling or extra prose
 * so command substitution (`cd "$(agear path)"`) works reliably.
 */
export function runPath() {
  const cfg = loadConfig();
  return { text: cfg.repoPath, path: cfg.repoPath };
}

function indentBlock(text, spaces = 4) {
  const prefix = ' '.repeat(spaces);
  return text.split('\n').map(line => `${prefix}${line}`).join('\n');
}

function formatEmptyDiff(oldLabel, newLabel, note) {
  return [
    style.white(`--- ${oldLabel}`),
    style.white(`+++ ${newLabel}`),
    style.dim(note),
  ].join('\n');
}

function readWorkingTreeEntry(fullPath) {
  let st;
  try {
    st = lstatSync(fullPath);
  } catch {
    return { exists: false, kind: 'missing', buffer: null, symlinkTarget: null };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, kind: 'symlink', buffer: null, symlinkTarget: readlinkSync(fullPath) };
  }
  if (st.isFile()) {
    return { exists: true, kind: 'file', buffer: readFileSync(fullPath), symlinkTarget: null };
  }
  return { exists: true, kind: 'other', buffer: null, symlinkTarget: null };
}

function formatWorkspaceFileDiff(rel, oldBuf, workEntry) {
  if (workEntry.kind === 'symlink') {
    return style.dim(`[symlink → ${workEntry.symlinkTarget}]`);
  }
  if (workEntry.kind === 'other') {
    return style.dim('[non-regular file]');
  }

  const newBuf = workEntry.exists ? workEntry.buffer : null;

  if (oldBuf === null && newBuf === null) {
    return style.dim('[staged file deleted from working tree]');
  }
  if (oldBuf === null) {
    if (isBinaryBuffer(newBuf)) {
      return `${style.green('[binary file added]')} ${style.dim(`${rel} (${newBuf.length} B)`)}`;
    }
    if (newBuf.length === 0) {
      return formatEmptyDiff('/dev/null', `b/${rel}`, '(empty new file)');
    }
    return formatUnifiedDiff('', newBuf.toString('utf8'), { oldLabel: '/dev/null', newLabel: `b/${rel}` });
  }
  if (newBuf === null) {
    if (isBinaryBuffer(oldBuf)) {
      return `${style.red('[binary file removed]')} ${style.dim(`${rel} (${oldBuf.length} B)`)}`;
    }
    if (oldBuf.length === 0) {
      return formatEmptyDiff(`a/${rel}`, '/dev/null', '(deleted empty file)');
    }
    return formatUnifiedDiff(oldBuf.toString('utf8'), '', { oldLabel: `a/${rel}`, newLabel: '/dev/null' });
  }
  if (isBinaryBuffer(oldBuf) || isBinaryBuffer(newBuf)) {
    return `${style.yellow('[binary file changed]')} ${style.dim(`${rel} (${oldBuf.length} B → ${newBuf.length} B)`)}`;
  }
  if (oldBuf.equals(newBuf)) {
    return style.dim('[file mode or index metadata changed]');
  }

  return formatUnifiedDiff(oldBuf.toString('utf8'), newBuf.toString('utf8'), {
    oldLabel: `a/${rel}`,
    newLabel: `b/${rel}`,
  });
}

function collectWorkspaceEntries(repoDir) {
  const dirty = dirtyPaths(repoDir);
  if (!dirty.length) return [];

  const st = statusPorcelain(repoDir);
  const untrackedSet = new Set(st.untracked);
  const unmergedSet = new Set(st.unmerged);
  const headReady = hasHead(repoDir);

  return dirty.map(rel => {
    const unit = groupPathsByUnit([rel])[0] ?? rel;
    const itemId = unit.includes('/') ? unit.split('/').at(-1) : rel;
    return {
      rel,
      unit,
      itemId,
      isUntracked: untrackedSet.has(rel),
      isUnmerged: unmergedSet.has(rel),
      renderDiff() {
        const oldBuf = headReady && !this.isUntracked ? readGitBlob(repoDir, `HEAD:${rel}`) : null;
        const workEntry = readWorkingTreeEntry(join(repoDir, rel));
        let changeKind = 'modified';
        if (this.isUnmerged) changeKind = 'unmerged';
        else if (this.isUntracked) changeKind = 'untracked';
        else if (oldBuf === null && workEntry.exists) changeKind = 'added';
        else if (oldBuf !== null && !workEntry.exists) changeKind = 'deleted';
        return {
          rel,
          unit,
          itemId,
          changeKind,
          diffBody: indentBlock(formatWorkspaceFileDiff(rel, oldBuf, workEntry), 4),
        };
      },
    };
  });
}

function shortProjectKind(kind) {
  if (kind === 'project-skill') return 'skill';
  if (kind === 'project-omp-ext') return 'omp-ext';
  return 'file';
}

function formatProjectItemDiff(projectName, item) {
  const st = safeLstat(item.destPath);
  const resolved = st?.isSymbolicLink() ? safeRealpath(item.destPath) : item.destPath;
  const targetStat = resolved ? safeLstat(resolved) : null;
  const symlinkPrefix = st?.isSymbolicLink()
    ? `    ${style.dim(`symlink → ${readlinkSync(item.destPath)}`)}\n`
    : '';

  if (!targetStat) {
    return st?.isSymbolicLink()
      ? `    ${style.yellow(`broken symlink → ${readlinkSync(item.destPath)}`)}`
      : `    ${style.dim('[missing local path]')}`;
  }

  const repoLabel = `repo/${projectName}/${item.id}`;
  const localLabel = `local/${projectName}/${item.id}`;

  if (item.entryKind === 'dir') {
    if (!targetStat.isDirectory()) {
      return `${symlinkPrefix}    ${style.yellow('[type mismatch: local path is not a directory]')}`;
    }
    const dirDiff = formatDirectoryDiff(item.sourcePath, resolved, {
      localLabel: repoLabel,
      repoLabel: localLabel,
      maxDiffLines: 200,
    });
    return dirDiff
      ? `${symlinkPrefix}${dirDiff}`
      : `${symlinkPrefix}    ${style.dim('[directory metadata or permissions changed]')}`;
  }

  if (!targetStat.isFile()) {
    return `${symlinkPrefix}    ${style.yellow('[type mismatch: local path is not a file]')}`;
  }

  const repoBuf = readFileSync(item.sourcePath);
  const localBuf = readFileSync(resolved);
  if (isBinaryBuffer(repoBuf) || isBinaryBuffer(localBuf)) {
    return `${symlinkPrefix}    ${style.yellow('[binary file changed]')} ${style.dim(`${item.id} (repo ${repoBuf.length} B vs local ${localBuf.length} B)`)}`;
  }
  const unified = formatUnifiedDiff(repoBuf.toString('utf8'), localBuf.toString('utf8'), {
    oldLabel: repoLabel,
    newLabel: localLabel,
  });
  return `${symlinkPrefix}${indentBlock(unified, 4)}`;
}

function collectProjectEntries(repoDir, cfg, ledger) {
  const reports = inspectProjects(repoDir, cfg, ledger);
  const items = [];
  const seen = new Set();

  for (const pr of reports) {
    if (pr.missingInRepo || pr.missingLocalDir) continue;
    for (const item of pr.items) {
      if (item.status !== 'local-modified' && item.status !== 'unmanaged-conflict') continue;
      const dedupeKey = `${pr.name}\0${item.repoRel}\0${item.status}\0${item.localHash ?? item.destPath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const shortKind = shortProjectKind(item.kind);
      const unit = `project/${pr.name}/${shortKind}/${item.id}`;
      const localRel = relative(pr.localDir, item.destPath) || item.id;
      items.push({
        project: pr.name,
        localDir: pr.localDir,
        kind: item.kind,
        shortKind,
        id: item.id,
        unit,
        repoRel: item.repoRel,
        destPath: item.destPath,
        localRel,
        status: item.status,
        renderDiff() {
          return {
            project: pr.name,
            localDir: pr.localDir,
            kind: item.kind,
            shortKind,
            id: item.id,
            unit,
            repoRel: item.repoRel,
            destPath: item.destPath,
            localRel,
            status: item.status,
            diffBody: formatProjectItemDiff(pr.name, item),
          };
        },
      });
    }
  }

  return items;
}

function formatWorkspaceTag(changeKind) {
  if (changeKind === 'untracked' || changeKind === 'added') return style.green(changeKind);
  if (changeKind === 'deleted') return style.red(changeKind);
  if (changeKind === 'unmerged') return style.red(changeKind);
  return style.yellow(changeKind);
}

function formatProjectStatus(status) {
  return status === 'unmanaged-conflict'
    ? style.red(`(${status})`)
    : style.yellow(`(${status})`);
}

function buildDiffNextSteps({ repoEntries, projectEntries, merging }) {
  const steps = [];
  const hasProjectConflict = projectEntries.some(i => i.status === 'unmanaged-conflict');
  const hasLocalMod = projectEntries.some(i => i.status === 'local-modified');
  const hasWorkspaceEdits = repoEntries.some(e => e.changeKind !== 'unmerged');
  const hasRepoUnmerged = repoEntries.some(e => e.changeKind === 'unmerged');

  if (merging || hasRepoUnmerged) {
    steps.push(`Inspect or resolve via ${style.cmd('agear resolve')}, then re-run ${style.cmd('agear sync')} (or ${style.cmd('agear sync --abort')} to cancel).`);
  }
  if (hasProjectConflict) {
    steps.push(`Inspect or resolve bound-project conflicts via ${style.cmd('agear resolve')} (or preview with ${style.cmd('agear apply --dry-run')}).`);
  }
  if (hasWorkspaceEdits || hasLocalMod) {
    const msg = hasLocalMod
      ? `Run ${style.cmd('agear sync')} to harvest local project edits, commit, push, and apply changes.`
      : `Run ${style.cmd('agear sync')} to commit, push, and apply changes.`;
    steps.push(msg);
  }

  const tone = merging || hasRepoUnmerged || hasProjectConflict ? 'warn' : 'info';
  return steps.length ? callout('Next steps', steps, tone) : null;
}

/**
 * Inspect uncommitted sync-workspace changes and bound-project local edits/conflicts.
 */
export function runDiff(args = [], opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath, { env: opts.env })) {
    if (!checkGitInstalled(opts.env)) {
      throw new AgearError('git is required on PATH.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'GIT_NOT_INSTALLED',
      });
    }
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }

  const rawFilter = args.join(' ').trim();
  const filter = rawFilter.length ? rawFilter : null;
  const needle = filter ? filter.toLowerCase() : null;

  const ledger = loadApplied();
  const allRepoEntries = collectWorkspaceEntries(cfg.repoPath);
  const allProjectEntries = collectProjectEntries(cfg.repoPath, cfg, ledger);
  const totalChanges = allRepoEntries.length + allProjectEntries.length;

  const matchedRepo = allRepoEntries
    .filter(entry => matchesQuery(needle, [entry.rel, entry.unit, entry.itemId]))
    .map(entry => entry.renderDiff());

  const matchedProject = allProjectEntries
    .filter(item =>
      matchesQuery(needle, [
        item.unit,
        `${item.project}/${item.id}`,
        `${item.kind}/${item.id}`,
        item.project,
        item.id,
        item.repoRel,
        item.destPath,
        item.localRel,
      ])
    )
    .map(item => item.renderDiff());

  if (opts.json) {
    const payload = jsonEnvelope({
      repoPath: cfg.repoPath,
      filter: filter ?? null,
      totalChanges,
      repoFiles: matchedRepo.map(e => ({ ...e, diffBody: stripAnsi(e.diffBody) })),
      projectItems: matchedProject.map(i => ({ ...i, diffBody: stripAnsi(i.diffBody) })),
    });
    return {
      text: JSON.stringify(payload, null, 2),
      repoFiles: matchedRepo,
      projectItems: matchedProject,
      exitCode: EXIT_CODES.OK,
    };
  }

  if (totalChanges === 0) {
    const msg = filter
      ? `No changes matching "${filter}" (workspace and bound projects are clean).`
      : 'No uncommitted workspace or bound-project changes.';
    return {
      text: `${icon.ok()} ${style.green(msg)}`,
      repoFiles: [],
      projectItems: [],
    };
  }

  if (!matchedRepo.length && !matchedProject.length) {
    return {
      text: [
        `${icon.info()} ${style.dim(`No changes matching "${filter}" (${totalChanges} pending change(s) exist).`)}`,
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear diff')} without a filter to view all ${totalChanges} pending change(s).`,
        ], 'info'),
      ].join('\n'),
      repoFiles: [],
      projectItems: [],
    };
  }

  const lines = [];

  if (matchedRepo.length) {
    const countLabel = filter ? `${matchedRepo.length}/${allRepoEntries.length}` : `${matchedRepo.length}`;
    lines.push(`${section(`Sync workspace (${countLabel} ${countLabel === 1 ? 'file' : 'files'}):`)} ${style.dim(cfg.repoPath)}`);
    for (const entry of matchedRepo) {
      const unitNote = entry.unit !== entry.rel ? `${entry.unit}, ` : '';
      lines.push(
        `  ${icon.bullet()} ${style.white(entry.rel)} ${style.dim(`(${unitNote}`)}${formatWorkspaceTag(entry.changeKind)}${style.dim(')')}`,
        entry.diffBody,
      );
    }
  }

  if (matchedProject.length) {
    if (lines.length) lines.push('');
    const countLabel = filter ? `${matchedProject.length}/${allProjectEntries.length}` : `${matchedProject.length}`;
    lines.push(section(`Bound projects (${countLabel} item(s)):`));
    for (const item of matchedProject) {
      lines.push(
        `  ${icon.bullet()} ${style.white(item.unit)} ${formatProjectStatus(item.status)} ${style.dim(`· ${item.localRel}`)}`,
        item.diffBody,
      );
    }
  }

  if (opts.includeNextSteps !== false) {
    const nextBlock = buildDiffNextSteps({
      repoEntries: matchedRepo,
      projectEntries: matchedProject,
      merging: mergeInProgress(cfg.repoPath),
    });
    if (nextBlock) {
      lines.push('', nextBlock);
    }
  }

  return {
    text: lines.join('\n'),
    repoFiles: matchedRepo,
    projectItems: matchedProject,
  };
}
