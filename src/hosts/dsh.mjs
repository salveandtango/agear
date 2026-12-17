import { join, resolve } from 'node:path';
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

const HOST = 'dsh-tui';

export function isAvailable() {
  return isHostCliAvailable(HOST);
}

export function inspect(repoDir, ledger) {
  const paths = hostPaths();
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const byId = new Map(repoExts.map(e => [e.id, e]));
  const profileManifest = readJsonOptional(join(paths.dshProfile, 'package.json'));
  const deps = profileManifest?.dependencies ?? {};
  const bundles = Array.isArray(profileManifest?.dsh?.profile?.bundles) ? profileManifest.dsh.profile.bundles : [];
  const recordedHost = ledger.extensions?.[HOST] ?? {};
  const items = [];

  for (const ext of repoExts) {
    const dep = deps[ext.id];
    const linkPath = join(paths.dshProfile, 'node_modules', ext.id);
    const stat = safeLstat(linkPath);
    const inBundles = bundles.includes(ext.id);
    const recorded = recordedHost[ext.id];

    if (!dep && !stat && !inBundles) {
      items.push({ ...ext, status: 'needs-install' });
      continue;
    }

    const depTarget = typeof dep === 'string' && dep.startsWith('link:')
      ? safeRealpath(resolve(paths.dshProfile, dep.slice(5)))
      : null;
    const linkTarget = stat?.isSymbolicLink() ? safeRealpath(linkPath) : null;

    if (depTarget === ext.path && linkTarget === ext.path && inBundles) {
      if (recorded?.version && recorded.version !== ext.version) {
        items.push({ ...ext, status: 'needs-relink' });
      } else if (recorded?.treeHash && recorded.treeHash !== ext.treeHash) {
        items.push({ ...ext, status: 'code-updated' });
      } else {
        items.push({ ...ext, status: 'synced' });
      }
      continue;
    }

    items.push({ ...ext, status: 'unmanaged-conflict' });
  }

  for (const [id, recorded] of Object.entries(recordedHost)) {
    if (byId.has(id) || !isValidExtensionId(id)) continue;
    const dep = deps[id];
    const depCandidate = typeof dep === 'string' && dep.startsWith('link:')
      ? resolve(paths.dshProfile, dep.slice(5))
      : null;
    const depTarget = depCandidate ? (safeRealpath(depCandidate) ?? depCandidate) : null;
    if (depTarget === recorded.path || dep === `link:${recorded.path}`) {
      items.push({ host: HOST, id, path: recorded.path, status: 'stale-removed' });
    } else {
      items.push({ host: HOST, id, path: recorded.path, status: 'ledger-orphan' });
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
    if (item.status === 'needs-install' || item.status === 'needs-relink') {
      actions.push({ host: HOST, id: item.id, action: item.status === 'needs-relink' ? 'relink' : 'install', path: item.path });
      needsReload = true;
      if (!dryRun) {
        execHostCli(HOST, [
          'plugin', '--profile', 'dsh-tui', 'add', '--offline', '--ignore-scripts', '--ignore-pnpmfile', `link:${item.path}`,
        ]);
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'code-updated') {
      actions.push({ host: HOST, id: item.id, action: 'updated', path: item.path });
      needsReload = true;
      if (!dryRun) {
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'synced') {
      if (!dryRun) {
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash };
      }
    } else if (item.status === 'unmanaged-conflict') {
      actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.path, hint: 'Existing unmanaged DSH-TUI bundle not overwritten' });
    } else if (item.status === 'stale-removed') {
      if (prune) {
        actions.push({ host: HOST, id: item.id, action: 'uninstall', path: item.path });
        needsReload = true;
        if (!dryRun) {
          execHostCli(HOST, ['plugin', '--profile', 'dsh-tui', 'remove', item.id]);
          delete next[item.id];
        }
      } else {
        actions.push({ host: HOST, id: item.id, action: 'stale-kept', path: item.path });
      }
    } else if (item.status === 'ledger-orphan') {
      if (!dryRun) delete next[item.id];
    }
  }

  return { host: HOST, actions, next, needsReload, reloadHint: 'Reopen DSH-TUI to load extension changes.', inspected };
}
