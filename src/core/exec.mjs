import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Return true when `binPath` is a Windows batch shim (`.cmd` or `.bat`). */
export function isWindowsBatchShim(binPath, { platform = process.platform } = {}) {
  return platform === 'win32' && /\.(?:cmd|bat)$/iu.test(String(binPath ?? ''));
}

/** Read `PATH` from an environment object case-insensitively (`PATH`, `Path`, etc.), preferring explicit `PATH`. */
export function getPathEnvValue(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  if (Object.hasOwn(env, 'PATH')) return String(env.PATH ?? '');
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      return String(env[key] ?? '');
    }
  }
  return '';
}

/** Read and normalize Windows `PATHEXT` entries case-insensitively, preferring explicit `PATHEXT`. */
export function getPathextList(env = process.env) {
  let raw = '';
  if (env && typeof env === 'object') {
    if (Object.hasOwn(env, 'PATHEXT')) {
      raw = String(env.PATHEXT ?? '');
    } else {
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() === 'pathext') {
          raw = String(env[key] ?? '');
          break;
        }
      }
    }
  }
  const value = raw || '.COM;.EXE;.BAT;.CMD';
  return value.split(';').map(ext => ext.trim()).filter(Boolean);
}

function isExistingFile(candidate) {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findWithPathext(basePath, pathext) {
  const hasExt = /\.[A-Za-z0-9]+$/u.test(basePath);
  if (hasExt) {
    return isExistingFile(basePath) ? basePath : null;
  }
  for (const ext of pathext) {
    const extLower = ext.toLowerCase();
    const candidates = ext === extLower ? [basePath + ext] : [basePath + extLower, basePath + ext];
    for (const candidate of candidates) {
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolve an executable path, handling Windows `PATHEXT` `.com`/`.exe`/`.bat`/`.cmd` shims
 * and preferring Windows extensions over extensionless POSIX shell shims in the same dir.
 */
export function resolveBinPath(bin, { env = process.env, platform = process.platform, fallbackWinExt = null } = {}) {
  const raw = String(bin ?? '');
  if (platform !== 'win32' || !raw) return raw;

  const pathext = getPathextList(env);
  if (raw.includes('\\') || raw.includes('/')) {
    const withExt = findWithPathext(raw, pathext);
    if (withExt) return withExt;
    if (isExistingFile(raw)) return raw;
    return raw;
  }

  const pathEnv = getPathEnvValue(env);
  for (const rawDir of pathEnv.split(';')) {
    const dir = rawDir.trim().replace(/^"|"$/gu, '');
    if (!dir) continue;
    const match = findWithPathext(join(dir, raw), pathext);
    if (match) return match;
  }

  if (fallbackWinExt && !/\.[A-Za-z0-9]+$/u.test(raw)) {
    return `${raw}${fallbackWinExt}`;
  }
  return raw;
}

/**
 * Build a `cmd.exe /d /s /c` invocation for Windows `.cmd`/`.bat` shims using
 * `windowsVerbatimArguments: true` so spaces in binary paths and args are preserved
 * without relying on `spawn(..., { shell: true })`.
 */
export function buildWindowsCmdInvocation(binPath, args = [], { env = process.env } = {}) {
  const target = String(binPath ?? '');
  if (/[\r\n\0]/u.test(target)) {
    throw new Error('Refusing to invoke command containing control characters.');
  }
  for (const arg of args) {
    if (/[\r\n\0]/u.test(String(arg))) {
      throw new Error('Refusing to pass command argument containing control characters.');
    }
  }
  const comspec = env?.ComSpec || env?.COMSPEC || process.env.ComSpec || 'cmd.exe';
  // Split around literal '%' so cmd.exe does not expand %VAR% inside double-quoted args.
  const quote = v => {
    const s = String(v);
    if (!s.includes('%')) return `"${s.replaceAll('"', '""')}"`;
    return s.split('%').map(part => (part === '' ? '' : `"${part.replaceAll('"', '""')}"`)).join('%');
  };
  const cmdLine = [quote(target), ...args.map(quote)].join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/v:off', '/c', `"${cmdLine}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * Resolve `bin` and prepare `{ resolvedBin, isCmdShim, command, args, options }`
 * for `spawn` / `spawnSync` across POSIX and Windows.
 */
export function prepareCommandSpawn(bin, args = [], { env = process.env, platform = process.platform, fallbackWinExt = null } = {}) {
  const resolvedBin = resolveBinPath(bin, { env, platform, fallbackWinExt });
  if (isWindowsBatchShim(resolvedBin, { platform })) {
    return {
      resolvedBin,
      isCmdShim: true,
      ...buildWindowsCmdInvocation(resolvedBin, args, { env }),
    };
  }
  return {
    resolvedBin,
    isCmdShim: false,
    command: resolvedBin,
    args,
    options: {},
  };
}
