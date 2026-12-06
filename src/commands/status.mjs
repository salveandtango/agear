import { loadApplied, loadConfig } from '../core/config.mjs';
import {
  aheadBehind,
  changedFilesBetween,
  conflictFiles,
  currentBranch,
  dirtyPaths,
  fetchRemote,
  getRemoteUrl,
  isGitRepo,
  mergeInProgress,
  remoteRefExists,
} from '../core/git.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { inspectProjects } from '../hosts/projects.mjs';
import { inspectSkills } from '../hosts/skills.mjs';

export function groupPathsByUnit(paths) {
  const units = new Set();
  for (const p of paths) {
    const parts = p.split('/');
    if (parts[0] === 'skills' && parts[1]) units.add(`skill/${parts[1]}`);
    else if (parts[0] === 'extensions' && parts[1] && parts[2]) units.add(`extension/${parts[1]}/${parts[2]}`);
    else if (parts[0] === 'projects' && parts[1]) units.add(`project/${parts[1]}`);
    else units.add(p);
  }
  return [...units].sort();
}

export function runStatus(opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    return {
      text: [
        `Workspace is not initialized at ${cfg.repoPath}.`,
        'Next: run `agent-sync init [git-remote-url]` to create or clone your sync workspace.',
      ].join('\n'),
      initialized: false,
    };
  }

  const branch = currentBranch(cfg.repoPath);
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(cfg.repoPath, remoteName);
  let fetchError = null;
  if (remoteUrl && !opts.noFetch) {
    try {
      fetchRemote(cfg.repoPath, remoteName);
    } catch (error) {
      fetchError = error.message;
    }
  }

  const merging = mergeInProgress(cfg.repoPath);
  const conflicts = merging ? conflictFiles(cfg.repoPath) : [];
  const localDirty = dirtyPaths(cfg.repoPath);
  const localUnits = groupPathsByUnit(localDirty);
  const syncCounts = remoteUrl ? aheadBehind(cfg.repoPath, remoteName, branch) : { ahead: 0, behind: 0, hasRemoteBranch: false };
  const remoteDiffFiles = remoteUrl && syncCounts.hasRemoteBranch && syncCounts.behind > 0
    ? changedFilesBetween(cfg.repoPath, 'HEAD', `${remoteName}/${branch}`).map(f => f.path)
    : [];
  const remoteUnits = groupPathsByUnit(remoteDiffFiles);
  const divergedUnits = localUnits.filter(u => remoteUnits.includes(u));

  const ledger = loadApplied();
  const skills = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets);
  const hosts = activeHosts(cfg, opts.host || null);
  const hostReports = {};
  for (const host of hosts) {
    hostReports[host] = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger);
  }
  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger);

  const lines = [
    `Workspace: ${cfg.repoPath}`,
    `Branch: ${branch} · Remote (${remoteName}): ${remoteUrl ?? '(none)'}`,
  ];
  if (fetchError) {
    lines.push(`Warning: could not fetch remote (${fetchError})`);
  }

  lines.push('', 'Git sync:');
  if (merging) {
    lines.push(`  Merge in progress · ${conflicts.length} unresolved conflict(s): ${conflicts.join(', ') || '(none)'}`);
  } else {
    const syncState = !remoteUrl
      ? (localDirty.length ? 'local-only changes' : 'local-only clean')
      : !remoteRefExists(cfg.repoPath, remoteName, branch)
        ? 'remote branch not pushed yet'
        : syncCounts.ahead > 0 && syncCounts.behind > 0
          ? `diverged (ahead ${syncCounts.ahead}, behind ${syncCounts.behind})`
          : syncCounts.behind > 0
            ? `behind remote by ${syncCounts.behind} commit(s)`
            : syncCounts.ahead > 0
              ? `ahead of remote by ${syncCounts.ahead} commit(s)`
              : localDirty.length
                ? 'local uncommitted changes'
                : 'up to date';
    lines.push(`  State: ${syncState}`);
    if (localUnits.length) lines.push(`  Local changes (${localUnits.length}): ${localUnits.join(', ')}`);
    if (remoteUnits.length) lines.push(`  Remote updates (${remoteUnits.length}): ${remoteUnits.join(', ')}`);
    if (divergedUnits.length) lines.push(`  Potential conflicts (${divergedUnits.length}): ${divergedUnits.join(', ')}`);
  }

  lines.push('', 'Local projection:');
  const countBy = (arr, key) => arr.filter(i => i.status === key).length;
  const skillSummary = [
    `${countBy(skills, 'synced')} synced`,
    countBy(skills, 'needs-link') ? `${countBy(skills, 'needs-link')} to link` : null,
    countBy(skills, 'updated') ? `${countBy(skills, 'updated')} updated` : null,
    countBy(skills, 'adoptable') ? `${countBy(skills, 'adoptable')} adoptable` : null,
    countBy(skills, 'legacy-managed') ? `${countBy(skills, 'legacy-managed')} legacy-v1` : null,
    countBy(skills, 'stale-removed') ? `${countBy(skills, 'stale-removed')} to unlink` : null,
    countBy(skills, 'unmanaged-conflict') ? `${countBy(skills, 'unmanaged-conflict')} unmanaged conflict` : null,
  ].filter(Boolean).join(', ');
  lines.push(`  Skills (${skills.filter(s => s.status !== 'ledger-orphan').length} across ${cfg.skillTargets.length} target dir(s)): ${skillSummary || 'none'}`);

  if (!hosts.length) {
    lines.push('  Hosts: none detected on PATH (omp, pi, dsh, codex)');
  } else {
    for (const host of hosts) {
      const items = hostReports[host].filter(i => i.status !== 'ledger-orphan');
      if (!items.length) {
        lines.push(`  ${host}: 0 extensions`);
        continue;
      }
      const details = items.map(i => `${i.id}(${i.status})`).join(', ');
      lines.push(`  ${host}: ${details}`);
    }
  }

  for (const pr of projectReports) {
    if (pr.missingInRepo) {
      lines.push(`  project/${pr.name}: missing in repo (bound -> ${pr.localDir})`);
    } else if (pr.missingLocalDir) {
      lines.push(`  project/${pr.name}: local dir missing (${pr.localDir})`);
    } else {
      const synced = pr.items.filter(i => i.status === 'synced').length;
      const pending = pr.items.filter(i => i.status !== 'synced');
      const summary = pending.length
        ? `${synced} synced, ${pending.length} pending (${[...new Set(pending.map(i => i.status))].join(', ')})`
        : `${synced} synced`;
      lines.push(`  project/${pr.name} (${pr.localDir}): ${summary}`);
    }
  }

  const projectNeedsApply = projectReports.some(pr => pr.items.some(i => ['needs-copy', 'needs-update', 'stale-removed'].includes(i.status)));
  const projectNeedsAdopt = projectReports.some(pr => pr.items.some(i => ['adoptable', 'adoptable-symlink', 'legacy-dir-symlink'].includes(i.status)));

  lines.push('');
  if (merging) {
    lines.push('Next: run `agent-sync sync --continue` to resolve conflicts, or `agent-sync sync --abort` to cancel.');
  } else if (localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0) {
    lines.push('Next: run `agent-sync sync` to pull, merge, push, and apply changes.');
  } else if (skills.some(s => ['needs-link', 'stale-removed'].includes(s.status)) ||
      Object.values(hostReports).some(list => list.some(i => ['needs-install', 'needs-relink', 'needs-refresh', 'stale-removed'].includes(i.status))) ||
      projectNeedsApply) {
    lines.push('Next: run `agent-sync apply` to project skills, extensions, and bound projects.');
  } else if (skills.some(s => s.status === 'adoptable') || projectNeedsAdopt) {
    lines.push('Next: run `agent-sync apply --adopt` to link identical local files/directories to the repo.');
  } else if (skills.some(s => s.status === 'legacy-managed')) {
    lines.push('Next: run `agent-sync apply --migrate-legacy` to switch v1 skill symlinks to this Git workspace.');
  } else {
    lines.push('Everything is synced and projected.');
  }

  return {
    text: lines.join('\n'),
    initialized: true,
    merging,
    conflicts,
    localUnits,
    remoteUnits,
    divergedUnits,
    syncCounts,
    skills,
    hostReports,
  };
}
