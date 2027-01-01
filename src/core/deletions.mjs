import { existsSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { saveApplied, skillsTargetDir } from './config.mjs';
import { cleanupOrphanFrontmatterSecrets, collectSkillFrontmatterKeyNames } from './env.mjs';
import { directoryHash } from './safety.mjs';
import { loadUpstreams, saveUpstreams } from './upstream.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { linkMatchesTarget, removeEntrySync, removeLinkSync } from '../hosts/links.mjs';
import { discoverRepoProjectSkillEntries, ensureRepoProjectSkillsDir, resolveProjectSkillTargets } from '../hosts/projects.mjs';
import { discoverRepoSkillEntries, normalizeSkillLedger } from '../hosts/skills.mjs';

function realOrResolved(p) {
  return safeRealpath(p) ?? resolve(p);
}

/**
 * Detect previously projected skills (recorded in v2-applied.json) whose local symlink or
 * managed copy disappeared from an existing target directory on this machine.
 *
 * Distinguishes:
 *   - newly added / pulled skills never applied here yet (not in ledger -> `needs-link`/`needs-copy`)
 *   - previously applied skills deleted locally by the user, `npx skills remove`, or an AI agent
 *
 * Read-only: never modifies the repo, local files, or ledger.
 */
export function planLocalDeletions(repoDir, cfg, ledger, { repoSkillEntries = null, repoProjectSkills = null } = {}) {
  const global = [];
  const projects = [];

  // 1. Global skills
  const repoSkills = repoSkillEntries ?? discoverRepoSkillEntries(repoDir);
  const byTarget = normalizeSkillLedger(ledger?.skills, cfg?.skillTargets?.[0]);
  const rawTargets = Array.isArray(cfg?.skillTargets) && cfg.skillTargets.length
    ? cfg.skillTargets
    : [skillsTargetDir()];

  // Dedupe targets that resolve to the same physical directory (e.g. ~/.claude/skills -> ~/.agents/skills)
  const seenTargets = new Set();
  const targets = [];
  for (const t of rawTargets) {
    const key = realOrResolved(t);
    if (seenTargets.has(key)) continue;
    seenTargets.add(key);
    targets.push(t);
  }

  for (const skill of repoSkills) {
    const deletedFrom = [];
    const stillPresentIn = [];
    for (const targetBase of targets) {
      if (!existsSync(targetBase)) continue;
      const recorded = byTarget[targetBase]?.[skill.id];
      const linkPath = join(targetBase, skill.id);
      const stat = safeLstat(linkPath);
      if (recorded && !stat) {
        deletedFrom.push(linkPath);
      } else if (stat) {
        stillPresentIn.push(linkPath);
      }
    }
    if (deletedFrom.length > 0) {
      global.push({
        scope: 'global',
        id: skill.id,
        label: skill.id,
        repoRel: `skills/${skill.id}`,
        repoPath: skill.path,
        deletedFrom,
        stillPresentIn,
      });
    }
  }

  // 2. Bound project skills
  const projectSkillsMap = repoProjectSkills ?? discoverRepoProjectSkillEntries(repoDir);
  const bindings = cfg?.projects ?? {};
  for (const [projectName, localDir] of Object.entries(bindings)) {
    const skills = projectSkillsMap.get(projectName);
    if (!skills || !existsSync(localDir)) continue;
    const rec = ledger?.projects?.[projectName] ?? { skills: {} };
    const targetBases = resolveProjectSkillTargets(
      localDir,
      cfg?.skillTargets,
      cfg?.projectSkillTargets?.[projectName],
    );
    for (const skill of skills) {
      const deletedFrom = [];
      const stillPresentIn = [];
      for (const targetBase of targetBases) {
        if (!existsSync(targetBase) || safeLstat(targetBase)?.isSymbolicLink()) continue;
        const recorded = rec.skills?.[`${targetBase}:${skill.id}`];
        const destPath = join(targetBase, skill.id);
        const stat = safeLstat(destPath);
        if (recorded && !stat) {
          deletedFrom.push(destPath);
        } else if (stat) {
          stillPresentIn.push({ path: destPath, targetBase, recorded });
        }
      }
      if (deletedFrom.length > 0) {
        projects.push({
          scope: 'project',
          project: projectName,
          id: skill.id,
          label: `project/${projectName}/${skill.id}`,
          repoRel: `projects/${projectName}/skills/${skill.id}`,
          repoPath: skill.path,
          deletedFrom,
          stillPresentIn,
        });
      }
    }
  }

  return { global, projects };
}

export function deletionLabel(item) {
  return item.scope === 'project' ? `project/${item.project}/${item.id}` : item.id;
}

/**
 * Execute confirmed local deletions: remove the skill from the sync repo, clean up any remaining
 * managed links/unmodified copies on this machine, prune upstreams.json, and clear the ledger.
 */
export function applyLocalDeletions(repoDir, cfg, ledger, items, envOpts = {}) {
  if (!items || !items.length) {
    return { removed: [], protectedLeftovers: [] };
  }

  const nextLedger = {
    version: ledger?.version ?? 2,
    skills: structuredClone(normalizeSkillLedger(ledger?.skills, cfg?.skillTargets?.[0])),
    extensions: structuredClone(ledger?.extensions ?? {}),
    projects: structuredClone(ledger?.projects ?? {}),
    mcp: structuredClone(ledger?.mcp ?? {}),
    sources: structuredClone(ledger?.sources ?? {}),
  };

  const upstreams = loadUpstreams(repoDir);
  let upstreamsDirty = false;
  const removed = [];
  const protectedLeftovers = [];
  const frontmatterKeysToCheck = [];

  for (const item of items) {
    if (item.scope === 'global') {
      const repoSkillReal = safeRealpath(item.repoPath) ?? resolve(item.repoPath);
      frontmatterKeysToCheck.push(...collectSkillFrontmatterKeyNames(join(item.repoPath, 'SKILL.md')));
      const repoSkillHash = existsSync(item.repoPath) ? directoryHash(item.repoPath) : null;
      const recordedForLink = linkPath => {
        const targetBase = dirname(linkPath);
        const direct = nextLedger.skills?.[targetBase]?.[item.id];
        if (direct) return direct;
        for (const map of Object.values(nextLedger.skills ?? {})) {
          if (map && typeof map === 'object' && map[item.id]) return map[item.id];
        }
        return null;
      };

      // Remove remaining managed symlinks in other targets (never touch unmanaged dirs)
      for (const linkPath of item.stillPresentIn ?? []) {
        const st = safeLstat(linkPath);
        if (!st) continue;
        const recorded = recordedForLink(linkPath);
        if (st.isSymbolicLink()) {
          const raw = readlinkSync(linkPath);
          if (linkMatchesTarget(linkPath, [repoSkillReal, item.repoPath, resolve(item.repoPath), recorded?.target], { rawTarget: raw })) {
            removeLinkSync(linkPath);
          } else {
            protectedLeftovers.push({ label: deletionLabel(item), path: linkPath });
          }
        } else if (st.isDirectory()) {
          const localHash = directoryHash(linkPath);
          const isManagedCopy = recorded?.mode === 'copy' && (
            (recorded.treeHash && localHash === recorded.treeHash)
            || (repoSkillHash && localHash === repoSkillHash)
          );
          if (isManagedCopy) {
            removeEntrySync(linkPath);
          } else {
            protectedLeftovers.push({ label: deletionLabel(item), path: linkPath });
          }
        } else {
          protectedLeftovers.push({ label: deletionLabel(item), path: linkPath });
        }
      }

      if (existsSync(item.repoPath)) {
        rmSync(item.repoPath, { recursive: true, force: true });
      }

      if (upstreams.skills?.[item.id]) {
        delete upstreams.skills[item.id];
        upstreamsDirty = true;
      }

      for (const targetMap of Object.values(nextLedger.skills)) {
        if (targetMap && typeof targetMap === 'object') {
          delete targetMap[item.id];
        }
      }

      removed.push(item);
    } else if (item.scope === 'project') {
      const repoSkillReal = safeRealpath(item.repoPath) ?? resolve(item.repoPath);
      frontmatterKeysToCheck.push(...collectSkillFrontmatterKeyNames(join(item.repoPath, 'SKILL.md')));
      const projRec = nextLedger.projects?.[item.project];

      for (const entry of item.stillPresentIn ?? []) {
        const destPath = typeof entry === 'string' ? entry : entry.path;
        const recorded = typeof entry === 'string' ? null : entry.recorded;
        const st = safeLstat(destPath);
        if (!st) continue;
        if (st.isSymbolicLink()) {
          const raw = readlinkSync(destPath);
          if (linkMatchesTarget(destPath, [repoSkillReal, item.repoPath, resolve(item.repoPath), recorded?.target], { rawTarget: raw })) {
            removeLinkSync(destPath);
          } else {
            protectedLeftovers.push({ label: deletionLabel(item), path: destPath });
          }
        } else if (st.isDirectory() && recorded?.hash && directoryHash(destPath) === recorded.hash) {
          removeEntrySync(destPath);
        } else {
          protectedLeftovers.push({ label: deletionLabel(item), path: destPath });
        }
      }

      if (existsSync(item.repoPath)) {
        rmSync(item.repoPath, { recursive: true, force: true });
      }
      ensureRepoProjectSkillsDir(repoDir, item.project);

      const uKey = `project/${item.project}/${item.id}`;
      if (upstreams.skills?.[uKey]) {
        delete upstreams.skills[uKey];
        upstreamsDirty = true;
      }

      if (projRec?.skills) {
        for (const key of Object.keys(projRec.skills)) {
          if (key.endsWith(`:${item.id}`)) {
            delete projRec.skills[key];
          }
        }
      }

      removed.push(item);
    }
  }

  if (upstreamsDirty) {
    saveUpstreams(repoDir, upstreams);
  }
  saveApplied(nextLedger);
  if (frontmatterKeysToCheck.length > 0) {
    cleanupOrphanFrontmatterSecrets(repoDir, frontmatterKeysToCheck, envOpts);
  }

  return { removed, protectedLeftovers };
}
