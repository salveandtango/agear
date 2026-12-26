import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { isSkillIgnored, PROJECT_SKILL_TARGET_PRESETS, userHome } from './config.mjs';
import { isValidId } from './safety.mjs';
import { icon, style } from './ui.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { isSafeChildRelativePath } from '../hosts/projects.mjs';
import { discoverRepoSkillEntries } from '../hosts/skills.mjs';
import { runGit } from './git.mjs';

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

      // Timestamps: local from fs, global from git log (fallback to fs mtime).
      let localMtime = null;
      try { localMtime = statSync(localMdReal).mtimeMs; } catch { /* ignore */ }

      let globalMtime = null;
      let globalMtimeSource = 'fs';
      try {
        const gitResult = runGit(['log', '-1', '--format=%cI', '--', `skills/${name}`], { cwd: repoDir, allowFailure: true });
        if (gitResult?.status === 0 && gitResult.stdout) {
          globalMtime = new Date(gitResult.stdout.trim()).getTime();
          globalMtimeSource = 'git';
        }
      } catch { /* fall through to fs */ }
      if (globalMtime === null) {
        try { globalMtime = statSync(globalMdReal).mtimeMs; globalMtimeSource = 'fs'; } catch { /* ignore */ }
      }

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

  function formatDateHint(item) {
    if (item.content !== 'diverged') return '';
    const localDate = item.local_mtime ? new Date(item.local_mtime).toISOString().slice(0, 10) : '?';
    const globalDate = item.global_mtime ? new Date(item.global_mtime).toISOString().slice(0, 10) : '?';
    return ` (local: ${localDate}, global: ${globalDate})`;
  }

  if (items.length === 1) {
    const item = items[0];
    const verb = item.content === 'identical' ? 'matches' : 'differs from';
    const dateHint = formatDateHint(item);
    return [
      `${icon.warn()} ${style.yellow(`Duplicate workspace skill: ${item.id} (${item.path})`)}`,
      `  Content ${verb} the global ${item.id}${dateHint}; this workspace is not bound to Agear and local files were not changed.`,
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
    const dateHint = formatDateHint(item);
    lines.push(`  - ${style.white(item.id.padEnd(idWidth))}  ${style.path(item.path.padEnd(pathWidth))}  ${statusStyled}${dateHint}`);
  }
  if (items.length > shown.length) {
    lines.push(`  ${style.dim(`… and ${items.length - shown.length} more (run agear doctor for the full list).`)}`);
  }
  lines.push(`  Next: bind this project with ${style.cmd('`agear project add .`')}, or rename/remove the local copies.`);
  return lines.join('\n');
}
