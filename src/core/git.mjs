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

export function runGit(args, { cwd, allowFailure = false, input, timeout = 60_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? '0',
    },
  });
  if (result.error) {
    throw new Error(`git failed to start: ${result.error.message}`);
  }
  if (!allowFailure && result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    throw new Error(`git ${args.join(' ')} failed (exit ${result.status})${detail ? `: ${detail}` : ''}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function checkGitInstalled() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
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

export function cloneRepo(url, dir) {
  validateGitRemoteUrl(url);
  runGit(['clone', url, dir], { timeout: 120_000 });
}

export function getRemoteUrl(dir, remote = 'origin') {
  const res = runGit(['remote', 'get-url', remote], { cwd: dir, allowFailure: true });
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
  if (!name) runGit(['config', 'user.name', 'agent-sync'], { cwd: dir });
  if (!email) runGit(['config', 'user.email', 'agent-sync@local'], { cwd: dir });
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

export function fetchRemote(dir, remote = 'origin') {
  return runGit(['fetch', '--prune', remote], { cwd: dir, timeout: 120_000 });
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

export function pushBranch(dir, remote = 'origin', branch = 'main') {
  runGit(['push', '-u', remote, branch], { cwd: dir, timeout: 120_000 });
}

export function listTrackedFiles(dir) {
  if (!hasHead(dir)) return [];
  const res = runGit(['ls-files', '-z'], { cwd: dir });
  return res.stdout.split('\0').filter(Boolean);
}
