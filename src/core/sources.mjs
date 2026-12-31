import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { expandHome, sourcesDir } from './config.mjs';
import { readGitBlob, runGit, stripUrlCredentials } from './git.mjs';
import { isValidId, isValidProjectName } from './safety.mjs';
import { safeRealpath } from '../hosts/common.mjs';
import { pathKey } from '../hosts/links.mjs';

export const SOURCE_MANIFEST_FILE = 'agear-source.json';
export const PROJECT_POINTER_FILE = 'source.json';
export const SOURCE_SCHEMA_VERSION = 1;

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const EXCLUDE_START_MARKER = '# >>> agear managed (do not edit) >>>';
const EXCLUDE_END_MARKER = '# <<< agear managed <<<';

function isLocalPathRepo(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return false;
  if (s.startsWith('file://')) return true;
  if (s.startsWith('./') || s.startsWith('../') || s.startsWith('/') || s.startsWith('~/') || s === '~') return true;
  if (/^[A-Za-z]:[\\/]/u.test(s)) return true;
  return existsSync(resolve(expandHome(s)));
}

/**
 * Expand shorthand GitHub `owner/repo` into an HTTPS Git URL while keeping
 * SSH, HTTPS, file://, and local filesystem paths intact for git fetch/push.
 */
export function normalizeExternalRepoUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new Error('Repository URL or path cannot be empty.');
  }
  if (isLocalPathRepo(trimmed)) {
    if (trimmed.startsWith('file://')) return trimmed;
    return resolve(expandHome(trimmed));
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(trimmed)) {
    const clean = trimmed.replace(/\.git$/iu, '');
    return `https://github.com/${clean}.git`;
  }
  return trimmed;
}

/**
 * Compute canonical cross-platform key and safe slug for a repository + branch.
 */
export function canonicalSourceKey(repo, branch = 'main', { platform = process.platform } = {}) {
  const rawBranch = String(branch ?? 'main').trim() || 'main';
  const rawRepo = String(repo ?? '').trim();

  if (isLocalPathRepo(rawRepo)) {
    let localPath = rawRepo;
    if (rawRepo.startsWith('file://')) {
      try {
        localPath = decodeURIComponent(new URL(rawRepo).pathname);
        if (platform === 'win32' && /^\/[A-Za-z]:/u.test(localPath)) {
          localPath = localPath.slice(1);
        }
      } catch {
        localPath = rawRepo.slice('file://'.length);
      }
    }
    const resolved = resolve(expandHome(localPath));
    const norm = pathKey(resolved, { platform });
    const baseName = basename(resolved).replace(/\.git$/iu, '') || 'local';
    const parentName = basename(dirname(resolved)) || '';
    const slugHint = parentName && parentName !== '/' && parentName !== '.' ? `${parentName}-${baseName}` : baseName;
    return { canonicalKey: `${norm}#${rawBranch}`, slugHint };
  }

  const stripped = stripUrlCredentials(rawRepo);
  // GitHub shorthand owner/repo
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/iu.exec(stripped);
  if (shorthand) {
    const owner = shorthand[1].toLowerCase();
    const repoName = shorthand[2].toLowerCase();
    return {
      canonicalKey: `github.com/${owner}/${repoName}#${rawBranch}`,
      slugHint: `${owner}-${repoName}`,
    };
  }

  // SCP-style SSH: git@host:owner/repo.git
  const scp = /^(?:[^@]+@)?([^:/\s]+):([^/\s].*?)(?:\.git)?\/?$/iu.exec(stripped);
  if (scp && !/^[a-z]+:\/\//iu.test(stripped)) {
    const host = scp[1].toLowerCase();
    const repoPath = scp[2].replace(/^\/+|\/+$/gu, '').toLowerCase();
    const parts = repoPath.split('/').filter(Boolean);
    const owner = parts.length >= 2 ? parts[parts.length - 2] : '';
    const repoName = parts[parts.length - 1] || 'repo';
    return {
      canonicalKey: `${host}/${repoPath}#${rawBranch}`,
      slugHint: owner ? `${owner}-${repoName}` : repoName,
    };
  }

  // Standard URL (https://, http://, ssh://, git://)
  try {
    const u = new URL(stripped);
    const host = u.hostname.toLowerCase();
    const repoPath = u.pathname.replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '').toLowerCase();
    const parts = repoPath.split('/').filter(Boolean);
    const owner = parts.length >= 2 ? parts[parts.length - 2] : '';
    const repoName = parts[parts.length - 1] || host || 'repo';
    return {
      canonicalKey: `${host}/${repoPath}#${rawBranch}`,
      slugHint: owner ? `${owner}-${repoName}` : repoName,
    };
  } catch {
    const fallback = stripped.replace(/\.git$/iu, '').toLowerCase();
    return {
      canonicalKey: `${fallback}#${rawBranch}`,
      slugHint: basename(fallback) || 'source',
    };
  }
}

/**
 * Deterministic cross-platform sourceId:
 * `<safeSlug>--<sha256(canonicalKey).slice(0, 10)>` (`<= 52` chars).
 */
export function computeSourceId(repo, branch = 'main', { platform = process.platform } = {}) {
  const { canonicalKey, slugHint } = canonicalSourceKey(repo, branch, { platform });
  let safeSlug = String(slugHint ?? 'source')
    .toLowerCase()
    .replace(/\.git$/iu, '')
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[-.]+|[-.]+$/gu, '');
  if (!safeSlug) safeSlug = 'source';
  if (WINDOWS_RESERVED_RE.test(safeSlug)) {
    safeSlug = `src-${safeSlug}`;
  }
  if (safeSlug.length > 40) {
    safeSlug = safeSlug.slice(0, 40).replace(/[-.]+$/gu, '');
  }
  const hash = createHash('sha256').update(canonicalKey).digest('hex').slice(0, 10);
  return `${safeSlug}--${hash}`;
}

export function sourceCacheDir(sourceId) {
  return join(sourcesDir(), sourceId);
}

/**
 * True when `candidatePath` resides inside Agear's local external sources cache dir.
 */
export function isPathUnderSourcesDir(candidatePath, { platform = process.platform } = {}) {
  if (!candidatePath || typeof candidatePath !== 'string') return false;
  const base = sourcesDir();
  const baseReal = safeRealpath(base) ?? resolve(base);
  const candReal = safeRealpath(candidatePath) ?? resolve(candidatePath);
  const baseKey = pathKey(baseReal, { platform });
  const candKey = pathKey(candReal, { platform });
  const normSep = platform === 'win32' ? '\\' : sep;
  return candKey === baseKey || candKey.startsWith(baseKey.endsWith(normSep) ? baseKey : `${baseKey}${normSep}`);
}

/**
 * Collect all skill IDs currently managed by external sources in `ledger.sources`.
 */
export function collectExternalGlobalManagedIds(ledger) {
  const ids = new Set();
  const sources = ledger?.sources;
  if (!sources || typeof sources !== 'object') return ids;
  for (const srcRec of Object.values(sources)) {
    if (!srcRec || typeof srcRec !== 'object') continue;
    const skillsMap = srcRec.skills;
    if (!skillsMap || typeof skillsMap !== 'object') continue;
    for (const targetMap of Object.values(skillsMap)) {
      if (!targetMap || typeof targetMap !== 'object') continue;
      for (const id of Object.keys(targetMap)) {
        if (isValidId(id)) ids.add(id);
      }
    }
  }
  return ids;
}

/**
 * Collect all project skill IDs managed by external sources for a given project name
 * and/or local project directory (matching EITHER physical `projectDir` OR `project === projectName`,
 * combining `cfg.sources` and `ledger.sources`).
 */
export function collectExternalProjectManagedIds(ledger, projectName, { projectDir = null, cfgSources = null, platform = process.platform } = {}) {
  const ids = new Set();
  const targetDirKey = projectDir
    ? pathKey(safeRealpath(projectDir) ?? resolve(projectDir), { platform })
    : null;
  const ledgerSources = ledger?.sources && typeof ledger.sources === 'object' ? ledger.sources : {};
  const configSources = cfgSources && typeof cfgSources === 'object' ? cfgSources : {};
  const allIds = new Set([...Object.keys(ledgerSources), ...Object.keys(configSources)]);

  for (const sourceId of allIds) {
    const srcRec = ledgerSources[sourceId];
    const srcCfg = configSources[sourceId];
    const recProject = srcRec?.project ?? srcCfg?.project ?? null;
    const recDir = srcRec?.projectDir ?? srcCfg?.projectDir ?? null;
    const recDirKey = recDir
      ? pathKey(safeRealpath(recDir) ?? resolve(recDir), { platform })
      : null;

    const matchesProject = Boolean(projectName && recProject === projectName);
    const matchesDir = Boolean(targetDirKey && recDirKey && targetDirKey === recDirKey);
    if (!matchesProject && !matchesDir) continue;

    const projSkills = srcRec?.projectItems?.skills;
    if (projSkills && typeof projSkills === 'object') {
      for (const key of Object.keys(projSkills)) {
        const colonIdx = key.lastIndexOf(':');
        const id = colonIdx > 0 ? key.slice(colonIdx + 1) : key;
        if (isValidId(id)) ids.add(id);
      }
    }
    // Also check active skills in the external source cache dir so a read-only team pack
    // mounted onto a personal bound project is never harvested even before ledger sync.
    const cacheDir = sourceCacheDir(sourceId);
    if (existsSync(cacheDir)) {
      const manifest = readSourceManifest(cacheDir);
      if (manifest?.skills?.length) {
        for (const id of manifest.skills) {
          if (isValidId(id)) ids.add(id);
        }
      }
      for (const id of listSkillsInSourceDir(cacheDir)) {
        if (isValidId(id)) ids.add(id);
      }
    }
  }
  return ids;
}

/**
 * Check whether a global copy directory matches a recorded external-source copy hash.
 */
export function isExternalManagedCopyHash(ledger, id, targetBase, hash) {
  if (!hash || !ledger?.sources) return false;
  for (const srcRec of Object.values(ledger.sources)) {
    if (!srcRec?.skills || typeof srcRec.skills !== 'object') continue;
    const direct = srcRec.skills[targetBase]?.[id];
    if (direct?.mode === 'copy' && direct.treeHash === hash) return true;
    for (const targetMap of Object.values(srcRec.skills)) {
      const rec = targetMap?.[id];
      if (rec?.mode === 'copy' && rec.treeHash === hash) return true;
    }
  }
  return false;
}

/**
 * Remove a directory with short EBUSY/EPERM retries for Windows handle release safety.
 */
export function removeDirWithRetry(dirPath, { retries = 4, delayMs = 60 } = {}) {
  if (!dirPath || !existsSync(dirPath)) return;
  const sleep = ms => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // short synchronous backoff for EBUSY/EPERM on Windows rollback
    }
  };
  let lastErr = null;
  for (let i = 0; i <= retries; i++) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      const code = err?.code;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw err;
      if (i < retries) sleep(delayMs * (i + 1));
    }
  }
  if (lastErr) throw lastErr;
}

// ── Migration pointer: <personalRepo>/projects/<project>/source.json ──

export function projectSourcePointerPath(repoDir, projectName) {
  return join(repoDir, 'projects', projectName, PROJECT_POINTER_FILE);
}

export function normalizeProjectSourcePointer(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind !== 'external') return null;
  const repo = typeof raw.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : null;
  if (!repo) return null;
  return {
    schema_version: SOURCE_SCHEMA_VERSION,
    kind: 'external',
    repo,
    branch: typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main',
    mode: raw.mode === 'read-only' ? 'read-only' : 'read-write',
    migratedAt: typeof raw.migratedAt === 'string' && raw.migratedAt.trim()
      ? raw.migratedAt.trim()
      : new Date().toISOString(),
  };
}

export function readProjectSourcePointer(repoDir, projectName) {
  if (!repoDir || !isValidProjectName(projectName)) return null;
  const file = projectSourcePointerPath(repoDir, projectName);
  if (!existsSync(file)) return null;
  try {
    return normalizeProjectSourcePointer(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export function writeProjectSourcePointer(repoDir, projectName, { repo, branch = 'main', mode = 'read-write', migratedAt } = {}) {
  const dir = join(repoDir, 'projects', projectName);
  mkdirSync(dir, { recursive: true });
  const payload = {
    schema_version: SOURCE_SCHEMA_VERSION,
    kind: 'external',
    repo,
    branch: branch || 'main',
    mode: mode === 'read-only' ? 'read-only' : 'read-write',
    migratedAt: migratedAt || new Date().toISOString(),
  };
  writeFileSync(join(dir, PROJECT_POINTER_FILE), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

export function listLocalProjectSourcePointers(repoDir) {
  const map = new Map();
  const projectsDir = join(repoDir, 'projects');
  if (!existsSync(projectsDir)) return map;
  let names;
  try {
    names = readdirSync(projectsDir).sort();
  } catch {
    return map;
  }
  for (const name of names) {
    if (!isValidProjectName(name)) continue;
    const ptr = readProjectSourcePointer(repoDir, name);
    if (ptr) map.set(name, ptr);
  }
  return map;
}

/**
 * List `projects/<p>/source.json` pointers present on a remote Git ref using a single `git ls-tree`.
 */
export function listRemoteProjectSourcePointers(repoDir, remoteRef, { env } = {}) {
  const map = new Map();
  if (!repoDir || !remoteRef) return map;
  const res = runGit(['ls-tree', '-r', '--name-only', remoteRef, 'projects/'], {
    cwd: repoDir,
    env,
    allowFailure: true,
  });
  if (res.status !== 0 || !res.stdout) return map;
  const lines = res.stdout.split(/\r?\n/u).map(l => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = /^projects\/([^/]+)\/source\.json$/u.exec(line);
    if (!m) continue;
    const projectName = m[1];
    if (!isValidProjectName(projectName)) continue;
    const buf = readGitBlob(repoDir, `${remoteRef}:${line}`, { env });
    if (!buf) continue;
    try {
      const ptr = normalizeProjectSourcePointer(JSON.parse(buf.toString('utf8')));
      if (ptr) map.set(projectName, ptr);
    } catch {
      // ignore malformed remote pointer
    }
  }
  return map;
}

// ── Unified external repo manifest: <externalRepo>/agear-source.json ──

export function readSourceManifest(sourceDir) {
  if (!sourceDir) return null;
  const file = join(sourceDir, SOURCE_MANIFEST_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const deprecated = {};
    if (raw.deprecated && typeof raw.deprecated === 'object' && !Array.isArray(raw.deprecated)) {
      for (const [id, info] of Object.entries(raw.deprecated)) {
        if (!isValidId(id) || !info || typeof info !== 'object') continue;
        deprecated[id] = {
          deprecatedAt: typeof info.deprecatedAt === 'string' ? info.deprecatedAt : '',
          reason: typeof info.reason === 'string' ? info.reason : '',
          ...(typeof info.replacedBy === 'string' && info.replacedBy.trim() ? { replacedBy: info.replacedBy.trim() } : {}),
        };
      }
    }
    return {
      schema_version: SOURCE_SCHEMA_VERSION,
      kind: raw.kind === 'share' ? 'share' : 'project',
      name: typeof raw.name === 'string' ? raw.name : basename(sourceDir),
      skills: Array.isArray(raw.skills) ? raw.skills.filter(s => typeof s === 'string' && isValidId(s)).sort() : [],
      deprecated,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
  } catch {
    return null;
  }
}

export function writeSourceManifest(sourceDir, { kind = 'project', name, skills = [], deprecated = {}, updatedAt } = {}) {
  const payload = {
    schema_version: SOURCE_SCHEMA_VERSION,
    kind: kind === 'share' ? 'share' : 'project',
    name: name || basename(sourceDir),
    skills: [...new Set(skills.filter(s => typeof s === 'string' && isValidId(s)))].sort(),
    deprecated: deprecated && typeof deprecated === 'object' ? deprecated : {},
    updatedAt: updatedAt || new Date().toISOString(),
  };
  writeFileSync(join(sourceDir, SOURCE_MANIFEST_FILE), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

export function listSkillsInSourceDir(sourceDir) {
  const skillsDir = join(sourceDir, 'skills');
  if (!existsSync(skillsDir)) return [];
  const out = [];
  for (const name of readdirSync(skillsDir).sort()) {
    if (name.startsWith('.') || !isValidId(name)) continue;
    const full = join(skillsDir, name);
    try {
      if (lstatSync(full).isDirectory() && existsSync(join(full, 'SKILL.md'))) {
        out.push(name);
      }
    } catch {
      // skip unreadable
    }
  }
  return out;
}

// ── Safe `.git/info/exclude` manager (supports Git worktrees) ──

/**
 * Resolve the path to `<git-dir>/info/exclude` for a working directory (or null if not a Git repo).
 * Safely handles Git worktrees where `.git` is a file containing `gitdir: ...`.
 */
export function resolveGitExcludePath(projectDir, { env } = {}) {
  if (!projectDir || !existsSync(projectDir)) return null;
  const dotGit = join(projectDir, '.git');
  if (!existsSync(dotGit)) {
    // Also support project subdirectories inside a parent Git repo
    const res = runGit(['rev-parse', '--git-path', 'info/exclude'], { cwd: projectDir, env, allowFailure: true });
    if (res.status !== 0 || !res.stdout?.trim()) return null;
    const p = res.stdout.trim();
    return isAbsolute(p) ? p : resolve(projectDir, p);
  }
  try {
    const st = lstatSync(dotGit);
    if (st.isDirectory()) {
      return join(dotGit, 'info', 'exclude');
    }
    if (st.isFile()) {
      // Git worktree or submodule: `.git` is a file pointing to the gitdir
      const res = runGit(['rev-parse', '--git-path', 'info/exclude'], { cwd: projectDir, env, allowFailure: true });
      if (res.status === 0 && res.stdout?.trim()) {
        const p = res.stdout.trim();
        return isAbsolute(p) ? p : resolve(projectDir, p);
      }
      const content = readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/mu.exec(content);
      if (m) {
        const gitDir = resolve(projectDir, m[1].trim());
        return join(gitDir, 'info', 'exclude');
      }
    }
  } catch {
    return null;
  }
  return null;
}

function resolveGitWorkTreeRoot(projectDir, { env } = {}) {
  const res = runGit(['rev-parse', '--show-toplevel'], { cwd: projectDir, env, allowFailure: true });
  if (res.status === 0 && res.stdout?.trim()) {
    return resolve(res.stdout.trim());
  }
  return resolve(projectDir);
}

function toExcludePattern(projectDir, workTreeRoot, relPath, { platform = process.platform } = {}) {
  const cleanRel = String(relPath ?? '').replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
  if (!cleanRel || cleanRel === '.' || cleanRel.startsWith('../')) return null;
  // When `.git` lives directly in `projectDir`, `cleanRel` is already relative to the worktree root.
  // Avoids Windows 8.3 short-path (`RUNNER~1`) vs long-name (`runneradmin`) mismatches from `git rev-parse`.
  if (existsSync(join(projectDir, '.git'))) {
    return `/${cleanRel}/`;
  }
  const baseReal = safeRealpath(projectDir) ?? resolve(projectDir);
  const rootReal = safeRealpath(workTreeRoot) ?? resolve(workTreeRoot);
  const absTarget = resolve(baseReal, cleanRel);
  const relToRoot = relative(rootReal, absTarget).replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
  if (!relToRoot || relToRoot === '.' || relToRoot.startsWith('../')) return null;
  return `/${relToRoot}/`;
}

function parseExcludeManagedBlock(content) {
  const lines = content.split(/\r?\n/u);
  const startIdx = lines.indexOf(EXCLUDE_START_MARKER);
  const endIdx = lines.indexOf(EXCLUDE_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return { before: content, existingEntries: [], after: '', hasBlock: false };
  }
  const existingEntries = lines.slice(startIdx + 1, endIdx).map(l => l.trim()).filter(Boolean);
  const before = lines.slice(0, startIdx).join('\n').replace(/\n+$/u, '');
  const after = lines.slice(endIdx + 1).join('\n').replace(/^\n+/u, '');
  return { before, existingEntries, after, hasBlock: true };
}

function writeExcludeManagedBlock(excludePath, { before, entries, after }) {
  const unique = [...new Set(entries.map(e => e.trim()).filter(Boolean))].sort();
  const parts = [];
  if (before && before.trim()) parts.push(before.trimEnd());
  if (unique.length > 0) {
    parts.push([EXCLUDE_START_MARKER, ...unique, EXCLUDE_END_MARKER].join('\n'));
  }
  if (after && after.trim()) parts.push(after.trimEnd());
  const next = parts.length ? parts.join('\n\n') + '\n' : '';
  mkdirSync(dirname(excludePath), { recursive: true });
  writeFileSync(excludePath, next, 'utf8');
}

/**
 * Update the marker-delimited Agear block in `<gitdir>/info/exclude` for exact projected subpaths.
 * Skips paths already tracked by `git ls-files` and returns non-blocking notices for them.
 */
export function updateGitInfoExclude(projectDir, { add = [], remove = [], env } = {}) {
  const excludePath = resolveGitExcludePath(projectDir, { env });
  if (!excludePath) return { updated: false, excludePath: null, trackedSkipped: [] };

  const workTreeRoot = resolveGitWorkTreeRoot(projectDir, { env });
  const existingContent = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const { before, existingEntries, after } = parseExcludeManagedBlock(existingContent);
  const entrySet = new Set(existingEntries);
  const trackedSkipped = [];

  for (const rel of remove) {
    const cleanRel = String(rel ?? '').replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    const pat = toExcludePattern(projectDir, workTreeRoot, cleanRel);
    if (pat) entrySet.delete(pat);
    if (cleanRel) entrySet.delete(`/${cleanRel}`);
    if (cleanRel) entrySet.delete(`/${cleanRel}/`);
  }

  for (const rel of add) {
    const cleanRel = String(rel ?? '').replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
    if (!cleanRel) continue;
    const pat = toExcludePattern(projectDir, workTreeRoot, cleanRel);
    if (!pat) continue;
    const ls = runGit(['ls-files', '--', cleanRel], { cwd: projectDir, env, allowFailure: true });
    if (ls.status === 0 && ls.stdout?.trim()) {
      trackedSkipped.push(cleanRel);
      entrySet.delete(pat);
      continue;
    }
    entrySet.add(pat);
  }

  writeExcludeManagedBlock(excludePath, { before, entries: [...entrySet], after });
  return { updated: true, excludePath, trackedSkipped, entries: [...entrySet].sort() };
}

/**
 * Remove the entire managed Agear block (or specific entries) from `.git/info/exclude`.
 */
export function removeGitInfoExclude(projectDir, { paths = null, env } = {}) {
  const excludePath = resolveGitExcludePath(projectDir, { env });
  if (!excludePath || !existsSync(excludePath)) return { updated: false, excludePath };
  if (Array.isArray(paths) && paths.length > 0) {
    return updateGitInfoExclude(projectDir, { remove: paths, env });
  }
  const existingContent = readFileSync(excludePath, 'utf8');
  const { before, after, hasBlock } = parseExcludeManagedBlock(existingContent);
  if (!hasBlock) return { updated: false, excludePath };
  writeExcludeManagedBlock(excludePath, { before, entries: [], after });
  return { updated: true, excludePath };
}
