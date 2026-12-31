import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expandHome, loadApplied, loadConfig, skillsTargetDir } from '../core/config.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { prepareCommandSpawn } from '../core/exec.mjs';
import {
  commit,
  currentBranch,
  fetchRemoteAsync,
  getRemoteUrl,
  hasHead,
  isGitAuthError,
  isGitRepo,
  pushBranchAsync,
  remoteRefExists,
  runGit,
  runGitAsync,
  stageAll,
} from '../core/git.mjs';
import {
  createSecretBlockError,
  directoryHash,
  IGNORED_DIR_NAMES,
  isValidId,
  isValidProjectName,
  scanMappedFilesForSecrets,
} from '../core/safety.mjs';
import {
  buildGhCreateRepoArgs,
  collectMappedFiles,
  computeShareCacheId,
  isValidShareName,
  listSkillIdsInDir,
  loadShares,
  normalizeShareRepoUrl,
  normalizeShareSource,
  parseGitHubOwnerRepo,
  renderShareReadme,
  saveShares,
  shareCacheDir,
  sharesFilePath,
} from '../core/shares.mjs';
import {
  listSkillsInSourceDir,
  readSourceManifest,
  removeDirWithRetry,
  sourceCacheDir,
  writeSourceManifest,
} from '../core/sources.mjs';
import { icon, style } from '../core/ui.mjs';
import { resolveProjectSkillTargets } from '../hosts/projects.mjs';

const execFileAsync = promisify(execFile);

const REMOTE_NOT_FOUND_RE = /(?:repository\s+['"][^'"]+['"]\s+not\s+found|remote:\s*repository\s+not\s+found|error:\s*repository\s+not\s+found|does\s+not\s+appear\s+to\s+be\s+a\s+git\s+repository)/iu;
const NETWORK_ERROR_RE = /(?:permission\s+denied|authentication\s+failed|could\s+not\s+resolve\s+host|timed\s+out|connection\s+refused|network\s+is\s+unreachable|403\s+forbidden|401\s+unauthorized)/iu;

export const SHARE_SUBCOMMAND_ALLOWED_FLAGS = Object.freeze({
  '': ['json'],
  create: ['project', 'skills', 'branch', 'createRepo', 'dryRun', 'json'],
  push: ['skills', 'all', 'createRepo', 'dryRun', 'json'],
  pull: ['dryRun', 'json'],
  list: ['json'],
  remove: ['dryRun', 'json'],
});

function isLocalFilesystemRepo(repoUrl) {
  const s = String(repoUrl ?? '').trim();
  if (!s) return false;
  if (s.startsWith('file://')) return true;
  if (s.startsWith('./') || s.startsWith('../') || s.startsWith('/') || s.startsWith('~/') || s === '~') return true;
  if (/^[A-Za-z]:[\\/]/u.test(s)) return true;
  return false;
}

function localRepoPathFromUrl(repoUrl) {
  const s = String(repoUrl ?? '').trim();
  if (s.startsWith('file://')) {
    try {
      let p = decodeURIComponent(new URL(s).pathname);
      if (process.platform === 'win32' && /^\/[A-Za-z]:/u.test(p)) p = p.slice(1);
      return resolve(p);
    } catch {
      return resolve(s.slice('file://'.length));
    }
  }
  return resolve(expandHome(s));
}

function assertShareSubcommandFlags(sub, usedOptions) {
  if (!Array.isArray(usedOptions) || !usedOptions.length) return;
  const allowed = SHARE_SUBCOMMAND_ALLOWED_FLAGS[sub];
  if (!allowed) return;
  for (const opt of usedOptions) {
    if (!opt?.key || opt.key === 'help') continue;
    if (!allowed.includes(opt.key)) {
      const label = sub ? `share ${sub}` : 'share';
      throw new AgearError(`Option ${opt.flag || `--${opt.key}`} is not supported for \`agear ${label}\`.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'UNSUPPORTED_OPTION',
      });
    }
  }
}

function copyTreeFiltered(src, dest) {
  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (p) => !IGNORED_DIR_NAMES.has(basename(p)),
  });
}

function parseCsvSkills(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    for (const part of String(item).split(',')) {
      const clean = part.trim();
      if (clean) out.push(clean);
    }
  }
  return [...new Set(out)].sort();
}

function findExternalProjectSource(cfg, projectName) {
  const sources = cfg?.sources;
  if (!sources || typeof sources !== 'object') return null;
  for (const src of Object.values(sources)) {
    if (src?.scope === 'project' && src.project === projectName) return src;
  }
  return null;
}

/**
 * Resolve all known project names (embedded personal repo projects, bound local projects,
 * and detached external project sources).
 */
export function listShareableProjects(cfg, { env } = {}) {
  const names = new Set();
  if (cfg?.repoPath && isGitRepo(cfg.repoPath, { env })) {
    const projectsDir = join(cfg.repoPath, 'projects');
    if (existsSync(projectsDir)) {
      for (const n of readdirSync(projectsDir).sort()) {
        if (isValidProjectName(n) && existsSync(join(projectsDir, n, 'skills'))) {
          names.add(n);
        }
      }
    }
  }
  for (const n of Object.keys(cfg?.projects ?? {})) {
    if (isValidProjectName(n)) names.add(n);
  }
  for (const src of Object.values(cfg?.sources ?? {})) {
    if (src?.scope === 'project' && src.project && isValidProjectName(src.project)) {
      names.add(src.project);
    }
  }
  return [...names].sort();
}

/**
 * Resolve candidate source directories for a share source (`global` or `project`).
 * Returns `{ primaryDir, localDirs }` where `localDirs` are local bound project skill dirs
 * whose unharvested edits/secrets must be merged and scanned before sharing.
 */
function resolveShareSourceDirs(cfg, source, { env } = {}) {
  if (source.kind === 'project') {
    const project = source.project;
    let primaryDir = null;
    if (cfg?.repoPath && isGitRepo(cfg.repoPath, { env })) {
      const embedded = join(cfg.repoPath, 'projects', project, 'skills');
      if (existsSync(embedded)) primaryDir = embedded;
    }
    const extSrc = findExternalProjectSource(cfg, project);
    if (!primaryDir && extSrc) {
      const extSkills = join(sourceCacheDir(extSrc.id), 'skills');
      if (existsSync(extSkills)) primaryDir = extSkills;
    }
    const localDirs = [];
    const boundDir = cfg?.projects?.[project] ?? extSrc?.projectDir ?? null;
    if (boundDir && existsSync(boundDir)) {
      const targets = resolveProjectSkillTargets(
        boundDir,
        cfg?.skillTargets,
        cfg?.projectSkillTargets?.[project] ?? null,
      );
      for (const t of targets) {
        if (existsSync(t)) localDirs.push(t);
      }
    }
    if (!primaryDir && localDirs.length > 0) {
      primaryDir = localDirs[0];
    }
    return { primaryDir, localDirs, boundDir, extSrc };
  }

  // Global source
  let primaryDir = null;
  if (cfg?.repoPath && isGitRepo(cfg.repoPath, { env })) {
    const repoSkills = join(cfg.repoPath, 'skills');
    if (existsSync(repoSkills)) primaryDir = repoSkills;
  }
  const fallback = skillsTargetDir();
  if (!primaryDir && existsSync(fallback)) {
    primaryDir = fallback;
  }
  return { primaryDir, localDirs: [], boundDir: null, extSrc: null };
}

/**
 * List available skill IDs for a given share source scope.
 */
export function listAvailableSkillsForShare(cfg, source, { env } = {}) {
  const { primaryDir, localDirs } = resolveShareSourceDirs(cfg, source, { env });
  const ids = new Set();
  if (primaryDir) {
    for (const id of listSkillIdsInDir(primaryDir)) ids.add(id);
  }
  for (const dir of localDirs) {
    for (const id of listSkillIdsInDir(dir)) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * Resolve each requested skill ID to its physical source directory plus any local bound dirs
 * that must be scanned/merged so unharvested dirty local secrets can never slip out.
 */
function resolveSelectedSkills(cfg, source, skillIds, { env } = {}) {
  const { primaryDir, localDirs } = resolveShareSourceDirs(cfg, source, { env });
  const resolved = [];
  const missing = [];

  for (const id of skillIds) {
    if (!isValidId(id)) {
      throw new AgearError(`Invalid skill ID "${id}".`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_ID',
      });
    }
    let copyFrom = null;
    if (primaryDir && existsSync(join(primaryDir, id, 'SKILL.md'))) {
      copyFrom = join(primaryDir, id);
    }
    const localMatches = [];
    for (const dir of localDirs) {
      const candidate = join(dir, id);
      if (existsSync(join(candidate, 'SKILL.md'))) {
        localMatches.push(candidate);
      }
    }
    // For project shares, prefer the latest local bound project copy when present so
    // unharvested local edits (and any secrets inside them!) are both scanned and included.
    if (source.kind === 'project' && localMatches.length > 0) {
      copyFrom = localMatches[0];
    } else if (!copyFrom && localMatches.length > 0) {
      copyFrom = localMatches[0];
    }
    if (!copyFrom) {
      missing.push(id);
      continue;
    }
    resolved.push({
      id,
      copyFrom,
      scanDirs: [...new Set([copyFrom, ...localMatches])],
    });
  }

  return { resolved, missing, primaryDir, localDirs };
}

/**
 * Scan all mapped files for secrets with EMPTY external path allow-rules.
 * Never inherits `<personalRepo>/sync.json` path-based `allowSecrets`;
 * inline `agear:allow-secret` comments inside files remain honored by `scanBufferForSecrets`.
 */
function scanResolvedSkillsForSecrets(resolvedSkills) {
  const entries = [];
  for (const item of resolvedSkills) {
    for (const dir of item.scanDirs) {
      collectMappedFiles(dir, `skills/${item.id}`, entries);
    }
  }
  const findings = scanMappedFilesForSecrets(entries, []);
  if (findings.length > 0) {
    throw createSecretBlockError(findings);
  }
}

/**
 * Probe remote repository existence purely via `git ls-remote <url>`.
 * Never calls `gh` when the remote exists (including empty repos).
 * Classifies auth/network errors as `notFound: false` so callers fail closed.
 */
export async function probeRemoteRepo(repoUrl, { env, checkGhAuth } = {}) {
  if (isLocalFilesystemRepo(repoUrl) && !existsSync(localRepoPathFromUrl(repoUrl))) {
    return { exists: false, notFound: true, stderr: `Local repository path does not exist: ${repoUrl}` };
  }
  const res = await runGitAsync(['ls-remote', '--heads', repoUrl], {
    env,
    checkGhAuth,
    targetUrl: repoUrl,
    allowFailure: true,
    timeout: 30_000,
  });
  if (res.status === 0) {
    return { exists: true, notFound: false, stderr: '' };
  }
  const stderr = (res.stderr || res.stdout || '').trim();
  if (isGitAuthError(stderr, repoUrl) || NETWORK_ERROR_RE.test(stderr)) {
    return { exists: false, notFound: false, stderr };
  }
  const notFound = REMOTE_NOT_FOUND_RE.test(stderr);
  return { exists: false, notFound, stderr };
}

async function isGhAuthenticated({ env } = {}) {
  try {
    const spec = prepareCommandSpawn('gh', ['auth', 'status'], { env });
    await execFileAsync(spec.command, spec.args, {
      ...spec.options,
      env: env || process.env,
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function createGitHubPrivateRepo(ownerRepo, { env } = {}) {
  const args = buildGhCreateRepoArgs(ownerRepo, { description: 'Shared Agear skills subset' });
  const spec = prepareCommandSpawn('gh', args, { env });
  const { stdout, stderr } = await execFileAsync(spec.command, spec.args, {
    ...spec.options,
    env: env || process.env,
    timeout: 30_000,
  });
  return { stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
}

function buildRemoteNotFoundError(repoUrl, ownerRepo) {
  const nextActions = [];
  if (ownerRepo) {
    nextActions.push({
      command: `gh repo create ${ownerRepo} --private`,
      reason: 'Create the private GitHub repository first',
    });
    nextActions.push({
      command: 'agear share push --create-repo',
      reason: 'Or let agear create the private GitHub repository via gh CLI',
    });
  } else {
    nextActions.push({
      command: `git init --bare "${repoUrl}"`,
      reason: 'Create the target Git repository first (or verify the remote URL)',
    });
  }
  return new AgearError(
    `Share remote repository not found: ${repoUrl}`,
    {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'SHARE_REMOTE_NOT_FOUND',
      nextActions,
    },
  );
}

/**
 * Prepare a local Git working tree for pushing to the share target repo.
 */
function prepareSharePushCache(cacheDir, repoUrl, branch, { env, checkGhAuth, existingRemote = true } = {}) {
  mkdirSync(dirname(cacheDir), { recursive: true });
  if (existsSync(cacheDir) && isGitRepo(cacheDir, { env })) {
    const curRemote = getRemoteUrl(cacheDir, 'origin', { env });
    if (curRemote !== repoUrl) {
      runGit(['remote', curRemote ? 'set-url' : 'add', 'origin', repoUrl], { cwd: cacheDir, env, allowFailure: true });
    }
    if (existingRemote) {
      runGit(['fetch', 'origin'], { cwd: cacheDir, env, checkGhAuth, targetUrl: repoUrl, allowFailure: true });
      if (remoteRefExists(cacheDir, 'origin', branch, { env })) {
        runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: cacheDir, env, allowFailure: true });
      }
    }
    return { cloned: false };
  }

  if (existsSync(cacheDir)) {
    removeDirWithRetry(cacheDir);
  }
  if (existingRemote) {
    const cloneRes = runGit(['clone', '--branch', branch, repoUrl, cacheDir], {
      env,
      checkGhAuth,
      targetUrl: repoUrl,
      allowFailure: true,
    });
    if (cloneRes.status === 0) return { cloned: true };
    removeDirWithRetry(cacheDir);
    const fallback = runGit(['clone', repoUrl, cacheDir], {
      env,
      checkGhAuth,
      targetUrl: repoUrl,
      allowFailure: true,
    });
    if (fallback.status === 0) {
      if (hasHead(cacheDir, { env })) {
        const cur = currentBranch(cacheDir, { env });
        if (cur !== branch) {
          if (remoteRefExists(cacheDir, 'origin', branch, { env })) {
            runGit(['checkout', '-B', branch, `origin/${branch}`], { cwd: cacheDir, env, allowFailure: true });
          } else {
            runGit(['checkout', '-B', branch], { cwd: cacheDir, env, allowFailure: true });
          }
        }
      } else {
        runGit(['checkout', '--orphan', branch], { cwd: cacheDir, env, allowFailure: true });
      }
      return { cloned: true };
    }
    removeDirWithRetry(cacheDir);
  }

  mkdirSync(cacheDir, { recursive: true });
  runGit(['init', '-b', branch], { cwd: cacheDir, env });
  runGit(['remote', 'add', 'origin', repoUrl], { cwd: cacheDir, env });
  return { cloned: false };
}

function computeShareDiff(cacheDir, resolvedSkills, selectedIds) {
  const existingManifest = existsSync(cacheDir) ? readSourceManifest(cacheDir) : null;
  const existingSkillIds = new Set([
    ...(existingManifest?.skills ?? []),
    ...(existsSync(cacheDir) ? listSkillsInSourceDir(cacheDir) : []),
  ]);
  const selectedSet = new Set(selectedIds);
  const added = [];
  const updated = [];
  const unchanged = [];
  const deprecated = [];

  for (const item of resolvedSkills) {
    const dest = join(cacheDir, 'skills', item.id);
    if (!existsSync(dest)) {
      added.push(item.id);
    } else {
      const srcHash = directoryHash(item.copyFrom);
      const dstHash = directoryHash(dest);
      if (srcHash !== dstHash) updated.push(item.id);
      else unchanged.push(item.id);
    }
  }

  for (const id of [...existingSkillIds].sort()) {
    if (!selectedSet.has(id)) {
      deprecated.push(id);
    }
  }

  return { added, updated, unchanged, deprecated, existingManifest };
}

function buildShareResult({
  action,
  name,
  share,
  diff,
  dryRun = false,
  pushed = false,
  createdRepo = false,
  json = false,
}) {
  const joinFlag = share.source?.kind === 'project' ? ' --project' : '';
  const branchFlag = share.branch && share.branch !== 'main' ? ` -b ${share.branch}` : '';
  const joinCmd = `agear join ${share.repo}${joinFlag}${branchFlag}`;
  const data = {
    action,
    name,
    repo: share.repo,
    branch: share.branch,
    source: share.source,
    skills: share.skills,
    lastPushedAt: share.lastPushedAt,
    dry_run: dryRun,
    pushed,
    ...(createdRepo ? { created_repo: true } : {}),
    diff: {
      added: diff.added,
      updated: diff.updated,
      unchanged: diff.unchanged,
      deprecated: diff.deprecated,
    },
    join_command: joinCmd,
  };

  if (json) {
    return {
      text: JSON.stringify(jsonEnvelope(data), null, 2),
      exitCode: EXIT_CODES.OK,
      data,
    };
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.bold(`Dry run: share "${name}"`)} ${style.dim(`(${share.repo})`)}`
      : `${icon.ok()} ${style.green(`Shared "${name}"`)} ${style.dim(`(${share.repo})`)}`,
    `  Source: ${share.source.kind === 'project' ? `project/${share.source.project}` : 'global'}`,
    `  Skills (${share.skills.length}): ${share.skills.join(', ') || '(none)'}`,
  ];
  if (diff.added.length) lines.push(`  + Added: ${diff.added.join(', ')}`);
  if (diff.updated.length) lines.push(`  ~ Updated: ${diff.updated.join(', ')}`);
  if (diff.deprecated.length) lines.push(`  - Deprecated: ${diff.deprecated.join(', ')}`);
  if (!diff.added.length && !diff.updated.length && !diff.deprecated.length) {
    lines.push(`  ${style.dim('No skill changes.')}`);
  }
  if (!dryRun) {
    lines.push('', `  Share with teammates:`, `    ${style.cmd(joinCmd)}`);
  }
  return { text: lines.join('\n'), exitCode: EXIT_CODES.OK, data };
}

async function executeSharePush(name, share, cfg, sharesData, opts = {}) {
  const { env, dryRun = false, createRepo = false, json = false, interactive = false, confirmFn = null } = opts;
  const repoUrl = normalizeShareRepoUrl(share.repo);
  const branch = share.branch || 'main';
  const normalizedShare = { ...share, repo: repoUrl, branch };

  // 1. Resolve selected skills (preferring local bound dir for project shares) and run MANDATORY secret scan first.
  const { resolved, missing } = resolveSelectedSkills(cfg, normalizedShare.source, normalizedShare.skills, { env });
  if (missing.length > 0) {
    throw new AgearError(
      `Skill(s) not found in ${normalizedShare.source.kind === 'project' ? `project/${normalizedShare.source.project}` : 'global'} scope: ${missing.join(', ')}`,
      { exitCode: EXIT_CODES.ERROR, code: 'SKILL_NOT_FOUND' },
    );
  }
  scanResolvedSkillsForSecrets(resolved);

  const cacheId = computeShareCacheId(name, repoUrl, branch);
  const cacheDir = shareCacheDir(cacheId);

  // 2. Dry-run returns exact diff without touching remote or creating cache/commits.
  if (dryRun) {
    const diff = computeShareDiff(cacheDir, resolved, normalizedShare.skills);
    return buildShareResult({ action: opts.actionLabel || 'push', name, share: normalizedShare, diff, dryRun: true, pushed: false, json });
  }

  // 3. Probe target remote purely via git ls-remote.
  const probe = await probeRemoteRepo(repoUrl, { env, checkGhAuth: opts.checkGhAuth });
  let createdRepo = false;
  if (!probe.exists && !probe.notFound) {
    throw new AgearError(
      `Cannot reach share remote "${repoUrl}": ${probe.stderr || 'git ls-remote failed'}`,
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'SHARE_REMOTE_UNREACHABLE',
      },
    );
  }
  if (!probe.exists && probe.notFound) {
    const ownerRepo = parseGitHubOwnerRepo(repoUrl);
    const ghAuthed = ownerRepo ? await isGhAuthenticated({ env }) : false;
    let shouldCreate = false;
    if (ownerRepo && ghAuthed) {
      if (createRepo) {
        shouldCreate = true;
      } else if (interactive && typeof confirmFn === 'function') {
        shouldCreate = await confirmFn(ownerRepo);
      } else if (interactive && !json) {
        const { confirmAction, createTuiIO } = await import('../tui/terminal.mjs');
        const io = createTuiIO();
        try {
          io.enterRaw?.();
          shouldCreate = await confirmAction({
            title: `Create Private Repo: ${ownerRepo}?`,
            willDo: [`Run gh repo create ${ownerRepo} --private`],
            willNotTouch: ['Any existing repositories'],
            confirmLabel: 'Create private repo',
            cancelLabel: 'Cancel',
            io,
          });
        } finally {
          io.exitRaw?.();
          io.clear?.();
          io.close?.();
        }
      }
    }
    if (!shouldCreate) {
      throw buildRemoteNotFoundError(repoUrl, ownerRepo);
    }
    await createGitHubPrivateRepo(ownerRepo, { env });
    createdRepo = true;
  }

  // 4. Prepare push cache, compute diff & update target repo layout.
  const hadCache = existsSync(cacheDir);
  try {
    prepareSharePushCache(cacheDir, repoUrl, branch, { env, checkGhAuth: opts.checkGhAuth, existingRemote: probe.exists && !createdRepo });
    const diff = computeShareDiff(cacheDir, resolved, normalizedShare.skills);
    const nowIso = new Date().toISOString();

    // Update skills/
    const skillsRoot = join(cacheDir, 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    for (const item of resolved) {
      copyTreeFiltered(item.copyFrom, join(skillsRoot, item.id));
    }

    // Build next deprecated map (add removed skills, clear re-selected skills).
    const nextDeprecated = { ...(diff.existingManifest?.deprecated ?? {}) };
    for (const id of normalizedShare.skills) {
      delete nextDeprecated[id];
    }
    for (const id of diff.deprecated) {
      const targetSkillDir = join(skillsRoot, id);
      if (existsSync(targetSkillDir)) {
        rmSync(targetSkillDir, { recursive: true, force: true });
      }
      nextDeprecated[id] = {
        deprecatedAt: nowIso,
        reason: 'Removed from share',
      };
    }

    // Write unified Phase A manifest & auto-generated README.md
    writeSourceManifest(cacheDir, {
      kind: 'share',
      name,
      skills: normalizedShare.skills,
      deprecated: nextDeprecated,
      updatedAt: nowIso,
    });
    writeFileSync(
      join(cacheDir, 'README.md'),
      renderShareReadme({
        name,
        repo: repoUrl,
        branch,
        source: normalizedShare.source,
        skills: normalizedShare.skills,
        deprecated: nextDeprecated,
      }),
      'utf8',
    );

    stageAll(cacheDir, { env });
    const statusRes = runGit(['status', '--porcelain'], { cwd: cacheDir, env, allowFailure: true });
    const hasChanges = Boolean(statusRes.stdout?.trim());
    if (hasChanges || !hasHead(cacheDir, { env })) {
      const summary = [
        diff.added.length ? `+${diff.added.length}` : '',
        diff.updated.length ? `~${diff.updated.length}` : '',
        diff.deprecated.length ? `-${diff.deprecated.length}` : '',
      ].filter(Boolean).join(' ') || 'sync';
      commit(cacheDir, `chore(share): update ${name} (${summary})`, { env });
    }

    await pushBranchAsync(cacheDir, 'origin', branch, { env, checkGhAuth: opts.checkGhAuth, targetUrl: repoUrl, setUpstream: true });

    const savedShare = { ...normalizedShare, lastPushedAt: nowIso };
    sharesData.shares[name] = savedShare;
    saveShares(cfg, sharesData, { env });

    return buildShareResult({
      action: opts.actionLabel || 'push',
      name,
      share: savedShare,
      diff,
      dryRun: false,
      pushed: true,
      createdRepo,
      json,
    });
  } catch (err) {
    if (!hadCache && existsSync(cacheDir)) {
      removeDirWithRetry(cacheDir);
    }
    throw err;
  }
}

export async function runShareCreate(args = [], opts = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const { env, project = null, skills = null, branch = 'main', dryRun = false, createRepo = false, json = false } = opts;
  const [rawName, rawRepo] = args;
  if (!rawName || !rawRepo) {
    throw new AgearError('Usage: agear share create <name> <repo> [--project <proj>] [--skills <a,b>] [-b <branch>] [--create-repo] [--dry-run] [-j]', {
      exitCode: EXIT_CODES.ERROR,
      code: 'USAGE_ERROR',
    });
  }
  if (!isValidShareName(rawName)) {
    throw new AgearError(`Invalid share name "${rawName}". Use lowercase letters, numbers, hyphens, or underscores.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_SHARE_NAME',
    });
  }
  if (project && !isValidProjectName(project)) {
    throw new AgearError(`Invalid project name "${project}".`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_PROJECT_NAME',
    });
  }
  const source = normalizeShareSource(project ? { kind: 'project', project } : { kind: 'global' });
  const selectedSkills = parseCsvSkills(skills);
  if (!selectedSkills.length) {
    const avail = listAvailableSkillsForShare(cfg, source, { env });
    if (!avail.length) {
      throw new AgearError(`No skills found in ${source.kind === 'project' ? `project/${project}` : 'global'} scope.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'NO_SKILLS_FOUND',
      });
    }
    selectedSkills.push(...avail);
  }
  const sharesData = loadShares(cfg, { env });
  const share = {
    repo: normalizeShareRepoUrl(rawRepo),
    branch: branch || 'main',
    source,
    skills: selectedSkills,
    lastPushedAt: sharesData.shares[rawName]?.lastPushedAt ?? null,
  };
  return executeSharePush(rawName, share, cfg, sharesData, {
    ...opts,
    actionLabel: 'create',
    dryRun,
    createRepo,
    json,
  });
}

export async function runSharePush(args = [], opts = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const { env, skills = null, all = false, dryRun = false, createRepo = false, json = false } = opts;
  const sharesData = loadShares(cfg, { env });
  const allNames = Object.keys(sharesData.shares).sort();

  if (!allNames.length) {
    throw new AgearError('No shares configured yet. Create one with `agear share create <name> <repo> --skills <a,b>`.', {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'NO_SHARES',
    });
  }

  let targets = [];
  if (all) {
    targets = allNames;
  } else if (args[0]) {
    if (!sharesData.shares[args[0]]) {
      throw new AgearError(`Unknown share "${args[0]}". Available: ${allNames.join(', ')}`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'SHARE_NOT_FOUND',
      });
    }
    targets = [args[0]];
  } else if (allNames.length === 1) {
    targets = [allNames[0]];
  } else {
    throw new AgearError(`Multiple shares configured (${allNames.join(', ')}). Specify a share name or pass --all.`, {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'SHARE_NAME_REQUIRED',
    });
  }

  let overrideSkills = null;
  if (skills !== undefined && skills !== null) {
    overrideSkills = parseCsvSkills(skills);
    if (!overrideSkills.length) {
      throw new AgearError('`--skills` cannot be empty. Specify one or more comma-separated skill IDs.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'USAGE_ERROR',
      });
    }
  }
  if (targets.length === 1) {
    const name = targets[0];
    const base = sharesData.shares[name];
    const share = overrideSkills ? { ...base, skills: overrideSkills } : base;
    return executeSharePush(name, share, cfg, sharesData, { ...opts, actionLabel: 'push', dryRun, createRepo, json });
  }

  const results = [];
  for (const name of targets) {
    const share = sharesData.shares[name];
    const res = await executeSharePush(name, share, cfg, sharesData, { ...opts, actionLabel: 'push', dryRun, createRepo, json: false });
    results.push({ name, ...res.data });
  }
  if (json) {
    return {
      text: JSON.stringify(jsonEnvelope({ action: 'push', results }), null, 2),
      exitCode: EXIT_CODES.OK,
      data: { action: 'push', results },
    };
  }
  return {
    text: results.map(r => `${icon.ok()} Pushed share "${r.name}" (${r.skills.length} skill(s))`).join('\n'),
    exitCode: EXIT_CODES.OK,
    data: { action: 'push', results },
  };
}

export async function runSharePull(args = [], opts = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const { env, dryRun = false, json = false } = opts;
  const hasPersonalRepo = Boolean(cfg?.repoPath && isGitRepo(cfg.repoPath, { env }));
  if (cfg?.syncMode === 'read-only' && hasPersonalRepo) {
    throw new AgearError('Cannot pull share updates into a read-only personal workspace.', {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'READ_ONLY_MODE',
    });
  }
  const name = args[0];
  const filterSkills = args.slice(1).filter(Boolean);
  const sharesData = loadShares(cfg, { env });
  const share = name ? sharesData.shares[name] : null;
  if (!share) {
    const names = Object.keys(sharesData.shares).sort();
    throw new AgearError(
      name ? `Unknown share "${name}".` : 'Usage: agear share pull <name> [skill...] [--dry-run] [-j]',
      {
        exitCode: EXIT_CODES.ERROR,
        code: name ? 'SHARE_NOT_FOUND' : 'USAGE_ERROR',
        nextActions: names.length ? [{ command: `agear share pull ${names[0]}`, reason: 'Pull an existing share' }] : [],
      },
    );
  }

  const repoUrl = normalizeShareRepoUrl(share.repo);
  const branch = share.branch || 'main';
  const cacheId = computeShareCacheId(name, repoUrl, branch);
  const permanentCacheDir = shareCacheDir(cacheId);
  let tempRoot = null;
  const cacheDir = dryRun
    ? ((tempRoot = mkdtempSync(join(tmpdir(), 'agear-share-pull-dry-'))), join(tempRoot, 'repo'))
    : permanentCacheDir;

  try {
    prepareSharePushCache(cacheDir, repoUrl, branch, { env, checkGhAuth: opts.checkGhAuth, existingRemote: true });
    try {
      await fetchRemoteAsync(cacheDir, 'origin', { env, checkGhAuth: opts.checkGhAuth, targetUrl: repoUrl });
      if (remoteRefExists(cacheDir, 'origin', branch, { env })) {
        await runGitAsync(['merge', '--ff-only', `origin/${branch}`], { cwd: cacheDir, env, allowFailure: true });
      }
    } catch (err) {
      throw new AgearError(`Failed to pull share "${name}" from ${repoUrl}: ${err.message}`, {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'SHARE_REMOTE_UNREACHABLE',
      });
    }

    const manifest = readSourceManifest(cacheDir);
    const remoteSkillIds = manifest?.skills?.length ? manifest.skills : listSkillsInSourceDir(cacheDir);
    const targetSkillIds = filterSkills.length
      ? remoteSkillIds.filter(id => filterSkills.includes(id))
      : remoteSkillIds;

    // MANDATORY pre-import secret scan with EMPTY personal allow-list!
    const scanEntries = [];
    for (const id of targetSkillIds) {
      const srcDir = join(cacheDir, 'skills', id);
      if (existsSync(srcDir)) {
        collectMappedFiles(srcDir, `skills/${id}`, scanEntries);
      }
    }
    const findings = scanMappedFilesForSecrets(scanEntries, []);
    if (findings.length > 0) {
      throw createSecretBlockError(findings);
    }

    // Resolve destination directory in personal repo (or fallback global/local dir).
    const { primaryDir, localDirs } = resolveShareSourceDirs(cfg, share.source, { env });
    const destRoot = primaryDir
      ?? (share.source.kind === 'project' && hasPersonalRepo
        ? join(cfg.repoPath, 'projects', share.source.project, 'skills')
        : (hasPersonalRepo ? join(cfg.repoPath, 'skills') : skillsTargetDir()));
    const applied = loadApplied();

    const imported = [];
    const unchanged = [];
    const skippedDiverged = [];
    const warnings = [];

    for (const id of targetSkillIds) {
      const srcDir = join(cacheDir, 'skills', id);
      if (!existsSync(join(srcDir, 'SKILL.md'))) continue;
      const dstDir = join(destRoot, id);
      const srcHash = directoryHash(srcDir);

      // Protect unharvested dirty local edits in bound project dirs against ledger baseline hash.
      let boundDirty = false;
      if (share.source.kind === 'project' && localDirs.length > 0) {
        const projLedgerSkills = applied?.projects?.[share.source.project]?.skills ?? {};
        for (const ld of localDirs) {
          const localCopy = join(ld, id);
          if (!existsSync(localCopy)) continue;
          const localHash = directoryHash(localCopy);
          const rec = projLedgerSkills[`${ld}:${id}`];
          if (rec?.hash && localHash !== rec.hash) {
            boundDirty = true;
            break;
          }
          if (!rec?.hash && existsSync(dstDir) && localHash !== directoryHash(dstDir)) {
            boundDirty = true;
            break;
          }
        }
      }
      if (boundDirty) {
        skippedDiverged.push(id);
        warnings.push(`Skipped "${id}" because bound project copy has unharvested local edits.`);
        continue;
      }

      if (!existsSync(dstDir)) {
        if (!dryRun) copyTreeFiltered(srcDir, dstDir);
        imported.push(id);
        continue;
      }
      const dstHash = directoryHash(dstDir);
      if (srcHash === dstHash) {
        unchanged.push(id);
        continue;
      }

      // Warn if local copy has uncommitted edits in personal repo or diverges from ledger in direct mode.
      let localDirty = false;
      if (hasPersonalRepo) {
        const relPath = share.source.kind === 'project'
          ? `projects/${share.source.project}/skills/${id}`
          : `skills/${id}`;
        const st = runGit(['status', '--porcelain', '--', relPath], { cwd: cfg.repoPath, env, allowFailure: true });
        if (st.status === 0 && st.stdout?.trim()) localDirty = true;
      } else {
        const globalRec = applied?.skills?.[destRoot]?.[id];
        if (!globalRec?.treeHash || dstHash !== globalRec.treeHash) {
          localDirty = true;
        }
      }
      if (localDirty) {
        skippedDiverged.push(id);
        warnings.push(`Skipped "${id}" because local uncommitted edits diverge at ${dstDir}.`);
        continue;
      }
      if (!dryRun) copyTreeFiltered(srcDir, dstDir);
      imported.push(id);
    }

    const data = {
      action: 'pull',
      name,
      repo: repoUrl,
      source: share.source,
      dry_run: dryRun,
      imported,
      unchanged,
      skipped_diverged: skippedDiverged,
    };
    if (json) {
      return {
        text: JSON.stringify(jsonEnvelope(data, { ok: true, warnings }), null, 2),
        exitCode: EXIT_CODES.OK,
        data,
      };
    }
    const lines = [
      dryRun
        ? `${icon.info()} ${style.bold(`Dry run: pull share "${name}"`)}`
        : `${icon.ok()} ${style.green(`Pulled share "${name}"`)}`,
      `  Imported/updated: ${imported.length ? imported.join(', ') : '(none)'}`,
      `  Unchanged: ${unchanged.length}`,
    ];
    if (skippedDiverged.length) {
      lines.push(`  ${icon.warn()} Skipped (local uncommitted edits): ${skippedDiverged.join(', ')}`);
    }
    return { text: lines.join('\n'), exitCode: EXIT_CODES.OK, data };
  } finally {
    if (tempRoot && existsSync(tempRoot)) {
      removeDirWithRetry(tempRoot);
    }
  }
}

export function runShareList(args = [], opts = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const { env, json = false } = opts;
  const sharesData = loadShares(cfg, { env });
  const filePath = sharesFilePath(cfg, { env });
  const entries = Object.entries(sharesData.shares)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, s]) => ({
      name,
      repo: s.repo,
      branch: s.branch,
      source: s.source,
      skills: s.skills,
      skillCount: s.skills.length,
      lastPushedAt: s.lastPushedAt,
    }));

  const data = { file: filePath, shares: entries };
  if (json) {
    return {
      text: JSON.stringify(jsonEnvelope(data), null, 2),
      exitCode: EXIT_CODES.OK,
      data,
    };
  }
  if (!entries.length) {
    return {
      text: `${style.dim('No shares configured yet.')}\nCreate one with: ${style.cmd('agear share create <name> <repo> --skills <a,b>')}`,
      exitCode: EXIT_CODES.OK,
      data,
    };
  }
  const lines = [`${style.bold('Configured Shares')} ${style.dim(`(${entries.length})`)}`];
  for (const e of entries) {
    const scope = e.source.kind === 'project' ? `project/${e.source.project}` : 'global';
    const pushed = e.lastPushedAt ? e.lastPushedAt.slice(0, 10) : 'never';
    lines.push(`  ${style.cmd(e.name.padEnd(18))} ${scope.padEnd(18)} ${String(e.skillCount).padStart(2)} skill(s)  ${style.dim(e.repo)}  ${style.dim(`pushed:${pushed}`)}`);
  }
  return { text: lines.join('\n'), exitCode: EXIT_CODES.OK, data };
}

export function runShareRemove(args = [], opts = {}) {
  const cfg = opts.cfg ?? loadConfig();
  const { env, dryRun = false, json = false } = opts;
  const name = args[0];
  if (!name) {
    throw new AgearError('Usage: agear share remove <name> [--dry-run] [-j]', {
      exitCode: EXIT_CODES.ERROR,
      code: 'USAGE_ERROR',
    });
  }
  const sharesData = loadShares(cfg, { env });
  const existing = sharesData.shares[name];
  if (!existing) {
    throw new AgearError(`Unknown share "${name}".`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'SHARE_NOT_FOUND',
    });
  }
  const cacheId = computeShareCacheId(name, normalizeShareRepoUrl(existing.repo), existing.branch || 'main');
  const cacheDir = shareCacheDir(cacheId);
  const hasCache = existsSync(cacheDir);
  if (!dryRun) {
    if (hasCache) {
      removeDirWithRetry(cacheDir);
    }
    delete sharesData.shares[name];
    saveShares(cfg, sharesData, { env });
  }

  const data = {
    action: 'remove',
    name,
    dry_run: dryRun,
    removed_cache: hasCache,
    remote_untouched: true,
  };
  if (json) {
    return {
      text: JSON.stringify(jsonEnvelope(data), null, 2),
      exitCode: EXIT_CODES.OK,
      data,
    };
  }
  if (dryRun) {
    return {
      text: `${icon.info()} Dry run: would remove share "${name}" from shares.json${hasCache ? ` and delete local cache ${cacheDir}` : ''}.\n${style.dim('Remote Git repository would not be modified.')}`,
      exitCode: EXIT_CODES.OK,
      data,
    };
  }
  return {
    text: `${icon.ok()} Removed share "${name}" from shares.json${hasCache ? ' and cleaned local cache' : ''}.\n${style.dim('Remote Git repository was not modified.')}`,
    exitCode: EXIT_CODES.OK,
    data,
  };
}

/**
 * Interactive step-by-step TTY wizard using TuiIO (Esc strictly pops 1 step).
 */
export async function runShareWizard({
  io,
  env,
  cfg: providedCfg,
  preselectedSkills = null,
  preselectedSource = null,
} = {}) {
  const { confirmAction, multiSelect, outputViewer, selectMenu, textPrompt } = await import('../tui/terminal.mjs');
  const cfg = providedCfg ?? loadConfig();
  const projects = listShareableProjects(cfg, { env });

  let step = preselectedSkills?.length ? 1 : 0;
  let source = preselectedSource ? normalizeShareSource(preselectedSource) : { kind: 'global' };
  let selectedSkills = preselectedSkills ? [...preselectedSkills] : [];
  let shareName = '';
  let repoUrl = '';

  while (true) {
    if (step === 0) {
      const scopeItems = [
        { value: 'global', label: 'Global skills', mode: 'confirm', description: 'Share a subset of your global skills.' },
        ...projects.map(p => ({
          value: `project:${p}`,
          label: `Project: ${p}`,
          mode: 'confirm',
          description: `Share a subset of skills from project "${p}".`,
        })),
        { value: '__cancel__', label: 'Cancel', mode: 'read-only', pinned: true },
      ];
      const pick = await selectMenu({
        headerLines: [`  ${style.bold('Share Skills Wizard')}  (1/4 Scope)`],
        items: scopeItems,
        footerHint: '↑/↓ Move · Enter Select · Esc Cancel',
        io,
      });
      if (pick.type !== 'select' || pick.value === '__cancel__') {
        return { cancelled: true, quit: pick.type === 'quit' };
      }
      source = pick.value === 'global'
        ? { kind: 'global' }
        : { kind: 'project', project: pick.value.slice('project:'.length) };
      step = 1;
      continue;
    }

    if (step === 1) {
      const avail = listAvailableSkillsForShare(cfg, source, { env });
      if (!avail.length) {
        const v = await outputViewer({
          title: 'No Skills Available',
          content: `No skills found in ${source.kind === 'project' ? `project/${source.project}` : 'global'} scope.`,
          tone: 'warn',
          io,
        });
        if (v.action === 'quit') return { cancelled: true, quit: true };
        step = 0;
        continue;
      }
      const checkedSet = new Set(selectedSkills);
      const ms = await multiSelect({
        title: 'Select skills to share (2/4 Skills)',
        subtitle: `Scope: ${source.kind === 'project' ? `project/${source.project}` : 'global'}`,
        items: avail.map(id => ({ value: id, label: id, checked: checkedSet.has(id) })),
        minSelected: 1,
        io,
      });
      if (ms.cancelled) {
        if (preselectedSkills?.length) return { cancelled: true, quit: false };
        step = 0;
        continue;
      }
      selectedSkills = ms.values;
      step = 2;
      continue;
    }

    if (step === 2) {
      const namePrompt = await textPrompt({
        title: 'Share Name (3/4 Target)',
        subtitle: 'Short identifier stored in shares.json (e.g. team-fe).',
        promptLabel: 'Share name:',
        defaultValue: shareName,
        placeholder: 'team-fe',
        validate: (v) => (isValidShareName(v) ? null : 'Use lowercase letters, digits, hyphens, or underscores.'),
        allowEmpty: false,
        io,
      });
      if (namePrompt.cancelled) {
        step = 1;
        continue;
      }
      shareName = namePrompt.value;
      const repoPrompt = await textPrompt({
        title: 'Target Git Repo URL (3/4 Target)',
        subtitle: 'GitHub URL, owner/repo shorthand, SSH URL, or local bare Git repo path.',
        promptLabel: 'Repo URL:',
        defaultValue: repoUrl,
        placeholder: 'https://github.com/acme/team-skills.git',
        allowEmpty: false,
        io,
      });
      if (repoPrompt.cancelled) {
        continue;
      }
      repoUrl = repoPrompt.value;
      step = 3;
      continue;
    }

    if (step === 3) {
      let preview;
      try {
        preview = await runShareCreate([shareName, repoUrl], {
          cfg,
          env,
          project: source.kind === 'project' ? source.project : null,
          skills: selectedSkills,
          dryRun: true,
        });
      } catch (err) {
        const v = await outputViewer({
          title: err.code === 'SECRET_DETECTED' ? 'Secret Blocked Before Push' : 'Share Preview Failed',
          content: err.message,
          tone: 'err',
          io,
        });
        if (v.action === 'quit') return { cancelled: true, quit: true };
        step = 1;
        continue;
      }
      const ok = await confirmAction({
        title: `Confirm Push: ${shareName} (4/4 Push)`,
        willDo: [
          `Publish ${selectedSkills.length} skill(s) to ${repoUrl}`,
          'Generate agear-source.json & README.md for `agear join`',
        ],
        willNotTouch: ['Your other global or project skills'],
        previewText: preview.text,
        confirmLabel: 'Push share now',
        cancelLabel: 'Back',
        io,
      });
      if (!ok) {
        step = 2;
        continue;
      }
      try {
        const res = await runShareCreate([shareName, repoUrl], {
          cfg,
          env,
          project: source.kind === 'project' ? source.project : null,
          skills: selectedSkills,
          interactive: true,
          confirmFn: (ownerRepo) => confirmAction({
            title: `Create Private Repo: ${ownerRepo}?`,
            willDo: [`Run gh repo create ${ownerRepo} --private`],
            willNotTouch: ['Any existing repositories'],
            confirmLabel: 'Create private repo',
            cancelLabel: 'Cancel',
            io,
          }),
        });
        return { cancelled: false, quit: false, result: res };
      } catch (err) {
        const v = await outputViewer({
          title: 'Share Push Failed',
          content: err.message,
          tone: 'err',
          io,
        });
        if (v.action === 'quit') return { cancelled: true, quit: true };
        step = 2;
      }
    }
  }
}

export async function runShare(args = [], opts = {}) {
  const rawSub = args[0] ?? '';
  const canonicalSub = rawSub === 'ls' ? 'list' : (rawSub === 'rm' ? 'remove' : rawSub);
  assertShareSubcommandFlags(canonicalSub, opts.usedOptions);

  if (!rawSub && opts.interactive && !opts.json) {
    let ownedIo = null;
    try {
      const io = opts.tuiIO || (ownedIo = (await import('../tui/terminal.mjs')).createTuiIO());
      if (ownedIo) ownedIo.enterRaw?.();
      const wiz = await runShareWizard({ io, env: opts.env });
      if (wiz.cancelled) {
        return { text: 'Share cancelled.', exitCode: EXIT_CODES.OK, data: { cancelled: true } };
      }
      return wiz.result;
    } finally {
      if (ownedIo) {
        ownedIo.exitRaw?.();
        ownedIo.clear?.();
        ownedIo.close?.();
      }
    }
  }
  switch (rawSub) {
    case 'create':
      return runShareCreate(args.slice(1), opts);
    case 'push':
      return runSharePush(args.slice(1), opts);
    case 'pull':
      return runSharePull(args.slice(1), opts);
    case 'list':
    case 'ls':
      return runShareList(args.slice(1), opts);
    case 'remove':
    case 'rm':
      return runShareRemove(args.slice(1), opts);
    case '':
      return runShareList([], opts);
    default:
      throw new AgearError(
        `Unknown share subcommand "${rawSub}". Use: create, push, pull, list, or remove.`,
        { exitCode: EXIT_CODES.ERROR, code: 'UNKNOWN_SUBCOMMAND' },
      );
  }
}
