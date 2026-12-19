import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { loadApplied, loadConfig, resolvePathArg, saveApplied } from './config.mjs';
import { formatDirectoryDiff, formatUnifiedDiff } from './diff.mjs';
import { AgearError, EXIT_CODES } from './errors.mjs';
import {
  conflictFiles,
  mergeInProgress,
  readConflictStages,
  runGit,
  stageFiles,
} from './git.mjs';
import {
  createSecretBlockError,
  decodeTextForSecurityScan,
  directoryHash,
  hasSymlinkedIntermediateDir,
  IGNORED_DIR_NAMES,
  isBinaryBuffer,
  loadAllowSecretRules,
  scanBufferForSecrets,
  scanMappedFilesForSecrets,
} from './safety.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import { applyProjects, inspectProjects } from '../hosts/projects.mjs';
import { applySkills, inspectSkills } from '../hosts/skills.mjs';

export const CONFLICT_MARKER_RE = /^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/mu;

export function hasConflictMarkers(text) {
  return CONFLICT_MARKER_RE.test(String(text ?? ''));
}

function shortProjectKind(kind) {
  if (kind === 'project-skill') return 'skill';
  if (kind === 'project-omp-ext') return 'omp-ext';
  return 'file';
}

function classifyGitConflict(stages) {
  if (stages.ours === null && stages.theirs === null) return 'both-deleted';
  if (stages.ours === null) return 'deleted-locally';
  if (stages.theirs === null) return 'deleted-remotely';
  if (stages.base === null) return 'both-added';
  return 'content';
}

function formatGitConflictDiff(stages) {
  const oursText = stages.ours ?? '';
  const theirsText = stages.theirs ?? '';
  if (!oursText && !theirsText) return '    [deleted on both sides]';
  const note = stages.ours === null && stages.theirs !== null
    ? '    [deleted locally, modified on remote — resolve with `local` (delete) or `repo` (keep remote)]\n'
    : stages.theirs === null && stages.ours !== null
      ? '    [modified locally, deleted on remote — resolve with `local` (keep local) or `repo` (delete)]\n'
      : '';
  if (isBinaryBuffer(Buffer.from(oursText, 'utf8')) || isBinaryBuffer(Buffer.from(theirsText, 'utf8'))) {
    return `${note}    [binary conflict] ${stages.file}`;
  }
  const diff = formatUnifiedDiff(oursText, theirsText, {
    oldLabel: `local/${stages.file}`,
    newLabel: `remote/${stages.file}`,
    context: 3,
  });
  return `${note}${diff.split('\n').map(l => `    ${l}`).join('\n')}`;
}

function formatSkillConflictDiff(id, repoSkillDir, targetPath, currentTarget) {
  const localStat = safeLstat(targetPath);
  const resolvedLocal = localStat?.isSymbolicLink() ? safeRealpath(targetPath) : targetPath;
  if (resolvedLocal && safeLstat(resolvedLocal)?.isDirectory()) {
    return formatDirectoryDiff(resolvedLocal, repoSkillDir, {
      localLabel: `local/${id}`,
      repoLabel: `repo/${id}`,
    });
  }
  if (currentTarget) {
    return `    symlink points to ${currentTarget} (repo path: ${repoSkillDir})`;
  }
  return `    [non-directory conflict at ${targetPath}]`;
}

function formatProjectConflictDiff(projectName, item) {
  const st = safeLstat(item.destPath);
  const resolved = st?.isSymbolicLink() ? safeRealpath(item.destPath) : item.destPath;
  const targetStat = resolved ? safeLstat(resolved) : null;
  if (!targetStat) {
    return st?.isSymbolicLink() ? `    broken symlink -> ${readlinkSync(item.destPath)}` : '    [missing local path]';
  }
  if (item.entryKind === 'dir' && targetStat.isDirectory()) {
    return formatDirectoryDiff(resolved, item.sourcePath, {
      localLabel: `local/${projectName}/${item.id}`,
      repoLabel: `repo/${projectName}/${item.id}`,
    });
  }
  if (item.entryKind === 'file' && targetStat.isFile()) {
    const lb = readFileSync(resolved);
    const rb = readFileSync(item.sourcePath);
    if (isBinaryBuffer(lb) || isBinaryBuffer(rb)) {
      return `    [binary diff] ${item.id} (${lb.length} B vs ${rb.length} B)`;
    }
    const diff = formatUnifiedDiff(lb.toString('utf8'), rb.toString('utf8'), {
      oldLabel: `local/${projectName}/${item.id}`,
      newLabel: `repo/${projectName}/${item.id}`,
    });
    return diff.split('\n').map(l => `    ${l}`).join('\n');
  }
  return `    [type mismatch at ${item.destPath}]`;
}

/**
 * Collect all unresolved conflicts (Git merge, global skill unmanaged, bound project unmanaged)
 * using deterministic conflict IDs.
 */
export function collectConflicts(cfg = loadConfig(), ledger = loadApplied()) {
  const conflicts = [];

  if (mergeInProgress(cfg.repoPath)) {
    for (const relFile of conflictFiles(cfg.repoPath)) {
      const stages = readConflictStages(cfg.repoPath, relFile);
      conflicts.push({
        id: `git:${relFile}`,
        kind: 'git-merge',
        subkind: classifyGitConflict(stages),
        file: relFile,
        repoPath: join(cfg.repoPath, relFile),
        localPaths: [],
        hasMarkers: hasConflictMarkers(stages.working ?? ''),
        stages,
        diff: formatGitConflictDiff(stages),
      });
    }
  }

  const skillItems = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets)
    .filter(s => s.status === 'unmanaged-conflict');
  const skillsById = new Map();
  for (const s of skillItems) {
    if (!skillsById.has(s.id)) skillsById.set(s.id, []);
    skillsById.get(s.id).push(s);
  }
  for (const [id, group] of skillsById.entries()) {
    const lead = group[0];
    conflicts.push({
      id: `skill:${id}`,
      kind: 'skill-unmanaged',
      itemId: id,
      repoPath: lead.path,
      localPaths: group.map(g => g.linkPath),
      hasMarkers: false,
      diff: formatSkillConflictDiff(id, lead.path, lead.linkPath, lead.currentTarget),
    });
  }

  const projectReports = inspectProjects(cfg.repoPath, cfg, ledger);
  const projectGroups = new Map();
  for (const pr of projectReports) {
    if (pr.missingInRepo || pr.missingLocalDir) continue;
    for (const item of pr.items) {
      if (item.status === 'symlink-escape') {
        conflicts.push({
          id: `project:${pr.name}/dir-symlink/${item.id}`,
          kind: 'project-symlink-escape',
          project: pr.name,
          itemId: item.id,
          repoPath: join(cfg.repoPath, 'projects', pr.name, 'skills'),
          localPaths: [item.destPath ?? item.targetBase],
          hasMarkers: false,
          diff: `    Symlinked directory escapes project root: ${item.destPath ?? item.targetBase}`,
        });
        continue;
      }
      if (item.status !== 'unmanaged-conflict') continue;
      const shortKind = shortProjectKind(item.kind);
      const cid = `project:${pr.name}/${shortKind}/${item.id}`;
      if (!projectGroups.has(cid)) {
        projectGroups.set(cid, { project: pr.name, shortKind, item, localPaths: [] });
      }
      projectGroups.get(cid).localPaths.push(item.destPath);
    }
  }
  for (const [cid, group] of projectGroups.entries()) {
    conflicts.push({
      id: cid,
      kind: 'project-unmanaged',
      project: group.project,
      shortKind: group.shortKind,
      itemKind: group.item.kind,
      itemId: group.item.id,
      entryKind: group.item.entryKind,
      repoRel: group.item.repoRel,
      repoPath: group.item.sourcePath,
      localPaths: [...new Set(group.localPaths)],
      hasMarkers: false,
      diff: formatProjectConflictDiff(group.project, group.item),
    });
  }

  return conflicts;
}

export function findConflict(conflicts, queryId) {
  const exact = conflicts.find(c => c.id === queryId);
  if (exact) return exact;

  const aliases = [
    queryId,
    `git:${queryId}`,
    queryId.startsWith('skill/') ? `skill:${queryId.slice('skill/'.length)}` : null,
    queryId.startsWith('project/') ? `project:${queryId.slice('project/'.length)}` : null,
  ].filter(Boolean);

  const matches = conflicts.filter(c =>
    aliases.includes(c.id) || c.file === queryId || c.itemId === queryId
  );

  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new AgearError(
      `Ambiguous conflict id "${queryId}". Matches: ${matches.map(m => m.id).join(', ')}`,
      { exitCode: EXIT_CODES.ERROR, code: 'AMBIGUOUS_CONFLICT_ID', details: { matches: matches.map(m => m.id) } },
    );
  }
  throw new AgearError(
    `No unresolved conflict matching "${queryId}". Run \`agear resolve\` to list active conflicts.`,
    { exitCode: EXIT_CODES.ERROR, code: 'CONFLICT_NOT_FOUND' },
  );
}

function scanTreeForSecretsAndMarkers(dirPath, repoRelPrefix, repoDir) {
  const entries = [];
  function walk(current, prefix) {
    for (const name of readdirSync(current).sort()) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(current, name);
      const st = safeLstat(full);
      if (!st || st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        entries.push({ fullPath: full, relativePath: `${repoRelPrefix}/${rel}` });
      }
    }
  }
  walk(dirPath, '');

  for (const entry of entries) {
    const buf = readFileSync(entry.fullPath);
    const text = decodeTextForSecurityScan(entry.relativePath, buf);
    if (text !== null && hasConflictMarkers(text)) {
      throw new AgearError(
        `Cannot resolve conflict: ${entry.fullPath} still contains unresolved Git conflict markers (<<<<<<<, =======, >>>>>>>).`,
        { exitCode: EXIT_CODES.ERROR, code: 'CONFLICT_MARKERS_PRESENT' },
      );
    }
  }

  const findings = scanMappedFilesForSecrets(entries, loadAllowSecretRules(repoDir));
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }
}

function hasNonSkillMdDivergence(localDir, repoTargetDir) {
  if (!localDir || !repoTargetDir || !safeLstat(localDir)?.isDirectory() || !safeLstat(repoTargetDir)?.isDirectory()) {
    return false;
  }
  const ignoreRelPaths = new Set(['SKILL.md']);
  return directoryHash(localDir, { ignoreRelPaths }) !== directoryHash(repoTargetDir, { ignoreRelPaths });
}

export function validateTextResolution(content, repoRel, repoDir, { fullPath = null } = {}) {
  if (hasConflictMarkers(content)) {
    throw new AgearError(
      'Cannot resolve conflict: resolved content still contains unresolved Git conflict markers (<<<<<<<, =======, >>>>>>>).',
      { exitCode: EXIT_CODES.ERROR, code: 'CONFLICT_MARKERS_PRESENT' },
    );
  }
  const resolvedPath = resolve(fullPath ?? join(repoDir, repoRel));
  const findings = scanBufferForSecrets(repoRel, Buffer.from(content, 'utf8'));
  const allowRules = loadAllowSecretRules(repoDir);
  const unallowed = findings
    .filter(f => !allowRules.some(r => r && r.file === f.file && (!r.rule || r.rule === f.rule)))
    .map(f => ({ ...f, path: resolvedPath }));
  if (unallowed.length > 0) {
    throw createSecretBlockError(unallowed, { repoDir });
  }
}

function readStdinContent(stdinText) {
  if (typeof stdinText === 'string') return stdinText;
  if (process.stdin.isTTY) {
    throw new AgearError('Reading resolution from `-` requires piped stdin.');
  }
  return readFileSync(0, 'utf8');
}

function copyTreeClean(srcDir, dstDir) {
  const srcReal = safeRealpath(srcDir) ?? resolve(srcDir);
  const dstReal = safeRealpath(dstDir) ?? resolve(dstDir);
  if (resolve(srcDir) === resolve(dstDir) || resolve(srcReal) === resolve(dstReal)) return;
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

function parseStrategy(strategyRaw) {
  if (strategyRaw === 'local' || strategyRaw === 'ours') return { kind: 'local' };
  if (strategyRaw === 'repo' || strategyRaw === 'theirs') return { kind: 'repo' };
  if (strategyRaw === '-') return { kind: 'stdin' };
  const resolved = resolvePathArg(strategyRaw);
  if (!existsSync(resolved)) {
    throw new AgearError(
      `Unknown resolution "${strategyRaw}" (or file not found at ${resolved}). Use: local, repo, <file-path>, or -.`,
    );
  }
  const st = safeLstat(resolved);
  return {
    kind: st?.isDirectory() ? 'dir' : 'file',
    path: resolved,
  };
}

/**
 * Apply a resolution to one conflict (`git-merge`, `skill-unmanaged`, or `project-unmanaged`).
 */
export function resolveConflictById(cfg, ledger, conflictId, strategyRaw, { stdinText, snapshot = null } = {}) {
  const conflict = snapshot ?? findConflict(collectConflicts(cfg, ledger), conflictId);
  const strategy = parseStrategy(strategyRaw);

  if (conflict.kind === 'git-merge') {
    if (strategy.kind === 'dir') {
      throw new AgearError(`Cannot resolve single file conflict "${conflict.id}" with a directory (${strategy.path}).`);
    }
    const repoRoot = resolve(cfg.repoPath);
    const fullPath = resolve(repoRoot, conflict.file);
    const rel = relative(repoRoot, fullPath);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.split(/[\\/]/u)[0] === '.git') {
      throw new AgearError(`Refusing to resolve unsafe Git conflict path "${conflict.file}".`);
    }
    if (hasSymlinkedIntermediateDir(repoRoot, rel)) {
      throw new AgearError(`Refusing to resolve Git conflict "${conflict.file}" through a symlinked directory.`);
    }
    const leafStat = safeLstat(fullPath);
    if (leafStat && leafStat.isDirectory() && !leafStat.isSymbolicLink()) {
      throw new AgearError(`Cannot resolve single-file Git conflict "${conflict.file}": target path is a directory.`);
    }
    let content = null;
    let deleted = false;
    if (strategy.kind === 'local') {
      if (conflict.stages.ours === null) deleted = true;
      else content = conflict.stages.ours;
    } else if (strategy.kind === 'repo') {
      if (conflict.stages.theirs === null) deleted = true;
      else content = conflict.stages.theirs;
    } else if (strategy.kind === 'stdin') {
      content = readStdinContent(stdinText);
    } else {
      content = readFileSync(strategy.path, 'utf8');
    }

    if (deleted) {
      rmSync(fullPath, { force: true });
      runGit(['rm', '-f', '--ignore-unmatch', '--', conflict.file], { cwd: cfg.repoPath });
      return { id: conflict.id, kind: conflict.kind, strategy: strategy.kind, action: 'deleted', file: conflict.file };
    }

    validateTextResolution(content, conflict.file, cfg.repoPath, { fullPath });
    if (leafStat?.isSymbolicLink()) {
      rmSync(fullPath, { force: true });
    }
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
    stageFiles(cfg.repoPath, [conflict.file]);
    return { id: conflict.id, kind: conflict.kind, strategy: strategy.kind, action: 'staged', file: conflict.file };
  }

  if (conflict.kind === 'project-symlink-escape') {
    throw new AgearError(
      `Cannot auto-resolve directory symlink conflict "${conflict.id}". Replace the symlinked directory at ${conflict.localPaths[0]} with a real directory manually.`,
      { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'SYMLINK_ESCAPE_MANUAL' },
    );
  }

  if (conflict.kind === 'skill-unmanaged') {
    const repoSkillDir = join(cfg.repoPath, 'skills', conflict.itemId);
    if (strategy.kind === 'local') {
      const distinctLocals = [];
      const seenReals = new Set();
      for (const p of conflict.localPaths) {
        const real = safeRealpath(p) ?? resolve(p);
        if (!seenReals.has(real)) {
          seenReals.add(real);
          distinctLocals.push(real);
        }
      }
      if (distinctLocals.length > 1) {
        const hashes = new Set(
          distinctLocals.map(p => (safeLstat(p)?.isDirectory() ? directoryHash(p) : `non-dir:${p}`)),
        );
        if (hashes.size > 1) {
          throw new AgearError(
            `Multiple unmanaged local copies differ for "${conflict.id}" (${distinctLocals.join(' vs ')}). Pass the merged directory explicitly: \`agear resolve ${conflict.id} <merged-dir>\`.`,
            {
              exitCode: EXIT_CODES.ACTION_REQUIRED,
              code: 'MULTI_TARGET_CONFLICT',
              details: { id: conflict.id, localPaths: distinctLocals },
            },
          );
        }
      }
      const leadLocal = distinctLocals[0] ?? safeRealpath(conflict.localPaths[0]) ?? conflict.localPaths[0];
      if (!leadLocal || !safeLstat(leadLocal)?.isDirectory()) {
        throw new AgearError(
          `Local path ${conflict.localPaths[0]} is not a valid skill directory; resolve with \`repo\` or a valid directory path.`,
        );
      }
      const leadReal = safeRealpath(leadLocal) ?? resolve(leadLocal);
      const repoSkillReal = safeRealpath(repoSkillDir) ?? resolve(repoSkillDir);
      if (resolve(leadLocal) === resolve(repoSkillDir) || resolve(leadReal) === resolve(repoSkillReal)) {
        throw new AgearError(
          `Refusing to resolve "${conflict.id}" with local: local path already points to the sync repo skill directory.`,
        );
      }
      scanTreeForSecretsAndMarkers(leadLocal, `skills/${conflict.itemId}`, cfg.repoPath);
      copyTreeClean(leadLocal, repoSkillDir);
    } else if (strategy.kind === 'dir') {
      scanTreeForSecretsAndMarkers(strategy.path, `skills/${conflict.itemId}`, cfg.repoPath);
      copyTreeClean(strategy.path, repoSkillDir);
    } else if (strategy.kind === 'file' || strategy.kind === 'stdin') {
      const leadLocal = safeRealpath(conflict.localPaths[0]) ?? conflict.localPaths[0];
      if (hasNonSkillMdDivergence(leadLocal, repoSkillDir)) {
        throw new AgearError(
          `Conflict "${conflict.id}" also has differing auxiliary files/scripts outside SKILL.md. Assemble the merged skill folder in a temporary directory and run \`agear resolve ${conflict.id} <merged-dir>\`, or choose \`local\` / \`repo\`.`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'DIRECTORY_MERGE_REQUIRED',
            details: { id: conflict.id, repoPath: repoSkillDir, localPaths: conflict.localPaths },
          },
        );
      }
      const content = strategy.kind === 'stdin' ? readStdinContent(stdinText) : readFileSync(strategy.path, 'utf8');
      validateTextResolution(content, `skills/${conflict.itemId}/SKILL.md`, cfg.repoPath, { fullPath: join(repoSkillDir, 'SKILL.md') });
      mkdirSync(repoSkillDir, { recursive: true });
      writeFileSync(join(repoSkillDir, 'SKILL.md'), content, 'utf8');
    }

    for (const lp of conflict.localPaths) {
      rmSync(lp, { recursive: true, force: true });
    }
    const skillResult = applySkills(cfg.repoPath, ledger, {
      targets: cfg.skillTargets,
      prune: false,
    });
    saveApplied({ ...ledger, skills: skillResult.nextSkills });
    return { id: conflict.id, kind: conflict.kind, strategy: strategy.kind, action: 'linked', repoPath: repoSkillDir };
  }

  // project-unmanaged
  if (strategy.kind === 'local') {
    const leadLocal = safeRealpath(conflict.localPaths[0]) ?? conflict.localPaths[0];
    const st = leadLocal ? safeLstat(leadLocal) : null;
    const leadReal = leadLocal ? (safeRealpath(leadLocal) ?? resolve(leadLocal)) : null;
    const repoReal = safeRealpath(conflict.repoPath) ?? resolve(conflict.repoPath);
    if (leadLocal && (resolve(leadLocal) === resolve(conflict.repoPath) || resolve(leadReal) === resolve(repoReal))) {
      throw new AgearError(
        `Refusing to resolve "${conflict.id}" with local: local path already points to the sync repo path.`,
      );
    }
    if (conflict.entryKind === 'dir') {
      if (!st?.isDirectory()) {
        throw new AgearError(`Local path ${conflict.localPaths[0]} is not a directory.`);
      }
      scanTreeForSecretsAndMarkers(leadLocal, conflict.repoRel, cfg.repoPath);
      copyTreeClean(leadLocal, conflict.repoPath);
    } else {
      if (!st?.isFile()) {
        throw new AgearError(`Local path ${conflict.localPaths[0]} is not a file.`);
      }
      const content = readFileSync(leadLocal, 'utf8');
      validateTextResolution(content, conflict.repoRel, cfg.repoPath, { fullPath: leadLocal });
      mkdirSync(dirname(conflict.repoPath), { recursive: true });
      copyFileSync(leadLocal, conflict.repoPath);
    }
  } else if (strategy.kind === 'dir') {
    if (conflict.entryKind !== 'dir') {
      throw new AgearError(`Conflict "${conflict.id}" is a file; provide a file path or '-' instead of a directory.`);
    }
    scanTreeForSecretsAndMarkers(strategy.path, conflict.repoRel, cfg.repoPath);
    copyTreeClean(strategy.path, conflict.repoPath);
  } else if (strategy.kind === 'file' || strategy.kind === 'stdin') {
    if (conflict.entryKind === 'dir') {
      const leadLocal = safeRealpath(conflict.localPaths[0]) ?? conflict.localPaths[0];
      if (hasNonSkillMdDivergence(leadLocal, conflict.repoPath)) {
        throw new AgearError(
          `Conflict "${conflict.id}" also has differing auxiliary files/scripts outside SKILL.md. Assemble the merged skill folder in a temporary directory and run \`agear resolve ${conflict.id} <merged-dir>\`, or choose \`local\` / \`repo\`.`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'DIRECTORY_MERGE_REQUIRED',
            details: { id: conflict.id, repoPath: conflict.repoPath, localPaths: conflict.localPaths },
          },
        );
      }
      const content = strategy.kind === 'stdin' ? readStdinContent(stdinText) : readFileSync(strategy.path, 'utf8');
      validateTextResolution(content, `${conflict.repoRel}/SKILL.md`, cfg.repoPath, { fullPath: join(conflict.repoPath, 'SKILL.md') });
      mkdirSync(conflict.repoPath, { recursive: true });
      writeFileSync(join(conflict.repoPath, 'SKILL.md'), content, 'utf8');
    } else {
      const content = strategy.kind === 'stdin' ? readStdinContent(stdinText) : readFileSync(strategy.path, 'utf8');
      validateTextResolution(content, conflict.repoRel, cfg.repoPath, { fullPath: conflict.repoPath });
      mkdirSync(dirname(conflict.repoPath), { recursive: true });
      writeFileSync(conflict.repoPath, content, 'utf8');
    }
  }

  for (const lp of conflict.localPaths) {
    rmSync(lp, { recursive: true, force: true });
  }
  const applied = applyProjects(cfg.repoPath, cfg, ledger, {
    adopt: true,
    migrateLegacy: true,
    prune: false,
    onlyProject: conflict.project,
  });
  saveApplied({ ...ledger, projects: applied.nextProjects });
  return {
    id: conflict.id,
    kind: conflict.kind,
    strategy: strategy.kind,
    action: 'projected',
    repoPath: conflict.repoPath,
  };
}
