import { loadApplied, loadConfig } from '../core/config.mjs';
import {
  aheadBehind,
  checkGitInstalled,
  conflictFiles,
  currentBranch,
  dirtyPaths,
  getRemoteUrl,
  isGitRepo,
  mergeInProgress,
  redactGitCredentials,
  runWithGitCache,
  stripUrlCredentials,
} from '../core/git.mjs';
import { planAdoption } from '../core/adopt.mjs';
import { planLocalDeletions } from '../core/deletions.mjs';
import { inspectDanglingProfileSkills, loadAllEnvProfiles } from '../core/env.mjs';
import { inspectOnboarding } from '../core/onboarding.mjs';
import { sourceCacheDir } from '../core/sources.mjs';
import { summarizeSkillsTokenFootprint } from '../core/skill-meta.mjs';
import { displayPath, icon, style, SYMBOLS, truncateVisible, visibleLength } from '../core/ui.mjs';
import { getKnownUpstreamUpdates } from '../core/upstream.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { inspectMcp } from '../hosts/mcp.mjs';
import { auditBoundProjects, discoverRepoProjects, inspectProjects } from '../hosts/projects.mjs';
import { auditLocalSkills, discoverRepoSkills, inspectSkills } from '../hosts/skills.mjs';
import { collectSkillInventory } from '../commands/doctor.mjs';
import { groupPathsByUnit } from '../commands/status.mjs';
import { t } from './theme.mjs';

/**
 * Gather a fast, offline-first snapshot of workspace, projections, and onboarding health.
 */
export function buildDashboardState(opts = {}) {
  return runWithGitCache(() => buildDashboardStateInner(opts), { fresh: true });
}

function buildDashboardStateInner(opts = {}) {
  const cfg = loadConfig();
  const hasPersonalRepo = checkGitInstalled(opts.env) && isGitRepo(cfg.repoPath, { env: opts.env });
  const extSources = Object.values(cfg.sources ?? {});
  const consumerMode = !hasPersonalRepo && extSources.length > 0;
  const initialized = hasPersonalRepo;
  const envOpts = { env: opts.env, secretsFile: opts.secretsFile, checkGhAuth: opts.checkGhAuth };
  const hashCache = new Map();
  const envProfiles = loadAllEnvProfiles(cfg.repoPath);
  const onboarding = inspectOnboarding(cfg, cfg.repoPath, { ...envOpts, envProfiles, repoExists: initialized });

  if (consumerMode) {
    const ledger = loadApplied();
    const skillEntriesMap = new Map();
    for (const srcRec of Object.values(ledger.sources ?? {})) {
      if (srcRec?.scope === 'project') {
        for (const key of Object.keys(srcRec.projectItems?.skills ?? {})) {
          const idx = key.lastIndexOf(':');
          const id = idx > 0 ? key.slice(idx + 1) : key;
          const targetBase = idx > 0 ? key.slice(0, idx) : '';
          if (id && !skillEntriesMap.has(id)) {
            skillEntriesMap.set(id, { id, skillDir: targetBase ? `${targetBase}/${id}` : '' });
          }
        }
      } else {
        for (const [targetBase, targetMap] of Object.entries(srcRec?.skills ?? {})) {
          for (const [id, rec] of Object.entries(targetMap ?? {})) {
            if (!skillEntriesMap.has(id)) {
              skillEntriesMap.set(id, { id, skillDir: rec?.target || `${targetBase}/${id}` });
            }
          }
        }
      }
    }
    const consumerSkillEntries = [...skillEntriesMap.values()].filter(e => e.skillDir);
    const consumerTokens = summarizeSkillsTokenFootprint(consumerSkillEntries, { scope: 'global-unique' });
    const extTotalSkills = consumerSkillEntries.length;
    return {
      cfg,
      initialized: true,
      consumerMode: true,
      externalSources: extSources,
      onboarding,
      branch: 'consumer',
      remoteName: null,
      remoteUrl: null,
      merging: false,
      conflicts: [],
      localDirty: [],
      localUnits: [],
      syncCounts: { ahead: 0, behind: 0, hasRemoteBranch: false },
      skills: [],
      hosts: activeHosts(cfg),
      hostReports: {},
      projectReports: [],
      projectAudit: { byProject: {}, untrackedSkills: [], invalidEntries: [] },
      audit: { untrackedSkills: [], invalidEntries: [], ignored: [] },
      adoptPlan: { global: [], projects: [], conflicts: [], skipped: [], ignored: [] },
      deletionPlan: { global: [], projects: [] },
      upstreamUpdates: [],
      mcpSummary: { total: 0, missingEnv: 0, conflicts: 0, pending: 0 },
      counts: {
        totalSkills: extTotalSkills,
        syncedSkills: extTotalSkills,
        pendingSkills: 0,
        adoptableSkills: 0,
        legacySkills: 0,
        skillConflicts: 0,
        hostCount: activeHosts(cfg).length,
        hostPending: 0,
        hostConflicts: 0,
        boundProjects: extSources.filter(s => s.scope === 'project').length,
        totalProjectSkills: 0,
        projectPending: 0,
        projectAdoptable: 0,
        projectLocalModified: 0,
        projectConflicts: 0,
        projectUntrackedSkills: 0,
        projectInvalidEntries: 0,
        mcpServers: 0,
        mcpMissingEnv: 0,
        mcpConflicts: 0,
        mcpPending: 0,
        estimatedTokens: consumerTokens.estimated_metadata_tokens,
        adoptNew: 0,
        locallyDeleted: 0,
        upstreamUpdates: 0,
        behind: 0,
        danglingEnvProfiles: 0,
        joinedSources: extSources.length,
      },
      hasPendingSync: false,
      hasPendingApply: false,
      hasAdoptOrLegacy: false,
      totalConflicts: 0,
    };
  }

  if (!initialized) {
    // Strictly zero-write local discovery reusing doctor's inventory & token estimation.
    const invRes = collectSkillInventory(cfg, false, { platform: opts.platform, hashCache });
    const tokenEstimate = summarizeSkillsTokenFootprint(invRes.uniqueSkillEntries, { scope: 'global-unique' });
    const detectedHostsCount = invRes.inventory.scanned_targets.filter(target => target.detected).length;
    const duplicateSetsCount = invRes.inventory.duplicate_skill_ids.length;
    return {
      cfg,
      initialized: false,
      onboarding,
      inventory: invRes.inventory,
      tokenEstimate,
      audit: { untrackedSkills: [], invalidEntries: [], ignored: [] },
      projectAudit: { byProject: {}, untrackedSkills: [], invalidEntries: [] },
      adoptPlan: { global: [], projects: [], conflicts: [], skipped: [], ignored: [] },
      deletionPlan: { global: [], projects: [] },
      upstreamUpdates: [],
      mcpSummary: { total: 0, missingEnv: 0, conflicts: 0, pending: 0 },
      merging: false,
      conflicts: [],
      localDirty: [],
      localUnits: [],
      syncCounts: { ahead: 0, behind: 0, hasRemoteBranch: false },
      counts: {
        totalSkills: 0,
        syncedSkills: 0,
        pendingSkills: 0,
        adoptableSkills: 0,
        legacySkills: 0,
        skillConflicts: 0,
        hostCount: activeHosts(cfg).length,
        detectedHostsCount,
        scatteredLocalSkills: invRes.inventory.unique_skills,
        duplicateSets: duplicateSetsCount,
        estimatedTokens: tokenEstimate.estimated_metadata_tokens,
        hostPending: 0,
        hostConflicts: 0,
        boundProjects: 0,
        totalProjectSkills: 0,
        projectPending: 0,
        projectAdoptable: 0,
        projectLocalModified: 0,
        projectConflicts: 0,
        projectUntrackedSkills: 0,
        projectInvalidEntries: 0,
        mcpServers: 0,
        mcpMissingEnv: 0,
        mcpConflicts: 0,
        adoptNew: 0,
        locallyDeleted: 0,
        upstreamUpdates: 0,
        behind: 0,
      },
      hasPendingSync: false,
      hasPendingApply: false,
      hasAdoptOrLegacy: false,
      totalConflicts: 0,
    };
  }

  const branch = currentBranch(cfg.repoPath);
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(cfg.repoPath, remoteName, { env: opts.env });
  const merging = mergeInProgress(cfg.repoPath);
  const conflicts = merging ? conflictFiles(cfg.repoPath) : [];
  const localDirty = dirtyPaths(cfg.repoPath);
  const localUnits = groupPathsByUnit(localDirty);
  const syncCounts = remoteUrl ? aheadBehind(cfg.repoPath, remoteName, branch) : { ahead: 0, behind: 0, hasRemoteBranch: false };

  const ledger = loadApplied();
  const repoSkills = discoverRepoSkills(cfg.repoPath, { hashCache });
  const repoSkillIds = new Set(repoSkills.map(s => s.id));
  const repoProjects = discoverRepoProjects(cfg.repoPath, { hashCache });
  const repoProjectSkills = new Map(repoProjects.map(p => [p.name, p.skills]));
  const skills = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets, { repoSkills, hashCache });
  const activeSkills = skills.filter(s => s.status !== 'ledger-orphan');
  const audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets, {
    ignoredSkills: cfg.ignoredSkills,
    recordedSkills: ledger.skills,
    externalSources: ledger.sources,
    repoSkillIds,
    hashCache,
  });
  const adoptPlan = planAdoption(cfg.repoPath, cfg, { ledger, repoSkillIds, repoProjectSkills, hashCache });
  const deletionPlan = planLocalDeletions(cfg.repoPath, cfg, ledger, { repoSkillEntries: repoSkills, repoProjectSkills });
  const upstreamUpdates = getKnownUpstreamUpdates(cfg.repoPath, { hashCache });
  const hosts = activeHosts(cfg);
  const hostReports = {};
  let hostPending = 0;
  let hostConflicts = 0;
  for (const host of hosts) {
    const list = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger).filter(i => i.status !== 'ledger-orphan');
    hostReports[host] = list;
    for (const item of list) {
      if (item.status === 'unmanaged-conflict') hostConflicts += 1;
      else if (item.status !== 'synced') hostPending += 1;
    }
  }

  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger, { repoProjects, hashCache });
  const projectAudit = auditBoundProjects(cfg.repoPath, cfg, { repoProjectSkills, hashCache, ledger });
  const totalProjectSkills = repoProjects.reduce((n, p) => n + p.skills.length, 0);
  let projectPending = 0;
  let projectAdoptable = 0;
  let projectLocalModified = 0;
  let projectConflicts = 0;
  for (const pr of projectReports) {
    for (const item of pr.items ?? []) {
      if (item.status === 'unmanaged-conflict' || item.status === 'symlink-escape') projectConflicts += 1;
      else if (item.status === 'local-modified') projectLocalModified += 1;
      else if (['adoptable', 'adoptable-symlink', 'legacy-dir-symlink'].includes(item.status)) projectAdoptable += 1;
      else if (['needs-copy', 'needs-update', 'stale-removed'].includes(item.status)) projectPending += 1;
    }
  }

  // Group skill projections by unique skill ID so Dashboard counts match Browse 1-to-1
  // (instead of multiplying by the number of target directories).
  const skillsById = new Map();
  for (const s of activeSkills) {
    if (!skillsById.has(s.id)) skillsById.set(s.id, []);
    skillsById.get(s.id).push(s.status);
  }
  let syncedSkills = 0;
  let pendingSkills = 0;
  let adoptableSkills = 0;
  let legacySkills = 0;
  let skillConflicts = 0;
  for (const statuses of skillsById.values()) {
    if (statuses.includes('unmanaged-conflict')) skillConflicts += 1;
    else if (statuses.some(st => st === 'needs-link' || st === 'needs-copy-update' || st === 'updated' || st === 'stale-removed')) pendingSkills += 1;
    else if (statuses.includes('adoptable')) adoptableSkills += 1;
    else if (statuses.includes('legacy-managed')) legacySkills += 1;
    else if (statuses.every(st => st === 'synced')) syncedSkills += 1;
    else pendingSkills += 1;
  }

  const danglingEnvList = inspectDanglingProfileSkills(cfg.repoPath, envProfiles);
  const danglingEnvProfiles = new Set(danglingEnvList.map(d => `${d.scope}:${d.profile}`)).size;
  const tokenEstimate = summarizeSkillsTokenFootprint(
    repoSkills.map(s => ({ id: s.id, skillDir: s.path })),
    { scope: 'global-unique' },
  );
  let mcpSummary = { total: 0, missingEnv: 0, conflicts: 0, pending: 0 };
  try {
    const mcpReport = inspectMcp(cfg.repoPath, cfg, ledger, { env: opts.env, secretsFile: opts.secretsFile });
    mcpSummary = {
      total: mcpReport.servers?.length ?? 0,
      missingEnv: mcpReport.missingEnv?.length ?? 0,
      conflicts: mcpReport.hasConflicts ? 1 : 0,
      pending: mcpReport.hasPending ? 1 : 0,
    };
  } catch {
    // Keep dashboard resilient if an MCP template is temporarily malformed.
  }
  const counts = {
    totalSkills: skillsById.size,
    syncedSkills,
    pendingSkills,
    adoptableSkills,
    legacySkills,
    skillConflicts,
    hostCount: hosts.length,
    hostPending,
    hostConflicts,
    boundProjects: projectReports.length,
    totalProjectSkills,
    projectPending,
    projectAdoptable,
    projectLocalModified,
    projectConflicts,
    projectUntrackedSkills: projectAudit.untrackedSkills.length,
    projectInvalidEntries: projectAudit.invalidEntries.length,
    mcpServers: mcpSummary.total,
    mcpMissingEnv: mcpSummary.missingEnv,
    mcpConflicts: mcpSummary.conflicts,
    mcpPending: mcpSummary.pending,
    estimatedTokens: tokenEstimate.estimated_metadata_tokens,
    adoptNew: adoptPlan.global.length + adoptPlan.projects.length,
    locallyDeleted: deletionPlan.global.length + deletionPlan.projects.length,
    upstreamUpdates: upstreamUpdates.length,
    behind: syncCounts.behind,
    danglingEnvProfiles,
  };

  const totalConflicts = skillConflicts + hostConflicts + projectConflicts;
  const hasPendingSync = localDirty.length > 0 || projectLocalModified > 0 || counts.locallyDeleted > 0;
  const hasPendingApply = pendingSkills > 0 || hostPending > 0 || projectPending > 0;
  const hasAdoptOrLegacy = adoptableSkills > 0 || legacySkills > 0 || projectAdoptable > 0;
  return {
    cfg,
    initialized: true,
    branch,
    remoteName,
    remoteUrl,
    merging,
    conflicts,
    localDirty,
    localUnits,
    syncCounts,
    skills: activeSkills,
    hosts,
    hostReports,
    projectReports,
    projectAudit,
    audit,
    adoptPlan,
    deletionPlan,
    upstreamUpdates,
    danglingEnvProfiles: danglingEnvList,
    tokenEstimate,
    mcpSummary,
    onboarding,
    counts,
    hasPendingSync,
    hasPendingApply,
    hasAdoptOrLegacy,
    totalConflicts,
  };
}

/**
 * Determine the single clearest recommended next action for the top of the dashboard.
 */
function readOnlySyncBadgeCounts(state) {
  const behind = state.counts?.behind ?? state.syncCounts?.behind ?? 0;
  const pendingApplyRaw = (state.counts?.pendingSkills ?? 0)
    + (state.counts?.hostPending ?? 0)
    + (state.counts?.projectPending ?? 0);
  const pendingApply = pendingApplyRaw > 0 ? pendingApplyRaw : (state.hasPendingApply ? 1 : 0);
  return { behind, pendingApply, total: behind + pendingApply };
}

function formatSyncBadge(state) {
  const parts = [];
  if (state.cfg?.syncMode === 'read-only') {
    const { behind, pendingApply } = readOnlySyncBadgeCounts(state);
    if (behind) parts.push(`${behind} behind`);
    if (pendingApply) parts.push(`${pendingApply} apply`);
    return parts.join(' · ');
  }
  const localCount = state.localUnits.length + state.counts.projectLocalModified;
  if (state.counts.locallyDeleted) parts.push(`${state.counts.locallyDeleted} deleted`);
  if (localCount) parts.push(`${localCount} local`);
  if (state.counts.adoptNew) parts.push(`${state.counts.adoptNew} new`);
  if (state.counts.upstreamUpdates) parts.push(`${state.counts.upstreamUpdates} ${plural(state.counts.upstreamUpdates, 'update')}`);
  return parts.join(' · ');
}

export function computeRecommendation(state) {
  if (!state.initialized) {
    return {
      action: 'onboard',
      label: 'Start Setup Wizard',
      description: 'Guided step-by-step setup for this machine. You can re-run it anytime to update settings.',
      safetyNote: 'Previews every change and asks before writing files or config.',
      mode: 'wizard',
      tone: 'warn',
      headline: 'Workspace is not set up on this machine yet.',
    };
  }
  const isReadOnly = state.cfg?.syncMode === 'read-only';
  if (state.merging) {
    return {
      action: 'conflicts',
      label: `Resolve merge in progress (${state.conflicts.length} ${plural(state.conflicts.length, 'file')})`,
      description: 'Inspect conflicted files and continue or abort the paused Git merge.',
      safetyNote: 'Asks before writing merged content or aborting.',
      mode: 'confirm',
      tone: 'err',
      headline: `Merge paused with ${state.conflicts.length} unresolved ${plural(state.conflicts.length, 'conflict')}.`,
    };
  }
  if (state.totalConflicts > 0) {
    const interactiveConflicts = (state.counts?.skillConflicts ?? 0) + (state.counts?.projectConflicts ?? 0);
    if (interactiveConflicts > 0) {
      return {
        action: 'conflicts',
        label: `Resolve ${interactiveConflicts} ${plural(interactiveConflicts, 'conflict')}`,
        description: 'Open the conflict resolver to inspect, edit, or choose local vs repo.',
        safetyNote: 'Asks before writing or overwriting any local file.',
        mode: 'confirm',
        tone: 'err',
        headline: `${interactiveConflicts} local ${plural(interactiveConflicts, 'conflict')} need review.`,
      };
    }
    return {
      action: 'inspect-conflicts',
      label: `Inspect ${state.totalConflicts} host ${plural(state.totalConflicts, 'conflict')}`,
      description: 'View diffs for protected host extension conflicts.',
      safetyNote: 'Will not overwrite your local files.',
      mode: 'read-only',
      tone: 'warn',
      headline: `${state.totalConflicts} host ${plural(state.totalConflicts, 'conflict')} need review.`,
    };
  }
  if (isReadOnly) {
    if (state.localDirty.length > 0 || state.counts.projectLocalModified > 0) {
      const count = state.localUnits.length + state.counts.projectLocalModified;
      return {
        action: 'diff',
        label: `Inspect ${count} local ${plural(count, 'edit')} (read-only)`,
        badge: 'read-only',
        badgeTone: 'warn',
        description: 'Read-only mode never pushes local edits.',
        safetyNote: 'Will not overwrite or push local edits.',
        mode: 'read-only',
        tone: 'warn',
        headline: 'Local edits exist in managed files.',
      };
    }
    return {
      action: 'sync',
      label: 'Pull & apply remote changes (read-only)',
      description: 'Fetch remote updates and apply locally.',
      safetyNote: 'read-only: pull + apply only.',
      mode: 'confirm',
      tone: state.hasPendingApply ? 'info' : 'ok',
      headline: state.hasPendingApply
        ? 'Pending items are ready to apply.'
        : 'Read-only mode: pull and apply only.',
    };
  }
  if (state.hasPendingSync) {
    const parts = [];
    if (state.localUnits.length) parts.push(`${state.localUnits.length} workspace ${plural(state.localUnits.length, 'unit')}`);
    if (state.counts.projectLocalModified) parts.push(`${state.counts.projectLocalModified} project ${plural(state.counts.projectLocalModified, 'edit')}`);
    if (state.counts.locallyDeleted) parts.push(`${state.counts.locallyDeleted} deleted ${plural(state.counts.locallyDeleted, 'skill')}`);
    const syncBadge = formatSyncBadge(state);
    return {
      action: 'sync',
      label: state.counts.locallyDeleted && !(state.localUnits.length || state.counts.projectLocalModified)
        ? `Sync ${state.counts.locallyDeleted} deleted ${plural(state.counts.locallyDeleted, 'skill')}`
        : 'Sync local changes',
      badge: syncBadge || `${state.localUnits.length + state.counts.projectLocalModified} to sync`,
      badgeTone: 'warn',
      description: 'Preview changes, then sync.',
      safetyNote: 'Asks once before committing or pushing.',
      mode: 'confirm',
      tone: 'info',
      headline: `Unsynced changes: ${parts.join(', ')}.`,
    };
  }
  if (state.hasPendingApply || state.hasAdoptOrLegacy) {
    const count = state.counts.pendingSkills + state.counts.hostPending + state.counts.projectPending
      + state.counts.adoptableSkills + state.counts.legacySkills + state.counts.projectAdoptable;
    return {
      action: 'apply',
      label: `Apply ${count} to sync`,
      description: 'Preview and apply repo items to your AI tools.',
      safetyNote: 'Asks before changing local files.',
      mode: 'confirm',
      tone: 'info',
      headline: `${count} ${plural(count, 'item')} ready to sync locally.`,
    };
  }
  if (state.counts.adoptNew > 0) {
    const n = state.counts.adoptNew;
    return {
      action: 'sync',
      label: `Sync to adopt ${n} new ${plural(n, 'skill')}`,
      badge: `${n} new`,
      badgeTone: 'warn',
      description: 'New skill folders were found in managed skill dirs. Sync copies them into your repo, links them back, commits & pushes.',
      safetyNote: 'Lists every skill it will adopt in the preview and asks once before syncing.',
      mode: 'confirm',
      tone: 'info',
      headline: `Found ${n} new local ${plural(n, 'skill')} that the next sync will adopt.`,
    };
  }
  if (state.onboarding.unenabledTargets.length > 0) {
    const names = state.onboarding.unenabledTargets.map(t => t.alias).join(', ');
    return {
      action: 'onboard',
      label: 'Enable detected AI tools',
      badge: names,
      badgeTone: 'warn',
      description: 'Add detected AI tool skill folders so those tools can see your synced skills too.',
      safetyNote: 'Previews config changes and asks before saving.',
      mode: 'wizard',
      tone: 'warn',
      headline: `Detected AI tools not yet enabled in skillTargets: ${names}.`,
    };
  }
  if (state.onboarding.unboundProjects.length > 0) {
    const names = state.onboarding.unboundProjects.map(p => p.name).join(', ');
    return {
      action: 'projects',
      label: `Bind ${state.onboarding.unboundProjects.length} repo ${plural(state.onboarding.unboundProjects.length, 'project')}`,
      badge: names,
      badgeTone: 'warn',
      description: 'Connect project-scoped skills and rules from your repo to local folders on this machine.',
      safetyNote: 'Asks before binding or projecting files into any project directory.',
      mode: 'confirm',
      tone: 'warn',
      headline: `Repo contains unbound ${plural(state.onboarding.unboundProjects.length, 'project')}: ${names}.`,
    };
  }
  if (state.onboarding.missingEnvProfiles.length > 0) {
    const names = state.onboarding.missingEnvProfiles.map(p => p.profile).join(', ');
    return {
      action: 'env',
      label: `Configure ${state.onboarding.missingEnvProfiles.length} missing secret ${plural(state.onboarding.missingEnvProfiles.length, 'profile')}`,
      badge: names,
      badgeTone: 'warn',
      description: `Set required local-only variables for: ${names} (saved on this machine only, never committed).`,
      safetyNote: 'Uses masked terminal input; secrets never enter Git.',
      mode: 'confirm',
      tone: 'warn',
      headline: `Missing local credentials for ${plural(state.onboarding.missingEnvProfiles.length, 'profile')}: ${names}.`,
    };
  }
  if ((state.counts?.mcpConflicts ?? 0) > 0 || (state.counts?.mcpMissingEnv ?? 0) > 0 || (state.counts?.mcpPending ?? 0) > 0) {
    const mcpConflicts = state.counts?.mcpConflicts ?? 0;
    const mcpMissing = state.counts?.mcpMissingEnv ?? 0;
    const label = mcpConflicts > 0
      ? `Review MCP ${plural(mcpConflicts, 'conflict')}`
      : mcpMissing > 0
        ? `Configure ${mcpMissing} missing MCP ${plural(mcpMissing, 'secret')}`
        : 'Apply pending MCP changes';
    return {
      action: 'mcp',
      label,
      badge: mcpConflicts > 0 ? 'conflict' : (mcpMissing > 0 ? `${mcpMissing} secret missing` : 'to sync'),
      badgeTone: mcpConflicts > 0 ? 'err' : 'warn',
      description: 'Open the MCP Server Templates screen to inspect status, missing env vars, or apply projections.',
      safetyNote: 'Read-only listing; apply previews and asks confirmation.',
      mode: 'read-only',
      tone: mcpConflicts > 0 ? 'err' : 'warn',
      headline: label,
    };
  }
  if (state.counts.upstreamUpdates > 0) {
    const n = state.counts.upstreamUpdates;
    return {
      action: 'sync',
      label: `Sync & pull ${n} upstream ${n === 1 ? 'update' : 'updates'}`,
      badge: `${n} ${plural(n, 'update')}`,
      badgeTone: 'warn',
      description: 'Pull newer upstream skill commits, scan secrets, commit, push, and apply to your AI tools.',
      safetyNote: 'Shows preview and asks confirmation before pulling or pushing.',
      mode: 'confirm',
      tone: 'info',
      headline: `${n} ${plural(n, 'skill')} ${n === 1 ? 'has' : 'have'} upstream updates ready to pull.`,
    };
  }
  return {
    action: 'update',
    label: 'Check upstream GitHub updates',
    description: 'Check whether upstream skill authors published newer commits (read-only first).',
    safetyNote: 'Checks GitHub read-only first; asks confirmation before pulling any updates.',
    mode: 'read-only',
    tone: 'ok',
    headline: 'Everything on this machine is synced and healthy.',
  };
}

function compactRemote(remoteUrl) {
  if (!remoteUrl) return '';
  const cleaned = redactGitCredentials(stripUrlCredentials(remoteUrl)).replace(/\.git$/i, '');
  const ssh = cleaned.match(/^git@([^:]+):(.+)$/);
  if (ssh) return ssh[1] === 'github.com' ? ssh[2] : `${ssh[1]}:${ssh[2]}`;
  try {
    const parsed = new URL(cleaned);
    const path = parsed.pathname.replace(/^\/+/, '');
    if (parsed.hostname === 'github.com' && path) return path;
    if (parsed.protocol === 'file:') {
      const segs = path.split('/').filter(Boolean);
      return segs.slice(-2).join('/') || cleaned;
    }
    return cleaned;
  } catch {
    const norm = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
    const segs = norm.split('/').filter(Boolean);
    if (segs.length >= 2) return segs.slice(-2).join('/');
    return norm;
  }
}

function renderRoundedStatusCard({ version, rightMeta, statusText, statusTone = 'ok', rightLabel = '', columns = 80 }) {
  const boxWidth = Math.max(40, Math.min((Number(columns) || 80) - 2, 88));
  const innerWidth = boxWidth - 2;

  const titlePlain = `─ ◆ agear ${version} `;
  let metaText = rightMeta ? String(rightMeta) : '';
  let metaPlain = metaText ? ` ${metaText} ─` : '─';
  if (titlePlain.length + metaPlain.length > innerWidth) {
    const avail = Math.max(0, innerWidth - titlePlain.length - 3);
    metaText = avail > 0 ? truncateVisible(metaText, avail) : '';
    metaPlain = metaText ? ` ${metaText} ─` : '─';
  }
  const fillCount = Math.max(1, innerWidth - visibleLength(titlePlain) - visibleLength(metaPlain));
  const topLine = `  ${t.muted('╭─')} ${t.accent('◆')} ${t.heading(`agear ${version}`)} ${t.muted('─'.repeat(fillCount))}${metaText ? ` ${t.muted(metaText)} ${t.muted('─')}` : t.muted('─')}${t.muted('╮')}`;

  // Line 2: status left + optional rightLabel aligned cleanly inside borders
  const statusGlyph = statusTone === 'err'
    ? icon.err()
    : (statusTone === 'warn'
      ? t.accent('↑')
      : (statusTone === 'info' ? t.muted('●') : icon.ok()));
  const rightRaw = rightLabel ? String(rightLabel) : '';
  const maxStatusWidth = Math.max(12, innerWidth - 5 - (rightRaw ? visibleLength(rightRaw) + 2 : 0));
  const fittedStatus = visibleLength(statusText) > maxStatusWidth
    ? truncateVisible(statusText, maxStatusWidth)
    : statusText;
  const leftPlainLen = 4 + visibleLength(fittedStatus);
  const rightPlainLen = rightRaw ? visibleLength(rightRaw) + 2 : 0;
  const midGap = Math.max(1, innerWidth - leftPlainLen - rightPlainLen);
  const midLine = `  ${t.muted('│')}  ${statusGlyph} ${fittedStatus}${' '.repeat(midGap)}${rightRaw ? `${t.muted(rightRaw)}  ` : ''}${t.muted('│')}`;

  const botLine = `  ${t.muted(`╰${'─'.repeat(innerWidth)}╯`)}`;
  return [topLine, midLine, botLine];
}

function shortenHome(p) {
  if (!p) return '';
  const home = process.env.HOME;
  if (home && (p === home || p.startsWith(`${home}/`))) {
    return `~${p.slice(home.length)}`;
  }
  return p;
}

function plural(n, singular, pluralForm = `${singular}s`) {
  return n === 1 ? singular : pluralForm;
}

/**
 * R3 Single Source of Truth: compute unified, disjoint counts shared by
 * Status Card, Home menu rows, Skills, Projects, MCP, Secrets, and Doctor.
 *
 * Invariants:
 *   toSync === skills.toSync + projects.toSync + mcp.toSync + hostsToSync
 *   missingSecrets === secrets.missing
 */
export function computeState(state) {
  const c = state?.counts ?? {};
  const isReadOnly = state?.cfg?.syncMode === 'read-only';
  const conflicts = Number(state?.totalConflicts ?? 0);
  const totalSkills = Number(c.totalSkills ?? 0);
  const pendingSkills = Number(c.pendingSkills ?? 0)
    + Number(c.adoptableSkills ?? 0)
    + Number(c.legacySkills ?? 0);
  const rawSkillsToSync = pendingSkills
    + (isReadOnly ? 0 : (Number(c.adoptNew ?? 0) + Number(c.locallyDeleted ?? 0) + Number(state?.localUnits?.length ?? 0)));
  // Object-level unique cap: a skill that both has a local edit and needs linking counts as 1 skill to sync.
  const skillsCeiling = totalSkills + (isReadOnly ? 0 : (Number(c.adoptNew ?? 0) + Number(c.locallyDeleted ?? 0)));
  const skillsToSync = totalSkills > 0 || skillsCeiling > 0
    ? Math.min(skillsCeiling, rawSkillsToSync)
    : rawSkillsToSync;
  const projectsTotal = Number(c.totalProjectSkills ?? 0);
  const rawProjectsToSync = Number(c.projectPending ?? 0)
    + Number(c.projectAdoptable ?? 0)
    + (isReadOnly ? 0 : Number(c.projectLocalModified ?? 0));
  const projectsToSync = projectsTotal > 0 ? Math.min(projectsTotal, rawProjectsToSync) : rawProjectsToSync;
  const mcpTotal = Number(c.mcpServers ?? 0);
  const rawMcpToSync = Number(c.mcpPending ?? 0);
  const mcpToSync = mcpTotal > 0 ? Math.min(mcpTotal, rawMcpToSync) : rawMcpToSync;
  const hostsToSync = Number(c.hostPending ?? 0);
  const toSync = skillsToSync + projectsToSync + mcpToSync + hostsToSync;

  const missingProfiles = Array.isArray(state?.onboarding?.missingEnvProfiles)
    ? state.onboarding.missingEnvProfiles
    : [];
  const missingSecrets = missingProfiles.length;
  const mcpMissingSecrets = Number(c.mcpMissingEnv ?? 0);
  const updates = isReadOnly ? 0 : Number(c.upstreamUpdates ?? 0);
  const behind = Number(c.behind ?? state?.syncCounts?.behind ?? 0);

  return {
    conflicts,
    toSync,
    missingSecrets,
    updates,
    behind,
    isReadOnly,
    hostsToSync,
    skills: {
      total: totalSkills,
      toSync: skillsToSync,
      conflicts: Number(c.skillConflicts ?? 0),
    },
    projects: {
      bound: Number(c.boundProjects ?? 0),
      totalSkills: projectsTotal,
      toSync: projectsToSync,
      conflicts: Number(c.projectConflicts ?? 0),
      untracked: Number(c.projectUntrackedSkills ?? 0),
      unbound: Number(state?.onboarding?.unboundProjects?.length ?? 0),
    },
    mcp: {
      total: mcpTotal,
      toSync: mcpToSync,
      missingSecrets: mcpMissingSecrets,
      conflicts: Number(c.mcpConflicts ?? 0),
    },
    secrets: {
      missing: missingSecrets,
      removed: Number(c.danglingEnvProfiles ?? 0),
    },
  };
}

export function renderDashboardHeader(state, version, opts = {}) {
  const columns = Number(opts.columns) || 80;
  const updateLine = opts.updateInfo?.latestVersion
    ? `  ${t.muted('Update')}  ${t.muted(`v${String(opts.updateInfo.currentVersion ?? version).replace(/^v/i, '')} ${SYMBOLS.arrow}`)} ${t.accent(`v${String(opts.updateInfo.latestVersion).replace(/^v/i, '')}`)} ${t.muted('· run')} ${style.cmd('agear self-update')}`
    : null;

  if (!state.initialized) {
    const hostsCount = state.counts.detectedHostsCount ?? 0;
    const localSkills = state.counts.scatteredLocalSkills ?? 0;
    const tokens = state.counts.estimatedTokens ?? 0;
    const card = renderRoundedStatusCard({
      version,
      rightMeta: '● not initialized',
      statusText: 'Read-only scan · 0 files modified',
      statusTone: 'info',
      rightLabel: `${hostsCount} ${plural(hostsCount, 'host')} · ${localSkills} ${plural(localSkills, 'skill')} · ~${tokens}t`,
      columns,
    });
    return [...card, ...(updateLine ? [updateLine] : [])];
  }

  if (state.consumerMode) {
    const n = state.externalSources?.length ?? 0;
    const tokens = state.counts.estimatedTokens ?? 0;
    const card = renderRoundedStatusCard({
      version,
      rightMeta: `● consumer · ${n} ${plural(n, 'source')} · ~${tokens}t`,
      statusText: 'Consumer mode active',
      statusTone: 'ok',
      rightLabel: `${state.counts.totalSkills} ${plural(state.counts.totalSkills, 'skill')}`,
      columns,
    });
    return [...card, ...(updateLine ? [updateLine] : [])];
  }

  const shortRepo = state.remoteUrl
    ? compactRemote(state.remoteUrl)
    : (state.cfg.repoPath ? displayPath(state.cfg.repoPath) : 'local');
  const unified = computeState(state);
  const isReadOnly = unified.isReadOnly;
  const branchTag = isReadOnly ? `${state.branch} read-only` : state.branch;
  const estTokens = state.counts.estimatedTokens ?? 0;
  const rightMeta = `● ${branchTag} · ${state.counts.totalSkills} global · ${state.counts.boundProjects} proj · ~${estTokens}t`;

  const segments = [];
  let severity = 'ok';
  if (unified.conflicts > 0) {
    severity = 'err';
    segments.push(`${unified.conflicts} ${plural(unified.conflicts, 'conflict')}`);
  }
  if (unified.toSync > 0) {
    if (severity === 'ok') severity = 'warn';
    segments.push(`${unified.toSync} to sync`);
  } else if (isReadOnly && unified.behind > 0) {
    if (severity === 'ok') severity = 'warn';
    segments.push(`${unified.behind} behind`);
  }
  if (unified.missingSecrets > 0) {
    if (severity === 'ok') severity = 'warn';
    segments.push(`${unified.missingSecrets} ${plural(unified.missingSecrets, 'secret')} missing`);
  }
  if (segments.length === 0 && unified.updates > 0) {
    severity = 'warn';
    segments.push(`${unified.updates} ${plural(unified.updates, 'update')}`);
  }

  const statusText = segments.length === 0
    ? 'all synced'
    : segments.slice(0, 3).join(' · ');
  const rightLabel = state.remoteUrl
    ? `remote: ${truncateVisible(shortRepo, 28)}`
    : `local: ${truncateVisible(shortRepo, 28)}`;

  const card = renderRoundedStatusCard({
    version,
    rightMeta,
    statusText,
    statusTone: severity,
    rightLabel,
    columns,
  });
  return [...card, ...(updateLine ? [updateLine] : [])];
}

export function buildDashboardMenuItems(state) {
  const rec = computeRecommendation(state);
  const badgeIf = (n, text, tone = 'warn') => {
    if (!n) return {};
    return { badge: text, badgeTone: tone };
  };

  if (!state.initialized) {
    return [
      { separator: 'First-Run Home' },
      {
        value: 'doctor',
        label: 'View read-only diagnostics',
        mode: 'read-only',
        safetyBadge: '[Read-only · no files modified]',
        description: 'Inspect detected AI hosts, scattered skills, duplicates, and estimated context tokens inside the TUI.',
        safetyNote: 'Zero files are created, modified, or uploaded.',
      },
      {
        value: 'onboard',
        label: 'Start guided setup',
        recommended: true,
        mode: 'wizard',
        safetyBadge: '[Preview first · confirms before writing]',
        description: 'Launch the 2-step setup wizard to connect a Git repo and choose AI hosts. Cancelable at any step.',
        safetyNote: 'No files are written until you finish setup.',
      },
      {
        value: 'join',
        label: 'Join a shared/team skills repo',
        mode: 'wizard',
        safetyBadge: '[Consumer mode · no personal repo needed]',
        description: 'Join an external shared/team or standalone project skills repo in read-only consumer mode.',
        safetyNote: 'No personal Git repo is created or required.',
      },
      {
        value: 'quit',
        label: 'Exit',
        mode: 'read-only',
        safetyBadge: '[Read-only · no files modified]',
        description: 'Leave the interactive interface without modifying anything.',
      },
    ];
  }

  const unified = computeState(state);
  const isReadOnly = unified.isReadOnly;
  const roParts = isReadOnly ? readOnlySyncBadgeCounts(state) : null;
  const missingEnvCount = unified.secrets.missing;
  const staleEnvCount = unified.secrets.removed;
  const envBadgeParts = [
    ...(missingEnvCount ? [`${missingEnvCount} missing`] : []),
    ...(staleEnvCount ? [`${staleEnvCount} removed`] : []),
  ];
  const unenabledCount = state.onboarding.unenabledTargets.length;

  const hasConflictAttention = Boolean(state.merging || unified.conflicts > 0);
  const items = [];

  if (hasConflictAttention) {
    items.push({
      value: rec.action,
      label: state.merging
        ? `Resolve ${state.conflicts.length} merge ${plural(state.conflicts.length, 'conflict')}`
        : `Resolve ${unified.conflicts} ${plural(unified.conflicts, 'conflict')}`,
      recommended: true,
      mode: rec.mode,
      description: rec.description,
    });
  }

  const syncBadge = isReadOnly
    ? (roParts?.total > 0 ? formatSyncBadge(state) : 'read-only')
    : (unified.toSync > 0
      ? `${unified.toSync} to sync`
      : (unified.updates > 0 ? `${unified.updates} ${plural(unified.updates, 'update')}` : 'up to date'));
  const syncTone = isReadOnly
    ? (roParts?.total > 0 ? 'warn' : 'muted')
    : ((unified.toSync > 0 || unified.updates > 0) ? 'warn' : 'muted');

  const skillsParts = [`${unified.skills.total}`];
  if (unified.skills.toSync > 0) skillsParts.push(`${unified.skills.toSync} to sync`);
  if (unified.skills.conflicts > 0) skillsParts.push(`${unified.skills.conflicts} ${plural(unified.skills.conflicts, 'conflict')}`);
  const skillsTone = unified.skills.conflicts > 0 ? 'err' : (unified.skills.toSync > 0 ? 'warn' : 'muted');

  const projParts = [`${unified.projects.bound} bound`];
  if (unified.projects.toSync > 0) projParts.push(`${unified.projects.toSync} to sync`);
  if (unified.projects.untracked > 0) projParts.push(`${unified.projects.untracked} untracked`);
  if (unified.projects.unbound > 0) projParts.push(`${unified.projects.unbound} unbound`);
  const projTone = unified.projects.conflicts > 0
    ? 'err'
    : (unified.projects.toSync > 0 || unified.projects.untracked > 0 || unified.projects.unbound > 0 ? 'warn' : 'muted');

  const mcpParts = [`${unified.mcp.total}`];
  if (unified.mcp.toSync > 0) mcpParts.push(`${unified.mcp.toSync} to sync`);
  if (unified.mcp.missingSecrets > 0) mcpParts.push(`${unified.mcp.missingSecrets} ${plural(unified.mcp.missingSecrets, 'secret')} missing`);
  if (unified.mcp.conflicts > 0) mcpParts.push(`${unified.mcp.conflicts} ${plural(unified.mcp.conflicts, 'conflict')}`);
  const mcpTone = unified.mcp.conflicts > 0
    ? 'err'
    : (unified.mcp.missingSecrets > 0 || unified.mcp.toSync > 0 ? 'warn' : 'muted');

  items.push(
    {
      value: 'sync',
      label: 'Sync',
      badge: syncBadge,
      badgeTone: syncTone,
      mode: 'confirm',
      description: isReadOnly
        ? 'read-only: pull and apply only.'
        : 'Preview changes, then sync with your repo.',
    },
    {
      value: 'update',
      label: 'Update from GitHub',
      ...(unified.updates > 0
        ? badgeIf(unified.updates, `${unified.updates} ${plural(unified.updates, 'update')}`, 'warn')
        : { badge: 'upstream skills', badgeTone: 'muted' }),
      mode: 'read-only',
      description: 'Pull newer versions of tracked GitHub skills.',
    },
    { spacer: true },
    {
      value: 'browse',
      label: 'Skills',
      badge: skillsParts.join(' · '),
      badgeTone: skillsTone,
      mode: 'read-only',
      description: 'Browse, add, edit, move, or remove skills.',
    },
    {
      value: 'projects',
      label: 'Projects',
      badge: projParts.join(' · '),
      badgeTone: projTone,
      mode: 'confirm',
      description: 'Manage bound project folders and skills.',
    },
    {
      value: 'mcp',
      label: 'MCP',
      badge: mcpParts.join(' · '),
      badgeTone: mcpTone,
      mode: 'read-only',
      description: 'Manage MCP servers and host projections.',
    },
    { spacer: true },
    {
      value: 'doctor',
      label: 'Doctor',
      ...(() => {
        if (unified.conflicts > 0) {
          return badgeIf(unified.conflicts, `${unified.conflicts} ${plural(unified.conflicts, 'conflict')}`, 'err');
        }
        const docAttn = (unified.toSync > 0 ? 1 : 0)
          + (unified.missingSecrets > 0 ? 1 : 0)
          + ((unified.mcp.toSync > 0 || unified.mcp.missingSecrets > 0) ? 1 : 0);
        if (docAttn > 0) {
          return badgeIf(docAttn, `${docAttn} need attention`, 'warn');
        }
        return { badge: 'health & tokens', badgeTone: 'muted' };
      })(),
      mode: 'read-only',
      description: 'Check workspace health, duplicates, and tokens.',
    },
    {
      value: 'env',
      label: 'Secrets',
      ...(envBadgeParts.length
        ? { badge: envBadgeParts.join(' · '), badgeTone: 'warn' }
        : { badge: 'this machine only', badgeTone: 'muted' }),
      mode: 'confirm',
      description: 'Manage credentials stored on this machine only.',
    },
    {
      value: 'settings',
      label: 'Settings ›',
      ...(unenabledCount
        ? badgeIf(unenabledCount, `${unenabledCount} unenabled`, 'warn')
        : { badge: 'AI tools · repo · updates', badgeTone: 'muted' }),
      mode: 'read-only',
      description: 'AI tools, repo setup, completion, and updates.',
    },
    {
      value: 'quit',
      label: 'Exit',
      mode: 'read-only',
      description: 'Exit the dashboard.',
    },
  );

  return items;
}
