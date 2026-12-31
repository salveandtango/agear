import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { getBuiltinAgearSkill, isBuiltinAgearSpec, isBuiltinSkillMeta } from '../core/builtin-skill.mjs';
import { assertWorkspaceInitialized, loadApplied, loadConfig, resolvePathArg } from '../core/config.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import { dirtyPaths, isGitRepo } from '../core/git.mjs';
import {
  assertDirectoryHasNoSecrets,
  directoryHash,
  formatSecretFindings,
  isValidId,
  isValidProjectName,
  loadAllowSecretRules,
  scanDirectoryTreeForSecrets,
  scanFilesForSecrets,
} from '../core/safety.mjs';
import {
  aiPromptLine,
  callout,
  createProgress,
  createYielder,
  formatBulletList,
  formatInlineOrBulletList,
  formatUpstreamUpdateList,
  getTerminalWidth,
  icon,
  section,
  stripControlChars,
  style,
} from '../core/ui.mjs';
import {
  copyUpstreamTree,
  discoverSkillsInClone,
  defaultSkillLockPath,
  getKnownUpstreamUpdates,
  importFromSkillLock,
  installBuiltinAgearSkill,
  loadUpstreams,
  normalizeRepoSpec,
  parseAddCommandInput,
  projectSkillLockPaths,
  resolveCloneSubdir,
  resolveRemoteHead,
  resolveRemoteHeadAsync,
  saveUpstreams,
  saveUpstreamUpdateCache,
  shallowClone,
  shallowCloneAsync,
} from '../core/upstream.mjs';
import { copyTreeDereference, safeLstat, safeRealpath } from '../hosts/common.mjs';
import { detectProjectSkillRels, ensureRepoProjectSkillsDir, harvestProjects } from '../hosts/projects.mjs';
import { runApply } from './apply.mjs';
import { runProject } from './project.mjs';
import { updateAllExternalSources } from './sources.mjs';
import { runSync } from './sync.mjs';
const DEFAULT_UPDATE_CONCURRENCY = 5;

function buildGitOpts(opts) {
  const gitOpts = {};
  if (opts.env !== undefined) gitOpts.env = opts.env;
  if (opts.checkGhAuth !== undefined) gitOpts.checkGhAuth = opts.checkGhAuth;
  return gitOpts;
}

function resolveConcurrency(value) {
  if (value === undefined) return DEFAULT_UPDATE_CONCURRENCY;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : DEFAULT_UPDATE_CONCURRENCY;
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatUpdateProgress({ completed, totalRepos, active, actionText }) {
  const activeNames = [...active.values()];
  const activeSummary = activeNames.length > 1
    ? ` (${activeNames.length} active: ${activeNames.slice(0, 2).join(', ')}${activeNames.length > 2 ? `, +${activeNames.length - 2}` : ''})`
    : '';
  return `[${completed}/${totalRepos}] ${actionText}${activeSummary}...`;
}

function resolveSafeUpstreamDest(repoPath, id, meta) {
  if (meta?.project) {
    if (!isValidProjectName(meta.project)) return null;
    const prefix = `project/${meta.project}/`;
    const skillId = meta.skillId || (id.startsWith(prefix) ? id.slice(prefix.length) : id);
    if (!isValidId(skillId)) return null;
    return {
      label: `project/${meta.project}/${skillId}`,
      destDir: join(repoPath, 'projects', meta.project, 'skills', skillId),
      skillId,
    };
  }
  if (!isValidId(id)) return null;
  return {
    label: `skill/${id}`,
    destDir: join(repoPath, 'skills', id),
    skillId: id,
  };
}

async function processUpstreamGroup(group, index, { cfg, check, overwrite = false, gitOpts, onPhase }) {
  const result = { updated: [], upToDate: [], available: [], skippedModified: [], errors: [], skillUpdates: [] };
  const skillCountLabel = group.items.length > 1 ? ` (${group.items.length} skills)` : ` (${group.items[0][0]})`;

  onPhase(index, group.source, `Checking ${group.source}${skillCountLabel}`);
  let remoteCommit;
  try {
    remoteCommit = await resolveRemoteHeadAsync(group.url, group.ref, gitOpts);
  } catch (error) {
    result.errors.push(`${group.source}: ${error.message}`);
    return result;
  }

  const needsFetch = group.items.some(([, meta]) => meta.commit !== remoteCommit);
  if (!needsFetch) {
    for (const [id] of group.items) result.upToDate.push(id);
    return result;
  }

  if (check) {
    for (const [id, meta] of group.items) {
      if (meta.commit === remoteCommit) result.upToDate.push(id);
      else result.available.push({ id, source: group.source, from: meta.commit?.slice(0, 8) ?? 'unpinned', to: remoteCommit.slice(0, 8), toCommit: remoteCommit });
    }
    return result;
  }

  onPhase(index, group.source, `Cloning ${group.source}${skillCountLabel}`);
  let cloned;
  try {
    cloned = await shallowCloneAsync(group.url, group.ref, gitOpts);
  } catch (error) {
    result.errors.push(`${group.source}: ${error.message}`);
    return result;
  }

  try {
    const maybeYield = createYielder(25);
    for (const [id, meta] of group.items) {
      const target = resolveSafeUpstreamDest(cfg.repoPath, id, meta);
      if (!target) {
        result.errors.push(`${id}: invalid skill or project identifier in upstreams.json`);
        continue;
      }
      onPhase(index, group.source, `Updating ${target.label} from ${group.source}`);
      let resolvedSrc;
      try {
        resolvedSrc = resolveCloneSubdir(cloned.dir, meta.subpath || '.');
      } catch (error) {
        result.errors.push(`${target.label}: ${error.message}`);
        continue;
      }
      let { sub, dir: srcDir } = resolvedSrc;
      const destDir = target.destDir;
      let mdStat = safeLstat(join(srcDir, 'SKILL.md'));
      if ((!mdStat || !mdStat.isFile()) && (!meta.subpath || meta.subpath === '.')) {
        try {
          const matches = discoverSkillsInClone(cloned.dir).filter(d => d.id === target.skillId);
          if (matches.length === 1) {
            sub = matches[0].subpath;
            srcDir = matches[0].dir;
            mdStat = safeLstat(join(srcDir, 'SKILL.md'));
          }
        } catch {
          // Keep standard missing-SKILL.md error below.
        }
      }
      if (!mdStat || !mdStat.isFile()) {
        result.errors.push(`${target.label}: upstream subpath "${sub}" no longer contains SKILL.md in ${group.source}`);
        continue;
      }
      const exclude = meta.exclude ?? [];
      const ignoreRelPaths = new Set(exclude);
      const beforeHash = existsSync(destDir) ? directoryHash(destDir) : null;
      const beforeComparableHash = existsSync(destDir)
        ? (ignoreRelPaths.size ? directoryHash(destDir, { ignoreRelPaths }) : beforeHash)
        : null;
      if (!overwrite && meta.treeHash && beforeComparableHash && beforeComparableHash !== meta.treeHash) {
        const upstreamHash = ignoreRelPaths.size ? directoryHash(srcDir, { ignoreRelPaths }) : directoryHash(srcDir);
        if (upstreamHash === meta.treeHash || upstreamHash === beforeComparableHash) {
          result.skillUpdates.push([id, {
            ...meta,
            subpath: sub,
            commit: cloned.commit,
            treeHash: upstreamHash === beforeComparableHash ? beforeComparableHash : meta.treeHash,
            updatedAt: new Date().toISOString(),
          }]);
          result.upToDate.push(id);
          await maybeYield();
          continue;
        }
        result.skippedModified.push({
          id,
          label: target.label,
          source: group.source,
          url: group.url,
          ref: group.ref ?? null,
          subpath: sub,
          fromCommit: meta.commit ?? null,
          toCommit: cloned.commit,
          repoPath: destDir,
        });
        await maybeYield();
        continue;
      }
      const afterHash = copyUpstreamTree(srcDir, destDir, exclude);
      result.skillUpdates.push([id, {
        ...meta,
        subpath: sub,
        commit: cloned.commit,
        treeHash: afterHash,
        updatedAt: new Date().toISOString(),
      }]);
      if (beforeHash === afterHash) {
        result.upToDate.push(id);
      } else {
        result.updated.push({ id, source: group.source, commit: cloned.commit.slice(0, 8) });
      }
      await maybeYield();
    }
  } finally {
    cloned.cleanup();
  }

  return result;
}

async function finalizeAddedSkills({ cfg, upstreams, added, sourceLabel, versionTag, itemDetail, opts, progress, project = null }) {
  if (upstreams) saveUpstreams(cfg.repoPath, upstreams);

  progress.update('Scanning added skill(s) for secrets...');
  const prefix = project ? `projects/${project}/skills/` : 'skills/';
  const baseDir = project ? join(cfg.repoPath, 'projects', project, 'skills') : join(cfg.repoPath, 'skills');
  const findings = [];
  for (const a of added) {
    findings.push(...scanDirectoryTreeForSecrets(join(baseDir, a.id), `${prefix}${a.id}`, cfg.repoPath));
  }

  const safeSource = stripControlChars(sourceLabel);
  const lines = [
    `${icon.ok()} ${style.white(`Added ${added.length} skill(s)`)} ${project ? `${style.dim('to project')} ${style.white(project)} ` : ''}${style.dim('from')} ${style.white(safeSource)}${versionTag ? ` ${style.dim(`(${versionTag})`)}` : ''}:`,
    ...added.map(a => `  ${icon.bullet()} ${style.white(project ? `project/${project}/${a.id}` : `skill/${a.id}`)} ${style.dim(`(${itemDetail(a)})`)}`),
  ];
  if (findings.length) {
    lines.push('', `${icon.warn()} ${style.yellow(`Warning: ${findings.length} potential secret match(es) detected:`)}`);
    lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
  }

  let applied = null;
  if (!opts.noApply) {
    applied = await runApply({
      host: opts.host,
      progress,
      env: opts.env,
      secretsFile: opts.secretsFile,
      checkGhAuth: opts.checkGhAuth,
      columns: opts.columns,
    });
    lines.push('', applied.text);
  }
  const width = getTerminalWidth({ columns: opts.columns });
  lines.push('', callout('Next steps', [
    `Run ${style.cmd('agear sync')} to push to your personal repo and share with other machines.`,
  ], 'info', { width }));
  return { text: lines.join('\n'), added, findings, ...(applied ? { exitCode: applied.exitCode } : {}) };
}

async function runAddBuiltinAgearSkill({ cfg, opts, progress, project = null }) {
  const builtin = getBuiltinAgearSkill();
  const id = opts.name || builtin.id;
  if (!isValidId(id)) {
    throw new Error(`Invalid skill id "${id}". Pass --name <valid-id>.`);
  }
  if (project && !isValidProjectName(project)) {
    throw new Error(`Invalid project name "${project}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  progress.update(`Installing built-in ${project ? `project/${project}/${id}` : `skill/${id}`}...`);
  const targetBase = project
    ? ensureRepoProjectSkillsDir(cfg.repoPath, project)
    : join(cfg.repoPath, 'skills');
  const exclude = opts.exclude ?? [];
  const { upstreams } = installBuiltinAgearSkill(cfg.repoPath, {
    id,
    project,
    exclude,
    targetBase,
    save: false,
  });
  return await finalizeAddedSkills({
    cfg,
    upstreams,
    added: [{ id, subpath: builtin.subpath, version: builtin.version, source: builtin.source, commit: `v${builtin.version}` }],
    sourceLabel: builtin.source,
    versionTag: `v${builtin.version}`,
    itemDetail: () => 'built-in CLI companion skill',
    opts,
    progress,
    project,
  });
}

function isBareGitDir(dir) {
  return existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'));
}

function looksLikeLocalPath(spec) {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('/')
    || trimmed === '~'
    || trimmed.startsWith('~/')
    || trimmed.startsWith('~\\')
    || /^\.\.?[\\/]/u.test(trimmed)
    || /^[A-Za-z]:[\\/]/u.test(trimmed)
    || /^(?:\\\\|\/\/)/u.test(trimmed)
  );
}

function listDirectSkillSubdirs(dir) {
  const out = [];
  const rootReal = safeRealpath(dir);
  if (!rootReal) return out;
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith('.')) continue;
    const child = join(dir, entry);
    const childStat = safeLstat(child);
    if (!childStat) continue;
    if (childStat.isSymbolicLink()) {
      const resolved = safeRealpath(child);
      if (!resolved) continue;
      if (resolved === rootReal || !resolved.startsWith(rootPrefix)) continue;
      if (!safeLstat(resolved)?.isDirectory()) continue;
    } else if (!childStat.isDirectory()) {
      continue;
    }
    if (!existsSync(join(child, 'SKILL.md'))) continue;
    out.push({ id: entry, dir: child });
  }
  return out;
}

async function runAddLocalSkills({ cfg, resolvedPath, skillEntries, project, opts, progress }) {
  if (project && !isValidProjectName(project)) {
    throw new Error(`Invalid project name "${project}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  const targetBase = project
    ? ensureRepoProjectSkillsDir(cfg.repoPath, project)
    : join(cfg.repoPath, 'skills');
  mkdirSync(targetBase, { recursive: true, mode: 0o755 });

  const exclude = opts.exclude ?? [];
  const added = [];
  const prefix = project ? `projects/${project}/skills/` : 'skills/';
  for (let i = 0; i < skillEntries.length; i++) {
    const entry = skillEntries[i];
    const id = (skillEntries.length === 1 && opts.name) ? opts.name : entry.id;
    if (!isValidId(id)) {
      throw new Error(`Invalid skill id "${id}". Pass --name <valid-id>.`);
    }
    assertDirectoryHasNoSecrets(entry.dir, `${prefix}${id}`, cfg.repoPath);
  }
  const maybeYield = createYielder(25);
  for (let i = 0; i < skillEntries.length; i++) {
    const entry = skillEntries[i];
    const id = (skillEntries.length === 1 && opts.name) ? opts.name : entry.id;
    progress.update(`Copying ${project ? `project/${project}/${id}` : `skill/${id}`} (${i + 1}/${skillEntries.length})...`);
    const dest = join(targetBase, id);
    const srcReal = safeRealpath(entry.dir);
    const dstReal = safeRealpath(dest);
    if (!srcReal || !dstReal || srcReal !== dstReal) {
      rmSync(dest, { recursive: true, force: true });
      copyTreeDereference(entry.dir, dest, exclude);
    }
    added.push({ id, from: entry.dir });
    await maybeYield();
  }

  return await finalizeAddedSkills({
    cfg,
    upstreams: null,
    added,
    sourceLabel: resolvedPath,
    versionTag: 'local',
    itemDetail: () => 'local folder',
    opts,
    progress,
    project,
  });
}

export async function runAddSkill(args, opts = {}) {
  const cfg = loadConfig();
  assertWorkspaceInitialized(cfg.repoPath);
  const parsed = parseAddCommandInput(args, opts);
  const repoSpec = parsed.spec;
  if (!repoSpec) {
    throw new Error('Usage: agear add <github-url | owner/repo | "npx skills add ..." | local-path | agear> [--project <name>] [--name <id>] [--no-apply]');
  }

  const effName = parsed.name;
  const effProject = parsed.project;
  const effExclude = parsed.exclude;
  const trimmedSpec = String(repoSpec).trim();
  const resolvedLocal = resolvePathArg(trimmedSpec);
  const localStat = safeLstat(resolvedLocal);
  const localTargetIsDir = Boolean(localStat && (() => {
    try { return statSync(resolvedLocal).isDirectory(); } catch { return false; }
  })());
  if (looksLikeLocalPath(trimmedSpec) && !localTargetIsDir) {
    if (existsSync(resolvedLocal)) {
      throw new AgearError(`Local path is not a directory: ${trimmedSpec}`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'LOCAL_PATH_NOT_DIRECTORY',
      });
    }
    throw new AgearError(`Local path does not exist: ${trimmedSpec}`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'LOCAL_PATH_NOT_FOUND',
    });
  }
  const cwdExists = Boolean(localStat);
  const progress = opts.progress ?? createProgress({
    onUpdate: opts.onProgress,
    enabled: opts.json ? false : undefined,
  });
  const ownsProgress = !opts.progress;

  if (isBuiltinAgearSpec(trimmedSpec, { cwdExists })) {
    try {
      return await runAddBuiltinAgearSkill({ cfg, opts: { ...opts, name: effName, exclude: effExclude }, progress, project: effProject });
    } finally {
      if (ownsProgress) progress.stop();
    }
  }

  // Detect local paths: single skill dir, batch skills dir, or project root (while preserving local Git upstream repos)
  if (localTargetIsDir && !trimmedSpec.endsWith('.git') && !isBareGitDir(resolvedLocal)) {
    const hasDotGit = existsSync(join(resolvedLocal, '.git'));
    const hasRootSkill = existsSync(join(resolvedLocal, 'SKILL.md'));
    const projectSkillRels = detectProjectSkillRels(resolvedLocal);
    const hasSkillsDirWithSkills = existsSync(join(resolvedLocal, 'skills'))
      && listDirectSkillSubdirs(join(resolvedLocal, 'skills')).length > 0;
    const isLocalGitUpstream = hasDotGit && !projectSkillRels.length && (
      Boolean(parsed.ref || parsed.subpath || effExclude.length)
      || hasRootSkill
      || hasSkillsDirWithSkills
    );

    if (!isLocalGitUpstream) {
      try {
        if (hasRootSkill) {
          return await runAddLocalSkills({
            cfg,
            resolvedPath: resolvedLocal,
            skillEntries: [{ id: basename(resolvedLocal), dir: resolvedLocal }],
            project: effProject,
            opts: { ...opts, name: effName, exclude: effExclude },
            progress,
          });
        }
        if (projectSkillRels.length > 0 && !effProject) {
          return await runProject(['add', resolvedLocal], { name: effName || undefined, noApply: opts.noApply });
        }
        const childSkills = listDirectSkillSubdirs(resolvedLocal);
        if (childSkills.length > 0) {
          let selected = childSkills;
          if (effName && childSkills.length > 1) {
            const matched = childSkills.filter(s => s.id === effName);
            if (!matched.length) {
              throw new Error(`Skill "${effName}" not found in ${resolvedLocal}. Available: ${childSkills.map(s => s.id).join(', ')}`);
            }
            selected = matched;
          }
          return await runAddLocalSkills({
            cfg,
            resolvedPath: resolvedLocal,
            skillEntries: selected,
            project: effProject,
            opts: { ...opts, name: effName, exclude: effExclude },
            progress,
          });
        }
        if (!effProject) {
          return await runProject(['add', resolvedLocal], { name: effName || undefined, noApply: opts.noApply });
        }
        throw new Error(`No SKILL.md found in ${resolvedLocal}.`);
      } finally {
        if (ownsProgress) progress.stop();
      }
    }
  }

  const specForUpstream = localTargetIsDir && (existsSync(join(resolvedLocal, '.git')) || isBareGitDir(resolvedLocal))
    ? resolvedLocal
    : trimmedSpec;
  const { source, url, fetchUrl, ref: urlRef, subpath: urlSubpath } = normalizeRepoSpec(specForUpstream);
  const effRef = parsed.ref || urlRef || null;
  const effSubpath = parsed.subpath || urlSubpath || null;
  const safeSource = stripControlChars(source);

  if (effProject && !isValidProjectName(effProject)) {
    throw new Error(`Invalid project name "${effProject}". Use letters, digits, dots, hyphens, or underscores.`);
  }

  let cloned;
  try {
    progress.update(`Cloning ${safeSource}...`);
    cloned = await shallowCloneAsync(fetchUrl || url, effRef, buildGitOpts(opts));
    progress.update(`Discovering skills in ${safeSource}...`);
    const discovered = discoverSkillsInClone(cloned.dir, effSubpath);
    if (!discovered.length) {
      throw new Error(`No SKILL.md found in ${source}. Specify --subpath <dir> if it lives deeper.`);
    }

    let targets = discovered;
    if (effName && !effSubpath && discovered.length > 1) {
      const matched = discovered.filter(d => d.id === effName);
      if (!matched.length) {
        throw new Error(`Skill "${effName}" not found in ${source}. Available: ${discovered.map(d => d.id).join(', ')}`);
      }
      targets = matched;
    }

    const upstreams = loadUpstreams(cfg.repoPath);
    const added = [];
    const targetBase = effProject
      ? ensureRepoProjectSkillsDir(cfg.repoPath, effProject)
      : join(cfg.repoPath, 'skills');

    const maybeYield = createYielder(25);
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      const id = (targets.length === 1 && effName) ? effName : (item.id || source.split('/').at(-1).replace(/\.git$/u, ''));
      if (!isValidId(id)) {
        throw new Error(`Invalid skill id "${id}". Pass --name <valid-id>.`);
      }
      progress.update(`Copying ${effProject ? `project/${effProject}/${id}` : `skill/${id}`} (${i + 1}/${targets.length})...`);
      const dest = join(targetBase, id);
      const treeHash = copyUpstreamTree(item.dir, dest, effExclude);
      const upstreamKey = effProject ? `project/${effProject}/${id}` : id;
      upstreams.skills[upstreamKey] = {
        source,
        url,
        subpath: item.subpath,
        ref: effRef,
        commit: cloned.commit,
        treeHash,
        exclude: effExclude,
        ...(effProject ? { project: effProject, skillId: id } : {}),
        updatedAt: new Date().toISOString(),
      };
      added.push({ id, subpath: item.subpath, commit: cloned.commit });
      await maybeYield();
    }

    return await finalizeAddedSkills({
      cfg,
      upstreams,
      added,
      sourceLabel: source,
      versionTag: cloned.commit.slice(0, 8),
      itemDetail: a => `subpath: ${a.subpath}`,
      opts,
      progress,
      project: effProject,
    });
  } finally {
    if (cloned) cloned.cleanup();
    if (ownsProgress) progress.stop();
  }
}

export async function runUpdateSkills(args, opts = {}) {
  const cfg = loadConfig();
  const hasPersonalRepo = isGitRepo(cfg.repoPath, { env: opts.env });
  const hasExternalSources = Object.keys(cfg.sources ?? {}).length > 0;
  if (!hasPersonalRepo && hasExternalSources) {
    const extRes = await updateAllExternalSources(cfg, loadApplied(), {
      env: opts.env,
      checkGhAuth: opts.checkGhAuth,
      platform: opts.platform,
      linkOps: opts.linkOps,
    });
    const hasErr = extRes.results.some(r => r.status === 'error');
    const lines = [
      `${hasErr ? icon.warn() : icon.ok()} ${style.white(`Updated ${extRes.results.length} external source(s) (consumer mode):`)}`,
      ...extRes.results.map(r => `  ${icon.bullet()} ${style.white(r.id)}: ${r.status}${r.message ? ` — ${r.message}` : ''}`),
      ...extRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
    ];
    return {
      text: lines.join('\n'),
      consumer_mode: true,
      externalSources: extRes.results,
      tombstonesRemoved: extRes.tombstonesRemoved,
      tombstonesDirty: extRes.tombstonesDirty,
      warnings: extRes.warnings,
      updated: [],
      upToDate: [],
      errors: extRes.results.filter(r => r.status === 'error').map(r => `${r.id}: ${r.message}`),
      exitCode: hasErr ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
    };
  }
  assertWorkspaceInitialized(cfg.repoPath);
  const upstreams = loadUpstreams(cfg.repoPath);
  const allEntries = Object.entries(upstreams.skills);
  if (!allEntries.length && hasExternalSources && !opts.fromSync) {
    const extRes = await updateAllExternalSources(cfg, loadApplied(), {
      env: opts.env,
      checkGhAuth: opts.checkGhAuth,
      platform: opts.platform,
      linkOps: opts.linkOps,
    });
    const hasErr = extRes.results.some(r => r.status === 'error');
    const lines = [
      `${hasErr ? icon.warn() : icon.ok()} ${style.white(`Updated ${extRes.results.length} external source(s):`)}`,
      ...extRes.results.map(r => `  ${icon.bullet()} ${style.white(r.id)}: ${r.status}${r.message ? ` — ${r.message}` : ''}`),
      ...extRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
    ];
    return {
      text: lines.join('\n'),
      externalSources: extRes.results,
      tombstonesRemoved: extRes.tombstonesRemoved,
      tombstonesDirty: extRes.tombstonesDirty,
      warnings: extRes.warnings,
      updated: [],
      upToDate: [],
      errors: extRes.results.filter(r => r.status === 'error').map(r => `${r.id}: ${r.message}`),
      exitCode: hasErr ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
    };
  }
  if (!allEntries.length) {
    const width = getTerminalWidth({ columns: opts.columns });
    return {
      text: [
        `${icon.info()} ${style.dim('No upstream GitHub skills are tracked yet in upstreams.json.')}`,
        '',
        callout('Next steps', [
          `${icon.bullet()} ${style.dim('Import existing GitHub sources from ~/.agents/.skill-lock.json:')} ${style.cmd('agear upstream import-lock')}`,
          `${icon.bullet()} ${style.dim('Or add a GitHub skill directly:')} ${style.cmd('agear add <owner/repo>')}`,
        ], 'info', { width }),
      ].join('\n'),
      updated: [],
      upToDate: [],
      errors: [],
    };
  }

  // Allow `agear update <sourceId>` when a positional arg matches a joined external source.
  const cfgSources = cfg.sources ?? {};
  const matchedSourceIds = args.filter(id => Object.hasOwn(cfgSources, id));
  const upstreamArgs = args.filter(id => !Object.hasOwn(cfgSources, id));
  if (matchedSourceIds.length > 0 && upstreamArgs.length === 0 && !opts.check) {
    const filteredCfg = {
      ...cfg,
      sources: Object.fromEntries(matchedSourceIds.map(id => [id, cfgSources[id]])),
    };
    const extRes = await updateAllExternalSources(filteredCfg, loadApplied(), {
      env: opts.env,
      checkGhAuth: opts.checkGhAuth,
      platform: opts.platform,
      linkOps: opts.linkOps,
    });
    const hasErr = extRes.results.some(r => r.status === 'error');
    const lines = [
      `${hasErr ? icon.warn() : icon.ok()} ${style.white(`Updated ${extRes.results.length} external source(s):`)}`,
      ...extRes.results.map(r => `  ${icon.bullet()} ${style.white(r.id)}: ${r.status}${r.message ? ` — ${r.message}` : ''}`),
      ...extRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
    ];
    return {
      text: lines.join('\n'),
      externalSources: extRes.results,
      tombstonesRemoved: extRes.tombstonesRemoved,
      tombstonesDirty: extRes.tombstonesDirty,
      warnings: extRes.warnings,
      updated: [],
      upToDate: [],
      errors: extRes.results.filter(r => r.status === 'error').map(r => `${r.id}: ${r.message}`),
      exitCode: hasErr ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
    };
  }

  let selected;
  if (upstreamArgs.length > 0) {
    selected = [];
    for (const id of upstreamArgs) {
      if (!Object.hasOwn(upstreams.skills, id)) {
        throw new Error(`Skill "${id}" is not tracked in upstreams.json. Run \`agear upstream list\` to see tracked skills.`);
      }
      selected.push([id, upstreams.skills[id]]);
    }
  } else {
    selected = allEntries;
  }

  // Separate archived/snapshot-only entries and offline built-in skills from remote Git upstreams.
  const archived = [];
  const builtinSelected = [];
  const activeSelected = [];
  for (const pair of selected) {
    const meta = pair[1];
    if (meta?.archived) archived.push(pair[0]);
    else if (isBuiltinSkillMeta(meta)) builtinSelected.push(pair);
    else if (!meta?.url) archived.push(pair[0]);
    else activeSelected.push(pair);
  }

  // Group by unique (url, ref) so multi-skill repos like mattpocock/skills are fetched only ONCE.
  const groups = new Map();
  for (const [id, meta] of activeSelected) {
    const key = `${meta.url}\0${meta.ref ?? ''}`;
    if (!groups.has(key)) groups.set(key, { url: meta.url, ref: meta.ref ?? null, source: meta.source, items: [] });
    groups.get(key).items.push([id, meta]);
  }

  const updated = [];
  const upToDate = [];
  const available = [];
  const skippedModified = [];
  const errors = [];
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({
    onUpdate: opts.onProgress,
    enabled: opts.json ? false : undefined,
  });
  const gitOpts = buildGitOpts(opts);
  const concurrency = resolveConcurrency(opts.concurrency);
  const groupList = [...groups.values()];
  const totalRepos = groupList.length;
  let completed = 0;
  const active = new Map();

  const onPhase = (index, source, actionText) => {
    active.set(index, source);
    progress.update(formatUpdateProgress({ completed, totalRepos, active, actionText }));
  };

  try {
    // Pre-harvest bound project local edits before checking/overwriting upstreams so
    // UPSTREAM_LOCAL_MODIFIED protects unsynced project changes and SECRET_DETECTED blocks immediately.
    if (!opts.check && !opts.alreadyHarvested && cfg.syncMode !== 'read-only' && Object.keys(cfg.projects ?? {}).length > 0) {
      progress.update('Checking bound projects for local edits...');
      harvestProjects(cfg.repoPath, cfg, loadApplied());
    }

    let upstreamsChanged = false;
    if (builtinSelected.length > 0) {
      const builtin = getBuiltinAgearSkill();
      for (const [id, meta] of builtinSelected) {
        const target = resolveSafeUpstreamDest(cfg.repoPath, id, meta);
        if (!target) {
          errors.push(`${id}: invalid skill id in upstreams.json`);
          continue;
        }
        const destDir = target.destDir;
        const exclude = meta.exclude ?? [];
        const beforeHash = existsSync(destDir) ? directoryHash(destDir) : null;
        const ignoreRelPaths = new Set(exclude);
        const expectedHash = ignoreRelPaths.size
          ? directoryHash(builtin.dir, { ignoreRelPaths })
          : directoryHash(builtin.dir);
        if (opts.check) {
          if (beforeHash === expectedHash) {
            upToDate.push(id);
          } else {
            available.push({
              id,
              source: builtin.source,
              from: meta.version ? `v${meta.version}` : (beforeHash?.slice(0, 8) ?? 'missing'),
              to: `v${builtin.version}`,
            });
          }
        } else if (
          beforeHash === expectedHash
          && meta.source === builtin.source
          && meta.builtin === builtin.id
          && meta.version === builtin.version
          && meta.subpath === builtin.subpath
          && meta.treeHash === expectedHash
        ) {
          upToDate.push(id);
        } else {
          const afterHash = beforeHash === expectedHash
            ? beforeHash
            : copyUpstreamTree(builtin.dir, destDir, exclude);
          upstreams.skills[id] = {
            ...meta,
            source: builtin.source,
            builtin: builtin.id,
            version: builtin.version,
            subpath: builtin.subpath,
            treeHash: afterHash,
            updatedAt: new Date().toISOString(),
          };
          upstreamsChanged = true;
          if (beforeHash === afterHash) {
            upToDate.push(id);
          } else {
            updated.push({ id, source: builtin.source, commit: `v${builtin.version}` });
          }
        }
      }
    }

    const groupResults = totalRepos > 0
      ? await runWithConcurrency(groupList, concurrency, async (group, index) => {
          try {
            return await processUpstreamGroup(group, index, {
              cfg,
              check: Boolean(opts.check),
              overwrite: Boolean(opts.overwrite),
              gitOpts,
              onPhase,
            });
          } finally {
            active.delete(index);
            completed += 1;
            const remaining = [...active.values()];
            const tail = remaining.length
              ? `Finished ${group.source}; active: ${remaining.slice(0, 2).join(', ')}${remaining.length > 2 ? `, +${remaining.length - 2}` : ''}`
              : `${opts.check ? 'Checked' : 'Processed'} ${totalRepos} upstream repo(s)`;
            progress.update(`[${completed}/${totalRepos}] ${tail}...`);
          }
        })
      : [];

    for (const res of groupResults) {
      updated.push(...res.updated);
      upToDate.push(...res.upToDate);
      available.push(...res.available);
      skippedModified.push(...res.skippedModified);
      errors.push(...res.errors);
      for (const [id, newMeta] of res.skillUpdates) {
        upstreams.skills[id] = newMeta;
        upstreamsChanged = true;
      }
    }
    if (!opts.check) {
      if (upstreamsChanged) {
        progress.update('Saving upstreams.json...');
        saveUpstreams(cfg.repoPath, upstreams);
      }
      const remaining = getKnownUpstreamUpdates(cfg.repoPath).filter(
        u => !updated.some(done => done.id === u.id) && !upToDate.includes(u.id),
      );
      saveUpstreamUpdateCache(cfg.repoPath, remaining);
    } else if (args.length === 0) {
      saveUpstreamUpdateCache(cfg.repoPath, available);
    }
    const totalChecked = activeSelected.length + builtinSelected.length;
    const scopeNote = builtinSelected.length > 0
      ? (groups.size > 0 ? `${groups.size} repo(s) + ${builtinSelected.length} built-in` : `${builtinSelected.length} built-in`)
      : `${groups.size} repo(s)`;
    const archivedNote = archived.length ? `, ${archived.length} archived skipped` : '';

    const formatSkillLabel = rawId => {
      const cleanId = stripControlChars(rawId);
      return cleanId.startsWith('project/') ? cleanId : `skill/${cleanId}`;
    };

    const width = getTerminalWidth({ columns: opts.columns });
    const lines = [];
    if (opts.check) {
      const checkScope = builtinSelected.length > 0 && groups.size === 0
        ? `${builtinSelected.length} built-in skill(s)`
        : `${totalChecked} active upstream skill(s) across ${scopeNote}`;
      lines.push(`${icon.ok()} ${style.white(`Checked ${checkScope}`)}${archived.length ? style.dim(` (${archived.length} archived snapshot(s) skipped)`) : ''}:`);
      if (available.length) {
        lines.push(
          '',
          section(`Updates available (${available.length}):`),
          ...formatUpstreamUpdateList(available, {
            width,
            limit: Infinity,
            formatLabel: formatSkillLabel,
            showSource: true,
          }),
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear update')} ${style.dim('(or')} ${style.cmd('agear update <skill-id>')}${style.dim(')')} to pull upstream updates.`,
          ], 'info', { width }),
        );
      } else {
        lines.push(`  ${style.ok('All tracked upstream skills are up to date.')}`);
      }
    } else {
      if (updated.length === 0 && errors.length === 0 && skippedModified.length === 0 && upToDate.length === 0) {
        lines.push(`${icon.ok()} ${style.green('All tracked upstream skills are up to date.')} ${style.dim(`(${scopeNote}${archivedNote})`)}`);
      } else {
        lines.push(style.dim(`Upstream check complete (${scopeNote}${archivedNote})`));
      }
      if (updated.length) {
        lines.push(
          '',
          section(`Updated (${updated.length}):`),
          ...formatBulletList(updated, {
            width,
            limit: Infinity,
            formatItem: item => `${style.white(formatSkillLabel(item.id))}  ${style.dim(`(${stripControlChars(item.source)} @ ${stripControlChars(item.commit)})`)}`,
          }),
        );
      }
      if (upToDate.length) {
        lines.push(
          '',
          section(`Unchanged / up to date (${upToDate.length}):`),
          ...formatBulletList(upToDate, {
            width,
            limit: 8,
            formatItem: x => style.white(stripControlChars(x)),
          }),
        );
      }
    }

    if (errors.length) {
      lines.push(
        '',
        section('Errors:'),
        ...formatBulletList(errors, {
          width: null,
          limit: Infinity,
          bullet: icon.err(),
          formatItem: err => style.red(stripControlChars(err)),
        }),
      );
    }

    if (!opts.check && skippedModified.length > 0) {
      const skippedRows = skippedModified.map(item => ({
        label: stripControlChars(item.label),
        from: item.fromCommit ? item.fromCommit.slice(0, 8) : 'unpinned',
        to: item.toCommit.slice(0, 8),
        source: stripControlChars(item.source),
      }));
      const nameColWidth = Math.min(32, Math.max(...skippedRows.map(r => r.label.length)));
      const revColWidth = Math.max(...skippedRows.map(r => `${r.from} → ${r.to}`.length));
      lines.push('', section(`Skipped locally customized skill(s) (${skippedModified.length}) — protected from overwrite:`));
      for (const r of skippedRows) {
        const revPlain = `${r.from} → ${r.to}`;
        const namePad = ' '.repeat(Math.max(0, nameColWidth - r.label.length));
        const revPad = ' '.repeat(Math.max(0, revColWidth - revPlain.length));
        const rowLen = 4 + Math.max(nameColWidth, r.label.length) + 2 + revColWidth + 2 + r.source.length + 2;
        if (rowLen <= width) {
          lines.push(`  ${icon.warn()} ${style.white(r.label)}${namePad}  ${style.dim(r.from)} ${icon.arrow()} ${style.yellow(r.to)}${revPad}  ${style.dim(`(${r.source})`)}`);
        } else {
          lines.push(`  ${icon.warn()} ${style.white(r.label)}`);
          lines.push(`    ${style.dim(r.from)} ${icon.arrow()} ${style.yellow(r.to)}  ${style.dim(`(${r.source})`)}`);
        }
      }
      const firstId = skippedModified[0].id;
      lines.push('', callout('Resolve upstream vs local customizations', [
        `${style.dim('Manual:')}  ${style.cmd(`agear update ${firstId} --force`)}   ${style.dim('(overwrite local customizations with upstream)')}`,
        `         ${style.cmd(`agear upstream pin ${firstId}`)}  ${style.dim('(keep local version and mark upstream current)')}`,
        aiPromptLine('Run agear update -j, merge upstream changes into skippedModified skills, then run agear upstream pin <id> <toCommit> and agear sync -j.'),
      ], 'warn', { width }));
    }

    if (!opts.check && updated.length > 0) {
      progress.update('Scanning updated skill(s) for secrets...');
      const dirty = dirtyPaths(cfg.repoPath).filter(p => updated.some(u => {
        if (p.startsWith(`skills/${u.id}/`)) return true;
        if (u.id.startsWith('project/')) {
          const rest = u.id.slice('project/'.length);
          const slash = rest.indexOf('/');
          if (slash > 0) {
            const projPrefix = `projects/${rest.slice(0, slash)}/skills/${rest.slice(slash + 1)}/`;
            return p.startsWith(projPrefix);
          }
        }
        return false;
      }));
      const findings = scanFilesForSecrets(cfg.repoPath, dirty, loadAllowSecretRules(cfg.repoPath));
      if (findings.length) {
        lines.push('', `${icon.warn()} ${style.yellow(`Warning: ${findings.length} potential secret match(es) in updated skill(s):`)}`);
        lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
      }
      let syncResult = null;
      if (opts.sync) {
        syncResult = await runSync({
          message: `update: upstream skills (${updated.map(u => u.id).slice(0, 4).join(', ')})`,
          host: opts.host,
          progress,
          env: opts.env,
          secretsFile: opts.secretsFile,
          checkGhAuth: opts.checkGhAuth,
        });
        lines.push('', syncResult.text);
      } else {
        lines.push('', callout('Next steps', [
          `Review changes with ${style.cmd('agear diff')}, then run ${style.cmd('agear sync')} to push to all your machines.`,
        ], 'info', { width }));
      }

      const hasSkippedModifiedEarly = !opts.check && skippedModified.length > 0;
      let syncExitCode = EXIT_CODES.OK;
      let syncCode = null;
      if (!opts.fromSync && !hasSkippedModifiedEarly && syncResult?.exitCode && syncResult.exitCode !== EXIT_CODES.OK) {
        syncExitCode = syncResult.exitCode;
        syncCode = syncExitCode === EXIT_CODES.SECRET_BLOCKED
          ? 'SECRET_DETECTED'
          : syncResult.status === 'conflicts'
            ? 'CONFLICTS_FOUND'
            : syncResult.status === 'deletions-pending'
              ? 'LOCAL_DELETIONS_DETECTED'
              : 'SYNC_ACTION_REQUIRED';
      }
      opts._syncExitState = { exitCode: syncExitCode, code: syncCode };
    }

    const syncExitState = opts._syncExitState ?? { exitCode: EXIT_CODES.OK, code: null };
    delete opts._syncExitState;
    const hasSkippedModified = !opts.check && skippedModified.length > 0;
    let exitCode = EXIT_CODES.OK;
    let code = null;
    let nextActions = [];
    if (!opts.fromSync) {
      if (hasSkippedModified) {
        exitCode = EXIT_CODES.ACTION_REQUIRED;
        code = 'UPSTREAM_LOCAL_MODIFIED';
        nextActions = [
          { command: `agear update ${skippedModified[0].id} --force`, reason: 'Overwrite local customizations with upstream version' },
          { command: `agear upstream pin ${skippedModified[0].id}`, reason: 'Mark local customizations as merged at latest upstream commit' },
        ];
      } else if (syncExitState.exitCode !== EXIT_CODES.OK) {
        exitCode = syncExitState.exitCode;
        code = syncExitState.code;
      } else if (errors.length > 0) {
        exitCode = EXIT_CODES.ERROR;
        code = 'UPSTREAM_UPDATE_FAILED';
      }
    }
    // Always update joined external sources alongside upstreams.json when running bare `agear update`.
    let extSummary = null;
    if (!opts.check && !opts.fromSync && hasExternalSources && (args.length === 0 || matchedSourceIds.length > 0)) {
      const targetCfg = matchedSourceIds.length > 0
        ? { ...cfg, sources: Object.fromEntries(matchedSourceIds.map(id => [id, cfgSources[id]])) }
        : cfg;
      extSummary = await updateAllExternalSources(targetCfg, loadApplied(), {
        env: opts.env,
        checkGhAuth: opts.checkGhAuth,
        platform: opts.platform,
        linkOps: opts.linkOps,
      });
      const hasExtErr = extSummary.results.some(r => r.status === 'error');
      lines.push(
        '',
        `${hasExtErr ? icon.warn() : icon.ok()} ${style.white(`External sources (${extSummary.results.length}):`)}`,
        ...extSummary.results.map(r => `  ${icon.bullet()} ${style.white(r.id)}: ${r.status}${r.message ? ` — ${r.message}` : ''}`),
        ...extSummary.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
      );
      for (const r of extSummary.results) {
        if (r.status === 'error') errors.push(`${r.id}: ${r.message}`);
      }
      if (hasExtErr && exitCode === EXIT_CODES.OK) {
        exitCode = EXIT_CODES.ACTION_REQUIRED;
        code = 'EXTERNAL_SOURCE_UNREACHABLE';
      }
    }

    return {
      text: lines.join('\n'),
      updated,
      upToDate,
      available,
      skippedModified,
      errors,
      ...(extSummary
        ? {
            externalSources: extSummary.results,
            tombstonesRemoved: extSummary.tombstonesRemoved,
            tombstonesDirty: extSummary.tombstonesDirty,
            warnings: extSummary.warnings,
          }
        : {}),
      ...(exitCode !== EXIT_CODES.OK ? { exitCode, ...(code ? { code } : {}), ...(nextActions.length ? { nextActions } : {}) } : {}),
    };
  } finally {
    if (ownsProgress) progress.stop();
  }
}

function resolveTrackedUpstreamKey(upstreams, rawId, project = null) {
  if (project) {
    const scoped = `project/${project}/${rawId}`;
    if (Object.hasOwn(upstreams.skills, scoped)) return scoped;
  }
  if (Object.hasOwn(upstreams.skills, rawId)) return rawId;
  const suffix = `/${rawId}`;
  const matches = Object.keys(upstreams.skills).filter(k => k.startsWith('project/') && k.endsWith(suffix));
  if (matches.length === 1) return matches[0];
  return null;
}

export function runUpstream(args, opts = {}) {
  const cfg = loadConfig();
  assertWorkspaceInitialized(cfg.repoPath);
  const [sub = 'list', ...rest] = args;

  if (sub === 'list') {
    const upstreams = loadUpstreams(cfg.repoPath);
    const entries = Object.entries(upstreams.skills);
    if (!entries.length) {
      return {
        text: [
          `${icon.info()} ${style.dim('No upstream skills tracked yet.')}`,
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear upstream import-lock')} or ${style.cmd('agear add <owner/repo>')}.`,
          ], 'info'),
        ].join('\n'),
        entries: [],
      };
    }
    const idWidth = Math.max(12, ...entries.map(([id]) => stripControlChars(id).length + 1));
    const lines = [section(`Tracked upstream skills (${entries.length}):`)];
    for (const [id, m] of entries) {
      const label = `${stripControlChars(id)}:`.padEnd(idWidth);
      const detail = m.archived
        ? style.yellow('(archived snapshot)')
        : isBuiltinSkillMeta(m)
          ? style.dim(`(built-in CLI skill, v${stripControlChars(m.version || 'unknown')})`)
          : style.dim(`(subpath: ${stripControlChars(m.subpath || '.')}, commit: ${m.commit ? stripControlChars(m.commit.slice(0, 8)) : 'unpinned'})`);
      lines.push(`  ${icon.bullet()} ${style.white(label)}  ${style.white(stripControlChars(m.source))} ${detail}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear update --check')} to check GitHub for newer commits.`,
    ], 'info'));
    return { text: lines.join('\n'), entries };
  }

  if (sub === 'import-lock') {
    const project = opts.project || null;
    if (project && !isValidProjectName(project)) {
      throw new Error(`Invalid project name "${project}". Use letters, digits, dots, hyphens, or underscores.`);
    }
    let lockPath;
    if (rest[0]) {
      lockPath = resolvePathArg(rest[0]);
    } else if (project) {
      const projectRoot = cfg.projects?.[project];
      if (!projectRoot) {
        throw new Error(`Project "${project}" is not bound on this machine. Run \`agear project bind ${project} <local-dir>\` or pass an explicit lockfile path.`);
      }
      const candidates = projectSkillLockPaths(projectRoot);
      lockPath = candidates.find(p => existsSync(p)) ?? null;
      if (!lockPath) {
        throw new Error(`Skill lockfile not found for project "${project}". Checked: ${candidates.join(', ')}`);
      }
    } else {
      lockPath = defaultSkillLockPath();
    }
    const { imported, skipped } = importFromSkillLock(cfg.repoPath, lockPath, { project });
    const lines = [
      `${icon.ok()} ${style.white(`Imported ${imported.length} upstream source(s)`)} ${style.dim('from')} ${style.path(lockPath)} ${style.dim('into upstreams.json.')}`,
    ];
    if (skipped.length) {
      lines.push(...formatInlineOrBulletList(
        `${icon.warn()} ${style.yellow(`Skipped ${skipped.length} entry/entries:`)}`,
        skipped,
        {
          indent: '  ',
          limit: 6,
          inlineMax: 1,
          formatItem: s => `${style.white(stripControlChars(s.id))} ${style.dim(`(${stripControlChars(s.reason)})`)}`,
        },
      ));
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear update --check')} to check for upstream GitHub updates, then ${style.cmd('agear sync')}.`,
    ], 'info'));
    return { text: lines.join('\n'), imported, skipped };
  }

  if (sub === 'pin') {
    const [rawId, rawCommit] = rest;
    if (!rawId) throw new Error('Usage: agear upstream pin <skill-id> [commit] [--project <name>]');
    const upstreams = loadUpstreams(cfg.repoPath);
    const id = resolveTrackedUpstreamKey(upstreams, rawId, opts.project);
    if (!id) {
      throw new Error(`Skill "${rawId}" is not tracked in upstreams.json. Run \`agear upstream list\` to see tracked skills.`);
    }
    const meta = upstreams.skills[id];
    if (meta?.archived || isBuiltinSkillMeta(meta)) {
      throw new Error(`Cannot pin ${meta?.archived ? 'archived snapshot' : 'built-in'} skill "${id}".`);
    }
    const target = resolveSafeUpstreamDest(cfg.repoPath, id, meta);
    if (!target || !existsSync(target.destDir)) {
      throw new Error(`Skill directory for "${id}" does not exist in ${cfg.repoPath}.`);
    }
    let commit;
    if (rawCommit) {
      const cleaned = String(rawCommit).trim().toLowerCase();
      if (!/^[0-9a-f]{7,40}$/u.test(cleaned)) {
        throw new AgearError(`Invalid Git commit SHA "${rawCommit}".`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_COMMIT_SHA',
        });
      }
      if (cleaned.length === 40) {
        commit = cleaned;
      } else if (typeof meta?.commit === 'string' && meta.commit.length === 40 && meta.commit.toLowerCase().startsWith(cleaned)) {
        commit = meta.commit.toLowerCase();
      } else if (meta?.url) {
        const remoteHead = resolveRemoteHead(meta.url, meta.ref, buildGitOpts(opts));
        if (remoteHead.toLowerCase().startsWith(cleaned)) {
          commit = remoteHead.toLowerCase();
        } else {
          throw new AgearError(
            `Short commit SHA "${rawCommit}" does not match current remote HEAD (${remoteHead.slice(0, 8)}). Pass the full 40-character SHA or omit [commit] to pin at remote HEAD.`,
            { exitCode: EXIT_CODES.ERROR, code: 'INVALID_COMMIT_SHA' },
          );
        }
      } else {
        throw new AgearError(`Pass the full 40-character Git commit SHA instead of "${rawCommit}".`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_COMMIT_SHA',
        });
      }
    } else {
      if (!meta?.url) {
        throw new Error(`Skill "${id}" has no upstream repository URL.`);
      }
      commit = resolveRemoteHead(meta.url, meta.ref, buildGitOpts(opts));
    }
    const ignoreRelPaths = new Set(meta.exclude ?? []);
    const treeHash = ignoreRelPaths.size
      ? directoryHash(target.destDir, { ignoreRelPaths })
      : directoryHash(target.destDir);
    upstreams.skills[id] = {
      ...meta,
      commit,
      treeHash,
      updatedAt: new Date().toISOString(),
    };
    saveUpstreams(cfg.repoPath, upstreams);
    const remaining = getKnownUpstreamUpdates(cfg.repoPath).filter(u => u.id !== id);
    saveUpstreamUpdateCache(cfg.repoPath, remaining);
    return {
      text: `${icon.ok()} ${style.green(`Pinned ${target.label}`)} ${style.dim(`at ${meta.source} @ ${commit.slice(0, 8)} (local customizations preserved).`)}`,
      id,
      commit,
      treeHash,
    };
  }

  if (sub === 'remove' || sub === 'untrack') {
    const rawId = rest[0];
    if (!rawId) throw new Error('Usage: agear upstream remove <skill-id> [--project <name>]');
    const upstreams = loadUpstreams(cfg.repoPath);
    const id = resolveTrackedUpstreamKey(upstreams, rawId, opts.project);
    if (!id) {
      return { text: `${icon.info()} ${style.dim(`Skill "${rawId}" is not tracked in upstreams.json.`)}` };
    }
    delete upstreams.skills[id];
    saveUpstreams(cfg.repoPath, upstreams);
    return {
      text: `${icon.ok()} ${style.green(`Stopped tracking upstream for "${id}"`)} ${style.dim('(local skill files kept).')}`,
    };
  }

  throw new Error('Usage: agear upstream [list | import-lock [lockfile] | pin <skill-id> [commit] | remove <skill-id>]');
}
