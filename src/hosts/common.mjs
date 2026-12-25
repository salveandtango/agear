import { spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, join, sep } from 'node:path';
import { directoryHash, IGNORED_DIR_NAMES, isValidExtensionId, isValidId } from '../core/safety.mjs';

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

/** Resolve the actual executable path for a host CLI, handling Windows .cmd/.bat/.exe shims. */
export function resolveHostBinPath(host, { env = process.env, platform = process.platform } = {}) {
  const bin = resolveHostBin(host);
  if (platform !== 'win32') return bin;

  // If it's already a full path, use it
  if (bin.includes('\\') || bin.includes('/')) return bin;

  // On Windows, try to find the actual executable in PATH
  const pathEnv = env.PATH || env.Path || env.path || '';
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const pathext = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);

  for (const dir of pathEnv.split(pathSep)) {
    if (!dir) continue;
    // Check if bin already has an extension
    const binHasExt = /\.[A-Z]+$/i.test(bin);
    if (binHasExt) {
      // Try the exact name first
      const candidate = join(dir, bin);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    } else {
      // Try PATHEXT extensions (both cases)
      for (const ext of pathext) {
        const extLower = ext.toLowerCase();
        const candidates = [bin + ext, bin + extLower];
        for (const candidateName of candidates) {
          const candidate = join(dir, candidateName);
          try {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
              return candidate;
            }
          } catch {}
        }
      }
    }
  }

  return bin;
}

function isExecutableFile(candidate, platform = process.platform) {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isHostCliAvailable(host) {
  const bin = resolveHostBin(host);
  if (bin.includes('/') || (process.platform === 'win32' && bin.includes('\\'))) {
    return existsSync(bin);
  }
  const pathEnv = process.env.PATH || '';
  if (!pathEnv) return false;
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, ext && !bin.toLowerCase().endsWith(ext.toLowerCase()) ? `${bin}${ext}` : bin);
      if (isExecutableFile(candidate)) return true;
    }
  }
  return false;
}

export function execHostCli(host, args, { env = process.env, timeout = 30_000 } = {}) {
  const bin = resolveHostBinPath(host, { env });
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  const res = spawnSync(bin, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    env,
    shell: isCmdShim,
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

/**
 * Copy a directory tree while dereferencing valid symlinks confined inside `srcDir`,
 * skipping broken/escaping symlinks, symlink cycles, and ignored directories, and preserving executable bits.
 */
export function copyTreeDereference(srcDir, dstDir, excludeTop = []) {
  const rootReal = safeRealpath(srcDir);
  if (!rootReal) return;
  const excludeSet = new Set(excludeTop);

  function walk(curSrc, curDst, visited, depth, isRoot) {
    if (depth > 32) return;
    mkdirSync(curDst, { recursive: true, mode: 0o755 });
    for (const name of readdirSync(curSrc).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      if (isRoot && excludeSet.has(name)) continue;
      const src = join(curSrc, name);
      const dst = join(curDst, name);
      const info = lstatSync(src);
      let realInfo = info;
      let realSrc = src;
      if (info.isSymbolicLink()) {
        const resolved = safeRealpath(src);
        if (!resolved) continue;
        if (resolved !== rootReal && !resolved.startsWith(rootReal + sep)) continue;
        realSrc = resolved;
        realInfo = lstatSync(resolved);
      }
      if (realInfo.isDirectory()) {
        const dirReal = safeRealpath(realSrc) ?? realSrc;
        if (visited.has(dirReal)) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(dirReal);
        walk(realSrc, dst, nextVisited, depth + 1, false);
      } else if (realInfo.isFile()) {
        copyFileSync(realSrc, dst);
        if (realInfo.mode & 0o100) {
          chmodSync(dst, 0o755);
        }
      }
    }
  }

  walk(srcDir, dstDir, new Set([rootReal]), 0, true);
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

    const safeId = typeof id === 'string' ? id.trim() : '';
    if (!isValidExtensionId(safeId, { allowScoped: host !== 'codex' })) continue;
    const rawVer = String(version ?? '0.0.0').trim();
    const safeVersion = (/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u.test(rawVer) && !rawVer.includes('..'))
      ? rawVer
      : '0.0.0';

    const ignoreRel = host === 'codex' ? new Set(['.agents/plugins/marketplace.json']) : new Set();
    items.push({
      host,
      dirName: name,
      id: safeId,
      version: safeVersion,
      path: realpathSync(dir),
      treeHash: directoryHash(dir, { ignoreRelPaths: ignoreRel }),
    });
  }
  return items;
}
