import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { saveApplied } from '../core/config.mjs';
import { formatDirectoryDiff, formatUnifiedDiff } from '../core/diff.mjs';
import { createSecretBlockError, directoryHash, IGNORED_DIR_NAMES, isBinaryBuffer, isValidId, loadAllowSecretRules, scanMappedFilesForSecrets } from '../core/safety.mjs';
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
      if (/(?:^|\/)(?:agear|agent-sync)\/repo\/projects\//u.test(normalized)) {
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
export function harvestProjects(repoDir, config, ledger, { dryRun = false } = {}) {
  const reports = inspectProjects(repoDir, config, ledger);
  const groups = new Map();

  for (const pr of reports) {
    if (pr.missingInRepo || pr.missingLocalDir) continue;
    for (const item of pr.items) {
      if (item.status !== 'local-modified') continue;
      const groupKey = `${pr.name}:${item.repoRel}`;
      if (!groups.has(groupKey)) {
        groups.set(groupKey, { project: pr.name, items: [] });
      }
      groups.get(groupKey).items.push(item);
    }
  }

  if (groups.size === 0) {
    return { harvested: [], nextProjects: ledger.projects ?? {} };
  }

  for (const group of groups.values()) {
    const distinctHashes = new Set(group.items.map(i => i.localHash));
    if (distinctHashes.size > 1) {
      const paths = group.items.map(i => i.destPath).join(' vs ');
      const { itemLabel } = projectLedgerPlacement(group.items[0]);
      throw new Error(
        `Sync blocked: conflicting local edits for project/${group.project}/${itemLabel} across skill targets (${paths}). Reconcile them before running \`agear sync\`.`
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

  if (!dryRun && harvested.length > 0) {
    saveApplied({ ...ledger, projects: nextProjects });
  }

  return { harvested, nextProjects };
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
    const cleanupJson = cleanupExternalSkillsJson(localDir, dryRun, repoDir);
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
