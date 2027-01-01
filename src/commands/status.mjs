import { join, resolve, sep } from 'node:path';
import { adoptionLabel, planAdoption } from '../core/adopt.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { collectConflicts } from '../core/conflicts.mjs';
import { deletionLabel, planLocalDeletions } from '../core/deletions.mjs';
import { createSecretStore, inspectDanglingProfileSkills, loadAllEnvProfiles } from '../core/env.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import {
  aheadBehind,
  changedFilesBetween,
  checkGitInstalled,
  conflictFiles,
  createMemoizedGhAuthCheck,
  currentBranch,
  dirtyPaths,
  fetchRemoteAsync,
  getRemoteUrl,
  isGitRepo,
  mergeInProgress,
  redactGitCredentials,
  runWithGitCache,
  statusPorcelain,
} from '../core/git.mjs';
import { formatDanglingProfileNotices, formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { summarizeSkillsTokenFootprint } from '../core/skill-meta.mjs';
import {
  aiPromptLine,
  callout,
  createProgress,
  formatInlineOrBulletList,
  formatUpstreamUpdateList,
  getTerminalWidth,
  icon,
  kv,
  section,
  stripControlChars,
  style,
  visibleLength,
  wrapIndented,
  wrapTokenList,
} from '../core/ui.mjs';
import { getKnownUpstreamUpdates, refreshUpstreamUpdateCache } from '../core/upstream.mjs';
import {
  detectDuplicateWorkspaceSkills,
  detectShadowedGlobalSkills,
  formatDuplicateWorkspaceSkillsText,
  formatDuplicateWorkspaceSkillWarnings,
  formatShadowedGlobalSkillsLine,
} from '../core/workspace-skills.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { safeRealpath } from '../hosts/common.mjs';
import { inspectMcp } from '../hosts/mcp.mjs';
import { auditBoundProjects, discoverRepoProjects, inspectProjects } from '../hosts/projects.mjs';
import { auditLocalSkills, discoverRepoSkillsAsync, inspectSkillsAsync, uniqueUntrackedSkills } from '../hosts/skills.mjs';
import { detectReadOnlyManagedEdits } from './sync.mjs';

function formatCommaTokens(items, limit, formatItem) {
  const shown = items.slice(0, limit);
  const tokens = shown.map((item, idx) => `${formatItem(item)}${idx < shown.length - 1 ? style.dim(',') : ''}`);
  if (items.length > limit) {
    tokens.push(style.dim(`(+${items.length - limit} more)`));
  }
  return tokens;
}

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
  if (parts[0] === 'mcp' && parts[1]) return `mcp/${parts[1].replace(/\.json$/iu, '')}`;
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
  return runWithGitCache(() => runStatusInner(opts));
}

async function runStatusInner(opts = {}) {
  const cfg = loadConfig();
  const isReadOnly = cfg.syncMode === 'read-only';
  const width = getTerminalWidth({ columns: opts.columns });
  const hasPersonalRepo = isGitRepo(cfg.repoPath, { env: opts.env });
  const sourceEntries = Object.values(cfg.sources ?? {});
  const consumerMode = !hasPersonalRepo && sourceEntries.length > 0;
  if (consumerMode) {
    const sourcesSummary = sourceEntries.map(s => ({
      id: s.id,
      repo: s.repo,
      branch: s.branch,
      mode: s.mode,
      scope: s.scope,
      ...(s.project ? { project: s.project } : {}),
      ...(s.projectDir ? { projectDir: s.projectDir } : {}),
    }));
    if (opts.json) {
      const payload = jsonEnvelope({
        initialized: false,
        consumer_mode: true,
        repoPath: cfg.repoPath,
        sync_mode: cfg.syncMode,
        sources: sourcesSummary,
        duplicateWorkspaceSkills: [],
      });
      return {
        text: JSON.stringify(payload, null, 2),
        initialized: false,
        consumer_mode: true,
        sources: sourcesSummary,
        exitCode: EXIT_CODES.OK,
      };
    }
    const lines = [
      `${icon.ok()} ${style.white(`Consumer mode: ${sourceEntries.length} joined source(s) (no personal repo)`)}`,
      ...sourceEntries.map(s => {
        const tag = s.mode === 'read-write' ? '[ext · rw]' : '[ext · ro]';
        return `  ${icon.bullet()} ${style.white(s.id)} ${style.dim(`${tag} ${s.scope}${s.project ? `:${s.project}` : ''} → ${s.repo}`)}`;
      }),
    ];
    return {
      text: lines.join('\n'),
      initialized: false,
      consumer_mode: true,
      sources: sourcesSummary,
      exitCode: EXIT_CODES.OK,
    };
  }
  if (!hasPersonalRepo) {
    if (!checkGitInstalled(opts.env)) {
      throw new AgearError('git is required on PATH.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'GIT_NOT_INSTALLED',
      });
    }
    if (opts.json) {
      const payload = jsonEnvelope(
        {
          initialized: false,
          repoPath: cfg.repoPath,
          sync_mode: cfg.syncMode,
          duplicateWorkspaceSkills: [],
        },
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
        `${icon.warn()} ${style.yellow(`Workspace is not initialized at ${cfg.repoPath}.`)}`,
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear init <git-remote-url>')} to clone or create your sync workspace.`,
        ], 'info', { width }),
      ].join('\n'),
      initialized: false,
      exitCode: EXIT_CODES.NOT_INITIALIZED,
    };
  }

  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({
    stream: opts.stderr ?? process.stderr,
    enabled: opts.json ? false : opts.progressEnabled,
    onUpdate: opts.onProgress,
  });

  let branch;
  let remoteName;
  let remoteUrl;
  let safeRemoteUrl;
  let fetchError = null;
  let merging;
  let conflicts;
  let localDirty;
  let localUnits;
  let syncCounts;
  let remoteUnits;
  let divergedUnits;
  let ledger;
  let skills;
  let audit;
  let adoptPlan;
  let adoptItems;
  let deletionPlan;
  let deletedItems;
  let upstreamUpdates;
  let hosts;
  let hostReports;
  let projectReports;
  let projectAudit;
  let onboarding;
  let onboardingLines;
  let envProfiles;
  let danglingSkills;
  let secretPermissions;
  let currentProject;
  let duplicateWorkspaceSkills = [];
  let duplicateWarnings = [];
  let skillsTokenEstimate = null;
  let shadowedGlobalSkills = [];
  let readOnlyModifiedFiles = [];
  let mcpReport;

  try {
    branch = currentBranch(cfg.repoPath, { env: opts.env });
    remoteName = cfg.remote || 'origin';
    remoteUrl = getRemoteUrl(cfg.repoPath, remoteName, { env: opts.env });
    safeRemoteUrl = remoteUrl ? redactGitCredentials(remoteUrl) : null;
    const hashCache = new Map();
    const checkGhAuth = createMemoizedGhAuthCheck({ checkGhAuth: opts.checkGhAuth, env: opts.env });

    let netPromise = Promise.resolve();
    if (opts.noFetch) {
      upstreamUpdates = getKnownUpstreamUpdates(cfg.repoPath, { hashCache });
    } else {
      let fetchDone = !remoteUrl;
      let upstreamTotal = 0;
      let upstreamDone = 0;
      const updateNetProgress = () => {
        if (!fetchDone && upstreamTotal > 0) {
          progress.update(`Fetching ${remoteName} & checking upstream updates (${upstreamDone}/${upstreamTotal})...`);
        } else if (!fetchDone) {
          progress.update(`Fetching from ${remoteName}...`);
        } else if (upstreamTotal > 0) {
          progress.update(`Checking upstream updates (${upstreamDone}/${upstreamTotal})...`);
        } else {
          progress.update('Checking upstream updates...');
        }
      };
      progress.update(remoteUrl ? `Fetching ${remoteName} & checking upstream updates...` : 'Checking upstream updates...');

      const fetchTask = remoteUrl
        ? fetchRemoteAsync(cfg.repoPath, remoteName, { env: opts.env, checkGhAuth, targetUrl: remoteUrl })
            .catch(error => {
              fetchError = error.message;
            })
            .finally(() => {
              fetchDone = true;
              updateNetProgress();
            })
        : Promise.resolve();

      const upstreamTask = refreshUpstreamUpdateCache(cfg.repoPath, {
        env: opts.env,
        checkGhAuth,
        concurrency: opts.upstreamConcurrency,
        hashCache,
        onProgress: ({ completed, total }) => {
          upstreamDone = completed;
          upstreamTotal = total;
          updateNetProgress();
        },
      });

      netPromise = Promise.all([fetchTask, upstreamTask]).then(([, resolvedUpdates]) => {
        upstreamUpdates = resolvedUpdates;
      });
    }

    // Overlap local Git status + filesystem scanning concurrently with network fetch & upstream checks.
    progress.update(opts.noFetch ? 'Scanning workspace & skills...' : `Fetching ${remoteName} & scanning workspace...`);
    merging = mergeInProgress(cfg.repoPath);
    conflicts = merging ? conflictFiles(cfg.repoPath) : [];
    localDirty = dirtyPaths(cfg.repoPath);
    localUnits = groupPathsByUnit(localDirty);

    ledger = loadApplied();
    const repoSkills = await discoverRepoSkillsAsync(cfg.repoPath, {
      hashCache,
      onProgress: (done, total) => {
        if (total > 0 && (done === total || done % 15 === 0)) {
          progress.update(`Scanning skills... ${done}/${total}`);
        }
      },
    });
    const repoSkillIds = new Set(repoSkills.map(s => s.id));
    skills = await inspectSkillsAsync(cfg.repoPath, ledger, cfg.skillTargets, {
      repoSkills,
      hashCache,
      onProgress: (done, total) => {
        if (total > 0 && (done === total || done % 69 === 0)) {
          progress.update(`Inspecting skill projections... ${done}/${total}`);
        }
      },
    });
    audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets, {
      ignoredSkills: cfg.ignoredSkills,
      recordedSkills: ledger.skills,
      externalSources: ledger.sources,
      repoSkillIds,
      hashCache,
    });
    const repoProjects = discoverRepoProjects(cfg.repoPath, { hashCache });
    const repoProjectSkills = new Map(repoProjects.map(p => [p.name, p.skills]));
    adoptPlan = planAdoption(cfg.repoPath, cfg, { ledger, repoSkillIds, repoProjectSkills, hashCache });
    adoptItems = [...adoptPlan.global, ...adoptPlan.projects];
    deletionPlan = planLocalDeletions(cfg.repoPath, cfg, ledger, { repoSkillEntries: repoSkills, repoProjectSkills });
    deletedItems = [...deletionPlan.global, ...deletionPlan.projects];

    hosts = activeHosts(cfg, opts.host || null);
    hostReports = {};
    for (const host of hosts) {
      hostReports[host] = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger);
    }
    projectReports = inspectProjects(cfg.repoPath, cfg, ledger, { repoProjects, hashCache });
    projectAudit = auditBoundProjects(cfg.repoPath, cfg, { repoProjectSkills, hashCache, ledger });
    mcpReport = inspectMcp(cfg.repoPath, cfg, ledger, {
      env: opts.env,
      secretsFile: opts.secretsFile,
      stderr: opts.stderr,
      platform: opts.platform,
      hostPaths: opts.mcpHostPaths,
      wrapperNodePath: opts.wrapperNodePath,
      wrapperBinPath: opts.wrapperBinPath,
    });
    envProfiles = loadAllEnvProfiles(cfg.repoPath);
    onboarding = inspectOnboarding(cfg, cfg.repoPath, {
      env: opts.env,
      secretsFile: opts.secretsFile,
      checkGhAuth: opts.checkGhAuth,
      stderr: opts.stderr,
      platform: opts.platform,
      envProfiles,
      repoExists: true,
    });
    onboardingLines = formatOnboardingNotices(onboarding, { width, indent: '  ' });

    danglingSkills = inspectDanglingProfileSkills(cfg.repoPath, envProfiles);
    const secretStore = createSecretStore({
      secretsFile: opts.secretsFile,
      stderr: opts.stderr,
      platform: opts.platform,
      warnOnLoad: false,
    });
    secretPermissions = secretStore.inspectPermissions();
    if (secretPermissions.tooPermissive && secretPermissions.warning && envProfiles.size === 0) {
      (opts.stderr ?? process.stderr)?.write?.(`${secretPermissions.warning}\n`);
    }
    currentProject = detectCurrentProject(cfg, projectReports, projectAudit, opts.cwd || process.cwd());
    skillsTokenEstimate = summarizeSkillsTokenFootprint(
      repoSkills.map(s => ({ id: s.id, skillDir: s.path })),
      { scope: 'global-unique' },
    );
    shadowedGlobalSkills = detectShadowedGlobalSkills(cfg.repoPath, cfg, { repoSkills, repoProjects, hashCache });
    duplicateWorkspaceSkills = detectDuplicateWorkspaceSkills(cfg.repoPath, cfg, {
      cwd: opts.cwd || process.cwd(),
      platform: opts.platform,
      repoSkills,
      env: opts.env,
    });
    duplicateWarnings = formatDuplicateWorkspaceSkillWarnings(duplicateWorkspaceSkills);
    if (cfg.syncMode === 'read-only') {
      readOnlyModifiedFiles = detectReadOnlyManagedEdits(cfg.repoPath, cfg, ledger, { hashCache });
    }

    await netPromise;

    syncCounts = remoteUrl ? aheadBehind(cfg.repoPath, remoteName, branch) : { ahead: 0, behind: 0, hasRemoteBranch: false };
    const remoteDiffFiles = remoteUrl && syncCounts.hasRemoteBranch && syncCounts.behind > 0
      ? changedFilesBetween(cfg.repoPath, 'HEAD', `${remoteName}/${branch}`).map(f => f.path)
      : [];
    remoteUnits = groupPathsByUnit(remoteDiffFiles);
    divergedUnits = localUnits.filter(u => remoteUnits.includes(u));
  } finally {
    if (ownsProgress) progress.stop();
  }

  const branchKv = kv('Branch:', style.white(branch));
  const remoteKv = kv(`Remote (${remoteName}):`, safeRemoteUrl ? style.white(safeRemoteUrl) : style.yellow('(none)'));
  const combinedBranchRemote = `${branchKv} ${style.dim('·')} ${remoteKv}`;
  const lines = [
    kv('Workspace:', style.path(cfg.repoPath)),
    ...(visibleLength(combinedBranchRemote) <= width ? [combinedBranchRemote] : [branchKv, remoteKv]),
  ];
  if (cfg.syncMode === 'read-only') {
    lines.push(kv('Mode:', `${style.yellow('read-only')} ${style.dim('— pulls and applies only; local edits are never pushed.')}`));
  }
  if (cfg.syncMode === 'read-only' && readOnlyModifiedFiles.length > 0) {
    lines.push(...wrapIndented(
      `${icon.warn()} `,
      style.yellow(`Local edits in ${readOnlyModifiedFiles.length} managed file(s) are not pushed in read-only mode.`),
      { width, continuationIndent: '  ' },
    ));
  }
  if (currentProject) {
    const cpParts = [
      `${currentProject.syncedCount} synced`,
      currentProject.localModified.length ? `${currentProject.localModified.length} local-modified` : null,
      currentProject.untrackedSkills.length ? `${currentProject.untrackedSkills.length} untracked` : null,
      currentProject.conflicts.length ? `${currentProject.conflicts.length} conflict` : null,
    ].filter(Boolean).join(', ');
    lines.push(...wrapIndented(`${style.dim('Current project:')} `, `${style.white(currentProject.name)} ${style.dim(`(${cpParts})`)}`, { width, continuationIndent: '  ' }));
  }
  if (fetchError) {
    lines.push(...wrapIndented(`${icon.warn()} `, style.yellow(`Warning: could not fetch remote (${fetchError})`), { width, continuationIndent: '  ' }));
  }
  if (secretPermissions.tooPermissive && secretPermissions.warning) {
    lines.push(...wrapIndented(`${icon.warn()} `, style.yellow(secretPermissions.warning), { width, continuationIndent: '  ' }));
  }

  lines.push('', section('Git sync:'));
  if (merging) {
    if (conflicts.length) {
      lines.push(...wrapTokenList(
        `  ${icon.err()} ${style.red(`Merge in progress · ${conflicts.length} unresolved conflict(s):`)} `,
        formatCommaTokens(conflicts, conflicts.length, c => stripControlChars(c)),
        { width, continuationIndent: '    ' },
      ));
    } else {
      lines.push(`  ${icon.err()} ${style.red('Merge in progress · 0 unresolved conflict(s):')} (none)`);
    }
  } else {
    const syncState = !remoteUrl
      ? (localDirty.length ? 'local-only changes' : 'local-only clean')
      : !syncCounts.hasRemoteBranch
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
        ? style.red(syncState)
        : style.yellow(syncState);
    lines.push(`  ${kv('State:', coloredState)}`);
    if (localUnits.length) {
      lines.push(...formatInlineOrBulletList(
        style.dim(`Local changes (${localUnits.length}):`),
        localUnits,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: u => style.white(stripControlChars(u)) },
      ));
    }
    if (remoteUnits.length) {
      lines.push(...formatInlineOrBulletList(
        style.dim(`Remote updates (${remoteUnits.length}):`),
        remoteUnits,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: u => style.yellow(stripControlChars(u)) },
      ));
    }
    if (divergedUnits.length) {
      lines.push(...formatInlineOrBulletList(
        style.dim(`Potential conflicts (${divergedUnits.length}):`),
        divergedUnits,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: u => style.red(stripControlChars(u)) },
      ));
    }
  }

  lines.push('', section('Local projection:'));
  const countBy = (arr, key) => arr.filter(i => i.status === key).length;
  const managedCopyCount = skills.filter(s => s.managedMode === 'copy' && ['synced', 'updated', 'needs-copy-update'].includes(s.status)).length;
  const skillSummaryParts = [
    style.ok(`${countBy(skills, 'synced')} synced`),
    managedCopyCount ? style.white(`${managedCopyCount} managed copy`) : null,
    countBy(skills, 'needs-link') ? style.yellow(`${countBy(skills, 'needs-link')} to link`) : null,
    countBy(skills, 'needs-copy-update') ? style.yellow(`${countBy(skills, 'needs-copy-update')} to refresh`) : null,
    countBy(skills, 'updated') ? style.yellow(`${countBy(skills, 'updated')} updated`) : null,
    countBy(skills, 'adoptable') ? style.yellow(`${countBy(skills, 'adoptable')} adoptable`) : null,
    countBy(skills, 'legacy-managed') ? style.yellow(`${countBy(skills, 'legacy-managed')} legacy-v1`) : null,
    countBy(skills, 'stale-removed') ? style.yellow(`${countBy(skills, 'stale-removed')} to unlink`) : null,
    countBy(skills, 'unmanaged-conflict') ? style.red(`${countBy(skills, 'unmanaged-conflict')} unmanaged conflict`) : null,
  ].filter(Boolean);
  const skillCountLabel = `  ${style.dim(`Skills (${skills.filter(s => s.status !== 'ledger-orphan').length} across ${cfg.skillTargets.length} target dir(s)):`)} `;
  if (skillSummaryParts.length) {
    lines.push(...wrapTokenList(
      skillCountLabel,
      skillSummaryParts.map((part, idx) => `${part}${idx < skillSummaryParts.length - 1 ? style.dim(',') : ''}`),
      { width, continuationIndent: '    ' },
    ));
  } else {
    lines.push(`${skillCountLabel}${style.dim('none')}`);
  }
  if (skillsTokenEstimate) {
    lines.push(...wrapIndented(
      `  ${style.dim('Global skills metadata:')} `,
      `${style.white(`${skillsTokenEstimate.skill_count} unique`)} ${style.dim(`(~${skillsTokenEstimate.estimated_metadata_tokens.toLocaleString('en-US')} tokens est. per session)`)}`,
      { width, continuationIndent: '    ' },
    ));
    if (skillsTokenEstimate.suggest_project_split) {
      const top = (skillsTokenEstimate.top_heavy_skills ?? []).slice(0, 3);
      if (top.length > 0) {
        lines.push(...wrapIndented(
          `    ${style.dim('Top heavy skills:')} `,
          top.map(s => `${style.white(s.id)} ${style.dim(`(~${s.estimated_tokens})`)}`).join(style.dim(', ')),
          { width, continuationIndent: '      ' },
        ));
      }
      lines.push(...wrapIndented(
        '    ',
        `${style.dim('Consider moving project-specific skills into bound projects with')} ${style.cmd('agear project add .')} ${style.dim('/')} ${style.cmd('agear project move')}`,
        { width, continuationIndent: '    ' },
      ));
    }
  }

  if (!hosts.length) {
    lines.push(...wrapIndented(`  ${style.dim('Hosts:')} `, style.dim('none detected on PATH (omp, pi, dsh, codex, opencode)'), { width, continuationIndent: '    ' }));
  } else {
    for (const host of hosts) {
      const items = hostReports[host].filter(i => i.status !== 'ledger-orphan');
      if (!items.length) {
        lines.push(`  ${kv(`${host}:`, style.dim('0 extensions'))}`);
        continue;
      }
      const detailTokens = items.map((i, idx) => {
        const st = i.status === 'synced' ? style.ok(i.status) : style.yellow(i.status);
        return `${style.white(i.id)}(${st})${idx < items.length - 1 ? style.dim(',') : ''}`;
      });
      lines.push(...wrapTokenList(`  ${style.dim(`${host}:`)} `, detailTokens, { width, continuationIndent: '    ' }));
    }
  }

  for (const pr of projectReports) {
    if (pr.missingInRepo) {
      lines.push(...wrapIndented(`  ${style.white(`project/${pr.name}`)}: `, style.yellow(`missing in repo (bound → ${pr.localDir})`), { width, continuationIndent: '    ' }));
    } else if (pr.missingLocalDir) {
      lines.push(...wrapIndented(`  ${style.white(`project/${pr.name}`)}: `, style.yellow(`local dir missing (${pr.localDir})`), { width, continuationIndent: '    ' }));
    } else {
      const synced = pr.items.filter(i => i.status === 'synced').length;
      const pending = pr.items.filter(i => i.status !== 'synced');
      const summaryTokens = pending.length
        ? [
            style.dim(`(${pr.localDir}):`),
            `${style.ok(`${synced} synced`)}${style.dim(',')}`,
            style.yellow(`${pending.length} pending (${[...new Set(pending.map(i => i.status))].join(', ')})`),
          ]
        : [
            style.dim(`(${pr.localDir}):`),
            style.ok(`${synced} synced`),
          ];
      lines.push(...wrapTokenList(`  ${style.white(`project/${pr.name}`)} `, summaryTokens, { width, continuationIndent: '    ' }));
      if (pending.length) {
        const tokens = formatCommaTokens(
          pending,
          5,
          i => `${style.white(`${i.kind}/${i.id}`)} ${style.dim(`(${i.status})`)}`,
        );
        lines.push(...wrapTokenList(`    ${icon.bullet()} `, tokens, { width, continuationIndent: '      ' }));
      }
      const projAud = projectAudit.byProject[pr.name];
      if (projAud && !projAud.missingLocalDir) {
        if (projAud.untrackedSkills.length) {
          lines.push(...formatInlineOrBulletList(
            `${icon.warn()} ${style.yellow(`Untracked local skills (${projAud.untrackedSkills.length}):`)}`,
            projAud.untrackedSkills,
            { width, indent: '    ', limit: 6, inlineMax: 1, formatItem: s => style.white(s.id) },
          ));
          lines.push(...wrapIndented(
            '      ',
            isReadOnly
              ? style.dim('Local-only in read-only mode (not adopted by agear sync).')
              : `${style.dim('Adopted by')} ${style.cmd('agear sync')} ${style.dim('(or')} ${style.cmd(`agear ignore project/${pr.name}/<id>`)}${style.dim(')')}`,
            { width, continuationIndent: '      ' },
          ));
        }
        if (projAud.invalidEntries.length) {
          lines.push(...formatInlineOrBulletList(
            `${icon.warn()} ${style.yellow(`Messy project entries (${projAud.invalidEntries.length}):`)}`,
            projAud.invalidEntries,
            { width, indent: '    ', limit: 6, inlineMax: 1, formatItem: e => `${style.white(e.name)} ${style.dim(`(${e.reason})`)}` },
          ));
        }
      }
    }
  }

  const showMcp = mcpReport.servers.length > 0
    || mcpReport.warnings.length > 0
    || mcpReport.stale.length > 0
    || mcpReport.invalidTemplates.length > 0;
  if (showMcp) {
    const mcpItems = Object.values(mcpReport.hosts).flatMap(hr => hr.items);
    const mcpSynced = mcpItems.filter(i => i.status === 'synced').length;
    const mcpPending = mcpItems.filter(i => ['needs-apply', 'needs-update'].includes(i.status)).length
      + mcpReport.stale.filter(i => i.status === 'stale-removed').length;
    const mcpConflictCount = mcpItems.filter(i => ['mcp-modified', 'mcp-conflict'].includes(i.status)).length
      + mcpReport.stale.filter(i => i.status === 'stale-modified').length;
    const mcpParts = [
      style.white(`${mcpReport.servers.length} server(s)`),
      style.ok(`${mcpSynced} synced`),
      mcpPending ? style.yellow(`${mcpPending} pending`) : null,
      mcpConflictCount ? style.red(`${mcpConflictCount} mcp-modified`) : null,
    ].filter(Boolean).join(style.dim(', '));
    lines.push(`  ${kv('MCP:', mcpParts)}`);
    for (const w of mcpReport.warnings) {
      lines.push(...wrapIndented(`    ${icon.warn()} `, style.yellow(w), { width, continuationIndent: '      ' }));
    }
    if (mcpReport.missingEnv.length > 0) {
      const missingText = mcpReport.missingEnv.map(m => {
        if (m.delivery === 'env-ref') {
          const onlyInSecrets = m.inSecretsOnly?.length
            ? `; in secrets.env only, export in host shell: ${m.inSecretsOnly.join(', ')}`
            : '; export in host shell';
          return `${m.id} (${m.missingKeys.join(', ')}${onlyInSecrets})`;
        }
        return `${m.id} (${m.missingKeys.join(', ')})`;
      }).join(', ');
      lines.push(...wrapIndented(`    ${icon.warn()} `, style.yellow(`Missing MCP env: ${missingText}`), { width, continuationIndent: '      ' }));
    }
  }

  const uniqueUntracked = uniqueUntrackedSkills(audit.untrackedSkills);
  if (uniqueUntracked.length || audit.invalidEntries.length) {
    lines.push('', section('Local skills audit:'));
    if (uniqueUntracked.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Untracked local skills (${uniqueUntracked.length}):`)}`,
        uniqueUntracked,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: s => style.white(s.id) },
      ));
      lines.push(...wrapIndented(
        '    ',
        isReadOnly
          ? style.dim('Local-only in read-only mode (not adopted by agear sync).')
          : `${style.dim('The next')} ${style.cmd('agear sync')} ${style.dim('adopts them automatically; keep one out with')} ${style.cmd('agear ignore <id>')}`,
        { width, continuationIndent: '    ' },
      ));
    }
    if (audit.invalidEntries.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Non-skill / messy entries (${audit.invalidEntries.length}):`)}`,
        audit.invalidEntries,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: e => `${style.white(e.name)} ${style.dim(`(${e.reason})`)}` },
      ));
      lines.push(...wrapIndented(
        '    ',
        `${style.dim('Clean up or ensure each skill folder has a SKILL.md inside')} ${style.path(join(cfg.repoPath, 'skills'))}`,
        { width, continuationIndent: '    ' },
      ));
    }
  }

  if (!isReadOnly && (adoptItems.length || adoptPlan.conflicts.length || adoptPlan.skipped.length)) {
    lines.push('', section('Next sync will adopt:'));
    if (adoptItems.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.bullet()} ${style.yellow(`${adoptItems.length} new skill(s):`)}`,
        adoptItems,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: i => style.white(adoptionLabel(i)) },
      ));
    }
    if (adoptPlan.conflicts.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Not adopted — local copies differ (${adoptPlan.conflicts.length}):`)}`,
        adoptPlan.conflicts,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: c => style.white(adoptionLabel(c)) },
      ));
    }
    if (adoptPlan.skipped.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Not adopted (${adoptPlan.skipped.length}):`)}`,
        adoptPlan.skipped,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: c => `${style.white(adoptionLabel(c))} ${style.dim(`(${c.reason})`)}` },
      ));
    }
    if (adoptPlan.ignored.length) {
      lines.push(...wrapIndented('  ', style.dim(`${adoptPlan.ignored.length} ignored on this machine (agear ignore --list).`), { width, continuationIndent: '  ' }));
    }
  }

  if (deletedItems.length) {
    if (isReadOnly) {
      lines.push('', section('Locally missing managed projections:'));
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`${deletedItems.length} managed skill(s) missing locally:`)}`,
        deletedItems,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: i => style.white(deletionLabel(i)) },
      ));
      lines.push(...wrapIndented(
        '    ',
        `${style.dim('Restore local projection with')} ${style.cmd('agear apply')} ${style.dim('or')} ${style.cmd('agear sync')} ${style.dim('(read-only mode never removes skills from the repo)')}`,
        { width, continuationIndent: '    ' },
      ));
    } else {
      lines.push('', section('Locally deleted (pending confirmation):'));
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`${deletedItems.length} managed skill(s) deleted locally:`)}`,
        deletedItems,
        { width, indent: '  ', limit: 8, inlineMax: 1, formatItem: i => style.white(deletionLabel(i)) },
      ));
      lines.push(...wrapIndented(
        '    ',
        `${style.dim('Confirm removal with')} ${style.cmd('agear sync --delete-removed')} ${style.dim('or restore with')} ${style.cmd('agear sync --restore-removed')}`,
        { width, continuationIndent: '    ' },
      ));
    }
  }
  if (upstreamUpdates.length) {
    lines.push(
      '',
      section(`Upstream updates available (${upstreamUpdates.length}):`),
      ...formatUpstreamUpdateList(upstreamUpdates, { width, limit: 10 }),
      ...(isReadOnly
        ? wrapIndented('  ', style.dim('Read-only mode: upstream updates are pulled by a read-write maintainer.'), { width, continuationIndent: '  ' })
        : wrapTokenList(
            '  ',
            [
              style.dim('Run'),
              style.cmd('agear sync --with-updates'),
              style.dim('or'),
              style.cmd('agear update'),
            ],
            { width, continuationIndent: '  ' },
          )),
    );
  }

  if (onboardingLines.length) {
    lines.push('', section('Onboarding radar:'), ...onboardingLines);
  }

  if (danglingSkills.length) {
    lines.push('', ...formatDanglingProfileNotices(danglingSkills, { width }));
  }

  const shadowedLine = formatShadowedGlobalSkillsLine(shadowedGlobalSkills);
  if (shadowedLine) {
    lines.push('', ...wrapIndented('', shadowedLine, { width, continuationIndent: '  ' }));
  }

  const dupText = formatDuplicateWorkspaceSkillsText(duplicateWorkspaceSkills, { limit: 5 });
  if (dupText) {
    lines.push('', dupText);
  }

  const projectNeedsApply = projectReports.some(pr => pr.items.some(i => ['needs-copy', 'needs-update', 'stale-removed'].includes(i.status)));
  const projectNeedsAdopt = projectReports.some(pr => pr.items.some(i => ['adoptable', 'adoptable-symlink', 'legacy-dir-symlink'].includes(i.status)));
  const projectHasLocalEdits = projectReports.some(pr => pr.items.some(i => i.status === 'local-modified'));
  const projectHasConflict = projectReports.some(pr => pr.items.some(i => i.status === 'unmanaged-conflict' || i.status === 'symlink-escape'));
  const skillHasConflict = skills.some(s => s.status === 'unmanaged-conflict');
  const mcpHasConflicts = mcpReport.hasConflicts;
  const nonMcpHasConflicts = merging || skillHasConflict || projectHasConflict;
  const hasConflicts = nonMcpHasConflicts || mcpHasConflicts;
  const hasPendingProjectionApply = skills.some(s => ['needs-link', 'needs-copy-update', 'stale-removed'].includes(s.status))
    || Object.values(hostReports).some(list => list.some(i => ['needs-install', 'needs-relink', 'needs-refresh', 'stale-removed'].includes(i.status)))
    || projectNeedsApply
    || mcpReport.hasPending;

  lines.push('');
  if (isReadOnly) {
    if (merging) {
      lines.push(callout('Next', [
        `${style.dim('Read-only:')}  ${style.cmd('agear sync --abort')} ${style.dim('to cancel the paused merge without modifying the remote (or switch to')} ${style.cmd('agear config set syncMode read-write')} ${style.dim('to resolve and commit).')}`,
      ], 'warn', { width }));
    } else if (skillHasConflict || projectHasConflict) {
      lines.push(callout('Next — inspect unmanaged conflict(s) (read-only)', [
        `${style.dim('Manual:')}  ${style.cmd('agear diff')} ${style.dim('to inspect local differences, or')} ${style.cmd('agear resolve <id> repo')} ${style.dim('to use the repo version (read-only mode never writes local changes back to the repo).')}`,
        ...(mcpHasConflicts
          ? [`${style.dim('MCP:')}     ${style.cmd('agear mcp list')} ${style.dim('to inspect locally modified MCP entries, or')} ${style.cmd('agear mcp apply --force')} ${style.dim('to reset them to the repo template.')}`]
          : []),
      ], 'warn', { width }));
    } else if (mcpHasConflicts) {
      lines.push(callout('Next — inspect MCP conflict(s) (read-only)', [
        `${style.dim('Manual:')}  ${style.cmd('agear mcp list')} ${style.dim('to inspect locally modified MCP entries, or')} ${style.cmd('agear mcp apply --force')} ${style.dim('to reset them to the repo template.')}`,
      ], 'warn', { width }));
    } else if (readOnlyModifiedFiles.length > 0) {
      lines.push(callout('Next — local edits in read-only mode', [
        `Run ${style.cmd('agear diff')} to inspect local edits in managed files.`,
        'Read-only mode never pushes or overwrites local edits. Save your edits elsewhere or ask the repo owner for write access.',
      ], 'warn', { width }));
    } else if (syncCounts.ahead > 0 && syncCounts.behind > 0) {
      lines.push(callout('Next — diverged branch in read-only mode', [
        `Local branch diverged (ahead ${syncCounts.ahead}, behind ${syncCounts.behind}). Read-only mode never resets or pushes local commits.`,
        `Run ${style.cmd('agear diff')} to inspect, or ask the repo owner for write access.`,
      ], 'warn', { width }));
    } else if (deletedItems.length) {
      lines.push(callout('Next — restore missing local projection(s) (read-only)', [
        `Run ${style.cmd('agear apply')} or ${style.cmd('agear sync')} to restore ${deletedItems.length} missing local projection(s).`,
        'Read-only mode only pulls and applies locally; it never removes skills from the repo.',
      ], 'info', { width }));
    } else if (syncCounts.behind > 0) {
      lines.push(callout('Next', [
        `Run ${style.cmd('agear sync')} to pull remote changes and apply projections locally (read-only: pull + apply only).`,
      ], 'info', { width }));
    } else if (hasPendingProjectionApply) {
      lines.push(callout('Next', [
        `Run ${style.cmd('agear apply')} (or ${style.cmd('agear sync')}) to apply pending local projections (read-only).`,
      ], 'info', { width }));
    } else if (skills.some(s => s.status === 'adoptable') || projectNeedsAdopt) {
      lines.push(callout('Next', [`Run ${style.cmd('agear apply --adopt')} to link identical local files/directories to the repo.`], 'info', { width }));
    } else if (skills.some(s => s.status === 'legacy-managed')) {
      lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to switch v1 skill symlinks to this Git workspace.`], 'info', { width }));
    } else if (syncCounts.ahead > 0) {
      lines.push(callout('Next — local commits ahead in read-only mode', [
        `Local branch is ahead of remote by ${syncCounts.ahead} commit(s). Read-only mode never pushes local commits.`,
      ], 'warn', { width }));
    } else if (danglingSkills.length || secretPermissions.tooPermissive) {
      lines.push(callout('Next', ['Review the warnings above (missing skill refs in env-profiles.json or secrets.env permissions).'], 'warn', { width }));
    } else {
      lines.push(`${icon.ok()} ${style.green('Everything is synced and projected (read-only: pull + apply only).')}`);
    }
  } else if (merging) {
    lines.push(callout('Next', [
      `${style.dim('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('then')} ${style.cmd('agear sync')} ${style.dim('(or')} ${style.cmd('agear sync --abort')} ${style.dim('to cancel)')}`,
      aiPromptLine('Run agear resolve -j, merge the conflicting changes, then run agear sync -j.'),
    ], 'warn', { width }));
  } else if (skillHasConflict || projectHasConflict) {
    lines.push(callout('Next — resolve unmanaged conflict(s)', [
      `${style.dim('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('or')} ${style.cmd('agear resolve <id> local | repo | <file>')} ${style.dim('(preview:')} ${style.cmd('agear apply --dry-run')}${style.dim(')')}`,
      ...(mcpHasConflicts
        ? [`${style.dim('MCP:')}     ${style.cmd('agear mcp list')} ${style.dim('or')} ${style.cmd('agear mcp apply --force')} ${style.dim('(or')} ${style.cmd('agear apply --force-mcp')}${style.dim(')')}`]
        : []),
      aiPromptLine('Run agear resolve -j, merge the conflicting local and repo items, then run agear apply -j.'),
    ], 'warn', { width }));
  } else if (mcpHasConflicts) {
    lines.push(callout('Next — resolve MCP conflict(s)', [
      `${style.dim('Manual:')}  ${style.cmd('agear mcp list')} ${style.dim('to inspect locally modified MCP entries, or')} ${style.cmd('agear mcp apply --force')} ${style.dim('(or')} ${style.cmd('agear apply --force-mcp')}${style.dim(') to overwrite them.')}`,
    ], 'warn', { width }));
  } else if (deletedItems.length) {
    lines.push(callout('Next — confirm locally deleted skill(s)', [
      `${style.dim('Manual:')}  ${style.cmd('agear sync --delete-removed')}   ${style.dim(`Remove ${deletedItems.length} skill(s) from repo and other machines`)}`,
      `         ${style.cmd('agear sync --restore-removed')}  ${style.dim('Keep in repo and restore local links/copies')}`,
      aiPromptLine('Run agear status --no-fetch -j, review locallyDeleted with me, then run agear sync --delete-removed -j or --restore-removed -j.'),
    ], 'warn', { width }));
  } else if (localDirty.length || syncCounts.ahead > 0 || syncCounts.behind > 0 || projectHasLocalEdits) {
    const msg = projectHasLocalEdits
      ? `Run ${style.cmd('agear sync')} to harvest local project edits, pull/merge, push, and apply changes.`
      : `Run ${style.cmd('agear sync')} to pull, merge, push, and apply changes.`;
    lines.push(callout('Next', [msg, ...(adoptItems.length ? [`It will also adopt ${adoptItems.length} new skill(s).`] : [])], 'info', { width }));
  } else if (hasPendingProjectionApply) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to project skills, extensions, and bound projects.`], 'info', { width }));
  } else if (skills.some(s => s.status === 'adoptable') || projectNeedsAdopt) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply --adopt')} to link identical local files/directories to the repo.`], 'info', { width }));
  } else if (skills.some(s => s.status === 'legacy-managed')) {
    lines.push(callout('Next', [`Run ${style.cmd('agear apply')} to switch v1 skill symlinks to this Git workspace.`], 'info', { width }));
  } else if (adoptItems.length) {
    lines.push(callout('Next', [
      `Sync to adopt ${adoptItems.length} new skill(s): run ${style.cmd('agear sync')}. Keep any out with ${style.cmd('agear ignore <id>')}.`,
    ], 'info', { width }));
  } else if (adoptPlan.conflicts.length) {
    lines.push(callout('Next', [
      `${style.dim('Manual:')}  Make the differing local copies identical (or delete one), or hide with ${style.cmd('agear ignore <id>')}, then run ${style.cmd('agear sync')}.`,
      aiPromptLine('Run agear status --no-fetch -j, merge adopt_conflicts so local copies match, then run agear sync -j.'),
    ], 'warn', { width }));
  } else if (danglingSkills.length || secretPermissions.tooPermissive) {
    lines.push(callout('Next', ['Review the warnings above (missing skill refs in env-profiles.json or secrets.env permissions).'], 'warn', { width }));
  } else {
    lines.push(`${icon.ok()} ${style.green('Everything is synced and projected.')}`);
  }

  const exitCode = hasConflicts ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK;

  if (opts.json) {
    const detailedConflicts = hasConflicts
      ? [
          ...(nonMcpHasConflicts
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
            : []),
          ...(mcpReport.conflicts ?? []).map(c => ({
            id: c.id,
            kind: c.kind,
            host: c.host,
            itemId: c.itemId,
            filePath: c.filePath,
            localPaths: c.localPaths,
            hint: c.hint,
          })),
        ]
      : [];
    const readOnlyDirtyWarning = cfg.syncMode === 'read-only' && readOnlyModifiedFiles.length > 0
      ? `Local edits in ${readOnlyModifiedFiles.length} managed file(s) are not pushed in read-only mode.`
      : null;
    const warnings = [
      ...(fetchError ? [`Could not fetch remote: ${fetchError}`] : []),
      ...(secretPermissions.warning ? [secretPermissions.warning] : []),
      ...(readOnlyDirtyWarning ? [readOnlyDirtyWarning] : []),
      ...mcpReport.warnings,
      ...duplicateWarnings,
    ];
    const nextActions = [];
    if (isReadOnly) {
      if (merging) {
        nextActions.push({ command: 'agear sync --abort', reason: 'Abort paused merge in read-only mode' });
      } else if (skillHasConflict || projectHasConflict) {
        nextActions.push({ command: 'agear diff', reason: 'Inspect unmanaged local conflicts in read-only mode' });
        if (mcpHasConflicts) {
          nextActions.push(
            { command: 'agear mcp list', reason: 'Inspect locally modified MCP entries' },
            { command: 'agear mcp apply --force', reason: 'Reset locally modified MCP entries to repo templates' },
          );
        }
      } else if (mcpHasConflicts) {
        nextActions.push(
          { command: 'agear mcp list', reason: 'Inspect locally modified MCP entries' },
          { command: 'agear mcp apply --force', reason: 'Reset locally modified MCP entries to repo templates' },
        );
      } else if (readOnlyModifiedFiles.length > 0) {
        nextActions.push({ command: 'agear diff', reason: 'Inspect local edits in managed files (not pushed in read-only mode)' });
      } else if (syncCounts.ahead > 0 && syncCounts.behind > 0) {
        nextActions.push({ command: 'agear diff', reason: 'Inspect branch divergence in read-only mode' });
      } else if (deletedItems.length) {
        if (syncCounts.behind > 0) {
          nextActions.push(
            { command: 'agear sync', reason: 'Pull remote updates and restore missing local projections (read-only)' },
            { command: 'agear apply', reason: `Restore ${deletedItems.length} missing local projection(s)` },
          );
        } else {
          nextActions.push(
            { command: 'agear apply', reason: `Restore ${deletedItems.length} missing local projection(s)` },
            { command: 'agear sync', reason: 'Pull remote updates and apply locally (read-only)' },
          );
        }
      } else if (syncCounts.behind > 0) {
        nextActions.push({ command: 'agear sync', reason: 'Pull remote updates and apply projections locally (read-only)' });
      } else if (hasPendingProjectionApply) {
        nextActions.push({ command: 'agear apply', reason: 'Project repo assets locally (read-only)' });
      }
    } else if (hasConflicts) {
      if (nonMcpHasConflicts) {
        nextActions.push({ command: 'agear resolve', reason: 'Inspect or resolve active conflicts' });
      }
      if (mcpHasConflicts) {
        nextActions.push(
          { command: 'agear mcp list', reason: 'Inspect locally modified MCP entries' },
          { command: 'agear mcp apply --force', reason: 'Overwrite locally modified MCP entries if intended' },
        );
      }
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
    } else if (hasPendingProjectionApply) {
      nextActions.push({ command: 'agear apply', reason: 'Project repo assets locally' });
    }
    const jsonPayload = jsonEnvelope(
      {
        initialized: true,
        repoPath: cfg.repoPath,
        sync_mode: cfg.syncMode,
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
        skills_token_estimate: skillsTokenEstimate,
        shadowed_global_skills: shadowedGlobalSkills,
        duplicateWorkspaceSkills,
        will_adopt: isReadOnly
          ? []
          : adoptItems.map(i => ({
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
        missingCompanionSkill: Boolean(onboarding.missingCompanionSkill),
        mcp: {
          servers: mcpReport.servers.map(s => ({
            id: s.id,
            transport: s.transport,
            enabled: s.enabled,
            env: s.env,
            secretDelivery: s.secretDelivery,
            ...(s.envProfile ? { envProfile: s.envProfile } : {}),
            file: s.repoRel,
          })),
          hosts: Object.fromEntries(
            Object.entries(mcpReport.hosts).map(([h, r]) => [
              h,
              r.items.map(i => ({ id: i.id, status: i.status, ...(i.deliveryMode ? { deliveryMode: i.deliveryMode } : {}) })),
            ]),
          ),
          stale: mcpReport.stale,
          warnings: mcpReport.warnings,
          missingEnv: mcpReport.missingEnv,
          invalidTemplates: mcpReport.invalidTemplates,
        },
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
      skillsTokenEstimate,
      shadowedGlobalSkills,
      skills,
      hostReports,
      projectReports,
      projectAudit,
      audit,
      adoptPlan,
      onboarding,
      duplicateWorkspaceSkills,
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
    skillsTokenEstimate,
    shadowedGlobalSkills,
    duplicateWorkspaceSkills,
    skills,
    hostReports,
    projectReports,
    projectAudit,
    audit,
    onboarding,
    exitCode,
  };
}
