import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  loadApplied,
  loadConfig,
  resolvePathArg,
  saveApplied,
  saveConfig,
  skillsTargetDir,
  sourcesDir,
} from '../core/config.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import {
  aheadBehind,
  commit,
  conflictFiles,
  currentBranch,
  dirtyPaths,
  fetchRemoteAsync,
  getRemoteUrl,
  hasHead,
  isGitRepo,
  mergeInProgress,
  mergeRefAsync,
  pushBranchAsync,
  remoteRefExists,
  runGit,
  runGitAsync,
  stageAll,
} from '../core/git.mjs';
import {
  createSecretBlockError,
  directoryHash,
  IGNORED_DIR_NAMES,
  isValidId,
  isValidProjectName,
  loadAllowSecretRules,
  scanFilesForSecrets,
  scanMappedFilesForSecrets,
} from '../core/safety.mjs';
import {
  computeSourceId,
  listLocalProjectSourcePointers,
  listRemoteProjectSourcePointers,
  listSkillsInSourceDir,
  normalizeExternalRepoUrl,
  readProjectSourcePointer,
  readSourceManifest,
  removeDirWithRetry,
  removeGitInfoExclude,
  sourceCacheDir,
  updateGitInfoExclude,
  writeProjectSourcePointer,
  writeSourceManifest,
} from '../core/sources.mjs';
import { icon, stripAnsi, style } from '../core/ui.mjs';
import { loadUpstreams, saveUpstreams } from '../core/upstream.mjs';
import { copyTreeDereference, safeLstat, safeRealpath } from '../hosts/common.mjs';
import {
  linkMatchesTarget,
  pathKey,
  removeEntrySync,
  resolveLinkOps,
} from '../hosts/links.mjs';
import {
  auditProjectSkillsInDir,
  discoverRepoProjects,
  harvestProjects,
  resolveProjectSkillTargets,
} from '../hosts/projects.mjs';
import {
  dedupeSkillTargets,
  discoverRepoSkillIds,
  projectLinkWithFallback,
} from '../hosts/skills.mjs';

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function hasPersonalRepo(cfg, env) {
  return Boolean(cfg?.repoPath && isGitRepo(cfg.repoPath, { env }));
}

function emptySourceLedger(sourceEntry) {
  return {
    repo: sourceEntry.repo,
    scope: sourceEntry.scope || 'global',
    ...(sourceEntry.project ? { project: sourceEntry.project } : {}),
    ...(sourceEntry.projectDir ? { projectDir: sourceEntry.projectDir } : {}),
    skills: {},
    projectItems: { skills: {}, ompExtensions: {}, files: {} },
  };
}

function copyTreeFiltered(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (p) => !IGNORED_DIR_NAMES.has(basename(p)),
  });
}

function collectFilesRecursively(rootDir, prefix, out) {
  if (!existsSync(rootDir)) return;
  for (const name of readdirSync(rootDir).sort()) {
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
    if (st.isDirectory()) {
      collectFilesRecursively(full, rel, out);
    } else if (st.isFile()) {
      out.push({ fullPath: full, relativePath: rel });
    }
  }
}

function listProjectRepoEntries(repoDir, projectName) {
  const projDir = join(repoDir, 'projects', projectName);
  const skills = [];
  const skillsDir = join(projDir, 'skills');
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      const full = join(skillsDir, name);
      if (safeLstat(full)?.isDirectory() && existsSync(join(full, 'SKILL.md'))) {
        skills.push(name);
      }
    }
  }
  return {
    projDir,
    skills,
    hasFiles: existsSync(join(projDir, 'files')),
    hasExtensions: existsSync(join(projDir, 'extensions')),
    hasEnvProfiles: existsSync(join(projDir, 'env-profiles.json')),
  };
}

function ensureSourceGitRepo(cacheDir, repoUrl, branch, { env, createIfEmpty = false } = {}) {
  mkdirSync(dirname(cacheDir), { recursive: true });
  if (existsSync(cacheDir) && isGitRepo(cacheDir, { env })) {
    const existingRemote = getRemoteUrl(cacheDir, 'origin', { env });
    if (existingRemote !== repoUrl) {
      runGit(['remote', existingRemote ? 'set-url' : 'add', 'origin', repoUrl], { cwd: cacheDir, env, allowFailure: true });
    }
    return { cloned: false, cacheDir };
  }

  // Fresh clone into cacheDir (clean up with Windows EBUSY/EPERM retry on failure).
  if (existsSync(cacheDir)) {
    removeDirWithRetry(cacheDir);
  }
  const cloneRes = runGit(['clone', '--branch', branch, repoUrl, cacheDir], {
    env,
    allowFailure: true,
  });
  if (cloneRes.status === 0) {
    return { cloned: true, cacheDir };
  }

  // Retry without --branch in case the remote repo is brand new / empty or uses another default branch.
  removeDirWithRetry(cacheDir);
  const cloneFallback = runGit(['clone', repoUrl, cacheDir], {
    env,
    allowFailure: true,
  });
  if (cloneFallback.status === 0) {
    if (hasHead(cacheDir, { env })) {
      const cur = currentBranch(cacheDir, { env });
      if (cur !== branch) {
        const remoteHasBranch = remoteRefExists(cacheDir, 'origin', branch, { env });
        if (remoteHasBranch) {
          runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: cacheDir, env, allowFailure: true });
        } else if (createIfEmpty) {
          runGit(['checkout', '-B', branch], { cwd: cacheDir, env });
        }
      }
    } else if (createIfEmpty) {
      runGit(['checkout', '--orphan', branch], { cwd: cacheDir, env, allowFailure: true });
    }
    return { cloned: true, cacheDir };
  }

  removeDirWithRetry(cacheDir);
  const msg = (cloneRes.stderr || cloneFallback.stderr || cloneRes.stdout || 'git clone failed').trim();
  throw new AgearError(`Failed to clone external source "${repoUrl}" (branch "${branch}"): ${msg}`, {
    exitCode: EXIT_CODES.ACTION_REQUIRED,
    code: 'EXTERNAL_SOURCE_UNREACHABLE',
  });
}

function discoverExternalSkills(sourceDir) {
  const manifest = readSourceManifest(sourceDir);
  const skillsSubdir = join(sourceDir, 'skills');
  const found = [];

  if (existsSync(skillsSubdir)) {
    for (const name of readdirSync(skillsSubdir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      const full = join(skillsSubdir, name);
      if (safeLstat(full)?.isDirectory() && existsSync(join(full, 'SKILL.md'))) {
        found.push({ id: name, path: full, rel: `skills/${name}` });
      }
    }
  } else if (!manifest) {
    // Fallback for third-party Git skill repos without `agear-source.json` or `skills/` wrapper.
    if (existsSync(join(sourceDir, 'SKILL.md'))) {
      const id = basename(sourceDir).toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'skill';
      if (isValidId(id)) {
        found.push({ id, path: sourceDir, rel: '.' });
      }
    } else {
      for (const name of readdirSync(sourceDir).sort()) {
        if (name.startsWith('.') || IGNORED_DIR_NAMES.has(name) || !isValidId(name)) continue;
        const full = join(sourceDir, name);
        if (safeLstat(full)?.isDirectory() && existsSync(join(full, 'SKILL.md'))) {
          found.push({ id: name, path: full, rel: name });
        }
      }
    }
  }

  // If manifest lists subset skills, honor it when those dirs exist.
  const skillMap = new Map(found.map(s => [s.id, s]));
  const skills = manifest?.skills?.length
    ? manifest.skills.map(id => skillMap.get(id)).filter(Boolean)
    : found;

  return {
    manifest,
    skills,
    deprecated: manifest?.deprecated ?? {},
  };
}

function sortSourcesByJoinedAt(sourcesMap) {
  return Object.values(sourcesMap ?? {}).sort((a, b) => {
    const ta = String(a.joinedAt ?? '');
    const tb = String(b.joinedAt ?? '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function isLinkPointingToSource(linkPath, sourceId, recordedTarget, platform) {
  const st = safeLstat(linkPath);
  if (!st?.isSymbolicLink()) return false;
  const cacheDir = sourceCacheDir(sourceId);
  const raw = (() => {
    try { return readlinkSync(linkPath); } catch { return null; }
  })();
  const resolved = safeRealpath(linkPath);
  const targets = [recordedTarget, cacheDir].filter(Boolean);
  if (linkMatchesTarget(linkPath, targets, { platform, rawTarget: raw })) return true;
  if (resolved) {
    const ck = pathKey(safeRealpath(cacheDir) ?? cacheDir, { platform });
    const rk = pathKey(resolved, { platform });
    if (rk === ck || rk.startsWith(`${ck}/`) || rk.startsWith(`${ck}\\`)) return true;
  }
  return false;
}

/**
 * Pull fast-forward updates for a single external source without deleting anything on network/auth errors.
 */
export async function pullExternalSource(sourceEntry, { env, checkGhAuth } = {}) {
  const cacheDir = sourceCacheDir(sourceEntry.id);
  const branch = sourceEntry.branch || 'main';
  if (!existsSync(cacheDir) || !isGitRepo(cacheDir, { env })) {
    try {
      ensureSourceGitRepo(cacheDir, sourceEntry.repo, branch, { env });
      return { ok: true, id: sourceEntry.id, pulled: true, cacheDir };
    } catch (err) {
      return { ok: false, id: sourceEntry.id, code: 'EXTERNAL_SOURCE_UNREACHABLE', message: err.message, cacheDir };
    }
  }
  try {
    await fetchRemoteAsync(cacheDir, 'origin', { env, checkGhAuth, targetUrl: sourceEntry.repo });
  } catch (err) {
    return {
      ok: false,
      id: sourceEntry.id,
      code: 'EXTERNAL_SOURCE_UNREACHABLE',
      message: err.message || 'fetch failed',
      cacheDir,
    };
  }
  if (!hasHead(cacheDir, { env })) {
    if (remoteRefExists(cacheDir, 'origin', branch, { env })) {
      runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: cacheDir, env });
      return { ok: true, id: sourceEntry.id, pulled: true, cacheDir };
    }
    return { ok: true, id: sourceEntry.id, pulled: false, cacheDir };
  }
  const counts = aheadBehind(cacheDir, 'origin', branch, { env });
  if (!counts.hasRemoteBranch) {
    return { ok: true, id: sourceEntry.id, pulled: false, cacheDir };
  }
  if (counts.behind > 0 && counts.ahead === 0) {
    await runGitAsync(['merge', '--ff-only', `origin/${branch}`], { cwd: cacheDir, env });
    return { ok: true, id: sourceEntry.id, pulled: true, cacheDir };
  }
  return { ok: true, id: sourceEntry.id, pulled: false, cacheDir };
}

/**
 * Apply one external source to its global or project targets, honoring precedence and tombstones.
 */
export function applyExternalSource(sourceEntry, cfg, ledger, {
  dryRun = false,
  platform = process.platform,
  linkOps = {},
  personalGlobalIds = null,
  claimedGlobalIds = null,
  env,
} = {}) {
  const ops = resolveLinkOps({ platform, ...(linkOps ?? {}) });
  const cacheDir = sourceCacheDir(sourceEntry.id);
  const actions = [];
  const warnings = [];
  const tombstonesRemoved = [];
  const tombstonesDirty = [];
  const trackedExcludeNotices = [];

  const prevSrc = ledger.sources?.[sourceEntry.id] ?? emptySourceLedger(sourceEntry);
  const nextSrc = {
    repo: sourceEntry.repo,
    scope: sourceEntry.scope || 'global',
    ...(sourceEntry.project ? { project: sourceEntry.project } : {}),
    ...(sourceEntry.projectDir ? { projectDir: sourceEntry.projectDir } : {}),
    skills: { ...(prevSrc.skills ?? {}) },
    projectItems: {
      skills: { ...(prevSrc.projectItems?.skills ?? {}) },
      ompExtensions: { ...(prevSrc.projectItems?.ompExtensions ?? {}) },
      files: { ...(prevSrc.projectItems?.files ?? {}) },
    },
  };

  if (!existsSync(cacheDir)) {
    warnings.push(`External source "${sourceEntry.id}" cache is missing at ${cacheDir}.`);
    return { actions, warnings, nextSrc, tombstonesRemoved, tombstonesDirty, trackedExcludeNotices };
  }

  const { skills, deprecated } = discoverExternalSkills(cacheDir);
  const activeSkillMap = new Map(skills.map(s => [s.id, s]));

  if (sourceEntry.scope === 'project') {
    const localDir = sourceEntry.projectDir;
    if (!localDir || !existsSync(localDir)) {
      warnings.push(`External project source "${sourceEntry.id}" local dir does not exist: ${localDir}`);
      return { actions, warnings, nextSrc, tombstonesRemoved, tombstonesDirty, trackedExcludeNotices };
    }
    const targetDirs = resolveProjectSkillTargets(
      localDir,
      cfg.skillTargets,
      sourceEntry.project ? cfg.projectSkillTargets?.[sourceEntry.project] : null,
    );
    const excludeAdd = [];
    const excludeRemove = [];

    // 1. Handle tombstones (deprecated skills) strictly on project copies.
    for (const [key, rec] of Object.entries({ ...nextSrc.projectItems.skills })) {
      const colonIdx = key.lastIndexOf(':');
      const targetBase = colonIdx > 0 ? key.slice(0, colonIdx) : targetDirs[0];
      const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
      if (!deprecated[id]) continue;
      const destPath = join(targetBase, id);
      const relSub = relative(resolve(localDir), resolve(destPath)).replace(/\\/gu, '/');
      if (!existsSync(destPath)) {
        delete nextSrc.projectItems.skills[key];
        excludeRemove.push(relSub);
        tombstonesRemoved.push({ id, path: destPath, reason: deprecated[id].reason });
        continue;
      }
      const st = safeLstat(destPath);
      const localHash = st?.isDirectory() ? directoryHash(destPath) : null;
      if (rec?.hash && localHash && localHash !== rec.hash) {
        // Never delete locally modified dirty copy! Detach from ledger with clear warning.
        delete nextSrc.projectItems.skills[key];
        tombstonesDirty.push({ id, path: destPath, reason: deprecated[id].reason });
        warnings.push(`Deprecated skill "${id}" was locally modified at ${destPath} — preserved and detached from source "${sourceEntry.id}".`);
        actions.push({ source: sourceEntry.id, id, action: 'tombstone-dirty-preserved', path: destPath });
        continue;
      }
      if (!dryRun) {
        removeEntrySync(destPath, ops);
        delete nextSrc.projectItems.skills[key];
      }
      excludeRemove.push(relSub);
      tombstonesRemoved.push({ id, path: destPath, reason: deprecated[id].reason });
      actions.push({ source: sourceEntry.id, id, action: 'tombstone-removed', path: destPath });
    }

    // 1b. Non-tombstone ledger reconciliation: remove unmodified managed copies deleted upstream
    // (prevents zombie resurrection on Machine B's 2nd sync). Dirty copies stay preserved & detached.
    for (const [key, rec] of Object.entries({ ...nextSrc.projectItems.skills })) {
      const colonIdx = key.lastIndexOf(':');
      const targetBase = colonIdx > 0 ? key.slice(0, colonIdx) : targetDirs[0];
      const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
      if (activeSkillMap.has(id) || deprecated[id]) continue;
      const destPath = join(targetBase, id);
      const relSub = relative(resolve(localDir), resolve(destPath)).replace(/\\/gu, '/');
      if (!existsSync(destPath)) {
        delete nextSrc.projectItems.skills[key];
        excludeRemove.push(relSub);
        continue;
      }
      const st = safeLstat(destPath);
      const localHash = st?.isDirectory() ? directoryHash(destPath) : null;
      if (rec?.hash && localHash && localHash !== rec.hash) {
        delete nextSrc.projectItems.skills[key];
        warnings.push(`Skill "${id}" was removed from source "${sourceEntry.id}" but modified locally at ${destPath} — preserved and detached from source.`);
        actions.push({ source: sourceEntry.id, id, action: 'removed-upstream-dirty-preserved', path: destPath });
        continue;
      }
      if (!dryRun) {
        removeEntrySync(destPath, ops);
        delete nextSrc.projectItems.skills[key];
      }
      excludeRemove.push(relSub);
      actions.push({ source: sourceEntry.id, id, action: 'removed-upstream', path: destPath });
    }

    // 2. Project active skills as in-workspace managed copies.
    for (const targetBase of targetDirs) {
      if (!dryRun) mkdirSync(targetBase, { recursive: true });
      for (const skill of skills) {
        if (deprecated[skill.id]) continue;
        const destPath = join(targetBase, skill.id);
        const key = `${targetBase}:${skill.id}`;
        const relSub = relative(resolve(localDir), resolve(destPath)).replace(/\\/gu, '/');
        const srcHash = directoryHash(skill.path);
        const rec = nextSrc.projectItems.skills[key];
        const st = safeLstat(destPath);

        if (!st) {
          if (!dryRun) {
            copyTreeDereference(skill.path, destPath);
            nextSrc.projectItems.skills[key] = { target: skill.path, hash: srcHash, mode: 'copy' };
          }
          excludeAdd.push(relSub);
          actions.push({ source: sourceEntry.id, id: skill.id, action: 'copy', path: destPath });
        } else if (st.isDirectory() && !st.isSymbolicLink()) {
          const localHash = directoryHash(destPath);
          if (localHash === srcHash) {
            nextSrc.projectItems.skills[key] = { target: skill.path, hash: srcHash, mode: 'copy' };
            excludeAdd.push(relSub);
            actions.push({ source: sourceEntry.id, id: skill.id, action: 'synced', path: destPath });
          } else if (rec?.hash && localHash === rec.hash) {
            if (!dryRun) {
              copyTreeDereference(skill.path, destPath);
              nextSrc.projectItems.skills[key] = { target: skill.path, hash: srcHash, mode: 'copy' };
            }
            excludeAdd.push(relSub);
            actions.push({ source: sourceEntry.id, id: skill.id, action: 'updated', path: destPath });
          } else {
            excludeAdd.push(relSub);
            actions.push({ source: sourceEntry.id, id: skill.id, action: 'local-modified', path: destPath });
          }
        }
      }
    }

    // 3. Project optional `files/**` into localDir.
    const filesRoot = join(cacheDir, 'files');
    if (existsSync(filesRoot)) {
      const entries = [];
      collectFilesRecursively(filesRoot, '', entries);
      for (const entry of entries) {
        const destPath = join(localDir, entry.relativePath);
        const srcHash = fileHash(entry.fullPath);
        const rec = nextSrc.projectItems.files[entry.relativePath];
        if (!existsSync(destPath)) {
          if (!dryRun) {
            mkdirSync(dirname(destPath), { recursive: true });
            cpSync(entry.fullPath, destPath, { force: true });
            nextSrc.projectItems.files[entry.relativePath] = { target: entry.fullPath, hash: srcHash, mode: 'copy' };
          }
          actions.push({ source: sourceEntry.id, id: entry.relativePath, action: 'copy', path: destPath });
        } else {
          const localHash = fileHash(destPath);
          if (localHash === srcHash) {
            nextSrc.projectItems.files[entry.relativePath] = { target: entry.fullPath, hash: srcHash, mode: 'copy' };
          } else if (rec?.hash && localHash === rec.hash) {
            if (!dryRun) {
              cpSync(entry.fullPath, destPath, { force: true });
              nextSrc.projectItems.files[entry.relativePath] = { target: entry.fullPath, hash: srcHash, mode: 'copy' };
            }
            actions.push({ source: sourceEntry.id, id: entry.relativePath, action: 'updated', path: destPath });
          } else {
            actions.push({ source: sourceEntry.id, id: entry.relativePath, action: 'local-modified', path: destPath });
          }
        }
      }
    }

    if (!dryRun && (excludeAdd.length || excludeRemove.length)) {
      const excRes = updateGitInfoExclude(localDir, { add: excludeAdd, remove: excludeRemove, env });
      if (excRes.trackedSkipped?.length) {
        trackedExcludeNotices.push(...excRes.trackedSkipped);
        warnings.push(`Skipped .git/info/exclude for tracked path(s): ${excRes.trackedSkipped.join(', ')}`);
      }
    }

    return { actions, warnings, nextSrc, tombstonesRemoved, tombstonesDirty, trackedExcludeNotices };
  }

  // ── Global external source projection ──
  const targets = dedupeSkillTargets(cfg.skillTargets ?? [skillsTargetDir()], { platform: ops.platform });
  const personalIds = personalGlobalIds ?? (hasPersonalRepo(cfg, env) ? discoverRepoSkillIds(cfg.repoPath) : new Set());

  for (const targetBase of targets) {
    if (!dryRun) mkdirSync(targetBase, { recursive: true });
    const prevTarget = { ...(nextSrc.skills[targetBase] ?? {}) };

    // 1. Handle tombstones (deprecated skills).
    for (const [id, rec] of Object.entries({ ...prevTarget })) {
      if (!deprecated[id]) continue;
      const linkPath = join(targetBase, id);
      const st = safeLstat(linkPath);
      if (!st) {
        delete prevTarget[id];
        tombstonesRemoved.push({ id, path: linkPath, reason: deprecated[id].reason });
        continue;
      }
      if (st.isSymbolicLink() && isLinkPointingToSource(linkPath, sourceEntry.id, rec.target, ops.platform)) {
        if (!dryRun) {
          removeEntrySync(linkPath, ops);
          delete prevTarget[id];
        }
        tombstonesRemoved.push({ id, path: linkPath, reason: deprecated[id].reason });
        actions.push({ source: sourceEntry.id, id, action: 'tombstone-removed', path: linkPath });
      } else if (st.isDirectory() && rec.mode === 'copy' && rec.treeHash) {
        const localHash = directoryHash(linkPath);
        if (localHash === rec.treeHash) {
          if (!dryRun) {
            removeEntrySync(linkPath, ops);
            delete prevTarget[id];
          }
          tombstonesRemoved.push({ id, path: linkPath, reason: deprecated[id].reason });
          actions.push({ source: sourceEntry.id, id, action: 'tombstone-removed', path: linkPath });
        } else {
          delete prevTarget[id];
          tombstonesDirty.push({ id, path: linkPath, reason: deprecated[id].reason });
          warnings.push(`Deprecated skill "${id}" was locally modified at ${linkPath} — preserved and detached from source "${sourceEntry.id}".`);
          actions.push({ source: sourceEntry.id, id, action: 'tombstone-dirty-preserved', path: linkPath });
        }
      } else {
        delete prevTarget[id];
      }
    }

    // 2. Project active skills with precedence: Personal Global > Read-Only External Source (joinedAt order).
    for (const skill of skills) {
      if (deprecated[skill.id]) continue;
      const linkPath = join(targetBase, skill.id);
      if (personalIds.has(skill.id)) {
        // Personal global wins; release ledger ownership so no false conflict occurs.
        if (prevTarget[skill.id]) delete prevTarget[skill.id];
        actions.push({
          source: sourceEntry.id,
          id: skill.id,
          action: 'shadowed',
          shadowedBy: 'personal-global',
          path: linkPath,
          hint: 'overridden by personal global skill',
        });
        continue;
      }
      if (claimedGlobalIds) {
        const winner = claimedGlobalIds.get(skill.id);
        if (winner && winner !== sourceEntry.id) {
          warnings.push(`Skill "${skill.id}" from source "${sourceEntry.id}" is shadowed by earlier joined source "${winner}".`);
          actions.push({
            source: sourceEntry.id,
            id: skill.id,
            action: 'shadowed',
            shadowedBy: winner,
            path: linkPath,
            hint: `overridden by earlier source ${winner}`,
          });
          continue;
        }
        claimedGlobalIds.set(skill.id, sourceEntry.id);
      }

      const srcHash = directoryHash(skill.path);
      const st = safeLstat(linkPath);
      if (!st) {
        if (!dryRun) {
          const projected = projectLinkWithFallback(skill.path, linkPath, ops);
          prevTarget[skill.id] = {
            target: skill.path,
            treeHash: srcHash,
            mode: projected.mode,
          };
          actions.push({
            source: sourceEntry.id,
            id: skill.id,
            action: projected.mode === 'copy' ? 'copy' : 'link',
            path: linkPath,
          });
        } else {
          actions.push({ source: sourceEntry.id, id: skill.id, action: 'link', path: linkPath });
        }
      } else if (st.isSymbolicLink() && isLinkPointingToSource(linkPath, sourceEntry.id, prevTarget[skill.id]?.target, ops.platform)) {
        prevTarget[skill.id] = { target: skill.path, treeHash: srcHash, mode: 'link' };
        actions.push({ source: sourceEntry.id, id: skill.id, action: 'synced', path: linkPath });
      } else if (st.isDirectory() && !st.isSymbolicLink() && prevTarget[skill.id]?.mode === 'copy') {
        const localHash = directoryHash(linkPath);
        if (localHash === srcHash) {
          prevTarget[skill.id] = { target: skill.path, treeHash: srcHash, mode: 'copy' };
          actions.push({ source: sourceEntry.id, id: skill.id, action: 'synced', path: linkPath });
        } else if (localHash === prevTarget[skill.id].treeHash) {
          if (!dryRun) {
            copyTreeDereference(skill.path, linkPath);
            prevTarget[skill.id] = { target: skill.path, treeHash: srcHash, mode: 'copy' };
          }
          actions.push({ source: sourceEntry.id, id: skill.id, action: 'updated', path: linkPath });
        } else {
          actions.push({ source: sourceEntry.id, id: skill.id, action: 'conflict', path: linkPath });
        }
      } else {
        actions.push({ source: sourceEntry.id, id: skill.id, action: 'conflict', path: linkPath, hint: 'existing unmanaged entry preserved' });
      }
    }

    // 3. Clean stale entries removed from source without being marked deprecated (links & unmodified copies).
    for (const [id, rec] of Object.entries({ ...prevTarget })) {
      if (activeSkillMap.has(id) || deprecated[id]) continue;
      const linkPath = join(targetBase, id);
      const st = safeLstat(linkPath);
      if (!st) {
        delete prevTarget[id];
      } else if (st.isSymbolicLink() && isLinkPointingToSource(linkPath, sourceEntry.id, rec.target, ops.platform)) {
        if (!dryRun) {
          removeEntrySync(linkPath, ops);
          delete prevTarget[id];
        }
        actions.push({ source: sourceEntry.id, id, action: 'unlinked-stale', path: linkPath });
      } else if (st.isDirectory() && rec.mode === 'copy' && rec.treeHash) {
        const localHash = directoryHash(linkPath);
        if (localHash === rec.treeHash) {
          if (!dryRun) {
            removeEntrySync(linkPath, ops);
            delete prevTarget[id];
          }
          actions.push({ source: sourceEntry.id, id, action: 'removed-upstream', path: linkPath });
        } else {
          delete prevTarget[id];
          warnings.push(`Skill "${id}" was removed from source "${sourceEntry.id}" but modified locally at ${linkPath} — preserved and detached from source.`);
          actions.push({ source: sourceEntry.id, id, action: 'removed-upstream-dirty-preserved', path: linkPath });
        }
      }
    }

    nextSrc.skills[targetBase] = prevTarget;
  }

  return { actions, warnings, nextSrc, tombstonesRemoved, tombstonesDirty, trackedExcludeNotices };
}

/**
 * Apply all configured external sources in deterministic joinedAt order.
 */
export function applyAllExternalSources(cfg, ledger, opts = {}) {
  const ordered = sortSourcesByJoinedAt(cfg.sources);
  const nextSources = { ...(ledger.sources ?? {}) };
  const actions = [];
  const warnings = [];
  const tombstonesRemoved = [];
  const tombstonesDirty = [];
  const personalGlobalIds = hasPersonalRepo(cfg, opts.env) ? discoverRepoSkillIds(cfg.repoPath) : new Set();
  const claimedGlobalIds = new Map();

  for (const sourceEntry of ordered) {
    const res = applyExternalSource(sourceEntry, cfg, { ...ledger, sources: nextSources }, {
      ...opts,
      personalGlobalIds,
      claimedGlobalIds,
    });
    nextSources[sourceEntry.id] = res.nextSrc;
    actions.push(...res.actions);
    warnings.push(...res.warnings);
    tombstonesRemoved.push(...res.tombstonesRemoved);
    tombstonesDirty.push(...res.tombstonesDirty);
  }

  return { actions, warnings, nextSources, tombstonesRemoved, tombstonesDirty };
}

/**
 * Sync one external source (read-write: adopt -> harvest -> secret scan -> commit -> fetch/merge -> push;
 * read-only: fast-forward pull only).
 */
export async function syncExternalSource(sourceEntry, cfg, ledger, opts = {}) {
  const cacheDir = sourceCacheDir(sourceEntry.id);
  const branch = sourceEntry.branch || 'main';
  const summary = {
    id: sourceEntry.id,
    project: sourceEntry.project ?? null,
    repo: sourceEntry.repo,
    mode: sourceEntry.mode,
    status: 'synced',
    code: 'OK',
    message: '',
  };

  if (sourceEntry.mode === 'read-only') {
    const pull = await pullExternalSource(sourceEntry, { env: opts.env, checkGhAuth: opts.checkGhAuth });
    if (!pull.ok) {
      return { ...summary, status: 'error', code: pull.code, message: pull.message };
    }
    return { ...summary, status: pull.pulled ? 'pulled' : 'up-to-date', message: pull.pulled ? 'Pulled latest changes.' : 'Up to date.' };
  }

  // Ensure cache exists
  if (!existsSync(cacheDir) || !isGitRepo(cacheDir, { env: opts.env })) {
    try {
      ensureSourceGitRepo(cacheDir, sourceEntry.repo, branch, { env: opts.env });
    } catch (err) {
      return { ...summary, status: 'error', code: 'EXTERNAL_SOURCE_UNREACHABLE', message: err.message };
    }
  }

  // For project-scoped read-write sources, adopt new local skills & harvest dirty local edits.
  if (sourceEntry.scope === 'project' && sourceEntry.projectDir && existsSync(sourceEntry.projectDir)) {
    const targetDirs = resolveProjectSkillTargets(
      sourceEntry.projectDir,
      cfg.skillTargets,
      sourceEntry.project ? cfg.projectSkillTargets?.[sourceEntry.project] : null,
    );
    const repoSkillIds = new Set(listSkillsInSourceDir(cacheDir));
    const audit = auditProjectSkillsInDir(sourceEntry.projectDir, targetDirs, repoSkillIds);
    const srcLedger = ledger.sources?.[sourceEntry.id] ?? emptySourceLedger(sourceEntry);
    const nextProjSkills = { ...(srcLedger.projectItems?.skills ?? {}) };
    const candidateEntries = [];

    // Skip adopting skills that were deleted upstream and intentionally left detached as dirty local copies.
    const removedUpstreamDirty = new Set();
    const { skills: activeSrcSkills } = discoverExternalSkills(cacheDir);
    const activeSrcIds = new Set(activeSrcSkills.map(s => s.id));
    const managedNow = new Set(Object.keys(nextProjSkills).map(k => {
      const idx = k.lastIndexOf(':');
      return idx > 0 ? k.slice(idx + 1) : k;
    }));
    const lastHeadCommit = runGit(['log', '--diff-filter=D', '--summary', '--name-only', '-n', '20', '--pretty=format:', '--', 'skills/'], { cwd: cacheDir, env: opts.env, allowFailure: true });
    if (lastHeadCommit.status === 0 && lastHeadCommit.stdout) {
      for (const line of lastHeadCommit.stdout.split(/\r?\n/u)) {
        const m = /^skills\/([^/]+)\/SKILL\.md$/u.exec(line.trim());
        if (m && !activeSrcIds.has(m[1]) && !managedNow.has(m[1])) {
          removedUpstreamDirty.add(m[1]);
        }
      }
    }

    for (const u of audit.untrackedSkills) {
      if (u.conflictingSources || removedUpstreamDirty.has(u.id)) continue;
      collectFilesRecursively(u.resolvedPath, `skills/${u.id}`, candidateEntries);
    }

    if (candidateEntries.length) {
      const findings = scanMappedFilesForSecrets(candidateEntries, loadAllowSecretRules(cacheDir));
      if (findings.length) {
        const err = createSecretBlockError(findings, { repoDir: cacheDir });
        return { ...summary, status: 'secret-blocked', code: 'SECRET_DETECTED', message: err.message, findings, exitCode: EXIT_CODES.SECRET_BLOCKED };
      }
      for (const u of audit.untrackedSkills) {
        if (u.conflictingSources || removedUpstreamDirty.has(u.id)) continue;
        const dest = join(cacheDir, 'skills', u.id);
        copyTreeFiltered(u.resolvedPath, dest);
        const h = directoryHash(dest);
        for (const src of u.sources) {
          nextProjSkills[`${src.targetDir}:${u.id}`] = { target: dest, hash: h, mode: 'copy' };
        }
      }
    }

    // Harvest one-sided edits on managed project skills directly into `<cacheDir>/skills/<id>`.
    const harvestCandidates = [];
    for (const [key, rec] of Object.entries(nextProjSkills)) {
      const colonIdx = key.lastIndexOf(':');
      const targetBase = colonIdx > 0 ? key.slice(0, colonIdx) : targetDirs[0];
      const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
      const destPath = join(targetBase, id);
      const extPath = join(cacheDir, 'skills', id);
      if (!existsSync(destPath) || !existsSync(extPath)) continue;
      const st = safeLstat(destPath);
      if (!st?.isDirectory() || st.isSymbolicLink()) continue;
      const localHash = directoryHash(destPath);
      const extHash = directoryHash(extPath);
      const baseHash = rec?.hash ?? null;
      if (localHash === extHash) {
        nextProjSkills[key] = { ...rec, target: extPath, hash: extHash, mode: 'copy' };
        continue;
      }
      if (baseHash && localHash !== baseHash && extHash === baseHash) {
        harvestCandidates.push({ key, id, destPath, extPath, localHash });
      } else if (baseHash && localHash !== baseHash && extHash !== baseHash) {
        return {
          ...summary,
          status: 'conflict',
          code: 'CONFLICTS_FOUND',
          message: `Two-sided conflict on external project skill "${id}" (local draft and remote both modified).`,
        };
      }
    }

    if (harvestCandidates.length > 0) {
      const hScan = [];
      for (const hc of harvestCandidates) {
        collectFilesRecursively(hc.destPath, `skills/${hc.id}`, hScan);
      }
      const hFindings = scanMappedFilesForSecrets(hScan, loadAllowSecretRules(cacheDir));
      if (hFindings.length > 0) {
        const err = createSecretBlockError(hFindings, { repoDir: cacheDir });
        return { ...summary, status: 'secret-blocked', code: 'SECRET_DETECTED', message: err.message, findings: hFindings, exitCode: EXIT_CODES.SECRET_BLOCKED };
      }
      for (const hc of harvestCandidates) {
        copyTreeFiltered(hc.destPath, hc.extPath);
        const newHash = directoryHash(hc.extPath);
        nextProjSkills[hc.key] = { target: hc.extPath, hash: newHash, mode: 'copy' };
      }
    }

    const latestLedger = loadApplied();
    saveApplied({
      ...latestLedger,
      sources: {
        ...(latestLedger.sources ?? {}),
        [sourceEntry.id]: {
          ...srcLedger,
          projectItems: {
            skills: nextProjSkills,
            ompExtensions: srcLedger.projectItems?.ompExtensions ?? {},
            files: srcLedger.projectItems?.files ?? {},
          },
        },
      },
    });

    // Keep manifest skills list updated (only rewrite when skills actually changed).
    const manifest = readSourceManifest(cacheDir);
    if (manifest) {
      const nextSkills = listSkillsInSourceDir(cacheDir);
      const changed = nextSkills.length !== manifest.skills.length
        || nextSkills.some((s, i) => s !== manifest.skills[i]);
      if (changed) {
        writeSourceManifest(cacheDir, {
          ...manifest,
          skills: nextSkills,
        });
      }
    }
  }

  // Commit any local changes after secret scan.
  const dirty = dirtyPaths(cacheDir, { env: opts.env });
  if (dirty.length > 0) {
    const findings = scanFilesForSecrets(cacheDir, dirty, loadAllowSecretRules(cacheDir));
    if (findings.length > 0) {
      const err = createSecretBlockError(findings, { repoDir: cacheDir });
      return { ...summary, status: 'secret-blocked', code: 'SECRET_DETECTED', message: err.message, findings, exitCode: EXIT_CODES.SECRET_BLOCKED };
    }
    stageAll(cacheDir, { env: opts.env });
    // Guard against CRLF-only stat dirtiness where `git add -A` stages nothing on Windows.
    const hasStaged = runGit(['diff', '--cached', '--quiet'], { cwd: cacheDir, env: opts.env, allowFailure: true }).status !== 0;
    if (hasStaged) {
      commit(cacheDir, `sync(${hostname()}): update ${sourceEntry.project || sourceEntry.id}`, { env: opts.env });
    }
  }

  // Fetch & merge remote.
  try {
    await fetchRemoteAsync(cacheDir, 'origin', { env: opts.env, checkGhAuth: opts.checkGhAuth, targetUrl: sourceEntry.repo });
  } catch (err) {
    return { ...summary, status: 'error', code: 'EXTERNAL_SOURCE_UNREACHABLE', message: err.message };
  }

  if (hasHead(cacheDir, { env: opts.env }) && remoteRefExists(cacheDir, 'origin', branch, { env: opts.env })) {
    const counts = aheadBehind(cacheDir, 'origin', branch, { env: opts.env });
    if (counts.behind > 0) {
      const merged = await mergeRefAsync(cacheDir, `origin/${branch}`, { env: opts.env });
      if (!merged.ok) {
        return {
          ...summary,
          status: 'conflict',
          code: 'CONFLICTS_FOUND',
          message: `Merge conflicts in ${merged.conflicts.join(', ')}`,
          conflicts: merged.conflicts,
        };
      }
    }
  }

  // Push if ahead.
  if (hasHead(cacheDir, { env: opts.env }) && !opts.noPush) {
    const counts = aheadBehind(cacheDir, 'origin', branch, { env: opts.env });
    if (!counts.hasRemoteBranch || counts.ahead > 0) {
      try {
        await pushBranchAsync(cacheDir, 'origin', branch, { env: opts.env, checkGhAuth: opts.checkGhAuth, targetUrl: sourceEntry.repo });
      } catch (err) {
        return { ...summary, status: 'error', code: 'EXTERNAL_SOURCE_PUSH_FAILED', message: err.message };
      }
    }
  }

  return { ...summary, status: 'synced', message: 'Synced external source.' };
}

/**
 * Reconcile `<personalRepo>/projects/<proj>/source.json` pointers on Machine B during `agear sync`.
 * Preserves old baseline hashes when migrating `ledger.projects[<proj>]` -> `ledger.sources[sourceId].projectItems`.
 */
export function reconcileDetachedProjectPointers(repoDir, cfg, ledger, { env, alreadyFetched = false, remoteRef = null } = {}) {
  const pointers = listLocalProjectSourcePointers(repoDir);
  if (remoteRef && !alreadyFetched) {
    const remotePtrs = listRemoteProjectSourcePointers(repoDir, remoteRef, { env });
    for (const [k, v] of remotePtrs.entries()) {
      if (!pointers.has(k)) pointers.set(k, v);
    }
  }

  if (!pointers.size) {
    return { cfg, ledger, switched: [], errors: [] };
  }

  let nextCfg = { ...cfg, sources: { ...(cfg.sources ?? {}) }, projects: { ...(cfg.projects ?? {}) } };
  let nextLedger = {
    ...ledger,
    projects: { ...(ledger.projects ?? {}) },
    sources: { ...(ledger.sources ?? {}) },
  };
  const switched = [];
  const errors = [];

  for (const [projectName, ptr] of pointers.entries()) {
    const localDir = nextCfg.projects[projectName] ?? null;
    if (!localDir) continue; // not bound on this machine

    const sourceId = computeSourceId(ptr.repo, ptr.branch);
    const cacheDir = sourceCacheDir(sourceId);
    const oldProjRec = nextLedger.projects[projectName] ?? null;

    try {
      ensureSourceGitRepo(cacheDir, ptr.repo, ptr.branch, { env });
    } catch (err) {
      // Unreachable: mark pendingExternalPointer so applyProjects skips stale-removed!
      if (oldProjRec) {
        nextLedger.projects[projectName] = { ...oldProjRec, pendingExternalPointer: true };
      }
      errors.push({
        id: sourceId,
        project: projectName,
        repo: ptr.repo,
        mode: ptr.mode,
        status: 'error',
        code: 'EXTERNAL_SOURCE_UNREACHABLE',
        message: err.message,
      });
      continue;
    }

    // Clone succeeded -> register external source & migrate ledger preserving baseline hashes!
    const sourceEntry = {
      id: sourceId,
      repo: ptr.repo,
      branch: ptr.branch,
      mode: ptr.mode,
      scope: 'project',
      project: projectName,
      projectDir: localDir,
      origin: 'detached-project',
      joinedAt: new Date().toISOString(),
    };
    nextCfg.sources[sourceId] = sourceEntry;
    delete nextCfg.projects[projectName];

    const migratedItems = { skills: {}, ompExtensions: {}, files: {} };
    if (oldProjRec) {
      for (const [key, val] of Object.entries(oldProjRec.skills ?? {})) {
        const colonIdx = key.lastIndexOf(':');
        const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
        migratedItems.skills[key] = {
          ...val,
          target: join(cacheDir, 'skills', id),
        };
      }
      for (const [key, val] of Object.entries(oldProjRec.ompExtensions ?? {})) {
        migratedItems.ompExtensions[key] = {
          ...val,
          target: join(cacheDir, 'extensions', 'omp', key),
        };
      }
      for (const [rel, val] of Object.entries(oldProjRec.files ?? {})) {
        migratedItems.files[rel] = {
          ...val,
          target: join(cacheDir, 'files', rel),
        };
      }
      delete nextLedger.projects[projectName];
    }

    nextLedger.sources[sourceId] = {
      repo: ptr.repo,
      scope: 'project',
      project: projectName,
      projectDir: localDir,
      skills: {},
      projectItems: migratedItems,
    };

    switched.push({ id: sourceId, project: projectName, repo: ptr.repo, mode: ptr.mode });
  }

  if (switched.length > 0) {
    nextCfg = saveConfig(nextCfg);
    nextLedger = saveApplied(nextLedger);
  } else if (errors.length > 0) {
    nextLedger = saveApplied(nextLedger);
  }

  return { cfg: nextCfg, ledger: nextLedger, switched, errors };
}

/**
 * `agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]`
 */
export async function runProjectDetach(args = [], opts = {}) {
  const cfg = loadConfig();
  if (cfg.syncMode === 'read-only') {
    throw new AgearError(
      'Cannot detach a project while syncMode is "read-only". Switch with `agear config set syncMode read-write` first.',
      { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'READ_ONLY_MODE' },
    );
  }
  if (!hasPersonalRepo(cfg, opts.env)) {
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }
  if (mergeInProgress(cfg.repoPath)) {
    throw new AgearError('A merge is in progress in your personal repo. Finish or abort it before detaching a project.', {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'MERGE_IN_PROGRESS',
    });
  }

  let projectName = args[0];
  let repoArg = args[1];

  if ((!projectName || !repoArg) && opts.interactive && !opts.json && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!projectName) projectName = (await rl.question('Project name to detach: ')).trim();
      if (!repoArg) repoArg = (await rl.question('Standalone external Git repo URL/path: ')).trim();
    } finally {
      rl.close();
    }
  }

  if (!projectName || !repoArg) {
    throw new AgearError(
      'Usage: agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]',
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
    );
  }
  if (!isValidProjectName(projectName)) {
    throw new AgearError(`Invalid project name "${projectName}".`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }

  const repoDir = cfg.repoPath;
  const projInfo = listProjectRepoEntries(repoDir, projectName);
  if (!existsSync(projInfo.projDir)) {
    throw new AgearError(`Project "${projectName}" not found at ${projInfo.projDir}.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'NOT_FOUND',
    });
  }
  if (readProjectSourcePointer(repoDir, projectName)) {
    throw new AgearError(`Project "${projectName}" is already detached via source.json.`, {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'ALREADY_DETACHED',
    });
  }

  const repoUrl = normalizeExternalRepoUrl(repoArg);
  const branch = opts.branch || 'main';
  const mode = opts.readOnly ? 'read-only' : 'read-write';
  const sourceId = computeSourceId(repoUrl, branch);
  const cacheDir = sourceCacheDir(sourceId);
  const noPointer = Boolean(opts.noPointer);
  const ledger = loadApplied();

  // 1. Scoped harvest & secret scan before touching any remote.
  const localDir = cfg.projects?.[projectName] ?? null;
  if (localDir && existsSync(localDir)) {
    const scopedCfg = { ...cfg, projects: { [projectName]: localDir } };
    harvestProjects(repoDir, scopedCfg, ledger, { dryRun: true });
  }

  const scanEntries = [];
  collectFilesRecursively(projInfo.projDir, '', scanEntries);
  // Also merge pending unharvested local files from the bound project directory so --dry-run
  // blocks exit 3 on dirty local secrets without inheriting personal repo path-based allowSecrets.
  if (localDir && existsSync(localDir)) {
    const targetDirs = resolveProjectSkillTargets(localDir, cfg.skillTargets, cfg.projectSkillTargets?.[projectName]);
    for (const tDir of targetDirs) {
      if (!existsSync(tDir)) continue;
      for (const name of readdirSync(tDir).sort()) {
        if (name.startsWith('.') || !isValidId(name)) continue;
        const skillDir = join(tDir, name);
        if (safeLstat(skillDir)?.isDirectory() && existsSync(join(skillDir, 'SKILL.md'))) {
          collectFilesRecursively(skillDir, `skills/${name}`, scanEntries);
        }
      }
    }
  }
  const findings = scanMappedFilesForSecrets(scanEntries, []);
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }

  if (opts.dryRun) {
    const payload = {
      dryRun: true,
      project: projectName,
      sourceId,
      repo: repoUrl,
      branch,
      mode,
      noPointer,
      skills: projInfo.skills,
    };
    return {
      text: opts.json
        ? JSON.stringify(jsonEnvelope(payload), null, 2)
        : [
            `${icon.info()} ${style.yellow(`Dry run — would detach project "${projectName}" to ${repoUrl}:`)}`,
            `  ${icon.bullet()} Source ID: ${style.white(sourceId)} (${mode}, branch: ${branch})`,
            `  ${icon.bullet()} Skills: ${projInfo.skills.join(', ') || '(none)'}`,
            `  ${icon.bullet()} Pointer: ${noPointer ? 'none (--no-pointer)' : `projects/${projectName}/source.json`}`,
          ].join('\n'),
      ...payload,
      exitCode: EXIT_CODES.OK,
    };
  }

  // 2. Harvest for real into personal repo before copying out.
  if (localDir && existsSync(localDir)) {
    const scopedCfg = { ...cfg, projects: { [projectName]: localDir } };
    harvestProjects(repoDir, scopedCfg, ledger, { persistLedger: true });
  }

  // 3. Push external repo FIRST (rollback cache on any failure with 0 changes to personal repo/ledger!).
  try {
    ensureSourceGitRepo(cacheDir, repoUrl, branch, { env: opts.env, createIfEmpty: true });
    for (const sub of ['skills', 'files', 'extensions']) {
      const srcSub = join(projInfo.projDir, sub);
      if (existsSync(srcSub)) {
        copyTreeFiltered(srcSub, join(cacheDir, sub));
      }
    }
    const envProfilesFile = join(projInfo.projDir, 'env-profiles.json');
    if (existsSync(envProfilesFile)) {
      cpSync(envProfilesFile, join(cacheDir, 'env-profiles.json'), { force: true });
    }

    // Extract & remap upstreams.json (`skills['project/<proj>/<id>']` -> `skills['<id>']`).
    const personalUpstreams = loadUpstreams(repoDir);
    const personalSkillsMap = personalUpstreams?.skills && typeof personalUpstreams.skills === 'object'
      ? personalUpstreams.skills
      : {};
    const prefix = `project/${projectName}/`;
    const extUpstreamsSkills = {};
    for (const [k, v] of Object.entries(personalSkillsMap)) {
      if (k.startsWith(prefix)) {
        const cleanId = k.slice(prefix.length);
        const { project: _p, ...rest } = (v && typeof v === 'object' ? v : {});
        extUpstreamsSkills[cleanId] = { ...rest, skillId: cleanId };
      } else if (v?.project === projectName) {
        const cleanId = v.skillId || k;
        const { project: _p, ...rest } = v;
        extUpstreamsSkills[cleanId] = { ...rest, skillId: cleanId };
      }
    }
    if (Object.keys(extUpstreamsSkills).length > 0) {
      saveUpstreams(cacheDir, { version: 1, skills: extUpstreamsSkills });
    }

    // Write unified manifest `agear-source.json`.
    const skillsList = listSkillsInSourceDir(cacheDir);
    writeSourceManifest(cacheDir, {
      kind: 'project',
      name: projectName,
      skills: skillsList,
      deprecated: {},
    });

    stageAll(cacheDir, { env: opts.env });
    if (dirtyPaths(cacheDir, { env: opts.env }).length > 0 || !hasHead(cacheDir, { env: opts.env })) {
      commit(cacheDir, `detach(${hostname()}): initialize standalone project ${projectName}`, { env: opts.env });
    }
    await pushBranchAsync(cacheDir, 'origin', branch, {
      env: opts.env,
      checkGhAuth: opts.checkGhAuth,
      targetUrl: repoUrl,
    });
  } catch (err) {
    removeDirWithRetry(cacheDir);
    throw new AgearError(
      `Failed to push standalone repo "${repoUrl}" — personal repo and ledger were NOT modified: ${err.message}`,
      { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'EXTERNAL_PUSH_FAILED' },
    );
  }

  // 4. Only AFTER external push succeeds: update personal repo, config, and ledger.
  for (const sub of ['skills', 'files', 'extensions']) {
    rmSync(join(projInfo.projDir, sub), { recursive: true, force: true });
  }
  rmSync(join(projInfo.projDir, 'env-profiles.json'), { force: true });

  if (noPointer) {
    rmSync(projInfo.projDir, { recursive: true, force: true });
  } else {
    writeProjectSourcePointer(repoDir, projectName, { repo: repoUrl, branch, mode });
  }

  // Clean personal upstreams for detached project.
  const latestUpstreams = loadUpstreams(repoDir);
  const latestSkillsMap = latestUpstreams?.skills && typeof latestUpstreams.skills === 'object'
    ? latestUpstreams.skills
    : {};
  const prefix = `project/${projectName}/`;
  let upstreamsChanged = false;
  for (const [k, v] of Object.entries({ ...latestSkillsMap })) {
    if (k.startsWith(prefix) || v?.project === projectName) {
      delete latestSkillsMap[k];
      upstreamsChanged = true;
    }
  }
  if (upstreamsChanged) {
    saveUpstreams(repoDir, { ...latestUpstreams, skills: latestSkillsMap });
  }

  stageAll(repoDir, { env: opts.env });
  if (dirtyPaths(repoDir, { env: opts.env }).length > 0) {
    commit(repoDir, `project(${projectName}): detach to external repo`, { env: opts.env });
  }

  // Push personal repo if remote exists (non-fatal notice if offline).
  const personalRemoteUrl = getRemoteUrl(repoDir, cfg.remote || 'origin', { env: opts.env });
  let personalPushed = false;
  if (personalRemoteUrl && !opts.noPush) {
    try {
      await pushBranchAsync(repoDir, cfg.remote || 'origin', currentBranch(repoDir, { env: opts.env }), {
        env: opts.env,
        checkGhAuth: opts.checkGhAuth,
        targetUrl: personalRemoteUrl,
      });
      personalPushed = true;
    } catch {
      // Personal repo commit is saved locally; next `agear sync` pushes it.
    }
  }

  // Register cfg.sources[sourceId] and migrate ledger.projects[projectName] -> ledger.sources[sourceId].projectItems.
  const freshCfg = loadConfig();
  const sourceEntry = {
    id: sourceId,
    repo: repoUrl,
    branch,
    mode,
    scope: 'project',
    project: projectName,
    ...(localDir ? { projectDir: localDir } : {}),
    origin: 'detached-project',
    joinedAt: new Date().toISOString(),
  };
  const nextProjectsCfg = { ...(freshCfg.projects ?? {}) };
  delete nextProjectsCfg[projectName];
  const nextCfg = saveConfig({
    ...freshCfg,
    projects: nextProjectsCfg,
    sources: { ...(freshCfg.sources ?? {}), [sourceId]: sourceEntry },
  });

  const freshLedger = loadApplied();
  const oldRec = freshLedger.projects?.[projectName] ?? { skills: {}, ompExtensions: {}, files: {} };
  const migratedItems = { skills: {}, ompExtensions: {}, files: {} };
  for (const [k, v] of Object.entries(oldRec.skills ?? {})) {
    const colonIdx = k.lastIndexOf(':');
    const id = colonIdx > 0 ? k.slice(colonIdx + 1) : k;
    migratedItems.skills[k] = { ...v, target: join(cacheDir, 'skills', id) };
  }
  for (const [k, v] of Object.entries(oldRec.ompExtensions ?? {})) {
    migratedItems.ompExtensions[k] = { ...v, target: join(cacheDir, 'extensions', 'omp', k) };
  }
  for (const [rel, v] of Object.entries(oldRec.files ?? {})) {
    migratedItems.files[rel] = { ...v, target: join(cacheDir, 'files', rel) };
  }
  const nextLedgerProjects = { ...(freshLedger.projects ?? {}) };
  delete nextLedgerProjects[projectName];
  const nextLedgerSources = {
    ...(freshLedger.sources ?? {}),
    [sourceId]: {
      repo: repoUrl,
      scope: 'project',
      project: projectName,
      ...(localDir ? { projectDir: localDir } : {}),
      skills: {},
      projectItems: migratedItems,
    },
  };
  const updatedLedger = saveApplied({
    ...freshLedger,
    projects: nextLedgerProjects,
    sources: nextLedgerSources,
  });

  // Re-point local project projections if bound locally.
  if (localDir && existsSync(localDir)) {
    const appliedRes = applyExternalSource(sourceEntry, nextCfg, updatedLedger, { env: opts.env });
    saveApplied({
      ...loadApplied(),
      sources: { ...(loadApplied().sources ?? {}), [sourceId]: appliedRes.nextSrc },
    });
  }

  const resultData = {
    project: projectName,
    sourceId,
    repo: repoUrl,
    branch,
    mode,
    noPointer,
    personalPushed,
    skills: listSkillsInSourceDir(cacheDir),
  };
  const lines = [
    `${icon.ok()} ${style.green(`Detached project "${projectName}" to standalone repo:`)} ${style.white(repoUrl)}`,
    `  ${icon.bullet()} Source ID: ${style.white(sourceId)} (${mode}, branch: ${branch})`,
    `  ${icon.bullet()} Pointer: ${noPointer ? 'removed (--no-pointer)' : style.path(`projects/${projectName}/source.json`)}`,
    `  ${icon.bullet()} Skills exported: ${resultData.skills.join(', ') || '(none)'}`,
  ];
  return {
    text: opts.json ? JSON.stringify(jsonEnvelope(resultData), null, 2) : lines.join('\n'),
    ...resultData,
    exitCode: EXIT_CODES.OK,
  };
}

/**
 * `agear join <url> [--project [dir]] [--read-write] [-b <branch>] [-j]`
 * NEVER requires `agear init` / personal repo.
 */
export async function runJoin(args = [], opts = {}) {
  let repoArg = args[0];
  let projectDir = opts.project === true
    ? process.cwd()
    : (typeof opts.project === 'string' && opts.project.trim() ? resolvePathArg(opts.project) : null);

  if (!repoArg && opts.interactive && !opts.json && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      repoArg = (await rl.question('External skills repo URL or path: ')).trim();
      const projAns = (await rl.question('Project directory (leave empty for global): ')).trim();
      if (projAns) projectDir = resolvePathArg(projAns);
    } finally {
      rl.close();
    }
  }

  if (!repoArg) {
    throw new AgearError(
      'Usage: agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]',
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
    );
  }

  const repoUrl = normalizeExternalRepoUrl(repoArg);
  const branch = opts.branch || 'main';
  const mode = opts.readWrite ? 'read-write' : 'read-only';
  const scope = projectDir ? 'project' : 'global';
  const sourceId = computeSourceId(repoUrl, branch);
  const cacheDir = sourceCacheDir(sourceId);

  if (projectDir && !existsSync(projectDir)) {
    throw new AgearError(`Project directory does not exist: ${projectDir}`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }

  ensureSourceGitRepo(cacheDir, repoUrl, branch, { env: opts.env });
  const manifest = readSourceManifest(cacheDir);
  const { skills } = discoverExternalSkills(cacheDir);
  const projectName = scope === 'project'
    ? (manifest?.name && isValidProjectName(manifest.name) ? manifest.name : basename(projectDir))
    : undefined;

  const cfg = loadConfig();
  const sourceEntry = {
    id: sourceId,
    repo: repoUrl,
    branch,
    mode,
    scope,
    ...(projectName ? { project: projectName } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...(manifest?.name ? { name: manifest.name } : {}),
    ...(manifest?.kind ? { kind: manifest.kind } : {}),
    origin: 'join',
    joinedAt: new Date().toISOString(),
  };

  const nextCfg = saveConfig({
    ...cfg,
    sources: { ...(cfg.sources ?? {}), [sourceId]: sourceEntry },
  });

  const ledger = loadApplied();
  const applyRes = applyExternalSource(sourceEntry, nextCfg, ledger, {
    platform: opts.platform,
    linkOps: opts.linkOps,
    env: opts.env,
  });
  saveApplied({
    ...ledger,
    sources: { ...(ledger.sources ?? {}), [sourceId]: applyRes.nextSrc },
  });

  const data = {
    sourceId,
    repo: repoUrl,
    branch,
    mode,
    scope,
    ...(projectDir ? { projectDir } : {}),
    ...(projectName ? { project: projectName } : {}),
    skills: skills.map(s => s.id),
    hasManifest: Boolean(manifest),
    actions: applyRes.actions,
  };
  const lines = [
    `${icon.ok()} ${style.green(`Joined external source:`)} ${style.white(sourceId)} (${mode}, ${scope})`,
    `  ${icon.bullet()} Repo: ${style.path(repoUrl)} (branch: ${branch})`,
    `  ${icon.bullet()} Skills (${skills.length}): ${skills.map(s => s.id).join(', ') || '(none)'}`,
    ...(applyRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`)),
  ];
  return {
    text: opts.json ? JSON.stringify(jsonEnvelope(data, { warnings: applyRes.warnings }), null, 2) : lines.join('\n'),
    ...data,
    warnings: applyRes.warnings,
    exitCode: EXIT_CODES.OK,
  };
}

/**
 * `agear leave <source> [-j]`
 * Removes source config, cleans only unmodified managed projections & `.git/info/exclude`,
 * preserving any locally modified dirty copies.
 */
export function runLeave(args = [], opts = {}) {
  const query = args[0];
  if (!query) {
    throw new AgearError('Usage: agear leave <source-id|repo|project> [-j]', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }

  const cfg = loadConfig();
  const entries = Object.values(cfg.sources ?? {});
  const match = entries.find(e => e.id === query)
    || entries.find(e => e.project === query)
    || entries.find(e => e.name === query)
    || entries.find(e => e.repo === query);
  if (!match) {
    throw new AgearError(`Joined source "${query}" not found.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'NOT_FOUND',
    });
  }

  const ops = resolveLinkOps({ platform: opts.platform ?? process.platform, ...(opts.linkOps ?? {}) });
  const ledger = loadApplied();
  const srcRec = ledger.sources?.[match.id];
  const removed = [];
  const preservedDirty = [];
  const excludeRemove = [];

  if (srcRec) {
    if (match.scope === 'project' && match.projectDir) {
      for (const [key, rec] of Object.entries(srcRec.projectItems?.skills ?? {})) {
        const colonIdx = key.lastIndexOf(':');
        const targetBase = colonIdx > 0 ? key.slice(0, colonIdx) : null;
        const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
        if (!targetBase) continue;
        const destPath = join(targetBase, id);
        const relSub = relative(resolve(match.projectDir), resolve(destPath)).replace(/\\/gu, '/');
        if (!existsSync(destPath)) {
          excludeRemove.push(relSub);
          continue;
        }
        const st = safeLstat(destPath);
        const localHash = st?.isDirectory() ? directoryHash(destPath) : null;
        if (rec?.hash && localHash && localHash !== rec.hash) {
          preservedDirty.push({ id, path: destPath });
          continue;
        }
        removeEntrySync(destPath, ops);
        removed.push({ id, path: destPath });
        excludeRemove.push(relSub);
      }
      if (excludeRemove.length) {
        removeGitInfoExclude(match.projectDir, { paths: excludeRemove, env: opts.env });
      }
    } else {
      for (const [targetBase, targetMap] of Object.entries(srcRec.skills ?? {})) {
        for (const [id, rec] of Object.entries(targetMap ?? {})) {
          const linkPath = join(targetBase, id);
          const st = safeLstat(linkPath);
          if (!st) continue;
          if (st.isSymbolicLink() && isLinkPointingToSource(linkPath, match.id, rec.target, ops.platform)) {
            removeEntrySync(linkPath, ops);
            removed.push({ id, path: linkPath });
          } else if (st.isDirectory() && rec.mode === 'copy' && rec.treeHash) {
            if (directoryHash(linkPath) === rec.treeHash) {
              removeEntrySync(linkPath, ops);
              removed.push({ id, path: linkPath });
            } else {
              preservedDirty.push({ id, path: linkPath });
            }
          }
        }
      }
    }
  }

  const nextSourcesCfg = { ...(cfg.sources ?? {}) };
  delete nextSourcesCfg[match.id];
  saveConfig({ ...cfg, sources: nextSourcesCfg });

  const nextLedgerSources = { ...(ledger.sources ?? {}) };
  delete nextLedgerSources[match.id];
  saveApplied({ ...ledger, sources: nextLedgerSources });

  // Clean up orphan local cache directory.
  removeDirWithRetry(sourceCacheDir(match.id));

  const data = {
    sourceId: match.id,
    repo: match.repo,
    removed,
    preservedDirty,
  };
  const lines = [
    `${icon.ok()} ${style.green(`Left external source:`)} ${style.white(match.id)}`,
    `  ${icon.bullet()} Removed ${removed.length} unmodified projection(s).`,
    ...(preservedDirty.map(p => `  ${icon.warn()} ${style.yellow(`Preserved locally modified copy: ${p.path}`)}`)),
  ];
  return {
    text: opts.json ? JSON.stringify(jsonEnvelope(data), null, 2) : lines.join('\n'),
    ...data,
    exitCode: EXIT_CODES.OK,
  };
}

/**
 * Pull and re-apply all external sources (with tombstone handling), separating network errors from tombstones.
 */
export async function updateAllExternalSources(cfg, ledger, opts = {}) {
  const ordered = sortSourcesByJoinedAt(cfg.sources);
  const results = [];
  const nextSources = { ...(ledger.sources ?? {}) };
  const warnings = [];
  const tombstonesRemoved = [];
  const tombstonesDirty = [];

  for (const sourceEntry of ordered) {
    const pull = await pullExternalSource(sourceEntry, { env: opts.env, checkGhAuth: opts.checkGhAuth });
    if (!pull.ok) {
      // Network/403/404 failure: 0 deletions!
      results.push({
        id: sourceEntry.id,
        repo: sourceEntry.repo,
        mode: sourceEntry.mode,
        status: 'error',
        code: pull.code,
        message: pull.message,
      });
      continue;
    }
    const applyRes = applyExternalSource(sourceEntry, cfg, { ...ledger, sources: nextSources }, {
      platform: opts.platform,
      linkOps: opts.linkOps,
      env: opts.env,
    });
    nextSources[sourceEntry.id] = applyRes.nextSrc;
    warnings.push(...applyRes.warnings);
    tombstonesRemoved.push(...applyRes.tombstonesRemoved);
    tombstonesDirty.push(...applyRes.tombstonesDirty);
    results.push({
      id: sourceEntry.id,
      repo: sourceEntry.repo,
      mode: sourceEntry.mode,
      status: pull.pulled ? 'updated' : 'up-to-date',
      code: 'OK',
      tombstonesRemoved: applyRes.tombstonesRemoved,
      tombstonesDirty: applyRes.tombstonesDirty,
    });
  }

  saveApplied({ ...ledger, sources: nextSources });
  return { results, warnings, tombstonesRemoved, tombstonesDirty };
}

export { formatSourceListLine };
function formatSourceListLine(s) {
  const tag = s.mode === 'read-write' ? '[ext · rw]' : '[ext · ro]';
  return `${s.id}  ${tag}  ${s.scope}${s.project ? `:${s.project}` : ''}  ${s.repo}`;
}
