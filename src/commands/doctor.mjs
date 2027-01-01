import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { knownSkillTargets, loadApplied, loadConfig } from '../core/config.mjs';
import { buildEnvLookup, evaluateProfile, loadAllEnvProfiles } from '../core/env.mjs';
import { SCHEMA_VERSION } from '../core/errors.mjs';
import {
  aheadBehind,
  conflictFiles,
  currentBranch,
  dirtyPaths,
  fetchRemote,
  fetchRemoteAsync,
  getGitVersion,
  getRemoteUrl,
  hasHead,
  isGitAuthError,
  isGitRepo,
  isHttpsGitHubUrl,
  mergeInProgress,
  redactGitCredentials,
  remoteRefExists,
  runGit,
  runWithGitCache,
  validateGitRemoteUrl,
} from '../core/git.mjs';
import { inspectOnboarding } from '../core/onboarding.mjs';
import { directoryHash, isValidId } from '../core/safety.mjs';
import { readSourceManifest, sourceCacheDir } from '../core/sources.mjs';
import { summarizeSkillsTokenFootprint } from '../core/skill-meta.mjs';
import { callout, formatSampleList, icon, plural, section, stripControlChars, style } from '../core/ui.mjs';
import {
  detectDuplicateWorkspaceSkills,
  detectShadowedGlobalSkills,
  formatDuplicateWorkspaceSkillsText,
  formatDuplicateWorkspaceSkillWarnings,
  formatShadowedGlobalSkillsLine,
} from '../core/workspace-skills.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { inspectMcp } from '../hosts/mcp.mjs';
import { auditBoundProjects, discoverRepoProjects, inspectProjects } from '../hosts/projects.mjs';
import {
  auditLocalSkills,
  discoverRepoSkills,
  findUnenabledSkillTargets,
  inspectSkills,
  normalizeSkillLedger,
  skillTargetPhysicalKey,
  uniqueUntrackedSkills,
} from '../hosts/skills.mjs';

function parseNodeMajor(rawVersion) {
  const cleaned = String(rawVersion ?? '').trim().replace(/^v/i, '');
  const major = Number(cleaned.split('.')[0]);
  return { cleaned, major };
}

function formatCheckLine(check, titleWidth) {
  const badge = check.status === 'pass'
    ? icon.ok()
    : check.status === 'warn'
      ? icon.warn()
      : icon.err();
  const paddedTitle = check.title.padEnd(titleWidth);
  const titleStyled = check.status === 'fail'
    ? style.red(paddedTitle)
    : check.status === 'warn'
      ? style.yellow(paddedTitle)
      : style.white(paddedTitle);
  const detailStyled = check.status === 'fail'
    ? style.red(check.detail)
    : check.status === 'warn'
      ? style.yellow(check.detail)
      : style.dim(check.detail);
  return `  ${badge} ${titleStyled}  ${detailStyled}`;
}

function summarizeChecks(checks) {
  const summary = { pass: 0, warn: 0, fail: 0, total: checks.length };
  for (const c of checks) {
    if (c.status === 'pass') summary.pass += 1;
    else if (c.status === 'warn') summary.warn += 1;
    else if (c.status === 'fail') summary.fail += 1;
  }
  return summary;
}

function formatDoctorText(checks, summary) {
  const summaryParts = [
    style.ok(`${summary.pass} passed`),
    summary.warn ? style.yellow(`${summary.warn} warning(s)`) : style.dim('0 warnings'),
    summary.fail ? style.red(`${summary.fail} failed`) : style.dim('0 failed'),
  ].join(style.dim(' · '));

  const titleWidth = Math.max(20, ...checks.map(c => c.title.length));
  const lines = [
    `${section('agear doctor')} ${style.dim('—')} ${summaryParts}`,
    '',
    ...checks.map(c => formatCheckLine(c, titleWidth)),
  ];

  const actionItems = checks.filter(c => c.status !== 'pass' && c.fix);
  if (actionItems.length > 0) {
    const remediationLines = actionItems.map(c => {
      const label = c.status === 'fail' ? style.red(c.title) : style.yellow(c.title);
      return `${icon.bullet()} ${label}: ${style.cmd(c.fix)}`;
    });
    lines.push('', callout('Remediation', remediationLines, summary.fail > 0 ? 'err' : 'warn'));
  } else {
    lines.push('', `${icon.ok()} ${style.green(`All ${summary.total} diagnostic checks passed.`)}`);
  }

  return lines.join('\n');
}

function formatSkillsMetadataLines(estimate) {
  if (!estimate) return [];
  const countStr = String(estimate.skill_count);
  const tokensStr = estimate.estimated_metadata_tokens.toLocaleString('en-US');
  const lines = [
    `${icon.info()} ${style.white('Global skills metadata:')} ${style.white(`${countStr} unique`)} ${style.dim(`(~${tokensStr} tokens est. per session)`)}`,
  ];
  if (estimate.suggest_project_split) {
    const top = (estimate.top_heavy_skills ?? []).slice(0, 3);
    if (top.length > 0) {
      const topList = top
        .map(s => `${style.white(s.id)} ${style.dim(`(~${s.estimated_tokens})`)}`)
        .join(style.dim(', '));
      lines.push(`  ${style.dim('Top heavy skills:')} ${topList}`);
    }
    lines.push(
      `  ${style.dim('Consider moving project-specific skills into bound projects with')} ${style.cmd('agear project add .')} ${style.dim('/')} ${style.cmd('agear project move')}`,
    );
  }
  return lines;
}

export function collectSkillInventory(cfg, repoInitialized, { platform = process.platform, repoSkills = null, recordedSkills = null, hashCache = new Map() } = {}) {
  const configuredTargets = Array.isArray(cfg?.skillTargets) ? cfg.skillTargets.filter(Boolean) : [];
  const recordedByTarget = recordedSkills ? normalizeSkillLedger(recordedSkills, configuredTargets[0]) : {};
  const known = knownSkillTargets();
  const configuredKeys = new Set(configuredTargets.map(t => skillTargetPhysicalKey(t, { platform })));

  const candidateTargets = [];
  for (const k of known) {
    const key = skillTargetPhysicalKey(k.path, { platform });
    const enabled = configuredKeys.has(key);
    if (enabled || k.detected) {
      candidateTargets.push({ alias: k.alias, path: k.path, enabled, detected: Boolean(k.detected), key });
    }
  }
  for (const t of configuredTargets) {
    const key = skillTargetPhysicalKey(t, { platform });
    const matchedKnown = known.find(k => skillTargetPhysicalKey(k.path, { platform }) === key);
    candidateTargets.push({
      alias: matchedKnown?.alias ?? 'custom',
      path: t,
      enabled: true,
      detected: existsSync(t) || Boolean(matchedKnown?.detected),
      key,
    });
  }

  // Deduplicate scanned targets by physical path so symlinked targets are never double-counted.
  const byPhysKey = new Map();
  for (const cand of candidateTargets) {
    const st = safeLstat(cand.path);
    const isSym = Boolean(st?.isSymbolicLink());
    const existing = byPhysKey.get(cand.key);
    if (!existing) {
      byPhysKey.set(cand.key, {
        alias: cand.alias,
        path: cand.path,
        physKey: cand.key,
        enabled: cand.enabled,
        detected: cand.detected,
        isSym,
      });
    } else {
      existing.enabled = existing.enabled || cand.enabled;
      existing.detected = existing.detected || cand.detected;
      if (existing.isSym && !isSym) {
        existing.path = cand.path;
        existing.alias = cand.alias;
        existing.isSym = false;
      } else if (existing.alias === 'custom' && cand.alias !== 'custom') {
        existing.alias = cand.alias;
      }
    }
  }

  const instancesById = new Map();
  const recordInstance = (id, physDir) => {
    const physKey = skillTargetPhysicalKey(physDir, { platform });
    let rec = instancesById.get(id);
    if (!rec) {
      rec = { physKeys: new Set(), skillDir: physDir };
      instancesById.set(id, rec);
    }
    rec.physKeys.add(physKey);
  };

  const resolveManagedCopyTarget = (target, name, resolvedDir) => {
    if (!recordedSkills) return null;
    const candidates = [];
    const direct = recordedByTarget?.[target.path]?.[name];
    if (direct) candidates.push(direct);
    for (const [recTarget, map] of Object.entries(recordedByTarget ?? {})) {
      if (!map || typeof map !== 'object' || recTarget === target.path) continue;
      if (skillTargetPhysicalKey(recTarget, { platform }) === target.physKey && map[name]) {
        candidates.push(map[name]);
      }
    }
    const copyCandidates = candidates.filter(rec => rec?.mode === 'copy' && typeof rec.target === 'string' && rec.target);
    if (!copyCandidates.length) return null;
    let localHash;
    try {
      localHash = directoryHash(resolvedDir, { cache: hashCache });
    } catch {
      return null;
    }
    for (const rec of copyCandidates) {
      let targetStat = null;
      try {
        targetStat = safeLstat(rec.target);
      } catch {
        targetStat = null;
      }
      if (!targetStat || !targetStat.isDirectory()) continue;
      if (typeof rec.treeHash === 'string' && localHash === rec.treeHash) {
        return rec.target;
      }
      try {
        if (localHash === directoryHash(rec.target, { cache: hashCache })) {
          return rec.target;
        }
      } catch {
        // Ignore unreadable target while checking remaining candidates.
      }
    }
    return null;
  };

  if (repoInitialized && Array.isArray(repoSkills)) {
    for (const s of repoSkills) {
      recordInstance(s.id, s.path);
    }
  }

  const scanned_targets = [];
  for (const target of byPhysKey.values()) {
    let skill_count = 0;
    if (existsSync(target.path)) {
      let names = [];
      try {
        names = readdirSync(target.path).sort();
      } catch {
        names = [];
      }
      for (const name of names) {
        if (name.startsWith('.') || !isValidId(name)) continue;
        const entryPath = join(target.path, name);
        let entryStat;
        try {
          entryStat = safeLstat(entryPath);
        } catch {
          continue;
        }
        if (!entryStat) continue;
        const resolved = entryStat.isSymbolicLink() ? safeRealpath(entryPath) : entryPath;
        if (!resolved) continue;
        let resolvedStat;
        try {
          resolvedStat = safeLstat(resolved);
        } catch {
          continue;
        }
        if (!resolvedStat || !resolvedStat.isDirectory()) continue;
        if (!existsSync(join(resolved, 'SKILL.md'))) continue;
        skill_count += 1;
        const instanceDir = !entryStat.isSymbolicLink()
          ? (resolveManagedCopyTarget(target, name, resolved) ?? resolved)
          : resolved;
        recordInstance(name, instanceDir);
      }
    }
    scanned_targets.push({
      alias: target.alias,
      path: target.path,
      enabled: target.enabled,
      detected: target.detected,
      skill_count,
    });
  }

  let total_instances = 0;
  const duplicate_skill_ids = [];
  const uniqueSkillEntries = [];
  for (const [id, rec] of [...instancesById.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    total_instances += rec.physKeys.size;
    if (rec.physKeys.size > 1) {
      duplicate_skill_ids.push(id);
    }
    uniqueSkillEntries.push({ id, skillDir: rec.skillDir });
  }

  const unique_skills = instancesById.size;
  return {
    inventory: {
      initialized: Boolean(repoInitialized),
      scanned_targets,
      total_instances,
      unique_skills,
      duplicate_instances: Math.max(0, total_instances - unique_skills),
      duplicate_skill_ids,
    },
    uniqueSkillEntries,
  };
}

function addSkillTargetAndHygieneChecks(addCheck, cfg, repoInitialized, ledger = null, opts = {}, inventory = null, { repoSkillIds = null, hashCache = null } = {}) {
  const configuredTargets = cfg?.skillTargets ?? [];
  const unenabled = findUnenabledSkillTargets(configuredTargets, knownSkillTargets(), { platform: opts?.platform });
  if (unenabled.length > 0) {
    addCheck({
      id: 'skills.targets',
      title: 'Skill targets',
      status: 'warn',
      detail: `Configured: ${configuredTargets.join(', ')}; detected but not enabled: ${unenabled.map(t => t.alias).join(', ')}`,
      ...(repoInitialized ? { fix: 'agear config set skillTargets all-detected' } : {}),
    });
  } else {
    addCheck({
      id: 'skills.targets',
      title: 'Skill targets',
      status: 'pass',
      detail: `${configuredTargets.length} configured target(s): ${configuredTargets.join(', ')}`,
    });
  }

  const scanTargets = repoInitialized
    ? configuredTargets
    : (inventory?.scanned_targets?.map(t => t.path) ?? configuredTargets);
  const repoLookup = repoInitialized ? cfg.repoPath : join(cfg.repoPath, '__uninitialized__');
  const audit = auditLocalSkills(repoLookup, scanTargets, {
    ignoredSkills: cfg.ignoredSkills,
    recordedSkills: ledger?.skills ?? null,
    externalSources: ledger?.sources ?? null,
    repoSkillIds,
    hashCache,
  });
  const uniqueUntracked = uniqueUntrackedSkills(audit.untrackedSkills);
  if (uniqueUntracked.length > 0 || audit.invalidEntries.length > 0) {
    const parts = [];
    if (uniqueUntracked.length > 0) {
      if (repoInitialized) {
        parts.push(`${uniqueUntracked.length} untracked, adopted on next sync (${formatSampleList(uniqueUntracked, 4, s => s.id)})`);
      } else {
        const dupNote = inventory?.duplicate_instances > 0
          ? `; ${inventory.duplicate_instances} duplicate instance(s)`
          : '';
        parts.push(`${uniqueUntracked.length} existing skill(s) across ${inventory?.scanned_targets?.length ?? scanTargets.length} target(s)${dupNote} (${formatSampleList(uniqueUntracked, 4, s => s.id)})`);
      }
    }
    if (audit.invalidEntries.length > 0) {
      parts.push(`${audit.invalidEntries.length} messy (${formatSampleList(audit.invalidEntries, 4, e => `${e.name}:${e.reason}`)})`);
    }
    addCheck({
      id: 'skills.hygiene',
      title: 'Local skills hygiene',
      status: 'warn',
      detail: parts.join('; '),
      ...(repoInitialized
        ? {
            fix: uniqueUntracked.length > 0
              ? 'agear sync (or agear ignore <id>)'
              : `Clean invalid entries in ${configuredTargets.join(', ')}`,
          }
        : {}),
    });
  } else {
    addCheck({
      id: 'skills.hygiene',
      title: 'Local skills hygiene',
      status: 'pass',
      detail: 'No untracked skills or messy entries found',
    });
  }
}

function addHostChecks(addCheck, cfg, ledger, repoInitialized) {
  const detectedHosts = Object.keys(HOST_PROJECTORS).filter(h => HOST_PROJECTORS[h].isAvailable());
  addCheck({
    id: 'hosts.detected',
    title: 'Host CLIs',
    status: 'pass',
    detail: detectedHosts.length > 0
      ? `Detected ${detectedHosts.length}: ${detectedHosts.join(', ')}`
      : 'None detected on PATH (omp, pi, dsh-tui, codex, opencode); skills-only mode',
  });

  if (!repoInitialized) return;

  const hosts = activeHosts(cfg);
  const allItems = [];
  for (const host of hosts) {
    const inspected = HOST_PROJECTORS[host].inspect(cfg.repoPath, ledger)
      .filter(i => i.status !== 'ledger-orphan');
    for (const item of inspected) {
      allItems.push({ ...item, host });
    }
  }

  const conflicts = allItems.filter(i => i.status === 'unmanaged-conflict');
  const pending = allItems.filter(i =>
    ['needs-install', 'needs-relink', 'needs-refresh', 'code-updated', 'stale-removed'].includes(i.status)
  );

  if (conflicts.length > 0) {
    addCheck({
      id: 'hosts.extensions',
      title: 'Host extensions',
      status: 'fail',
      detail: `${conflicts.length} unmanaged ${conflicts.length === 1 ? 'conflict' : 'conflicts'}: ${formatSampleList(conflicts, 4, i => `${i.host}/${i.id}`)}`,
      fix: 'agear apply --dry-run',
    });
  } else if (pending.length > 0) {
    addCheck({
      id: 'hosts.extensions',
      title: 'Host extensions',
      status: 'warn',
      detail: `${pending.length} pending projection(s): ${formatSampleList(pending, 4, i => `${i.host}/${i.id} (${i.status})`)}`,
      fix: 'agear apply',
    });
  } else {
    addCheck({
      id: 'hosts.extensions',
      title: 'Host extensions',
      status: 'pass',
      detail: allItems.length > 0
        ? `${allItems.length} extension(s) synced across ${hosts.join(', ')}`
        : hosts.length > 0
          ? `0 extensions in workspace (${hosts.join(', ')})`
          : 'No active host CLIs configured',
    });
  }
}

function addSkillProjectionCheck(addCheck, cfg, ledger, { repoSkills = null, hashCache = null } = {}) {
  const inspected = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets, { repoSkills, hashCache })
    .filter(s => s.status !== 'ledger-orphan');
  const conflicts = inspected.filter(s => s.status === 'unmanaged-conflict');
  const pending = inspected.filter(s => ['needs-link', 'needs-copy-update', 'updated', 'stale-removed'].includes(s.status));
  const adoptable = inspected.filter(s => s.status === 'adoptable');
  const legacy = inspected.filter(s => s.status === 'legacy-managed');
  const uniqueById = list => {
    const map = new Map();
    for (const item of list) {
      if (!map.has(item.id)) map.set(item.id, item);
    }
    return [...map.values()];
  };
  const uniqConflicts = uniqueById(conflicts);
  const uniqPending = uniqueById(pending);
  const uniqAdoptable = uniqueById(adoptable);
  const uniqLegacy = uniqueById(legacy);
  const uniqTotal = uniqueById(inspected);
  const uniqCopies = uniqueById(inspected.filter(s => s.managedMode === 'copy' && s.status !== 'unmanaged-conflict'));

  if (uniqConflicts.length > 0) {
    addCheck({
      id: 'skills.projection',
      title: 'Skill projections',
      status: 'fail',
      detail: `${uniqConflicts.length} unmanaged ${uniqConflicts.length === 1 ? 'conflict' : 'conflicts'}: ${formatSampleList(uniqConflicts, 4, c => c.id)}`,
      fix: 'agear apply --dry-run',
    });
  } else if (uniqPending.length > 0) {
    addCheck({
      id: 'skills.projection',
      title: 'Skill projections',
      status: 'warn',
      detail: `${uniqPending.length} pending skill ${plural(uniqPending.length, 'projection')}: ${formatSampleList(uniqPending, 4, s => s.id)}`,
      fix: 'agear apply',
    });
  } else if (uniqAdoptable.length > 0) {
    addCheck({
      id: 'skills.projection',
      title: 'Skill projections',
      status: 'warn',
      detail: `${uniqAdoptable.length} adoptable local skill(s): ${formatSampleList(uniqAdoptable, 4, s => s.id)}`,
      fix: 'agear apply --adopt',
    });
  } else if (uniqLegacy.length > 0) {
    addCheck({
      id: 'skills.projection',
      title: 'Skill projections',
      status: 'warn',
      detail: `${uniqLegacy.length} legacy v1 symlink(s): ${formatSampleList(uniqLegacy, 4, s => s.id)}`,
      fix: 'agear apply',
    });
  } else {
    addCheck({
      id: 'skills.projection',
      title: 'Skill projections',
      status: 'pass',
      detail: uniqTotal.length > 0
        ? `${uniqTotal.length} skill(s) synced across ${cfg.skillTargets.length} target(s)`
          + (uniqCopies.length > 0 ? ` (${uniqCopies.length} managed copy; agear apply retries junctions when available)` : '')
        : 'No skills in workspace',
    });
  }
}

function addProjectChecks(addCheck, cfg, ledger, onboarding, { repoProjects = null, repoProjectSkills = null, hashCache = null } = {}) {
  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger, { repoProjects, hashCache });
  const projectAudit = auditBoundProjects(cfg.repoPath, cfg, { repoProjectSkills, hashCache });
  const missingLocal = projectReports.filter(pr => pr.missingLocalDir);
  const missingRepo = projectReports.filter(pr => pr.missingInRepo);
  const collectItems = statuses => projectReports.flatMap(pr =>
    pr.items.filter(i => statuses.includes(i.status)).map(i => `${pr.name}/${i.id}`)
  );
  const conflicts = collectItems(['unmanaged-conflict', 'symlink-escape']);
  const localModified = collectItems(['local-modified']);
  const needsApply = collectItems(['needs-copy', 'needs-update', 'stale-removed']);
  const needsAdopt = collectItems(['adoptable', 'adoptable-symlink', 'legacy-dir-symlink']);

  const projectIssues = [];
  if (missingLocal.length > 0) {
    projectIssues.push({
      severity: 'fail',
      detail: `Missing local directory for ${formatSampleList(missingLocal, 4, p => `${p.name} (${p.localDir})`)}`,
      fix: `agear project bind ${missingLocal[0].name} <local-dir>`,
    });
  }
  if (conflicts.length > 0) {
    projectIssues.push({
      severity: 'fail',
      detail: `${conflicts.length} project ${conflicts.length === 1 ? 'conflict' : 'conflicts'}: ${formatSampleList(conflicts, 4)}`,
      fix: 'agear apply --dry-run',
    });
  }
  if (localModified.length > 0) {
    projectIssues.push({
      severity: 'warn',
      detail: `${localModified.length} unharvested local edit(s): ${formatSampleList(localModified, 4)}`,
      fix: 'agear sync',
    });
  }
  if (needsApply.length > 0) {
    projectIssues.push({
      severity: 'warn',
      detail: `${needsApply.length} pending projection(s): ${formatSampleList(needsApply, 4)}`,
      fix: 'agear apply',
    });
  }
  if (needsAdopt.length > 0) {
    projectIssues.push({
      severity: 'warn',
      detail: `${needsAdopt.length} adoptable item(s): ${formatSampleList(needsAdopt, 4)}`,
      fix: 'agear apply --adopt',
    });
  }
  if (projectAudit.untrackedSkills.length > 0) {
    const firstProj = projectAudit.untrackedSkills[0].project;
    projectIssues.push({
      severity: 'warn',
      detail: `${projectAudit.untrackedSkills.length} untracked local project skill(s), adopted on next sync: ${formatSampleList(projectAudit.untrackedSkills, 4, s => `${s.project}/${s.id}`)}`,
      fix: `agear sync (or agear ignore project/${firstProj}/<id>)`,
    });
  }
  if (projectAudit.invalidEntries.length > 0) {
    projectIssues.push({
      severity: 'warn',
      detail: `${projectAudit.invalidEntries.length} messy project skill entry(s): ${formatSampleList(projectAudit.invalidEntries, 4, e => `${e.project}/${e.name}:${e.reason}`)}`,
      fix: `Clean invalid entries in ${formatSampleList(projectAudit.invalidEntries, 3, e => e.relDir)}`,
    });
  }
  if (missingRepo.length > 0) {
    projectIssues.push({
      severity: 'warn',
      detail: `Bound project(s) missing in repo: ${formatSampleList(missingRepo, 4, p => p.name)}`,
      fix: `agear project unbind ${missingRepo[0].name}`,
    });
  }

  if (projectIssues.length > 0) {
    const status = projectIssues.some(i => i.severity === 'fail') ? 'fail' : 'warn';
    const fixes = [...new Set(projectIssues.map(i => i.fix))];
    addCheck({
      id: 'projects.bound',
      title: 'Bound projects',
      status,
      detail: projectIssues.map(i => i.detail).join('; '),
      fix: fixes.join('; '),
    });
  } else {
    addCheck({
      id: 'projects.bound',
      title: 'Bound projects',
      status: 'pass',
      detail: projectReports.length > 0
        ? `${projectReports.length} bound project(s) synced`
        : 'No bound projects configured',
    });
  }

  const unbound = onboarding.unboundProjects;
  if (unbound.length > 0) {
    addCheck({
      id: 'projects.unbound',
      title: 'Unbound repo projects',
      status: 'warn',
      detail: `${unbound.length} repo project(s) not bound locally: ${formatSampleList(unbound, 4, p => p.name)}`,
      fix: unbound.length === 1
        ? `agear project bind ${unbound[0].name} <local-dir>`
        : 'agear project bind <name> <local-dir>',
    });
  } else {
    addCheck({
      id: 'projects.unbound',
      title: 'Unbound repo projects',
      status: 'pass',
      detail: 'All repo projects bound (or none declared)',
    });
  }
}

function addEnvChecks(addCheck, cfg, opts) {
  let profiles;
  try {
    profiles = loadAllEnvProfiles(cfg.repoPath);
  } catch (error) {
    addCheck({
      id: 'env.credentials',
      title: 'Env credentials',
      status: 'fail',
      detail: error.message,
      fix: 'Fix invalid env-profiles.json syntax',
    });
    return;
  }

  const boundProjects = cfg.projects ?? {};
  const lookup = buildEnvLookup({
    env: opts.env,
    secretsFile: opts.secretsFile,
    stderr: opts.stderr,
    platform: opts.platform,
  });
  const applicable = [...profiles.values()].filter(p =>
    p.scope === 'global' || (p.scope.startsWith('project/') && Object.hasOwn(boundProjects, p.scope.slice('project/'.length)))
  );
  const missing = applicable.map(p => evaluateProfile(p, lookup)).filter(r => !r.ready);

  if (missing.length > 0) {
    addCheck({
      id: 'env.credentials',
      title: 'Env credentials',
      status: 'warn',
      detail: missing.map(r => `${r.profile} [${r.scope}] missing: ${r.missingRequired.join(', ')}`).join('; '),
      fix: missing.map(r => r.setupCommand).join(' && '),
    });
  } else {
    addCheck({
      id: 'env.credentials',
      title: 'Env credentials',
      status: 'pass',
      detail: applicable.length > 0
        ? `All ${applicable.length} applicable env profile(s) ready`
        : 'No env profiles required',
    });
  }
}

function addMcpChecks(addCheck, cfg, ledger, opts) {
  const report = inspectMcp(cfg.repoPath, cfg, ledger, {
    env: opts.env,
    secretsFile: opts.secretsFile,
    stderr: opts.stderr,
    platform: opts.platform,
    hostPaths: opts.mcpHostPaths,
    wrapperNodePath: opts.wrapperNodePath,
    wrapperBinPath: opts.wrapperBinPath,
  });

  const allItems = Object.values(report.hosts).flatMap(h => h.items);
  const conflicts = [
    ...allItems.filter(i => i.status === 'mcp-modified' || i.status === 'mcp-conflict').map(i => `${i.host}/${i.id}`),
    ...report.stale.filter(i => i.status === 'stale-modified').map(i => `${i.host}/${i.id}`),
  ];
  const pending = [
    ...allItems.filter(i => i.status === 'needs-apply' || i.status === 'needs-update').map(i => `${i.host}/${i.id}`),
    ...report.stale.filter(i => i.status === 'stale-removed').map(i => `${i.host}/${i.id}`),
  ];

  if (report.invalidTemplates.length > 0) {
    addCheck({
      id: 'mcp.config',
      title: 'MCP configs',
      status: 'fail',
      detail: `${report.invalidTemplates.length} invalid MCP template(s): ${formatSampleList(report.invalidTemplates, 4, e => `${e.file} (${e.error})`)}`,
      fix: 'Fix invalid JSON/schema under <repo>/mcp/*.json',
    });
  } else if (conflicts.length > 0 || report.warnings.length > 0 || pending.length > 0 || report.missingEnv.length > 0) {
    const parts = [];
    const fixes = [];
    if (conflicts.length > 0) {
      parts.push(`${conflicts.length} ${conflicts.length === 1 ? 'conflict' : 'conflicts'}: ${formatSampleList(conflicts, 4)}`);
      fixes.push('agear mcp apply --force');
    }
    if (pending.length > 0) {
      parts.push(`${pending.length} pending projection(s): ${formatSampleList(pending, 4)}`);
      fixes.push('agear apply');
    }
    if (report.missingEnv.length > 0) {
      const wrapMissing = report.missingEnv.filter(m => m.delivery !== 'env-ref');
      const envRefMissing = report.missingEnv.filter(m => m.delivery === 'env-ref');
      if (wrapMissing.length > 0) {
        parts.push(`missing env: ${wrapMissing.map(m => `${m.id} (${m.missingKeys.join(', ')})`).join('; ')}`);
        fixes.push(...wrapMissing.map(m => `agear env setup ${m.profile}`));
      }
      if (envRefMissing.length > 0) {
        parts.push(
          `missing host-exported env (env-ref): ${envRefMissing.map(m => {
            const note = m.inSecretsOnly?.length
              ? ` [in secrets.env only: ${m.inSecretsOnly.join(', ')}]`
              : '';
            return `${m.id} (${m.missingKeys.join(', ')})${note}`;
          }).join('; ')}`,
        );
        const exportKeys = [...new Set(envRefMissing.flatMap(m => m.missingKeys))];
        fixes.push(`Export ${exportKeys.join(', ')} in the shell/OS environment that launches your AI host`);
      }
    }
    if (report.warnings.length > 0) {
      parts.push(...report.warnings);
    }
    addCheck({
      id: 'mcp.config',
      title: 'MCP configs',
      status: 'warn',
      detail: parts.join('; '),
      ...(fixes.length > 0 ? { fix: [...new Set(fixes)].join(' && ') } : {}),
    });
  } else {
    addCheck({
      id: 'mcp.config',
      title: 'MCP configs',
      status: 'pass',
      detail: report.servers.length > 0
        ? `${report.servers.length} MCP server template(s) synced`
        : 'No MCP server templates configured',
    });
  }

  return {
    servers: report.servers.map(s => ({ id: s.id, transport: s.transport, enabled: s.enabled, env: s.env })),
    conflicts,
    pending,
    warnings: report.warnings,
    missingEnv: report.missingEnv,
    invalidTemplates: report.invalidTemplates,
  };
}

function addRuntimeChecks(addCheck, opts) {
  const { cleaned: nodeVer, major: nodeMajor } = parseNodeMajor(opts.nodeVersion ?? process.versions.node);
  if (Number.isFinite(nodeMajor) && nodeMajor >= 20) {
    addCheck({
      id: 'runtime.node',
      title: 'Node.js runtime',
      status: 'pass',
      detail: `v${nodeVer} (>= 20 required)`,
    });
  } else {
    addCheck({
      id: 'runtime.node',
      title: 'Node.js runtime',
      status: 'fail',
      detail: `v${nodeVer || 'unknown'} (< 20 required)`,
      fix: 'Install Node.js 20 or later (https://nodejs.org)',
    });
  }

  const gitVer = getGitVersion(opts.env);
  const gitInstalled = gitVer !== null;
  if (gitInstalled) {
    addCheck({
      id: 'runtime.git',
      title: 'Git CLI',
      status: 'pass',
      detail: gitVer,
    });
  } else {
    addCheck({
      id: 'runtime.git',
      title: 'Git CLI',
      status: 'fail',
      detail: 'git executable not found on PATH',
      fix: 'Install Git and ensure `git` is available on PATH',
    });
  }

  return gitInstalled;
}

function remoteAuthFix(remoteUrl) {
  if (isHttpsGitHubUrl(remoteUrl)) {
    return 'gh auth login';
  }
  if (/^(?:ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/u.test(remoteUrl)) {
    return 'Check SSH key configuration (ssh -T) or run `agear config set remote <git-url>`';
  }
  return 'Configure Git credentials for this HTTPS host or switch to an SSH remote (`agear config set remote <git-url>`)';
}

function addWorkspaceAndRemoteChecks(addCheck, cfg, opts, precomputedRemote = null) {
  const branch = precomputedRemote?.branch ?? currentBranch(cfg.repoPath, { env: opts.env });
  addCheck({
    id: 'workspace.init',
    title: 'Sync workspace',
    status: 'pass',
    detail: `Initialized at ${cfg.repoPath} (branch: ${branch})`,
  });

  const merging = mergeInProgress(cfg.repoPath);
  if (merging) {
    const conflicts = conflictFiles(cfg.repoPath);
    addCheck({
      id: 'workspace.merge',
      title: 'Merge state',
      status: 'fail',
      detail: `Merge in progress with ${conflicts.length} unresolved ${conflicts.length === 1 ? 'conflict' : 'conflicts'}: ${conflicts.join(', ') || '(none)'}`,
      fix: 'agear resolve && agear sync (or agear sync --continue / --abort)',
    });
  }

  const remoteName = precomputedRemote?.remoteName ?? (cfg.remote || 'origin');
  const remoteUrl = precomputedRemote !== null
    ? precomputedRemote.remoteUrl
    : getRemoteUrl(cfg.repoPath, remoteName, { env: opts.env });
  const safeRemoteUrl = remoteUrl ? redactGitCredentials(remoteUrl) : null;
  if (!remoteUrl) {
    addCheck({
      id: 'workspace.remote',
      title: 'Git remote',
      status: 'warn',
      detail: `No "${remoteName}" remote URL configured (local-only mode)`,
      fix: 'agear config set remote <git-url>',
    });
  } else if (opts.noFetch) {
    addCheck({
      id: 'workspace.remote',
      title: 'Git remote',
      status: 'pass',
      detail: `${remoteName} → ${safeRemoteUrl} (offline check, --no-fetch)`,
    });
  } else {
    let fetchErr = precomputedRemote?.fetchError ?? null;
    if (!precomputedRemote?.fetchDone) {
      try {
        validateGitRemoteUrl(remoteUrl);
        fetchRemote(cfg.repoPath, remoteName, {
          timeout: 30_000,
          env: opts.env,
          checkGhAuth: opts.checkGhAuth,
          targetUrl: remoteUrl,
        });
      } catch (error) {
        fetchErr = error;
      }
    }
    if (!fetchErr) {
      addCheck({
        id: 'workspace.remote',
        title: 'Git remote',
        status: 'pass',
        detail: `${remoteName} → ${safeRemoteUrl} (reachable)`,
      });
    } else {
      const authErr = isGitAuthError(fetchErr.message, remoteUrl);
      const safeErrLine = redactGitCredentials(fetchErr.message.split('\n')[0]);
      addCheck({
        id: 'workspace.remote',
        title: 'Git remote',
        status: 'fail',
        detail: `Remote unreachable (${safeRemoteUrl}): ${safeErrLine}`,
        fix: authErr ? remoteAuthFix(remoteUrl) : 'agear config set remote <git-url>',
      });
    }
  }

  if (merging) return;

  const dirty = dirtyPaths(cfg.repoPath);
  const headExists = hasHead(cfg.repoPath, { env: opts.env });
  const counts = (remoteUrl && headExists)
    ? aheadBehind(cfg.repoPath, remoteName, branch)
    : { ahead: 0, behind: 0, hasRemoteBranch: remoteUrl ? remoteRefExists(cfg.repoPath, remoteName, branch) : false };
  const unpushedBranch = Boolean(remoteUrl && headExists && !counts.hasRemoteBranch);
  if (dirty.length > 0 || counts.ahead > 0 || counts.behind > 0 || unpushedBranch) {
    const parts = [];
    if (dirty.length > 0) parts.push(`${dirty.length} uncommitted ${plural(dirty.length, 'file')}`);
    if (counts.ahead > 0) parts.push(`${counts.ahead} ${plural(counts.ahead, 'commit')} ahead`);
    if (counts.behind > 0) parts.push(`${counts.behind} ${plural(counts.behind, 'commit')} behind`);
    if (unpushedBranch) parts.push(`remote branch ${remoteName}/${branch} not pushed yet`);
    addCheck({
      id: 'workspace.sync',
      title: 'Workspace sync',
      status: 'warn',
      detail: parts.join(', '),
      fix: 'agear sync',
    });
  } else {
    addCheck({
      id: 'workspace.sync',
      title: 'Workspace sync',
      status: 'pass',
      detail: remoteUrl ? 'Clean and up to date' : 'Local working tree clean',
    });
  }
}

function finalizeDoctorResult(checks, cfg, repoInitialized, {
  mcpSummary,
  skillInventory,
  skillsTokenEstimate,
  shadowedGlobalSkills,
  repoSkills,
  opts,
}) {
  const summary = summarizeChecks(checks);
  const ok = summary.fail === 0;
  const exitCode = ok ? 0 : 1;
  const duplicateWorkspaceSkills = cfg && repoInitialized
    ? detectDuplicateWorkspaceSkills(cfg.repoPath, cfg, {
        cwd: opts.cwd,
        platform: opts.platform,
        repoSkills,
        env: opts.env,
      })
    : [];
  const duplicateWarnings = formatDuplicateWorkspaceSkillWarnings(duplicateWorkspaceSkills);

  const combinedWarnings = [...duplicateWarnings, ...(mcpSummary?.warnings ?? [])];
  const payload = {
    schema_version: SCHEMA_VERSION,
    ok,
    code: ok ? 'OK' : 'DOCTOR_FAILED',
    summary,
    repoPath: cfg?.repoPath ?? null,
    checks,
    ...(mcpSummary ? { mcp: mcpSummary } : {}),
    skillInventory,
    skillsTokenEstimate,
    shadowedGlobalSkills,
    duplicateWorkspaceSkills,
    ...(combinedWarnings.length ? { warnings: combinedWarnings } : {}),
  };

  if (opts.json) {
    return { text: JSON.stringify(payload, null, 2), ...payload, exitCode };
  }

  const blocks = [formatDoctorText(checks, summary)];
  const metaLines = formatSkillsMetadataLines(skillsTokenEstimate);
  if (metaLines.length) blocks.push(metaLines.join('\n'));
  const shadowedLine = formatShadowedGlobalSkillsLine(shadowedGlobalSkills);
  if (shadowedLine) blocks.push(shadowedLine);
  const dupText = formatDuplicateWorkspaceSkillsText(duplicateWorkspaceSkills, { limit: Infinity });
  if (dupText) blocks.push(dupText);
  return {
    text: blocks.join('\n\n'),
    ...payload,
    exitCode,
  };
}

function createCheckCollector() {
  const checks = [];
  const addCheck = check => {
    checks.push({
      id: check.id,
      title: check.title,
      status: check.status,
      detail: stripControlChars(check.detail),
      ...(check.fix ? { fix: stripControlChars(check.fix) } : {}),
    });
  };
  return { checks, addCheck };
}

/**
 * Run one-shot environment, workspace, remote, host, skill, project, and credential diagnostics.
 */
function addExternalSourcesCheck(addCheck, cfg, opts = {}) {
  const entries = Object.values(cfg?.sources ?? {});
  if (!entries.length) return;
  const issues = [];
  for (const s of entries) {
    const cacheDir = sourceCacheDir(s.id);
    if (!existsSync(cacheDir)) {
      issues.push(`${s.id}: cache missing`);
      continue;
    }
    const manifestFile = join(cacheDir, 'agear-source.json');
    if (existsSync(manifestFile) && !readSourceManifest(cacheDir)) {
      issues.push(`${s.id}: invalid agear-source.json`);
    }
    if (!opts.noFetch && s.repo) {
      const ls = runGit(['ls-remote', '--heads', s.repo, s.branch || 'main'], {
        cwd: cacheDir,
        env: opts.env,
        timeout: 10_000,
        allowFailure: true,
      });
      if (ls.status !== 0) {
        issues.push(`${s.id}: remote unreachable`);
      }
    }
  }
  if (issues.length > 0) {
    addCheck({
      id: 'sources.external',
      title: 'External sources',
      status: 'warn',
      detail: `${issues.length}/${entries.length} source(s) have issues: ${issues.join('; ')}`,
      fix: 'agear update (or verify network/auth and repo URL)',
    });
  } else {
    addCheck({
      id: 'sources.external',
      title: 'External sources',
      status: 'pass',
      detail: `${entries.length} joined source(s) healthy${opts.noFetch ? ' (offline check, --no-fetch)' : ''}`,
    });
  }
}

export function runDoctor(opts = {}) {
  return runWithGitCache(() => {
    const { checks, addCheck } = createCheckCollector();
    const gitInstalled = addRuntimeChecks(addCheck, opts);
    const hashCache = new Map();

    let cfg = null;
    let configError = null;
    let mcpSummary = null;
    let repoInitialized = false;
    let repoSkills = [];
    let skillInventory = null;
    let skillsTokenEstimate = null;
    let shadowedGlobalSkills = [];
    try {
      cfg = loadConfig();
    } catch (error) {
      configError = error;
    }

    if (configError) {
      addCheck({
        id: 'workspace.config',
        title: 'agear config',
        status: 'fail',
        detail: configError.message,
        fix: 'Fix or reset your agear v2-config.json file',
      });
    } else if (!gitInstalled || !isGitRepo(cfg.repoPath, { env: opts.env })) {
      const extSources = Object.values(cfg.sources ?? {});
      const consumerMode = gitInstalled && extSources.length > 0;
      const invRes = collectSkillInventory(cfg, false, { platform: opts.platform, hashCache });
      skillInventory = invRes.inventory;
      skillsTokenEstimate = summarizeSkillsTokenFootprint(invRes.uniqueSkillEntries, { scope: 'global-unique' });
      addCheck(consumerMode
        ? {
            id: 'workspace.init',
            title: 'Sync workspace',
            status: 'pass',
            detail: `Consumer mode: ${extSources.length} joined source(s)`,
          }
        : {
            id: 'workspace.init',
            title: 'Sync workspace',
            status: 'fail',
            detail: !gitInstalled
              ? `Cannot inspect ${cfg.repoPath} while git is missing`
              : `Not initialized at ${cfg.repoPath}`,
            fix: !gitInstalled ? 'Install Git, then run `agear doctor` again' : 'agear init <git-remote-url>',
          });
      if (consumerMode) repoInitialized = true;
      const consumerLedger = consumerMode ? loadApplied() : null;
      addExternalSourcesCheck(addCheck, cfg, opts);
      addHostChecks(addCheck, cfg, consumerLedger, false);
      addSkillTargetAndHygieneChecks(addCheck, cfg, false, consumerLedger, opts, skillInventory, { hashCache });
    } else {
      repoInitialized = true;
      const ledger = loadApplied();
      addExternalSourcesCheck(addCheck, cfg, opts);
      repoSkills = discoverRepoSkills(cfg.repoPath, { hashCache });
      const repoSkillIds = new Set(repoSkills.map(s => s.id));
      const repoProjects = discoverRepoProjects(cfg.repoPath, { hashCache });
      const repoProjectSkills = new Map(repoProjects.map(p => [p.name, p.skills]));
      const invRes = collectSkillInventory(cfg, true, {
        platform: opts.platform,
        repoSkills,
        recordedSkills: ledger.skills,
        hashCache,
      });
      skillInventory = invRes.inventory;
      skillsTokenEstimate = summarizeSkillsTokenFootprint(invRes.uniqueSkillEntries, { scope: 'global-unique' });
      shadowedGlobalSkills = detectShadowedGlobalSkills(cfg.repoPath, cfg, { repoSkills, repoProjects, hashCache });

      addWorkspaceAndRemoteChecks(addCheck, cfg, opts);

      const onboardingOpts = {
        env: opts.env,
        secretsFile: opts.secretsFile,
        stderr: opts.stderr,
        platform: opts.platform,
        checkGhAuth: opts.checkGhAuth,
      };
      let onboarding;
      try {
        onboarding = inspectOnboarding(cfg, cfg.repoPath, onboardingOpts);
      } catch {
        onboarding = inspectOnboarding(cfg, null, onboardingOpts);
      }

      addHostChecks(addCheck, cfg, ledger, true);
      addSkillTargetAndHygieneChecks(addCheck, cfg, true, ledger, opts, skillInventory, { repoSkillIds, hashCache });
      addSkillProjectionCheck(addCheck, cfg, ledger, { repoSkills, hashCache });
      addProjectChecks(addCheck, cfg, ledger, onboarding, { repoProjects, repoProjectSkills, hashCache });
      addEnvChecks(addCheck, cfg, opts);
      mcpSummary = addMcpChecks(addCheck, cfg, ledger, opts);
    }

    return finalizeDoctorResult(checks, cfg, repoInitialized, {
      mcpSummary,
      skillInventory,
      skillsTokenEstimate,
      shadowedGlobalSkills,
      repoSkills,
      opts,
    });
  });
}

/**
 * Async variant of `runDoctor` that runs remote `git fetch` concurrently with local disk scans
 * while preserving the exact same check ordering and JSON schema as `runDoctor`.
 */
export async function runDoctorAsync(opts = {}) {
  return runWithGitCache(async () => {
    const { checks, addCheck } = createCheckCollector();
    const gitInstalled = addRuntimeChecks(addCheck, opts);
    const hashCache = new Map();

    let cfg = null;
    let configError = null;
    try {
      cfg = loadConfig();
    } catch (error) {
      configError = error;
    }

    if (configError) {
      addCheck({
        id: 'workspace.config',
        title: 'agear config',
        status: 'fail',
        detail: configError.message,
        fix: 'Fix or reset your agear v2-config.json file',
      });
      return finalizeDoctorResult(checks, cfg, false, {
        mcpSummary: null,
        skillInventory: null,
        skillsTokenEstimate: null,
        shadowedGlobalSkills: [],
        repoSkills: [],
        opts,
      });
    }

    if (!gitInstalled || !isGitRepo(cfg.repoPath, { env: opts.env })) {
      const extSources = Object.values(cfg.sources ?? {});
      const consumerMode = gitInstalled && extSources.length > 0;
      const invRes = collectSkillInventory(cfg, false, { platform: opts.platform, hashCache });
      const skillInventory = invRes.inventory;
      const skillsTokenEstimate = summarizeSkillsTokenFootprint(invRes.uniqueSkillEntries, { scope: 'global-unique' });
      addCheck(consumerMode
        ? {
            id: 'workspace.init',
            title: 'Sync workspace',
            status: 'pass',
            detail: `Consumer mode: ${extSources.length} joined source(s)`,
          }
        : {
            id: 'workspace.init',
            title: 'Sync workspace',
            status: 'fail',
            detail: !gitInstalled
              ? `Cannot inspect ${cfg.repoPath} while git is missing`
              : `Not initialized at ${cfg.repoPath}`,
            fix: !gitInstalled ? 'Install Git, then run `agear doctor` again' : 'agear init <git-remote-url>',
          });
      const consumerLedger = consumerMode ? loadApplied() : null;
      addExternalSourcesCheck(addCheck, cfg, opts);
      addHostChecks(addCheck, cfg, consumerLedger, false);
      addSkillTargetAndHygieneChecks(addCheck, cfg, false, consumerLedger, opts, skillInventory, { hashCache });
      return finalizeDoctorResult(checks, cfg, consumerMode, {
        mcpSummary: null,
        skillInventory,
        skillsTokenEstimate,
        shadowedGlobalSkills: [],
        repoSkills: [],
        opts,
      });
    }

    const branch = currentBranch(cfg.repoPath, { env: opts.env });
    const remoteName = cfg.remote || 'origin';
    const remoteUrl = getRemoteUrl(cfg.repoPath, remoteName, { env: opts.env });
    let fetchError = null;
    let fetchPromise = Promise.resolve();
    if (remoteUrl && !opts.noFetch) {
      let validRemote = true;
      try {
        validateGitRemoteUrl(remoteUrl);
      } catch (err) {
        validRemote = false;
        fetchError = err;
      }
      if (validRemote) {
        // Spawn `git fetch` synchronously before heavy local scans so network I/O truly overlaps disk I/O.
        fetchPromise = fetchRemoteAsync(cfg.repoPath, remoteName, {
          timeout: 30_000,
          env: opts.env,
          checkGhAuth: opts.checkGhAuth,
          targetUrl: remoteUrl,
        }).catch(err => {
          fetchError = err;
        });
        await new Promise(resolveTick => setImmediate(resolveTick));
      }
    }

    // Run local scans concurrently while remote fetch completes over the network.
    const ledger = loadApplied();
    const repoSkills = discoverRepoSkills(cfg.repoPath, { hashCache });
    const repoSkillIds = new Set(repoSkills.map(s => s.id));
    const repoProjects = discoverRepoProjects(cfg.repoPath, { hashCache });
    const repoProjectSkills = new Map(repoProjects.map(p => [p.name, p.skills]));
    const invRes = collectSkillInventory(cfg, true, {
      platform: opts.platform,
      repoSkills,
      recordedSkills: ledger.skills,
      hashCache,
    });
    const skillInventory = invRes.inventory;
    const skillsTokenEstimate = summarizeSkillsTokenFootprint(invRes.uniqueSkillEntries, { scope: 'global-unique' });
    const shadowedGlobalSkills = detectShadowedGlobalSkills(cfg.repoPath, cfg, { repoSkills, repoProjects, hashCache });

    const onboardingOpts = {
      env: opts.env,
      secretsFile: opts.secretsFile,
      stderr: opts.stderr,
      platform: opts.platform,
      checkGhAuth: opts.checkGhAuth,
    };
    let onboarding;
    try {
      onboarding = inspectOnboarding(cfg, cfg.repoPath, onboardingOpts);
    } catch {
      onboarding = inspectOnboarding(cfg, null, onboardingOpts);
    }

    // Collect post-fetch checks into a temporary array so final ordering matches runDoctor() identically.
    const localCollector = createCheckCollector();
    addHostChecks(localCollector.addCheck, cfg, ledger, true);
    addSkillTargetAndHygieneChecks(localCollector.addCheck, cfg, true, ledger, opts, skillInventory, { repoSkillIds, hashCache });
    addSkillProjectionCheck(localCollector.addCheck, cfg, ledger, { repoSkills, hashCache });
    addProjectChecks(localCollector.addCheck, cfg, ledger, onboarding, { repoProjects, repoProjectSkills, hashCache });
    addEnvChecks(localCollector.addCheck, cfg, opts);
    const mcpSummary = addMcpChecks(localCollector.addCheck, cfg, ledger, opts);

    await fetchPromise;

    addWorkspaceAndRemoteChecks(addCheck, cfg, opts, {
      branch,
      remoteName,
      remoteUrl,
      fetchDone: true,
      fetchError,
    });
    addExternalSourcesCheck(addCheck, cfg, opts);
    checks.push(...localCollector.checks);

    return finalizeDoctorResult(checks, cfg, true, {
      mcpSummary,
      skillInventory,
      skillsTokenEstimate,
      shadowedGlobalSkills,
      repoSkills,
      opts,
    });
  });
}
