import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { directoryHash, isValidId } from '../core/safety.mjs';

export function resolveHostBin(host) {
  const envMap = {
    omp: process.env.OMP_BIN,
    pi: process.env.PI_BIN,
    'dsh-tui': process.env.DSH_BIN,
    codex: process.env.CODEX_BIN,
    opencode: process.env.OPENCODE_BIN,
  };
  const defaultMap = {
    omp: 'omp',
    pi: 'pi',
    'dsh-tui': 'dsh',
    codex: 'codex',
    opencode: 'opencode',
  };
  return envMap[host] || defaultMap[host];
}

export function isHostCliAvailable(host) {
  const bin = resolveHostBin(host);
  if (bin.includes('/')) {
    return existsSync(bin);
  }
  const res = spawnSync('which', [bin], { encoding: 'utf8' });
  return res.status === 0 && Boolean(res.stdout.trim());
}

export function execHostCli(host, args, { env = process.env, timeout = 30_000 } = {}) {
  const bin = resolveHostBin(host);
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    env,
  });
  if (res.error) {
    throw new Error(`${bin} failed to start: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().slice(-500);
    throw new Error(`${bin} ${args.join(' ')} failed (exit ${res.status})${detail ? `: ${detail}` : ''}`);
  }
  return res.stdout;
}

export function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export function safeLstat(p) {
  try {
    return lstatSync(p);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function readJsonOptional(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function discoverHostExtensions(repoDir, host) {
  const base = join(repoDir, 'extensions', host);
  if (!existsSync(base)) return [];
  const items = [];
  for (const name of readdirSync(base).sort()) {
    if (name.startsWith('.') || !isValidId(name)) continue;
    const dir = join(base, name);
    const info = safeLstat(dir);
    if (!info || !info.isDirectory()) continue;

    let id = name;
    let version = '0.0.0';
    if (host === 'codex') {
      const codexManifest = join(dir, '.codex-plugin', 'plugin.json');
      if (!existsSync(codexManifest)) continue;
      const manifest = JSON.parse(readFileSync(codexManifest, 'utf8'));
      id = manifest.name || name;
      version = manifest.version || '0.0.0';
    } else {
      const pkgPath = join(dir, 'package.json');
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      id = pkg.name || name;
      version = pkg.version || '0.0.0';
    }

    const ignoreRel = host === 'codex' ? new Set(['.agents/plugins/marketplace.json']) : new Set();
    items.push({
      host,
      dirName: name,
      id,
      version,
      path: realpathSync(dir),
      treeHash: directoryHash(dir, { ignoreRelPaths: ignoreRel }),
    });
  }
  return items;
}
