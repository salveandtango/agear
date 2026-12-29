import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AgearError, EXIT_CODES } from './errors.mjs';
import { prepareCommandSpawn } from './exec.mjs';

const gitCacheStorage = new AsyncLocalStorage();
const gitVersionCache = new Map();

const GIT_MUTATING_SUBCOMMANDS = new Set([
  'init', 'clone', 'fetch', 'pull', 'push', 'merge', 'rebase', 'commit',
  'checkout', 'switch', 'restore', 'reset', 'clean', 'add', 'rm', 'mv',
  'stash', 'branch', 'tag', 'remote', 'config', 'symbolic-ref', 'update-ref',
  'cherry-pick', 'revert', 'am', 'apply',
]);

function getActiveGitCache() {
  return gitCacheStorage.getStore() ?? null;
}

function cacheDirKey(dir, env) {
  const gitBin = env?.AGEAR_GIT_BIN || process.env.AGEAR_GIT_BIN || 'git';
  return `${resolve(dir)}\0${gitBin}`;
}

/** Run `fn` inside a per-command Git read-only metadata cache scope. Mutating git calls auto-invalidate. */
export function runWithGitCache(fn, { fresh = false } = {}) {
  if (!fresh && gitCacheStorage.getStore()) return fn();
  const store = {
    isGitRepo: new Map(),
    remoteUrl: new Map(),
    currentBranch: new Map(),
    hasHead: new Map(),
  };
  return gitCacheStorage.run(store, fn);
}

/** Clear all cached Git metadata inside the active scope so aliases, symlinks, and parent-dir ops never stay stale. */
export function invalidateGitCache() {
  const store = getActiveGitCache();
  if (!store) return;
  store.isGitRepo.clear();
  store.remoteUrl.clear();
  store.currentBranch.clear();
  store.hasHead.clear();
}

/** Reset the memoized `git --version` cache (mainly for tests). */
export function resetGitVersionCache() {
  gitVersionCache.clear();
}

const REMOTE_URL_PATTERNS = [
  /^https?:\/\/[^\s/$.?#].[^\s]*$/iu,
  /^ssh:\/\/[^\s]+$/iu,
  /^git:\/\/[^\s]+$/iu,
  /^file:\/\/\/[^\s]+$/iu,
  /^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*:[^\s]+$/u,
];

const GITHUB_SHORTHAND_RE = /^(?:github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+?)(?:\.git)?$/u;

function isExplicitLocalPath(value) {
  return (
    value.startsWith('/')
    || /^\.\.?[\\/]/u.test(value)
    || /^[A-Za-z]:[\\/]/u.test(value)
    || /^(?:\\\\|\/\/)/u.test(value)
  );
}

export function normalizeGitRemoteUrl(url, { exists = existsSync } = {}) {
  if (typeof url !== 'string' || /[\u0000-\u001f\u007f]/u.test(url)) return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('-') || /^ext::/iu.test(trimmed)) return null;
  if (!/\s/u.test(trimmed) && REMOTE_URL_PATTERNS.some(re => re.test(trimmed))) {
    return trimmed;
  }
  // Allow existing local repository paths (POSIX, Windows drive/relative backslash, or UNC paths)
  if (isExplicitLocalPath(trimmed) && exists(trimmed)) {
    return trimmed;
  }
  if (
    !trimmed.split(/[\\/]/u).includes('..')
    && exists(trimmed)
    && (exists(join(trimmed, '.git')) || (exists(join(trimmed, 'HEAD')) && exists(join(trimmed, 'objects'))))
  ) {
    return resolve(trimmed);
  }
  if (/\s/u.test(trimmed)) return null;
  const shortMatch = !trimmed.startsWith('.') && !isExplicitLocalPath(trimmed) && !exists(trimmed)
    ? trimmed.match(GITHUB_SHORTHAND_RE)
    : null;
  if (shortMatch) {
    const [, owner, repo] = shortMatch;
    if (repo !== '.' && repo !== '..' && !repo.includes('..')) {
      return `https://github.com/${owner}/${repo}.git`;
    }
  }
  return null;
}

export function validateGitRemoteUrl(url, opts) {
  const normalized = normalizeGitRemoteUrl(url, opts);
  if (normalized) return normalized;
  const trimmed = redactGitCredentials(typeof url === 'string' ? url.trim() : '');
  throw new Error(
    `Invalid Git remote URL "${trimmed}".\nExpected one of:\n  - Shorthand: <owner>/<repo> (expands to https://github.com/<owner>/<repo>.git)\n  - HTTPS:     https://github.com/<user>/<repo>.git\n  - SSH:       git@github.com:<user>/<repo>.git or ssh://user@host/path/repo.git\n  - Local:     existing local bare repository directory path`
  );
}

/** Validate a Git branch, tag, or ref name against option injection and invalid ref syntax. */
export function validateGitRefName(ref, label = 'Git ref') {
  const trimmed = typeof ref === 'string' ? ref.trim() : '';
  if (
    !trimmed
    || trimmed.startsWith('-')
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || trimmed.endsWith('.')
    || trimmed.endsWith('.lock')
    || trimmed === '@'
    || trimmed.includes('..')
    || trimmed.includes('@{')
    || trimmed.includes('\\')
    || /[\u0000-\u001f\u007f\s]/u.test(trimmed)
    || /[~^:?*\[]/u.test(trimmed)
  ) {
    throw new Error(`Invalid ${label} "${trimmed}".`);
  }
  return trimmed;
}

/** Validate a Git remote alias (e.g. `origin`). */
export function validateGitRemoteName(remote) {
  const trimmed = typeof remote === 'string' ? remote.trim() : '';
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u.test(trimmed)
    || trimmed.includes('..')
    || trimmed.endsWith('.lock')
    || trimmed.endsWith('/')
  ) {
    throw new Error(`Invalid Git remote name "${trimmed}".`);
  }
  return trimmed;
}

/** Redact embedded HTTP(S) basic-auth/token credentials and SSH/Git/FTP passwords from URLs and text. */
export function redactGitCredentials(text) {
  return String(text ?? '')
    .replace(/(https?:\/\/)([^/\s:@]*):([^/\s@]+)@/giu, '$1$2:***@')
    .replace(/(https?:\/\/)([^/\s:@]+)@/giu, '$1***@')
    .replace(/((?:ssh|git|ftps?):\/\/[^/\s:@]*):([^/\s@]+)@/giu, '$1:***@');
}

/** Strip embedded HTTP(S) credentials and SSH/Git/FTP passwords from a URL before persisting metadata to Git-tracked files. */
export function stripUrlCredentials(urlStr) {
  const raw = String(urlStr ?? '');
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      if (!parsed.username && !parsed.password) return raw;
      parsed.username = '';
      parsed.password = '';
      return parsed.toString();
    }
    if (parsed.protocol === 'ssh:' || parsed.protocol === 'git:' || parsed.protocol === 'ftp:' || parsed.protocol === 'ftps:') {
      if (!parsed.password) return raw;
      parsed.password = '';
      return parsed.toString();
    }
    return raw;
  } catch {
    return raw;
  }
}

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const GIT_NETWORK_SUBCOMMANDS = new Set(['clone', 'fetch', 'pull', 'push', 'ls-remote']);

const SUBCOMMAND_VALUE_FLAGS = {
  clone: new Set([
    '-b', '--branch', '-o', '--origin', '-u', '--upload-pack',
    '--reference', '--reference-if-able', '--depth', '--shallow-since',
    '--shallow-exclude', '--separate-git-dir', '-c', '--config',
    '--template', '-j', '--jobs', '--filter', '--server-option', '--bundle-uri',
  ]),
  'ls-remote': new Set(['--upload-pack', '--exec', '-o', '--server-option', '--sort']),
  fetch: new Set([
    '--depth', '--deepen', '--shallow-since', '--shallow-exclude',
    '--refmap', '-j', '--jobs', '--upload-pack', '-o', '--server-option',
    '--negotiation-tip', '--filter', '--recurse-submodules-default',
  ]),
  pull: new Set([
    '-s', '--strategy', '-X', '--strategy-option', '--depth', '--deepen',
    '--shallow-since', '--shallow-exclude', '--upload-pack', '-o',
    '--server-option', '--cleanup',
  ]),
  push: new Set([
    '--repo', '--receive-pack', '--exec', '-o', '--push-option',
    '--signed', '--force-with-lease', '--force-if-includes',
  ]),
};

/** Resolve the git executable, supporting `AGEAR_GIT_BIN` for deterministic testing. */
export function resolveGitBin(env = process.env) {
  return env.AGEAR_GIT_BIN || 'git';
}

/** Resolve the GitHub CLI executable (`AGEAR_GH_BIN` > `GH_BIN` > `gh`). */
export function resolveGhBin(env = process.env) {
  return env.AGEAR_GH_BIN || env.GH_BIN || 'gh';
}

/** Return true when `url` is an HTTPS `github.com` remote without an embedded password. */
export function isHttpsGitHubUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!/^https:\/\//iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:'
      && parsed.hostname.toLowerCase() === 'github.com'
      && (!parsed.port || parsed.port === '443')
      && !parsed.password
    );
  } catch {
    return false;
  }
}

/** Extract `owner/repo` from a GitHub HTTPS or SSH remote URL, or null for non-GitHub remotes. */
export function extractGitHubOwnerRepo(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null;
  const cleaned = stripUrlCredentials(remoteUrl.trim());
  const httpsMatch = cleaned.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu);
  if (httpsMatch) return `${httpsMatch[1]}/${httpsMatch[2]}`;
  const sshProtoMatch = cleaned.match(/^ssh:\/\/git@github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu);
  if (sshProtoMatch) return `${sshProtoMatch[1]}/${sshProtoMatch[2]}`;
  const scpMatch = cleaned.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/iu);
  if (scpMatch) return `${scpMatch[1]}/${scpMatch[2]}`;
  return null;
}

/** Format a Git `credential.helper` value invoking `<gh> auth git-credential`, quoting paths when needed. */
export function formatGhCredentialHelper(ghBin = resolveGhBin(), { platform = process.platform } = {}) {
  const normalized = platform === 'win32' ? String(ghBin).replaceAll('\\', '/') : String(ghBin);
  if (/^[A-Za-z0-9_./-]+$/u.test(normalized)) {
    return `!${normalized} auth git-credential`;
  }
  const quoted = `'${normalized.replaceAll("'", "'\\''")}'`;
  return `!${quoted} auth git-credential`;
}

function buildGhAuthEnv(env = process.env) {
  return {
    ...env,
    GH_PROMPT_DISABLED: env.GH_PROMPT_DISABLED ?? '1',
  };
}

/** Check whether `gh` is installed and has an active authenticated session. */
export function isGhAuthenticated({ ghBin, env = process.env } = {}) {
  const childEnv = buildGhAuthEnv(env);
  const bin = ghBin || resolveGhBin(env);
  const spec = prepareCommandSpawn(bin, ['auth', 'status'], { env: childEnv });
  const res = spawnSync(spec.command, spec.args, {
    input: '',
    encoding: 'utf8',
    timeout: 10_000,
    env: childEnv,
    ...spec.options,
  });
  return !res.error && res.status === 0;
}

/** Check whether the `gh` CLI executable is installed (regardless of auth status). */
export function isGhInstalled({ ghBin, env = process.env } = {}) {
  const childEnv = buildGhAuthEnv(env);
  const bin = ghBin || resolveGhBin(env);
  const spec = prepareCommandSpawn(bin, ['--version'], { env: childEnv });
  const res = spawnSync(spec.command, spec.args, {
    input: '',
    encoding: 'utf8',
    timeout: 5_000,
    env: childEnv,
    ...spec.options,
  });
  return !res.error && res.status === 0;
}

/** Run interactive `gh auth login` (HTTPS web flow) inherited on the user's TTY. Returns true on exit 0. */
export function runGhAuthLogin({ ghBin, env = process.env } = {}) {
  const childEnv = { ...process.env, ...env };
  const bin = ghBin || resolveGhBin(env);
  const spec = prepareCommandSpawn(bin, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'], { env: childEnv });
  const res = spawnSync(spec.command, spec.args, {
    stdio: 'inherit',
    env: childEnv,
    ...spec.options,
  });
  return !res.error && res.status === 0;
}

/** Non-blocking check whether `gh` is installed and has an active authenticated session. */
export function isGhAuthenticatedAsync({ ghBin, env = process.env } = {}) {
  const childEnv = buildGhAuthEnv(env);
  const bin = ghBin || resolveGhBin(env);
  return new Promise(resolve => {
    let settled = false;
    let killTimer = null;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      resolve(ok);
    };

    let child;
    try {
      const spec = prepareCommandSpawn(bin, ['auth', 'status'], { env: childEnv });
      child = spawn(spec.command, spec.args, {
        stdio: 'ignore',
        env: childEnv,
        ...spec.options,
      });
    } catch {
      finish(false);
      return;
    }

    const timeoutTimer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 250);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      finish(false);
    }, 10_000);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

    child.once('error', () => finish(false));
    child.once('close', code => finish(code === 0));
  });
}

function parseGitCommand(args) {
  let hasCredentialHelper = false;
  let cwdOverride = null;
  let i = 0;

  while (i < args.length) {
    const arg = args[i];
    if (arg === '--') {
      i += 1;
      break;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      const val = args[i + 1];
      if (arg === '-c' && typeof val === 'string' && /^credential(?:\.[^=]+)?\.helper=/iu.test(val)) {
        hasCredentialHelper = true;
      }
      if (arg === '-C' && typeof val === 'string') {
        cwdOverride = val;
      }
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      if (arg.startsWith('-c') && /^credential(?:\.[^=]+)?\.helper=/iu.test(arg.slice(2))) {
        hasCredentialHelper = true;
      } else if (arg.startsWith('-C') && arg.length > 2) {
        cwdOverride = arg.slice(2);
      }
      i += 1;
      continue;
    }
    break;
  }

  const subcommand = args[i] ?? null;
  const subArgs = subcommand ? args.slice(i + 1) : [];
  return { subcommand, subArgs, hasCredentialHelper, cwdOverride };
}

function extractSubcommandPositionals(subcommand, subArgs) {
  const valueFlags = SUBCOMMAND_VALUE_FLAGS[subcommand] ?? new Set();
  const positionals = [];
  let repoOverride = null;
  let endOfFlags = false;

  for (let i = 0; i < subArgs.length; i++) {
    const arg = subArgs[i];
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (subcommand === 'push' && arg.startsWith('--repo=')) {
        repoOverride = arg.slice('--repo='.length);
      } else if (valueFlags.has(arg) && i + 1 < subArgs.length) {
        if (subcommand === 'push' && arg === '--repo') {
          repoOverride = subArgs[i + 1];
        }
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, repoOverride };
}

export function looksLikeExplicitTarget(value) {
  if (
    typeof value !== 'string'
    || !value
    || value.startsWith('-')
    || /^ext::/iu.test(value)
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    return false;
  }
  return (
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(value)
    || /^[A-Za-z0-9_][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*:/u.test(value)
    || isExplicitLocalPath(value)
  );
}

const GIT_AUTH_REMEDIATION_HINT = 'Run `gh auth login` (for HTTPS) or configure an SSH key.';

const EXPLICIT_AUTH_ERROR_PATTERNS = [
  /Authentication failed/i,
  /could not read Username/i,
  /could not read Password/i,
  /terminal prompts disabled/i,
  /Permission denied\s*\([^)]*publickey/i,
  /Invalid username or (?:password|token)/i,
  /Password authentication is not supported/i,
  /returned error:\s*(?:401|403)\b/i,
  /Write access to repository not granted/i,
  /Logon failed/i,
];

const CONTEXTUAL_AUTH_ERROR_PATTERNS = [
  /Repository not found/i,
  /Could not read from remote repository/i,
  /Please make sure you have the correct access rights/i,
  /Permission denied/i,
];

function isRemoteTransportUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  return (
    /^https?:\/\//iu.test(trimmed)
    || /^ssh:\/\//iu.test(trimmed)
    || /^git:\/\//iu.test(trimmed)
    || /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/u.test(trimmed)
  );
}

const NON_AUTH_ERROR_PATTERNS = [
  /does not appear to be a git repository/i,
  /Could not resolve host/i,
  /Failed to connect/i,
  /Connection refused/i,
  /Connection timed out/i,
  /Connection closed/i,
  /Operation timed out/i,
  /Network is unreachable/i,
  /SSL certificate problem/i,
];

/** Return true when a failed Git network stderr/stdout indicates an authentication or permission failure. */
export function isGitAuthError(detail, targetUrl = null) {
  if (!detail) return false;
  if (NON_AUTH_ERROR_PATTERNS.some(re => re.test(detail))) return false;
  if (EXPLICIT_AUTH_ERROR_PATTERNS.some(re => re.test(detail))) {
    return true;
  }
  const hasRemoteContext = (
    isRemoteTransportUrl(targetUrl)
    || /(?:https?|ssh):\/\/|git@|remote:\s*Repository not found|ERROR:\s*Repository not found/iu.test(detail)
  );
  return hasRemoteContext && CONTEXTUAL_AUTH_ERROR_PATTERNS.some(re => re.test(detail));
}

export function buildGitChildEnv(env) {
  return {
    ...process.env,
    ...env,
    GIT_TERMINAL_PROMPT: env?.GIT_TERMINAL_PROMPT ?? process.env.GIT_TERMINAL_PROMPT ?? '0',
    GCM_INTERACTIVE: env?.GCM_INTERACTIVE ?? process.env.GCM_INTERACTIVE ?? 'never',
  };
}

export function analyzeNetworkCommand(args, { cwd }) {
  const { subcommand, subArgs, hasCredentialHelper, cwdOverride } = parseGitCommand(args);
  if (!subcommand || !GIT_NETWORK_SUBCOMMANDS.has(subcommand)) {
    return { isNetwork: false, hasCredentialHelper, targetUrl: null, remoteLookup: null };
  }

  const { positionals, repoOverride } = extractSubcommandPositionals(subcommand, subArgs);
  const first = repoOverride ?? positionals[0] ?? null;
  const effectiveCwd = cwdOverride || cwd;

  if (subcommand === 'clone' || (first && looksLikeExplicitTarget(first)) || !effectiveCwd) {
    return { isNetwork: true, hasCredentialHelper, targetUrl: first, remoteLookup: null };
  }

  return {
    isNetwork: true,
    hasCredentialHelper,
    targetUrl: null,
    remoteLookup: { dir: effectiveCwd, remote: first || 'origin' },
  };
}

function prepareGitContext(args, { cwd, env }) {
  const childEnv = buildGitChildEnv(env);
  return {
    childEnv,
    gitBin: resolveGitBin(childEnv),
    ghBin: resolveGhBin(childEnv),
    network: analyzeNetworkCommand(args, { cwd }),
  };
}

function needsGhCredentialHelper(network, targetUrl) {
  return network.isNetwork && !network.hasCredentialHelper && isHttpsGitHubUrl(targetUrl);
}

function applyGhCredentialArgs(args, { network, targetUrl, ghBin, authed }) {
  if (needsGhCredentialHelper(network, targetUrl) && authed) {
    return ['-c', `credential.helper=${formatGhCredentialHelper(ghBin)}`, ...args];
  }
  return args;
}

function formatGitProcessError(error, args, timeout) {
  const safeArgs = redactGitCredentials(args.join(' '));
  if (error?.code === 'ETIMEDOUT') {
    return Object.assign(
      new Error(`git ${safeArgs} timed out after ${timeout}ms (ETIMEDOUT)`),
      { code: 'ETIMEDOUT' }
    );
  }
  if (error?.code === 'ENOENT') {
    return new AgearError(
      `git failed to start (git is required on PATH): ${redactGitCredentials(error?.message ?? String(error))}`,
      { exitCode: EXIT_CODES.ERROR, code: 'GIT_NOT_INSTALLED' },
    );
  }
  return new Error(`git failed to start: ${redactGitCredentials(error?.message ?? String(error))}`);
}

function finalizeGitResult({ args, status, stdout, stderr, allowFailure, isNetwork, targetUrl }) {
  if (!allowFailure && status !== 0) {
    const combined = `${stderr ?? ''}\n${stdout ?? ''}`.trim();
    const detail = redactGitCredentials((stderr || stdout || '').trim());
    const safeArgs = redactGitCredentials(args.join(' '));
    const hint = isNetwork && isGitAuthError(combined, targetUrl)
      ? `\nHint: ${GIT_AUTH_REMEDIATION_HINT}`
      : '';
    const err = new Error(`git ${safeArgs} failed (exit ${status})${detail ? `: ${detail}` : ''}${hint}`);
    err.stderr = redactGitCredentials(stderr ?? '');
    err.stdout = redactGitCredentials(stdout ?? '');
    err.exitStatus = status;
    err.targetUrl = targetUrl ? redactGitCredentials(targetUrl) : null;
    throw err;
  }
  return {
    status,
    stdout: stdout ?? '',
    stderr: stderr ?? '',
  };
}

export function runGit(args, { cwd, allowFailure = false, input, timeout = 60_000, env, checkGhAuth, targetUrl: providedTargetUrl } = {}) {
  const { childEnv, gitBin, ghBin, network } = prepareGitContext(args, { cwd, env });
  const { subcommand, cwdOverride } = parseGitCommand(args);
  const targetUrl = providedTargetUrl !== undefined
    ? providedTargetUrl
    : (network.remoteLookup
      ? getRemoteUrl(network.remoteLookup.dir, network.remoteLookup.remote, { env: childEnv })
      : network.targetUrl);

  const authed = needsGhCredentialHelper(network, targetUrl)
    ? (typeof checkGhAuth === 'function'
      ? Boolean(checkGhAuth({ ghBin, env: childEnv, targetUrl }))
      : isGhAuthenticated({ ghBin, env: childEnv }))
    : false;
  const effectiveArgs = applyGhCredentialArgs(args, { network, targetUrl, ghBin, authed });

  const spec = prepareCommandSpawn(gitBin, effectiveArgs, { env: childEnv });
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
    ...spec.options,
  });
  if (subcommand && GIT_MUTATING_SUBCOMMANDS.has(subcommand)) {
    invalidateGitCache(cwdOverride || cwd || null);
  }
  if (result.error) {
    throw formatGitProcessError(result.error, args, timeout);
  }
  return finalizeGitResult({
    args,
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    allowFailure,
    isNetwork: network.isNetwork,
    targetUrl,
  });
}

/** Run git asynchronously via `spawn` without blocking the Node event loop. */
export async function runGitAsync(args, { cwd, allowFailure = false, input, timeout = 60_000, env, checkGhAuth, targetUrl: providedTargetUrl } = {}) {
  const { childEnv, gitBin, ghBin, network } = prepareGitContext(args, { cwd, env });
  const { subcommand, cwdOverride } = parseGitCommand(args);
  const targetUrl = providedTargetUrl !== undefined
    ? providedTargetUrl
    : (network.remoteLookup
      ? await getRemoteUrlAsync(network.remoteLookup.dir, network.remoteLookup.remote, { env: childEnv })
      : network.targetUrl);

  const authed = needsGhCredentialHelper(network, targetUrl)
    ? (typeof checkGhAuth === 'function'
      ? Boolean(await checkGhAuth({ ghBin, env: childEnv, targetUrl }))
      : await isGhAuthenticatedAsync({ ghBin, env: childEnv }))
    : false;
  const effectiveArgs = applyGhCredentialArgs(args, { network, targetUrl, ghBin, authed });

  return await new Promise((resolvePromise, reject) => {
    let settled = false;
    let timedOut = false;
    let timeoutTimer = null;
    let killTimer = null;
    const stdoutChunks = [];
    const stderrChunks = [];

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
    };

    const spec = prepareCommandSpawn(gitBin, effectiveArgs, { env: childEnv });
    const child = spawn(spec.command, spec.args, {
      cwd,
      env: childEnv,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...spec.options,
    });

    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));

    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }

    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 250);
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }, timeout);
      if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
    }

    child.once('error', error => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (subcommand && GIT_MUTATING_SUBCOMMANDS.has(subcommand)) {
        invalidateGitCache(cwdOverride || cwd || null);
      }
      reject(formatGitProcessError(error, args, timeout));
    });

    child.once('exit', () => {
      if (!timedOut || settled) return;
      settled = true;
      cleanupTimers();
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (subcommand && GIT_MUTATING_SUBCOMMANDS.has(subcommand)) {
        invalidateGitCache(cwdOverride || cwd || null);
      }
      reject(formatGitProcessError({ code: 'ETIMEDOUT' }, args, timeout));
    });

    child.once('close', status => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (subcommand && GIT_MUTATING_SUBCOMMANDS.has(subcommand)) {
        invalidateGitCache(cwdOverride || cwd || null);
      }
      if (timedOut) {
        reject(formatGitProcessError({ code: 'ETIMEDOUT' }, args, timeout));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      try {
        resolvePromise(finalizeGitResult({
          args,
          status,
          stdout,
          stderr,
          allowFailure,
          isNetwork: network.isNetwork,
          targetUrl,
        }));
      } catch (error) {
        reject(error);
      }
    });
  });
}

/** Return the installed `git --version` string (memoized per executable + PATH), or null if unavailable. */
export function getGitVersion(env = process.env) {
  const childEnv = buildGitChildEnv(env);
  const gitBin = resolveGitBin(childEnv);
  const pathKey = childEnv.PATH ?? childEnv.Path ?? childEnv.path ?? '';
  const key = `${gitBin}\0${pathKey}`;
  if (gitVersionCache.has(key)) {
    return gitVersionCache.get(key);
  }
  let version = null;
  try {
    const spec = prepareCommandSpawn(gitBin, ['--version'], { env: childEnv });
    const res = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: childEnv,
      ...spec.options,
    });
    if (!res.error && res.status === 0) {
      version = (res.stdout || '').trim() || 'installed on PATH';
    }
  } catch {
    version = null;
  }
  gitVersionCache.set(key, version);
  return version;
}

export function checkGitInstalled(env = process.env) {
  return getGitVersion(env) !== null;
}

export function isGitRepo(dir, { env } = {}) {
  if (!existsSync(dir)) return false;
  const store = getActiveGitCache();
  const key = store ? cacheDirKey(dir, env) : null;
  if (store && store.isGitRepo.has(key)) {
    return store.isGitRepo.get(key);
  }
  const res = runGit(['rev-parse', '--is-inside-work-tree'], { cwd: dir, allowFailure: true, env });
  const ok = res.status === 0 && res.stdout.trim() === 'true';
  if (store) store.isGitRepo.set(key, ok);
  return ok;
}

export function initRepo(dir, branch = 'main') {
  const validBranch = validateGitRefName(branch, 'Git branch');
  runGit(['init', '-b', validBranch, '--', dir]);
}

export function cloneRepo(url, dir, opts = {}) {
  const normalized = validateGitRemoteUrl(url);
  const { branch, ...runOpts } = opts;
  const validBranch = branch ? validateGitRefName(branch, 'Git branch') : null;
  runGit(['clone', '--', normalized, dir], { timeout: 120_000, ...runOpts });
  if (validBranch) {
    if (!hasHead(dir)) {
      runGit(['symbolic-ref', 'HEAD', `refs/heads/${validBranch}`], { cwd: dir, allowFailure: true, env: runOpts.env });
    } else if (currentBranch(dir) !== validBranch) {
      const hasOriginBranch = runGit(
        ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${validBranch}`],
        { cwd: dir, allowFailure: true, env: runOpts.env },
      ).status === 0;
      if (hasOriginBranch) {
        runGit(['checkout', '-B', validBranch, '--track', `origin/${validBranch}`], { cwd: dir, env: runOpts.env });
      } else {
        runGit(['checkout', '-b', validBranch], { cwd: dir, env: runOpts.env });
      }
    }
  }
}

export function getRemoteUrl(dir, remote = 'origin', { env } = {}) {
  const validRemote = validateGitRemoteName(remote);
  const store = getActiveGitCache();
  const key = store ? `${cacheDirKey(dir, env)}\0${validRemote}` : null;
  if (store && store.remoteUrl.has(key)) {
    return store.remoteUrl.get(key);
  }
  const res = runGit(['remote', 'get-url', '--', validRemote], { cwd: dir, allowFailure: true, env });
  const url = res.status === 0 ? res.stdout.trim() : null;
  if (store) store.remoteUrl.set(key, url);
  return url;
}

export async function getRemoteUrlAsync(dir, remote = 'origin', { env } = {}) {
  const validRemote = validateGitRemoteName(remote);
  const store = getActiveGitCache();
  const key = store ? `${cacheDirKey(dir, env)}\0${validRemote}` : null;
  if (store && store.remoteUrl.has(key)) {
    return store.remoteUrl.get(key);
  }
  const res = await runGitAsync(['remote', 'get-url', '--', validRemote], { cwd: dir, allowFailure: true, env });
  const url = res.status === 0 ? res.stdout.trim() : null;
  if (store) store.remoteUrl.set(key, url);
  return url;
}

export function setRemoteUrl(dir, remote, url) {
  const validRemote = validateGitRemoteName(remote);
  const normalized = validateGitRemoteUrl(url);
  if (getRemoteUrl(dir, validRemote) !== null) {
    runGit(['remote', 'set-url', '--', validRemote, normalized], { cwd: dir });
  } else {
    runGit(['remote', 'add', '--', validRemote, normalized], { cwd: dir });
  }
}

export function ensureGitIdentity(dir) {
  const name = runGit(['config', 'user.name'], { cwd: dir, allowFailure: true }).stdout.trim();
  const email = runGit(['config', 'user.email'], { cwd: dir, allowFailure: true }).stdout.trim();
  if (!name) runGit(['config', 'user.name', 'agear'], { cwd: dir });
  if (!email) runGit(['config', 'user.email', 'agear@local'], { cwd: dir });
}

export function currentBranch(dir, { env } = {}) {
  const store = getActiveGitCache();
  const key = store ? cacheDirKey(dir, env) : null;
  if (store && store.currentBranch.has(key)) {
    return store.currentBranch.get(key);
  }
  const res = runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: dir, allowFailure: true, env });
  let branch;
  if (res.status === 0 && res.stdout.trim()) {
    branch = res.stdout.trim();
  } else {
    const rev = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, allowFailure: true, env });
    branch = rev.status === 0 ? rev.stdout.trim() : 'main';
  }
  if (store) store.currentBranch.set(key, branch);
  return branch;
}

export function hasHead(dir, { env } = {}) {
  const store = getActiveGitCache();
  const key = store ? cacheDirKey(dir, env) : null;
  if (store && store.hasHead.has(key)) {
    return store.hasHead.get(key);
  }
  const ok = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: dir, allowFailure: true, env }).status === 0;
  if (store) store.hasHead.set(key, ok);
  return ok;
}

/** Return `{ sha, subject }` for HEAD, or null if HEAD does not exist. */
export function getHeadCommitSummary(dir, { env } = {}) {
  const res = runGit(['log', '-1', '--format=%h%x09%s'], { cwd: dir, allowFailure: true, env });
  if (res.status !== 0 || !res.stdout.trim()) return null;
  const line = res.stdout.trim();
  const tabIdx = line.indexOf('\t');
  if (tabIdx === -1) return { sha: line, subject: '' };
  return { sha: line.slice(0, tabIdx), subject: line.slice(tabIdx + 1) };
}

export function statusPorcelain(dir) {
  const res = runGit(['status', '--porcelain=v1', '-z', '-uall'], { cwd: dir });
  const tokens = res.stdout.split('\0').filter(Boolean);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const unmerged = [];

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    // In -z mode, rename/copy entries have an extra NUL-separated original path token.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;

    if (x === '?' && y === '?') {
      untracked.push(file);
    } else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      unmerged.push(file);
    } else {
      if (x !== ' ') staged.push({ code: x, path: file });
      if (y !== ' ') unstaged.push({ code: y, path: file });
    }
  }
  return { staged, unstaged, untracked, unmerged };
}

export function dirtyPaths(dir) {
  const st = statusPorcelain(dir);
  return [...new Set([
    ...st.staged.map(e => e.path),
    ...st.unstaged.map(e => e.path),
    ...st.untracked,
    ...st.unmerged,
  ])].sort();
}

/**
 * Memoize `gh auth status` checks for the lifetime of a single CLI command pass.
 * Preserves explicit caller-supplied `checkGhAuth` functions or `false` verbatim.
 */
export function createMemoizedGhAuthCheck({ checkGhAuth, env } = {}) {
  if (checkGhAuth !== undefined) return checkGhAuth;
  const cache = new Map();
  return async ({ ghBin, env: callEnv }) => {
    const bin = ghBin || resolveGhBin(callEnv ?? env);
    if (!cache.has(bin)) {
      cache.set(bin, isGhAuthenticatedAsync({ ghBin: bin, env: callEnv ?? env }));
    }
    return cache.get(bin);
  };
}

export function fetchRemote(dir, remote = 'origin', opts = {}) {
  const validRemote = validateGitRemoteName(remote);
  return runGit(['fetch', '--prune', validRemote], { cwd: dir, timeout: 120_000, ...opts });
}

export async function fetchRemoteAsync(dir, remote = 'origin', opts = {}) {
  const validRemote = validateGitRemoteName(remote);
  return runGitAsync(['fetch', '--prune', validRemote], { cwd: dir, timeout: 120_000, ...opts });
}

export function remoteRefExists(dir, remote, branch) {
  return runGit(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}`], { cwd: dir, allowFailure: true }).status === 0;
}

export function aheadBehind(dir, remote = 'origin', branch = 'main') {
  const res = runGit(['rev-list', '--left-right', '--count', `HEAD...refs/remotes/${remote}/${branch}`], {
    cwd: dir,
    allowFailure: true,
  });
  if (res.status !== 0) {
    return { ahead: 0, behind: 0, hasRemoteBranch: false };
  }
  const [ahead, behind] = res.stdout.trim().split(/\s+/u).map(Number);
  return { ahead: ahead || 0, behind: behind || 0, hasRemoteBranch: true };
}

export function changedFilesBetween(dir, fromRef, toRef) {
  const res = runGit(['diff', '--name-status', fromRef, toRef], { cwd: dir, allowFailure: true });
  if (res.status !== 0) return [];
  return res.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [status, ...parts] = line.split('\t');
      return { status, path: parts.at(-1) };
    });
}

export function stageAll(dir) {
  runGit(['add', '-A'], { cwd: dir });
}

export function stageFiles(dir, files) {
  if (!files.length) return;
  runGit(['add', '--', ...files], { cwd: dir });
}

export function commit(dir, message) {
  ensureGitIdentity(dir);
  runGit(['commit', '-m', message], { cwd: dir });
}

export function mergeInProgress(dir) {
  return existsSync(join(dir, '.git', 'MERGE_HEAD'));
}

export function conflictFiles(dir) {
  const res = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: dir });
  return res.stdout.split('\n').map(s => s.trim()).filter(Boolean).sort();
}

export function mergeRef(dir, ref) {
  const validRef = validateGitRefName(ref, 'Git ref');
  ensureGitIdentity(dir);
  const res = runGit(['merge', '--no-edit', validRef], { cwd: dir, allowFailure: true });
  const output = `${res.stdout}\n${res.stderr}`.trim();
  if (res.status === 0) {
    const upToDate = /Already up to date/i.test(output);
    const fastForward = /Fast-forward/i.test(output);
    return { ok: true, upToDate, fastForward, conflicts: [], output };
  }
  const conflicts = conflictFiles(dir);
  if (conflicts.length > 0) {
    return { ok: false, upToDate: false, fastForward: false, conflicts, output };
  }
  throw new Error(`git merge ${validRef} failed: ${redactGitCredentials(output)}`);
}

export async function mergeRefAsync(dir, ref, opts = {}) {
  const validRef = validateGitRefName(ref, 'Git ref');
  ensureGitIdentity(dir);
  let res = await runGitAsync(['merge', '--no-edit', validRef], { cwd: dir, allowFailure: true, ...opts });
  let output = `${res.stdout}\n${res.stderr}`.trim();

  // P0-1: Detect unrelated histories and retry with --allow-unrelated-histories
  if (res.status !== 0 && /refusing to merge unrelated histories/i.test(output)) {
    res = await runGitAsync(['merge', '--no-edit', '--allow-unrelated-histories', validRef], { cwd: dir, allowFailure: true, ...opts });
    output = `${res.stdout}\n${res.stderr}`.trim();
  }

  if (res.status === 0) {
    const upToDate = /Already up to date/i.test(output);
    const fastForward = /Fast-forward/i.test(output);
    return { ok: true, upToDate, fastForward, conflicts: [], output };
  }
  const conflicts = conflictFiles(dir);
  if (conflicts.length > 0) {
    return { ok: false, upToDate: false, fastForward: false, conflicts, output };
  }
  throw new Error(`git merge ${validRef} failed: ${redactGitCredentials(output)}`);
}

export function mergeAbort(dir) {
  runGit(['merge', '--abort'], { cwd: dir });
}

export function mergeCommit(dir, message) {
  ensureGitIdentity(dir);
  runGit(['commit', '-m', message], { cwd: dir });
}

function readStage(dir, stage, file) {
  const res = runGit(['show', `:${stage}:${file}`], { cwd: dir, allowFailure: true });
  return res.status === 0 ? res.stdout : null;
}

export function readConflictStages(dir, file) {
  const full = join(dir, file);
  const working = existsSync(full) ? readFileSync(full, 'utf8') : null;
  return {
    file,
    base: readStage(dir, 1, file),
    ours: readStage(dir, 2, file),
    theirs: readStage(dir, 3, file),
    working,
  };
}

export function pushBranch(dir, remote = 'origin', branch = 'main', opts = {}) {
  const validRemote = validateGitRemoteName(remote);
  const validBranch = validateGitRefName(branch, 'Git branch');
  runGit(['push', '-u', validRemote, validBranch], { cwd: dir, timeout: 120_000, ...opts });
}

export async function pushBranchAsync(dir, remote = 'origin', branch = 'main', opts = {}) {
  const validRemote = validateGitRemoteName(remote);
  const validBranch = validateGitRefName(branch, 'Git branch');
  await runGitAsync(['push', '-u', validRemote, validBranch], { cwd: dir, timeout: 120_000, ...opts });
}

export function listTrackedFiles(dir) {
  if (!hasHead(dir)) return [];
  const res = runGit(['ls-files', '-z'], { cwd: dir });
  return res.stdout.split('\0').filter(Boolean);
}

export function listStagedPaths(dir) {
  const res = runGit(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { cwd: dir, allowFailure: true });
  if (res.status !== 0) return [];
  return res.stdout.split('\0').filter(Boolean);
}

export function listUnpushedPaths(dir, remote = 'origin', branch = 'main', { env } = {}) {
  if (!hasHead(dir)) return [];
  const validRemote = validateGitRemoteName(remote);
  const validBranch = validateGitRefName(branch, 'Git branch');
  const remoteRef = `${validRemote}/${validBranch}`;
  const hasRemote = runGit(
    ['show-ref', '--verify', '--quiet', `refs/remotes/${remoteRef}`],
    { cwd: dir, allowFailure: true, env },
  ).status === 0;
  if (!hasRemote) return listTrackedFiles(dir);
  const res = runGit(['diff', '--name-only', '-z', '--diff-filter=ACMR', `${remoteRef}..HEAD`], { cwd: dir, allowFailure: true, env });
  if (res.status !== 0) return [];
  return res.stdout.split('\0').filter(Boolean);
}

/** Read raw bytes of a Git object (e.g. `HEAD:path/to/file`), returning null if absent. */
export function readGitBlob(dir, spec, { env } = {}) {
  const childEnv = buildGitChildEnv(env);
  const gitBin = resolveGitBin(childEnv);
  const cmdSpec = prepareCommandSpawn(gitBin, ['show', spec], { env: childEnv });
  const res = spawnSync(cmdSpec.command, cmdSpec.args, {
    cwd: dir,
    encoding: null,
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
    ...cmdSpec.options,
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout;
}
