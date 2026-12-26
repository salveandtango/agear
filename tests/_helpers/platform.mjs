import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { prepareCommandSpawn } from '../../src/core/exec.mjs';

/** Resolve the real `git` executable on POSIX and Windows without invoking POSIX `which` on win32. */
export function resolveRealGit() {
  if (process.env.AGEAR_GIT_BIN && existsSync(process.env.AGEAR_GIT_BIN)) {
    return process.env.AGEAR_GIT_BIN;
  }
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['git'], { encoding: 'utf8' });
      const candidates = out.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
      const preferred = candidates.find(p => /\.exe$/iu.test(p) && existsSync(p))
        ?? candidates.find(p => existsSync(p));
      if (preferred) return preferred;
    } catch {
      // fall through to PATH scan
    }
    const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'PATH';
    const pathVar = process.env[pathKey] || '';
    const pathext = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
      .split(';')
      .map(entry => entry.trim())
      .filter(Boolean);
    for (const rawDir of pathVar.split(delimiter)) {
      const dir = rawDir.trim().replace(/^"|"$/gu, '');
      if (!dir) continue;
      for (const ext of pathext) {
        for (const candidate of [join(dir, `git${ext.toLowerCase()}`), join(dir, `git${ext}`)]) {
          if (existsSync(candidate)) return candidate;
        }
      }
    }
    return 'git';
  }
  return execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
}

/** Write an executable Node ESM script shim usable on both POSIX and Windows (`.cmd` wrapper). */
export function createNodeScriptBin(dir, name, esmBody) {
  mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const body = esmBody.replace(/^#!.*\r?\n/u, '');
    const scriptPath = join(dir, `${name}.mjs`);
    const cmdPath = join(dir, `${name}.cmd`);
    const shPath = join(dir, name);
    const nodePosix = process.execPath.replaceAll('\\', '/');
    writeFileSync(scriptPath, body, 'utf8');
    writeFileSync(cmdPath, `@"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`, 'utf8');
    writeFileSync(shPath, `#!/bin/sh\nexec "${nodePosix}" "$(dirname "$0")/${name}.mjs" "$@"\n`, 'utf8');
    return cmdPath;
  }
  const binPath = join(dir, name);
  const content = esmBody.startsWith('#!') ? esmBody : `#!/usr/bin/env node\n${esmBody}`;
  writeFileSync(binPath, content, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

/** Run `npm` (e.g. `pack --dry-run --json`) safely across POSIX and Windows `.cmd` shims. */
export function runNpmPackSync(args, { cwd } = {}) {
  const spec = prepareCommandSpawn('npm', args, { fallbackWinExt: '.cmd' });
  const res = spawnSync(spec.command, spec.args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...spec.options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout;
}
