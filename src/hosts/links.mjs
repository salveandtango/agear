import { randomBytes } from 'node:crypto';
import { readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import { copyTreeDereference, safeLstat, safeRealpath } from './common.mjs';

const WINDOWS_NT_UNC_PREFIX_RE = /^(?:\\\\\?\\|\\\?\?\\)UNC\\/iu;
const WINDOWS_NT_PREFIX_RE = /^(?:\\\\\?\\|\\\?\?\\)/u;
const WINDOWS_STYLE_PATH_RE = /^(?:[a-zA-Z]:(?:[\\/]|$)|\\\\)|\\/u;
const LINK_UNAVAILABLE_ERROR_CODES = new Set([
  'EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'ENOTCAPABLE',
]);
const LINK_UNAVAILABLE_MESSAGE_RE = /operation not permitted|permission denied|privilege|not supported|unsupported|not implemented/i;

function stripWindowsNtPrefix(p) {
  if (WINDOWS_NT_UNC_PREFIX_RE.test(p)) {
    return p.replace(WINDOWS_NT_UNC_PREFIX_RE, '\\\\');
  }
  return p.replace(WINDOWS_NT_PREFIX_RE, '');
}

function isWindowsStylePath(p) {
  return typeof p === 'string' && WINDOWS_STYLE_PATH_RE.test(p);
}

/**
 * True when directory-link creation failed because the host/filesystem cannot create the
 * link (for example Windows without symlink privilege, or a non-NTFS/network volume where
 * junctions are unsupported), so a managed copy fallback is safe. Unrelated or transient
 * errors (ENOENT, EEXIST, ENOSPC, EBUSY, ...) must propagate instead of silently degrading.
 */
export function isLinkUnavailableError(error) {
  if (!error) return false;
  const code = typeof error.code === 'string' ? error.code.trim() : '';
  if (code) return LINK_UNAVAILABLE_ERROR_CODES.has(code);
  return LINK_UNAVAILABLE_MESSAGE_RE.test(String(error.message ?? ''));
}

/**
 * Normalize a raw readlink() target to an absolute path. On Windows, junction/symlink
 * targets may carry NT prefixes (`\\?\`, `\??\`, `\\?\UNC\`, `\??\UNC\`) and use backslash separators.
 */
export function normalizeLinkTarget(rawTarget, linkPath, { platform = process.platform } = {}) {
  if (typeof rawTarget !== 'string' || rawTarget.length === 0) return rawTarget ?? null;
  let target = rawTarget;
  let baseLink = linkPath;
  if (platform === 'win32') {
    target = stripWindowsNtPrefix(target);
    if (typeof baseLink === 'string') {
      baseLink = stripWindowsNtPrefix(baseLink);
    }
    if (process.platform === 'win32' || isWindowsStylePath(target) || isWindowsStylePath(baseLink)) {
      if (win32.isAbsolute(target)) {
        return win32.resolve(target);
      }
      return win32.resolve(win32.dirname(baseLink), target);
    }
  }
  return resolve(dirname(baseLink), target);
}

export function pathKey(p, { platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p) return '';
  if (platform === 'win32') {
    const stripped = stripWindowsNtPrefix(p);
    const resolved = (process.platform === 'win32' || isWindowsStylePath(stripped))
      ? win32.resolve(stripped)
      : resolve(stripped);
    return resolved.toLowerCase();
  }
  return resolve(p);
}

export function samePath(a, b, { platform = process.platform } = {}) {
  const keyA = pathKey(a, { platform });
  return Boolean(keyA) && keyA === pathKey(b, { platform });
}

export function isPathWithin(candidate, parentDir, { platform = process.platform } = {}) {
  const childKey = pathKey(candidate, { platform });
  const parentKey = pathKey(parentDir, { platform });
  if (!childKey || !parentKey || childKey === parentKey) return false;
  const prefix = (parentKey.endsWith('/') || parentKey.endsWith('\\'))
    ? parentKey
    : parentKey + (parentKey.includes('\\') ? '\\' : '/');
  return childKey.startsWith(prefix);
}

function safeReadlink(linkPath) {
  try {
    return readlinkSync(linkPath);
  } catch {
    return null;
  }
}

/**
 * Check whether `linkPath` is a symlink/junction resolving to one of `expectedTargets`.
 * Handles Windows junction readlink prefixes and case-insensitive path comparison.
 */
export function linkMatchesTarget(linkPath, expectedTargets, { platform = process.platform, rawTarget = null } = {}) {
  const stat = safeLstat(linkPath);
  if (!stat?.isSymbolicLink()) return false;
  const targets = (Array.isArray(expectedTargets) ? expectedTargets : [expectedTargets])
    .filter(t => typeof t === 'string' && t.length > 0);
  if (!targets.length) return false;

  const raw = rawTarget ?? safeReadlink(linkPath);
  if (raw === null) return false;
  const real = safeRealpath(linkPath);
  if (real) {
    for (const target of targets) {
      const expectedReal = safeRealpath(target) ?? target;
      if (samePath(real, expectedReal, { platform })) return true;
    }
  }
  const normalizedRaw = normalizeLinkTarget(raw, linkPath, { platform });
  for (const target of targets) {
    if (raw === target || samePath(normalizedRaw, target, { platform })) return true;
    const expectedReal = safeRealpath(target);
    if (expectedReal && samePath(normalizedRaw, expectedReal, { platform })) return true;
  }
  return false;
}

/**
 * Create a directory projection link. On Windows, use an unprivileged junction with an
 * absolute target; on macOS/Linux keep the existing symlink call unchanged.
 */
export function createDirectoryLink(target, linkPath, { platform = process.platform, symlinkSyncImpl = symlinkSync } = {}) {
  if (platform === 'win32') {
    symlinkSyncImpl(resolve(target), linkPath, 'junction');
    return 'junction';
  }
  symlinkSyncImpl(target, linkPath);
  return 'symlink';
}

/**
 * Remove a symlink or Windows junction without following it or deleting the target.
 */
export function removeLinkSync(linkPath, { platform = process.platform, fsOps = {} } = {}) {
  const rmdir = fsOps.rmdirSync ?? rmdirSync;
  const unlink = fsOps.unlinkSync ?? unlinkSync;
  const lstat = fsOps.lstatSync ?? safeLstat;
  let stat = null;
  try {
    stat = lstat(linkPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!stat) return;
  if (typeof stat.isSymbolicLink !== 'function' || !stat.isSymbolicLink()) {
    // rmdir would delete a real (empty) directory; only links may be removed here.
    throw new Error(`Refusing to remove non-link path as a link: ${linkPath}`);
  }
  if (platform === 'win32') {
    // Junctions and directory symlinks are directory reparse points on Windows:
    // rmdir removes the link itself. File symlinks need unlink.
    try {
      rmdir(linkPath);
      return;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EPERM', 'EINVAL', 'EISDIR'].includes(error.code)) throw error;
    }
  }
  try {
    unlink(linkPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/**
 * Remove a filesystem entry that may be a symlink/junction or a regular file/directory.
 */
export function removeEntrySync(entryPath, options = {}) {
  const stat = safeLstat(entryPath);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    removeLinkSync(entryPath, options);
  } else {
    rmSync(entryPath, { recursive: true, force: true });
  }
}

/**
 * Create a managed directory copy projection (fallback when links cannot be created).
 */
export function copyDirectoryProjection(target, destPath, options = {}) {
  const copyTree = options.copyTree ?? copyTreeDereference;
  const removeEntry = options.removeEntry ?? removeEntrySync;
  const existing = safeLstat(destPath);
  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`Cannot create managed copy at ${destPath}: path already exists and is not a link`);
    }
    removeEntry(destPath, options);
  }
  try {
    copyTree(target, destPath);
  } catch (error) {
    try {
      removeEntry(destPath, options);
    } catch {
      // Best-effort cleanup so a failed copy does not leave a half-projected entry.
    }
    throw error;
  }
}

/**
 * Replace an existing managed copy with fresh contents from `target`, restoring the previous
 * copy if the copy fails midway.
 */
export function replaceDirectoryWithCopy(target, destPath, options = {}) {
  const copyTree = options.copyTree ?? copyTreeDereference;
  const removeEntry = options.removeEntry ?? removeEntrySync;
  const existing = safeLstat(destPath);
  if (!existing) {
    copyDirectoryProjection(target, destPath, options);
    return;
  }
  const parent = dirname(destPath);
  const fresh = join(parent, `.agear-copy-new-${randomBytes(8).toString('hex')}`);
  try {
    copyTree(target, fresh);
  } catch (error) {
    try {
      if (safeLstat(fresh)) removeEntry(fresh, options);
    } catch {
      // Best-effort cleanup so a failed copy does not leave a hidden partial directory.
    }
    throw error;
  }
  const backup = join(parent, `.agear-copy-old-${randomBytes(8).toString('hex')}`);
  let movedOld = false;
  try {
    // Move the previous projection (managed copy or link) aside, then swap the fresh copy in.
    // A failure restores the previous entry instead of leaving the target unprojected.
    renameSync(destPath, backup);
    movedOld = true;
    renameSync(fresh, destPath);
  } catch (error) {
    try {
      if (safeLstat(fresh)) removeEntry(fresh, options);
    } catch {
      // Best-effort cleanup
    }
    if (movedOld) {
      try {
        renameSync(backup, destPath);
      } catch {
        // Preserve the original error and point at the backup so nothing is silently lost.
        if (error && typeof error === 'object') error.backupPath = backup;
      }
    }
    throw error;
  }
  try {
    removeEntry(backup, options);
  } catch {
    // Best-effort cleanup of the previous projection.
  }
}

/**
 * Upgrade an unmodified managed copy directory to a directory link. The new link and the
 * previous copy are swapped through a temporary sibling and a backup so a failed upgrade
 * leaves the managed copy in place and untouched.
 */
export function replaceManagedCopyWithLink(target, copyPath, options = {}) {
  const ops = resolveLinkOps(options);
  const stat = safeLstat(copyPath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Cannot replace managed copy with a link: ${copyPath} is not a real directory`);
  }
  const parent = dirname(copyPath);
  const tmp = join(parent, `.agear-${randomBytes(8).toString('hex')}`);
  const backup = join(parent, `.agear-old-${randomBytes(8).toString('hex')}`);
  try {
    ops.createLink(target, tmp, ops);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup
    }
    throw error;
  }
  let movedOld = false;
  try {
    renameSync(copyPath, backup);
    movedOld = true;
    renameSync(tmp, copyPath);
  } catch (error) {
    try {
      if (safeLstat(tmp)) ops.removeEntry(tmp, ops);
    } catch {
      // Best-effort cleanup
    }
    if (movedOld) {
      try {
        renameSync(backup, copyPath);
      } catch {
        if (error && typeof error === 'object') error.backupPath = backup;
      }
    }
    throw error;
  } finally {
    if (safeLstat(tmp)) {
      try {
        ops.removeEntry(tmp, ops);
      } catch {
        // Best-effort cleanup
      }
    }
  }
  try {
    ops.removeEntry(backup, ops);
  } catch {
    // Best-effort cleanup of the replaced copy.
  }
}

/**
 * Replace a managed symlink or Windows junction with an independent real directory copy of
 * `sourceDir`. Swaps via sibling temp and backup entries and removes the replaced link via
 * `removeLink` (never `rmSync`), so a failure leaves the original link untouched and a Windows
 * junction can never be followed into the source directory.
 */
export function replaceLinkWithCopy(sourceDir, linkPath, options = {}) {
  const ops = resolveLinkOps(options);
  const linkStat = safeLstat(linkPath);
  if (!linkStat || !linkStat.isSymbolicLink()) {
    throw new Error(`Cannot restore non-link path as a directory copy: ${linkPath}`);
  }
  const sourceReal = safeRealpath(sourceDir) ?? resolve(sourceDir);
  const srcStat = safeLstat(sourceReal);
  if (!srcStat || !srcStat.isDirectory()) {
    throw new Error(`Cannot restore ${linkPath}: source directory does not exist (${sourceDir})`);
  }
  const parent = dirname(linkPath);
  const parentReal = safeRealpath(parent) ?? resolve(parent);
  if (
    samePath(parentReal, sourceReal, { platform: ops.platform })
    || isPathWithin(parentReal, sourceReal, { platform: ops.platform })
  ) {
    throw new Error(`Refusing to restore ${linkPath} inside its own source directory ${sourceReal}`);
  }

  const fresh = join(parent, `.agear-restore-${randomBytes(8).toString('hex')}`);
  try {
    ops.copyTree(sourceReal, fresh);
  } catch (error) {
    try {
      if (safeLstat(fresh)) rmSync(fresh, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of partial copy.
    }
    throw error;
  }

  const backup = join(parent, `.agear-restore-old-${randomBytes(8).toString('hex')}`);
  let movedOld = false;
  try {
    ops.renameSync(linkPath, backup);
    movedOld = true;
    ops.renameSync(fresh, linkPath);
  } catch (error) {
    try {
      if (safeLstat(fresh)) rmSync(fresh, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp copy.
    }
    if (movedOld) {
      try {
        ops.renameSync(backup, linkPath);
      } catch {
        if (error && typeof error === 'object') error.backupPath = backup;
      }
    }
    throw error;
  }
  try {
    if (safeLstat(backup)) ops.removeLink(backup, ops);
  } catch {
    // Best-effort cleanup of the replaced link/junction reparse point.
  }
}

/**
 * Probe whether directory links can be created inside `probeDir`. On Windows the managed copy
 * fallback is transient (e.g. the target was temporarily on a non-NTFS path, a restricted
 * directory, or the host lacked link privilege); `apply` calls this once per target when
 * managed copies exist so unmodified copies can upgrade back to junctions once links work.
 * Never throws: a failed probe reports `{ supported: false, error }` and leaves no entry behind.
 */
export function probeDirectoryLinkSupport(probeTarget, probeDir, options = {}) {
  const ops = resolveLinkOps(options);
  if (ops.platform !== 'win32') return { supported: true, error: null };
  const probePath = join(probeDir, `.agear-probe-${randomBytes(8).toString('hex')}`);
  try {
    ops.createLink(probeTarget, probePath, ops);
    return { supported: true, error: null };
  } catch (error) {
    return { supported: false, error };
  } finally {
    try {
      if (safeLstat(probePath)) ops.removeEntry(probePath, ops);
    } catch {
      // Best-effort cleanup; a unique probe name never collides with managed entries.
    }
  }
}

/**
 * Build an injectable operation bundle for link/copy projection. Tests can override
 * `platform`, `createLink`, `removeLink`, `removeEntry`, `copyTree`, etc.
 */
export function resolveLinkOps(options = {}) {
  const { platform = process.platform, ...overrides } = options ?? {};
  return {
    platform,
    createLink: createDirectoryLink,
    removeLink: removeLinkSync,
    removeEntry: removeEntrySync,
    copyTree: copyTreeDereference,
    renameSync,
    ...overrides,
  };
}
