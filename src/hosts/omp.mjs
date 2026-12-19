import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { hostPaths } from '../core/config.mjs';
import { directoryHash, isValidExtensionId } from '../core/safety.mjs';
import {
  discoverHostExtensions,
  execHostCli,
  isHostCliAvailable,
  readJsonOptional,
  safeLstat,
  safeRealpath,
} from './common.mjs';
import {
  copyDirectoryProjection,
  isLinkUnavailableError,
  linkMatchesTarget,
  probeDirectoryLinkSupport,
  replaceManagedCopyWithLink,
  removeEntrySync,
  replaceDirectoryWithCopy,
  resolveLinkOps,
} from './links.mjs';

const HOST = 'omp';

export function isAvailable() {
  return isHostCliAvailable(HOST);
}

function isPluginPackage(extPath) {
  const pkg = readJsonOptional(join(extPath, 'package.json'));
  return Boolean(Array.isArray(pkg?.omp?.extensions) && pkg.omp.extensions.length > 0);
}

function symlinkMatchesTarget(linkPath, expectedTarget, opts = {}) {
  return linkMatchesTarget(linkPath, [expectedTarget], opts);
}

function agentDirLedgerEntry(item) {
  return {
    mode: 'agent-dir',
    linkPath: item.linkPath,
    path: item.path,
    version: item.version,
    treeHash: item.treeHash,
    ...(item.managedMode === 'copy' ? { linkMode: 'copy' } : {}),
  };
}

export function inspect(repoDir, ledger, opts = {}) {
  const platform = opts.platform ?? process.platform;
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
      } else if (stat.isSymbolicLink() && symlinkMatchesTarget(linkPath, ext.path, { platform })) {
        items.push({
          ...ext,
          mode,
          linkPath,
          managedMode: 'link',
          status: recorded?.treeHash && recorded.treeHash !== ext.treeHash ? 'code-updated' : 'synced',
        });
      } else if (stat.isDirectory() && recorded?.linkMode === 'copy') {
        const localHash = directoryHash(linkPath);
        if (localHash === ext.treeHash) {
          items.push({
            ...ext,
            mode,
            linkPath,
            managedMode: 'copy',
            status: recorded?.treeHash && recorded.treeHash !== ext.treeHash ? 'code-updated' : 'synced',
          });
        } else if (recorded?.treeHash && localHash === recorded.treeHash) {
          items.push({ ...ext, mode, linkPath, managedMode: 'copy', status: 'code-updated' });
        } else {
          items.push({ ...ext, mode, linkPath, managedMode: 'copy', status: 'unmanaged-conflict' });
        }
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
      if (symlinkMatchesTarget(linkPath, recorded.path, { platform })) {
        items.push({ host: HOST, id, mode: 'agent-dir', linkPath, path: recorded.path, managedMode: 'link', status: 'stale-removed' });
      } else if (recorded.linkMode === 'copy') {
        const st = safeLstat(linkPath);
        if (st?.isDirectory() && !st.isSymbolicLink() && recorded.treeHash && directoryHash(linkPath) === recorded.treeHash) {
          items.push({ host: HOST, id, mode: 'agent-dir', linkPath, path: recorded.path, managedMode: 'copy', status: 'stale-removed' });
        } else {
          items.push({ host: HOST, id, mode: 'agent-dir', path: recorded.path, status: 'ledger-orphan' });
        }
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

export function apply(repoDir, ledger, {
  dryRun = false,
  prune = true,
  onlyIds = null,
  platform = process.platform,
  linkOps = {},
} = {}) {
  const ops = resolveLinkOps({ platform, ...(linkOps ?? {}) });
  const inspected = inspect(repoDir, ledger, { platform: ops.platform });
  const actions = [];
  const next = { ...(ledger.extensions?.[HOST] ?? {}) };
  let needsReload = false;

  const isUpgradeCandidate = item =>
    item.mode === 'agent-dir' && item.managedMode === 'copy' && ['synced', 'code-updated'].includes(item.status);
  let linkUpgradeReady = false;
  if (!dryRun && ops.platform === 'win32' && inspected.some(isUpgradeCandidate)) {
    linkUpgradeReady = probeDirectoryLinkSupport(repoDir, hostPaths().ompAgentExtensions, ops).supported;
  }

  for (const item of inspected) {
    if (onlyIds && !onlyIds.has(item.id)) continue;
    if (item.mode === 'agent-dir') {
      if (item.status === 'needs-install') {
        needsReload = true;
        if (dryRun) {
          actions.push({ host: HOST, id: item.id, action: 'link-dir', path: item.linkPath });
        } else {
          mkdirSync(hostPaths().ompAgentExtensions, { recursive: true, mode: 0o700 });
          try {
            ops.createLink(item.path, item.linkPath, ops);
            actions.push({ host: HOST, id: item.id, action: 'link-dir', path: item.linkPath });
            next[item.id] = { mode: 'agent-dir', linkPath: item.linkPath, path: item.path, version: item.version, treeHash: item.treeHash };
          } catch (error) {
            if (ops.platform !== 'win32' || !isLinkUnavailableError(error)) throw error;
            try {
              copyDirectoryProjection(item.path, item.linkPath, ops);
            } catch (copyError) {
              const wrapped = new Error(
                `Failed to project OMP extension ${item.id} as a Windows junction (${error.code || error.message}) and managed copy fallback also failed (${copyError.code || copyError.message}). ` +
                'Ensure the target directory is writable or enable Windows Developer Mode, then re-run `agear apply`.',
              );
              wrapped.cause = copyError;
              throw wrapped;
            }
            actions.push({
              host: HOST,
              id: item.id,
              action: 'copy-dir',
              path: item.linkPath,
              hint: 'managed copy fallback (junction unavailable)',
              fallback: 'copy',
            });
            next[item.id] = {
              mode: 'agent-dir',
              linkPath: item.linkPath,
              path: item.path,
              version: item.version,
              treeHash: item.treeHash,
              linkMode: 'copy',
            };
          }
        }
      } else if (item.status === 'code-updated') {
        let upgraded = false;
        if (!dryRun && linkUpgradeReady && isUpgradeCandidate(item)) {
          try {
            replaceManagedCopyWithLink(item.path, item.linkPath, ops);
            upgraded = true;
          } catch (error) {
            if (!isLinkUnavailableError(error)) throw error;
            linkUpgradeReady = false;
          }
        }
        if (upgraded) {
          actions.push({ host: HOST, id: item.id, action: 'relink-dir', path: item.linkPath, hint: 'managed copy replaced with junction' });
          needsReload = true;
          next[item.id] = agentDirLedgerEntry({ ...item, managedMode: 'link' });
        } else {
          actions.push({ host: HOST, id: item.id, action: 'updated', path: item.linkPath });
          needsReload = true;
          if (!dryRun) {
            if (item.managedMode === 'copy') {
              replaceDirectoryWithCopy(item.path, item.linkPath, ops);
            }
            next[item.id] = agentDirLedgerEntry(item);
          }
        }
      } else if (item.status === 'synced') {
        let upgraded = false;
        if (!dryRun && linkUpgradeReady && isUpgradeCandidate(item)) {
          try {
            replaceManagedCopyWithLink(item.path, item.linkPath, ops);
            upgraded = true;
          } catch (error) {
            if (!isLinkUnavailableError(error)) throw error;
            linkUpgradeReady = false;
          }
        }
        if (upgraded) {
          actions.push({ host: HOST, id: item.id, action: 'relink-dir', path: item.linkPath, hint: 'managed copy replaced with junction' });
          needsReload = true;
          next[item.id] = agentDirLedgerEntry({ ...item, managedMode: 'link' });
        } else if (!dryRun) {
          next[item.id] = agentDirLedgerEntry(item);
        }
      } else if (item.status === 'unmanaged-conflict') {
        actions.push({
          host: HOST,
          id: item.id,
          action: 'conflict',
          path: item.linkPath,
          hint: item.managedMode === 'copy'
            ? 'Local edits in managed copy differ from repo; not overwritten'
            : 'Existing unmanaged OMP agent extension not overwritten',
        });
      } else if (item.status === 'stale-removed') {
        if (prune) {
          actions.push({ host: HOST, id: item.id, action: 'unlink-dir', path: item.linkPath });
          needsReload = true;
          if (!dryRun) {
            if (item.managedMode === 'copy') ops.removeEntry(item.linkPath, ops);
            else ops.removeLink(item.linkPath, ops);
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
