import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isSkillIgnored, PROJECT_SKILL_TARGET_PRESETS, userHome } from './config.mjs';
import { prepareCommandSpawn } from './exec.mjs';
import { resolveGitBin } from './git.mjs';
import { directoryHash, IGNORED_DIR_NAMES, isValidId } from './safety.mjs';
import { icon, style } from './ui.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { discoverRepoProjectSkillEntries, isSafeChildRelativePath } from '../hosts/projects.mjs';
import { discoverRepoSkillEntries } from '../hosts/skills.mjs';

export const MAX_SKILL_MD_BYTES = 1024 * 1024;

function normalizePathKey(p, platform = process.platform) {
  const real = safeRealpath(p) ?? resolve(p);
  return platform === 'win32' ? real.toLowerCase() : real;
}

function isSameOrInsideDir(candidate, ancestor, { platform = process.platform } = {}) {
  if (!candidate || !ancestor) return false;
  const candKey = normalizePathKey(candidate, platform);
  const ancKey = normalizePathKey(ancestor, platform);
  if (candKey === ancKey) return true;
  return isSafeChildRelativePath(relative(ancKey, candKey));
}

function sha256Hex(buffer) {
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

/**
 * Walk a skill directory tree (skipping ignored directories and symlinks) and return the
 * latest regular-file mtime as an ISO-8601 UTC string.
 */
export function latestTreeMtimeIso(dirPath, { maxDepth = 16, fallbackMs = null } = {}) {
  let maxMs = Number.isFinite(fallbackMs) ? fallbackMs : NaN;
  const record = ms => {
    if (Number.isFinite(ms) && (!Number.isFinite(maxMs) || ms > maxMs)) {
      maxMs = ms;
    }
  };

  function walk(current, depth) {
    if (depth > maxDepth) return;
    let names;
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(current, name);
      let st;
      try {
        st = safeLstat(full);
      } catch {
        continue;
      }
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile()) {
        record(st.mtimeMs);
      }
    }
  }

  if (dirPath) {
    walk(dirPath, 0);
    if (!Number.isFinite(maxMs)) {
      try {
        const rootStat = safeLstat(dirPath);
        if (rootStat) record(rootStat.mtimeMs);
      } catch {
        // ignore unreadable dir
      }
    }
  }
  return Number.isFinite(maxMs) ? new Date(maxMs).toISOString() : null;
}

/**
 * Resolve the last-updated UTC timestamp for a global skill in `<repo>/skills/<id>`,
 * preferring Git commit date and falling back cleanly to the directory tree's max file mtime.
 */
export function resolveGlobalSkillMtime(repoDir, skillId, globalSkillDir, { env = process.env } = {}) {
  try {
    if (repoDir && skillId) {
      const spec = prepareCommandSpawn(
        resolveGitBin(env),
        ['log', '-1', '--format=%cI', '--', `skills/${skillId}`],
        { env },
      );
      const res = spawnSync(spec.command, spec.args, {
        cwd: repoDir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 5000,
        env,
        ...spec.options,
      });
      const iso = (!res.error && res.status === 0 ? (res.stdout || '') : '').trim();
      const ms = iso ? Date.parse(iso) : NaN;
      if (!res.error && res.status === 0 && Number.isFinite(ms)) {
        return { mtime: new Date(ms).toISOString(), source: 'git' };
      }
    }
  } catch {
    // Fall back to filesystem mtime below
  }
  return { mtime: latestTreeMtimeIso(globalSkillDir), source: 'fs' };
}

function formatShortUtcDate(iso) {
  if (typeof iso !== 'string' || !iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

function formatDivergedDatesHint(item) {
  if (item?.content !== 'diverged') return '';
  const localDate = formatShortUtcDate(item.local_mtime);
  const globalDate = formatShortUtcDate(item.global_mtime);
  if (!localDate && !globalDate) return '';
  return `(local ${localDate ?? 'unknown'} vs global ${globalDate ?? 'unknown'})`;
}

function resolveSafeSkillDir(cwd, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let cur = cwd;
  for (const part of parts) {
    cur = join(cur, part);
    const st = safeLstat(cur);
    if (!st) return null;
    if (st.isSymbolicLink()) {
      const resolved = safeRealpath(cur);
      if (!resolved || !safeLstat(resolved)?.isDirectory()) return null;
      cur = resolved;
    } else if (!st.isDirectory()) {
      return null;
    }
  }
  return safeRealpath(cur);
}

/**
 * Read-only detection of unbound workspace skills under `cwd` whose directory name matches
 * a global/repo skill ID. Scans only one level under project-level skill directories.
 */
export function detectDuplicateWorkspaceSkills(repoDir, cfg, {
  cwd = process.cwd(),
  platform = process.platform,
  repoSkills = null,
  env = process.env,
} = {}) {
  if (!repoDir || !cwd || !existsSync(cwd)) return [];
  const cwdReal = safeRealpath(cwd);
  if (!cwdReal) return [];
  const cwdKey = normalizePathKey(cwdReal, platform);

  // Skip $HOME (both HOME env and OS homedir).
  if (cwdKey === normalizePathKey(userHome(), platform) || cwdKey === normalizePathKey(homedir(), platform)) {
    return [];
  }

  // Skip when inside the Agear sync workspace itself.
  if (isSameOrInsideDir(cwdReal, repoDir, { platform })) {
    return [];
  }

  // Skip when inside any bound project.
  for (const localDir of Object.values(cfg?.projects ?? {})) {
    if (isSameOrInsideDir(cwdReal, localDir, { platform })) {
      return [];
    }
  }

  // Fast exit before inspecting global skills if no preset project skill dir exists under cwd.
  const candidatePresetDirs = [];
  for (const preset of PROJECT_SKILL_TARGET_PRESETS) {
    const dirPath = join(cwdReal, preset.rel);
    if (!safeLstat(dirPath) && !safeLstat(join(cwdReal, preset.detectDir))) continue;
    const realDir = resolveSafeSkillDir(cwdReal, preset.rel);
    if (realDir) {
      candidatePresetDirs.push({ rel: preset.rel, dirPath, realDir });
    }
  }
  if (!candidatePresetDirs.length) return [];

  const entries = repoSkills ?? discoverRepoSkillEntries(repoDir);
  if (!entries.length) return [];
  const globalSkillMap = new Map(entries.map(e => [e.id, e.path]));

  const globalTargetRealSet = new Set();
  for (const target of [...(cfg?.skillTargets ?? []), join(repoDir, 'skills')]) {
    const realTarget = safeRealpath(target);
    if (realTarget) {
      globalTargetRealSet.add(normalizePathKey(realTarget, platform));
    }
  }

  const hits = [];
  const seenPhysicalSkillMds = new Set();

  for (const { rel: presetRel, realDir } of candidatePresetDirs) {
    const dirKey = normalizePathKey(realDir, platform);
    if (globalTargetRealSet.has(dirKey) || isSameOrInsideDir(realDir, repoDir, { platform })) {
      continue;
    }

    let names;
    try {
      names = readdirSync(realDir).sort();
    } catch {
      continue;
    }

    for (const name of names) {
      if (name.startsWith('.') || name === 'node_modules' || !isValidId(name)) continue;
      if (!globalSkillMap.has(name)) continue;
      if (isSkillIgnored(cfg?.ignoredSkills, { id: name })) continue;

      const entryPath = join(realDir, name);
      const entryStat = safeLstat(entryPath);
      if (!entryStat) continue;

      let resolvedEntry = entryPath;
      if (entryStat.isSymbolicLink()) {
        resolvedEntry = safeRealpath(entryPath);
        if (!resolvedEntry) continue;
        if (isSameOrInsideDir(resolvedEntry, repoDir, { platform })) continue;
      }
      if (!safeLstat(resolvedEntry)?.isDirectory()) continue;

      const localSkillMdPath = join(resolvedEntry, 'SKILL.md');
      const localMdLstat = safeLstat(localSkillMdPath);
      if (!localMdLstat) continue;
      const localMdReal = localMdLstat.isSymbolicLink() ? safeRealpath(localSkillMdPath) : localSkillMdPath;
      if (!localMdReal) continue;

      const localMdKey = normalizePathKey(localMdReal, platform);
      if (seenPhysicalSkillMds.has(localMdKey)) continue;

      const localMdStat = safeLstat(localMdReal);
      if (!localMdStat || !localMdStat.isFile() || localMdStat.size > MAX_SKILL_MD_BYTES) continue;

      const globalSkillMdPath = join(globalSkillMap.get(name), 'SKILL.md');
      const globalMdReal = safeRealpath(globalSkillMdPath);
      if (!globalMdReal) continue;
      const globalMdStat = safeLstat(globalMdReal);
      if (!globalMdStat || !globalMdStat.isFile() || globalMdStat.size > MAX_SKILL_MD_BYTES) continue;

      let localBuf;
      let globalBuf;
      try {
        localBuf = readFileSync(localMdReal);
        if (localBuf.length > MAX_SKILL_MD_BYTES) continue;
        globalBuf = readFileSync(globalMdReal);
        if (globalBuf.length > MAX_SKILL_MD_BYTES) continue;
      } catch {
        continue;
      }

      seenPhysicalSkillMds.add(localMdKey);
      const localHash = sha256Hex(localBuf);
      const globalHash = sha256Hex(globalBuf);
      const content = localHash === globalHash ? 'identical' : 'diverged';
      const relPath = `${presetRel}/${name}/SKILL.md`.replace(/\\/gu, '/');
      const localMtime = latestTreeMtimeIso(resolvedEntry, { fallbackMs: localMdStat.mtimeMs });
      const { mtime: globalMtime, source: globalMtimeSource } = resolveGlobalSkillMtime(
        repoDir,
        name,
        globalSkillMap.get(name),
        { env },
      );

      hits.push({
        id: name,
        path: relPath,
        content,
        local_hash: localHash,
        global_hash: globalHash,
        local_mtime: localMtime,
        global_mtime: globalMtime,
        global_mtime_source: globalMtimeSource,
      });
    }
  }

  return hits.sort((a, b) => (
    a.id !== b.id ? (a.id < b.id ? -1 : 1) : (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  ));
}

/** Format duplicate workspace skill hits as readable strings for JSON `warnings[]`. */
export function formatDuplicateWorkspaceSkillWarnings(items) {
  if (!Array.isArray(items) || !items.length) return [];
  return items.map(item => (
    `Duplicate workspace skill "${item.id}" (${item.path}): content `
    + `${item.content === 'identical' ? 'matches' : 'differs from'} global; `
    + 'workspace is not bound to Agear and local files were not changed.'
  ));
}

/** Format duplicate workspace skill hits for human terminal output. */
export function formatDuplicateWorkspaceSkillsText(items, { limit = 5 } = {}) {
  if (!Array.isArray(items) || !items.length) return '';

  if (items.length === 1) {
    const item = items[0];
    const verb = item.content === 'identical' ? 'matches' : 'differs from';
    const dateHint = formatDivergedDatesHint(item);
    return [
      `${icon.warn()} ${style.yellow(`Duplicate workspace skill: ${item.id} (${item.path})`)}`,
      `  Content ${verb} the global ${item.id}; this workspace is not bound to Agear and local files were not changed.${dateHint ? ` ${style.dim(dateHint)}` : ''}`,
      `  Next: bind it with ${style.cmd('`agear project add .`')}, or rename/remove the local copy.`,
    ].join('\n');
  }

  const shown = Number.isFinite(limit) ? items.slice(0, limit) : items;
  const idWidth = Math.max(...shown.map(item => item.id.length));
  const pathWidth = Math.max(...shown.map(item => item.path.length));
  const lines = [
    `${icon.warn()} ${style.yellow('Duplicate workspace skills found (not bound to Agear; files left untouched):')}`,
  ];
  for (const item of shown) {
    const statusText = item.content === 'identical' ? 'matches global' : 'differs from global';
    const statusStyled = item.content === 'identical' ? style.dim(statusText) : style.yellow(statusText);
    const dateHint = formatDivergedDatesHint(item);
    lines.push(`  - ${style.white(item.id.padEnd(idWidth))}  ${style.path(item.path.padEnd(pathWidth))}  ${statusStyled}${dateHint ? `  ${style.dim(dateHint)}` : ''}`);
  }
  if (items.length > shown.length) {
    lines.push(`  ${style.dim(`… and ${items.length - shown.length} more (run agear doctor for the full list).`)}`);
  }
  lines.push(`  Next: bind this project with ${style.cmd('`agear project add .`')}, or rename/remove the local copies.`);
  return lines.join('\n');
}

/**
 * Detect skills present in BOTH a bound project (`<repo>/projects/<p>/skills/<id>`)
 * and global `<repo>/skills/<id>` so users can prune redundant global resident tokens.
 */
export function detectShadowedGlobalSkills(repoDir, cfg, {
  repoSkills = null,
  repoProjects = null,
  hashCache = null,
} = {}) {
  if (!repoDir) return [];
  const boundNames = Object.keys(cfg?.projects ?? {}).sort();
  if (!boundNames.length) return [];

  const globalEntries = repoSkills ?? discoverRepoSkillEntries(repoDir);
  if (!globalEntries.length) return [];

  const globalMap = new Map();
  for (const entry of globalEntries) {
    const treeHash = entry.treeHash ?? directoryHash(entry.path, { cache: hashCache });
    globalMap.set(entry.id, { path: entry.path, treeHash });
  }

  let projectSkillsMap;
  if (Array.isArray(repoProjects)) {
    projectSkillsMap = new Map(repoProjects.map(p => [p.name, p.skills ?? []]));
  } else {
    projectSkillsMap = discoverRepoProjectSkillEntries(repoDir);
  }

  const hits = [];
  for (const project of boundNames) {
    const skills = projectSkillsMap.get(project) ?? [];
    for (const s of skills) {
      const globalRec = globalMap.get(s.id);
      if (!globalRec) continue;
      const projHash = s.treeHash ?? directoryHash(s.path, { cache: hashCache });
      hits.push({
        project,
        id: s.id,
        project_repo_rel: `projects/${project}/skills/${s.id}`,
        global_repo_rel: `skills/${s.id}`,
        content: projHash === globalRec.treeHash ? 'identical' : 'diverged',
      });
    }
  }

  return hits.sort((a, b) => (
    a.project !== b.project
      ? (a.project < b.project ? -1 : 1)
      : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ));
}

/** Format shadowed global skill hits as a single gentle informational line. */
export function formatShadowedGlobalSkillsLine(items) {
  if (!Array.isArray(items) || !items.length) return '';
  const sample = items.slice(0, 3).map(i => `${i.project}/${i.id}`).join(', ');
  const more = items.length > 3 ? ` (+${items.length - 3} more)` : '';
  const exampleId = items[0].id;
  return `${icon.info()} ${style.dim(`Shadowed global skills (${items.length}):`)} ${style.white(sample)}${style.dim(`${more} — ignore intentional project overrides, or run`)} ${style.cmd(`agear remove ${exampleId}`)} ${style.dim('to free global session tokens.')}`;
}
