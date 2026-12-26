import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expandHome, hostPaths, writeJsonAtomic } from '../core/config.mjs';
import { isValidExtensionId } from '../core/safety.mjs';
import {
  discoverHostExtensions,
  isHostCliAvailable,
  readJsonOptional,
  safeRealpath,
} from './common.mjs';

const HOST = 'opencode';

export function isAvailable() {
  const paths = hostPaths();
  return isHostCliAvailable(HOST) || existsSync(paths.opencodeConfig) || existsSync(join(paths.home, '.opencode', 'bin', 'opencode'));
}

function readOpenCodeConfig(configPath) {
  if (!existsSync(configPath)) {
    if (existsSync(join(dirname(configPath), 'opencode.jsonc'))) {
      return null;
    }
    return { $schema: 'https://opencode.ai/config.json', plugins: [] };
  }
  let existing;
  try {
    const raw = readFileSync(configPath, 'utf8').replace(/^\uFEFF/u, '');
    existing = JSON.parse(raw);
  } catch {
    return null;
  }
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) return existing;
  return null;
}

function resolvePluginEntry(entry, baseDir) {
  if (typeof entry !== 'string') return { raw: '', resolved: null, pkgName: null };
  const candidate = resolve(baseDir, expandHome(entry));
  const resolved = safeRealpath(candidate) ?? candidate;
  const pkg = readJsonOptional(join(resolved, 'package.json'));
  return { raw: entry, resolved, pkgName: pkg?.name ?? null };
}

export function inspect(repoDir, ledger) {
  const paths = hostPaths();
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const byId = new Map(repoExts.map(e => [e.id, e]));
  const oc = readOpenCodeConfig(paths.opencodeConfig);
  if (!oc) return [];
  const rawPlugins = Array.isArray(oc.plugins) ? oc.plugins : [];
  const entries = rawPlugins.map(e => resolvePluginEntry(e, paths.opencodeDir));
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
      items.push({ ...ext, existingEntry: sameIdOther.raw, status: 'unmanaged-conflict' });
    } else {
      items.push({ ...ext, status: 'needs-install' });
    }
  }

  for (const [id, recorded] of Object.entries(recordedHost)) {
    if (!isValidExtensionId(id) || byId.has(id)) continue;
    const exact = entries.find(e => e.resolved === recorded.path || e.raw === recorded.path);
    if (exact) {
      items.push({ host: HOST, id, path: recorded.path, rawEntry: exact.raw, status: 'stale-removed' });
    } else {
      items.push({ host: HOST, id, path: recorded.path, status: 'ledger-orphan' });
    }
  }

  return items;
}

export function apply(repoDir, ledger, { dryRun = false, prune = true, onlyIds = null } = {}) {
  const paths = hostPaths();
  const inspected = inspect(repoDir, ledger);
  const actions = [];
  const next = { ...(ledger.extensions?.[HOST] ?? {}) };
  let needsReload = false;
  let configChanged = false;

  const oc = readOpenCodeConfig(paths.opencodeConfig);
  if (!oc) {
    return {
      host: HOST,
      actions: [],
      next,
      needsReload: false,
      reloadHint: 'Reopen OpenCode to load plugin changes.',
      inspected: [],
    };
  }
  const plugins = Array.isArray(oc.plugins) ? [...oc.plugins] : [];

  for (const item of inspected) {
    if (onlyIds && !onlyIds.has(item.id)) continue;
    if (item.status === 'needs-install') {
      actions.push({ host: HOST, id: item.id, action: 'install', path: item.path });
      needsReload = true;
      if (!dryRun) {
        if (!plugins.includes(item.path)) {
          plugins.push(item.path);
          configChanged = true;
        }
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
      actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.path, hint: 'Existing unmanaged OpenCode plugin not overwritten' });
    } else if (item.status === 'stale-removed') {
      if (prune) {
        actions.push({ host: HOST, id: item.id, action: 'uninstall', path: item.path });
        needsReload = true;
        if (!dryRun) {
          const idx = plugins.indexOf(item.rawEntry || item.path);
          if (idx !== -1) {
            plugins.splice(idx, 1);
            configChanged = true;
          }
          delete next[item.id];
        }
      } else {
        actions.push({ host: HOST, id: item.id, action: 'stale-kept', path: item.path });
      }
    } else if (item.status === 'ledger-orphan') {
      if (!dryRun) delete next[item.id];
    }
  }

  if (!dryRun && configChanged) {
    writeJsonAtomic(paths.opencodeConfig, { ...oc, plugins }, 0o644);
  }

  return { host: HOST, actions, next, needsReload, reloadHint: 'Reopen OpenCode to load plugin changes.', inspected };
}
