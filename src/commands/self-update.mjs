import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '../core/errors.mjs';
import { prepareCommandSpawn, resolveBinPath } from '../core/exec.mjs';
import { runGitAsync, validateGitRefName, validateGitRemoteName } from '../core/git.mjs';
import { compareSemver, parseSemver } from '../core/semver.mjs';
import { callout, createProgress, icon, style } from '../core/ui.mjs';

const DEFAULT_INSTALL_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const VALID_NPM_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/u;

function readPackageMeta(rootDir) {
  const pkgPath = join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
}

export { compareSemver };

export function resolveNpmBinPath({ env = process.env, platform = process.platform } = {}) {
  const raw = (env && 'AGEAR_NPM_BIN' in env) ? (env.AGEAR_NPM_BIN || 'npm') : (process.env.AGEAR_NPM_BIN || 'npm');
  return resolveBinPath(raw, {
    env: env ?? process.env,
    platform,
    fallbackWinExt: raw === 'npm' ? '.cmd' : null,
  });
}

export function prepareNpmSpawn(args, { env = process.env, platform = process.platform } = {}) {
  const raw = (env && 'AGEAR_NPM_BIN' in env) ? (env.AGEAR_NPM_BIN || 'npm') : (process.env.AGEAR_NPM_BIN || 'npm');
  return prepareCommandSpawn(raw, args, {
    env: env ?? process.env,
    platform,
    fallbackWinExt: raw === 'npm' ? '.cmd' : null,
  });
}

function spawnNpmAsync(args, { cwd, env } = {}) {
  const effectiveEnv = env ?? process.env;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let child;
    try {
      const spawnSpec = prepareNpmSpawn(args, { env: effectiveEnv });
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env: effectiveEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...spawnSpec.options,
      });
    } catch (error) {
      rejectPromise(new Error(`npm failed to start: ${error.message}`));
      return;
    }
    child.stdout.on('data', c => stdoutChunks.push(c));
    child.stderr.on('data', c => stderrChunks.push(c));
    child.once('error', error => {
      if (settled) return;
      settled = true;
      rejectPromise(new Error(`npm failed to start: ${error.message}`));
    });
    child.once('close', status => {
      if (settled) return;
      settled = true;
      resolvePromise({
        status: status ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

function createRunner(opts) {
  if (typeof opts.runner === 'function') {
    return (cmd, args, spawnOpts = {}) => opts.runner(cmd, args, spawnOpts);
  }
  return async (cmd, args, spawnOpts = {}) => {
    if (cmd === 'git') {
      return runGitAsync(args, {
        cwd: spawnOpts.cwd,
        allowFailure: true,
        env: spawnOpts.env ?? opts.env,
        checkGhAuth: opts.checkGhAuth,
        timeout: 120_000,
      });
    }
    if (cmd === 'npm') {
      return spawnNpmAsync(args, {
        cwd: spawnOpts.cwd,
        env: spawnOpts.env ?? opts.env,
      });
    }
    throw new Error(`Unsupported self-update command: ${cmd}`);
  };
}

function formatCmdDetail(res) {
  return `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim() || `exit ${res.status}`;
}

function finishResult(payload, json) {
  if (json) {
    const { text: _text, ...data } = payload;
    const envelope = {
      schema_version: SCHEMA_VERSION,
      ok: true,
      code: 'OK',
      ...data,
    };
    return { ...envelope, text: JSON.stringify(envelope, null, 2) };
  }
  return payload;
}

async function selfUpdateNpm({ pkgName, currentVersion, check, json, invoke, env, progress }) {
  if (!VALID_NPM_PKG_RE.test(String(pkgName ?? ''))) {
    throw new Error(`Invalid package name "${pkgName}".`);
  }
  progress.update(`Checking npm registry for latest ${pkgName} version...`);
  const viewRes = await invoke('npm', ['view', pkgName, 'version'], { env });
  if (viewRes.status !== 0) {
    const detail = formatCmdDetail(viewRes);
    if (/E404|404 Not Found|is not in this registry/i.test(detail)) {
      throw new Error(
        `Package "${pkgName}" is not published on the active npm registry (E404). ` +
        'If running from a Git checkout, ensure `.git` is present or install from a local release tarball.'
      );
    }
    throw new Error(`Failed to query latest ${pkgName} version via \`npm view\`: ${detail}`);
  }

  const latestVersion = (viewRes.stdout ?? '').trim().replace(/^v/i, '');
  if (!parseSemver(latestVersion)) {
    throw new Error(`Unexpected version returned by \`npm view ${pkgName} version\`: "${latestVersion}"`);
  }

  const cmp = compareSemver(latestVersion, currentVersion);
  if (cmp <= 0) {
    const text = `${icon.ok()} ${style.green(`${pkgName} v${currentVersion} is already up to date.`)} ${style.dim(`(npm latest: v${latestVersion})`)}`;
    return finishResult({
      mode: 'npm',
      status: 'up-to-date',
      currentVersion,
      latestVersion,
      updateAvailable: false,
      updated: false,
      text,
    }, json);
  }

  if (check) {
    const text = [
      `${icon.info()} ${style.white(`Update available for ${pkgName}:`)} ${style.yellow(`v${currentVersion} → v${latestVersion}`)} ${style.dim('(npm package)')}`,
      '',
      callout('Next step', [
        `Run ${style.cmd('agear self-update')} to install v${latestVersion}.`,
      ], 'info'),
    ].join('\n');
    return finishResult({
      mode: 'npm',
      status: 'update-available',
      currentVersion,
      latestVersion,
      updateAvailable: true,
      updated: false,
      text,
    }, json);
  }

  progress.update(`Installing ${pkgName}@latest (v${currentVersion} → v${latestVersion})...`);
  const installRes = await invoke('npm', ['install', '-g', `${pkgName}@latest`], { env });
  if (installRes.status !== 0) {
    const detail = formatCmdDetail(installRes);
    const permHint = /EACCES|permission denied/i.test(detail)
      ? '\nHint: Check global npm prefix permissions or use a Node version manager (nvm/fnm/volta).'
      : '';
    throw new Error(`\`npm install -g ${pkgName}@latest\` failed (exit ${installRes.status}): ${detail}${permHint}`);
  }

  const text = `${icon.ok()} ${style.green(`Updated ${pkgName}: v${currentVersion} → v${latestVersion}`)}`;
  return finishResult({
    mode: 'npm',
    status: 'updated',
    currentVersion,
    latestVersion,
    updated: true,
    text,
  }, json);
}

async function selfUpdateGit({ installRoot, pkgName, currentVersion, check, json, invoke, env, progress }) {
  const headRes = await invoke('git', ['rev-parse', '--short', 'HEAD'], { cwd: installRoot, env });
  const oldSha = headRes.status === 0 ? headRes.stdout.trim() : null;
  const branchRes = await invoke('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: installRoot, env });
  const branch = branchRes.status === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

  const upstreamRes = await invoke('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], {
    cwd: installRoot,
    env,
  });
  let hasTracking = false;
  let upstream;
  let remoteName;
  if (upstreamRes.status === 0 && upstreamRes.stdout.trim()) {
    hasTracking = true;
    upstream = upstreamRes.stdout.trim();
    const cfgRemoteRes = branch
      ? await invoke('git', ['config', `branch.${branch}.remote`], { cwd: installRoot, env })
      : { status: 1, stdout: '' };
    remoteName = (cfgRemoteRes.status === 0 && cfgRemoteRes.stdout.trim())
      ? cfgRemoteRes.stdout.trim()
      : upstream.split('/')[0];
  } else {
    if (!branch) {
      throw new Error(`Git checkout at ${installRoot} is on a detached HEAD without an upstream branch.`);
    }
    remoteName = 'origin';
    upstream = `${remoteName}/${branch}`;
  }

  const validRemoteName = validateGitRemoteName(remoteName);

  const remoteUrlRes = await invoke('git', ['remote', 'get-url', validRemoteName], { cwd: installRoot, env });
  if (remoteUrlRes.status !== 0) {
    throw new Error(`No Git remote "${validRemoteName}" configured in checkout at ${installRoot}.`);
  }

  progress.update(`Fetching updates from ${validRemoteName} (${upstream})...`);
  const fetchRes = await invoke('git', ['fetch', '--prune', validRemoteName], { cwd: installRoot, env });
  if (fetchRes.status !== 0) {
    throw new Error(`Failed to fetch ${validRemoteName} in ${installRoot}: ${formatCmdDetail(fetchRes)}`);
  }

  const remoteShaRes = await invoke('git', ['rev-parse', '--short', upstream], { cwd: installRoot, env });
  if (remoteShaRes.status !== 0) {
    throw new Error(`Upstream ref "${upstream}" was not found after fetching ${remoteName}.`);
  }
  const remoteSha = remoteShaRes.stdout.trim();

  const behindRes = await invoke('git', ['rev-list', '--count', `HEAD..${upstream}`], { cwd: installRoot, env });
  const aheadRes = await invoke('git', ['rev-list', '--count', `${upstream}..HEAD`], { cwd: installRoot, env });
  const behind = Number((behindRes.stdout ?? '').trim()) || 0;
  const ahead = Number((aheadRes.stdout ?? '').trim()) || 0;

  if (behind === 0) {
    const aheadNote = ahead > 0 ? `, ${ahead} ahead` : '';
    const text = `${icon.ok()} ${style.green(`${pkgName} v${currentVersion} (git checkout) is already up to date.`)} ${style.dim(`(${oldSha ?? 'HEAD'} matches ${upstream}${aheadNote})`)}`;
    return finishResult({
      mode: 'git',
      status: 'up-to-date',
      currentVersion,
      latestVersion: currentVersion,
      oldSha,
      newSha: oldSha,
      ahead,
      behind: 0,
      upstream,
      updateAvailable: false,
      updated: false,
      text,
    }, json);
  }

  if (check) {
    const aheadPart = ahead > 0 ? `, ${ahead} ahead` : '';
    const text = [
      `${icon.info()} ${style.white(`Update available for ${pkgName} (git checkout):`)} ${style.yellow(`${behind} commit(s) behind ${upstream}${aheadPart}`)} ${style.dim(`(${oldSha} → ${remoteSha})`)}`,
      '',
      callout('Next step', [
        `Run ${style.cmd('agear self-update')} to pull fast-forward and reinstall.`,
      ], 'info'),
    ].join('\n');
    return finishResult({
      mode: 'git',
      status: 'update-available',
      currentVersion,
      oldSha,
      remoteSha,
      ahead,
      behind,
      upstream,
      updateAvailable: true,
      updated: false,
      text,
    }, json);
  }

  const statusRes = await invoke('git', ['status', '--porcelain'], { cwd: installRoot, env });
  if (statusRes.status !== 0) {
    throw new Error(`Failed to inspect git status in ${installRoot}: ${formatCmdDetail(statusRes)}`);
  }
  if ((statusRes.stdout ?? '').trim().length > 0) {
    throw new Error(
      `Cannot self-update: local Git checkout at ${installRoot} has uncommitted changes. Commit or stash them before running \`agear self-update\`.`
    );
  }
  if (ahead > 0) {
    throw new Error(
      `Cannot fast-forward ${installRoot}: local branch is ahead of ${upstream} by ${ahead} commit(s) and behind by ${behind}.`
    );
  }

  progress.update(`Pulling fast-forward updates from ${upstream}...`);
  const upstreamBranch = hasTracking && upstream.startsWith(`${validRemoteName}/`)
    ? upstream.slice(validRemoteName.length + 1)
    : branch;
  const validUpstreamBranch = upstreamBranch ? validateGitRefName(upstreamBranch, 'Git branch') : null;
  const pullArgs = validUpstreamBranch ? ['pull', '--ff-only', validRemoteName, validUpstreamBranch] : ['pull', '--ff-only'];
  const pullRes = await invoke('git', pullArgs, { cwd: installRoot, env });
  if (pullRes.status !== 0) {
    throw new Error(`Failed to fast-forward ${installRoot} from ${upstream}: ${formatCmdDetail(pullRes)}`);
  }

  const updatedMeta = readPackageMeta(installRoot);
  const newVersion = String(updatedMeta?.version ?? currentVersion).replace(/^v/i, '');
  const newShaRes = await invoke('git', ['rev-parse', '--short', 'HEAD'], { cwd: installRoot, env });
  const newSha = newShaRes.status === 0 ? newShaRes.stdout.trim() : remoteSha;

  progress.update(`Reinstalling global ${pkgName} from ${installRoot}...`);
  const npmRes = await invoke('npm', ['install', '-g', installRoot], { cwd: installRoot, env });
  if (npmRes.status !== 0) {
    throw new Error(`Pulled ${oldSha} → ${newSha}, but \`npm install -g ${installRoot}\` failed: ${formatCmdDetail(npmRes)}`);
  }

  const text = `${icon.ok()} ${style.green(`Updated ${pkgName} (git checkout): v${currentVersion} → v${newVersion}`)} ${style.dim(`(${oldSha} → ${newSha} from ${upstream})`)}`;
  return finishResult({
    mode: 'git',
    status: 'updated',
    currentVersion,
    latestVersion: newVersion,
    oldSha,
    newSha,
    behind,
    upstream,
    updated: true,
    text,
  }, json);
}

/**
 * Check or upgrade the running `agear` CLI (npm global package or local Git checkout).
 */
export async function runSelfUpdate(opts = {}) {
  const installRoot = resolve(opts.installRoot ?? DEFAULT_INSTALL_ROOT);
  const pkgMeta = readPackageMeta(installRoot) ?? readPackageMeta(DEFAULT_INSTALL_ROOT);
  const pkgName = pkgMeta?.name || '@salveandtango/agear';
  const currentVersion = String(opts.currentVersion ?? pkgMeta?.version ?? '0.0.0').replace(/^v/i, '');
  const isGitCheckout = existsSync(join(installRoot, '.git'));
  const check = Boolean(opts.check);
  const json = Boolean(opts.json);
  const env = opts.env;
  const invoke = createRunner(opts);
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({
    onUpdate: opts.onProgress,
    enabled: json ? false : undefined,
  });

  try {
    if (!isGitCheckout) {
      return await selfUpdateNpm({ pkgName, currentVersion, check, json, invoke, env, progress });
    }
    return await selfUpdateGit({ installRoot, pkgName, currentVersion, check, json, invoke, env, progress });
  } finally {
    if (ownsProgress) progress.stop();
  }
}
