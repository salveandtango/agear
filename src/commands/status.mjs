import { join, resolve, sep } from 'node:path';
import { adoptionLabel, planAdoption } from '../core/adopt.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { collectConflicts } from '../core/conflicts.mjs';
import { deletionLabel, planLocalDeletions } from '../core/deletions.mjs';
import { createSecretStore, inspectDanglingProfileSkills, loadAllEnvProfiles } from '../core/env.mjs';
import { EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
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
  redactGitCredentials,
  remoteRefExists,
  statusPorcelain,
} from '../core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { aiPromptLine, callout, formatSampleList, icon, kv, section, stripControlChars, style } from '../core/ui.mjs';
import { getKnownUpstreamUpdates, refreshUpstreamUpdateCache } from '../core/upstream.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { safeRealpath } from '../hosts/common.mjs';
import { auditBoundProjects, inspectProjects } from '../hosts/projects.mjs';
import { auditLocalSkills, inspectSkills, uniqueUntrackedSkills } from '../hosts/skills.mjs';

function detectCurrentProject(cfg, projectReports, projectAudit, cwd = process.cwd()) {
  const bindings = cfg.projects ?? {};
  const resolvedCwd = safeRealpath(cwd) ?? resolve(cwd);
  let best = null;
  for (const [name, localDir] of Object.entries(bindings)) {
    const resolvedRoot = safeRealpath(localDir) ?? resolve(localDir);
    if (resolvedCwd === resolvedRoot || resolvedCwd.startsWith(resolvedRoot + sep)) {
      if (!best || resolvedRoot.length > best.rootLen) {
        best = { name, localDir: resolvedRoot, rootLen: resolvedRoot.length };
      }
    }
  }
  if (!best) return null;
  const report = projectReports.find(r => r.name === best.name);
  const audit = projectAudit.byProject?.[best.name];
  const items = report?.items ?? [];
  return {
    name: best.name,
    localDir: best.localDir,
    syncedCount: items.filter(i => i.status === 'synced').length,
    localModified: items.filter(i => i.status === 'local-modified').map(i => `${i.kind}/${i.id}`),
    pending: items.filter(i => ['needs-copy', 'needs-update', 'stale-removed'].includes(i.status)).map(i => `${i.kind}/${i.id}`),
    conflicts: items.filter(i => i.status === 'unmanaged-conflict').map(i => `${i.kind}/${i.id}`),
    untrackedSkills: (audit?.untrackedSkills ?? []).map(s => s.id),
    invalidEntries: (audit?.invalidEntries ?? []).map(e => ({ name: e.name, reason: e.reason })),
  };
}

export function pathToUnit(p) {
  const parts = String(p ?? '').split('/');
  if (parts[0] === 'skills' && parts[1]) return `skill/${parts[1]}`;
  if (parts[0] === 'extensions' && parts[1] && parts[2]) return `extension/${parts[1]}/${parts[2]}`;
  if (parts[0] === 'projects' && parts[1]) return `project/${parts[1]}`;
  return String(p ?? '');
}

export function groupPathsByUnit(paths) {
  const units = new Set();
  for (const p of paths) {
    units.add(pathToUnit(p));
  }
  return [...units].sort();
}

/**
 * Group uncommitted repo changes by logical unit and classify each unit's Git status
 * (staged / staged+mod / modified / untracked / conflict) for clear TUI & CLI display.
 */
export function inspectLocalChangeUnits(repoPath) {
  const st = statusPorcelain(repoPath);
  const byUnit = new Map();
  const touch = (filePath, kind) => {
    const unit = pathToUnit(filePath);
    if (!byUnit.has(unit)) {
      byUnit.set(unit, {
        unit,
        staged: false,
        unstaged: false,
        untracked: false,
        unmerged: false,
        files: new Set(),
      });
    }
    const rec = byUnit.get(unit);
    rec[kind] = true;
    rec.files.add(filePath);
  };

  for (const entry of st.staged) touch(entry.path, 'staged');
  for (const entry of st.unstaged) touch(entry.path, 'unstaged');
  for (const filePath of st.untracked) touch(filePath, 'untracked');
  for (const filePath of st.unmerged) touch(filePath, 'unmerged');

  return [...byUnit.values()]
    .sort((a, b) => (a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0))
    .map(rec => {
      let status;
      let tone;
      if (rec.unmerged) {
        status = 'conflict';
        tone = 'err';
      } else if (rec.staged && (rec.unstaged || rec.untracked)) {
        status = 'staged+mod';
        tone = 'warn';
      } else if (rec.staged) {
        status = 'staged';
        tone = 'ok';
      } else if (rec.untracked && !rec.unstaged) {
        status = 'untracked';
        tone = 'warn';
      } else {
        status = 'modified';
        tone = 'warn';
      }
      return {
        unit: rec.unit,
        status,
        tone,
        staged: rec.staged,
        unstaged: rec.unstaged,
        untracked: rec.untracked,
        unmerged: rec.unmerged,
        files: [...rec.files].sort(),
      };
    });
}
export async function runStatus(opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    if (opts.json) {
      const payload = jsonEnvelope(
        { initialized: false, repoPath: cfg.repoPath },
        {
          ok: false,
          code: 'NOT_INITIALIZED',
          nextActions: [{ command: 'agear init <git-remote-url>', reason: 'Clone or initialize sync workspace' }],
        },
      );
      return {
        text: JSON.stringify(payload, null, 2),
        initialized: false,
        exitCode: EXIT_CODES.NOT_INITIALIZED,
      };
    }
    return {
      text: [
        `${icon.warn()} ${style.boldYellow(`Workspace is not initialized at ${cfg.repoPath}.`)}`,
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear init <git-remote-url>')} to clone or create your sync workspace.`,
        ], 'info'),
      ].join('\n'),
      initialized: false,
      exitCode: EXIT_CODES.NOT_INITIALIZED,
    };
  }

  const branch = currentBranch(cfg.repoPath);
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(cfg.repoPath, remoteName, { env: opts.env });
  const safeRemoteUrl = remoteUrl ? redactGitCredentials(remoteUrl) : null;
  let fetchError = null;
  if (remoteUrl && !opts.noFetch) {
    try {
      fetchRemote(cfg.repoPath, remoteName, { env: opts.env, checkGhAuth: opts.checkGhAuth });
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
  const audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets, { ignoredSkills: cfg.ignoredSkills, recordedSkills: ledger.skills });
  const adoptPlan = planAdoption(cfg.repoPath, cfg, { ledger });
  const adoptItems = [...adoptPlan.global, ...adoptPlan.projects];
  const deletionPlan = planLocalDeletions(cfg.repoPath, cfg, ledger);
  const deletedItems = [...deletionPlan.global, ...deletionPlan.projects];
  const upstreamUpdates = opts.noFetch
    ? getKnownUpstreamUpdates(cfg.repoPath)
    : await refreshUpstreamUpdateCache(cfg.repoPath, { env: opts.env });
  const hosts = activeHosts(cfg, opts.host || null);
  const hostReports = {};
  for (const host of hosts) {
    hostReports[host] = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger);
  }
  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger);
  const projectAudit = auditBoundProjects(cfg.repoPath, cfg);
  const onboarding = inspectOnboarding(cfg, cfg.repoPath, {
    env: opts.env,
    secretsFile: opts.secretsFile,
    checkGhAuth: opts.checkGhAuth,
    stderr: opts.stderr,
    platform: opts.platform,
  });
  const onboardingLines = formatOnboardingNotices(onboarding);

  const envProfiles = loadAllEnvProfiles(cfg.repoPath);
  const danglingSkills = inspectDanglingProfileSkills(cfg.repoPath, envProfiles);
  const secretStore = createSecretStore({
    secretsFile: opts.secretsFile,
    stderr: opts.stderr,
    platform: opts.platform,
    warnOnLoad: false,
  });
  const secretPermissions = secretStore.inspectPermissions();
  if (secretPermissions.tooPermissive && secretPermissions.warning && envProfiles.size === 0) {
    (opts.stderr ?? process.stderr)?.write?.(`${secretPermissions.warning}\n`);
  }
  const currentProject = detectCurrentProject(cfg, projectReports, projectAudit, opts.cwd || process.cwd());

  const lines = [
    `${kv('Workspace:', style.path(cfg.repoPath))}`,
    `${kv('Branch:', style.bold(branch))} ${style.dim('·')} ${kv(`Remote (${remoteName}):`, safeRemoteUrl ? style.cyan(safeRemoteUrl) : style.yellow('(none)'))}`,
  ];
  if (currentProject) {
    const cpParts = [
      `${currentProject.syncedCount} synced`,
      currentProject.localModified.length ? `${currentProject.localModified.length} local-modified` : null,
      currentProject.untrackedSkills.length ? `${currentProject.untrackedSkills.length} untracked` : null,
      currentProject.conflicts.length ? `${currentProject.conflicts.length} conflict` : null,
    ].filter(Boolean).join(', ');
    lines.push(`${kv('Current project:', `${style.bold(currentProject.name)} ${style.dim(`(${cpParts})`)}`)}`);
  }
  if (fetchError) {
    lines.push(`${icon.warn()} ${style.yellow(`Warning: could not fetch remote (${fetchError})`)}`);
  }
  if (secretPermissions.tooPermissive && secretPermissions.warning) {
    lines.push(`${icon.warn()} ${style.yellow(secretPermissions.warning)}`);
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
    if (localUnits.length) lines.push(`  ${kv(`Local changes (${localUnits.length}):`, style.cyan(localUnits.map(u => stripControlChars(u)).join(', ')))}`);
    if (remoteUnits.length) lines.push(`  ${kv(`Remote updates (${remoteUnits.length}):`, style.yellow(remoteUnits.map(u => stripControlChars(u)).join(', ')))}`);
    if (divergedUnits.length) lines.push(`  ${kv(`Potential conflicts (${divergedUnits.length}):`, style.boldRed(divergedUnits.map(u => stripControlChars(u)).join(', ')))}`);
  }

  lines.push('', section('Local projection:'));
  const countBy = (arr, key) => arr.filter(i => i.status === key).length;
  const managedCopyCount = skills.filter(s => s.managedMode === 'copy' && ['synced', 'updated', 'needs-copy-update'].includes(s.status)).length;
  const skillSummary = [
    style.ok(`${countBy(skills, 'synced')} synced`),
    managedCopyCount ? style.cyan(`${managedCopyCount} managed copy`) : null,
    countBy(skills, 'needs-link') ? style.cyan(`${countBy(skills, 'needs-link')} to link`) : null,
    countBy(skills, 'needs-copy-update') ? style.cyan(`${countBy(skills, 'needs-copy-update')} to refresh`) : null,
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
        const sample = formatSampleList(
          pending,
          5,
          i => `${style.bold(`${i.kind}/${i.id}`)} ${style.dim(`(${i.status})`)}`,
          { dimMore: true },
        );
        lines.push(`    ${icon.arrow()} ${sample}`);
      }
      const projAud = projectAudit.byProject[pr.name];
      if (projAud && !projAud.missingLocalDir) {
        if (projAud.untrackedSkills.length) {
          const sample = formatSampleList(projAud.untrackedSkills, 5, s => style.bold(s.id), {
            separator: style.dim(', '),
            dimMore: true,
          });
          lines.push(`    ${icon.warn()} ${style.yellow(`Untracked local skills (${projAud.untrackedSkills.length}):`)} ${sample} ${style.dim('— adopted by')} ${style.cmd('agear sync')} ${style.dim('(or')} ${style.cmd(`agear ignore project/${pr.name}/<id>`)}${style.dim(')')}`);
        }
        if (projAud.invalidEntries.length) {
          const sample = formatSampleList(
            projAud.invalidEntries,
            4,
            e => `${style.bold(e.name)} ${style.dim(`(${e.reason})`)}`,
            { dimMore: true },
          );
          lines.push(`    ${icon.warn()} ${style.yellow(`Messy project entries (${projAud.invalidEntries.length}):`)} ${sample}`);
        }
      }
    }
  }

  const uniqueUntracked = uniqueUntrackedSkills(audit.untrackedSkills);
  if (uniqueUntracked.length || audit.invalidEntries.length) {
    lines.push('', section('Local skills audit:'));
    if (uniqueUntracked.length) {
      const sample = formatSampleList(uniqueUntracked, 5, s => style.bold(s.id), {
        separator: style.dim(', '),
        dimMore: true,
      });
      lines.push(`  ${icon.warn()} ${style.yellow(`Untracked local skills (${uniqueUntracked.length}):`)} ${sample}`);
      lines.push(`    ${style.dim('The next')} ${style.cmd('agear sync')} ${style.dim('adopts them automatically; keep one out with')} ${style.cmd('agear ignore <id>')}`);
    }
    if (audit.invalidEntries.length) {
      const sample = formatSampleList(
        audit.invalidEntries,
        5,
        e => `${style.bold(e.name)} ${style.dim(`(${e.reason})`)}`,
        { dimMore: true },
      );
      lines.push(`  ${icon.warn()} ${style.yellow(`Non-skill / messy entries (${audit.invalidEntries.length}):`)} ${sample}`);
      lines.push(`    ${style.dim('Clean up or ensure each skill folder has a SKILL.md inside')} ${style.path(join(cfg.repoPath, 'skills'))}`);
    }
  }

  if (adoptItems.length || adoptPlan.conflicts.length || adoptPlan.skipped.length) {
    lines.push('', section('Next sync will adopt:'));
    if (adoptItems.length) {
      const sample = formatSampleList(adoptItems, 8, i => style.bold(adoptionLabel(i)), { separator: style.dim(', '), dimMore: true });
      lines.push(`  ${icon.arrow()} ${style.cyan(`${adoptItems.length} new skill(s):`)} ${sample}`);
    }
    if (adoptPlan.conflicts.length) {
      const sample = formatSampleList(adoptPlan.conflicts, 4, c => style.bold(adoptionLabel(c)), { separator: style.dim(', '), dimMore: true });
      lines.push(`  ${icon.warn()} ${style.yellow(`Not adopted — local copies differ (${adoptPlan.conflicts.length}):`)} ${sample}`);
    }
    if (adoptPlan.skipped.length) {
      const sample = formatSampleList(adoptPlan.skipped, 4, c => `${style.bold(adoptionLabel(c))} ${style.dim(`(${c.reason})`)}`, { separator: style.dim(', '), dimMore: true });
      lines.push(`  ${icon.warn()} ${style.yellow(`Not adopted (${adoptPlan.skipped.length}):`)} ${sample}`);
    }
    if (adoptPlan.ignored.length) {
      lines.push(`  ${style.dim(`${adoptPlan.ignored.length} ignored on this machine (agear ignore --list).`)}`);
    }
  }

  if (deletedItems.length) {
    lines.push('', section('Locally deleted (pending confirmation):'));
    const sample = formatSampleList(deletedItems, 8, i => style.bold(deletionLabel(i)), { separator: style.dim(', '), dimMore: true });
    lines.push(`  ${icon.warn()} ${style.yellow(`${deletedItems.length} managed skill(s) deleted locally:`)} ${sample}`);
    lines.push(`    ${style.dim('Confirm removal with')} ${style.cmd('agear sync --delete-removed')} ${style.dim('or restore with')} ${style.cmd('agear sync --restore-removed')}`);
  }
  if (upstreamUpdates.length) {
    lines.push('', section('Upstream updates available:'));
    const sample = formatSampleList(upstreamUpdates, 8, u => `${style.bold(stripControlChars(u.id))} ${style.dim(`(${stripControlChars(u.from)} -> ${stripControlChars(u.to)})`)}`, { separator: style.dim(', '), dimMore: true });
    lines.push(`  ${icon.info()} ${style.cyan(`${upstreamUpdates.length} skill(s) have upstream updates:`)} ${sample}`);
    lines.push(`    ${style.dim('Pull and sync in one step with')} ${style.cmd('agear sync --with-updates')} ${style.dim('or')} ${style.cmd('agear update')}`);
  }

  if (onboardingLines.length) {
    lines.push('', section('Onboarding radar:'), ...onboardingLines.map(l => `  ${l}`));
  }

  if (danglingSkills.length) {
    lines.push('', section(`Dangling env-profiles references (${danglingSkills.length}):`));
    for (const d of danglingSkills) {
      const cand = d.candidates?.length
        ? ` ${style.dim('-> did you mean:')} ${style.cyan(d.candidates.map(c => stripControlChars(c)).join(', '))}`
        : '';
      lines.push(`  ${icon.warn()} ${style.bold(stripControlChars(d.profile))} ${style.dim(`[${stripControlChars(d.scope)}]`)} references missing skill ${style.yellow(stripControlChars(d.skill_id))}${cand}`);
    }
  }

  const projectNeedsApply = projectReports.some(pr => pr.items.some(i => ['needs-copy', 'needs-update', 'stale-removed'].includes(i.status)));
  const projectNeedsAdopt = projectReports.some(pr => pr.items.some(i => ['adoptable', 'adoptable-symlink', 'legacy-dir-symlink'].includes(i.status)));
  const projectHasLocalEdits = projectReports.some(pr => pr.items.some(i => i.status === 'local-modified'));
  const projectHasConflict = projectReports.some(pr => pr.items.some(i => i.status === 'unmanaged-conflict' || i.status === 'symlink-escape'));
  const skillHasConflict = skills.some(s => s.status === 'unmanaged-conflict');
  const hasConflicts = merging || skillHasConflict || projectHasConflict;

  lines.push('');
  if (merging) {
    lines.push(callout('Next', [
      `${style.bold('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('then')} ${style.cmd('agear sync')} ${style.dim('(or')} ${style.cmd('agear sync --abort')} ${style.dim('to cancel)')}`,
      aiPromptLine('Run agear resolve -j, merge the conflicting changes, then run agear sync -j.'),
    ], 'warn'));
  } else if (skillHasConflict || projectHasConflict) {
    lines.push(callout('Next — resolve unmanaged conflict(s)', [
      `${style.bold('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('or')} ${style.cmd('agear resolve <id> local | repo | <file>')} ${style.dim('(preview:')} ${style.cmd('agear apply --dry-run')}${style.dim(')')}`,
      aiPromptLine('Run agear resolve -j, merge the conflicting local and repo items, then run agear apply -j.'),
    ], 'warn'));
  } else if (deletedItems.length) {
    lines.push(callout('Next — confirm locally deleted skill(s)', [
      `${style.bold('Manual:')}  ${style.cmd('agear sync --delete-removed')}   ${style.dim(`Remove ${deletedItems.length} skill(s) from repo and other machines`)}`,
      `         ${style.cmd('agear sync --restore-removed')}  ${style.dim('Keep in repo and restore local links/copies')}`,
      aiPromptLine('Run agear status --no-fetch -j, review locallyDeleted with me, then run agear sync --delete-removed -j or --restore-removed -j.'),
    ], 'warn'));
  } else if (localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0 || projectHasLocalEdits) {
    const msg = projectHasLocalEdits
      ? `Run ${style.cmd('agear sync')} to harvest local project edits, pull/merge, push, and apply changes.`
      : `Run ${style.cmd('agear sync')} to pull, merge, push, and apply changes.`;
    lines.push(callout('Next', [msg, ...(adoptItems.length ? [`It will also adopt ${adoptItems.length} new skill(s).`] : [])], 'info'));
  } else if (skills.some(s => ['needs-link', 'needs-copy-update', 'stale-removed'].includes(s.status)) ||
      Object.values(hostReports).some(list => list.some(i => ['needs-install', 'needs-relink', 'needs-refresh', 'stale-removed'].includes(i.status))) ||
      projectNeedsApply) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to project skills, extensions, and bound projects.`], 'info'));
  } else if (skills.some(s => s.status === 'adoptable') || projectNeedsAdopt) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply --adopt')} to link identical local files/directories to the repo.`], 'info'));
  } else if (skills.some(s => s.status === 'legacy-managed')) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to switch v1 skill symlinks to this Git workspace.`], 'info'));
  } else if (adoptItems.length) {
    lines.push(callout('Next', [
      `Sync to adopt ${adoptItems.length} new skill(s): run ${style.cmd('agear sync')}. Keep any out with ${style.cmd('agear ignore <id>')}.`,
    ], 'info'));
  } else if (adoptPlan.conflicts.length) {
    lines.push(callout('Next', [
      `${style.bold('Manual:')}  Make the differing local copies identical (or delete one), or hide with ${style.cmd('agear ignore <id>')}, then run ${style.cmd('agear sync')}.`,
      aiPromptLine('Run agear status --no-fetch -j, merge adopt_conflicts so local copies match, then run agear sync -j.'),
    ], 'warn'));
  } else if (danglingSkills.length || secretPermissions.tooPermissive) {
    lines.push(callout('Next', ['Review the warnings above (dangling skill refs or secrets.env permissions).'], 'warn'));
  } else {
    lines.push(`${icon.ok()} ${style.boldGreen('Everything is synced and projected.')}`);
  }

  const exitCode = hasConflicts ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK;

  if (opts.json) {
    const detailedConflicts = hasConflicts
      ? collectConflicts(cfg, ledger).map(c => ({
          id: c.id,
          kind: c.kind,
          ...(c.file ? { file: c.file } : {}),
          ...(c.project ? { project: c.project } : {}),
          ...(c.itemId ? { itemId: c.itemId } : {}),
          repoPath: c.repoPath,
          localPaths: c.localPaths,
          hasMarkers: Boolean(c.hasMarkers),
        }))
      : [];
    const warnings = [
      ...(fetchError ? [`Could not fetch remote: ${fetchError}`] : []),
      ...(secretPermissions.warning ? [secretPermissions.warning] : []),
    ];
    const nextActions = [];
    if (hasConflicts) {
      nextActions.push({ command: 'agear resolve', reason: 'Inspect or resolve active conflicts' });
    } else if (deletedItems.length) {
      nextActions.push(
        { command: 'agear sync --delete-removed', reason: `Remove ${deletedItems.length} locally deleted skill(s) from repo` },
        { command: 'agear sync --restore-removed', reason: `Restore ${deletedItems.length} locally deleted skill(s)` },
      );
    } else if (localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0 || projectHasLocalEdits || adoptItems.length) {
      nextActions.push({
        command: 'agear sync',
        reason: adoptItems.length && !(localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0 || projectHasLocalEdits)
          ? `Adopt ${adoptItems.length} new skill(s)`
          : 'Sync local and remote changes',
      });
    } else if (projectNeedsApply || skills.some(s => ['needs-link', 'needs-copy-update', 'stale-removed'].includes(s.status))) {
      nextActions.push({ command: 'agear apply', reason: 'Project repo assets locally' });
    }
    const jsonPayload = jsonEnvelope(
      {
        initialized: true,
        repoPath: cfg.repoPath,
        branch,
        remote: remoteName,
        remoteUrl: safeRemoteUrl ?? null,
        merging,
        conflicts: detailedConflicts,
        localUnits,
        remoteUnits,
        divergedUnits,
        locallyDeleted: deletedItems.map(i => ({
          scope: i.scope,
          id: i.id,
          ...(i.project ? { project: i.project } : {}),
          label: deletionLabel(i),
          repoRel: i.repoRel,
          deletedFrom: i.deletedFrom,
        })),
        upstreamUpdates,
        syncCounts,
        current_project: currentProject,
        permissions_warning: secretPermissions.warning,
        dangling_skills: danglingSkills,
        will_adopt: adoptItems.map(i => ({
          scope: i.scope,
          ...(i.project ? { project: i.project } : {}),
          id: i.id,
          source: i.sourcePath,
          repoPath: i.repoRel,
        })),
        adopt_conflicts: adoptPlan.conflicts,
        adopt_skipped: adoptPlan.skipped,
        ignored_skills: cfg.ignoredSkills ?? [],
        skills: skills.filter(s => s.status !== 'ledger-orphan').map(s => ({ id: s.id, status: s.status, linkPath: s.linkPath })),
        hosts: Object.fromEntries(hosts.map(h => [
          h,
          hostReports[h].filter(i => i.status !== 'ledger-orphan').map(i => ({ id: i.id, status: i.status })),
        ])),
        projects: projectReports.map(pr => ({
          name: pr.name,
          localDir: pr.localDir,
          missingInRepo: Boolean(pr.missingInRepo),
          missingLocalDir: Boolean(pr.missingLocalDir),
          items: (pr.items ?? []).map(i => ({ kind: i.kind, id: i.id, status: i.status })),
        })),
        missingEnvProfiles: onboarding.missingEnvProfiles.map(m => ({
          profile: m.profile,
          scope: m.scope,
          skills: m.skills,
          missingRequired: m.missingRequired,
          owner_guidance: m.owner_guidance,
        })),
      },
      {
        ok: !hasConflicts,
        code: hasConflicts ? 'CONFLICTS_FOUND' : 'OK',
        warnings,
        nextActions,
      },
    );
    return {
      text: JSON.stringify(jsonPayload, null, 2),
      initialized: true,
      merging,
      conflicts,
      localUnits,
      remoteUnits,
      divergedUnits,
      syncCounts,
      currentProject,
      danglingSkills,
      skills,
      hostReports,
      projectReports,
      projectAudit,
      audit,
      adoptPlan,
      onboarding,
      exitCode,
    };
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
    currentProject,
    danglingSkills,
    skills,
    hostReports,
    projectReports,
    projectAudit,
    audit,
    onboarding,
    exitCode,
  };
}
