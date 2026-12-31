import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { isSkillIgnored, loadApplied, saveApplied } from './config.mjs';
import { createSecretBlockError, directoryHash, IGNORED_DIR_NAMES, loadAllowSecretRules, scanMappedFilesForSecrets } from './safety.mjs';
import {
  collectExternalGlobalManagedIds,
  collectExternalProjectManagedIds,
  isPathUnderSourcesDir,
  readProjectSourcePointer,
} from './sources.mjs';
import { inheritProjectUpstreamsFromLock, inheritUpstreamsFromLock } from './upstream.mjs';
import { copyTreeDereference, safeLstat, safeRealpath } from '../hosts/common.mjs';
import { removeEntrySync, resolveLinkOps } from '../hosts/links.mjs';
import { auditProjectSkillsInDir, discoverRepoProjectSkillEntries, resolveProjectSkillTargets } from '../hosts/projects.mjs';
import { adoptDirectoryAsSymlink, auditLocalSkills, normalizeSkillLedger, projectLinkWithFallback } from '../hosts/skills.mjs';

/**
 * Plan which untracked skills inside agear-managed directories (global skillTargets and bound project
 * skill dirs) the next `agear sync` would adopt into the repo. Read-only: never writes files.
 *
 * Returns `{ global, projects, conflicts, skipped, ignored }` where:
 *   - `global` / `projects`: adoptable candidates
 *   - `conflicts`: same id found in several managed dirs with different content (skipped, needs reconciling)
 *   - `skipped`: valid skills that cannot be adopted safely (e.g. symlinks to directories outside managed dirs)
 *   - `ignored`: skills on this machine's `ignoredSkills` list
 * Skills whose id already exists in the repo are never candidates: identical copies are handled by
 * `apply --adopt` and differing copies stay in the existing conflict flow.
 */
export function planAdoption(repoDir, cfg, { excludeLabels = null, ledger = null, repoSkillIds = null, repoProjectSkills = null, hashCache = null } = {}) {
  const ignoredList = cfg.ignoredSkills ?? [];
  const applied = ledger ?? loadApplied();
  const plan = { global: [], projects: [], conflicts: [], skipped: [], ignored: [] };

  // ── Global skill targets ──
  const externalGlobalIds = collectExternalGlobalManagedIds(applied);
  const audit = auditLocalSkills(repoDir, cfg.skillTargets ?? [], {
    recordedSkills: applied?.skills ?? null,
    externalSources: applied?.sources ?? null,
    repoSkillIds,
    hashCache,
  });
  const byId = new Map();
  for (const u of audit.untrackedSkills) {
    if (externalGlobalIds.has(u.id)) continue;
    const resolvedPath = safeRealpath(u.path);
    if (!resolvedPath) continue;
    if (isPathUnderSourcesDir(resolvedPath)) continue;
    if (!byId.has(u.id)) byId.set(u.id, []);
    byId.get(u.id).push({ ...u, resolvedPath, treeHash: directoryHash(resolvedPath, { cache: hashCache }) });
  }
  for (const [id, sources] of byId) {
    if (excludeLabels?.has(id)) continue;
    const paths = sources.map(s => s.path);
    if (isSkillIgnored(ignoredList, { id })) {
      plan.ignored.push({ scope: 'global', id, paths });
      continue;
    }
    if (new Set(sources.map(s => s.treeHash)).size > 1) {
      plan.conflicts.push({ scope: 'global', id, reason: 'conflicting-local-copies', paths });
      continue;
    }
    // Dedupe physical directories: one target dir may itself be a symlink to another (e.g. ~/.claude/skills -> ~/.agents/skills).
    const seenReal = new Set();
    const realSources = sources.filter(s => {
      if (s.isSymlink || seenReal.has(s.resolvedPath)) return false;
      seenReal.add(s.resolvedPath);
      return true;
    });
    if (!realSources.length) {
      plan.skipped.push({ scope: 'global', id, reason: 'external-symlink', paths });
      continue;
    }
    const realPaths = new Set(realSources.map(s => s.resolvedPath));
    plan.global.push({
      scope: 'global',
      id,
      sourcePath: realSources[0].path,
      resolvedPath: realSources[0].resolvedPath,
      treeHash: realSources[0].treeHash,
      repoRel: `skills/${id}`,
      realSources: realSources.map(s => ({ path: s.path, targetDir: s.targetDir })),
      aliasSymlinks: sources.filter(s => s.isSymlink && realPaths.has(s.resolvedPath)).map(s => ({ path: s.path, targetDir: s.targetDir })),
      externalSymlinks: sources.filter(s => s.isSymlink && !realPaths.has(s.resolvedPath)).map(s => s.path),
    });
  }

  // ── Bound project skill dirs ──
  const projectSkillsMap = repoProjectSkills ?? discoverRepoProjectSkillEntries(repoDir);
  for (const [name, localDir] of Object.entries(cfg.projects ?? {})) {
    if (!existsSync(localDir) || !safeLstat(localDir)) continue;
    if (readProjectSourcePointer(repoDir, name)) continue;
    const targetDirs = resolveProjectSkillTargets(localDir, cfg.skillTargets, cfg.projectSkillTargets?.[name]);
    const repoIds = new Set((projectSkillsMap.get(name) ?? []).map(s => s.id));
    const extProjIds = collectExternalProjectManagedIds(applied, name, {
      projectDir: localDir,
      cfgSources: cfg.sources,
    });
    const res = auditProjectSkillsInDir(localDir, targetDirs, repoIds, { hashCache, externalSkillIds: extProjIds });
    for (const u of res.untrackedSkills) {
      if (extProjIds.has(u.id)) continue;
      if (u.resolvedPath && isPathUnderSourcesDir(u.resolvedPath)) continue;
      if (excludeLabels?.has(`project/${name}/${u.id}`)) continue;
      const paths = u.sources.map(s => s.path);
      if (isSkillIgnored(ignoredList, { id: u.id, project: name })) {
        plan.ignored.push({ scope: 'project', project: name, id: u.id, paths });
        continue;
      }
      if (u.conflictingSources) {
        plan.conflicts.push({ scope: 'project', project: name, id: u.id, reason: 'conflicting-local-copies', paths });
        continue;
      }
      plan.projects.push({
        scope: 'project',
        project: name,
        id: u.id,
        sourcePath: u.path,
        resolvedPath: u.resolvedPath,
        treeHash: u.treeHash,
        repoRel: `projects/${name}/skills/${u.id}`,
        sources: u.sources.map(s => ({ path: s.path, targetDir: s.targetDir, isSymlink: s.isSymlink })),
      });
    }
  }

  const byLabel = (a, b) => (adoptionLabel(a) < adoptionLabel(b) ? -1 : adoptionLabel(a) > adoptionLabel(b) ? 1 : 0);
  for (const list of Object.values(plan)) list.sort(byLabel);
  return plan;
}

export function adoptionLabel(item) {
  return item.scope === 'project' ? `project/${item.project}/${item.id}` : item.id;
}

/** Ignore-list entry that would hide this plan item (`<id>` for global, `project/<name>/<id>` for projects). */
export function adoptionIgnoreEntry(item) {
  return item.scope === 'project' ? `project/${item.project}/${item.id}` : item.id;
}

function collectScanEntries(srcDir, repoRel, entries) {
  const rootReal = safeRealpath(srcDir);
  if (!rootReal) return;
  function walk(dir, prefix, depth, visited) {
    if (depth > 32) return;
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(dir, name);
      const real = safeRealpath(full);
      if (!real) continue;
      if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;
      const st = safeLstat(real);
      if (!st) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) {
        if (visited.has(real)) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(real);
        walk(real, rel, depth + 1, nextVisited);
      } else if (st.isFile()) {
        entries.push({ fullPath: real, relativePath: `${repoRel}/${rel}` });
      }
    }
  }
  walk(srcDir, '', 0, new Set([rootReal]));
}

/**
 * Secret-scan every adoption candidate as if it were already committed at its repo path.
 * Throws the standard SECRET_DETECTED error (exit 3) before anything is copied or relinked.
 */
export function assertAdoptionHasNoSecrets(repoDir, plan) {
  const entries = [];
  for (const item of [...plan.global, ...plan.projects]) {
    collectScanEntries(item.resolvedPath, item.repoRel, entries);
  }
  if (!entries.length) return;
  const findings = scanMappedFilesForSecrets(entries, loadAllowSecretRules(repoDir));
  if (findings.length) throw createSecretBlockError(findings, { repoDir });
}

/**
 * Adopt every planned candidate: copy it into the repo, then convert the local copy into the managed form
 * (repo symlink for global targets, ledger-tracked managed copy for project dirs). Also inherits GitHub
 * upstreams from `~/.agents/.skill-lock.json` for adopted global skills.
 */
export function adoptNewSkills(repoDir, cfg, ledger, {
  plan = null,
  lockFile,
  excludeLabels = null,
  platform = process.platform,
  linkOps = {},
} = {}) {
  const ops = resolveLinkOps({ platform, ...(linkOps ?? {}) });
  const effectivePlan = plan ?? planAdoption(repoDir, cfg, { excludeLabels, ledger });
  if (plan && excludeLabels?.size) {
    effectivePlan.global = effectivePlan.global.filter(item => !excludeLabels.has(adoptionLabel(item)));
    effectivePlan.projects = effectivePlan.projects.filter(item => !excludeLabels.has(adoptionLabel(item)));
  }
  assertAdoptionHasNoSecrets(repoDir, effectivePlan);

  const adopted = [];
  const copyFallbacks = [];
  const skipped = [...effectivePlan.skipped];
  const defaultTarget = (cfg.skillTargets ?? [])[0];
  const nextSkills = { ...normalizeSkillLedger(ledger.skills, defaultTarget) };
  const nextProjects = { ...(ledger.projects ?? {}) };

  for (const item of effectivePlan.global) {
    const dest = join(repoDir, 'skills', item.id);
    if (existsSync(dest)) {
      skipped.push({ scope: 'global', id: item.id, reason: 'already-in-repo', paths: [item.sourcePath] });
      continue;
    }
    copyTreeDereference(item.resolvedPath, dest);
    const repoReal = safeRealpath(dest) ?? dest;
    const repoHash = directoryHash(dest);
    if (repoHash !== item.treeHash) {
      // The skill contains internal symlinks that were dereferenced; adopting would change it. Roll back.
      rmSync(dest, { recursive: true, force: true });
      skipped.push({ scope: 'global', id: item.id, reason: 'contains-symlinks', paths: [item.sourcePath] });
      continue;
    }
    const linked = [];
    for (const src of item.realSources) {
      const result = adoptDirectoryAsSymlink(repoReal, src.path, repoHash, ops);
      if (result.mode === 'copy') {
        nextSkills[src.targetDir] = { ...(nextSkills[src.targetDir] ?? {}), [item.id]: { target: repoReal, treeHash: repoHash, mode: 'copy' } };
        copyFallbacks.push({ scope: 'global', id: item.id, path: src.path, reason: result.fallbackError?.code || result.fallbackError?.message || 'junction-failed' });
      } else {
        nextSkills[src.targetDir] = { ...(nextSkills[src.targetDir] ?? {}), [item.id]: { target: repoReal, treeHash: repoHash } };
      }
      linked.push(src.path);
    }
    for (const alias of item.aliasSymlinks ?? []) {
      const aliasPath = typeof alias === 'string' ? alias : alias.path;
      const aliasTargetDir = typeof alias === 'string' ? null : alias.targetDir;
      const aliasProjection = projectLinkWithFallback(repoReal, aliasPath, ops);
      if (aliasProjection.mode === 'copy') {
        copyFallbacks.push({ scope: 'global', id: item.id, path: aliasPath, reason: aliasProjection.fallbackError?.code || aliasProjection.fallbackError?.message || 'junction-failed' });
      }
      if (aliasTargetDir) {
        nextSkills[aliasTargetDir] = {
          ...(nextSkills[aliasTargetDir] ?? {}),
          [item.id]: {
            target: repoReal,
            treeHash: repoHash,
            ...(aliasProjection.mode === 'copy' ? { mode: 'copy' } : {}),
          },
        };
      }
      linked.push(aliasPath);
    }
    adopted.push({ scope: 'global', id: item.id, source: item.sourcePath, repoPath: item.repoRel, linked });
  }

  for (const item of effectivePlan.projects) {
    const repoSkillsDir = join(repoDir, 'projects', item.project, 'skills');
    const dest = join(repoSkillsDir, item.id);
    if (existsSync(dest)) {
      skipped.push({ scope: 'project', project: item.project, id: item.id, reason: 'already-in-repo', paths: [item.sourcePath] });
      continue;
    }
    copyTreeDereference(item.resolvedPath, dest);
    const repoHash = directoryHash(dest);
    if (repoHash !== item.treeHash) {
      rmSync(dest, { recursive: true, force: true });
      skipped.push({ scope: 'project', project: item.project, id: item.id, reason: 'contains-symlinks', paths: [item.sourcePath] });
      continue;
    }
    rmSync(join(repoSkillsDir, '.gitkeep'), { force: true });
    const repoReal = safeRealpath(dest) ?? dest;
    const prevRec = nextProjects[item.project] ?? { skills: {}, ompExtensions: {}, files: {} };
    const nextRec = {
      skills: { ...(prevRec.skills ?? {}) },
      ompExtensions: { ...(prevRec.ompExtensions ?? {}) },
      files: { ...(prevRec.files ?? {}) },
    };
    const linked = [];
    for (const src of item.sources) {
      if (src.isSymlink) {
        // Project dirs use real in-workspace copies; materialize symlinked copies from the repo.
        removeEntrySync(src.path, ops);
        copyTreeDereference(repoReal, src.path);
      }
      if (directoryHash(src.path) !== repoHash) continue;
      nextRec.skills[`${src.targetDir}:${item.id}`] = { target: repoReal, hash: repoHash, mode: 'copy' };
      linked.push(src.path);
    }
    nextProjects[item.project] = nextRec;
    adopted.push({ scope: 'project', project: item.project, id: item.id, source: item.sourcePath, repoPath: item.repoRel, linked });
  }

  if (adopted.length) {
    saveApplied({ ...ledger, skills: nextSkills, projects: nextProjects });
  }

  const globalIds = adopted.filter(a => a.scope === 'global').map(a => a.id);
  const upstreams = globalIds.length ? inheritUpstreamsFromLock(repoDir, globalIds, lockFile) : [];
  const projectIdsByName = new Map();
  for (const a of adopted) {
    if (a.scope !== 'project' || !a.project) continue;
    if (!projectIdsByName.has(a.project)) projectIdsByName.set(a.project, []);
    projectIdsByName.get(a.project).push(a.id);
  }
  for (const [projectName, ids] of projectIdsByName.entries()) {
    const projectRoot = cfg.projects?.[projectName];
    if (!projectRoot) continue;
    upstreams.push(...inheritProjectUpstreamsFromLock(repoDir, projectName, projectRoot, ids));
  }

  return {
    adopted,
    conflicts: effectivePlan.conflicts,
    skipped,
    ignored: effectivePlan.ignored,
    upstreams,
    copyFallbacks,
  };
}
