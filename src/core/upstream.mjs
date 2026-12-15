import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { writeJsonAtomic } from './config.mjs';
import { runGit, runGitAsync } from './git.mjs';
import { directoryHash, IGNORED_DIR_NAMES, isValidId } from './safety.mjs';

export function upstreamsFile(repoDir) {
  return join(repoDir, 'upstreams.json');
}

export function loadUpstreams(repoDir) {
  const file = upstreamsFile(repoDir);
  if (!existsSync(file)) {
    return { version: 1, skills: {}, extensions: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: 1,
      skills: raw.skills && typeof raw.skills === 'object' ? raw.skills : {},
      extensions: raw.extensions && typeof raw.extensions === 'object' ? raw.extensions : {},
    };
  } catch (error) {
    throw new Error(`Invalid upstreams.json at ${file}: ${error.message}`);
  }
}

export function saveUpstreams(repoDir, data) {
  const sortedSkills = Object.fromEntries(
    Object.entries(data.skills ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  const sortedExtensions = Object.fromEntries(
    Object.entries(data.extensions ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  const clean = {
    version: 1,
    skills: sortedSkills,
    ...(Object.keys(sortedExtensions).length ? { extensions: sortedExtensions } : {}),
  };
  writeJsonAtomic(upstreamsFile(repoDir), clean, 0o644);
  return clean;
}

export function normalizeRepoSpec(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw new Error('Repository URL or GitHub owner/repo is required.');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(trimmed)) {
    return { source: trimmed, url: `https://github.com/${trimmed}.git` };
  }
  const ghMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(trimmed);
  if (ghMatch) {
    return { source: ghMatch[1], url: `https://github.com/${ghMatch[1]}.git` };
  }
  return { source: trimmed, url: trimmed };
}

export function normalizeSubpath(skillPath) {
  if (!skillPath || skillPath === '.' || skillPath === 'SKILL.md') return '.';
  const cleaned = skillPath.replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (cleaned === 'SKILL.md') return '.';
  if (cleaned.endsWith('/SKILL.md')) {
    return posix.dirname(cleaned) || '.';
  }
  return cleaned;
}

function parseRemoteHeadStdout(stdout, url, targetRef) {
  const firstLine = stdout.split('\n').map(l => l.trim()).find(Boolean);
  if (!firstLine) {
    throw new Error(`Could not resolve ref "${targetRef}" on ${url}`);
  }
  return firstLine.split(/\s+/u)[0];
}

function prepareShallowClone(url, ref = null) {
  const dir = mkdtempSync(join(tmpdir(), 'agear-upstream-'));
  const args = ['clone', '--depth', '1'];
  if (ref) args.push('--branch', ref);
  args.push(url, dir);
  return { dir, args, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function resolveRemoteHead(url, ref = null, opts = {}) {
  const targetRef = ref || 'HEAD';
  const res = runGit(['ls-remote', url, targetRef], { timeout: 30_000, ...opts });
  return parseRemoteHeadStdout(res.stdout, url, targetRef);
}

/** Resolve a remote Git reference commit SHA asynchronously without blocking the event loop. */
export async function resolveRemoteHeadAsync(url, ref = null, opts = {}) {
  const targetRef = ref || 'HEAD';
  const res = await runGitAsync(['ls-remote', url, targetRef], { timeout: 30_000, ...opts });
  return parseRemoteHeadStdout(res.stdout, url, targetRef);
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

export function discoverSkillsInClone(cloneDir, explicitSubpath = null) {
  const results = [];

  if (explicitSubpath) {
    const sub = normalizeSubpath(explicitSubpath);
    const full = sub === '.' ? cloneDir : join(cloneDir, sub);
    if (!existsSync(join(full, 'SKILL.md'))) {
      throw new Error(`No SKILL.md found at subpath "${sub}" in upstream repository.`);
    }
    const id = parseSkillName(join(full, 'SKILL.md')) || (sub === '.' ? null : sub.split('/').at(-1));
    results.push({ id, subpath: sub, dir: full });
    return results;
  }

  // 1. Check repo root
  if (existsSync(join(cloneDir, 'SKILL.md'))) {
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
      if (existsSync(join(full, 'SKILL.md'))) {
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

export function importFromSkillLock(repoDir, lockFilePath) {
  if (!existsSync(lockFilePath)) {
    throw new Error(`Skill lockfile not found: ${lockFilePath}`);
  }
  const raw = JSON.parse(readFileSync(lockFilePath, 'utf8'));
  const lockSkills = raw?.skills && typeof raw.skills === 'object' ? raw.skills : {};
  const upstreams = loadUpstreams(repoDir);
  const imported = [];
  const skipped = [];

  for (const [id, entry] of Object.entries(lockSkills)) {
    if (!isValidId(id)) continue;
    const localSkillDir = join(repoDir, 'skills', id);
    if (!existsSync(join(localSkillDir, 'SKILL.md'))) {
      skipped.push({ id, reason: 'not-in-repo' });
      continue;
    }
    const url = entry.sourceUrl || (entry.source ? normalizeRepoSpec(entry.source).url : null);
    if (!url) {
      skipped.push({ id, reason: 'missing-url' });
      continue;
    }
    const source = entry.source || normalizeRepoSpec(url).source;
    const subpath = normalizeSubpath(entry.skillPath);
    upstreams.skills[id] = {
      source,
      url,
      subpath,
      ref: null,
      commit: upstreams.skills[id]?.commit ?? null,
      skillFolderHash: entry.skillFolderHash ?? null,
      exclude: upstreams.skills[id]?.exclude ?? [],
      updatedAt: entry.updatedAt ?? new Date().toISOString(),
    };
    imported.push({ id, source, subpath });
  }

  saveUpstreams(repoDir, upstreams);
  return { imported, skipped };
}
