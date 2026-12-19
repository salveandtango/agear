import { randomBytes } from 'node:crypto';
import { readlinkSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { copyTreeDereference, safeLstat, safeRealpath } from './common.mjs';

const WINDOWS_NT_PREFIX_RE = /^(?:\\\\\?\\|\\\?\?\\)/u;

/**
 * Normalize a raw readlink() target to an absolute path. On Windows, junction/symlink
 * targets may carry NT prefixes (`\\?\` or `\??\`) and use backslash separators.
 */
export function normalizeLinkTarget(rawTarget, linkPath, { platform = process.platform } = {}) {
  if (typeof rawTarget !== 'string' || rawTarget.length === 0) return rawTarget ?? null;
  let target = rawTarget;
  if (platform === 'win32') {
    target = target.replace(WINDOWS_NT_PREFIX_RE, '');
  }
  return resolve(dirname(linkPath), target);
}

export function pathKey(p, { platform = process.platform } = {}) {
  if (typeof p !== 'string' || !p) return '';
  const resolved = resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(a, b, { platform = process.platform } = {}) {
  const keyA = pathKey(a, { platform });
  return Boolean(keyA) && keyA === pathKey(b, { platform });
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
      const expectedReal = safeRealpath(target) ?? resolve(target);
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
  if (existing.isSymbolicLink()) {
    removeEntry(destPath, options);
    copyDirectoryProjection(target, destPath, options);
    return;
  }
  const parent = dirname(destPath);
  const backup = join(parent, `.agear-copy-${randomBytes(8).toString('hex')}`);
  renameSync(destPath, backup);
  try {
    copyTree(target, destPath);
  } catch (error) {
    try {
      removeEntry(destPath, options);
    } catch {
      // Best-effort cleanup
    }
    try {
      renameSync(backup, destPath);
    } catch {
      // Preserve the original error; backup remains on disk if restore failed.
    }
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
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
    ...overrides,
  };
}
