import { join, resolve } from 'node:path';
import { expandHome, hostPaths } from '../core/config.mjs';
import { isValidExtensionId } from '../core/safety.mjs';
import {
  discoverHostExtensions,
  execHostCli,
  isHostCliAvailable,
  readJsonOptional,
  safeRealpath,
} from './common.mjs';

const HOST = 'pi';

export function isAvailable() {
  return isHostCliAvailable(HOST);
}

function readPiPackages(piDir, settingsPath) {
  const settings = readJsonOptional(settingsPath);
  const raw = Array.isArray(settings?.packages) ? settings.packages : [];
  return raw.map(entry => {
    const source = typeof entry === 'string' ? entry : entry?.source;
    if (typeof source !== 'string') return { source: '', resolved: null, pkgName: null };
    if (source.startsWith('npm:') || source.startsWith('git:') || /^(?:https?|ssh):\/\//u.test(source)) {
      const pkgName = source.startsWith('npm:') ? source.slice(4).trim().replace(/@[^@/]*$/u, '') : null;
      return { source, resolved: null, pkgName };
    }
    const candidate = resolve(piDir, expandHome(source));
    const resolved = safeRealpath(candidate) ?? candidate;
    const pkg = readJsonOptional(join(resolved, 'package.json'));
    return { source, resolved, pkgName: pkg?.name ?? null };
  });
}

export function inspect(repoDir, ledger) {
  const paths = hostPaths();
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const byId = new Map(repoExts.map(e => [e.id, e]));
  const entries = readPiPackages(paths.piDir, paths.piSettings);
  const recordedHost = ledger.extensions?.[HOST] ?? {};
  const items = [];

  for (const ext of repoExts) {
    const exact = entries.find(e => e.resolved === ext.path);
    const sameIdOther = entries.find(e => e.pkgName === ext.id && e.resolved !== ext.path);
    const recorded = recordedHost[ext.id];

    if (exact && !sameIdOther) {
      if (recorded?.treeHash && recorded.treeHash !== ext.treeHash) {
        items.push({ ...ext, status: 'code-updated' });
      } else {
        items.push({ ...ext, status: 'synced' });
      }
    } else if (sameIdOther) {
      items.push({ ...ext, status: 'unmanaged-conflict' });
    } else {
      items.push({ ...ext, status: 'needs-install' });
    }
  }

  for (const [id, recorded] of Object.entries(recordedHost)) {
    if (!isValidExtensionId(id) || byId.has(id)) continue;
    const exact = entries.find(e => e.resolved === recorded.path || e.source === recorded.path);
    if (exact) {
      items.push({ host: HOST, id, path: recorded.path, source: exact.source, status: 'stale-removed' });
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
    if (item.status === 'needs-install') {
      actions.push({ host: HOST, id: item.id, action: 'install', path: item.path });
      needsReload = true;
      if (!dryRun) {
        execHostCli(HOST, ['install', item.path, '--no-approve']);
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
      actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.path, hint: 'Existing unmanaged Pi package not overwritten' });
    } else if (item.status === 'stale-removed') {
      if (prune) {
        actions.push({ host: HOST, id: item.id, action: 'uninstall', path: item.path });
        needsReload = true;
        if (!dryRun) {
          execHostCli(HOST, ['remove', item.source || item.path, '--no-approve']);
          delete next[item.id];
        }
      } else {
        actions.push({ host: HOST, id: item.id, action: 'stale-kept', path: item.path });
      }
    } else if (item.status === 'ledger-orphan') {
      if (!dryRun) delete next[item.id];
    }
  }

  return { host: HOST, actions, next, needsReload, reloadHint: 'Run /reload or reopen Pi to load extension changes.', inspected };
}
