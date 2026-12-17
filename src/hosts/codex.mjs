import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostPaths } from '../core/config.mjs';
import { isValidExtensionId } from '../core/safety.mjs';
import {
  discoverHostExtensions,
  execHostCli,
  isHostCliAvailable,
} from './common.mjs';

const HOST = 'codex';
export const CODEX_MARKETPLACE = 'agear-local';

export function isAvailable() {
  return isHostCliAvailable(HOST);
}

function codexEnv() {
  const paths = hostPaths();
  return { ...process.env, HOME: paths.home, CODEX_HOME: paths.codexHome };
}

function runCodex(args) {
  const out = execHostCli(HOST, ['plugin', ...args, '--disable', 'remote_plugin', '--json'], {
    env: codexEnv(),
  });
  return out.trim() ? JSON.parse(out) : {};
}

function cacheMarketsForId(codexCache, id) {
  if (!existsSync(codexCache)) return [];
  return readdirSync(codexCache).filter(market => existsSync(join(codexCache, market, id)));
}

function writeLocalMarketplace(repoDir, repoExts) {
  const root = join(repoDir, 'extensions', HOST);
  const pluginsDir = join(root, '.agents', 'plugins');
  mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });
  const manifest = {
    name: CODEX_MARKETPLACE,
    plugins: repoExts.map(ext => ({
      name: ext.id,
      source: { source: 'local', path: `./${ext.dirName}` },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Productivity',
    })),
  };
  writeFileSync(join(pluginsDir, 'marketplace.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return realpathSync(root);
}

function ensureMarketplaceRegistered(root) {
  const list = runCodex(['marketplace', 'list']);
  const markets = Array.isArray(list?.marketplaces) ? list.marketplaces : [];
  const existing = markets.find(m => m.name === CODEX_MARKETPLACE);
  if (existing && existing.root === root) return;
  if (existing && existing.root !== root) {
    runCodex(['marketplace', 'remove', CODEX_MARKETPLACE]);
  }
  runCodex(['marketplace', 'add', root]);
}

export function inspect(repoDir, ledger) {
  const paths = hostPaths();
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const byId = new Map(repoExts.map(e => [e.id, e]));
  const recordedHost = ledger.extensions?.[HOST] ?? {};
  const items = [];

  for (const ext of repoExts) {
    const markets = cacheMarketsForId(paths.codexCache, ext.id);
    const hasManaged = markets.includes(CODEX_MARKETPLACE);
    const otherMarkets = markets.filter(m => m !== CODEX_MARKETPLACE);
    const recorded = recordedHost[ext.id];

    if (otherMarkets.length > 0 && !hasManaged) {
      items.push({ ...ext, otherMarkets, status: 'unmanaged-conflict' });
      continue;
    }

    if (!hasManaged) {
      items.push({ ...ext, status: 'needs-install' });
      continue;
    }

    const versionDir = join(paths.codexCache, CODEX_MARKETPLACE, ext.id, ext.version);
    if (!existsSync(versionDir) || recorded?.treeHash !== ext.treeHash || recorded?.version !== ext.version) {
      items.push({ ...ext, status: 'needs-refresh' });
    } else {
      items.push({ ...ext, status: 'synced' });
    }
  }

  for (const [id, recorded] of Object.entries(recordedHost)) {
    if (byId.has(id) || !isValidExtensionId(id, { allowScoped: false })) continue;
    const markets = cacheMarketsForId(paths.codexCache, id);
    if (markets.includes(CODEX_MARKETPLACE)) {
      items.push({ host: HOST, id, path: recorded.path, status: 'stale-removed' });
    } else {
      items.push({ host: HOST, id, path: recorded.path, status: 'ledger-orphan' });
    }
  }

  return items;
}

export function apply(repoDir, ledger, { dryRun = false, prune = true, onlyIds = null } = {}) {
  const repoExts = discoverHostExtensions(repoDir, HOST);
  const inspected = inspect(repoDir, ledger);
  const actions = [];
  const next = { ...(ledger.extensions?.[HOST] ?? {}) };
  let needsReload = false;

  const needsMarketplace = inspected.some(i =>
    (!onlyIds || onlyIds.has(i.id)) && (i.status === 'needs-install' || i.status === 'needs-refresh')
  );
  if (!dryRun && needsMarketplace && repoExts.length > 0) {
    const root = writeLocalMarketplace(repoDir, repoExts);
    ensureMarketplaceRegistered(root);
  }

  for (const item of inspected) {
    if (onlyIds && !onlyIds.has(item.id)) continue;
    if (item.status === 'needs-install') {
      actions.push({ host: HOST, id: item.id, action: 'install', path: item.path });
      needsReload = true;
      if (!dryRun) {
        runCodex(['add', `${item.id}@${CODEX_MARKETPLACE}`]);
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash, marketplace: CODEX_MARKETPLACE };
      }
    } else if (item.status === 'needs-refresh') {
      actions.push({ host: HOST, id: item.id, action: 'refresh-cache', path: item.path });
      needsReload = true;
      if (!dryRun) {
        runCodex(['remove', `${item.id}@${CODEX_MARKETPLACE}`]);
        runCodex(['add', `${item.id}@${CODEX_MARKETPLACE}`]);
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash, marketplace: CODEX_MARKETPLACE };
      }
    } else if (item.status === 'synced') {
      if (!dryRun) {
        next[item.id] = { path: item.path, version: item.version, treeHash: item.treeHash, marketplace: CODEX_MARKETPLACE };
      }
    } else if (item.status === 'unmanaged-conflict') {
      const marketsText = item.otherMarkets?.join(', ') || 'another marketplace';
      const detail = `    installed in Codex marketplace: ${marketsText} (repo expects: ${CODEX_MARKETPLACE})\n    to switch: codex plugin remove ${item.id}@${item.otherMarkets?.[0] ?? '<marketplace>'} --disable remote_plugin && agear apply`;
      actions.push({ host: HOST, id: item.id, action: 'conflict', path: item.path, hint: 'Existing unmanaged Codex plugin not overwritten', diff: detail });
    } else if (item.status === 'stale-removed') {
      if (prune) {
        actions.push({ host: HOST, id: item.id, action: 'uninstall', path: item.path });
        needsReload = true;
        if (!dryRun) {
          runCodex(['remove', `${item.id}@${CODEX_MARKETPLACE}`]);
          delete next[item.id];
        }
      } else {
        actions.push({ host: HOST, id: item.id, action: 'stale-kept', path: item.path });
      }
    } else if (item.status === 'ledger-orphan') {
      if (!dryRun) delete next[item.id];
    }
  }

  return { host: HOST, actions, next, needsReload, reloadHint: 'Reopen Codex to load plugin cache changes.', inspected };
}
