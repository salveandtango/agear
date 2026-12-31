import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { adoptionLabel, adoptNewSkills } from '../core/adopt.mjs';
import { loadApplied, loadConfig, saveApplied, saveConfig } from '../core/config.mjs';
import { collectConflicts, hasConflictMarkers } from '../core/conflicts.mjs';
import { applyLocalDeletions, deletionLabel, planLocalDeletions } from '../core/deletions.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import {
  aheadBehind,
  checkGitInstalled,
  commit,
  conflictFiles,
  createMemoizedGhAuthCheck,
  currentBranch,
  dirtyPaths,
  fetchRemoteAsync,
  getHeadCommitSummary,
  getRemoteUrl,
  hasHead,
  isGitRepo,
  listStagedPaths,
  listUnpushedPaths,
  mergeAbort,
  mergeCommit,
  mergeInProgress,
  mergeRefAsync,
  pushBranchAsync,
  readConflictStages,
  readGitBlob,
  remoteRefExists,
  runGit,
  runGitAsync,
  runWithGitCache,
  stageAll,
  stageFiles,
  statusPorcelain,
} from '../core/git.mjs';
import { classifyGitRemoteError } from '../core/remote-errors.mjs';
import {
  createSecretBlockError,
  decodeTextForSecurityScan,
  IGNORED_DIR_NAMES,
  loadAllowSecretRules,
  scanBufferForSecrets,
  scanFilesForSecrets,
} from '../core/safety.mjs';
import {
  aiPromptLine,
  callout,
  createProgress,
  formatInlineOrBulletList,
  formatSampleList,
  getTerminalWidth,
  icon,
  stripAnsi,
  stripControlChars,
  style,
  yieldEventLoop,
} from '../core/ui.mjs';
import {
  detectDuplicateWorkspaceSkills,
  formatDuplicateWorkspaceSkillsText,
  formatDuplicateWorkspaceSkillWarnings,
} from '../core/workspace-skills.mjs';
import { harvestProjects, inspectProjects } from '../hosts/projects.mjs';
import { inspectSkills } from '../hosts/skills.mjs';
import { listLocalProjectSourcePointers, listRemoteProjectSourcePointers } from '../core/sources.mjs';
import { runApply } from './apply.mjs';
import { pullExternalSource, reconcileDetachedProjectPointers, syncExternalSource } from './sources.mjs';
import { groupPathsByUnit } from './status.mjs';

function assertNoSecrets(repoDir, paths) {
  const findings = scanFilesForSecrets(repoDir, paths, loadAllowSecretRules(repoDir));
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }
}

function assertGitBlobsHaveNoSecrets(repoDir, treePrefix, relPaths) {
  if (!relPaths?.length) return;
  const allowRules = loadAllowSecretRules(repoDir);
  const isAllowed = finding => allowRules.some(entry =>
    entry && entry.file === finding.file && (!entry.rule || entry.rule === finding.rule)
  );
  const findings = [];
  for (const relPath of relPaths) {
    const buf = readGitBlob(repoDir, `${treePrefix}:${relPath}`);
    if (!buf) continue;
    for (const finding of scanBufferForSecrets(relPath, buf)) {
      if (!isAllowed(finding)) {
        findings.push({ ...finding, path: join(repoDir, relPath) });
      }
    }
  }
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }
}

function autoStageResolvedTextConflicts(repoDir) {
  const staged = [];
  for (const rel of conflictFiles(repoDir)) {
    const full = join(repoDir, rel);
    if (!existsSync(full)) continue;
    try {
      if (!lstatSync(full).isFile()) continue;
      const stages = readConflictStages(repoDir, rel);
      // Only auto-stage two-sided text content edits where conflict markers were cleared;
      // delete/modify conflicts require explicit `agear resolve <id> local|repo`.
      if (stages.ours === null || stages.theirs === null) continue;
      const buf = readFileSync(full);
      const text = decodeTextForSecurityScan(rel, buf);
      if (text !== null && !hasConflictMarkers(text)) {
        stageFiles(repoDir, [rel]);
        staged.push(rel);
      }
    } catch {
      // Leave unmerged if unreadable
    }
  }
  return staged;
}

function buildApplyConflictNextActions(applyConflicts, { readOnly = false } = {}) {
  const nonMcp = applyConflicts.filter(c => !String(c.kind).startsWith('mcp-'));
  const hasMcp = applyConflicts.some(c => String(c.kind).startsWith('mcp-'));
  const actions = nonMcp.map(c => ({
    command: readOnly ? `agear resolve ${c.id} repo` : `agear resolve ${c.id} local|repo|-`,
    reason: readOnly ? `Use repo version for ${c.kind} conflict (read-only)` : `Resolve ${c.kind} conflict`,
  }));
  if (hasMcp) {
    actions.push(
      { command: 'agear mcp list', reason: 'Inspect locally modified MCP entries' },
      { command: 'agear mcp apply --force', reason: 'Overwrite locally modified MCP entries if intended' },
    );
  }
  return actions;
}

function serializeGitConflicts(conflicts) {
  return conflicts
    .filter(c => c.kind === 'git-merge')
    .map(c => ({
      id: c.id,
      kind: c.kind,
      ...(c.subkind ? { subkind: c.subkind } : {}),
      file: c.file,
      repoPath: c.repoPath,
      hasMarkers: Boolean(c.hasMarkers),
      diff: c.diff,
      stages: c.stages
        ? {
            base: c.stages.base,
            local: c.stages.ours,
            remote: c.stages.theirs,
            working: c.stages.working,
          }
        : null,
    }));
}

function serializeAdoptResult(adoptResult) {
  if (!adoptResult) return {};
  return {
    adopted: adoptResult.adopted.map(a => ({
      scope: a.scope,
      ...(a.project ? { project: a.project } : {}),
      id: a.id,
      source: a.source,
      repoPath: a.repoPath,
    })),
    ...(adoptResult.conflicts.length ? { adopt_conflicts: adoptResult.conflicts } : {}),
    ...(adoptResult.skipped.length ? { adopt_skipped: adoptResult.skipped } : {}),
    ...(adoptResult.upstreams.length ? { inherited_upstreams: adoptResult.upstreams } : {}),
    ...(adoptResult.copyFallbacks?.length ? { copy_fallbacks: adoptResult.copyFallbacks } : {}),
  };
}

function formatAdoptLines(adoptResult, width = getTerminalWidth()) {
  const lines = [];
  if (!adoptResult) return lines;
  if (adoptResult.adopted.length) {
    lines.push(...formatInlineOrBulletList(
      `${icon.ok()} ${style.green(`Adopted ${adoptResult.adopted.length} new skill(s):`)}`,
      adoptResult.adopted,
      { width, limit: 8, inlineMax: 1, formatItem: a => style.white(adoptionLabel(a)) },
    ));
  }
  if (adoptResult.upstreams.length) {
    const hasProjectUpstreams = adoptResult.upstreams.some(u => u.project);
    const label = hasProjectUpstreams
      ? 'Tracked upstream from skill lockfile:'
      : 'Tracked upstream from ~/.agents/.skill-lock.json:';
    lines.push(...formatInlineOrBulletList(
      style.dim(label),
      adoptResult.upstreams,
      { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: u => `${style.white(u.id)} ${style.dim(`(${u.source})`)}` },
    ));
  }
  if (adoptResult.copyFallbacks?.length) {
    lines.push(
      ...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Kept ${adoptResult.copyFallbacks.length} adopted skill(s) as managed copies (Windows junction unavailable):`)}`,
        adoptResult.copyFallbacks,
        { width, limit: 8, inlineMax: 1, formatItem: f => style.white(adoptionLabel(f)) },
      ),
      `  ${style.dim('Managed copies stay in sync with the repo; local edits are protected from overwrite.')}`,
    );
  }
  if (adoptResult.conflicts.length) {
    lines.push(...formatInlineOrBulletList(
      `${icon.warn()} ${style.yellow(`Not adopted — different local copies of the same skill (${adoptResult.conflicts.length}):`)}`,
      adoptResult.conflicts,
      { width, limit: 8, inlineMax: 1, formatItem: c => style.white(adoptionLabel(c)) },
    ));
    for (const c of adoptResult.conflicts.slice(0, 3)) {
      if (c.paths?.length) {
        lines.push(`  ${icon.bullet()} ${style.white(adoptionLabel(c))}: ${style.dim(c.paths.join(' vs '))}`);
      }
    }
    lines.push(
      `  ${style.dim('Manual:')}  Make the copies identical (or delete one), or hide them with ${style.cmd('agear ignore <id>')}`,
      `  ${aiPromptLine('Run agear status --no-fetch -j, merge adopt_conflicts so local copies match, then run agear sync -j.')}`,
    );
  }
  const notable = adoptResult.skipped.filter(s => s.reason !== 'already-in-repo');
  if (notable.length) {
    lines.push(...formatInlineOrBulletList(
      `${icon.warn()} ${style.yellow(`Not adopted (${notable.length}):`)}`,
      notable,
      { width, limit: 8, inlineMax: 1, formatItem: s => `${style.white(adoptionLabel(s))} ${style.dim(`(${s.reason})`)}` },
    ));
  }
  return lines;
}

function serializeDeletionItems(items = []) {
  return items.map(i => ({
    scope: i.scope,
    id: i.id,
    ...(i.project ? { project: i.project } : {}),
    label: deletionLabel(i),
    repoRel: i.repoRel,
    deletedFrom: i.deletedFrom,
  }));
}

async function promptConfirmLocalDeletions(deletedItems) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(`\nLocally deleted skill(s) detected (${deletedItems.length}):\n`);
    for (const item of deletedItems) {
      process.stdout.write(`  ${icon.bullet()} ${deletionLabel(item)} (removed from ${item.deletedFrom.join(', ')})\n`);
    }
    const answer = await rl.question('Remove from sync repo and other machines? [y/N (No = restore locally)]: ');
    return /^y(?:es)?$/iu.test(answer.trim());
  } finally {
    rl.close();
  }
}

function hashFileSafe(filePath) {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function collectFilesInDir(rootDir, prefix = '', out = new Map()) {
  let names;
  try {
    names = readdirSync(rootDir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (IGNORED_DIR_NAMES.has(name)) continue;
    const full = join(rootDir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${name}` : name;
    if (st.isDirectory()) collectFilesInDir(full, rel, out);
    else if (st.isFile()) out.set(rel, full);
  }
  return out;
}

function collectChangedFilesInCopyDir(localDir, repoItemDir, relPrefix) {
  const localFiles = collectFilesInDir(localDir);
  const repoFiles = collectFilesInDir(repoItemDir);
  const allRels = new Set([...localFiles.keys(), ...repoFiles.keys()]);
  const changed = [];
  for (const rel of [...allRels].sort()) {
    const lf = localFiles.get(rel);
    const rf = repoFiles.get(rel);
    if (!lf || !rf || hashFileSafe(lf) !== hashFileSafe(rf)) {
      changed.push(`${relPrefix}/${rel}`.replace(/\\/gu, '/'));
    }
  }
  return changed.length ? changed : [relPrefix.replace(/\\/gu, '/')];
}

/**
 * Detect tracked Git edits in the workspace (including edits made through managed symlinks)
 * and locally modified managed copies (global Windows fallback copies and bound project copies).
 * Untracked local private files in the repo are intentionally ignored.
 */
export function detectReadOnlyManagedEdits(repoDir, cfg, ledger, { hashCache = null } = {}) {
  const modified = new Set();
  const st = statusPorcelain(repoDir);
  for (const entry of st.staged) modified.add(entry.path.replace(/\\/gu, '/'));
  for (const entry of st.unstaged) modified.add(entry.path.replace(/\\/gu, '/'));
  for (const path of st.unmerged) modified.add(path.replace(/\\/gu, '/'));

  const skillItems = inspectSkills(repoDir, ledger, cfg.skillTargets, { hashCache });
  for (const item of skillItems) {
    if (item.managedMode === 'copy' && item.status === 'unmanaged-conflict') {
      for (const rel of collectChangedFilesInCopyDir(item.linkPath, item.path, `skills/${item.id}`)) {
        modified.add(rel);
      }
    }
  }

  const projectReports = inspectProjects(repoDir, cfg, ledger, { hashCache });
  for (const report of projectReports) {
    for (const item of report.items ?? []) {
      if (item.status !== 'local-modified') continue;
      if (item.entryKind === 'dir' && item.destPath && item.sourcePath) {
        for (const rel of collectChangedFilesInCopyDir(item.destPath, item.sourcePath, item.repoRel)) {
          modified.add(rel);
        }
      } else if (item.repoRel) {
        modified.add(item.repoRel.replace(/\\/gu, '/'));
      }
    }
  }

  return [...modified].sort();
}

function assertReadOnlyFlagsAllowed(opts, isPullOnly) {
  const conflicting = [];
  if (opts.message !== undefined && opts.message !== null && opts.message !== '') conflicting.push('-m/--message');
  if (opts.withUpdates) conflicting.push('--with-updates');
  if (opts.deleteRemoved) conflicting.push('--delete-removed');
  if (opts.restoreRemoved) conflicting.push('--restore-removed');
  if (opts.noPush) conflicting.push('--no-push');
  if (conflicting.length > 0) {
    const modeLabel = isPullOnly ? '--pull-only' : 'read-only sync mode';
    throw new AgearError(
      `Option(s) not allowed with ${modeLabel}: ${conflicting.join(', ')}. Read-only sync only fetches and applies remote changes (no adopt, commit, update, delete, or push).`,
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'UNSUPPORTED_OPTION',
        syncMode: 'read-only',
        pullOnly: isPullOnly,
        nextActions: [
          { command: isPullOnly ? 'agear sync --pull-only' : 'agear sync', reason: 'Fetch and apply remote changes only' },
        ],
      },
    );
  }
}

function formatReadOnlyDirtyResult({
  modifiedFiles,
  branch,
  remoteName,
  remoteUrl,
  isPullOnly,
  json,
  duplicateWorkspaceSkills,
  duplicateWarnings,
  dupText,
}) {
  const shown = modifiedFiles.slice(0, 5);
  const extra = modifiedFiles.length - shown.length;
  const warnings = [
    'Read-only sync skipped: local edits in managed files are not pushed.',
    ...duplicateWarnings,
  ];
  const nextActions = [
    { command: 'agear status', reason: 'Inspect modified managed files' },
  ];

  if (json) {
    const payload = jsonEnvelope(
      {
        status: 'read-only-local-changes',
        sync_mode: 'read-only',
        ...(isPullOnly ? { pull_only: true } : {}),
        branch,
        remote: remoteUrl ? remoteName : null,
        modifiedFiles,
        duplicateWorkspaceSkills,
      },
      { ok: false, code: 'READ_ONLY_LOCAL_CHANGES', warnings, nextActions },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      status: 'read-only-local-changes',
      modifiedFiles,
      duplicateWorkspaceSkills,
      exitCode: EXIT_CODES.ACTION_REQUIRED,
    };
  }

  const lines = [
    `${icon.warn()} ${style.yellow('Read-only sync skipped: local edits in managed files are not pushed.')}`,
    '  Modified managed files:',
    ...shown.map(file => `  - ${style.path(file)}`),
    ...(extra > 0 ? [`  ${style.dim(`… and ${extra} more`)}`] : []),
    '  Nothing was overwritten. Save your edits elsewhere, or ask the repo owner for write access.',
    `  Next: run ${style.cmd('`agear status`')} to inspect, or ask the repo owner for write access.`,
  ];
  if (dupText) lines.push('', dupText);
  return {
    text: lines.join('\n'),
    status: 'read-only-local-changes',
    modifiedFiles,
    duplicateWorkspaceSkills,
    exitCode: EXIT_CODES.ACTION_REQUIRED,
  };
}

function formatConflictPauseResult(cfg, conflicts, logLines, {
  autoStaged = [],
  json = false,
  adoptResult = null,
  syncMode = 'read-write',
  pullOnly = false,
  duplicateWorkspaceSkills = [],
  duplicateWarnings = [],
  dupText = '',
} = {}) {
  const serialized = serializeGitConflicts(conflicts);
  const isReadOnlyPause = syncMode === 'read-only' || pullOnly;
  const nextActions = isReadOnlyPause
    ? [
        { command: 'agear sync --abort', reason: 'Abort paused merge without modifying remote' },
        { command: 'agear config set syncMode read-write', reason: 'Switch to read-write mode if you intend to resolve and commit' },
      ]
    : [
        ...serialized.map(c => ({
          command: `agear resolve ${c.id} local|repo|-`,
          reason: `Inspect or resolve ${c.file}`,
        })),
        { command: 'agear sync', reason: 'Complete merge, push, and apply once conflicts are resolved' },
      ];

  if (json) {
    const payload = jsonEnvelope(
      {
        status: 'conflicts',
        sync_mode: syncMode,
        ...(pullOnly ? { pull_only: true } : {}),
        ...(autoStaged.length ? { auto_staged: autoStaged } : {}),
        ...serializeAdoptResult(adoptResult),
        conflicts: serialized,
        duplicateWorkspaceSkills,
        log: logLines.map(stripAnsi),
      },
      { ok: false, code: 'CONFLICTS_FOUND', warnings: duplicateWarnings, nextActions },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      status: 'conflicts',
      syncMode,
      conflicts: serialized,
      duplicateWorkspaceSkills,
      exitCode: EXIT_CODES.ACTION_REQUIRED,
    };
  }

  const width = getTerminalWidth();
  const nextStepLines = isReadOnlyPause
    ? [
        'Read-only / --pull-only sync does not resolve or commit merges into the sync repo.',
        `Run ${style.cmd('agear sync --abort')} to cancel the paused merge, or switch with ${style.cmd('agear config set syncMode read-write')} (and drop ${style.cmd('--pull-only')}) to resolve and commit.`,
      ]
    : [
        `${style.dim('Manual:')}  ${style.cmd(`agear resolve ${serialized[0]?.id ?? '<id>'} local | repo | <file>`)} ${style.dim('(or edit files and run')} ${style.cmd('agear sync')}${style.dim('; cancel with')} ${style.cmd('agear sync --abort')}${style.dim(')')}`,
        aiPromptLine('Run agear resolve -j, merge the conflicting changes, then run agear sync -j.'),
      ];
  logLines.push(
    ...formatInlineOrBulletList(
      `${icon.err()} ${style.red(`Unresolved conflicts remain (${serialized.length}):`)}`,
      serialized,
      { width, limit: 8, inlineMax: 1, bullet: icon.err(), formatItem: c => style.white(c.file) },
    ),
    '',
    callout('Next steps', nextStepLines, 'warn', { width }),
  );
  if (dupText) {
    logLines.push('', dupText);
  }
  return {
    text: logLines.join('\n'),
    status: 'conflicts',
    syncMode,
    conflicts: serialized,
    duplicateWorkspaceSkills,
    exitCode: EXIT_CODES.ACTION_REQUIRED,
  };
}

export async function runSync(opts = {}) {
  return runWithGitCache(() => runSyncInner(opts));
}

async function runSyncInner(opts = {}) {
  const cfg = loadConfig();
  const hasPersonalRepo = isGitRepo(cfg.repoPath, { env: opts.env });
  const hasExternalSources = Object.keys(cfg.sources ?? {}).length > 0;
  const consumerMode = !hasPersonalRepo && hasExternalSources;
  if (!hasPersonalRepo && !hasExternalSources) {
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

  if (consumerMode) {
    const extResults = [];
    let hasFailure = false;
    let hasSecret = false;
    for (const entry of Object.values(cfg.sources ?? {})) {
      try {
        const res = await syncExternalSource(entry, cfg, loadApplied(), {
          noPush: opts.noPush,
          env: opts.env,
          checkGhAuth: opts.checkGhAuth,
        });
        extResults.push(res);
        if (res.status === 'secret-blocked') hasSecret = true;
        else if (res.status === 'error' || res.status === 'conflict') hasFailure = true;
      } catch (err) {
        hasFailure = true;
        extResults.push({
          id: entry.id,
          project: entry.project ?? null,
          repo: entry.repo,
          mode: entry.mode,
          status: 'error',
          code: err?.code || 'ERROR',
          message: err.message,
        });
      }
    }
    const applyResult = opts.noApply ? null : await runApply({
      json: Boolean(opts.json),
      env: opts.env,
      platform: opts.platform,
      linkOps: opts.linkOps,
    });
    const exitCode = hasSecret ? EXIT_CODES.SECRET_BLOCKED : (hasFailure ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK);
    const code = hasSecret ? 'SECRET_DETECTED' : (hasFailure ? 'EXTERNAL_SOURCE_SYNC_PARTIAL' : 'OK');
    const lines = [
      `${hasFailure || hasSecret ? icon.warn() : icon.ok()} ${style.white(`Consumer mode sync (${extResults.length} source(s)):`)}`,
      ...extResults.map(r => `  ${icon.bullet()} ${style.white(r.id)} (${r.mode}): ${r.status}${r.message ? ` — ${r.message}` : ''}`),
    ];
    if (opts.json) {
      const payload = jsonEnvelope({
        status: hasSecret ? 'secret-blocked' : (hasFailure ? 'partial' : 'synced'),
        consumer_mode: true,
        externalSources: extResults,
        apply: applyResult?.data ?? null,
      }, { ok: exitCode === EXIT_CODES.OK, code });
      return { text: JSON.stringify(payload, null, 2), status: payload.status, externalSources: extResults, exitCode };
    }
    return { text: lines.join('\n'), status: hasFailure ? 'partial' : 'synced', externalSources: extResults, exitCode };
  }

  const repoDir = cfg.repoPath;
  const branch = currentBranch(repoDir, { env: opts.env });
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(repoDir, remoteName, { env: opts.env });
  const isPullOnly = Boolean(opts.pullOnly);
  const effectiveSyncMode = (cfg.syncMode === 'read-only' || isPullOnly) ? 'read-only' : 'read-write';
  const isReadOnly = effectiveSyncMode === 'read-only';
  if (isReadOnly && !opts.abort) {
    assertReadOnlyFlagsAllowed(opts, isPullOnly);
  }
  const duplicateWorkspaceSkills = detectDuplicateWorkspaceSkills(repoDir, cfg, {
    cwd: opts.cwd,
    platform: opts.platform,
    env: opts.env,
  });
  const duplicateWarnings = formatDuplicateWorkspaceSkillWarnings(duplicateWorkspaceSkills);
  const dupText = formatDuplicateWorkspaceSkillsText(duplicateWorkspaceSkills, { limit: 5 });
  const logLines = [];
  let adoptResult = null;
  let deletedFromRepo = [];
  let restoredLocally = [];
  let updatedUpstreams = [];
  let skippedUpstreams = [];
  let upstreamErrors = [];
  let externalSourcesSummary = [];
  let alreadyFetched = false;
  let activeCfg = cfg;
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({
    stream: opts.stderr ?? process.stderr,
    onUpdate: opts.onProgress,
    enabled: opts.json ? false : opts.progressEnabled,
  });
  const width = getTerminalWidth({ columns: opts.columns });
  const checkGhAuthAsync = createMemoizedGhAuthCheck({ checkGhAuth: opts.checkGhAuth, env: opts.env });

  try {
    if (opts.abort) {
      if (!mergeInProgress(repoDir)) {
        const text = opts.json
          ? JSON.stringify(jsonEnvelope({
              status: 'noop',
              sync_mode: effectiveSyncMode,
              ...(isPullOnly ? { pull_only: true } : {}),
              duplicateWorkspaceSkills,
            }, { warnings: duplicateWarnings }), null, 2)
          : [
              `${icon.info()} ${style.dim('No merge is currently in progress.')}`,
              ...(dupText ? ['', dupText] : []),
            ].join('\n');
        return { text, status: 'noop', duplicateWorkspaceSkills, exitCode: EXIT_CODES.OK };
      }
      progress.update('Aborting in-progress merge...');
      mergeAbort(repoDir);
      const text = opts.json
        ? JSON.stringify(jsonEnvelope({
            status: 'aborted',
            sync_mode: effectiveSyncMode,
            ...(isPullOnly ? { pull_only: true } : {}),
            duplicateWorkspaceSkills,
          }, { warnings: duplicateWarnings }), null, 2)
        : [
            `${icon.warn()} ${style.yellow('Aborted in-progress merge. Local working tree restored.')}`,
            ...(dupText ? ['', dupText] : []),
          ].join('\n');
      return { text, status: 'aborted', duplicateWorkspaceSkills, exitCode: EXIT_CODES.OK };
    }

    if (isReadOnly) {
      const modifiedManagedFiles = detectReadOnlyManagedEdits(repoDir, cfg, loadApplied());
      if (modifiedManagedFiles.length > 0) {
        return formatReadOnlyDirtyResult({
          modifiedFiles: modifiedManagedFiles,
          branch,
          remoteName,
          remoteUrl,
          isPullOnly,
          json: Boolean(opts.json),
          duplicateWorkspaceSkills,
          duplicateWarnings,
          dupText,
        });
      }
      if (mergeInProgress(repoDir)) {
        const conflicts = collectConflicts(cfg, loadApplied());
        return formatConflictPauseResult(cfg, conflicts, logLines, {
          json: Boolean(opts.json),
          syncMode: effectiveSyncMode,
          pullOnly: isPullOnly,
          duplicateWorkspaceSkills,
          duplicateWarnings,
          dupText,
        });
      }

      let pulledChanges = false;
      if (remoteUrl) {
        progress.update(`Fetching from ${remoteName} (read-only)...`);
        try {
          await fetchRemoteAsync(repoDir, remoteName, { env: opts.env, checkGhAuth: checkGhAuthAsync, targetUrl: remoteUrl });
        } catch (err) {
          throw classifyGitRemoteError(err, {
            operation: 'fetch',
            remoteUrl,
            remoteName,
            branch,
            syncMode: effectiveSyncMode,
            pullOnly: isPullOnly,
          });
        }
        if (!hasHead(repoDir)) {
          if (remoteRefExists(repoDir, remoteName, branch)) {
            runGit(['checkout', '-B', branch, `${remoteName}/${branch}`], { cwd: repoDir, env: opts.env });
            pulledChanges = true;
          }
        } else {
          const counts = aheadBehind(repoDir, remoteName, branch);
          if (counts.hasRemoteBranch) {
            if (counts.behind > 0 && counts.ahead > 0) {
              const warnings = [
                'Read-only sync skipped: local commits diverged from remote; nothing was overwritten or reset.',
                ...duplicateWarnings,
              ];
              const nextActions = [{ command: 'agear status', reason: 'Inspect branch divergence' }];
              if (opts.json) {
                const payload = jsonEnvelope(
                  {
                    status: 'read-only-local-changes',
                    sync_mode: 'read-only',
                    ...(isPullOnly ? { pull_only: true } : {}),
                    branch,
                    remote: remoteName,
                    modifiedFiles: [],
                    syncCounts: counts,
                    duplicateWorkspaceSkills,
                  },
                  { ok: false, code: 'READ_ONLY_LOCAL_CHANGES', warnings, nextActions },
                );
                return {
                  text: JSON.stringify(payload, null, 2),
                  status: 'read-only-local-changes',
                  duplicateWorkspaceSkills,
                  exitCode: EXIT_CODES.ACTION_REQUIRED,
                };
              }
              const lines = [
                `${icon.warn()} ${style.yellow('Read-only sync skipped: local commits diverged from remote and are not pushed.')}`,
                `  Ahead by ${counts.ahead}, behind by ${counts.behind}. Nothing was overwritten or reset.`,
                `  Next: run ${style.cmd('`agear status`')} to inspect, or ask the repo owner for write access.`,
              ];
              if (dupText) lines.push('', dupText);
              return {
                text: lines.join('\n'),
                status: 'read-only-local-changes',
                duplicateWorkspaceSkills,
                exitCode: EXIT_CODES.ACTION_REQUIRED,
              };
            }
            if (counts.behind > 0) {
              await runGitAsync(['merge', '--ff-only', `${remoteName}/${branch}`], { cwd: repoDir, env: opts.env });
              pulledChanges = true;
            }
          }
        }
      }

      // Reconcile detached project pointers and pull external sources in read-only / --pull-only mode.
      const roPtrRes = reconcileDetachedProjectPointers(repoDir, activeCfg, loadApplied(), {
        env: opts.env,
        alreadyFetched: Boolean(remoteUrl),
        remoteRef: remoteUrl ? `${remoteName}/${branch}` : null,
      });
      activeCfg = roPtrRes.cfg;
      if (roPtrRes.switched.length > 0) {
        logLines.push(...roPtrRes.switched.map(s =>
          `${icon.ok()} ${style.green(`Switched project "${s.project}" to external repo:`)} ${style.white(s.repo)} (${s.mode})`,
        ));
      }
      if (roPtrRes.errors.length > 0) {
        externalSourcesSummary.push(...roPtrRes.errors);
      }
      for (const srcEntry of Object.values(activeCfg.sources ?? {})) {
        if (roPtrRes.errors.some(e => e.id === srcEntry.id)) continue;
        const pRes = await pullExternalSource(srcEntry, { env: opts.env, checkGhAuth: checkGhAuthAsync });
        externalSourcesSummary.push({
          id: srcEntry.id,
          project: srcEntry.project ?? null,
          repo: srcEntry.repo,
          mode: srcEntry.mode,
          status: pRes.ok ? (pRes.pulled ? 'pulled' : 'up-to-date') : 'error',
          code: pRes.ok ? 'OK' : pRes.code,
          message: pRes.ok ? (pRes.pulled ? 'Pulled latest changes.' : 'Up to date.') : pRes.message,
        });
      }

      let applyResult = null;
      if (!opts.noApply) {
        applyResult = await runApply({
          migrateLegacy: opts.noMigrateLegacy ? false : (opts.migrateLegacy ?? true),
          adopt: opts.noAdopt ? false : (opts.adopt ?? true),
          host: opts.host,
          noPrune: Boolean(opts.noPrune),
          progress,
          env: opts.env,
          secretsFile: opts.secretsFile,
          checkGhAuth: opts.checkGhAuth,
          columns: opts.columns,
          json: Boolean(opts.json),
        });
      }

      const applyConflicts = applyResult?.conflicts ?? [];
      const hasApplyConflicts = applyConflicts.length > 0;
      const exitCode = hasApplyConflicts ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK;
      const hasApplyActions = Boolean(
        applyResult?.skillActions?.length
        || applyResult?.hostActions?.length
        || applyResult?.projectActions?.length
        || applyResult?.mcpActions?.length,
      );

      logLines.push(pulledChanges
        ? `${icon.ok()} ${style.green('Pulled and applied changes (read-only).')}`
        : `${icon.ok()} ${style.green('Up to date (read-only).')}`);
      if (!opts.json && !opts.noApply && applyResult?.text && (pulledChanges || hasApplyActions || hasApplyConflicts)) {
        logLines.push('', applyResult.text);
      }
      if (!opts.json && hasApplyConflicts) {
        const onlyMcpConflicts = applyConflicts.every(c => String(c.kind).startsWith('mcp-'));
        const noticeLines = onlyMcpConflicts
          ? [
              'Locally modified MCP entries were preserved (not overwritten in read-only / --pull-only mode).',
              `Run ${style.cmd('agear mcp list')} to inspect, or ${style.cmd('agear mcp apply --force')} to reset them to the repo template.`,
            ]
          : [
              'Read-only / --pull-only sync does not write local changes back into the sync repo.',
              `Run ${style.cmd('agear diff')} to inspect differences, or ${style.cmd('agear resolve <id> repo')} to use the repo version.`,
              ...(applyConflicts.some(c => String(c.kind).startsWith('mcp-'))
                ? [`For MCP entries, run ${style.cmd('agear mcp list')} or ${style.cmd('agear mcp apply --force')}.`]
                : []),
            ];
        logLines.push(
          '',
          callout('Read-only conflict notice', noticeLines, 'warn', { width }),
        );
      }
      if (!opts.json && dupText) {
        logLines.push('', dupText);
      }

      if (opts.json) {
        const payload = jsonEnvelope(
          {
            status: hasApplyConflicts ? 'conflicts' : 'synced',
            sync_mode: 'read-only',
            ...(isPullOnly ? { pull_only: true } : {}),
            branch,
            remote: remoteUrl ? remoteName : null,
            pulled: pulledChanges,
            log: logLines.map(stripAnsi),
            deletedFromRepo: [],
            restoredLocally: [],
            updatedUpstreams: [],
            apply: applyResult?.data ?? null,
            duplicateWorkspaceSkills,
            ...(hasApplyConflicts ? { conflicts: applyConflicts } : {}),
            ...(externalSourcesSummary.length ? { externalSources: externalSourcesSummary } : {}),
          },
          {
            ok: !hasApplyConflicts,
            code: hasApplyConflicts ? 'CONFLICTS_FOUND' : 'OK',
            warnings: [...duplicateWarnings, ...(applyResult?.mcpWarnings ?? [])],
            nextActions: hasApplyConflicts
              ? buildApplyConflictNextActions(applyConflicts, { readOnly: true })
              : [],
          },
        );
        return {
          text: JSON.stringify(payload, null, 2),
          status: hasApplyConflicts ? 'conflicts' : 'synced',
          syncMode: 'read-only',
          conflicts: applyConflicts,
          applyResult,
          duplicateWorkspaceSkills,
          exitCode,
        };
      }

      return {
        text: logLines.join('\n'),
        status: hasApplyConflicts ? 'conflicts' : 'synced',
        syncMode: 'read-only',
        conflicts: applyConflicts,
        applyResult,
        duplicateWorkspaceSkills,
        exitCode,
      };
    }

    if (mergeInProgress(repoDir)) {
      const autoStaged = autoStageResolvedTextConflicts(repoDir);
      if (autoStaged.length) {
        logLines.push(...formatInlineOrBulletList(
          `${icon.ok()} ${style.green(`Auto-staged ${autoStaged.length} resolved file(s):`)}`,
          autoStaged,
          { width, limit: 8, inlineMax: 1 },
        ));
      }
      const remaining = conflictFiles(repoDir);
      if (remaining.length > 0) {
        const conflicts = collectConflicts(cfg, loadApplied());
        return formatConflictPauseResult(cfg, conflicts, logLines, {
          autoStaged,
          json: Boolean(opts.json),
          syncMode: effectiveSyncMode,
          pullOnly: isPullOnly,
          duplicateWorkspaceSkills,
          duplicateWarnings,
          dupText,
        });
      }
      progress.update('Scanning merged files for secrets...');
      assertNoSecrets(repoDir, dirtyPaths(repoDir));
      assertGitBlobsHaveNoSecrets(repoDir, ':0', listStagedPaths(repoDir));
      progress.update('Creating merge commit...');
      mergeCommit(repoDir, opts.message || `sync(${hostname()}): merge ${remoteName}/${branch}`);
      logLines.push(`${icon.ok()} ${style.green('Completed merge commit.')}`);
    } else if (opts.continueMerge) {
      const text = opts.json
        ? JSON.stringify(jsonEnvelope({
            status: 'noop',
            sync_mode: effectiveSyncMode,
            duplicateWorkspaceSkills,
          }, { warnings: duplicateWarnings }), null, 2)
        : [
            `${icon.info()} ${style.dim('No merge is currently in progress. Run')} ${style.cmd('agear sync')} ${style.dim('normally.')}`,
            ...(dupText ? ['', dupText] : []),
          ].join('\n');
      return { text, status: 'noop', duplicateWorkspaceSkills, exitCode: EXIT_CODES.OK };
    } else {
      let currentCfg = cfg;
      // Zero-extra-git pre-fetch: run the single fetchRemoteAsync BEFORE local deletion/adoption/harvest
      // so remote `projects/<p>/source.json` migration pointers are discovered without conflicts.
      if (remoteUrl && !alreadyFetched) {
        progress.update(`Fetching from ${remoteName}...`);
        try {
          await fetchRemoteAsync(repoDir, remoteName, { env: opts.env, checkGhAuth: checkGhAuthAsync, targetUrl: remoteUrl });
          alreadyFetched = true;
        } catch (err) {
          throw classifyGitRemoteError(err, {
            operation: 'fetch',
            remoteUrl,
            remoteName,
            branch,
            syncMode: effectiveSyncMode,
            pullOnly: isPullOnly,
          });
        }
      }

      // Compute projects that are already external or migrating via source.json pointer.
      const externalOrMigrating = new Set();
      for (const name of listLocalProjectSourcePointers(repoDir).keys()) externalOrMigrating.add(name);
      if (alreadyFetched && remoteUrl) {
        for (const name of listRemoteProjectSourcePointers(repoDir, `${remoteName}/${branch}`, { env: opts.env }).keys()) {
          externalOrMigrating.add(name);
        }
      }
      for (const src of Object.values(currentCfg.sources ?? {})) {
        if (src.project) externalOrMigrating.add(src.project);
      }

      const personalProjectsOnly = Object.fromEntries(
        Object.entries(currentCfg.projects ?? {}).filter(([name]) => !externalOrMigrating.has(name)),
      );
      const personalScopedCfg = { ...currentCfg, projects: personalProjectsOnly };
      const hasBoundProjects = Object.keys(personalProjectsOnly).length > 0;

      // Preflight project edits (conflicts + secrets) before any deletions/adoption mutate disk or ledger
      if (hasBoundProjects) {
        progress.update('Checking bound projects for local edits...');
        harvestProjects(repoDir, personalScopedCfg, loadApplied(), { dryRun: true });
      }

      // 0a. Detect previously applied skills that were deleted locally (avoid silent resurrection)
      const deletedThisRun = new Set();
      const deletionPlan = planLocalDeletions(repoDir, personalScopedCfg, loadApplied());
      const deletedItems = [...deletionPlan.global, ...deletionPlan.projects];
      if (deletedItems.length > 0) {
        let toDelete = [];
        let toRestore = [];
        if (Array.isArray(opts.confirmDeletions)) {
          const wanted = new Set(opts.confirmDeletions);
          toDelete = deletedItems.filter(i => wanted.has(deletionLabel(i)));
          toRestore = deletedItems.filter(i => !toDelete.includes(i));
        } else if (opts.deleteRemoved) {
          toDelete = deletedItems;
        } else if (opts.restoreRemoved) {
          toRestore = deletedItems;
        } else if (typeof opts.confirmDeletionsPrompt === 'function') {
          const yes = await opts.confirmDeletionsPrompt(deletedItems);
          if (yes) toDelete = deletedItems;
          else toRestore = deletedItems;
        } else if (!opts.json && process.stdin.isTTY && process.stdout.isTTY) {
          progress.stop();
          const yes = await promptConfirmLocalDeletions(deletedItems);
          if (yes) toDelete = deletedItems;
          else toRestore = deletedItems;
        } else {
          const serialized = serializeDeletionItems(deletedItems);
          if (opts.json) {
            const payload = jsonEnvelope(
              {
                status: 'deletions-pending',
                sync_mode: effectiveSyncMode,
                branch,
                remote: remoteUrl ? remoteName : null,
                locallyDeleted: serialized,
                duplicateWorkspaceSkills,
              },
              {
                ok: false,
                code: 'LOCAL_DELETIONS_DETECTED',
                warnings: duplicateWarnings,
                nextActions: [
                  { command: 'agear sync --delete-removed', reason: `Remove ${deletedItems.length} locally deleted skill(s) from repo and sync deletion` },
                  { command: 'agear sync --restore-removed', reason: `Keep in repo and restore ${deletedItems.length} skill(s) locally` },
                ],
              },
            );
            return {
              text: JSON.stringify(payload, null, 2),
              status: 'deletions-pending',
              locallyDeleted: serialized,
              duplicateWorkspaceSkills,
              exitCode: EXIT_CODES.ACTION_REQUIRED,
            };
          }
          const text = [
            `${icon.warn()} ${style.yellow(`Locally deleted skill(s) detected (${deletedItems.length}):`)}`,
            ...deletedItems.slice(0, 8).map(i => `  ${icon.bullet()} ${style.white(deletionLabel(i))} ${style.dim(`(removed from ${i.deletedFrom.join(', ')})`)}`),
            ...(deletedItems.length > 8 ? [`  ${style.dim(`… (+${deletedItems.length - 8} more)`)}`] : []),
            '',
            callout('Confirm before syncing', [
              `${style.dim('Manual:')}  ${style.cmd('agear sync --delete-removed')}   ${style.dim('Remove from repo and propagate deletion to other machines')}`,
              `         ${style.cmd('agear sync --restore-removed')}  ${style.dim('Keep in repo and restore local links/copies')}`,
              aiPromptLine('Run agear status --no-fetch -j, review locallyDeleted with me, then run agear sync --delete-removed -j or --restore-removed -j.'),
            ], 'warn', { width }),
            ...(dupText ? ['', dupText] : []),
          ].join('\n');
          return {
            text,
            status: 'deletions-pending',
            locallyDeleted: serialized,
            duplicateWorkspaceSkills,
            exitCode: EXIT_CODES.ACTION_REQUIRED,
          };
        }

        if (toDelete.length > 0) {
          progress.update(`Removing ${toDelete.length} locally deleted skill(s) from repo...`);
          const delRes = applyLocalDeletions(repoDir, currentCfg, loadApplied(), toDelete, {
            env: opts.env,
            secretsFile: opts.secretsFile,
          });
          deletedFromRepo = delRes.removed;
          for (const removedItem of deletedFromRepo) {
            deletedThisRun.add(deletionLabel(removedItem));
          }
          if (delRes.protectedLeftovers.length > 0) {
            const freshCfg = loadConfig();
            const existingIgnored = new Set(freshCfg.ignoredSkills ?? []);
            let ignoredAdded = false;
            for (const leftover of delRes.protectedLeftovers) {
              if (!existingIgnored.has(leftover.label)) {
                existingIgnored.add(leftover.label);
                ignoredAdded = true;
              }
            }
            if (ignoredAdded) {
              currentCfg = saveConfig({ ...freshCfg, ignoredSkills: [...existingIgnored] });
            }
          }
          logLines.push(...formatInlineOrBulletList(
            `${icon.ok()} ${style.green(`Removed ${deletedFromRepo.length} locally deleted skill(s) from repo:`)}`,
            deletedFromRepo,
            { width, limit: 8, inlineMax: 1, formatItem: i => style.white(deletionLabel(i)) },
          ));
        }
        if (toRestore.length > 0) {
          restoredLocally = toRestore;
          logLines.push(...formatInlineOrBulletList(
            `${icon.info()} ${style.yellow(`Restoring ${restoredLocally.length} locally deleted skill(s):`)}`,
            restoredLocally,
            { width, limit: 8, inlineMax: 1, formatItem: i => style.white(deletionLabel(i)) },
          ));
        }
      }


      // P0-1: Prevent orphan root commit by fetching remote before first adopt
      if (!hasHead(repoDir) && remoteUrl) {
        progress.update('Fetching remote before first local commit...');
        try {
          await fetchRemoteAsync(repoDir, remoteName, { env: opts.env, checkGhAuth: checkGhAuthAsync });
        } catch (err) {
          throw classifyGitRemoteError(err, {
            operation: 'fetch',
            remoteUrl,
            remoteName,
            branch,
            syncMode: effectiveSyncMode,
            pullOnly: isPullOnly,
          });
        }
        if (remoteRefExists(repoDir, remoteName, branch)) {
          // Checkout remote branch to establish common ancestor with full file tree
          runGit(['checkout', '-f', '-B', branch, `${remoteName}/${branch}`], { cwd: repoDir });
          logLines.push(`${icon.ok()} ${style.green(`Established baseline from ${remoteName}/${branch} before first commit.`)}`);
        }
      }
      // 0b. Adopt new skills dropped into managed dirs (global skillTargets + bound project skill dirs)
      if (!opts.noAdoptNew) {
        progress.update('Checking managed skill directories for new skills...');
        await yieldEventLoop();
        adoptResult = adoptNewSkills(repoDir, personalScopedCfg, loadApplied(), {
          lockFile: opts.skillLockFile,
          excludeLabels: deletedThisRun,
        });
        logLines.push(...formatAdoptLines(adoptResult, width));
      }

      // 0c. Harvest one-sided local edits from bound project directories (ledger update deferred until commit succeeds)
      let pendingProjectsLedger = null;
      if (hasBoundProjects) {
        const { harvested, nextProjects } = harvestProjects(repoDir, personalScopedCfg, loadApplied(), { persistLedger: false });
        if (harvested.length > 0) {
          pendingProjectsLedger = nextProjects;
          logLines.push(...formatInlineOrBulletList(
            `${icon.ok()} ${style.green('Harvested local project edits:')}`,
            harvested,
            { width, limit: 8, inlineMax: 1, formatItem: h => style.white(`project/${h.project}/${h.id}`) },
          ));
        }
      }

      // 0d. Optionally pull upstream skill updates before committing & pushing
      if (opts.withUpdates) {
        progress.update('Pulling upstream skill updates...');
        const { runUpdateSkills } = await import('./update.mjs');
        const upRes = await runUpdateSkills([], {
          progress,
          env: opts.env,
          checkGhAuth: opts.checkGhAuth,
          json: Boolean(opts.json),
          fromSync: true,
          alreadyHarvested: true,
        });
        updatedUpstreams = upRes.updated ?? [];
        skippedUpstreams = upRes.skippedModified ?? [];
        upstreamErrors = upRes.errors ?? [];
        if (updatedUpstreams.length > 0) {
          logLines.push(...formatInlineOrBulletList(
            `${icon.ok()} ${style.green(`Updated ${updatedUpstreams.length} upstream skill(s):`)}`,
            updatedUpstreams,
            { width, limit: 8, inlineMax: 1, formatItem: u => style.white(u.id) },
          ));
        }
        if (skippedUpstreams.length > 0) {
          logLines.push(
            ...formatInlineOrBulletList(
              `${icon.warn()} ${style.yellow(`Skipped ${skippedUpstreams.length} customized upstream skill(s) (protected):`)}`,
              skippedUpstreams,
              { width, limit: 8, inlineMax: 1, formatItem: u => style.white(u.id) },
            ),
            `  ${style.dim('Manual:')}  ${style.cmd(`agear update ${skippedUpstreams[0].id} --force`)} ${style.dim('or')} ${style.cmd(`agear upstream pin ${skippedUpstreams[0].id}`)}`,
            `  ${aiPromptLine('Run agear update -j, merge upstream changes into skippedModified skills, then run agear upstream pin <id> <toCommit> and agear sync -j.')}`,
          );
        }
        if (upstreamErrors.length > 0) {
          logLines.push(...formatInlineOrBulletList(
            `${icon.err()} ${style.red(`Failed to update ${upstreamErrors.length} upstream skill(s):`)}`,
            upstreamErrors,
            { width, limit: 8, inlineMax: 1, bullet: icon.err(), formatItem: e => style.red(stripControlChars(e)) },
          ));
        }
      }

      // 1. Scan & commit local edits
      progress.update('Checking local workspace changes...');
      await yieldEventLoop();
      const localDirty = dirtyPaths(repoDir);
      if (localDirty.length > 0) {
        progress.update(`Scanning ${localDirty.length} changed file(s) for secrets...`);
        await yieldEventLoop();
        assertNoSecrets(repoDir, localDirty);
        progress.update('Committing local changes...');
        stageAll(repoDir);
        const units = groupPathsByUnit(localDirty);
        const summary = formatSampleList(units, 4);
        const message = opts.message || `sync(${hostname()}): update ${summary}`;
        commit(repoDir, message);
        logLines.push(...formatInlineOrBulletList(
          `${icon.ok()} ${style.green('Committed local changes:')}`,
          units,
          { width, limit: 8, inlineMax: 1 },
        ));
      }
      if (pendingProjectsLedger) {
        const latestLedger = loadApplied();
        saveApplied({ ...latestLedger, projects: pendingProjectsLedger });
      }

      // 2. Fetch & merge remote (reuse pre-fetch when already done — 0 extra git spawns!)
      if (remoteUrl) {
        if (!alreadyFetched) {
          progress.update(`Fetching from ${remoteName}...`);
          try {
            await fetchRemoteAsync(repoDir, remoteName, { env: opts.env, checkGhAuth: checkGhAuthAsync, targetUrl: remoteUrl });
            alreadyFetched = true;
          } catch (err) {
            throw classifyGitRemoteError(err, {
              operation: 'fetch',
              remoteUrl,
              remoteName,
              branch,
              syncMode: effectiveSyncMode,
              pullOnly: isPullOnly,
            });
          }
        }
        const headExists = hasHead(repoDir, { env: opts.env });
        const counts = headExists
          ? aheadBehind(repoDir, remoteName, branch)
          : { ahead: 0, behind: 0, hasRemoteBranch: remoteRefExists(repoDir, remoteName, branch) };
        if (counts.hasRemoteBranch && (!headExists || counts.behind > 0)) {
          progress.update(`Merging ${remoteName}/${branch}...`);
          const merged = await mergeRefAsync(repoDir, `${remoteName}/${branch}`, { env: opts.env });
          if (merged.ok) {
            if (!merged.upToDate) {
              logLines.push(merged.fastForward
                ? `${icon.ok()} ${style.green(`Fast-forwarded from ${remoteName}/${branch}.`)}`
                : `${icon.ok()} ${style.green(`Auto-merged ${remoteName}/${branch} without conflicts.`)}`);
            }
          } else {
            logLines.push(...formatInlineOrBulletList(
              `${icon.warn()} ${style.yellow(`Merge conflicts detected in ${merged.conflicts.length} file(s):`)}`,
              merged.conflicts,
              { width, limit: 8, inlineMax: 1, bullet: icon.err() },
            ));
            const conflicts = collectConflicts(cfg, loadApplied());
            return formatConflictPauseResult(cfg, conflicts, logLines, {
              json: Boolean(opts.json),
              adoptResult,
              syncMode: effectiveSyncMode,
              pullOnly: isPullOnly,
              duplicateWorkspaceSkills,
              duplicateWarnings,
              dupText,
            });
          }
        }
      }
    }

    // 3. Push if remote configured and ahead (or brand new remote branch)
    if (remoteUrl && !opts.noPush && hasHead(repoDir)) {
      const counts = aheadBehind(repoDir, remoteName, branch);
      if (!counts.hasRemoteBranch || counts.ahead > 0) {
        progress.update('Scanning outgoing commits for secrets...');
        await yieldEventLoop();
        assertGitBlobsHaveNoSecrets(repoDir, 'HEAD', listUnpushedPaths(repoDir, remoteName, branch, { env: opts.env }));
        progress.update(`Pushing ${branch} to ${remoteName}...`);
        try {
          await pushBranchAsync(repoDir, remoteName, branch, { env: opts.env, checkGhAuth: checkGhAuthAsync, targetUrl: remoteUrl });
        } catch (err) {
          throw classifyGitRemoteError(err, {
            operation: 'push',
            remoteUrl,
            remoteName,
            branch,
            headCommit: getHeadCommitSummary(repoDir, { env: opts.env }),
            syncMode: effectiveSyncMode,
            pullOnly: isPullOnly,
          });
        }
        logLines.push(`${icon.ok()} ${style.green(`Pushed ${branch} to ${remoteName}.`)}`);
      }
    } else if (!remoteUrl) {
      logLines.push(`${icon.warn()} ${style.yellow('No Git remote configured (local commit only).')} Set one with ${style.cmd('agear config set remote <git-url>')}`);
    }

    if (!logLines.length) {
      logLines.push(`${icon.ok()} ${style.dim('Git workspace is already up to date.')}`);
    }

    // 3b. Reconcile detached project migration pointers (`projects/<proj>/source.json`) on Machine B
    const ptrRes = reconcileDetachedProjectPointers(repoDir, activeCfg, loadApplied(), {
      env: opts.env,
      alreadyFetched,
      remoteRef: remoteUrl ? `${remoteName}/${branch}` : null,
    });
    activeCfg = ptrRes.cfg;
    if (ptrRes.switched.length > 0) {
      logLines.push(...ptrRes.switched.map(s =>
        `${icon.ok()} ${style.green(`Switched project "${s.project}" to external repo:`)} ${style.white(s.repo)} (${s.mode})`,
      ));
    }
    if (ptrRes.errors.length > 0) {
      externalSourcesSummary.push(...ptrRes.errors);
      for (const e of ptrRes.errors) {
        logLines.push(`${icon.err()} ${style.red(`External source unreachable for project "${e.project}": ${e.message}`)}`);
      }
    }

    // 3c. Chained sync of external sources in independent try/catch
    let extHasFailure = ptrRes.errors.length > 0;
    let extHasConflict = false;
    let extHasSecret = false;
    const extSecretFindings = [];
    const extEntries = Object.values(activeCfg.sources ?? {});
    for (const srcEntry of extEntries) {
      if (ptrRes.errors.some(e => e.id === srcEntry.id)) continue;
      try {
        const sRes = await syncExternalSource(srcEntry, activeCfg, loadApplied(), {
          noPush: opts.noPush,
          env: opts.env,
          checkGhAuth: checkGhAuthAsync,
        });
        externalSourcesSummary.push(sRes);
        if (sRes.status === 'secret-blocked') {
          extHasSecret = true;
          if (Array.isArray(sRes.findings)) extSecretFindings.push(...sRes.findings);
        } else if (sRes.status === 'conflict') {
          extHasConflict = true;
        } else if (sRes.status === 'error') {
          extHasFailure = true;
        }
        if (sRes.status !== 'up-to-date' && sRes.status !== 'synced') {
          logLines.push(`${sRes.status === 'pulled' ? icon.ok() : icon.warn()} External source ${style.white(srcEntry.id)}: ${sRes.status}${sRes.message ? ` — ${sRes.message}` : ''}`);
        }
      } catch (err) {
        extHasFailure = true;
        externalSourcesSummary.push({
          id: srcEntry.id,
          project: srcEntry.project ?? null,
          repo: srcEntry.repo,
          mode: srcEntry.mode,
          status: 'error',
          code: err?.code || 'ERROR',
          message: err.message,
        });
        logLines.push(`${icon.err()} ${style.red(`External source ${srcEntry.id} failed: ${err.message}`)}`);
      }
    }

    // 4. Declarative apply
    let applyResult = null;
    if (!opts.noApply) {
      applyResult = await runApply({
        migrateLegacy: opts.noMigrateLegacy ? false : (opts.migrateLegacy ?? true),
        adopt: opts.noAdopt ? false : (opts.adopt ?? true),
        host: opts.host,
        noPrune: Boolean(opts.noPrune),
        progress,
        env: opts.env,
        secretsFile: opts.secretsFile,
        checkGhAuth: opts.checkGhAuth,
        columns: opts.columns,
        json: Boolean(opts.json),
      });
      if (!opts.json) {
        logLines.push('', applyResult.text);
      }
    }

    const applyConflicts = applyResult?.conflicts ?? [];
    const extConflicts = externalSourcesSummary
      .filter(s => s.status === 'conflict')
      .map(s => ({
        id: `source:${s.id}`,
        kind: 'external-source',
        source: s.id,
        ...(s.project ? { project: s.project } : {}),
        message: s.message,
        ...(s.conflicts ? { files: s.conflicts } : {}),
      }));
    const allConflicts = [...applyConflicts, ...extConflicts];
    const hasApplyConflicts = applyConflicts.length > 0;
    const hasAnyConflict = allConflicts.length > 0;
    const hasUnreachablePtr = ptrRes.errors.length > 0;
    const exitCode = extHasSecret
      ? EXIT_CODES.SECRET_BLOCKED
      : (hasAnyConflict || extHasFailure)
        ? EXIT_CODES.ACTION_REQUIRED
        : EXIT_CODES.OK;
    const resultCode = extHasSecret
      ? 'SECRET_DETECTED'
      : hasAnyConflict
        ? 'CONFLICTS_FOUND'
        : hasUnreachablePtr
          ? 'EXTERNAL_SOURCE_UNREACHABLE'
          : extHasFailure
            ? 'EXTERNAL_SOURCE_SYNC_PARTIAL'
            : 'OK';
    const allWarnings = [...upstreamErrors, ...duplicateWarnings, ...(applyResult?.mcpWarnings ?? [])];
    const nextActions = [
      ...(extHasSecret
        ? [
            { command: 'agear env add <skill> <VAR>', reason: 'Move secret into local secrets.env instead of committing it' },
            { command: 'agear sync', reason: 'Retry sync after removing detected secret(s)' },
          ]
        : []),
      ...(hasApplyConflicts ? buildApplyConflictNextActions(applyConflicts, { readOnly: false }) : []),
      ...extConflicts.map(c => ({
        command: `agear status`,
        reason: `Inspect conflict in external source ${c.source}: ${c.message || 'two-sided edit'}`,
      })),
      ...externalSourcesSummary.filter(s => s.status === 'error').map(s => ({
        command: 'agear sync',
        reason: `Retry external source ${s.id} (${s.code})`,
      })),
    ];

    if (!opts.json && dupText) {
      logLines.push('', dupText);
    }

    if (opts.json) {
      const payload = jsonEnvelope(
        {
          status: extHasSecret
            ? 'secret-blocked'
            : hasAnyConflict
              ? 'conflicts'
              : (extHasFailure ? 'partial' : 'synced'),
          sync_mode: effectiveSyncMode,
          ...(isPullOnly ? { pull_only: true } : {}),
          branch,
          remote: remoteUrl ? remoteName : null,
          log: logLines.map(stripAnsi),
          ...serializeAdoptResult(adoptResult),
          deletedFromRepo: serializeDeletionItems(deletedFromRepo),
          restoredLocally: serializeDeletionItems(restoredLocally),
          updatedUpstreams,
          ...(skippedUpstreams.length ? { skippedUpstreams } : {}),
          ...(upstreamErrors.length ? { upstreamErrors } : {}),
          ...(externalSourcesSummary.length ? { externalSources: externalSourcesSummary } : {}),
          ...(extSecretFindings.length ? { findings: extSecretFindings } : {}),
          apply: applyResult?.data ?? null,
          duplicateWorkspaceSkills,
          ...(hasAnyConflict ? { conflicts: allConflicts } : {}),
        },
        {
          ok: exitCode === EXIT_CODES.OK,
          code: resultCode,
          ...(allWarnings.length ? { warnings: allWarnings } : {}),
          nextActions,
        },
      );
      return {
        text: JSON.stringify(payload, null, 2),
        status: payload.status,
        conflicts: allConflicts,
        externalSources: externalSourcesSummary,
        ...(extSecretFindings.length ? { findings: extSecretFindings } : {}),
        applyResult,
        duplicateWorkspaceSkills,
        exitCode,
      };
    }

    return {
      text: logLines.join('\n'),
      status: extHasSecret
        ? 'secret-blocked'
        : hasAnyConflict
          ? 'conflicts'
          : (extHasFailure ? 'partial' : 'synced'),
      conflicts: allConflicts,
      externalSources: externalSourcesSummary,
      ...(extSecretFindings.length ? { findings: extSecretFindings } : {}),
      applyResult,
      adoptResult,
      deletedFromRepo,
      restoredLocally,
      updatedUpstreams,
      skippedUpstreams,
      upstreamErrors,
      duplicateWorkspaceSkills,
      exitCode,
    };
  } finally {
    if (ownsProgress) progress.stop();
  }
}
