import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { formatDirectoryDiff, formatUnifiedDiff } from '../core/diff.mjs';
import { directoryHash, IGNORED_DIR_NAMES, isBinaryBuffer, isValidId } from '../core/safety.mjs';
import { safeLstat, safeRealpath } from './common.mjs';

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function copyTreeClean(srcDir, dstDir) {
  rmSync(dstDir, { recursive: true, force: true });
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
  rmSync(dstFile, { force: true });
  copyFileSync(srcFile, dstFile);
  const st = lstatSync(srcFile);
  if (st.mode & 0o100) chmodSync(dstFile, 0o755);
}

export function discoverRepoProjects(repoDir) {
  const base = join(repoDir, 'projects');
  if (!existsSync(base)) return [];
  const projects = [];
  for (const name of readdirSync(base).sort()) {
    if (name.startsWith('.')) continue;
    const dir = join(base, name);
    const stat = safeLstat(dir);
    if (!stat || !stat.isDirectory()) continue;

    const skillsDir = join(dir, 'skills');
    const skills = [];
    if (existsSync(skillsDir)) {
      for (const s of readdirSync(skillsDir).sort()) {
        if (s.startsWith('.') || !isValidId(s)) continue;
        const sdir = join(skillsDir, s);
        if (safeLstat(sdir)?.isDirectory() && existsSync(join(sdir, 'SKILL.md'))) {
          skills.push({ id: s, path: realpathSync(sdir), treeHash: directoryHash(sdir) });
        }
      }
    }

    const ompExtDir = join(dir, 'extensions', 'omp');
    const ompExtensions = [];
    if (existsSync(ompExtDir)) {
      for (const entry of readdirSync(ompExtDir).sort()) {
        if (entry.startsWith('.') || IGNORED_DIR_NAMES.has(entry)) continue;
        const full = join(ompExtDir, entry);
        const st = safeLstat(full);
        if (!st) continue;
        if (st.isFile()) {
          ompExtensions.push({ name: entry, kind: 'file', path: realpathSync(full), hash: fileHash(full) });
        } else if (st.isDirectory()) {
          ompExtensions.push({ name: entry, kind: 'dir', path: realpathSync(full), hash: directoryHash(full) });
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
          else if (st.isFile()) files.push({ rel, path: realpathSync(full), hash: fileHash(full) });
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
function inspectManagedCopy(destPath, sourcePath, sourceKind, expectedHash, recorded) {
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
        : (targetStat.isDirectory() && directoryHash(resolved) === expectedHash);
      if (same) return { status: 'adoptable-symlink', currentTarget: raw };
    }
    return { status: 'unmanaged-conflict', currentTarget: raw };
  }

  const validType = sourceKind === 'file' ? stat.isFile() : stat.isDirectory();
  if (!validType) return { status: 'unmanaged-conflict' };

  const localHash = sourceKind === 'file' ? fileHash(destPath) : directoryHash(destPath);
  if (localHash === expectedHash) {
    return { status: recorded?.hash === expectedHash ? 'synced' : 'adoptable' };
  }
  // If local copy still matches the last hash we projected, repo was updated -> safe fast-forward update!
  if (recorded?.hash && localHash === recorded.hash) {
    return { status: 'needs-update' };
  }
  return { status: 'unmanaged-conflict' };
}

function conflictDiff(destPath, sourcePath, sourceKind, label) {
  const st = safeLstat(destPath);
  const resolved = st?.isSymbolicLink() ? safeRealpath(destPath) : destPath;
  const targetStat = resolved ? safeLstat(resolved) : null;
  if (!targetStat) return st?.isSymbolicLink() ? `    broken symlink -> ${readlinkSync(destPath)}` : '';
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

function projectSkillTargets(localDir, globalSkillTargets = []) {
  const targets = [join(localDir, '.agents', 'skills')];
  const wantsClaude = globalSkillTargets.some(t => t.endsWith('/.claude/skills')) || existsSync(join(localDir, '.claude'));
  if (wantsClaude) {
    targets.push(join(localDir, '.claude', 'skills'));
  }
  return targets;
}

function cleanupExternalSkillsJson(localDir, dryRun) {
  const jsonPath = join(localDir, '.agents', 'skills.json');
  if (!existsSync(jsonPath)) return null;
  try {
    const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
    if (!Array.isArray(data?.entries)) return null;
    const isExternalManagedPath = p =>
      typeof p === 'string' && (p.includes('/agent-sync/repo/projects/') || p.includes('/agear/repo/projects/'));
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

export function inspectProjects(repoDir, config, ledger) {
  const discovered = new Map(discoverRepoProjects(repoDir).map(p => [p.name, p]));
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

    for (const targetBase of projectSkillTargets(localDir, config.skillTargets)) {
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
          const check = inspectManagedCopy(destPath, s.path, 'dir', s.treeHash, rec.skills?.[`${targetBase}:${s.id}`]);
          items.push({ kind: 'project-skill', id: s.id, targetBase, destPath, sourcePath: s.path, hash: s.treeHash, ...check });
        }
        for (const [key, saved] of Object.entries(rec.skills ?? {})) {
          if (!key.startsWith(`${targetBase}:`)) continue;
          const id = key.slice(targetBase.length + 1);
          if (project.skills.some(s => s.id === id)) continue;
          const destPath = join(targetBase, id);
          const st = safeLstat(destPath);
          if (st && (st.isSymbolicLink() || (st.isDirectory() && directoryHash(destPath) === saved.hash))) {
            items.push({ kind: 'project-skill', id, targetBase, destPath, status: 'stale-removed' });
          }
        }
      }
    }

    for (const ext of project.ompExtensions) {
      const destPath = join(localDir, '.omp', 'extensions', ext.name);
      const check = inspectManagedCopy(destPath, ext.path, ext.kind, ext.hash, rec.ompExtensions?.[ext.name]);
      items.push({ kind: 'project-omp-ext', id: ext.name, entryKind: ext.kind, destPath, sourcePath: ext.path, hash: ext.hash, ...check });
    }
    for (const [extName, saved] of Object.entries(rec.ompExtensions ?? {})) {
      if (project.ompExtensions.some(e => e.name === extName)) continue;
      const destPath = join(localDir, '.omp', 'extensions', extName);
      const st = safeLstat(destPath);
      if (st && (st.isSymbolicLink() || (st.isFile() && fileHash(destPath) === saved.hash) || (st.isDirectory() && directoryHash(destPath) === saved.hash))) {
        items.push({ kind: 'project-omp-ext', id: extName, destPath, status: 'stale-removed' });
      }
    }

    for (const f of project.files) {
      const destPath = join(localDir, f.rel);
      const check = inspectManagedCopy(destPath, f.path, 'file', f.hash, rec.files?.[f.rel]);
      items.push({ kind: 'project-file', id: f.rel, destPath, sourcePath: f.path, hash: f.hash, ...check });
    }
    for (const [rel, saved] of Object.entries(rec.files ?? {})) {
      if (project.files.some(f => f.rel === rel)) continue;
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

export function applyProjects(repoDir, config, ledger, { dryRun = false, adopt = false, migrateLegacy = false, prune = true } = {}) {
  const allowAdopt = Boolean(adopt || migrateLegacy);
  const discovered = new Map(discoverRepoProjects(repoDir).map(p => [p.name, p]));
  const bindings = config.projects ?? {};
  const nextProjects = { ...(ledger.projects ?? {}) };
  const actions = [];

  for (const [name, localDir] of Object.entries(bindings)) {
    const project = discovered.get(name);
    if (!project) {
      actions.push({ project: name, id: name, action: 'skipped', hint: `projects/${name} does not exist in repo` });
      continue;
    }
    if (!existsSync(localDir)) {
      actions.push({ project: name, id: localDir, action: 'skipped', hint: 'bound local project directory does not exist on this machine' });
      continue;
    }

    const prevRec = ledger.projects?.[name] ?? { skills: {}, ompExtensions: {}, files: {} };
    const nextRec = {
      skills: { ...(prevRec.skills ?? {}) },
      ompExtensions: { ...(prevRec.ompExtensions ?? {}) },
      files: { ...(prevRec.files ?? {}) },
    };

    // Clean up any legacy external skills.json that agy rejects for escaping workspace root.
    const cleanupJson = cleanupExternalSkillsJson(localDir, dryRun);
    if (cleanupJson) {
      actions.push({ project: name, id: '.agents/skills.json', ...cleanupJson });
    }

    // 1. Project skills -> managed in-workspace real copies (compatible with agy, OMP, Pi, DSH, Codex, Claude)
    for (const targetBase of projectSkillTargets(localDir, config.skillTargets)) {
      const baseStat = safeLstat(targetBase);
      if (baseStat?.isSymbolicLink()) {
        const relTarget = targetBase.startsWith(localDir + '/') ? targetBase.slice(localDir.length + 1) : targetBase;
        if (!allowAdopt) {
          actions.push({
            project: name,
            id: relTarget,
            action: 'skipped-legacy-dir',
            hint: `Directory symlink -> ${readlinkSync(targetBase)}; run apply --adopt to convert to managed directory`,
          });
          continue;
        }
        actions.push({ project: name, id: relTarget, action: 'convert-dir-symlink', hint: `detached from ${readlinkSync(targetBase)}` });
        if (!dryRun) {
          rmSync(targetBase, { force: true });
          mkdirSync(targetBase, { recursive: true, mode: 0o755 });
        }
      }

      for (const s of project.skills) {
        const destPath = join(targetBase, s.id);
        const key = `${targetBase}:${s.id}`;
        const check = baseStat?.isSymbolicLink() && dryRun
          ? { status: 'needs-copy' }
          : inspectManagedCopy(destPath, s.path, 'dir', s.treeHash, prevRec.skills?.[key]);

        if (check.status === 'needs-copy' || check.status === 'needs-update' || (check.status === 'adoptable-symlink' && allowAdopt)) {
          const act = check.status === 'needs-copy' ? 'copy' : check.status === 'needs-update' ? 'update' : 'materialize-copy';
          actions.push({ project: name, id: `skill/${s.id}`, action: act, path: destPath });
          if (!dryRun) {
            copyTreeClean(s.path, destPath);
            nextRec.skills[key] = { target: s.path, hash: s.treeHash, mode: 'copy' };
          }
        } else if (check.status === 'synced' || (check.status === 'adoptable' && allowAdopt)) {
          if (check.status === 'adoptable') {
            actions.push({ project: name, id: `skill/${s.id}`, action: 'adopt', path: destPath });
          }
          if (!dryRun) nextRec.skills[key] = { target: s.path, hash: s.treeHash, mode: 'copy' };
        } else if (check.status === 'adoptable' || check.status === 'adoptable-symlink') {
          actions.push({ project: name, id: `skill/${s.id}`, action: 'skipped-adoptable', hint: 'Identical local skill; run apply --adopt to manage' });
        } else {
          actions.push({
            project: name,
            id: `skill/${s.id}`,
            action: 'conflict',
            hint: 'Local skill copy differs from repo; not overwritten',
            diff: conflictDiff(destPath, s.path, 'dir', `${name}/${s.id}`),
          });
        }
      }

      for (const [key, saved] of Object.entries(prevRec.skills ?? {})) {
        if (!key.startsWith(`${targetBase}:`)) continue;
        const id = key.slice(targetBase.length + 1);
        if (project.skills.some(s => s.id === id)) continue;
        const destPath = join(targetBase, id);
        const st = safeLstat(destPath);
        const safeToRemove = st && (
          st.isSymbolicLink() || (st.isDirectory() && saved.hash && directoryHash(destPath) === saved.hash)
        );
        if (safeToRemove) {
          if (prune) {
            actions.push({ project: name, id: `skill/${id}`, action: 'remove', path: destPath });
            if (!dryRun) {
              rmSync(destPath, { recursive: true, force: true });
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
      const destPath = join(localDir, '.omp', 'extensions', ext.name);
      const check = inspectManagedCopy(destPath, ext.path, ext.kind, ext.hash, prevRec.ompExtensions?.[ext.name]);
      if (check.status === 'needs-copy' || check.status === 'needs-update' || (check.status === 'adoptable-symlink' && allowAdopt)) {
        const act = check.status === 'needs-copy' ? 'copy' : check.status === 'needs-update' ? 'update' : 'materialize-copy';
        actions.push({ project: name, id: `omp-ext/${ext.name}`, action: act, path: destPath });
        if (!dryRun) {
          if (ext.kind === 'dir') copyTreeClean(ext.path, destPath);
          else copyFileClean(ext.path, destPath);
          nextRec.ompExtensions[ext.name] = { target: ext.path, hash: ext.hash, mode: 'copy' };
        }
      } else if (check.status === 'synced' || (check.status === 'adoptable' && allowAdopt)) {
        if (check.status === 'adoptable') actions.push({ project: name, id: `omp-ext/${ext.name}`, action: 'adopt', path: destPath });
        if (!dryRun) nextRec.ompExtensions[ext.name] = { target: ext.path, hash: ext.hash, mode: 'copy' };
      } else if (check.status === 'adoptable' || check.status === 'adoptable-symlink') {
        actions.push({ project: name, id: `omp-ext/${ext.name}`, action: 'skipped-adoptable', hint: 'Identical local extension; run apply --adopt to manage' });
      } else {
        actions.push({
          project: name,
          id: `omp-ext/${ext.name}`,
          action: 'conflict',
          hint: 'Local OMP extension differs from repo; not overwritten',
          diff: conflictDiff(destPath, ext.path, ext.kind, `${name}/${ext.name}`),
        });
      }
    }
    for (const [extName, saved] of Object.entries(prevRec.ompExtensions ?? {})) {
      if (project.ompExtensions.some(e => e.name === extName)) continue;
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
            rmSync(destPath, { recursive: true, force: true });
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
      const check = inspectManagedCopy(destPath, f.path, 'file', f.hash, prevRec.files?.[f.rel]);
      if (check.status === 'needs-copy' || check.status === 'needs-update' || (check.status === 'adoptable-symlink' && allowAdopt)) {
        const act = check.status === 'needs-copy' ? 'copy' : check.status === 'needs-update' ? 'update' : 'materialize-copy';
        actions.push({ project: name, id: `file/${f.rel}`, action: act, path: destPath });
        if (!dryRun) {
          copyFileClean(f.path, destPath);
          nextRec.files[f.rel] = { target: f.path, hash: f.hash, mode: 'copy' };
        }
      } else if (check.status === 'synced' || (check.status === 'adoptable' && allowAdopt)) {
        if (check.status === 'adoptable') actions.push({ project: name, id: `file/${f.rel}`, action: 'adopt', path: destPath });
        if (!dryRun) nextRec.files[f.rel] = { target: f.path, hash: f.hash, mode: 'copy' };
      } else if (check.status === 'adoptable' || check.status === 'adoptable-symlink') {
        actions.push({ project: name, id: `file/${f.rel}`, action: 'skipped-adoptable', hint: 'Identical local file; run apply --adopt to manage' });
      } else {
        actions.push({
          project: name,
          id: `file/${f.rel}`,
          action: 'conflict',
          hint: 'Local file differs from repo; not overwritten',
          diff: conflictDiff(destPath, f.path, 'file', `${name}/${f.rel}`),
        });
      }
    }
    for (const [rel, saved] of Object.entries(prevRec.files ?? {})) {
      if (project.files.some(f => f.rel === rel)) continue;
      const destPath = join(localDir, rel);
      const st = safeLstat(destPath);
      const safeToRemove = st && (
        st.isSymbolicLink() || (st.isFile() && saved.hash && fileHash(destPath) === saved.hash)
      );
      if (safeToRemove) {
        if (prune) {
          actions.push({ project: name, id: `file/${rel}`, action: 'remove', path: destPath });
          if (!dryRun) {
            rmSync(destPath, { force: true });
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
