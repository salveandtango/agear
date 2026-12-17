import { mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostPaths } from '../core/config.mjs';
import { isValidExtensionId } from '../core/safety.mjs';
import {
  discoverHostExtensions,
  execHostCli,
  isHostCliAvailable,
  readJsonOptional,
  safeLstat,
  safeRealpath,
} from './common.mjs';

const HOST = 'omp';

export function isAvailable() {
  return isHostCliAvailable(HOST);
}

function isPluginPackage(extPath) {
  const pkg = readJsonOptional(join(extPath, 'package.json'));
  return Boolean(Array.isArray(pkg?.omp?.extensions) && pkg.omp.extensions.length > 0);
}

function symlinkMatchesTarget(linkPath, expectedTarget) {
  const stat = safeLstat(linkPath);
  if (!stat?.isSymbolicLink()) return false;
  const raw = readlinkSync(linkPath);
  const resolved = safeRealpath(linkPath) ?? resolve(dirname(linkPath), raw);
  return raw === expectedTarget || resolved === expectedTarget;
}

export function inspect(repoDir, ledger) {
  const paths = hostPaths();
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const byId = new Map(repoExts.map(e => [e.id, e]));
  const lock = readJsonOptional(paths.ompLock);
  const recordedHost = ledger.extensions?.[HOST] ?? {};
  const items = [];

  for (const ext of repoExts) {
    const mode = isPluginPackage(ext.path) ? 'plugin' : 'agent-dir';
    const recorded = recordedHost[ext.id];

    if (mode === 'agent-dir') {
      const linkPath = join(paths.ompAgentExtensions, ext.dirName);
      const stat = safeLstat(linkPath);
      if (!stat) {
        items.push({ ...ext, mode, linkPath, status: 'needs-install' });
      } else if (stat.isSymbolicLink() && safeRealpath(linkPath) === ext.path) {
        items.push({ ...ext, mode, linkPath, status: recorded?.treeHash && recorded.treeHash !== ext.treeHash ? 'code-updated' : 'synced' });
      } else {
        items.push({ ...ext, mode, linkPath, status: 'unmanaged-conflict' });
      }
      continue;
    }

    const linkPath = join(paths.ompPlugins, 'node_modules', ext.id);
    const stat = safeLstat(linkPath);
    const lockEntry = lock?.plugins?.[ext.id];

    if (!stat && !lockEntry) {
      items.push({ ...ext, mode, status: 'needs-install' });
      continue;
    }

    const linkedToRepo = stat?.isSymbolicLink() && safeRealpath(linkPath) === ext.path;
    if (linkedToRepo) {
      if (lockEntry?.version !== ext.version || lockEntry?.enabled !== true) {
        items.push({ ...ext, mode, status: 'needs-relink' });
      } else if (recorded?.treeHash && recorded.treeHash !== ext.treeHash) {
        items.push({ ...ext, mode, status: 'code-updated' });
      } else {
        items.push({ ...ext, mode, status: 'synced' });
      }
      continue;
    }

    items.push({ ...ext, mode, status: 'unmanaged-conflict' });
  }

  for (const [id, recorded] of Object.entries(recordedHost)) {
    if (byId.has(id) || !isValidExtensionId(id)) continue;
    if (recorded.mode === 'agent-dir') {
      const linkPath = recorded.linkPath || join(paths.ompAgentExtensions, id);
      if (symlinkMatchesTarget(linkPath, recorded.path)) {
        items.push({ host: HOST, id, mode: 'agent-dir', linkPath, path: recorded.path, status: 'stale-removed' });
      } else {
        items.push({ host: HOST, id, mode: 'agent-dir', path: recorded.path, status: 'ledger-orphan' });
      }
      continue;
    }
    const linkPath = join(paths.ompPlugins, 'node_modules', id);
    const lockEntry = lock?.plugins?.[id];
    if (symlinkMatchesTarget(linkPath, recorded.path) || lockEntry) {
      items.push({ host: HOST, id, mode: 'plugin', path: recorded.path, status: 'stale-removed' });
    } else {
      items.push({ host: HOST, id, mode: 'plugin', path: recorded.path, status: 'ledger-orphan' });
    }
  }

  return items;
}

export function apply(repoDir, ledger, { dryRun = false, prune = true, onlyIds = null } = {}) {
  const inspected = inspect(repoDir, ledger);
  const actions = [];
  const next = { ...(ledger.extensions?.[HOST] ?? {}) };
  let needsReload = false;

  for (const item of inspected) {
    if (onlyIds && !onlyIds.has(item.id)) continue;
    if (item.mode === 'agent-dir') {
      if (item.status === 'needs-install') {
        actions.push({ host: HOST, id: item.id, action: 'link-dir', path: item.linkPath });
        needsReload = true;
        if (!dryRun) {
          mkdirSync(hostPaths().ompAgentExtensions, { recursive: true, mode: 0o700 });
          symlinkSync(item.path, item.linkPath);
          next[item.id] = { mode: 'agent-dir', linkPath: item.linkPath, path: item.path, version: item.version, treeHash: item.treeHash };
        }
      } else if (item.status === 'code-updated') {
        actions.push({ host: HOST, id: item.id, action: 'updated', path: item.linkPath });
        needsReload = true;
        if (!dryRun) {
          next[item.id] = { mode: 'agent-dir', linkPath: item.linkPath, path: item.path, version: item.version, treeHash: item.treeHash };
        }
      } else if (item.status === 'synced') {
        if (!dryRun) {
          next[item.id] = { mode: 'agent-dir', linkPath: item.linkPath, path: item.path, version: item.version, treeHash: item.treeHash };
        }
      } else if (item.status === 'unmanaged-conflict') {
        actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.linkPath, hint: 'Existing unmanaged OMP agent extension not overwritten' });
      } else if (item.status === 'stale-removed') {
        if (prune) {
          actions.push({ host: HOST, id: item.id, action: 'unlink-dir', path: item.linkPath });
          needsReload = true;
          if (!dryRun) {
            rmSync(item.linkPath, { force: true });
            delete next[item.id];
          }
        }
      } else if (item.status === 'ledger-orphan') {
        if (!dryRun) delete next[item.id];
      }
      continue;
    }

    if (item.status === 'needs-install' || item.status === 'needs-relink') {
      const force = item.status === 'needs-relink';
      actions.push({ host: HOST, id: item.id, action: force ? 'relink' : 'install', path: item.path });
      needsReload = true;
      if (!dryRun) {
        const args = ['plugin', 'link', '--json', ...(force ? ['--force'] : []), item.path];
        execHostCli(HOST, args);
        next[item.id] = { mode: 'plugin', path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'code-updated') {
      actions.push({ host: HOST, id: item.id, action: 'updated', path: item.path });
      needsReload = true;
      if (!dryRun) {
        next[item.id] = { mode: 'plugin', path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'synced') {
      if (!dryRun) {
        next[item.id] = { mode: 'plugin', path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'unmanaged-conflict') {
      actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.path, hint: 'Existing unmanaged OMP plugin not overwritten' });
    } else if (item.status === 'stale-removed') {
      if (prune) {
        actions.push({ host: HOST, id: item.id, action: 'uninstall', path: item.path });
        needsReload = true;
        if (!dryRun) {
          execHostCli(HOST, ['plugin', 'uninstall', item.id, '--json']);
          delete next[item.id];
        }
      } else {
        actions.push({ host: HOST, id: item.id, action: 'stale-kept', path: item.path });
      }
    } else if (item.status === 'ledger-orphan') {
      if (!dryRun) delete next[item.id];
    }
  }

  return { host: HOST, actions, next, needsReload, reloadHint: 'Reopen OMP to load extension changes.', inspected };
}
