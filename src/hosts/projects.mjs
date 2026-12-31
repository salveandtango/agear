import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isSkillIgnored, normalizeProjectSkillTargetRel, PROJECT_SKILL_TARGET_PRESETS, saveApplied, userHome } from '../core/config.mjs';
import { formatDirectoryDiff, formatUnifiedDiff } from '../core/diff.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import { assertDirectoryHasNoSecrets, deriveProjectName, createSecretBlockError, directoryHash, IGNORED_DIR_NAMES, isBinaryBuffer, isValidId, isValidProjectName, loadAllowSecretRules, scanMappedFilesForSecrets } from '../core/safety.mjs';
import { inheritProjectUpstreamsFromLock } from '../core/upstream.mjs';
import { collectExternalProjectManagedIds, readProjectSourcePointer } from '../core/sources.mjs';
import { copyTreeDereference, safeLstat, safeRealpath } from './common.mjs';
import { removeEntrySync } from './links.mjs';

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function copyTreeClean(srcDir, dstDir) {
  removeEntrySync(dstDir);
  mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const name of readdirSync(srcDir).sort()) {
    if (IGNORED_DIR_NAMES.has(name)) continue;
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyTreeClean(src, dst);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      if (st.mode & 0o100) chmodSync(dst, 0o755);
    }
  }
}

function copyFileClean(srcFile, dstFile) {
  mkdirSync(dirname(dstFile), { recursive: true, mode: 0o755 });
  removeEntrySync(dstFile);
  copyFileSync(srcFile, dstFile);
  const st = lstatSync(srcFile);
  if (st.mode & 0o100) chmodSync(dstFile, 0o755);
}

function isSafeProjectRelPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/')) {
    return false;
  }
  const segs = rel.split('/');
  return segs.every(s => Boolean(s) && s !== '.' && s !== '..' && s !== '.git' && !IGNORED_DIR_NAMES.has(s));
}

function isSafeOmpExtName(name) {
  return typeof name === 'string' && Boolean(name) && !name.startsWith('.') && name !== '..' && !/[\\/]/u.test(name) && !IGNORED_DIR_NAMES.has(name);
}

function hasSymlinkedIntermediateDir(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath) return true;
  const segs = relPath.split('/').filter(Boolean);
  if (!segs.length) return true;
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]);
    const st = safeLstat(cur);
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  }
  return false;
}

/**
 * Lightweight list of repo project names and paths without hashing contents.
 */
export function discoverRepoProjectNames(repoDir) {
  const base = join(repoDir, 'projects');
  if (!existsSync(base)) return [];
  const projects = [];
  for (const name of readdirSync(base).sort()) {
    if (name.startsWith('.') || !isValidProjectName(name)) continue;
    const dir = join(base, name);
    const stat = safeLstat(dir);
    if (!stat || !stat.isDirectory()) continue;
    if (readProjectSourcePointer(repoDir, name) !== null) continue;
    projects.push({ name, path: realpathSync(dir) });
  }
  return projects;
}

/**
 * Lightweight map of project name -> `[{ id, path }]` for repo project skills (no hashing).
 */
export function discoverRepoProjectSkillEntries(repoDir) {
  const map = new Map();
  for (const { name, path: dir } of discoverRepoProjectNames(repoDir)) {
    const skillsDir = join(dir, 'skills');
    const skills = [];
    if (existsSync(skillsDir)) {
      for (const s of readdirSync(skillsDir).sort()) {
        if (s.startsWith('.') || !isValidId(s)) continue;
        const sdir = join(skillsDir, s);
        if (safeLstat(sdir)?.isDirectory() && existsSync(join(sdir, 'SKILL.md'))) {
          skills.push({ id: s, path: realpathSync(sdir) });
        }
      }
    }
    map.set(name, skills);
  }
  return map;
}

export function discoverRepoProjects(repoDir, { hashCache = null } = {}) {
  const base = join(repoDir, 'projects');
  if (!existsSync(base)) return [];
  const projects = [];
  for (const name of readdirSync(base).sort()) {
    if (name.startsWith('.') || !isValidProjectName(name)) continue;
    const dir = join(base, name);
    const stat = safeLstat(dir);
    if (!stat || !stat.isDirectory()) continue;
    if (readProjectSourcePointer(repoDir, name) !== null) continue;

    const skillsDir = join(dir, 'skills');
    const skills = [];
    if (existsSync(skillsDir)) {
      for (const s of readdirSync(skillsDir).sort()) {
        if (s.startsWith('.') || !isValidId(s)) continue;
        const sdir = join(skillsDir, s);
        if (safeLstat(sdir)?.isDirectory() && existsSync(join(sdir, 'SKILL.md'))) {
          skills.push({ id: s, path: realpathSync(sdir), treeHash: directoryHash(sdir, { cache: hashCache }) });
        }
      }
    }

    const ompExtDir = join(dir, 'extensions', 'omp');
    const ompExtensions = [];
    if (existsSync(ompExtDir)) {
      for (const entry of readdirSync(ompExtDir).sort()) {
        if (!isSafeOmpExtName(entry)) continue;
        const full = join(ompExtDir, entry);
        const st = safeLstat(full);
        if (!st) continue;
        if (st.isFile()) {
          ompExtensions.push({ name: entry, kind: 'file', path: realpathSync(full), hash: fileHash(full) });
        } else if (st.isDirectory()) {
          ompExtensions.push({ name: entry, kind: 'dir', path: realpathSync(full), hash: directoryHash(full, { cache: hashCache }) });
        }
      }
    }

    const filesDir = join(dir, 'files');
    const files = [];
    if (existsSync(filesDir)) {
      function walk(current, prefix) {
        for (const entry of readdirSync(current).sort()) {
          if (IGNORED_DIR_NAMES.has(entry)) continue;
          const rel = prefix ? `${prefix}/${entry}` : entry;
          const full = join(current, entry);
          const st = safeLstat(full);
          if (!st) continue;
          if (st.isDirectory()) walk(full, rel);
          else if (st.isFile() && isSafeProjectRelPath(rel)) files.push({ rel, path: realpathSync(full), hash: fileHash(full) });
        }
      }
      walk(filesDir, '');
    }

    projects.push({
      name,
      path: realpathSync(dir),
      skillsDir: existsSync(skillsDir) ? realpathSync(skillsDir) : null,
      skills,
      ompExtensions,
      files,
    });
  }
  return projects;
}

/**
 * Inspect an in-workspace managed copy (used so tools like antigravity-cli that reject
 * symlinks escaping workspace root can load project skills and AGENTS.md natively).
 */
function inspectManagedCopy(destPath, sourcePath, sourceKind, expectedHash, recorded, hashCache = null) {
  const stat = safeLstat(destPath);
  if (!stat) return { status: 'needs-copy' };

  if (stat.isSymbolicLink()) {
    const raw = readlinkSync(destPath);
    const resolved = safeRealpath(destPath) ?? resolve(dirname(destPath), raw);
    if (resolved === sourcePath) {
      return { status: 'adoptable-symlink', currentTarget: raw };
    }
    const targetStat = resolved ? safeLstat(resolved) : null;
    if (targetStat) {
      const same = sourceKind === 'file'
        ? (targetStat.isFile() && fileHash(resolved) === expectedHash)
        : (targetStat.isDirectory() && directoryHash(resolved, { cache: hashCache }) === expectedHash);
      if (same) return { status: 'adoptable-symlink', currentTarget: raw };
    }
    return { status: 'unmanaged-conflict', currentTarget: raw };
  }

  const validType = sourceKind === 'file' ? stat.isFile() : stat.isDirectory();
  if (!validType) return { status: 'unmanaged-conflict' };

  const localHash = sourceKind === 'file' ? fileHash(destPath) : directoryHash(destPath, { cache: hashCache });
  if (localHash === expectedHash) {
    return { status: recorded?.hash === expectedHash ? 'synced' : 'adoptable' };
  }
  // If local copy still matches the last hash we projected, repo was updated -> safe fast-forward update!
  if (recorded?.hash && localHash === recorded.hash) {
    return { status: 'needs-update' };
  }
  // If repo copy still matches the last hash we projected, local bound project was edited!
  if (recorded?.hash && expectedHash === recorded.hash) {
    return { status: 'local-modified', localHash };
  }
  return { status: 'unmanaged-conflict' };
}

function conflictDiff(destPath, sourcePath, sourceKind, label) {
  const st = safeLstat(destPath);
  const resolved = st?.isSymbolicLink() ? safeRealpath(destPath) : destPath;
  const targetStat = resolved ? safeLstat(resolved) : null;
  if (!targetStat) return st?.isSymbolicLink() ? `    broken symlink → ${readlinkSync(destPath)}` : '';
  if (sourceKind === 'dir' && targetStat.isDirectory()) {
    return formatDirectoryDiff(resolved, sourcePath, { localLabel: `local/${label}`, repoLabel: `repo/${label}` });
  }
  if (sourceKind === 'file' && targetStat.isFile()) {
    const lb = readFileSync(resolved);
    const rb = readFileSync(sourcePath);
    if (isBinaryBuffer(lb) || isBinaryBuffer(rb)) {
      return `    [binary diff] ${label} (${lb.length} B vs ${rb.length} B)`;
    }
    const diff = formatUnifiedDiff(lb.toString('utf8'), rb.toString('utf8'), {
      oldLabel: `local/${label}`,
      newLabel: `repo/${label}`,
      context: 2,
    });
    const lines = diff.split('\n');
    const shown = lines.slice(0, 30).map(l => `    ${l}`);
    if (lines.length > 30) shown.push(`    ... (${lines.length - 30} more lines truncated)`);
    return shown.join('\n');
  }
  return '';
}

function dirContainsValidSkill(dirPath) {
  const real = safeRealpath(dirPath);
  if (!real || !safeLstat(real)?.isDirectory()) return false;
  for (const name of readdirSync(real)) {
    if (name.startsWith('.') || !isValidId(name)) continue;
    const entry = join(real, name);
    const resolved = safeRealpath(entry);
    if (resolved && safeLstat(resolved)?.isDirectory() && existsSync(join(resolved, 'SKILL.md'))) {
      return true;
    }
  }
  return false;
}

function globalSkillTargetMatches(target, suffix) {
  if (typeof target !== 'string') return false;
  const normalized = target.replace(/\\/gu, '/').replace(/\/+$/u, '');
  return normalized.endsWith(suffix);
}

/**
 * Return known project-scoped skill directory presets with local detection status.
 */
export function knownProjectSkillTargets(localDir, globalSkillTargets = []) {
  return PROJECT_SKILL_TARGET_PRESETS.map(preset => {
    const targetPath = join(localDir, preset.rel);
    const detectPath = join(localDir, preset.detectDir);
    let detected = existsSync(detectPath);
    if (!detected && preset.globalSuffix) {
      detected = globalSkillTargets.some(t => globalSkillTargetMatches(t, preset.globalSuffix));
    }
    return {
      ...preset,
      path: targetPath,
      detected,
      hasSkills: dirContainsValidSkill(targetPath),
    };
  });
}

/**
 * Resolve effective relative skill target paths and mode ('custom' or 'auto') for a project.
 */
export function effectiveProjectSkillTargetRels(localDir, globalSkillTargets = [], configuredRels = null) {
  if (Array.isArray(configuredRels) && configuredRels.length > 0) {
    return { mode: 'custom', rels: [...new Set(configuredRels)] };
  }
  const rels = ['.agents/skills'];
  for (const preset of PROJECT_SKILL_TARGET_PRESETS) {
    if (preset.rel === '.agents/skills') continue;
    const wantsPreset = (preset.globalSuffix && globalSkillTargets.some(t => globalSkillTargetMatches(t, preset.globalSuffix)))
      || existsSync(join(localDir, preset.detectDir));
    if (wantsPreset) rels.push(preset.rel);
  }
  return { mode: 'auto', rels };
}

/**
 * Preset project skill subdirectories (`.agents/skills`, `.claude/skills`, ...) that already exist under `rootDir`.
 */
export function detectProjectSkillRels(rootDir) {
  return PROJECT_SKILL_TARGET_PRESETS
    .filter(p => {
      const real = safeRealpath(join(rootDir, p.rel));
      return Boolean(real && safeLstat(real)?.isDirectory());
    })
    .map(p => p.rel);
}

function realOrResolved(p) {
  return safeRealpath(p) ?? resolve(p);
}

/**
 * True when a `path.relative()` result is a non-empty relative path strictly below the base.
 * Handles platform-specific separators and Windows drive/UNC forms: on Windows a sibling
 * yields `..\Sibling`, a child uses backslashes, and a different drive yields `D:\...`.
 */
export function isSafeChildRelativePath(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  const normalized = rel.replace(/\\/gu, '/');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return false;
  }
  if (isAbsolute(rel) || /^[A-Za-z]:\//u.test(normalized)) return false;
  return true;
}

function isStrictAncestor(ancestor, child) {
  return isSafeChildRelativePath(relative(ancestor, child));
}

/** `<root>/.<tool>/skills` (e.g. `.claude/skills`, `.windsurf/skills`). */
function looksLikeToolSkillsDir(dir) {
  const parentName = basename(dirname(dir));
  return basename(dir) === 'skills' && parentName.length > 1 && parentName.startsWith('.');
}

function findGitRootFrom(startDir) {
  let cur = startDir;
  while (true) {
    if (existsSync(join(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/**
 * Infer a project declaration from one pasted path (project root, a skill directory inside it, or one skill).
 *
 * Root inference for skill directories, in order:
 *   1. `<root>/.<tool>/skills` pattern -> `<root>`
 *   2. nearest already-bound project root above the path
 *   3. nearest ancestor containing `.git`
 * A path that contains `.git` (and no SKILL.md) or no skills at all is treated as the project root itself.
 */
export function inferProjectFromPath(inputDir, { projects = {}, skillTargets = [], projectSkillTargets = {} } = {}) {
  const abs = resolve(inputDir);
  const absReal = realOrResolved(abs);
  if (!safeLstat(absReal)?.isDirectory()) {
    throw new Error(`Local project directory does not exist: ${abs}`);
  }

  let kind = 'root';
  let skillsDir = null;
  let singleSkill = null;
  if (existsSync(join(abs, 'SKILL.md'))) {
    kind = 'skill';
    singleSkill = basename(abs);
    skillsDir = dirname(abs);
  } else if (!existsSync(join(abs, '.git')) && (
    basename(abs) === 'skills'
    || dirContainsValidSkill(abs)
    || Object.values(projects ?? {}).some(dir => isStrictAncestor(realOrResolved(dir), absReal))
  )) {
    kind = 'skills-dir';
    skillsDir = abs;
  }

  if (skillsDir && skillTargets.some(t => realOrResolved(t) === realOrResolved(skillsDir))) {
    throw new Error(`${skillsDir} is a global skill target. New skills there are adopted automatically by \`agear sync\`; no project is needed.`);
  }

  const boundEntries = Object.entries(projects ?? {});
  let root = kind === 'root' ? abs : null;
  let addedRel = null;
  if (kind !== 'root') {
    const skillsReal = realOrResolved(skillsDir);
    if (looksLikeToolSkillsDir(skillsDir)) {
      root = dirname(dirname(skillsDir));
    }
    if (!root) {
      const ancestors = boundEntries
        .filter(([, dir]) => isStrictAncestor(realOrResolved(dir), skillsReal))
        .sort((a, b) => realOrResolved(b[1]).length - realOrResolved(a[1]).length);
      if (ancestors.length) root = ancestors[0][1];
    }
    if (!root) {
      const gitRoot = findGitRootFrom(dirname(skillsDir));
      if (gitRoot) root = gitRoot;
    }
    if (!root) {
      throw new Error(`Could not infer the project root for ${abs} (no .git or .<tool>/skills parent found). Pass the project root instead, e.g. \`agear project add <root> --targets <relative-skill-dir>\`.`);
    }
    if (realOrResolved(root) === realOrResolved(userHome())) {
      throw new Error(`${skillsDir} lives directly in your home directory; treat it as a global skill target (\`agear config set skillTargets +${skillsDir}\`) instead of a project.`);
    }
    addedRel = normalizeProjectSkillTargetRel(relative(realOrResolved(root), skillsReal));
  }

  const rootReal = realOrResolved(root);
  const bound = boundEntries.find(([, dir]) => realOrResolved(dir) === rootReal) ?? null;
  const boundName = bound?.[0] ?? null;
  const localDir = bound ? bound[1] : root;
  const autoRels = effectiveProjectSkillTargetRels(localDir, skillTargets, null).rels;
  const currentConfigured = boundName ? (projectSkillTargets?.[boundName] ?? null) : null;

  let rels;
  let configuredRels;
  if (boundName) {
    rels = effectiveProjectSkillTargetRels(localDir, skillTargets, currentConfigured).rels;
    configuredRels = currentConfigured;
    if (addedRel && !rels.includes(addedRel)) {
      rels = [...rels, addedRel];
      configuredRels = rels;
    }
  } else {
    const detected = detectProjectSkillRels(localDir);
    const base = detected.length ? detected : autoRels;
    rels = addedRel && !base.includes(addedRel) ? [...base, addedRel] : [...base];
    const sameAsAuto = rels.length === autoRels.length && rels.every(r => autoRels.includes(r));
    configuredRels = sameAsAuto ? null : rels;
  }

  return {
    inputPath: abs,
    kind,
    root: localDir,
    name: boundName ?? deriveProjectName(localDir),
    boundName,
    rels,
    configuredRels,
    addedRel,
    singleSkill,
  };
}

/**
 * Resolve absolute target skill directories inside a bound local project checkout.
 */
export function resolveProjectSkillTargets(localDir, globalSkillTargets = [], configuredRels = null) {
  const { rels } = effectiveProjectSkillTargetRels(localDir, globalSkillTargets, configuredRels);
  return rels.map(rel => join(localDir, rel));
}

/**
 * Ensure `<repo>/projects/<name>/skills/` exists and is discoverable/trackable by Git even before adding assets.
 */
export function ensureRepoProjectSkillsDir(repoDir, projectName) {
  if (!isValidProjectName(projectName)) {
    throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  const projectDir = join(repoDir, 'projects', projectName);
  const skillsDir = join(projectDir, 'skills');
  mkdirSync(skillsDir, { recursive: true, mode: 0o755 });

  const hasSkills = readdirSync(skillsDir).some(n => !n.startsWith('.'));
  const hasOmp = existsSync(join(projectDir, 'extensions', 'omp')) && readdirSync(join(projectDir, 'extensions', 'omp')).some(n => !n.startsWith('.'));
  const hasFiles = existsSync(join(projectDir, 'files')) && readdirSync(join(projectDir, 'files')).some(n => !n.startsWith('.'));
  const gitkeep = join(skillsDir, '.gitkeep');
  if (!hasSkills && !hasOmp && !hasFiles && !existsSync(gitkeep)) {
    writeFileSync(gitkeep, '', 'utf8');
  }
  return skillsDir;
}

/**
 * Audit a project's local skill directories for valid untracked skills and invalid/messy entries.
 */
export function auditProjectSkillsInDir(localDir, targetDirs, repoSkillIds = new Set(), { hashCache = null, externalSkillIds = null } = {}) {
  const byId = new Map();
  const invalidEntries = [];
  const seenDirs = new Set();
  const extSkip = externalSkillIds instanceof Set ? externalSkillIds : new Set();

  for (const targetBase of targetDirs) {
    const resolvedArg = resolve(targetBase);
    if (seenDirs.has(resolvedArg)) continue;
    seenDirs.add(resolvedArg);

    const baseStat = safeLstat(targetBase);
    if (!baseStat) continue;

    let relDir = localDir ? relative(resolve(localDir), resolvedArg).replace(/\\/gu, '/') : targetBase;
    if (!relDir || relDir.startsWith('..')) relDir = targetBase;

    let scanRoot = targetBase;
    if (baseStat.isSymbolicLink()) {
      const resolvedBase = safeRealpath(targetBase);
      if (!resolvedBase) {
        invalidEntries.push({ name: relDir, targetDir: targetBase, relDir, path: targetBase, reason: 'broken-symlink' });
        continue;
      }
      scanRoot = resolvedBase;
    }
    if (!safeLstat(scanRoot)?.isDirectory()) continue;

    for (const name of readdirSync(scanRoot).sort()) {
      if (name.startsWith('.')) continue;
      if (repoSkillIds.has(name)) continue;
      if (extSkip.has(name)) continue;

      const entryPath = join(targetBase, name);
      const stat = safeLstat(entryPath);
      if (!stat) continue;

      let resolvedPath = entryPath;
      if (stat.isSymbolicLink()) {
        const resolved = safeRealpath(entryPath);
        if (!resolved) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'broken-symlink' });
          continue;
        }
        const realStat = safeLstat(resolved);
        if (!realStat || !realStat.isDirectory()) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'not-a-directory' });
          continue;
        }
        if (!isValidId(name)) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'invalid-name' });
          continue;
        }
        if (!existsSync(join(resolved, 'SKILL.md'))) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'missing-SKILL.md' });
          continue;
        }
        resolvedPath = resolved;
      } else {
        if (!stat.isDirectory()) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'not-a-directory' });
          continue;
        }
        if (!isValidId(name)) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'invalid-name' });
          continue;
        }
        if (!existsSync(join(entryPath, 'SKILL.md'))) {
          invalidEntries.push({ name, targetDir: targetBase, relDir, path: entryPath, reason: 'missing-SKILL.md' });
          continue;
        }
        resolvedPath = safeRealpath(entryPath) ?? entryPath;
      }

      const treeHash = directoryHash(resolvedPath, { cache: hashCache });
      const sourceMeta = {
        path: entryPath,
        resolvedPath,
        targetDir: targetBase,
        relDir,
        treeHash,
        isSymlink: stat.isSymbolicLink(),
      };
      if (!byId.has(name)) {
        byId.set(name, {
          id: name,
          path: entryPath,
          resolvedPath,
          treeHash,
          sources: [sourceMeta],
          targetDirs: [targetBase],
          relDirs: [relDir],
          conflictingSources: false,
        });
      } else {
        const existing = byId.get(name);
        existing.sources.push(sourceMeta);
        if (!existing.targetDirs.includes(targetBase)) existing.targetDirs.push(targetBase);
        if (!existing.relDirs.includes(relDir)) existing.relDirs.push(relDir);
        if (existing.treeHash !== treeHash) {
          existing.conflictingSources = true;
        }
      }
    }
  }

  return {
    untrackedSkills: [...byId.values()],
    invalidEntries,
  };
}

/**
 * Audit all bound local project directories for untracked skills and invalid entries.
 */
export function auditBoundProjects(repoDir, config, { repoProjectSkills = null, hashCache = null, ledger = null } = {}) {
  const projectSkillsMap = repoProjectSkills ?? discoverRepoProjectSkillEntries(repoDir);
  const bindings = config.projects ?? {};
  const byProject = {};
  const untrackedSkills = [];
  const invalidEntries = [];

  for (const [name, localDir] of Object.entries(bindings)) {
    if (!existsSync(localDir) || !safeLstat(localDir)?.isDirectory()) {
      byProject[name] = {
        name,
        localDir,
        missingLocalDir: true,
        targetDirs: [],
        untrackedSkills: [],
        invalidEntries: [],
      };
      continue;
    }
    const targetDirs = resolveProjectSkillTargets(localDir, config.skillTargets, config.projectSkillTargets?.[name]);
    const repoSkillIds = new Set((projectSkillsMap.get(name) ?? []).map(s => s.id));
    const externalSkillIds = collectExternalProjectManagedIds(ledger, name, {
      projectDir: localDir,
      cfgSources: config.sources,
    });
    const raw = auditProjectSkillsInDir(localDir, targetDirs, repoSkillIds, { hashCache, externalSkillIds });
    const ignored = raw.untrackedSkills.filter(u => isSkillIgnored(config.ignoredSkills, { id: u.id, project: name }));
    const res = {
      ...raw,
      untrackedSkills: raw.untrackedSkills.filter(u => !ignored.includes(u)),
      ignored,
    };
    byProject[name] = {
      name,
      localDir,
      missingLocalDir: false,
      targetDirs,
      ...res,
    };
    for (const u of res.untrackedSkills) {
      untrackedSkills.push({ project: name, localDir, ...u });
    }
    for (const inv of res.invalidEntries) {
      invalidEntries.push({ project: name, localDir, ...inv });
    }
  }

  return { byProject, untrackedSkills, invalidEntries };
}

/**
 * Import valid local project skills into `<repo>/projects/<name>/skills/`.
 */
export function importProjectSkills(
  repoDir,
  projectName,
  localDir,
  { targetDirs = null, globalSkillTargets = [], configuredRels = null, sourceDir = null, overwrite = false, skillIds = null, isIgnored = null } = {},
) {
  if (!isValidProjectName(projectName)) {
    throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  const scannedDirs = sourceDir
    ? [resolve(sourceDir)]
    : (targetDirs ?? resolveProjectSkillTargets(localDir, globalSkillTargets, configuredRels));
  const audit = auditProjectSkillsInDir(localDir, scannedDirs, new Set());
  const selectedIds = skillIds ? new Set(skillIds) : null;

  const repoSkillsDir = join(repoDir, 'projects', projectName, 'skills');
  const repoSkillsReal = safeRealpath(repoSkillsDir);
  const imported = [];
  const skipped = [];
  const conflicts = [];

  for (const candidate of audit.untrackedSkills) {
    if (selectedIds && !selectedIds.has(candidate.id)) continue;
    if (isIgnored && isIgnored(candidate.id)) {
      skipped.push({ id: candidate.id, reason: 'ignored-on-this-machine' });
      continue;
    }
    if (candidate.conflictingSources) {
      conflicts.push({
        id: candidate.id,
        relDirs: candidate.relDirs,
        sources: candidate.sources,
        reason: 'conflicting-local-sources',
      });
      continue;
    }

    const dest = join(repoSkillsDir, candidate.id);
    if (repoSkillsReal && candidate.sources.every(s => s.resolvedPath === join(repoSkillsReal, candidate.id))) {
      skipped.push({ id: candidate.id, reason: 'already-linked-to-repo' });
      continue;
    }
    if (existsSync(dest)) {
      if (!overwrite) {
        skipped.push({ id: candidate.id, reason: 'already-in-repo' });
        continue;
      }
      rmSync(dest, { recursive: true, force: true });
    }

    assertDirectoryHasNoSecrets(candidate.resolvedPath, `projects/${projectName}/skills/${candidate.id}`, repoDir);
    mkdirSync(repoSkillsDir, { recursive: true, mode: 0o755 });
    copyTreeDereference(candidate.resolvedPath, dest);
    rmSync(join(repoSkillsDir, '.gitkeep'), { force: true });
    imported.push({
      id: candidate.id,
      from: candidate.resolvedPath,
      to: dest,
      relDirs: candidate.relDirs,
    });
  }

  const upstreams = imported.length > 0 && localDir
    ? inheritProjectUpstreamsFromLock(repoDir, projectName, localDir, imported.map(i => i.id))
    : [];

  return {
    imported,
    skipped,
    ignored: audit.invalidEntries,
    conflicts,
    scannedDirs,
    repoSkillsDir,
    upstreams,
  };
}

function normalizeSlashes(value) {
  return value.replace(/\\/gu, '/');
}

function cleanupExternalSkillsJson(localDir, dryRun, repoDir = null) {
  const jsonPath = join(localDir, '.agents', 'skills.json');
  if (!existsSync(jsonPath)) return null;
  try {
    const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
    if (!Array.isArray(data?.entries)) return null;
    const repoPrefixes = [];
    if (repoDir) {
      const normalizedProjects = `${normalizeSlashes(join(repoDir, 'projects')).replace(/\/+$/u, '')}/`;
      repoPrefixes.push(normalizedProjects);
      const realProjects = safeRealpath(join(repoDir, 'projects'));
      if (realProjects) {
        const normalizedReal = `${normalizeSlashes(realProjects).replace(/\/+$/u, '')}/`;
        if (normalizedReal !== normalizedProjects) repoPrefixes.push(normalizedReal);
      }
    }
    const isExternalManagedPath = p => {
      if (typeof p !== 'string') return false;
      const normalized = normalizeSlashes(p);
      if (/(?:^|\/)agear\/repo\/projects\//u.test(normalized)) {
        return true;
      }
      return repoPrefixes.some(prefix => normalized.startsWith(prefix));
    };
    const hasExternalManaged = data.entries.some(e => isExternalManagedPath(e?.path));
    if (!hasExternalManaged) return null;
    const remaining = data.entries.filter(e => !isExternalManagedPath(e?.path));
    if (!dryRun) {
      if (remaining.length === 0 && Object.keys(data).length === 1) {
        rmSync(jsonPath, { force: true });
      }
    }
    return { action: 'remove-external-skills-json', path: jsonPath };
  } catch {
    return null;
  }
}

export function inspectProjects(repoDir, config, ledger, { repoProjects = null, hashCache = null } = {}) {
  const discovered = new Map((repoProjects ?? discoverRepoProjects(repoDir, { hashCache })).map(p => [p.name, p]));
  const bindings = config.projects ?? {};
  const reports = [];

  for (const [name, localDir] of Object.entries(bindings)) {
    const project = discovered.get(name);
    if (!project) {
      reports.push({ name, localDir, missingInRepo: true, items: [] });
      continue;
    }
    if (!existsSync(localDir)) {
      reports.push({ name, localDir, missingLocalDir: true, items: [] });
      continue;
    }
    const rec = ledger.projects?.[name] ?? { skills: {}, ompExtensions: {}, files: {} };
    const items = [];

    for (const targetBase of resolveProjectSkillTargets(localDir, config.skillTargets, config.projectSkillTargets?.[name])) {
      const relTargetBase = relative(resolve(localDir), resolve(targetBase)).replace(/\\/gu, '/');
      if (hasSymlinkedIntermediateDir(localDir, relTargetBase)) {
        items.push({
          kind: 'project-skills-dir',
          id: relTargetBase,
          targetBase,
          destPath: targetBase,
          repoRel: `projects/${name}/skills`,
          status: 'symlink-escape',
        });
        continue;
      }
      const baseStat = safeLstat(targetBase);
      if (baseStat?.isSymbolicLink()) {
        items.push({
          kind: 'project-skills-dir',
          id: targetBase,
          targetBase,
          currentTarget: readlinkSync(targetBase),
          status: 'legacy-dir-symlink',
        });
      } else {
        for (const s of project.skills) {
          const destPath = join(targetBase, s.id);
          const check = inspectManagedCopy(destPath, s.path, 'dir', s.treeHash, rec.skills?.[`${targetBase}:${s.id}`], hashCache);
          items.push({
            kind: 'project-skill',
            id: s.id,
            entryKind: 'dir',
            targetBase,
            destPath,
            sourcePath: s.path,
            repoRel: `projects/${name}/skills/${s.id}`,
            hash: s.treeHash,
            ...check,
          });
        }
        for (const [key, saved] of Object.entries(rec.skills ?? {})) {
          if (!key.startsWith(`${targetBase}:`)) continue;
          const id = key.slice(targetBase.length + 1);
          if (!isValidId(id) || project.skills.some(s => s.id === id)) continue;
          const destPath = join(targetBase, id);
          const st = safeLstat(destPath);
          if (st && (st.isSymbolicLink() || (st.isDirectory() && directoryHash(destPath, { cache: hashCache }) === saved.hash))) {
            items.push({ kind: 'project-skill', id, targetBase, destPath, status: 'stale-removed' });
          }
        }
      }
    }

    for (const ext of project.ompExtensions) {
      const extRel = `.omp/extensions/${ext.name}`;
      const destPath = join(localDir, '.omp', 'extensions', ext.name);
      const check = hasSymlinkedIntermediateDir(localDir, extRel)
        ? { status: 'unmanaged-conflict' }
        : inspectManagedCopy(destPath, ext.path, ext.kind, ext.hash, rec.ompExtensions?.[ext.name], hashCache);
      items.push({
        kind: 'project-omp-ext',
        id: ext.name,
        entryKind: ext.kind,
        destPath,
        sourcePath: ext.path,
        repoRel: `projects/${name}/extensions/omp/${ext.name}`,
        hash: ext.hash,
        ...check,
      });
    }
    for (const [extName, saved] of Object.entries(rec.ompExtensions ?? {})) {
      if (!isSafeOmpExtName(extName) || project.ompExtensions.some(e => e.name === extName)) continue;
      if (hasSymlinkedIntermediateDir(localDir, `.omp/extensions/${extName}`)) continue;
      const destPath = join(localDir, '.omp', 'extensions', extName);
      const st = safeLstat(destPath);
      if (st && (st.isSymbolicLink() || (st.isFile() && fileHash(destPath) === saved.hash) || (st.isDirectory() && directoryHash(destPath, { cache: hashCache }) === saved.hash))) {
        items.push({ kind: 'project-omp-ext', id: extName, destPath, status: 'stale-removed' });
      }
    }

    for (const f of project.files) {
      const destPath = join(localDir, f.rel);
      const check = (!isSafeProjectRelPath(f.rel) || hasSymlinkedIntermediateDir(localDir, f.rel))
        ? { status: 'unmanaged-conflict' }
        : inspectManagedCopy(destPath, f.path, 'file', f.hash, rec.files?.[f.rel]);
      items.push({
        kind: 'project-file',
        id: f.rel,
        entryKind: 'file',
        destPath,
        sourcePath: f.path,
        repoRel: `projects/${name}/files/${f.rel}`,
        hash: f.hash,
        ...check,
      });
    }
    for (const [rel, saved] of Object.entries(rec.files ?? {})) {
      if (!isSafeProjectRelPath(rel) || project.files.some(f => f.rel === rel)) continue;
      if (hasSymlinkedIntermediateDir(localDir, rel)) continue;
      const destPath = join(localDir, rel);
      const st = safeLstat(destPath);
      if (st && (st.isSymbolicLink() || (st.isFile() && fileHash(destPath) === saved.hash))) {
        items.push({ kind: 'project-file', id: rel, destPath, status: 'stale-removed' });
      }
    }

    reports.push({ name, localDir, project, items });
  }

  return reports;
}

function applyManagedEntry({
  project,
  itemId,
  destPath,
  sourcePath,
  sourceKind,
  expectedHash,
  diffLabel,
  adoptableHint,
  conflictHint,
  check,
  allowAdopt,
  dryRun,
  actions,
  nextMap,
  ledgerKey,
}) {
  if (check.status === 'needs-copy' || check.status === 'needs-update' || (check.status === 'adoptable-symlink' && allowAdopt)) {
    const act = check.status === 'needs-copy' ? 'copy' : check.status === 'needs-update' ? 'update' : 'materialize-copy';
    actions.push({ project, id: itemId, action: act, path: destPath });
    if (!dryRun) {
      if (sourceKind === 'dir') copyTreeClean(sourcePath, destPath);
      else copyFileClean(sourcePath, destPath);
      nextMap[ledgerKey] = { target: sourcePath, hash: expectedHash, mode: 'copy' };
    }
  } else if (check.status === 'synced' || (check.status === 'adoptable' && allowAdopt)) {
    if (check.status === 'adoptable') {
      actions.push({ project, id: itemId, action: 'adopt', path: destPath });
    }
    if (!dryRun) nextMap[ledgerKey] = { target: sourcePath, hash: expectedHash, mode: 'copy' };
  } else if (check.status === 'adoptable' || check.status === 'adoptable-symlink') {
    actions.push({ project, id: itemId, action: 'skipped-adoptable', hint: adoptableHint });
  } else if (check.status === 'local-modified') {
    actions.push({
      project,
      id: itemId,
      action: 'local-modified',
      path: destPath,
      hint: 'Local edit in bound project; run agear sync to harvest & push',
      diff: conflictDiff(destPath, sourcePath, sourceKind, `${project}/${diffLabel}`),
    });
  } else {
    actions.push({
      project,
      id: itemId,
      action: 'conflict',
      hint: conflictHint,
      diff: conflictDiff(destPath, sourcePath, sourceKind, `${project}/${diffLabel}`),
    });
  }
}

function collectLocalCandidateEntries(destPath, entryKind, repoRel, entries) {
  if (entryKind === 'file') {
    entries.push({ fullPath: destPath, relativePath: repoRel });
    return;
  }
  function walk(dir, prefix) {
    for (const name of readdirSync(dir).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(dir, name);
      const st = safeLstat(full);
      if (!st || st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) entries.push({ fullPath: full, relativePath: `${repoRel}/${rel}` });
    }
  }
  walk(destPath, '');
}

function projectLedgerPlacement(item) {
  if (item.kind === 'project-skill') {
    return { section: 'skills', key: `${item.targetBase}:${item.id}`, itemLabel: `skill/${item.id}` };
  }
  if (item.kind === 'project-omp-ext') {
    return { section: 'ompExtensions', key: item.id, itemLabel: `omp-ext/${item.id}` };
  }
  return { section: 'files', key: item.id, itemLabel: `file/${item.id}` };
}

/**
 * Harvest one-sided `local-modified` edits from bound project directories back into `<repo>/projects/<name>/`
 * after scanning all candidate files for secrets, and persist updated hashes to the applied ledger.
 */
export function harvestProjects(repoDir, config, ledger, { dryRun = false, persistLedger = true } = {}) {
  const reports = inspectProjects(repoDir, config, ledger);
  const allItemsByGroup = new Map();
  const groups = new Map();

  for (const pr of reports) {
    if (pr.missingInRepo || pr.missingLocalDir) continue;
    const rec = ledger.projects?.[pr.name] ?? { skills: {}, ompExtensions: {}, files: {} };
    const hasSkillSymlinkEscape = pr.items.some(i => i.kind === 'project-skills-dir' && i.status === 'symlink-escape');
    for (const item of pr.items) {
      if (!item.repoRel || item.kind === 'project-skills-dir') continue;
      const groupKey = `${pr.name}:${item.repoRel}`;
      if (!allItemsByGroup.has(groupKey)) {
        allItemsByGroup.set(groupKey, { project: pr.name, rec, items: [], hasSkillSymlinkEscape });
      }
      allItemsByGroup.get(groupKey).items.push(item);
      if (item.status !== 'local-modified') continue;
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { project: pr.name, items: [] });
      }
      groups.get(groupKey).items.push(item);
    }
  }

  if (groups.size === 0) {
    return { harvested: [], nextProjects: ledger.projects ?? {} };
  }

  for (const [groupKey, group] of groups.entries()) {
    const fullGroup = allItemsByGroup.get(groupKey);
    const lead = group.items[0];
    const { itemLabel } = projectLedgerPlacement(lead);

    if (lead.kind === 'project-skill') {
      const skillMdStat = safeLstat(join(lead.destPath, 'SKILL.md'));
      if (!skillMdStat || !skillMdStat.isFile()) {
        throw new AgearError(
          `Sync blocked: local project skill "project/${group.project}/${itemLabel}" at ${lead.destPath} is missing a regular SKILL.md file.`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'INVALID_PROJECT_SKILL_EDIT',
            details: { project: group.project, item: itemLabel, path: lead.destPath },
          },
        );
      }
    }

    const conflictingSiblings = [];
    for (const item of fullGroup?.items ?? []) {
      if (item.status === 'local-modified' || item.status === 'synced') continue;
      const { section, key } = projectLedgerPlacement(item);
      const wasRecorded = Boolean(fullGroup.rec?.[section]?.[key]);
      if (item.status === 'unmanaged-conflict' || item.status === 'symlink-escape' || (item.status === 'needs-copy' && wasRecorded)) {
        conflictingSiblings.push(item);
      }
    }
    if (conflictingSiblings.length > 0 || (fullGroup?.hasSkillSymlinkEscape && lead.kind === 'project-skill')) {
      const allPaths = [...new Set([...group.items.map(i => i.destPath), ...conflictingSiblings.map(i => i.destPath)])];
      const paths = allPaths.join(' vs ');
      throw new AgearError(
        [
          `Sync blocked: inconsistent target state for project/${group.project}/${itemLabel} (${paths}).`,
          'Manual:  Reconcile or restore missing/conflicting copies before running `agear sync`, or confirm deletions first.',
          `Ask AI:  "Inspect ${paths} and reconcile project/${group.project}/${itemLabel} before running agear sync -j."`,
        ].join('\n'),
        {
          exitCode: EXIT_CODES.ACTION_REQUIRED,
          code: 'PROJECT_TARGET_CONFLICT',
          details: { project: group.project, item: itemLabel, paths: allPaths },
          nextActions: [{ command: 'agear sync', reason: 'Retry sync after reconciling project skill target copies' }],
        },
      );
    }

    const distinctHashes = new Set(group.items.map(i => i.localHash));
    if (distinctHashes.size > 1) {
      const targetPaths = group.items.map(i => i.destPath);
      const paths = targetPaths.join(' vs ');
      throw new AgearError(
        [
          `Sync blocked: conflicting local edits for project/${group.project}/${itemLabel} across skill targets (${paths}).`,
          'Manual:  Reconcile the directories above so they match, then re-run `agear sync`.',
          `Ask AI:  "Compare ${paths}, merge both edits so the copies match, then run agear sync -j."`,
        ].join('\n'),
        {
          exitCode: EXIT_CODES.ACTION_REQUIRED,
          code: 'PROJECT_TARGET_CONFLICT',
          details: { project: group.project, item: itemLabel, paths: targetPaths },
          nextActions: [{ command: 'agear sync', reason: 'Retry sync after reconciling project skill target copies' }],
        },
      );
    }
  }

  const scanEntries = [];
  for (const group of groups.values()) {
    const lead = group.items[0];
    collectLocalCandidateEntries(lead.destPath, lead.entryKind, lead.repoRel, scanEntries);
  }
  const findings = scanMappedFilesForSecrets(scanEntries, loadAllowSecretRules(repoDir));
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }

  const nextProjects = { ...(ledger.projects ?? {}) };
  const harvested = [];

  for (const group of groups.values()) {
    const lead = group.items[0];
    const { itemLabel } = projectLedgerPlacement(lead);

    if (!dryRun) {
      if (lead.entryKind === 'dir') copyTreeClean(lead.destPath, lead.sourcePath);
      else copyFileClean(lead.destPath, lead.sourcePath);

      const newHash = lead.entryKind === 'dir' ? directoryHash(lead.sourcePath) : fileHash(lead.sourcePath);
      const prevRec = nextProjects[group.project] ?? { skills: {}, ompExtensions: {}, files: {} };
      const nextRec = {
        skills: { ...(prevRec.skills ?? {}) },
        ompExtensions: { ...(prevRec.ompExtensions ?? {}) },
        files: { ...(prevRec.files ?? {}) },
      };
      for (const item of group.items) {
        const { section, key } = projectLedgerPlacement(item);
        nextRec[section][key] = { target: item.sourcePath, hash: newHash, mode: 'copy' };
      }
      nextProjects[group.project] = nextRec;
      harvested.push({
        project: group.project,
        kind: lead.kind,
        id: itemLabel,
        repoRel: lead.repoRel,
        sourcePath: lead.sourcePath,
        hash: newHash,
      });
    } else {
      harvested.push({
        project: group.project,
        kind: lead.kind,
        id: itemLabel,
        repoRel: lead.repoRel,
        sourcePath: lead.sourcePath,
        hash: lead.localHash,
      });
    }
  }

  if (!dryRun && persistLedger && harvested.length > 0) {
    saveApplied({ ...ledger, projects: nextProjects });
  }

  return { harvested, nextProjects };
}

export function applyProjects(repoDir, config, ledger, { dryRun = false, adopt = false, migrateLegacy = false, prune = true, onlyProject = null } = {}) {
  const allowAdopt = Boolean(adopt || migrateLegacy);
  const discovered = new Map(discoverRepoProjects(repoDir).map(p => [p.name, p]));
  const bindings = config.projects ?? {};
  const nextProjects = { ...(ledger.projects ?? {}) };
  const actions = [];

  for (const [name, localDir] of Object.entries(bindings)) {
    if (onlyProject && name !== onlyProject) continue;
    const prevRec = ledger.projects?.[name] ?? { skills: {}, ompExtensions: {}, files: {} };
    if (prevRec.pendingExternalPointer) {
      actions.push({
        project: name,
        id: name,
        action: 'skipped',
        hint: `external source pointer for "${name}" is currently unreachable (local files kept untouched)`,
      });
      continue;
    }
    if (readProjectSourcePointer(repoDir, name)) {
      actions.push({
        project: name,
        id: name,
        action: 'skipped',
        hint: `project "${name}" has migrated to an external repo (source.json)`,
      });
      continue;
    }
    const project = discovered.get(name) ?? null;
    if (!project) {
      // Anti-wipe guard: never construct an empty project that wipes local skills when
      // `projects/<name>` disappears from the personal repo (e.g. after `--no-pointer` detach).
      actions.push({
        project: name,
        id: name,
        action: 'skipped',
        hint: `Bound project "${name}" is no longer in your personal repo (local files kept untouched). Run "agear join <repo-url> --project ${localDir}" if detached, or "agear project unbind ${name}" to stop tracking.`,
      });
      continue;
    }
    if (!existsSync(localDir)) {
      actions.push({ project: name, id: localDir, action: 'skipped', hint: 'bound local project directory does not exist on this machine' });
      continue;
    }

    const nextRec = {
      skills: { ...(prevRec.skills ?? {}) },
      ompExtensions: { ...(prevRec.ompExtensions ?? {}) },
      files: { ...(prevRec.files ?? {}) },
    };

    // Clean up any legacy external skills.json that agy rejects for escaping workspace root.
    const cleanupJson = cleanupExternalSkillsJson(localDir, dryRun, repoDir);
    if (cleanupJson) {
      actions.push({ project: name, id: '.agents/skills.json', ...cleanupJson });
    }

    // 1. Project skills -> managed in-workspace real copies (compatible with agy, OMP, Pi, DSH, Codex, Claude, OpenCode, Cursor)
    for (const targetBase of resolveProjectSkillTargets(localDir, config.skillTargets, config.projectSkillTargets?.[name])) {
      const relTargetBase = relative(resolve(localDir), resolve(targetBase)).replace(/\\/gu, '/');
      if (hasSymlinkedIntermediateDir(localDir, relTargetBase)) {
        actions.push({
          project: name,
          id: relTargetBase,
          action: 'conflict',
          hint: 'Project skill parent directory is a symbolic link escaping or redirecting project path; not overwritten',
        });
        continue;
      }
      const baseStat = safeLstat(targetBase);
      if (baseStat?.isSymbolicLink()) {
        const relTarget = targetBase.startsWith(localDir + '/') ? targetBase.slice(localDir.length + 1) : targetBase;
        if (!allowAdopt) {
          actions.push({
            project: name,
            id: relTarget,
            action: 'skipped-legacy-dir',
            hint: `Directory symlink → ${readlinkSync(targetBase)}; run apply --adopt to convert to managed directory`,
          });
          continue;
        }
        actions.push({ project: name, id: relTarget, action: 'convert-dir-symlink', hint: `detached from ${readlinkSync(targetBase)}` });
        if (!dryRun) {
          removeEntrySync(targetBase);
          mkdirSync(targetBase, { recursive: true, mode: 0o755 });
        }
      }

      for (const s of project.skills) {
        const destPath = join(targetBase, s.id);
        const key = `${targetBase}:${s.id}`;
        const check = baseStat?.isSymbolicLink() && dryRun
          ? { status: 'needs-copy' }
          : inspectManagedCopy(destPath, s.path, 'dir', s.treeHash, prevRec.skills?.[key]);

        applyManagedEntry({
          project: name,
          itemId: `skill/${s.id}`,
          destPath,
          sourcePath: s.path,
          sourceKind: 'dir',
          expectedHash: s.treeHash,
          diffLabel: s.id,
          adoptableHint: 'Identical local skill; run apply --adopt to manage',
          conflictHint: 'Local skill copy differs from repo; not overwritten',
          check,
          allowAdopt,
          dryRun,
          actions,
          nextMap: nextRec.skills,
          ledgerKey: key,
        });
      }

      for (const [key, saved] of Object.entries(prevRec.skills ?? {})) {
        if (!key.startsWith(`${targetBase}:`)) continue;
        const id = key.slice(targetBase.length + 1);
        if (!isValidId(id) || project.skills.some(s => s.id === id)) continue;
        const destPath = join(targetBase, id);
        const st = safeLstat(destPath);
        const safeToRemove = st && (
          st.isSymbolicLink() || (st.isDirectory() && saved.hash && directoryHash(destPath) === saved.hash)
        );
        if (safeToRemove) {
          if (prune) {
            actions.push({ project: name, id: `skill/${id}`, action: 'remove', path: destPath });
            if (!dryRun) {
              removeEntrySync(destPath);
              delete nextRec.skills[key];
            }
          }
        } else if (!st && !dryRun) {
          delete nextRec.skills[key];
        }
      }
    }

    // 2. Project OMP extensions -> managed in-workspace real copy
    for (const ext of project.ompExtensions) {
      const extRel = `.omp/extensions/${ext.name}`;
      const destPath = join(localDir, '.omp', 'extensions', ext.name);
      const check = hasSymlinkedIntermediateDir(localDir, extRel)
        ? { status: 'unmanaged-conflict' }
        : inspectManagedCopy(destPath, ext.path, ext.kind, ext.hash, prevRec.ompExtensions?.[ext.name]);
      applyManagedEntry({
        project: name,
        itemId: `omp-ext/${ext.name}`,
        destPath,
        sourcePath: ext.path,
        sourceKind: ext.kind,
        expectedHash: ext.hash,
        diffLabel: ext.name,
        adoptableHint: 'Identical local extension; run apply --adopt to manage',
        conflictHint: 'Local OMP extension differs from repo; not overwritten',
        check,
        allowAdopt,
        dryRun,
        actions,
        nextMap: nextRec.ompExtensions,
        ledgerKey: ext.name,
      });
    }
    for (const [extName, saved] of Object.entries(prevRec.ompExtensions ?? {})) {
      if (!isSafeOmpExtName(extName) || project.ompExtensions.some(e => e.name === extName)) continue;
      if (hasSymlinkedIntermediateDir(localDir, `.omp/extensions/${extName}`)) continue;
      const destPath = join(localDir, '.omp', 'extensions', extName);
      const st = safeLstat(destPath);
      const safeToRemove = st && (
        st.isSymbolicLink()
        || (st.isFile() && saved.hash && fileHash(destPath) === saved.hash)
        || (st.isDirectory() && saved.hash && directoryHash(destPath) === saved.hash)
      );
      if (safeToRemove) {
        if (prune) {
          actions.push({ project: name, id: `omp-ext/${extName}`, action: 'remove', path: destPath });
          if (!dryRun) {
            removeEntrySync(destPath);
            delete nextRec.ompExtensions[extName];
          }
        }
      } else if (!st && !dryRun) {
        delete nextRec.ompExtensions[extName];
      }
    }

    // 3. Project root/relative files -> managed in-workspace real copies (so agy loads AGENTS.md cleanly!)
    for (const f of project.files) {
      const destPath = join(localDir, f.rel);
      const check = (!isSafeProjectRelPath(f.rel) || hasSymlinkedIntermediateDir(localDir, f.rel))
        ? { status: 'unmanaged-conflict' }
        : inspectManagedCopy(destPath, f.path, 'file', f.hash, prevRec.files?.[f.rel]);
      applyManagedEntry({
        project: name,
        itemId: `file/${f.rel}`,
        destPath,
        sourcePath: f.path,
        sourceKind: 'file',
        expectedHash: f.hash,
        diffLabel: f.rel,
        adoptableHint: 'Identical local file; run apply --adopt to manage',
        conflictHint: 'Local file differs from repo; not overwritten',
        check,
        allowAdopt,
        dryRun,
        actions,
        nextMap: nextRec.files,
        ledgerKey: f.rel,
      });
    }
    for (const [rel, saved] of Object.entries(prevRec.files ?? {})) {
      if (!isSafeProjectRelPath(rel) || project.files.some(f => f.rel === rel)) continue;
      if (hasSymlinkedIntermediateDir(localDir, rel)) continue;
      const destPath = join(localDir, rel);
      const st = safeLstat(destPath);
      const safeToRemove = st && (
        st.isSymbolicLink() || (st.isFile() && saved.hash && fileHash(destPath) === saved.hash)
      );
      if (safeToRemove) {
        if (prune) {
          actions.push({ project: name, id: `file/${rel}`, action: 'remove', path: destPath });
          if (!dryRun) {
            removeEntrySync(destPath);
            delete nextRec.files[rel];
          }
        }
      } else if (!st && !dryRun) {
        delete nextRec.files[rel];
      }
    }

    nextProjects[name] = nextRec;
  }

  return { actions, nextProjects };
}
