import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { buildBuiltinSkillMeta, getBuiltinAgearSkill, isBuiltinSkillMeta } from './builtin-skill.mjs';
import { stateDir, userHome, writeJsonAtomic } from './config.mjs';
import { createMemoizedGhAuthCheck, redactGitCredentials, runGit, runGitAsync, stripUrlCredentials, validateGitRefName, validateGitRemoteUrl } from './git.mjs';
import { directoryHash, IGNORED_DIR_NAMES, isValidId, isValidProjectName } from './safety.mjs';
import { safeLstat } from '../hosts/common.mjs';

export const MAX_SKILL_LOCK_BYTES = 2 * 1024 * 1024;

function toSafeMapObject(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor') continue;
    out[k] = v;
  }
  return out;
}

export function isValidUpstreamSkillKey(id, meta = null) {
  if (typeof id !== 'string' || !id) return false;
  if (meta?.project) {
    if (!isValidProjectName(meta.project)) return false;
    const prefix = `project/${meta.project}/`;
    const skillId = meta.skillId || (id.startsWith(prefix) ? id.slice(prefix.length) : id);
    return isValidId(skillId);
  }
  return isValidId(id);
}

export function upstreamsFile(repoDir) {
  return join(repoDir, 'upstreams.json');
}

export function loadUpstreams(repoDir) {
  const file = upstreamsFile(repoDir);
  if (!existsSync(file)) {
    return { version: 1, skills: Object.create(null), extensions: Object.create(null) };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: 1,
      skills: toSafeMapObject(raw.skills),
      extensions: toSafeMapObject(raw.extensions),
    };
  } catch (error) {
    throw new Error(`Invalid upstreams.json at ${file}: ${error.message}`);
  }
}

export function saveUpstreams(repoDir, data) {
  const sortedSkills = Object.create(null);
  for (const [k, v] of Object.entries(data.skills ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (k === '__proto__' || k === 'constructor') continue;
    sortedSkills[k] = v;
  }
  const sortedExtensions = Object.create(null);
  for (const [k, v] of Object.entries(data.extensions ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (k === '__proto__' || k === 'constructor') continue;
    sortedExtensions[k] = v;
  }
  const clean = {
    version: 1,
    skills: sortedSkills,
    ...(Object.keys(sortedExtensions).length ? { extensions: sortedExtensions } : {}),
  };
  writeJsonAtomic(upstreamsFile(repoDir), clean, 0o644);
  return clean;
}

export function upstreamCheckCacheFile() {
  return join(stateDir(), 'upstream-check.json');
}

export function saveUpstreamUpdateCache(repoDir, available = []) {
  try {
    writeJsonAtomic(
      upstreamCheckCacheFile(),
      {
        version: 1,
        repoDir,
        checkedAt: new Date().toISOString(),
        available: available.map(a => ({
          id: a.id,
          source: a.source,
          from: a.from ?? null,
          to: a.to ?? null,
          toCommit: a.toCommit ?? null,
        })),
      },
      0o600,
    );
  } catch {
    // non-fatal cache write
  }
}

const DEFAULT_UPSTREAM_CHECK_TTL_MS = 5 * 60_000;

/**
 * Refresh the local upstream-check cache for tracked GitHub skills via fast bounded-concurrency
 * `git ls-remote`, deduplicated by unique `(url, ref)` and sharing a single memoized `gh auth status` check.
 * Non-fatal: network failures or timeouts are ignored so `status` and TUI remain resilient offline.
 */
export async function refreshUpstreamUpdateCache(repoDir, opts = {}) {
  if (!repoDir || !existsSync(repoDir)) return [];
  let upstreams;
  try {
    upstreams = loadUpstreams(repoDir);
  } catch {
    return [];
  }
  const gitEntries = Object.entries(upstreams.skills ?? {})
    .filter(([id, meta]) => meta && !meta.archived && !isBuiltinSkillMeta(meta) && meta.url && isValidUpstreamSkillKey(id, meta));
  if (!gitEntries.length) {
    return getKnownUpstreamUpdates(repoDir, { hashCache: opts.hashCache });
  }

  const maxAgeMs = opts.maxAgeMs ?? DEFAULT_UPSTREAM_CHECK_TTL_MS;
  if (!opts.force && maxAgeMs > 0) {
    const cacheFile = upstreamCheckCacheFile();
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        const ageMs = Date.now() - Date.parse(cached?.checkedAt ?? '');
        if (cached?.repoDir === repoDir && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < maxAgeMs) {
          return getKnownUpstreamUpdates(repoDir, { hashCache: opts.hashCache });
        }
      } catch {
        // ignore malformed cache
      }
    }
  }

  const repoGroups = new Map();
  for (const [id, meta] of gitEntries) {
    const key = `${meta.url}\0${meta.ref || ''}`;
    if (!repoGroups.has(key)) repoGroups.set(key, { url: meta.url, ref: meta.ref || null, source: meta.source || meta.url, items: [] });
    repoGroups.get(key).items.push([id, meta]);
  }

  const groups = [...repoGroups.values()];
  const parsedConc = Number(opts.concurrency);
  const concurrency = Math.max(1, Math.min(groups.length, Number.isFinite(parsedConc) ? Math.floor(parsedConc) : 6));
  const checkGhAuth = createMemoizedGhAuthCheck({ checkGhAuth: opts.checkGhAuth, env: opts.env });
  const timeout = opts.timeout ?? 5000;
  const available = [];
  let anySucceeded = false;
  let nextIndex = 0;
  let completed = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (nextIndex < groups.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const group = groups[idx];
      try {
        const latestCommit = await resolveRemoteHeadAsync(group.url, group.ref, {
          env: opts.env,
          checkGhAuth,
          timeout,
        });
        anySucceeded = true;
        for (const [id, meta] of group.items) {
          if (!meta.commit || meta.commit !== latestCommit) {
            available.push({
              id,
              source: meta.source,
              from: meta.commit ? meta.commit.slice(0, 8) : 'untracked',
              to: latestCommit.slice(0, 8),
              toCommit: latestCommit,
            });
          }
        }
      } catch {
        // non-fatal offline / timeout
      } finally {
        completed += 1;
        if (opts.onProgress) {
          opts.onProgress({ completed, total: groups.length, source: group.source });
        }
      }
    }
  });
  await Promise.all(workers);

  if (anySucceeded) {
    saveUpstreamUpdateCache(repoDir, available);
  }
  return getKnownUpstreamUpdates(repoDir, { hashCache: opts.hashCache });
}

/**
 * Fast, offline-first list of known upstream updates for `repoDir`:
 *   1. Instant offline check of bundled `builtin:agear` skill(s)
 *   2. Cached GitHub upstream updates from the most recent `agear update --check` (filtered against current upstreams.json)
 */
export function getKnownUpstreamUpdates(repoDir, { hashCache = null } = {}) {
  if (!repoDir || !existsSync(repoDir)) return [];
  let upstreams;
  try {
    upstreams = loadUpstreams(repoDir);
  } catch {
    return [];
  }
  const skills = upstreams.skills ?? {};
  const result = [];
  const seen = new Set();

  // 1. Offline check for bundled built-in agear skill(s)
  for (const [id, meta] of Object.entries(skills)) {
    if (!isBuiltinSkillMeta(meta) || !isValidId(id)) continue;
    try {
      const builtin = getBuiltinAgearSkill();
      const destDir = join(repoDir, 'skills', id);
      const exclude = meta.exclude ?? [];
      const beforeHash = existsSync(destDir) ? directoryHash(destDir, { cache: hashCache }) : null;
      const ignoreRelPaths = new Set(exclude);
      const expectedHash = ignoreRelPaths.size
        ? directoryHash(builtin.dir, { ignoreRelPaths, cache: hashCache })
        : directoryHash(builtin.dir, { cache: hashCache });
      if (beforeHash !== expectedHash) {
        seen.add(id);
        result.push({
          id,
          source: builtin.source,
          from: meta.version ? `v${meta.version}` : (beforeHash?.slice(0, 8) ?? 'missing'),
          to: `v${builtin.version}`,
          toCommit: null,
        });
      }
    } catch {
      // ignore unreadable builtin
    }
  }

  // 2. Cached GitHub upstream check results still applicable to current upstreams.json
  const cacheFile = upstreamCheckCacheFile();
  if (existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (cached?.repoDir === repoDir && Array.isArray(cached.available)) {
        for (const item of cached.available) {
          if (!item?.id || seen.has(item.id)) continue;
          if (!Object.hasOwn(skills, item.id)) continue;
          const meta = skills[item.id];
          if (!meta || meta.archived || isBuiltinSkillMeta(meta)) continue;
          if (!isValidUpstreamSkillKey(item.id, meta)) continue;
          if (item.toCommit && meta.commit === item.toCommit) continue;
          seen.add(item.id);
          result.push({
            id: item.id,
            source: item.source || meta.source,
            from: meta.commit?.slice(0, 8) ?? item.from ?? 'unpinned',
            to: item.to ?? item.toCommit?.slice(0, 8) ?? 'latest',
            toCommit: item.toCommit ?? null,
          });
        }
      }
    } catch {
      // ignore corrupt cache
    }
  }

  return result;
}

export function normalizeRepoSpec(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw new Error('Repository URL or GitHub owner/repo is required.');
  if (trimmed.startsWith('-') || /^ext::/iu.test(trimmed) || /[\u0000-\u001f\u007f\s]/u.test(trimmed)) {
    throw new Error(`Invalid repository specification "${redactGitCredentials(trimmed)}".`);
  }
  const shortMatch = !trimmed.startsWith('.') && !trimmed.startsWith('/')
    ? trimmed.match(/^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+?)(?:\.git)?$/u)
    : null;
  if (shortMatch) {
    const [, owner, repo] = shortMatch;
    if (repo !== '.' && repo !== '..' && !repo.includes('..')) {
      const slug = `${owner}/${repo}`;
      return { source: slug, url: `https://github.com/${slug}.git`, ref: null, subpath: null };
    }
  }
  // GitHub web tree or blob URL:
  //   https://github.com/owner/repo/tree/<ref>[/<subpath...>]
  //   https://github.com/owner/repo/blob/<ref>/<subpath...>/SKILL.md
  const ghTreeMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(tree|blob)\/([^/?#]+)(?:\/([^?#]*))?(?:[?#].*)?$/u.exec(trimmed);
  if (ghTreeMatch) {
    const [, repoSlug, kind, rawRef, rawPath = ''] = ghTreeMatch;
    const [owner, repo] = repoSlug.split('/');
    if (!owner || !repo || owner === '.' || owner === '..' || owner.includes('..') || repo === '.' || repo === '..' || repo.includes('..')) {
      throw new Error(`Invalid GitHub repository "${repoSlug}".`);
    }
    const ref = validateGitRefName(decodeURIComponent(rawRef), 'Git ref');
    const cleanPath = decodeURIComponent(rawPath).replace(/^\/+|\/+$/gu, '');
    let subpath = null;
    if (cleanPath) {
      if (kind === 'blob') {
        const normalizedClean = normalizeSubpath(cleanPath);
        if (cleanPath === 'SKILL.md' || cleanPath.endsWith('/SKILL.md')) {
          subpath = normalizedClean;
        } else {
          const parent = posix.dirname(normalizedClean);
          subpath = parent && parent !== '.' ? normalizeSubpath(parent) : '.';
        }
      } else {
        subpath = normalizeSubpath(cleanPath);
      }
    }
    return {
      source: repoSlug,
      url: `https://github.com/${repoSlug}.git`,
      ref,
      subpath,
    };
  }
  const ghMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:[?#].*)?$/u.exec(trimmed);
  if (ghMatch) {
    const [owner, repo] = ghMatch[1].split('/');
    if (!owner || !repo || owner === '.' || owner === '..' || owner.includes('..') || repo === '.' || repo === '..' || repo.includes('..')) {
      throw new Error(`Invalid GitHub repository "${ghMatch[1]}".`);
    }
    return { source: ghMatch[1], url: `https://github.com/${ghMatch[1]}.git`, ref: null, subpath: null };
  }
  const validated = validateGitRemoteUrl(trimmed);
  const cleanUrl = stripUrlCredentials(validated);
  const cleanSource = redactGitCredentials(stripUrlCredentials(trimmed));
  return {
    source: cleanSource,
    url: cleanUrl,
    ...(validated !== cleanUrl ? { fetchUrl: validated } : {}),
    ref: null,
    subpath: null,
  };
}

function tokenizeShellWords(str) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/u.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Parse user-pasted input for `agear add`, including full `npx skills add ...` commands
 * (either pasted as a single quoted string or passed as separate CLI arguments).
 */
export function parseAddCommandInput(args = [], opts = {}) {
  let tokens = args.map(a => String(a ?? '').trim()).filter(Boolean);
  if (tokens.length === 1 && /\s/u.test(tokens[0])) {
    const split = tokenizeShellWords(tokens[0]);
    if (
      split.length >= 2
      && (/^(?:npx|pnpx|bunx|npm|pnpm|bun)$/u.test(split[0]) || split[0] === 'skills' || split[0] === 'agear')
    ) {
      tokens = split;
    }
  }

  // Strip pasted command prefixes: `npx [-y] skills add`, `pnpx skills add`, `skills add`, `agear add`
  let i = 0;
  if (tokens[i] && /^(?:npx|pnpx|bunx)$/u.test(tokens[i])) {
    i += 1;
    while (tokens[i] && (tokens[i] === '-y' || tokens[i] === '--yes')) i += 1;
  } else if (tokens[i] === 'npm' && tokens[i + 1] === 'exec') {
    i += 2;
    while (tokens[i] && (tokens[i] === '-y' || tokens[i] === '--yes' || tokens[i] === '--')) i += 1;
  }
  if ((tokens[i] === 'skills' || tokens[i] === 'skills@latest' || tokens[i] === 'agear')
    && (tokens[i + 1] === 'add' || tokens[i + 1] === 'install' || tokens[i + 1] === 'i')) {
    i += 2;
  }
  tokens = tokens.slice(i);

  let spec = null;
  let name = opts.name ?? opts.skill ?? null;
  let ref = opts.ref ?? null;
  let subpath = opts.subpath ?? null;
  let project = opts.project ?? null;
  const exclude = Array.isArray(opts.exclude) ? [...opts.exclude] : [];

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok === '--skill' || tok === '-s' || tok === '--name') {
      name = tokens[++idx] ?? name;
    } else if (tok.startsWith('--skill=')) {
      name = tok.slice('--skill='.length) || name;
    } else if (tok.startsWith('--name=')) {
      name = tok.slice('--name='.length) || name;
    } else if (tok === '--ref' || tok === '--branch') {
      ref = tokens[++idx] ?? ref;
    } else if (tok.startsWith('--ref=')) {
      ref = tok.slice('--ref='.length) || ref;
    } else if (tok.startsWith('--branch=')) {
      ref = tok.slice('--branch='.length) || ref;
    } else if (tok === '--subpath') {
      subpath = tokens[++idx] ?? subpath;
    } else if (tok.startsWith('--subpath=')) {
      subpath = tok.slice('--subpath='.length) || subpath;
    } else if (tok === '--project') {
      project = tokens[++idx] ?? project;
    } else if (tok.startsWith('--project=')) {
      project = tok.slice('--project='.length) || project;
    } else if (tok === '--exclude') {
      const val = tokens[++idx];
      if (val) exclude.push(...val.split(',').map(s => s.trim()).filter(Boolean));
    } else if (tok.startsWith('--exclude=')) {
      const val = tok.slice('--exclude='.length);
      if (val) exclude.push(...val.split(',').map(s => s.trim()).filter(Boolean));
    } else if (tok === '-a' || tok === '--agent') {
      idx += 1; // ignore agent selector from pasted npx skills command
    } else if (tok === '-g' || tok === '--global' || tok === '-y' || tok === '--yes' || tok === '--copy' || tok === '--all') {
      // ignore harmless npx skills flags
    } else if (!tok.startsWith('-') && !spec) {
      spec = tok;
    }
  }

  if (spec && !spec.includes('://') && !spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('~') && !/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/u.test(spec)) {
    const atSkillMatch = /^([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]+)@([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/u.exec(spec);
    if (atSkillMatch) {
      spec = atSkillMatch[1];
      if (!name) name = atSkillMatch[2];
    }
  }

  return { spec, name, ref, subpath, project, exclude };
}
export function normalizeSubpath(skillPath) {
  if (!skillPath || skillPath === '.' || skillPath === 'SKILL.md') return '.';
  if (typeof skillPath !== 'string' || skillPath.includes('\0')) {
    throw new Error('Invalid skill subpath.');
  }
  const cleaned = skillPath
    .replace(/\\/gu, '/')
    .replace(/\/{2,}/gu, '/')
    .replace(/^\/+|\/+$/gu, '');
  if (!cleaned || cleaned === '.' || cleaned === 'SKILL.md') return '.';
  const rawSegments = cleaned.split('/');
  if (rawSegments.some(s => !s || s === '..')) {
    throw new Error(`Invalid skill subpath "${skillPath}": path traversal ("..") is not allowed.`);
  }
  const segments = rawSegments.filter(s => s !== '.');
  if (!segments.length) return '.';
  const normalized = segments.join('/');
  if (normalized === 'SKILL.md') return '.';
  if (normalized.endsWith('/SKILL.md')) {
    return posix.dirname(normalized) || '.';
  }
  return normalized;
}

/**
 * Resolve a subpath strictly inside a cloned upstream repository directory, rejecting traversal or symlink escapes.
 */
export function resolveCloneSubdir(cloneDir, subpath = '.') {
  const sub = normalizeSubpath(subpath);
  const cloneRoot = realpathSync(cloneDir);
  const candidate = sub === '.' ? cloneRoot : resolve(cloneRoot, sub);
  const rel = relative(cloneRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Subpath "${subpath}" escapes upstream repository.`);
  }
  let stat = null;
  try {
    stat = lstatSync(candidate);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (stat) {
    if (stat.isSymbolicLink()) {
      throw new Error(`Subpath "${subpath}" escapes upstream repository via symlink.`);
    }
    const realCand = realpathSync(candidate);
    if (realCand !== cloneRoot && !realCand.startsWith(cloneRoot + sep)) {
      throw new Error(`Subpath "${subpath}" escapes upstream repository via symlink.`);
    }
    const mdPath = join(candidate, 'SKILL.md');
    let mdStat = null;
    try {
      mdStat = lstatSync(mdPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (mdStat && (mdStat.isSymbolicLink() || !mdStat.isFile())) {
      throw new Error(`SKILL.md at subpath "${subpath}" must be a regular file inside the repository.`);
    }
  }
  return { sub, dir: candidate };
}

function parseRemoteHeadStdout(stdout, url, targetRef) {
  const firstLine = stdout.split('\n').map(l => l.trim()).find(Boolean);
  if (!firstLine) {
    throw new Error(`Could not resolve ref "${targetRef}" on ${redactGitCredentials(url)}`);
  }
  return firstLine.split(/\s+/u)[0];
}

function prepareShallowClone(url, ref = null) {
  const validUrl = validateGitRemoteUrl(url);
  const validRef = ref ? validateGitRefName(ref, 'Git ref') : null;
  const dir = mkdtempSync(join(tmpdir(), 'agear-upstream-'));
  const args = ['-c', 'core.autocrlf=false', 'clone', '--depth', '1'];
  if (validRef) args.push('--branch', validRef);
  args.push('--', validUrl, dir);
  return { dir, args, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function resolveRemoteHead(url, ref = null, opts = {}) {
  const validUrl = validateGitRemoteUrl(url);
  const targetRef = ref ? validateGitRefName(ref, 'Git ref') : 'HEAD';
  const res = runGit(['ls-remote', '--', validUrl, targetRef], { timeout: 30_000, ...opts });
  return parseRemoteHeadStdout(res.stdout, validUrl, targetRef);
}

/** Resolve a remote Git reference commit SHA asynchronously without blocking the event loop. */
export async function resolveRemoteHeadAsync(url, ref = null, opts = {}) {
  const validUrl = validateGitRemoteUrl(url);
  const targetRef = ref ? validateGitRefName(ref, 'Git ref') : 'HEAD';
  const res = await runGitAsync(['ls-remote', '--', validUrl, targetRef], { timeout: 30_000, ...opts });
  return parseRemoteHeadStdout(res.stdout, validUrl, targetRef);
}

export function shallowClone(url, ref = null, opts = {}) {
  const { dir, args, cleanup } = prepareShallowClone(url, ref);
  try {
    runGit(args, { timeout: 120_000, ...opts });
    const commit = runGit(['rev-parse', 'HEAD'], { cwd: dir, env: opts.env }).stdout.trim();
    return { dir, commit, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Perform a shallow clone into a temporary directory asynchronously without blocking the event loop. */
export async function shallowCloneAsync(url, ref = null, opts = {}) {
  const { dir, args, cleanup } = prepareShallowClone(url, ref);
  try {
    await runGitAsync(args, { timeout: 120_000, ...opts });
    const commit = (await runGitAsync(['rev-parse', 'HEAD'], { cwd: dir, env: opts.env })).stdout.trim();
    return { dir, commit, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

function isRegularFile(filePath) {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function discoverSkillsInClone(cloneDir, explicitSubpath = null) {
  const results = [];

  if (explicitSubpath) {
    const { sub, dir: full } = resolveCloneSubdir(cloneDir, explicitSubpath);
    if (!isRegularFile(join(full, 'SKILL.md'))) {
      throw new Error(`No SKILL.md found at subpath "${sub}" in upstream repository.`);
    }
    const id = parseSkillName(join(full, 'SKILL.md')) || (sub === '.' ? null : sub.split('/').at(-1));
    results.push({ id, subpath: sub, dir: full });
    return results;
  }

  // 1. Check repo root
  if (isRegularFile(join(cloneDir, 'SKILL.md'))) {
    const id = parseSkillName(join(cloneDir, 'SKILL.md'));
    results.push({ id, subpath: '.', dir: cloneDir });
    return results;
  }

  // 2. Recursively search up to depth 3 for SKILL.md (covers skills/<id>, skills/<group>/<id>, etc.)
  function walk(current, relPrefix, depth) {
    if (depth > 3) return;
    for (const name of readdirSync(current).sort()) {
      if (name.startsWith('.') || IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(current, name);
      const stat = lstatSync(full);
      if (!stat.isDirectory()) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isRegularFile(join(full, 'SKILL.md'))) {
        const id = parseSkillName(join(full, 'SKILL.md')) || name;
        results.push({ id, subpath: rel, dir: full });
      } else {
        walk(full, rel, depth + 1);
      }
    }
  }

  walk(cloneDir, '', 1);
  return results;
}

export function parseSkillName(skillMdPath) {
  try {
    const text = readFileSync(skillMdPath, 'utf8');
    const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1];
    const match = fm?.match(/^name:\s*["']?([a-z0-9][a-z0-9_-]*)["']?\s*$/mu);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function copyUpstreamTree(srcDir, dstDir, excludeTop = []) {
  const excludeSet = new Set([...IGNORED_DIR_NAMES, ...excludeTop]);
  rmSync(dstDir, { recursive: true, force: true });
  mkdirSync(dstDir, { recursive: true, mode: 0o755 });

  function walk(src, dst, isRoot) {
    for (const name of readdirSync(src).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      if (isRoot && excludeSet.has(name)) continue;
      const srcPath = join(src, name);
      const dstPath = join(dst, name);
      const stat = lstatSync(srcPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        mkdirSync(dstPath, { recursive: true, mode: 0o755 });
        walk(srcPath, dstPath, false);
      } else if (stat.isFile()) {
        mkdirSync(dirname(dstPath), { recursive: true, mode: 0o755 });
        copyFileSync(srcPath, dstPath);
        if (stat.mode & 0o100) chmodSync(dstPath, 0o755);
      }
    }
  }

  walk(srcDir, dstDir, true);
  return directoryHash(dstDir);
}

/**
 * Copy the bundled `builtin:agear` companion skill into `repoDir` and record its
 * canonical entry in `upstreams.json`.
 */
export function installBuiltinAgearSkill(repoDir, {
  id = null,
  project = null,
  exclude = [],
  targetBase = null,
  save = true,
} = {}) {
  const builtin = getBuiltinAgearSkill();
  const skillId = id || builtin.id;
  const destBase = targetBase ?? join(repoDir, 'skills');
  const dest = join(destBase, skillId);
  const treeHash = copyUpstreamTree(builtin.dir, dest, exclude);
  const upstreams = loadUpstreams(repoDir);
  const upKey = project ? `project/${project}/${skillId}` : skillId;
  const meta = buildBuiltinSkillMeta(builtin, { treeHash, exclude, project, skillId });
  upstreams.skills[upKey] = meta;
  if (save) saveUpstreams(repoDir, upstreams);
  return { builtin, id: skillId, dest, treeHash, upstreams, upKey, meta };
}

/** Default `npx skills` lockfile path (`~/.agents/.skill-lock.json`), shared by `upstream import-lock` and auto-adopt. */
export function defaultSkillLockPath() {
  return join(userHome(), '.agents', '.skill-lock.json');
}

/** Standard project-level `npx skills` lockfile paths, checked strictly in order. */
export function projectSkillLockPaths(projectRoot) {
  if (!projectRoot) return [];
  return [
    join(projectRoot, 'skills-lock.json'),
    join(projectRoot, '.agents', '.skill-lock.json'),
  ];
}

function readStandardSkillLock(lockFilePath, { strict = false } = {}) {
  if (!lockFilePath) return null;
  let st;
  try {
    st = safeLstat(lockFilePath);
  } catch {
    return null;
  }
  if (!st || !st.isFile() || st.size > MAX_SKILL_LOCK_BYTES) return null;
  const raw = JSON.parse(readFileSync(lockFilePath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.version !== undefined) {
    if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) {
      return null;
    }
  } else if (strict) {
    return null;
  }
  if (!raw.skills || typeof raw.skills !== 'object' || Array.isArray(raw.skills)) {
    return null;
  }
  return raw.skills;
}

function lockEntryToUpstream(entry, previous = null, { project = null, skillId = null, skillDir = null } = {}) {
  try {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const rawUrl = entry.sourceUrl || (entry.source ? normalizeRepoSpec(entry.source).url : null);
    if (!rawUrl) return null;
    const url = stripUrlCredentials(validateGitRemoteUrl(rawUrl));
    const source = entry.source
      ? redactGitCredentials(stripUrlCredentials(entry.source))
      : normalizeRepoSpec(url).source;
    const ref = entry.ref
      ? validateGitRefName(String(entry.ref), 'Git ref')
      : (previous?.ref ?? null);
    const rawCommit = typeof entry.commit === 'string' ? entry.commit.trim().toLowerCase() : '';
    const commit = /^[0-9a-f]{7,40}$/u.test(rawCommit) ? rawCommit : (previous?.commit ?? null);
    const exclude = Array.isArray(previous?.exclude) ? previous.exclude : [];
    const treeHash = previous?.treeHash ?? (
      skillDir && existsSync(skillDir)
        ? directoryHash(skillDir, exclude.length ? { ignoreRelPaths: new Set(exclude) } : {})
        : null
    );
    return {
      source,
      url,
      subpath: normalizeSubpath(entry.skillPath ?? entry.subpath ?? null),
      ref,
      commit,
      ...(treeHash ? { treeHash } : {}),
      skillFolderHash: entry.skillFolderHash ?? entry.computedHash ?? null,
      exclude,
      ...(project ? { project, skillId } : {}),
      updatedAt: entry.updatedAt ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function isGithubLockEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.sourceType) return entry.sourceType === 'github';
  if (typeof entry.sourceUrl === 'string' && /github\.com[/:]/u.test(entry.sourceUrl)) return true;
  return typeof entry.source === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(entry.source);
}

/**
 * Record GitHub upstreams from the `npx skills` lockfile for freshly adopted/imported global skills.
 * Never overwrites an existing upstreams.json entry; silently returns [] when the lockfile is absent or unreadable.
 */
export function inheritUpstreamsFromLock(repoDir, ids, lockFilePath = defaultSkillLockPath()) {
  if (!ids?.length || !existsSync(lockFilePath)) return [];
  let lockSkills;
  try {
    lockSkills = readStandardSkillLock(lockFilePath, { strict: false });
  } catch {
    return [];
  }
  if (!lockSkills) return [];
  const upstreams = loadUpstreams(repoDir);
  const inherited = [];
  for (const id of ids) {
    if (!isValidId(id) || Object.hasOwn(upstreams.skills, id)) continue;
    const entry = lockSkills[id];
    if (!isGithubLockEntry(entry)) continue;
    const skillDir = join(repoDir, 'skills', id);
    if (!existsSync(join(skillDir, 'SKILL.md'))) continue;
    const record = lockEntryToUpstream(entry, null, { skillDir });
    if (!record) continue;
    upstreams.skills[id] = record;
    inherited.push({ id, source: record.source, subpath: record.subpath });
  }
  if (inherited.length) saveUpstreams(repoDir, upstreams);
  return inherited;
}

/**
 * Record GitHub upstreams from standard project `npx skills` lockfiles (`skills-lock.json` and
 * `.agents/.skill-lock.json`) for freshly imported/adopted project skills.
 * Never guesses absent lockfiles or overwrites existing upstreams.json entries.
 */
export function inheritProjectUpstreamsFromLock(repoDir, projectName, projectRoot, ids, lockFilePaths = null) {
  if (!isValidProjectName(projectName) || !projectRoot || !ids?.length) return [];
  const candidates = lockFilePaths ?? projectSkillLockPaths(projectRoot);
  const lockMaps = [];
  for (const candidate of candidates) {
    try {
      const skillsMap = readStandardSkillLock(candidate, { strict: true });
      if (skillsMap) lockMaps.push(skillsMap);
    } catch {
      // Ignore unreadable or non-standard lockfiles silently.
    }
  }
  if (!lockMaps.length) return [];

  const upstreams = loadUpstreams(repoDir);
  const inherited = [];
  for (const id of ids) {
    if (!isValidId(id)) continue;
    const upKey = `project/${projectName}/${id}`;
    if (Object.hasOwn(upstreams.skills, upKey)) continue;
    let entry = null;
    for (const skillsMap of lockMaps) {
      if (Object.hasOwn(skillsMap, id)) {
        entry = skillsMap[id];
        break;
      }
    }
    if (!isGithubLockEntry(entry)) continue;
    const skillDir = join(repoDir, 'projects', projectName, 'skills', id);
    if (!existsSync(join(skillDir, 'SKILL.md'))) continue;
    const record = lockEntryToUpstream(entry, null, { project: projectName, skillId: id, skillDir });
    if (!record) continue;
    upstreams.skills[upKey] = record;
    inherited.push({ id: upKey, project: projectName, skillId: id, source: record.source, subpath: record.subpath });
  }
  if (inherited.length) saveUpstreams(repoDir, upstreams);
  return inherited;
}

export function importFromSkillLock(repoDir, lockFilePath, { project = null } = {}) {
  if (project && !isValidProjectName(project)) {
    throw new Error(`Invalid project name "${project}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  if (!existsSync(lockFilePath)) {
    throw new Error(`Skill lockfile not found: ${lockFilePath}`);
  }
  const lockSkills = readStandardSkillLock(lockFilePath, { strict: false });
  if (!lockSkills) {
    throw new Error(`Invalid skill lockfile format: ${lockFilePath}`);
  }
  const upstreams = loadUpstreams(repoDir);
  const imported = [];
  const skipped = [];

  for (const [id, entry] of Object.entries(lockSkills)) {
    if (!isValidId(id)) continue;
    const localSkillDir = project
      ? join(repoDir, 'projects', project, 'skills', id)
      : join(repoDir, 'skills', id);
    const upKey = project ? `project/${project}/${id}` : id;
    if (!existsSync(join(localSkillDir, 'SKILL.md'))) {
      skipped.push({ id: upKey, reason: 'not-in-repo' });
      continue;
    }
    const record = lockEntryToUpstream(entry, upstreams.skills[upKey], {
      project,
      skillId: project ? id : null,
      skillDir: localSkillDir,
    });
    if (!record) {
      skipped.push({ id: upKey, reason: 'missing-url' });
      continue;
    }
    upstreams.skills[upKey] = record;
    imported.push({
      id: upKey,
      ...(project ? { project, skillId: id } : {}),
      source: record.source,
      subpath: record.subpath,
    });
  }

  saveUpstreams(repoDir, upstreams);
  return { imported, skipped };
}
