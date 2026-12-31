import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { knownSkillTargets, skillsTargetDir, stateDir } from '../core/config.mjs';
import { formatDirectoryDiff } from '../core/diff.mjs';
import { assertDirectoryHasNoSecrets, directoryHash, isValidId } from '../core/safety.mjs';
import { collectExternalGlobalManagedIds, isExternalManagedCopyHash, isPathUnderSourcesDir } from '../core/sources.mjs';
import { createYielder } from '../core/ui.mjs';
import { copyTreeDereference, safeLstat, safeRealpath } from './common.mjs';
import {
  copyDirectoryProjection,
  isLinkUnavailableError,
  linkMatchesTarget,
  normalizeLinkTarget,
  pathKey,
  probeDirectoryLinkSupport,
  replaceManagedCopyWithLink,
  replaceDirectoryWithCopy,
  resolveLinkOps,
} from './links.mjs';

/**
 * Lightweight list of repo skill entries (`{ id, path }`) without hashing directory trees.
 */
export function discoverRepoSkillEntries(repoDir) {
  const base = join(repoDir, 'skills');
  if (!existsSync(base)) return [];
  const items = [];
  for (const name of readdirSync(base).sort()) {
    if (name.startsWith('.') || !isValidId(name)) continue;
    const dir = join(base, name);
    const info = safeLstat(dir);
    if (!info || !info.isDirectory()) continue;
    if (!existsSync(join(dir, 'SKILL.md'))) continue;
    items.push({ id: name, path: realpathSync(dir) });
  }
  return items;
}

/**
 * Lightweight Set of valid skill IDs present in `<repo>/skills/` (no directory hashing).
 */
export function discoverRepoSkillIds(repoDir) {
  return new Set(discoverRepoSkillEntries(repoDir).map(s => s.id));
}

export function discoverRepoSkills(repoDir, { hashCache = null } = {}) {
  return discoverRepoSkillEntries(repoDir).map(entry => ({
    ...entry,
    treeHash: directoryHash(entry.path, { cache: hashCache }),
  }));
}

/**
 * Async variant of `discoverRepoSkills` that cooperatively yields to the event loop
 * and reports progress so TTY spinners remain smooth on large skill collections.
 */
export async function discoverRepoSkillsAsync(repoDir, { hashCache = null, onProgress = null } = {}) {
  const entries = discoverRepoSkillEntries(repoDir);
  const items = [];
  const maybeYield = createYielder(25);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    items.push({
      ...entry,
      treeHash: directoryHash(entry.path, { cache: hashCache }),
    });
    if (onProgress) onProgress(i + 1, entries.length);
    await maybeYield();
  }
  return items;
}

function isLegacyCloudTarget(target, { platform = process.platform } = {}) {
  if (typeof target !== 'string' || !target) return false;
  const prefix = resolve(stateDir(), 'cloud', 'versions', 'skill');
  const candidate = resolve(target);
  const normalize = p => (platform === 'win32' ? p.toLowerCase() : p);
  const normalizedPrefix = normalize(prefix);
  const normalizedCandidate = normalize(candidate);
  return normalizedCandidate === normalizedPrefix || normalizedCandidate.startsWith(normalizedPrefix + sep);
}

export function normalizeSkillLedger(rawSkills, defaultTarget) {
  if (!rawSkills || typeof rawSkills !== 'object') return {};
  // Detect legacy flat ledger shape: { [id]: { target, treeHash } }
  const firstVal = Object.values(rawSkills)[0];
  if (firstVal && typeof firstVal === 'object' && typeof firstVal.target === 'string') {
    return { [defaultTarget]: rawSkills };
  }
  return rawSkills;
}

export function inspectSkillsForTarget(repoDir, targetBase, recordedForTarget = {}, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const hashCache = opts.hashCache ?? null;
  const repoSkills = opts.repoSkills ?? discoverRepoSkills(repoDir, { hashCache });
  const byId = new Map(repoSkills.map(s => [s.id, s]));
  const items = [];

  for (const skill of repoSkills) {
    const linkPath = join(targetBase, skill.id);
    const stat = safeLstat(linkPath);
    const recorded = recordedForTarget?.[skill.id];

    if (!stat) {
      items.push({ ...skill, targetDir: targetBase, linkPath, status: 'needs-link' });
      continue;
    }

    if (stat.isSymbolicLink()) {
      const rawTarget = readlinkSync(linkPath);
      const normalizedRaw = normalizeLinkTarget(rawTarget, linkPath, { platform });
      if (normalizedRaw === skill.path || linkMatchesTarget(linkPath, [skill.path], { platform, rawTarget })) {
        const status = recorded?.treeHash && recorded.treeHash !== skill.treeHash ? 'updated' : 'synced';
        items.push({ ...skill, targetDir: targetBase, linkPath, managedMode: 'link', status });
      } else {
        const resolvedTarget = safeRealpath(linkPath) ?? normalizedRaw;
        if (isLegacyCloudTarget(normalizedRaw, { platform }) || isLegacyCloudTarget(resolvedTarget, { platform })) {
          items.push({ ...skill, targetDir: targetBase, linkPath, currentTarget: rawTarget, status: 'legacy-managed' });
        } else if (isPathUnderSourcesDir(resolvedTarget, { platform }) || isPathUnderSourcesDir(normalizedRaw, { platform })) {
          // Personal global skill takes precedence over a read-only external source link.
          items.push({ ...skill, targetDir: targetBase, linkPath, currentTarget: rawTarget, shadowedSource: true, status: 'legacy-managed' });
        } else {
          items.push({ ...skill, targetDir: targetBase, linkPath, currentTarget: rawTarget, status: 'unmanaged-conflict' });
        }
      }
      continue;
    }

    if (stat.isDirectory()) {
      const localHash = directoryHash(linkPath, { cache: hashCache });
      if (recorded?.mode === 'copy') {
        if (localHash === skill.treeHash) {
          const status = recorded?.treeHash && recorded.treeHash !== skill.treeHash ? 'updated' : 'synced';
          items.push({ ...skill, targetDir: targetBase, linkPath, managedMode: 'copy', status });
        } else if (recorded?.treeHash && localHash === recorded.treeHash) {
          items.push({ ...skill, targetDir: targetBase, linkPath, managedMode: 'copy', status: 'needs-copy-update' });
        } else {
          items.push({ ...skill, targetDir: targetBase, linkPath, managedMode: 'copy', status: 'unmanaged-conflict' });
        }
      } else if (localHash === skill.treeHash) {
        items.push({ ...skill, targetDir: targetBase, linkPath, status: 'adoptable' });
      } else {
        items.push({ ...skill, targetDir: targetBase, linkPath, status: 'unmanaged-conflict' });
      }
      continue;
    }

    items.push({ ...skill, targetDir: targetBase, linkPath, status: 'unmanaged-conflict' });
  }

  // Detect skills removed from repo that we previously projected.
  for (const [id, recorded] of Object.entries(recordedForTarget ?? {})) {
    if (byId.has(id)) continue;
    const linkPath = join(targetBase, id);
    const stat = safeLstat(linkPath);
    if (!stat) {
      items.push({ id, targetDir: targetBase, linkPath, recordedTarget: recorded.target, status: 'ledger-orphan' });
      continue;
    }
    if (stat.isSymbolicLink()) {
      const rawTarget = readlinkSync(linkPath);
      if (linkMatchesTarget(linkPath, [recorded.target], { platform, rawTarget })) {
        items.push({ id, targetDir: targetBase, linkPath, recordedTarget: recorded.target, managedMode: 'link', status: 'stale-removed' });
        continue;
      }
    } else if (stat.isDirectory() && recorded?.mode === 'copy' && recorded.treeHash) {
      if (directoryHash(linkPath, { cache: hashCache }) === recorded.treeHash) {
        items.push({ id, targetDir: targetBase, linkPath, recordedTarget: recorded.target, managedMode: 'copy', status: 'stale-removed' });
        continue;
      }
    }
    items.push({ id, targetDir: targetBase, linkPath, recordedTarget: recorded.target, status: 'ledger-orphan' });
  }

  return items;
}

export function skillTargetPhysicalKey(targetPath, { platform = process.platform } = {}) {
  const st = safeLstat(targetPath);
  let physRaw = safeRealpath(targetPath);
  if (!physRaw) {
    if (st?.isSymbolicLink()) {
      try {
        physRaw = normalizeLinkTarget(readlinkSync(targetPath), targetPath, { platform });
      } catch {
        physRaw = resolve(targetPath);
      }
    } else {
      physRaw = resolve(targetPath);
    }
  }
  return pathKey(physRaw, { platform });
}

export function findUnenabledSkillTargets(activeTargets = [], known = knownSkillTargets(), { platform = process.platform } = {}) {
  const activeKeys = new Set((activeTargets ?? []).filter(Boolean).map(t => skillTargetPhysicalKey(t, { platform })));
  return known.filter(k => k.detected && !activeKeys.has(skillTargetPhysicalKey(k.path, { platform })));
}

export function groupSkillTargets(targets = [skillsTargetDir()], { platform = process.platform } = {}) {
  const seen = new Map();
  const ordered = [];
  for (const t of targets) {
    if (!t) continue;
    const st = safeLstat(t);
    const key = skillTargetPhysicalKey(t, { platform });
    if (!seen.has(key)) {
      seen.set(key, ordered.length);
      ordered.push({ target: t, isSym: Boolean(st?.isSymbolicLink()), aliases: [t] });
    } else {
      const idx = seen.get(key);
      if (!ordered[idx].aliases.includes(t)) {
        ordered[idx].aliases.push(t);
      }
      if (ordered[idx].isSym && !st?.isSymbolicLink()) {
        ordered[idx].target = t;
        ordered[idx].isSym = false;
      }
    }
  }
  return ordered.map(({ target, aliases }) => ({ target, aliases }));
}

export function dedupeSkillTargets(targets = [skillsTargetDir()], opts = {}) {
  return groupSkillTargets(targets, opts).map(e => e.target);
}

export function inspectSkills(repoDir, ledger, targets = [skillsTargetDir()], opts = {}) {
  const canonicalTargets = dedupeSkillTargets(targets, { platform: opts.platform });
  const normalized = normalizeSkillLedger(ledger.skills, canonicalTargets[0] ?? targets[0]);
  const hashCache = opts.hashCache ?? null;
  const repoSkills = opts.repoSkills ?? discoverRepoSkills(repoDir, { hashCache });
  const all = [];
  for (const targetBase of canonicalTargets) {
    all.push(...inspectSkillsForTarget(repoDir, targetBase, normalized[targetBase] ?? {}, { ...opts, repoSkills, hashCache }));
  }
  return all;
}

/**
 * Async variant of `inspectSkills` that discovers repo skills once, shares a hash
 * cache across targets, and cooperatively yields so TTY spinners keep rotating.
 */
export async function inspectSkillsAsync(repoDir, ledger, targets = [skillsTargetDir()], opts = {}) {
  const canonicalTargets = dedupeSkillTargets(targets, { platform: opts.platform });
  const normalized = normalizeSkillLedger(ledger.skills, canonicalTargets[0] ?? targets[0]);
  const hashCache = opts.hashCache ?? null;
  const repoSkills = opts.repoSkills ?? await discoverRepoSkillsAsync(repoDir, { hashCache });
  const total = canonicalTargets.length * repoSkills.length;
  const all = [];
  const maybeYield = createYielder(25);
  let done = 0;
  for (const targetBase of canonicalTargets) {
    const items = inspectSkillsForTarget(repoDir, targetBase, normalized[targetBase] ?? {}, { ...opts, repoSkills, hashCache });
    all.push(...items);
    done += repoSkills.length;
    if (opts.onProgress) opts.onProgress(Math.min(done, total), total);
    await maybeYield();
  }
  return all;
}

export function replaceSymlinkAtomic(target, linkPath, options = {}) {
  const ops = resolveLinkOps(options);
  const dir = dirname(linkPath);
  const dirStat = safeLstat(dir);
  if (!dirStat) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else if (dirStat.isSymbolicLink() && !existsSync(dir)) {
    const resolvedDir = resolve(dirname(dir), readlinkSync(dir));
    mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  }
  const existing = safeLstat(linkPath);
  if (ops.platform !== 'win32') {
    if (!existing) {
      ops.createLink(target, linkPath, ops);
      return;
    }
    const tmp = join(dir, `.agear-${randomBytes(8).toString('hex')}`);
    try {
      ops.createLink(target, tmp, ops);
      ops.renameSync(tmp, linkPath);
    } finally {
      try {
        if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
      } catch {
        // Best-effort cleanup so temp removal failure never masks the original error.
      }
    }
    return;
  }
  if (!existing) {
    ops.createLink(target, linkPath, ops);
    return;
  }
  if (!existing.isSymbolicLink()) {
    throw new Error(`Refusing to replace non-link path with a directory link: ${linkPath}`);
  }
  const tmp = join(dir, `.agear-${randomBytes(8).toString('hex')}`);
  const backup = join(dir, `.agear-old-${randomBytes(8).toString('hex')}`);
  try {
    // Create the junction beside the existing link first so a failure leaves
    // the previous projection untouched.
    ops.createLink(target, tmp, ops);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup so temp removal failure never masks the original error.
    }
    throw error;
  }
  let movedOld = false;
  try {
    // Move the old link aside so a failed swap can restore it (Windows cannot rename over
    // an existing directory link). The previous projection is only removed after success.
    ops.renameSync(linkPath, backup);
    movedOld = true;
    ops.renameSync(tmp, linkPath);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup
    }
    if (movedOld) {
      try {
        ops.renameSync(backup, linkPath);
      } catch {
        if (error && typeof error === 'object') error.backupPath = backup;
      }
    }
    throw error;
  } finally {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup so temp removal failure never masks the original error or rollback.
    }
  }
  if (movedOld && safeLstat(backup)) {
    try {
      ops.removeEntry(backup, ops);
    } catch {
      // Best-effort cleanup of the replaced link.
    }
  }
}

export function projectLinkWithFallback(target, linkPath, options = {}) {
  const ops = resolveLinkOps(options);
  try {
    replaceSymlinkAtomic(target, linkPath, ops);
    return { mode: 'link' };
  } catch (error) {
    if (ops.platform !== 'win32' || !isLinkUnavailableError(error)) throw error;
    const current = safeLstat(linkPath);
    if (current && !current.isSymbolicLink()) throw error;
    try {
      if (current) {
        // Replace the existing link via a fresh copy + swap so a failed copy keeps it.
        replaceDirectoryWithCopy(target, linkPath, ops);
      } else {
        copyDirectoryProjection(target, linkPath, ops);
      }
    } catch (copyError) {
      const wrapped = new Error(
        `Failed to project ${linkPath} as a Windows junction (${error.code || error.message}) and managed copy fallback also failed (${copyError.code || copyError.message}). ` +
        'Ensure the target directory is writable, the workspace is on a local NTFS drive, or enable Windows Developer Mode, then re-run `agear sync`.',
      );
      wrapped.cause = copyError;
      throw wrapped;
    }
    return { mode: 'copy', fallbackError: error };
  }
}

export function adoptDirectoryAsSymlink(target, dirPath, expectedHash, options = {}) {
  const ops = resolveLinkOps(options);
  // Re-verify exact content match right before replacing the real directory.
  const stat = safeLstat(dirPath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Cannot adopt non-directory: ${dirPath}`);
  }
  if (directoryHash(dirPath) !== expectedHash) {
    throw new Error(`Directory changed before adoption; refusing to overwrite: ${dirPath}`);
  }
  if (ops.platform !== 'win32') {
    const parent = dirname(dirPath);
    const backup = join(parent, `.agear-adopt-${randomBytes(8).toString('hex')}`);
    ops.renameSync(dirPath, backup);
    try {
      ops.createLink(target, dirPath, ops);
    } catch (error) {
      // Restore original directory if creating symlink fails.
      ops.renameSync(backup, dirPath);
      throw error;
    }
    rmSync(backup, { recursive: true, force: true });
    return { mode: 'link' };
  }
  const parent = dirname(dirPath);
  const tmp = join(parent, `.agear-adopt-link-${randomBytes(8).toString('hex')}`);
  try {
    ops.createLink(target, tmp, ops);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup so temp removal failure never masks the original error.
    }
    if (!isLinkUnavailableError(error)) throw error;
    // Keep the original directory in place and let the caller record a managed copy.
    return { mode: 'copy', fallbackError: error };
  }
  const backup = join(parent, `.agear-adopt-${randomBytes(8).toString('hex')}`);
  ops.renameSync(dirPath, backup);
  try {
    ops.renameSync(tmp, dirPath);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup so temp removal failure never blocks backup rollback.
    }
    try {
      ops.renameSync(backup, dirPath);
    } catch {
      // Preserve the original error and point at the backup so nothing is silently lost.
      if (error && typeof error === 'object') error.backupPath = backup;
    }
    throw error;
  }
  try {
    rmSync(backup, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of the replaced directory backup.
  }
  return { mode: 'link' };
}

const COPY_FALLBACK_HINT = 'managed copy fallback (junction unavailable)';

function joinHints(...hints) {
  return hints.filter(Boolean).join('; ');
}

function ledgerSkillEntry(item, mode) {
  return mode === 'copy'
    ? { target: item.path, treeHash: item.treeHash, mode: 'copy' }
    : { target: item.path, treeHash: item.treeHash };
}

function applySingleSkillItem(item, targetBase, nextForTarget, actions, state) {
  const {
    dryRun,
    migrateLegacy,
    adopt,
    prune,
    multi,
    ops,
  } = state;
  const labelTarget = multi ? targetBase : undefined;
  if (item.status === 'needs-link' || (item.status === 'legacy-managed' && migrateLegacy)) {
    const baseAction = item.status === 'legacy-managed' ? 'migrate-link' : 'link';
    if (dryRun) {
      actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: baseAction, path: item.linkPath, hint: labelTarget });
    } else {
      const projected = projectLinkWithFallback(item.path, item.linkPath, ops);
      if (projected.mode === 'copy') {
        actions.push({
          kind: 'skill',
          id: item.id,
          targetDir: targetBase,
          action: 'copy',
          path: item.linkPath,
          hint: joinHints(labelTarget, COPY_FALLBACK_HINT),
          fallback: 'copy',
        });
      } else {
        actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: baseAction, path: item.linkPath, hint: labelTarget });
      }
      nextForTarget[item.id] = ledgerSkillEntry(item, projected.mode);
    }
  } else if (item.status === 'adoptable') {
    if (adopt) {
      if (dryRun) {
        actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'adopt-link', path: item.linkPath, hint: labelTarget });
      } else {
        const adopted = adoptDirectoryAsSymlink(item.path, item.linkPath, item.treeHash, ops);
        if (adopted.mode === 'copy') {
          actions.push({
            kind: 'skill',
            id: item.id,
            targetDir: targetBase,
            action: 'adopt-copy',
            path: item.linkPath,
            hint: joinHints(labelTarget, COPY_FALLBACK_HINT),
            fallback: 'copy',
          });
        } else {
          actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'adopt-link', path: item.linkPath, hint: labelTarget });
        }
        nextForTarget[item.id] = ledgerSkillEntry(item, adopted.mode);
      }
    } else {
      actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'skipped-adoptable', path: item.linkPath, hint: 'Identical local directory; run apply --adopt to link to repo' });
    }
  } else if (item.status === 'needs-copy-update') {
    let upgraded = false;
    if (state.linkUpgradeReady) {
      try {
        replaceManagedCopyWithLink(item.path, item.linkPath, ops);
        upgraded = true;
      } catch (error) {
        if (!isLinkUnavailableError(error)) throw error;
        state.linkUpgradeReady = false;
      }
    }
    if (upgraded) {
      actions.push({
        kind: 'skill',
        id: item.id,
        targetDir: targetBase,
        action: 'updated',
        path: item.linkPath,
        hint: joinHints(labelTarget, 'managed copy replaced with junction'),
      });
      nextForTarget[item.id] = ledgerSkillEntry(item, 'link');
    } else {
      actions.push({
        kind: 'skill',
        id: item.id,
        targetDir: targetBase,
        action: 'updated',
        path: item.linkPath,
        hint: joinHints(labelTarget, 'managed copy refreshed'),
      });
      if (!dryRun) {
        replaceDirectoryWithCopy(item.path, item.linkPath, ops);
        nextForTarget[item.id] = ledgerSkillEntry(item, 'copy');
      }
    }
  } else if (item.status === 'synced' || item.status === 'updated') {
    let upgraded = false;
    if (!dryRun && state.linkUpgradeReady && state.isUpgradeCandidate(item)) {
      try {
        replaceManagedCopyWithLink(item.path, item.linkPath, ops);
        upgraded = true;
      } catch (error) {
        if (!isLinkUnavailableError(error)) throw error;
        state.linkUpgradeReady = false;
      }
    }
    if (upgraded) {
      actions.push({
        kind: 'skill',
        id: item.id,
        targetDir: targetBase,
        action: 'relink',
        path: item.linkPath,
        hint: joinHints(labelTarget, 'managed copy replaced with junction'),
      });
      nextForTarget[item.id] = ledgerSkillEntry(item, 'link');
    } else if (item.status === 'updated') {
      actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'updated', path: item.linkPath, hint: labelTarget });
      if (!dryRun) {
        nextForTarget[item.id] = ledgerSkillEntry(item, item.managedMode === 'copy' ? 'copy' : 'link');
      }
    } else if (!dryRun) {
      nextForTarget[item.id] = ledgerSkillEntry(item, item.managedMode === 'copy' ? 'copy' : 'link');
    }
  } else if (item.status === 'legacy-managed') {
    actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'skipped-legacy', path: item.linkPath, hint: 'Run apply --migrate-legacy to switch from v1 cloud symlink' });
  } else if (item.status === 'unmanaged-conflict') {
    let diff = '';
    const localStat = safeLstat(item.linkPath);
    const resolvedLocal = localStat?.isSymbolicLink() ? safeRealpath(item.linkPath) : item.linkPath;
    if (resolvedLocal && safeLstat(resolvedLocal)?.isDirectory()) {
      diff = formatDirectoryDiff(resolvedLocal, item.path, {
        localLabel: `local/${item.id}`,
        repoLabel: `repo/${item.id}`,
      });
    } else if (item.currentTarget) {
      diff = `    symlink points to ${item.currentTarget} (repo path: ${item.path})`;
    }
    actions.push({
      kind: 'skill',
      id: item.id,
      targetDir: targetBase,
      action: 'conflict',
      path: item.linkPath,
      hint: item.managedMode === 'copy'
        ? 'Local edits in managed copy differ from repo; not overwritten'
        : 'Existing unmanaged skill differs from repo; not overwritten',
      diff,
    });
  } else if (item.status === 'stale-removed') {
    if (prune) {
      actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'unlink', path: item.linkPath, hint: labelTarget });
      if (!dryRun) {
        if (item.managedMode === 'copy') {
          ops.removeEntry(item.linkPath, ops);
        } else {
          ops.removeLink(item.linkPath, ops);
        }
        delete nextForTarget[item.id];
      }
    } else {
      actions.push({ kind: 'skill', id: item.id, targetDir: targetBase, action: 'stale-kept', path: item.linkPath });
    }
  } else if (item.status === 'ledger-orphan') {
    if (!dryRun) delete nextForTarget[item.id];
  }
}

export function applySkills(repoDir, ledger, {
  dryRun = false,
  migrateLegacy = false,
  adopt = false,
  prune = true,
  targets = [skillsTargetDir()],
  platform = process.platform,
  linkOps = {},
  repoSkills = null,
  hashCache = null,
} = {}) {
  const ops = resolveLinkOps({ platform, ...(linkOps ?? {}) });
  const canonicalTargets = dedupeSkillTargets(targets, { platform: ops.platform });
  const normalized = normalizeSkillLedger(ledger.skills, canonicalTargets[0] ?? targets[0]);
  const sharedRepoSkills = repoSkills ?? discoverRepoSkills(repoDir, { hashCache });
  const actions = [];
  const inspected = [];
  const nextSkills = { ...normalized };
  const multi = canonicalTargets.length > 1;
  const isUpgradeCandidate = item =>
    item.managedMode === 'copy' && ['synced', 'updated', 'needs-copy-update'].includes(item.status);

  for (const targetBase of canonicalTargets) {
    const items = inspectSkillsForTarget(repoDir, targetBase, normalized[targetBase] ?? {}, {
      platform: ops.platform,
      repoSkills: sharedRepoSkills,
      hashCache,
    });
    inspected.push(...items);
    const nextForTarget = { ...(normalized[targetBase] ?? {}) };
    const state = {
      dryRun,
      migrateLegacy,
      adopt,
      prune,
      multi,
      ops,
      isUpgradeCandidate,
      linkUpgradeReady: !dryRun && ops.platform === 'win32' && items.some(isUpgradeCandidate)
        ? probeDirectoryLinkSupport(repoDir, targetBase, ops).supported
        : false,
    };
    for (const item of items) {
      applySingleSkillItem(item, targetBase, nextForTarget, actions, state);
    }
    nextSkills[targetBase] = nextForTarget;
  }

  return { actions, nextSkills, inspected };
}

/**
 * Async variant of `applySkills` that discovers repo skills once, yields
 * cooperatively during large projections so the TTY spinner ticks smoothly, and
 * emits `(done, total)` progress updates.
 */
export async function applySkillsAsync(repoDir, ledger, {
  dryRun = false,
  migrateLegacy = false,
  adopt = false,
  prune = true,
  targets = [skillsTargetDir()],
  platform = process.platform,
  linkOps = {},
  repoSkills = null,
  hashCache = null,
  onProgress = null,
} = {}) {
  const ops = resolveLinkOps({ platform, ...(linkOps ?? {}) });
  const canonicalTargets = dedupeSkillTargets(targets, { platform: ops.platform });
  const normalized = normalizeSkillLedger(ledger.skills, canonicalTargets[0] ?? targets[0]);
  const sharedRepoSkills = repoSkills ?? await discoverRepoSkillsAsync(repoDir, { hashCache });
  const actions = [];
  const inspected = [];
  const nextSkills = { ...normalized };
  const multi = canonicalTargets.length > 1;
  const isUpgradeCandidate = item =>
    item.managedMode === 'copy' && ['synced', 'updated', 'needs-copy-update'].includes(item.status);
  const maybeYield = createYielder(25);

  const perTargetItems = canonicalTargets.map(targetBase => {
    const items = inspectSkillsForTarget(repoDir, targetBase, normalized[targetBase] ?? {}, {
      platform: ops.platform,
      repoSkills: sharedRepoSkills,
      hashCache,
    });
    return { targetBase, items };
  });
  const totalItems = perTargetItems.reduce((sum, entry) => sum + entry.items.length, 0);
  let done = 0;

  for (const { targetBase, items } of perTargetItems) {
    inspected.push(...items);
    const nextForTarget = { ...(normalized[targetBase] ?? {}) };
    const state = {
      dryRun,
      migrateLegacy,
      adopt,
      prune,
      multi,
      ops,
      isUpgradeCandidate,
      linkUpgradeReady: !dryRun && ops.platform === 'win32' && items.some(isUpgradeCandidate)
        ? probeDirectoryLinkSupport(repoDir, targetBase, ops).supported
        : false,
    };
    for (const item of items) {
      applySingleSkillItem(item, targetBase, nextForTarget, actions, state);
      done += 1;
      if (onProgress) onProgress(done, totalItems);
      await maybeYield();
    }
    nextSkills[targetBase] = nextForTarget;
  }

  return { actions, nextSkills, inspected };
}

export function auditLocalSkills(repoDir, targets = [skillsTargetDir()], { ignoredSkills = [], recordedSkills = null, externalSources = null, repoSkillIds = null, hashCache = null } = {}) {
  const repoIds = repoSkillIds ?? discoverRepoSkillIds(repoDir);
  const recordedByTarget = recordedSkills ? normalizeSkillLedger(recordedSkills, targets[0]) : {};
  const externalLedger = externalSources ? { sources: externalSources } : null;
  const externalManagedIds = externalLedger ? collectExternalGlobalManagedIds(externalLedger) : new Set();
  const untrackedSkills = [];
  const invalidEntries = [];
  const ignored = [];
  const ignoredSet = new Set(Array.isArray(ignoredSkills) ? ignoredSkills : []);

  for (const targetBase of targets) {
    if (!existsSync(targetBase)) continue;
    for (const name of readdirSync(targetBase).sort()) {
      if (name.startsWith('.')) continue;
      if (repoIds.has(name)) continue;
      if (externalManagedIds.has(name)) continue;
      if (ignoredSet.has(name)) {
        ignored.push({ id: name, targetDir: targetBase, path: join(targetBase, name) });
        continue;
      }

      const entryPath = join(targetBase, name);
      const stat = safeLstat(entryPath);
      if (!stat) continue;
      const recordedCandidates = [recordedByTarget?.[targetBase]?.[name]];
      for (const map of Object.values(recordedByTarget ?? {})) {
        if (map && typeof map === 'object' && map[name]) recordedCandidates.push(map[name]);
      }
      const copyHashes = recordedCandidates
        .filter(rec => rec?.mode === 'copy' && typeof rec.treeHash === 'string')
        .map(rec => rec.treeHash);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const dirHash = (copyHashes.length > 0 || externalLedger) ? directoryHash(entryPath, { cache: hashCache }) : null;
        if (copyHashes.length > 0 && copyHashes.includes(dirHash)) {
          // Unmodified managed copy projection (e.g. Windows fallback): never report or re-adopt it.
          continue;
        }
        if (externalLedger && isExternalManagedCopyHash(externalLedger, name, targetBase, dirHash)) {
          // Unmodified external-source managed copy: never report or harvest into personal repo.
          continue;
        }
      }

      if (stat.isSymbolicLink()) {
        const resolved = safeRealpath(entryPath);
        if (resolved && isPathUnderSourcesDir(resolved)) {
          // Link pointing into external sources cache: never report or harvest into personal repo.
          continue;
        }
        if (!resolved) {
          invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'broken-symlink' });
          continue;
        }
        const realStat = safeLstat(resolved);
        if (!realStat || !realStat.isDirectory()) {
          invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'not-a-directory' });
          continue;
        }
        if (!isValidId(name)) {
          invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'invalid-name' });
          continue;
        }
        if (!existsSync(join(resolved, 'SKILL.md'))) {
          invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'missing-SKILL.md' });
          continue;
        }
        untrackedSkills.push({ id: name, targetDir: targetBase, path: entryPath, isSymlink: true });
        continue;
      }

      if (!stat.isDirectory()) {
        invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'not-a-directory' });
        continue;
      }
      if (!isValidId(name)) {
        invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'invalid-name' });
        continue;
      }
      if (!existsSync(join(entryPath, 'SKILL.md'))) {
        invalidEntries.push({ name, targetDir: targetBase, path: entryPath, reason: 'missing-SKILL.md' });
        continue;
      }
      untrackedSkills.push({ id: name, targetDir: targetBase, path: entryPath, isSymlink: false });
    }
  }

  return { untrackedSkills, invalidEntries, ignored };
}

/**
 * Collapse duplicate untracked-skill rows (same id present in several skillTargets)
 * for human-facing summaries and JSON lists, while preserving planAdoption conflict detection.
 */
export function uniqueUntrackedSkills(entries = []) {
  const byId = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string') continue;
    const existing = byId.get(entry.id);
    if (!existing) {
      const targetDirs = entry.targetDir ? [entry.targetDir] : [];
      byId.set(entry.id, { ...entry, targetDirs });
    } else {
      if (entry.targetDir && !existing.targetDirs.includes(entry.targetDir)) {
        existing.targetDirs.push(entry.targetDir);
      }
    }
  }
  return [...byId.values()];
}

export function importSkills(repoDir, sourceDir = skillsTargetDir(), { overwrite = false, skipIds = null } = {}) {
  if (!existsSync(sourceDir)) {
    return { imported: [], skipped: [], ignored: [] };
  }
  const repoSkillsDir = join(repoDir, 'skills');
  mkdirSync(repoSkillsDir, { recursive: true });

  const imported = [];
  const skipped = [];
  const ignored = [];
  const repoSkillsReal = safeRealpath(repoSkillsDir);

  for (const name of readdirSync(sourceDir).sort()) {
    if (name.startsWith('.')) continue;
    const candidate = join(sourceDir, name);
    const lstat = safeLstat(candidate);
    if (!lstat) continue;

    if (lstat.isSymbolicLink() && !safeRealpath(candidate)) {
      ignored.push({ name, reason: 'broken-symlink' });
      continue;
    }
    const resolved = safeRealpath(candidate);
    if (!resolved) continue;
    const stat = safeLstat(resolved);
    if (!stat || !stat.isDirectory()) {
      ignored.push({ name, reason: 'not-a-directory' });
      continue;
    }
    if (!isValidId(name)) {
      ignored.push({ name, reason: 'invalid-name' });
      continue;
    }
    if (!existsSync(join(resolved, 'SKILL.md'))) {
      ignored.push({ name, reason: 'missing-SKILL.md' });
      continue;
    }
    if (skipIds && skipIds.includes(name)) {
      skipped.push({ id: name, reason: 'ignored-on-this-machine' });
      continue;
    }

    const dest = join(repoSkillsDir, name);
    if (repoSkillsReal && resolved === join(repoSkillsReal, name)) {
      skipped.push({ id: name, reason: 'already-linked-to-repo' });
      continue;
    }
    if (existsSync(dest)) {
      if (!overwrite) {
        skipped.push({ id: name, reason: 'already-in-repo' });
        continue;
      }
      assertDirectoryHasNoSecrets(resolved, `skills/${name}`, repoDir);
      rmSync(dest, { recursive: true, force: true });
    } else {
      assertDirectoryHasNoSecrets(resolved, `skills/${name}`, repoDir);
    }
    copyTreeDereference(resolved, dest);
    imported.push({ id: name, from: resolved, to: dest });
  }

  return { imported, skipped, ignored };
}
