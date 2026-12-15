import { join } from 'node:path';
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
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { callout, icon, kv, section, style } from '../core/ui.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { inspectProjects } from '../hosts/projects.mjs';
import { auditLocalSkills, inspectSkills } from '../hosts/skills.mjs';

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
        `${icon.warn()} ${style.boldYellow(`Workspace is not initialized at ${cfg.repoPath}.`)}`,
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear init <git-remote-url>')} to clone or create your sync workspace.`,
        ], 'info'),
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
  const audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets);
  const hosts = activeHosts(cfg, opts.host || null);
  const hostReports = {};
  for (const host of hosts) {
    hostReports[host] = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger);
  }
  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger);
  const onboarding = inspectOnboarding(cfg, cfg.repoPath, { env: opts.env, secretsFile: opts.secretsFile });
  const onboardingLines = formatOnboardingNotices(onboarding);

  const lines = [
    `${kv('Workspace:', style.path(cfg.repoPath))}`,
    `${kv('Branch:', style.bold(branch))} ${style.dim('·')} ${kv(`Remote (${remoteName}):`, remoteUrl ? style.cyan(remoteUrl) : style.yellow('(none)'))}`,
  ];
  if (fetchError) {
    lines.push(`${icon.warn()} ${style.yellow(`Warning: could not fetch remote (${fetchError})`)}`);
  }

  lines.push('', section('Git sync:'));
  if (merging) {
    lines.push(`  ${icon.warn()} ${style.boldRed(`Merge in progress · ${conflicts.length} unresolved conflict(s):`)} ${conflicts.join(', ') || '(none)'}`);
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
    const coloredState = syncState === 'up to date' || syncState === 'local-only clean'
      ? style.ok(syncState)
      : syncState.startsWith('diverged')
        ? style.boldRed(syncState)
        : style.yellow(syncState);
    lines.push(`  ${kv('State:', coloredState)}`);
    if (localUnits.length) lines.push(`  ${kv(`Local changes (${localUnits.length}):`, style.cyan(localUnits.join(', ')))}`);
    if (remoteUnits.length) lines.push(`  ${kv(`Remote updates (${remoteUnits.length}):`, style.yellow(remoteUnits.join(', ')))}`);
    if (divergedUnits.length) lines.push(`  ${kv(`Potential conflicts (${divergedUnits.length}):`, style.boldRed(divergedUnits.join(', ')))}`);
  }

  lines.push('', section('Local projection:'));
  const countBy = (arr, key) => arr.filter(i => i.status === key).length;
  const skillSummary = [
    style.ok(`${countBy(skills, 'synced')} synced`),
    countBy(skills, 'needs-link') ? style.cyan(`${countBy(skills, 'needs-link')} to link`) : null,
    countBy(skills, 'updated') ? style.cyan(`${countBy(skills, 'updated')} updated`) : null,
    countBy(skills, 'adoptable') ? style.yellow(`${countBy(skills, 'adoptable')} adoptable`) : null,
    countBy(skills, 'legacy-managed') ? style.yellow(`${countBy(skills, 'legacy-managed')} legacy-v1`) : null,
    countBy(skills, 'stale-removed') ? style.magenta(`${countBy(skills, 'stale-removed')} to unlink`) : null,
    countBy(skills, 'unmanaged-conflict') ? style.boldRed(`${countBy(skills, 'unmanaged-conflict')} unmanaged conflict`) : null,
  ].filter(Boolean).join(style.dim(', '));
  lines.push(`  ${kv(`Skills (${skills.filter(s => s.status !== 'ledger-orphan').length} across ${cfg.skillTargets.length} target dir(s)):`, skillSummary || style.dim('none'))}`);

  if (!hosts.length) {
    lines.push(`  ${kv('Hosts:', style.dim('none detected on PATH (omp, pi, dsh, codex, opencode)'))}`);
  } else {
    for (const host of hosts) {
      const items = hostReports[host].filter(i => i.status !== 'ledger-orphan');
      if (!items.length) {
        lines.push(`  ${kv(`${host}:`, style.dim('0 extensions'))}`);
        continue;
      }
      const details = items.map(i => {
        const st = i.status === 'synced' ? style.ok(i.status) : style.yellow(i.status);
        return `${style.bold(i.id)}(${st})`;
      }).join(style.dim(', '));
      lines.push(`  ${kv(`${host}:`, details)}`);
    }
  }

  for (const pr of projectReports) {
    if (pr.missingInRepo) {
      lines.push(`  ${style.bold(`project/${pr.name}`)}: ${style.yellow(`missing in repo (bound -> ${pr.localDir})`)}`);
    } else if (pr.missingLocalDir) {
      lines.push(`  ${style.bold(`project/${pr.name}`)}: ${style.yellow(`local dir missing (${pr.localDir})`)}`);
    } else {
      const synced = pr.items.filter(i => i.status === 'synced').length;
      const pending = pr.items.filter(i => i.status !== 'synced');
      const summary = pending.length
        ? `${style.ok(`${synced} synced`)}, ${style.yellow(`${pending.length} pending (${[...new Set(pending.map(i => i.status))].join(', ')})`)}`
        : style.ok(`${synced} synced`);
      lines.push(`  ${style.bold(`project/${pr.name}`)} ${style.dim(`(${pr.localDir})`)}: ${summary}`);
      if (pending.length) {
        const sample = pending.slice(0, 5).map(i => `${style.bold(`${i.kind}/${i.id}`)} ${style.dim(`(${i.status})`)}`).join(', ');
        const more = pending.length > 5 ? style.dim(` (+${pending.length - 5} more)`) : '';
        lines.push(`    ${icon.arrow()} ${sample}${more}`);
      }
    }
  }

  if (audit.untrackedSkills.length || audit.invalidEntries.length) {
    lines.push('', section('Local skills audit:'));
    if (audit.untrackedSkills.length) {
      const sample = audit.untrackedSkills.slice(0, 5).map(s => style.bold(s.id)).join(style.dim(', '));
      const more = audit.untrackedSkills.length > 5 ? style.dim(` (+${audit.untrackedSkills.length - 5} more)`) : '';
      lines.push(`  ${icon.warn()} ${style.yellow(`Untracked local skills (${audit.untrackedSkills.length}):`)} ${sample}${more}`);
      lines.push(`    ${style.dim('Import all via')} ${style.cmd('agear import skills --link')}${style.dim(', or move selected folders into')} ${style.path(join(cfg.repoPath, 'skills'))}`);
    }
    if (audit.invalidEntries.length) {
      const sample = audit.invalidEntries.slice(0, 5).map(e => `${style.bold(e.name)} ${style.dim(`(${e.reason})`)}`).join(', ');
      const more = audit.invalidEntries.length > 5 ? style.dim(` (+${audit.invalidEntries.length - 5} more)`) : '';
      lines.push(`  ${icon.warn()} ${style.yellow(`Non-skill / messy entries (${audit.invalidEntries.length}):`)} ${sample}${more}`);
      lines.push(`    ${style.dim('Clean up or ensure each skill folder has a SKILL.md inside')} ${style.path(join(cfg.repoPath, 'skills'))}`);
    }
  }

  if (onboardingLines.length) {
    lines.push('', section('Onboarding radar:'), ...onboardingLines.map(l => `  ${l}`));
  }

  const projectNeedsApply = projectReports.some(pr => pr.items.some(i => ['needs-copy', 'needs-update', 'stale-removed'].includes(i.status)));
  const projectNeedsAdopt = projectReports.some(pr => pr.items.some(i => ['adoptable', 'adoptable-symlink', 'legacy-dir-symlink'].includes(i.status)));
  const projectHasLocalEdits = projectReports.some(pr => pr.items.some(i => i.status === 'local-modified'));
  const projectHasConflict = projectReports.some(pr => pr.items.some(i => i.status === 'unmanaged-conflict'));
  const skillHasConflict = skills.some(s => s.status === 'unmanaged-conflict');

  lines.push('');
  if (merging) {
    lines.push(callout('Next', [`Run ${style.cmd('agear sync --continue')} to resolve conflicts, or ${style.cmd('agear sync --abort')} to cancel.`], 'warn'));
  } else if (skillHasConflict || projectHasConflict) {
    lines.push(callout('Next — resolve unmanaged conflict(s)', [
      `${style.bold('1. Inspect the exact diff:')} ${style.cmd('agear apply --dry-run')}`,
      `${style.bold('2. Or copy this prompt to an AI assistant:')}`,
      `   ${style.cyan('Help me inspect and resolve these agear conflicts: run `agear apply --dry-run`, explain the diffs, and suggest whether to keep local, keep repo, or merge before making any changes.')}`,
    ], 'warn'));
  } else if (localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0 || projectHasLocalEdits) {
    const msg = projectHasLocalEdits
      ? `Run ${style.cmd('agear sync')} to harvest local project edits, pull/merge, push, and apply changes.`
      : `Run ${style.cmd('agear sync')} to pull, merge, push, and apply changes.`;
    lines.push(callout('Next', [msg], 'info'));
  } else if (skills.some(s => ['needs-link', 'stale-removed'].includes(s.status)) ||
      Object.values(hostReports).some(list => list.some(i => ['needs-install', 'needs-relink', 'needs-refresh', 'stale-removed'].includes(i.status))) ||
      projectNeedsApply) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to project skills, extensions, and bound projects.`], 'info'));
  } else if (skills.some(s => s.status === 'adoptable') || projectNeedsAdopt) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply --adopt')} to link identical local files/directories to the repo.`], 'info'));
  } else if (skills.some(s => s.status === 'legacy-managed')) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply --migrate-legacy')} to switch v1 skill symlinks to this Git workspace.`], 'info'));
  } else if (audit.untrackedSkills.length) {
    lines.push(callout('Next', [
      `Run ${style.cmd('agear import skills --link')} to bring untracked local skills into Git sync, or organize them in ${style.path(join(cfg.repoPath, 'skills'))}.`,
    ], 'info'));
  } else {
    lines.push(`${icon.ok()} ${style.boldGreen('Everything is synced and projected.')}`);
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
    projectReports,
    audit,
    onboarding,
  };
}
