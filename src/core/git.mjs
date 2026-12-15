import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REMOTE_URL_PATTERNS = [
  /^https?:\/\/[^\s/$.?#].[^\s]*$/iu,
  /^ssh:\/\/[^\s]+$/iu,
  /^git:\/\/[^\s]+$/iu,
  /^file:\/\/\/[^\s]+$/iu,
  /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s]+$/u,
];

export function validateGitRemoteUrl(url) {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed || /[\u0000-\u001f\u007f\s]/u.test(trimmed)) {
    throw new Error(
      `Invalid Git remote URL "${trimmed}".\nExpected one of:\n  - HTTPS: https://github.com/<user>/<repo>.git\n  - SSH:   git@github.com:<user>/<repo>.git or ssh://user@host/path/repo.git\n  - Local: existing local bare repository directory path`
    );
  }
  if (REMOTE_URL_PATTERNS.some(re => re.test(trimmed))) {
    return trimmed;
  }
  // Allow existing local repository paths (e.g. /path/to/remote.git or bare dirs)
  if ((trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) && existsSync(trimmed)) {
    return trimmed;
  }
  throw new Error(
    `Invalid Git remote URL "${trimmed}".\nExpected one of:\n  - HTTPS: https://github.com/<user>/<repo>.git\n  - SSH:   git@github.com:<user>/<repo>.git or ssh://user@host/path/repo.git\n  - Local: existing local bare repository directory path`
  );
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

/** Format a Git `credential.helper` value invoking `<gh> auth git-credential`, quoting paths when needed. */
export function formatGhCredentialHelper(ghBin = resolveGhBin()) {
  if (/^[A-Za-z0-9_./-]+$/u.test(ghBin)) {
    return `!${ghBin} auth git-credential`;
  }
  const quoted = `'${ghBin.replaceAll("'", "'\\''")}'`;
  return `!${quoted} auth git-credential`;
}

/** Check whether `gh` is installed and has an active authenticated session. */
export function isGhAuthenticated({ ghBin, env = process.env } = {}) {
  const bin = ghBin || resolveGhBin(env);
  const res = spawnSync(bin, ['auth', 'status'], {
    input: '',
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...env,
      GH_PROMPT_DISABLED: env.GH_PROMPT_DISABLED ?? '1',
    },
  });
  return !res.error && res.status === 0;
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

function looksLikeExplicitTarget(value) {
  return (
    typeof value === 'string'
    && (
      value.includes('://')
      || /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/u.test(value)
      || value.startsWith('/')
      || value.startsWith('./')
      || value.startsWith('../')
    )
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

function resolveNetworkTargetUrl(args, { cwd, env }) {
  const { subcommand, subArgs, hasCredentialHelper, cwdOverride } = parseGitCommand(args);
  if (!subcommand || !GIT_NETWORK_SUBCOMMANDS.has(subcommand)) {
    return { isNetwork: false, hasCredentialHelper, targetUrl: null };
  }

  const { positionals, repoOverride } = extractSubcommandPositionals(subcommand, subArgs);
  const first = repoOverride ?? positionals[0] ?? null;
  const effectiveCwd = cwdOverride || cwd;

  if (subcommand === 'clone') {
    return { isNetwork: true, hasCredentialHelper, targetUrl: first };
  }

  if (first && looksLikeExplicitTarget(first)) {
    return { isNetwork: true, hasCredentialHelper, targetUrl: first };
  }

  if (effectiveCwd) {
    const remoteName = first || 'origin';
    const remoteUrl = getRemoteUrl(effectiveCwd, remoteName, { env });
    return { isNetwork: true, hasCredentialHelper, targetUrl: remoteUrl };
  }

  return { isNetwork: true, hasCredentialHelper, targetUrl: first };
}

export function runGit(args, { cwd, allowFailure = false, input, timeout = 60_000, env, checkGhAuth } = {}) {
  const childEnv = {
    ...process.env,
    ...env,
    GIT_TERMINAL_PROMPT: env?.GIT_TERMINAL_PROMPT ?? process.env.GIT_TERMINAL_PROMPT ?? '0',
  };
  const gitBin = resolveGitBin(childEnv);
  const ghBin = resolveGhBin(childEnv);

  const { isNetwork, hasCredentialHelper, targetUrl } = resolveNetworkTargetUrl(args, { cwd, env: childEnv });
  let effectiveArgs = args;
  if (isNetwork && !hasCredentialHelper && isHttpsGitHubUrl(targetUrl)) {
    const authed = typeof checkGhAuth === 'function'
      ? Boolean(checkGhAuth({ ghBin, env: childEnv, targetUrl }))
      : isGhAuthenticated({ ghBin, env: childEnv });
    if (authed) {
      effectiveArgs = ['-c', `credential.helper=${formatGhCredentialHelper(ghBin)}`, ...args];
    }
  }

  const result = spawnSync(gitBin, effectiveArgs, {
    cwd,
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv,
  });
  if (result.error) {
    throw new Error(`git failed to start: ${result.error.message}`);
  }
  if (!allowFailure && result.status !== 0) {
    const combined = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
    const detail = (result.stderr || result.stdout || '').trim();
    const hint = isNetwork && isGitAuthError(combined, targetUrl)
      ? `\nHint: ${GIT_AUTH_REMEDIATION_HINT}`
      : '';
    throw new Error(`git ${args.join(' ')} failed (exit ${result.status})${detail ? `: ${detail}` : ''}${hint}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function checkGitInstalled(env = process.env) {
  try {
    execFileSync(resolveGitBin(env), ['--version'], { stdio: 'ignore', env });
    return true;
  } catch {
    return false;
  }
}

export function isGitRepo(dir) {
  if (!existsSync(dir)) return false;
  const res = runGit(['rev-parse', '--is-inside-work-tree'], { cwd: dir, allowFailure: true });
  return res.status === 0 && res.stdout.trim() === 'true';
}

export function initRepo(dir, branch = 'main') {
  runGit(['init', '-b', branch, dir]);
}

export function cloneRepo(url, dir, opts = {}) {
  validateGitRemoteUrl(url);
  runGit(['clone', url, dir], { timeout: 120_000, ...opts });
}

export function getRemoteUrl(dir, remote = 'origin', { env } = {}) {
  const res = runGit(['remote', 'get-url', remote], { cwd: dir, allowFailure: true, env });
  return res.status === 0 ? res.stdout.trim() : null;
}

export function setRemoteUrl(dir, remote, url) {
  validateGitRemoteUrl(url);
  if (getRemoteUrl(dir, remote) !== null) {
    runGit(['remote', 'set-url', remote, url], { cwd: dir });
  } else {
    runGit(['remote', 'add', remote, url], { cwd: dir });
  }
}

export function ensureGitIdentity(dir) {
  const name = runGit(['config', 'user.name'], { cwd: dir, allowFailure: true }).stdout.trim();
  const email = runGit(['config', 'user.email'], { cwd: dir, allowFailure: true }).stdout.trim();
  if (!name) runGit(['config', 'user.name', 'agear'], { cwd: dir });
  if (!email) runGit(['config', 'user.email', 'agear@local'], { cwd: dir });
}

export function currentBranch(dir) {
  const res = runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: dir, allowFailure: true });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  const rev = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, allowFailure: true });
  return rev.status === 0 ? rev.stdout.trim() : 'main';
}

export function hasHead(dir) {
  return runGit(['rev-parse', '--verify', 'HEAD'], { cwd: dir, allowFailure: true }).status === 0;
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

export function fetchRemote(dir, remote = 'origin', opts = {}) {
  return runGit(['fetch', '--prune', remote], { cwd: dir, timeout: 120_000, ...opts });
}

export function remoteRefExists(dir, remote, branch) {
  return runGit(['rev-parse', '--verify', `refs/remotes/${remote}/${branch}`], { cwd: dir, allowFailure: true }).status === 0;
}

export function aheadBehind(dir, remote = 'origin', branch = 'main') {
  if (!hasHead(dir) || !remoteRefExists(dir, remote, branch)) {
    return { ahead: 0, behind: 0, hasRemoteBranch: false };
  }
  const res = runGit(['rev-list', '--left-right', '--count', `HEAD...${remote}/${branch}`], { cwd: dir });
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
  ensureGitIdentity(dir);
  const res = runGit(['merge', '--no-edit', ref], { cwd: dir, allowFailure: true });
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
  throw new Error(`git merge ${ref} failed: ${output}`);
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
  runGit(['push', '-u', remote, branch], { cwd: dir, timeout: 120_000, ...opts });
}

export function listTrackedFiles(dir) {
  if (!hasHead(dir)) return [];
  const res = runGit(['ls-files', '-z'], { cwd: dir });
  return res.stdout.split('\0').filter(Boolean);
}
