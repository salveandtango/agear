import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir, userHome, writeJsonAtomic } from './config.mjs';
import { compareSemver, parseSemver } from './semver.mjs';
import { style, SYMBOLS } from './ui.mjs';

export const DEFAULT_INSTALL_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org/@salveandtango%2Fagear/latest';
export const DEFAULT_UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_FETCH_TIMEOUT_MS = 2500;
export const UPDATE_CHECK_WORKER_PATH = fileURLToPath(new URL('./update-check-worker.mjs', import.meta.url));

const SKIP_COMMANDS = new Set(['run', 'path', 'self-update', 'upgrade', 'help', 'doctor', 'completion', '__complete']);

const VALUE_FLAGS = new Set([
  '-m', '--message', '--path', '-b', '--branch', '--host', '--project',
  '--skill-dirs', '--targets', '-p', '--profile', '-s', '--skill',
  '-a', '--agent', '--subpath', '--name', '--ref', '--exclude',
  '--command', '--arg', '--url', '--header', '--env', '--delivery', '--hosts',
]);

function isTruthyEnvFlag(value) {
  if (value === undefined || value === null) return false;
  const normalized = String(value).trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function cleanVersion(raw) {
  return String(raw ?? '').trim().replace(/^v/i, '');
}

/** Resolve the update-check cache path under agear's state directory. */
export function updateCheckCacheFile(env = process.env) {
  if (env === process.env) {
    return join(stateDir(), 'update-check.json');
  }
  const home = env?.HOME ? resolve(env.HOME) : userHome();
  const stateBase = env?.XDG_STATE_HOME
    ? resolve(env.XDG_STATE_HOME)
    : join(home, '.local', 'state');
  return join(stateBase, 'agear', 'update-check.json');
}

/** Parse pre-`--` CLI args conservatively to detect skip commands and flags without throwing. */
export function inspectArgvForUpdateCheck(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const dashIdx = args.indexOf('--');
  const preDash = dashIdx === -1 ? args : args.slice(0, dashIdx);
  let command = null;
  let hasJson = false;
  let hasHelp = false;
  let hasVersion = false;

  for (let i = 0; i < preDash.length; i++) {
    const arg = String(preDash[i] ?? '');
    if (arg === '-j' || arg === '--json' || arg.startsWith('--json=')) {
      hasJson = true;
      continue;
    }
    if (arg === '-h' || arg === '--help' || arg.startsWith('--help=')) {
      hasHelp = true;
      continue;
    }
    if (arg === '-v' || arg === '--version' || arg.startsWith('--version=')) {
      hasVersion = true;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    if (command === null) {
      command = arg;
    }
  }
  return { command, hasJson, hasHelp, hasVersion };
}

/**
 * Determine whether startup update display AND background refresh must be skipped.
 * In `cli` mode, bare `agear` (null command) and `agear tui` are skipped because
 * TUI handles its own update indicator and background refresh.
 */
export function shouldSkipUpdateCheck({
  argv = [],
  mode = 'cli',
  env = process.env,
  stderr = process.stderr,
  isTTY,
  installRoot = DEFAULT_INSTALL_ROOT,
  isGitCheckout,
} = {}) {
  const { command, hasJson, hasHelp, hasVersion } = inspectArgvForUpdateCheck(argv);

  if (hasJson) return { skip: true, reason: 'json' };
  if (hasVersion) return { skip: true, reason: 'version' };
  if (hasHelp) return { skip: true, reason: 'help' };
  if (command && SKIP_COMMANDS.has(command)) {
    return { skip: true, reason: `command:${command}` };
  }
  if (mode === 'cli' && (command === null || command === 'tui')) {
    return { skip: true, reason: 'tui-or-bare' };
  }

  const tty = isTTY !== undefined ? Boolean(isTTY) : Boolean(stderr?.isTTY);
  if (!tty) return { skip: true, reason: 'non-tty' };

  if (isTruthyEnvFlag(env?.CI)) return { skip: true, reason: 'ci' };
  if (isTruthyEnvFlag(env?.AGEAR_NO_UPDATE_CHECK)) return { skip: true, reason: 'opt-out' };

  const gitCheckout = isGitCheckout !== undefined
    ? Boolean(isGitCheckout)
    : existsSync(join(resolve(installRoot), '.git'));
  if (gitCheckout) return { skip: true, reason: 'git-checkout' };

  return { skip: false, reason: null };
}

/** Read and validate the local update-check cache. Returns `null` on missing/corrupt/unreadable files. */
export function readUpdateCheckCache({ cacheFile, env = process.env } = {}) {
  try {
    const file = cacheFile ?? updateCheckCacheFile(env);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const latestVersion = cleanVersion(raw.latestVersion);
    if (!latestVersion || !parseSemver(latestVersion)) return null;

    const checkedAtMs = typeof raw.checkedAt === 'number'
      ? raw.checkedAt
      : Date.parse(String(raw.checkedAt ?? ''));
    if (!Number.isFinite(checkedAtMs)) return null;

    const currentVersion = raw.currentVersion ? cleanVersion(raw.currentVersion) : null;
    return {
      checkedAt: raw.checkedAt,
      checkedAtMs,
      latestVersion,
      currentVersion,
    };
  } catch {
    return null;
  }
}

/** Atomically write the update-check cache. Silently swallows any filesystem errors. */
export function writeUpdateCheckCache({ checkedAt, latestVersion, currentVersion } = {}, { cacheFile, env = process.env } = {}) {
  try {
    const cleanedLatest = cleanVersion(latestVersion);
    if (!cleanedLatest || !parseSemver(cleanedLatest)) return false;
    const file = cacheFile ?? updateCheckCacheFile(env);
    const timestamp = checkedAt ?? new Date().toISOString();
    const payload = {
      checkedAt: timestamp,
      latestVersion: cleanedLatest,
      currentVersion: cleanVersion(currentVersion),
    };
    writeJsonAtomic(file, payload, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** True when cache exists and is newer than `ttlMs` (default 24h). */
export function isUpdateCacheFresh(cache, { now = Date.now(), ttlMs = DEFAULT_UPDATE_CHECK_TTL_MS } = {}) {
  if (!cache || !Number.isFinite(cache.checkedAtMs)) return false;
  const age = now - cache.checkedAtMs;
  return age >= 0 && age < ttlMs;
}

/** Return update details only when cached `latestVersion` is strictly greater than `currentVersion`. */
export function getCachedUpdate(cache, currentVersion) {
  try {
    const current = cleanVersion(currentVersion);
    const latest = cleanVersion(cache?.latestVersion);
    if (!current || !latest) return null;
    if (compareSemver(latest, current) > 0) {
      return {
        currentVersion: current,
        latestVersion: latest,
        checkedAt: cache.checkedAt ?? null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Fetch latest version from npm registry with a short timeout and persist cache atomically. */
export async function fetchAndSaveUpdateCheckCache({
  cacheFile,
  currentVersion = '0.0.0',
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  env = process.env,
} = {}) {
  if (typeof fetchImpl !== 'function') return null;
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const response = await fetchImpl(registryUrl, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response || !response.ok) return null;
    const data = await response.json();
    const latestVersion = cleanVersion(data?.version);
    if (!latestVersion || !parseSemver(latestVersion)) return null;
    const ts = typeof now === 'function' ? now() : now;
    const payload = {
      checkedAt: new Date(ts).toISOString(),
      latestVersion,
      currentVersion: cleanVersion(currentVersion),
    };
    writeUpdateCheckCache(payload, { cacheFile, env });
    return payload;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Spawn one detached, unref'd background Node process to refresh the cache. Never throws or blocks. */
export function spawnBackgroundUpdateRefresh({
  cacheFile,
  currentVersion = '0.0.0',
  registryUrl = DEFAULT_REGISTRY_URL,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  env = process.env,
  execPath = process.execPath,
  workerPath = UPDATE_CHECK_WORKER_PATH,
  spawnImpl = spawn,
} = {}) {
  try {
    const targetCache = cacheFile ?? updateCheckCacheFile(env);
    const args = [
      workerPath,
      targetCache,
      cleanVersion(currentVersion),
      registryUrl,
      String(timeoutMs),
    ];
    const child = spawnImpl(execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

/** Format a single concise update notice line for CLI stderr via `src/core/ui.mjs`. */
export function formatCliUpdateNotice({ currentVersion, latestVersion }) {
  const cur = cleanVersion(currentVersion);
  const latest = cleanVersion(latestVersion);
  return [
    style.dim('Update available:'),
    `${style.dim(`v${cur}`)} ${style.dim(SYMBOLS.arrow)} ${style.yellow(`v${latest}`)}`,
    style.dim('·'),
    `${style.dim('run')} ${style.cmd('agear self-update')}`,
  ].join(' ');
}

/**
 * Evaluate skip rules, read cached update status, and trigger at most one detached
 * background refresh when the cache is missing or older than `ttlMs`.
 * Never blocks and never throws.
 */
export function checkForStartupUpdate(opts = {}) {
  try {
    const gate = shouldSkipUpdateCheck(opts);
    if (gate.skip) {
      return {
        skipped: true,
        reason: gate.reason,
        update: null,
        refreshTriggered: false,
      };
    }

    const env = opts.env ?? process.env;
    const cacheFile = opts.cacheFile ?? updateCheckCacheFile(env);
    const now = typeof opts.now === 'function' ? opts.now() : (opts.now ?? Date.now());
    const ttlMs = opts.ttlMs ?? DEFAULT_UPDATE_CHECK_TTL_MS;

    const cache = readUpdateCheckCache({ cacheFile, env });
    const update = getCachedUpdate(cache, opts.currentVersion);

    let refreshTriggered = false;
    if (!isUpdateCacheFresh(cache, { now, ttlMs })) {
      if (typeof opts.onRefresh === 'function') {
        opts.onRefresh({
          cacheFile,
          currentVersion: cleanVersion(opts.currentVersion),
          registryUrl: opts.registryUrl ?? DEFAULT_REGISTRY_URL,
          timeoutMs: opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
        });
        refreshTriggered = true;
      } else {
        refreshTriggered = spawnBackgroundUpdateRefresh({
          cacheFile,
          currentVersion: opts.currentVersion,
          registryUrl: opts.registryUrl ?? DEFAULT_REGISTRY_URL,
          timeoutMs: opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
          env,
          execPath: opts.execPath,
          workerPath: opts.workerPath,
          spawnImpl: opts.spawnImpl,
        });
      }
    }

    return {
      skipped: false,
      reason: null,
      update,
      refreshTriggered,
    };
  } catch {
    return {
      skipped: true,
      reason: 'error',
      update: null,
      refreshTriggered: false,
    };
  }
}

/**
 * CLI startup/post-command hook: writes ONE concise notice line to `stderr` (never `stdout`)
 * when a newer cached version is available, and triggers a non-blocking refresh when stale.
 */
export function runCliUpdateCheck(argv = [], opts = {}) {
  try {
    const stderr = opts.stderr ?? process.stderr;
    const result = checkForStartupUpdate({ ...opts, argv, mode: 'cli', stderr });
    let notified = false;
    if (!result.skipped && result.update) {
      const line = formatCliUpdateNotice(result.update);
      stderr?.write?.(`${line}\n`);
      notified = true;
    }
    return { ...result, notified };
  } catch {
    return {
      skipped: true,
      reason: 'error',
      update: null,
      refreshTriggered: false,
      notified: false,
    };
  }
}
