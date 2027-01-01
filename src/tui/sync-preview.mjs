import { runDiff } from '../commands/inspect.mjs';
import { inspectLocalChangeUnits } from '../commands/status.mjs';
import { adoptionLabel, planAdoption } from '../core/adopt.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { deletionLabel, planLocalDeletions } from '../core/deletions.mjs';
import { aheadBehind, currentBranch, getRemoteUrl, hasHead, remoteRefExists } from '../core/git.mjs';
import { redactDetectedSecrets } from '../core/safety.mjs';
import { getKnownUpstreamUpdates, refreshUpstreamUpdateCache } from '../core/upstream.mjs';
import { icon, plural, style } from '../core/ui.mjs';

/**
 * Gather every read-only fact the TUI needs to show a single, complete sync preview.
 * Returns plain JSON-serializable data so it can run inside a worker thread.
 */
export async function prepareSyncPreview(input = {}, { onProgress = () => {} } = {}) {
  const report = message => {
    try {
      onProgress(message);
    } catch {
      // progress reporting must never break preview preparation
    }
  };

  const cfg = loadConfig();
  const repoDir = cfg.repoPath;
  const env = input.env ?? undefined;

  report('Checking locally deleted skills…');
  const ledger = loadApplied();
  const deletionPlan = planLocalDeletions(repoDir, cfg, ledger);
  const deletedItems = [...deletionPlan.global, ...deletionPlan.projects].map(item => ({
    scope: item.scope,
    id: item.id,
    ...(item.project ? { project: item.project } : {}),
    label: deletionLabel(item),
    repoRel: item.repoRel,
    deletedFrom: item.deletedFrom,
  }));

  report('Checking new skills to adopt…');
  const adoptPlan = planAdoption(repoDir, cfg);
  const adoptItems = [...adoptPlan.global, ...adoptPlan.projects].map(item => ({
    scope: item.scope,
    id: item.id,
    ...(item.project ? { project: item.project } : {}),
    label: adoptionLabel(item),
    repoRel: item.repoRel,
    sourcePath: item.sourcePath,
  }));
  const adoptConflicts = adoptPlan.conflicts.map(item => adoptionLabel(item));

  report('Scanning local workspace changes…');
  const localChangeUnits = inspectLocalChangeUnits(repoDir).map(unit => ({
    unit: unit.unit,
    status: unit.status,
    tone: unit.tone,
    files: unit.files,
  }));

  let knownUpdates = [];
  if (!input.offlineUpstreamCheck) {
    report('Checking upstream updates…');
    await refreshUpstreamUpdateCache(repoDir, { env, timeout: 4000 });
  }
  knownUpdates = getKnownUpstreamUpdates(repoDir).map(update => ({
    id: update.id,
    from: update.from,
    to: update.to,
  }));

  report('Building code diff preview…');
  const diff = runDiff([]);
  const diffPreviewText = redactDetectedSecrets(diff.text);
  const hasDiff = Boolean(diff.repoFiles?.length || diff.projectItems?.length);

  report('Checking remote sync state…');
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(repoDir, remoteName, { env });
  let unpushedCount = 0;
  if (remoteUrl && hasHead(repoDir)) {
    const branch = currentBranch(repoDir);
    const hasRemoteRef = remoteRefExists(repoDir, remoteName, branch);
    unpushedCount = hasRemoteRef ? aheadBehind(repoDir, remoteName, branch).ahead : 1;
  }

  return {
    deletedItems,
    adoptItems,
    adoptConflicts,
    localChangeUnits,
    projectLocalEdits: input.projectLocalEdits ?? [],
    knownUpdates,
    diffPreviewText,
    hasDiff,
    hasRemote: Boolean(remoteUrl),
    remoteName,
    unpushedCount,
  };
}

function sampleLabels(items, formatItem = item => item.label ?? String(item), limit = 6) {
  const labels = items.map(formatItem);
  return `${labels.slice(0, limit).join(', ')}${labels.length > limit ? ', ...' : ''}`;
}

/**
 * Turn raw preview facts into the single confirmation screen payload.
 * `actionable === false` means there is genuinely nothing to sync and the TUI
 * should show a read-only "no changes" notice instead of asking for confirmation.
 */
export function buildSyncPreviewPlan(preview, context = {}) {
  const pendingApplyCount = Number(context.pendingApplyCount ?? 0);
  const merging = Boolean(context.merging);
  const conflictFiles = Array.isArray(context.conflicts) ? context.conflicts : [];
  const totalConflicts = Number(context.totalConflicts ?? 0);
  const remoteName = preview.remoteName || 'origin';
  const isReadOnly = context.syncMode === 'read-only';

  if (isReadOnly) {
    const willDo = [
      preview.hasRemote
        ? `Fetch and fast-forward from ${remoteName}, then apply projections locally (read-only)`
        : 'Apply local projections only (read-only; no Git remote configured)',
    ];
    const notices = ['read-only: pull + apply only — no adopt, commit, harvest, update, or push.'];
    if (preview.localChangeUnits.length > 0 || preview.projectLocalEdits.length > 0) {
      notices.push('Local edits in managed files are present; sync will stop without overwriting them.');
    }
    return {
      actionable: true,
      title: 'Confirm Read-Only Sync (pull + apply only)',
      willDo,
      notices,
      previewText: preview.hasDiff
        ? preview.diffPreviewText
        : 'No uncommitted workspace or bound-project changes.',
      confirmLabel: 'Pull & apply (read-only)',
      cancelLabel: 'Cancel (back to dashboard)',
      noChangesText: '',
      includeUpstreamUpdates: false,
    };
  }

  const willDo = [];
  if (preview.deletedItems.length) {
    willDo.push(`Remove ${preview.deletedItems.length} locally deleted ${plural(preview.deletedItems.length, 'skill')} from repo: ${sampleLabels(preview.deletedItems)}`);
  }
  if (preview.adoptItems.length) {
    willDo.push(`Adopt ${preview.adoptItems.length} new ${plural(preview.adoptItems.length, 'skill')}: ${sampleLabels(preview.adoptItems)}`);
  }
  if (preview.localChangeUnits.length) {
    willDo.push(`Commit ${preview.localChangeUnits.length} local repo ${plural(preview.localChangeUnits.length, 'change')}: ${sampleLabels(preview.localChangeUnits, unit => `${unit.unit} [${unit.status}]`)}`);
  }
  if (preview.projectLocalEdits.length) {
    willDo.push(`Harvest ${preview.projectLocalEdits.length} bound-project ${plural(preview.projectLocalEdits.length, 'edit')}: ${sampleLabels(preview.projectLocalEdits, item => item.label)}`);
  }
  if (preview.knownUpdates.length) {
    willDo.push(`Pull ${preview.knownUpdates.length} upstream skill ${plural(preview.knownUpdates.length, 'update')}: ${sampleLabels(preview.knownUpdates, update => update.id)}`);
  }
  if (preview.unpushedCount > 0) {
    willDo.push(`Push ${preview.unpushedCount} unpushed ${plural(preview.unpushedCount, 'commit')} to ${preview.hasRemote ? remoteName : 'the remote'}`);
  }
  if (merging) {
    willDo.push('Complete the in-progress merge (auto-stage resolved files, scan secrets, and commit)');
  }

  const mutatesWorkspace = preview.deletedItems.length > 0
    || preview.adoptItems.length > 0
    || preview.localChangeUnits.length > 0
    || preview.projectLocalEdits.length > 0
    || preview.knownUpdates.length > 0
    || merging;
  if (mutatesWorkspace) {
    willDo.push(preview.hasRemote
      ? `Scan changed files for secrets, commit/merge with ${remoteName}, push to ${remoteName}, and apply to your AI tools`
      : 'Scan changed files for secrets, commit locally, and apply to your AI tools (no Git remote configured)');
  } else if (preview.unpushedCount > 0) {
    willDo.push(`Scan outgoing commits for secrets, push to ${remoteName}, and apply to your AI tools`);
  } else if (pendingApplyCount > 0) {
    willDo.push(`Apply ${pendingApplyCount} pending ${pendingApplyCount === 1 ? 'projection' : 'projections'} to your local AI tools`);
  } else if (preview.hasRemote) {
    willDo.push(`Fetch/merge from ${remoteName}, push any new commits, and apply to your AI tools`);
  }

  const notices = [];
  if (preview.deletedItems.length) {
    notices.push('Locally deleted skills will be removed from the repo and other machines. To restore them locally instead, cancel and run `agear sync --restore-removed`.');
  }
  if (preview.adoptConflicts.length) {
    notices.push(`Not adopted — local copies differ: ${preview.adoptConflicts.join(', ')}`);
    notices.push('Ask AI: "Run agear status --no-fetch -j, merge adopt_conflicts so local copies match, then run agear sync -j."');
  }
  if (merging) {
    notices.push(`Merge in progress (${conflictFiles.join(', ') || 'no unresolved files'}): sync will auto-stage resolved files and finish the merge.`);
  }
  if (totalConflicts > 0) {
    notices.push(`${totalConflicts} protected unmanaged ${totalConflicts === 1 ? 'conflict' : 'conflicts'} will remain untouched.`);
  }
  if (!mutatesWorkspace && preview.unpushedCount === 0 && pendingApplyCount === 0 && preview.hasRemote) {
    notices.push(`No local code changes detected — sync will still check ${remoteName} for updates from other machines.`);
  }

  const actionable = willDo.length > 0;
  const noChangesText = [
    `${icon.ok()} ${style.green('No changes to sync.')}`,
    '',
    'Workspace and bound-project files are clean: no new skills to adopt, no locally deleted skills, no unpushed commits, and no pending projections.',
  ].join('\n');

  return {
    actionable,
    title: 'Confirm Sync — Preview',
    willDo,
    notices,
    previewText: preview.hasDiff
      ? preview.diffPreviewText
      : (preview.diffPreviewText || 'No uncommitted workspace or bound-project changes.'),
    confirmLabel: 'Run sync now',
    cancelLabel: 'Cancel (back to dashboard)',
    noChangesText,
    includeUpstreamUpdates: preview.knownUpdates.length > 0,
  };
}
