import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { assertWorkspaceInitialized, loadApplied, loadConfig, saveApplied, saveConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { cleanupOrphanFrontmatterSecrets, collectSkillFrontmatterKeyNames, executeEnvProfileRemoval, planEnvProfileRemoval } from '../core/env.mjs';
import { directoryHash, isValidId, isValidProjectName } from '../core/safety.mjs';
import { callout, formatActionTag, icon, style } from '../core/ui.mjs';
import { loadUpstreams, saveUpstreams } from '../core/upstream.mjs';
import { discoverHostExtensions, safeLstat, safeRealpath } from '../hosts/common.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { isPathWithin, linkMatchesTarget, normalizeLinkTarget, removeEntrySync, removeLinkSync } from '../hosts/links.mjs';
import { ensureRepoProjectSkillsDir, resolveProjectSkillTargets } from '../hosts/projects.mjs';
import { groupSkillTargets, normalizeSkillLedger } from '../hosts/skills.mjs';

const INSTALLED_EXT_STATUSES = new Set(['synced', 'code-updated', 'needs-relink', 'needs-refresh']);

function parsePrefixedToken(token) {
  if (token.startsWith('skill/')) {
    const id = token.slice('skill/'.length);
    if (!id || id.includes('/')) {
      throw new Error(`Invalid skill target "${token}". Expected skill/<skill-id>.`);
    }
    return { kind: 'skill', id };
  }
  if (token.startsWith('extension/')) {
    const parts = token.slice('extension/'.length).split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid extension target "${token}". Expected extension/<host>/<id>.`);
    }
    return { kind: 'extension', host: parts[0], id: parts[1] };
  }
  if (token.startsWith('project/')) {
    const parts = token.slice('project/'.length).split('/');
    if (parts.length === 1 && parts[0]) {
      return { kind: 'whole-project', project: parts[0] };
    }
    if (parts.length === 2 && parts[0] && parts[1]) {
      return { kind: 'project-skill', project: parts[0], id: parts[1] };
    }
    if (parts.length === 3 && parts[0] && (parts[1] === 'skill' || parts[1] === 'skills') && parts[2]) {
      return { kind: 'project-skill', project: parts[0], id: parts[2] };
    }
    throw new Error(`Invalid project target "${token}". Expected project/<project> or project/<project>/<skill-id>.`);
  }
  if (token.startsWith('env/')) {
    const id = token.slice('env/'.length);
    if (!id || id.includes('/')) {
      throw new Error(`Invalid env target "${token}". Expected env/<profile>.`);
    }
    return { kind: 'env', id };
  }
  return { kind: 'skill', id: token };
}

function parseRemoveTargets(args, opts = {}) {
  const usage = 'Usage: agear remove [skill] <skill-id...> | agear remove extension <host>/<id...> | agear remove project <project>/<skill-id...> | agear remove env <profile...> [--dry-run] [-j]';
  if (opts.project) {
    if (!args.length) {
      throw new Error('Usage: agear remove --project <project-name> [skill] <skill-id...> [--dry-run]');
    }
    const ids = (args[0] === 'skill' || args[0] === 'skills') ? args.slice(1) : args;
    if (!ids.length) {
      throw new Error('Usage: agear remove --project <project-name> [skill] <skill-id...> [--dry-run]');
    }
    return ids.map(id => ({ kind: 'project-skill', project: opts.project, id }));
  }

  if (!args.length) {
    throw new Error(usage);
  }

  const [head, ...rest] = args;

  if (head === 'skill' || head === 'skills') {
    if (!rest.length) {
      throw new Error('Usage: agear remove skill <skill-id...> [--dry-run]');
    }
    return rest.map(id => ({ kind: 'skill', id }));
  }

  if (head === 'extension' || head === 'extensions') {
    if (!rest.length) {
      throw new Error('Usage: agear remove extension <host>/<id...> | <host> <id> [--dry-run]');
    }
    if (rest.length === 2 && !rest[0].includes('/') && !rest[1].includes('/')) {
      return [{ kind: 'extension', host: rest[0], id: rest[1] }];
    }
    return rest.map(tok => {
      const slashIdx = tok.indexOf('/');
      if (slashIdx === -1) {
        throw new Error('Usage: agear remove extension <host>/<id...> | <host> <id> [--dry-run]');
      }
      const host = tok.slice(0, slashIdx);
      const id = tok.slice(slashIdx + 1);
      if (!host || !id) {
        throw new Error('Usage: agear remove extension <host>/<id...> | <host> <id> [--dry-run]');
      }
      return { kind: 'extension', host, id };
    });
  }

  if (head === 'project' || head === 'projects' || head === 'project-skill' || head === 'project-skills') {
    if (!rest.length) {
      throw new Error('Usage: agear remove project <project> | <project>/<skill-id...> | <project> <skill-id> [--dry-run]');
    }
    if (head === 'project' && rest.length === 1 && !rest[0].includes('/')) {
      return [{ kind: 'whole-project', project: rest[0] }];
    }
    if (rest.length === 2 && !rest[0].includes('/') && !rest[1].includes('/')) {
      return [{ kind: 'project-skill', project: rest[0], id: rest[1] }];
    }
    if (rest.length === 3 && !rest[0].includes('/') && (rest[1] === 'skill' || rest[1] === 'skills') && !rest[2].includes('/')) {
      return [{ kind: 'project-skill', project: rest[0], id: rest[2] }];
    }
    return rest.map(tok => {
      const parts = tok.split('/');
      if (parts.length === 1 && parts[0]) {
        return { kind: 'whole-project', project: parts[0] };
      }
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error('Usage: agear remove project <project> | <project>/<skill-id...> | <project> <skill-id> [--dry-run]');
      }
      return { kind: 'project-skill', project: parts[0], id: parts[1] };
    });
  }

  if (head === 'env' || head === 'envs') {
    if (!rest.length) {
      throw new Error('Usage: agear remove env <profile...> [--dry-run] [--force]');
    }
    return rest.map(id => ({ kind: 'env', id }));
  }

  if (args.length === 2 && SUPPORTED_HOSTS.includes(args[0]) && !args[1].includes('/')) {
    throw new Error(
      `Unknown target "${args.join(' ')}". To remove a host extension, run \`agear remove extension ${args[0]}/${args[1]}\`.`
    );
  }

  return args.map(parsePrefixedToken);
}

function formatNextSteps(targetLabel, dryRun) {
  const step = dryRun
    ? `Re-run without ${style.cmd('--dry-run')} to remove ${style.white(targetLabel)}, then run ${style.cmd('agear sync')} to propagate the deletion to other machines.`
    : `Run ${style.cmd('agear sync')} to commit, push, and propagate this deletion to other machines.`;
  return callout('Next steps', [step], 'info');
}

/**
 * Protected local leftovers (kept because they differ or are unmanaged) would otherwise be re-adopted by the
 * next `agear sync`. Put them on this machine's ignore list so removal sticks; `agear unignore` undoes it.
 */
function ignoreProtectedLeftovers(entry, actions, dryRun) {
  if (!actions.some(a => a.action === 'protected')) return null;
  if (!dryRun) {
    const fresh = loadConfig();
    if (!(fresh.ignoredSkills ?? []).includes(entry)) {
      saveConfig({ ...fresh, ignoredSkills: [...(fresh.ignoredSkills ?? []), entry] });
    }
  }
  return entry;
}

function formatIgnoredLeftover(entry, dryRun) {
  return `  ${icon.info()} ${style.dim(dryRun ? 'Would ignore the kept local copy on this machine:' : 'Kept local copy is ignored on this machine (not re-adopted by sync):')} ${style.white(entry)} ${style.dim('— undo with')} ${style.cmd(`agear unignore ${entry}`)}`;
}

function removeSkill(cfg, id, { dryRun, envOpts = {} }) {
  if (!isValidId(id)) {
    const slashParts = id.split('/');
    const hint = slashParts.length === 2 && SUPPORTED_HOSTS.includes(slashParts[0])
      ? ` To remove a host extension, run \`agear remove extension ${id}\`.`
      : '';
    throw new Error(`Invalid skill id "${id}". Expected lower-case letters, digits, hyphens, or underscores.${hint}`);
  }

  const repoSkillDir = join(cfg.repoPath, 'skills', id);
  if (!safeLstat(repoSkillDir)) {
    throw new Error(
      `Skill "${id}" is not managed in ${join(cfg.repoPath, 'skills')}. Run \`agear list skills\` to see managed skills.`
    );
  }

  const fmKeys = collectSkillFrontmatterKeyNames(join(repoSkillDir, 'SKILL.md'));
  // Pre-resolve every target symlink BEFORE unlinking any target so chain symlinks (e.g. ~/.claude/skills/foo -> ~/.agents/skills/foo) resolve reliably.
  const repoSkillReal = safeRealpath(repoSkillDir);
  const repoSkillResolved = resolve(repoSkillDir);
  const repoSkillHash = directoryHash(repoSkillReal ?? repoSkillDir);

  const upstreams = loadUpstreams(cfg.repoPath);
  const upstreamMeta = Object.hasOwn(upstreams.skills, id) ? upstreams.skills[id] : null;

  const ledger = loadApplied();
  const targetGroups = groupSkillTargets(cfg.skillTargets);
  const normalizedSkills = normalizeSkillLedger(ledger.skills, targetGroups[0]?.target ?? cfg.skillTargets[0]);
  const nextSkills = { ...normalizedSkills };

  const preResolved = [];
  for (const group of targetGroups) {
    const targetBase = group.target;
    const memberTargets = [targetBase, ...group.aliases.filter(t => t !== targetBase)];
    const recordedEntries = memberTargets.map(t => normalizedSkills[t]?.[id]).filter(Boolean);
    const recordedTargets = recordedEntries
      .map(r => r?.target)
      .filter(t => typeof t === 'string' && t.length > 0);
    const linkPath = join(targetBase, id);
    const stat = safeLstat(linkPath);
    if (!stat) {
      preResolved.push({ targetBase, memberTargets, recordedEntries, linkPath, stat: null });
      continue;
    }
    if (stat.isSymbolicLink()) {
      const rawTarget = readlinkSync(linkPath);
      const matchesRepo = linkMatchesTarget(
        linkPath,
        [repoSkillReal, repoSkillResolved, ...recordedTargets],
        { rawTarget },
      );
      preResolved.push({ targetBase, memberTargets, recordedEntries, linkPath, stat, isSymlink: true, rawTarget, matchesRepo });
    } else {
      preResolved.push({ targetBase, memberTargets, recordedEntries, linkPath, stat, isSymlink: false });
    }
  }

  const targetActions = [];
  for (const entry of preResolved) {
    if (entry.stat) {
      if (entry.isSymlink) {
        if (entry.matchesRepo) {
          targetActions.push({ action: 'unlink', targetDir: entry.targetBase, path: entry.linkPath });
          if (!dryRun) {
            removeLinkSync(entry.linkPath);
          }
        } else {
          targetActions.push({
            action: 'protected',
            targetDir: entry.targetBase,
            path: entry.linkPath,
            hint: `unmanaged symlink points to ${entry.rawTarget}`,
          });
        }
      } else if (entry.stat.isDirectory()) {
        const localHash = directoryHash(entry.linkPath);
        const recordedCopies = entry.recordedEntries.filter(r => r?.mode === 'copy');
        const isManagedCopy = recordedCopies.some(r => (
          (r.treeHash && localHash === r.treeHash)
          || (repoSkillHash && localHash === repoSkillHash)
        ));
        if (isManagedCopy) {
          targetActions.push({ action: 'unlink', targetDir: entry.targetBase, path: entry.linkPath });
          if (!dryRun) {
            removeEntrySync(entry.linkPath);
          }
        } else {
          targetActions.push({
            action: 'protected',
            targetDir: entry.targetBase,
            path: entry.linkPath,
            hint: recordedCopies.length > 0
              ? 'locally modified managed copy differs from repo'
              : 'unmanaged local directory',
          });
        }
      } else {
        targetActions.push({
          action: 'protected',
          targetDir: entry.targetBase,
          path: entry.linkPath,
          hint: 'unmanaged local file',
        });
      }
    }

    if (!dryRun) {
      const nextForCanonical = { ...(normalizedSkills[entry.targetBase] ?? {}) };
      if (Object.hasOwn(nextForCanonical, id)) {
        delete nextForCanonical[id];
      }
      nextSkills[entry.targetBase] = nextForCanonical;
      for (const memberTarget of entry.memberTargets) {
        if (memberTarget === entry.targetBase) continue;
        if (normalizedSkills[memberTarget] && Object.hasOwn(normalizedSkills[memberTarget], id)) {
          const nextForAlias = { ...normalizedSkills[memberTarget] };
          delete nextForAlias[id];
          nextSkills[memberTarget] = nextForAlias;
        }
      }
    }
  }

  if (!dryRun) {
    rmSync(repoSkillDir, { recursive: true, force: true });
    if (upstreamMeta) {
      delete upstreams.skills[id];
      saveUpstreams(cfg.repoPath, upstreams);
    }
    saveApplied({ ...ledger, skills: nextSkills });
    if (fmKeys.length > 0) {
      cleanupOrphanFrontmatterSecrets(cfg.repoPath, fmKeys, envOpts);
    }
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would remove skill/${id}:`)}`
      : `${icon.ok()} ${style.white(`Removed skill/${id}:`)}`,
    `  ${icon.bullet()} ${style.white('repo')}: ${formatActionTag('remove')} ${style.path(repoSkillDir)}`,
  ];

  if (upstreamMeta) {
    lines.push(
      `  ${icon.bullet()} ${style.white('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(`skill/${id}${upstreamMeta.source ? ` (${upstreamMeta.source})` : ''}`)}`
    );
  }

  for (const act of targetActions) {
    if (act.action === 'unlink') {
      lines.push(`  ${icon.bullet()} ${style.white(`skill/${id}`)}: ${formatActionTag('unlink')} ${style.path(act.path)}`);
    } else {
      lines.push(
        `  ${icon.warn()} ${style.yellow('Protected unmanaged local entry (left untouched):')} ${style.path(act.path)} ${style.dim(`(${act.hint})`)}`
      );
    }
  }

  const ignoredEntry = ignoreProtectedLeftovers(id, targetActions, dryRun);
  if (ignoredEntry) lines.push(formatIgnoredLeftover(ignoredEntry, dryRun));

  lines.push('', formatNextSteps(`skill/${id}`, dryRun));

  return {
    text: lines.join('\n'),
    kind: 'skill',
    id,
    dryRun,
    removedUpstream: Boolean(upstreamMeta),
    actions: targetActions,
    ...(ignoredEntry ? { ignoredLeftover: ignoredEntry } : {}),
  };
}

function resolveExtensionTarget(repoPath, host, id) {
  const repoExts = discoverHostExtensions(repoPath, host);
  const discovered = repoExts.find(e => e.id === id || e.dirName === id);
  if (discovered) {
    return {
      extId: discovered.id,
      extDirName: discovered.dirName,
      repoExtPath: join(repoPath, 'extensions', host, discovered.dirName),
      extRealPath: discovered.path,
    };
  }
  if (!isValidId(id)) {
    throw new Error(`Invalid extension id "${id}". Expected lower-case letters, digits, hyphens, or underscores.`);
  }
  const candidatePath = join(repoPath, 'extensions', host, id);
  if (!safeLstat(candidatePath)) {
    throw new Error(
      `Extension "${host}/${id}" is not managed in ${join(repoPath, 'extensions', host)}. Run \`agear list extensions --host ${host}\` to see managed extensions.`
    );
  }
  return {
    extId: id,
    extDirName: id,
    repoExtPath: candidatePath,
    extRealPath: safeRealpath(candidatePath) ?? resolve(candidatePath),
  };
}

function removeExtension(cfg, host, id, { dryRun }) {
  if (!SUPPORTED_HOSTS.includes(host)) {
    throw new Error(`Unknown host "${host}". Supported hosts: ${SUPPORTED_HOSTS.join(', ')}`);
  }

  const { extId, extDirName, repoExtPath, extRealPath } = resolveExtensionTarget(cfg.repoPath, host, id);

  const upstreams = loadUpstreams(cfg.repoPath);
  const candidateUpstreamKeys = [...new Set([
    `${host}/${extId}`,
    ...(extDirName !== extId ? [`${host}/${extDirName}`] : []),
    extId,
  ])];
  const matchedUpstreamKeys = candidateUpstreamKeys.filter(k => Object.hasOwn(upstreams.extensions, k));

  const projector = HOST_PROJECTORS[host];
  const hostAvailable = projector.isAvailable();
  const ledger = loadApplied();
  const preItem = hostAvailable
    ? (projector.inspect(cfg.repoPath, ledger).find(i => i.id === extId) ?? null)
    : null;
  const protectedPath = preItem?.linkPath || preItem?.existingEntry || extId;
  const hostActions = [];
  let reloadHint = null;

  if (dryRun) {
    if (hostAvailable && preItem && INSTALLED_EXT_STATUSES.has(preItem.status)) {
      const action = host === 'omp' && preItem.mode === 'agent-dir' ? 'unlink-dir' : 'uninstall';
      hostActions.push({ host, id: extId, action, path: preItem.linkPath || preItem.path });
    } else if (hostAvailable && preItem?.status === 'unmanaged-conflict') {
      hostActions.push({ host, id: extId, action: 'protected', path: protectedPath });
    }
  } else {
    rmSync(repoExtPath, { recursive: true, force: true });
    if (matchedUpstreamKeys.length > 0) {
      for (const key of matchedUpstreamKeys) delete upstreams.extensions[key];
      saveUpstreams(cfg.repoPath, upstreams);
    }

    if (hostAvailable) {
      if (preItem?.status === 'unmanaged-conflict') {
        hostActions.push({ host, id: extId, action: 'protected', path: protectedPath });
        const nextHostLedger = { ...(ledger.extensions?.[host] ?? {}) };
        if (Object.hasOwn(nextHostLedger, extId)) {
          delete nextHostLedger[extId];
          saveApplied({
            ...ledger,
            extensions: { ...(ledger.extensions ?? {}), [host]: nextHostLedger },
          });
        }
      } else {
        const nextHostLedger = { ...(ledger.extensions?.[host] ?? {}) };
        if (!Object.hasOwn(nextHostLedger, extId) && preItem && INSTALLED_EXT_STATUSES.has(preItem.status)) {
          nextHostLedger[extId] = {
            ...(preItem.mode ? { mode: preItem.mode } : {}),
            ...(preItem.linkPath ? { linkPath: preItem.linkPath } : {}),
            path: extRealPath,
            version: preItem.version,
            treeHash: preItem.treeHash,
          };
        }
        const applyLedger = {
          ...ledger,
          extensions: { ...(ledger.extensions ?? {}), [host]: nextHostLedger },
        };
        const res = projector.apply(cfg.repoPath, applyLedger, {
          dryRun: false,
          prune: true,
          onlyIds: new Set([extId]),
        });
        hostActions.push(...res.actions);
        if (res.needsReload) reloadHint = res.reloadHint;
        saveApplied({
          ...ledger,
          extensions: { ...(ledger.extensions ?? {}), [host]: res.next },
        });
      }
    }
  }

  const label = `extension/${host}/${extId}`;
  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would remove ${label}:`)}`
      : `${icon.ok()} ${style.white(`Removed ${label}:`)}`,
    `  ${icon.bullet()} ${style.white('repo')}: ${formatActionTag('remove')} ${style.path(repoExtPath)}`,
  ];

  if (matchedUpstreamKeys.length > 0) {
    lines.push(
      `  ${icon.bullet()} ${style.white('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(matchedUpstreamKeys.join(', '))}`
    );
  }

  if (!hostAvailable) {
    lines.push(
      `  ${icon.bullet()} ${style.white(`host/${host}`)}: ${style.dim('not available on this machine (skipped host uninstall)')}`
    );
  } else if (!hostActions.length) {
    lines.push(
      `  ${icon.bullet()} ${style.white(`host/${host}`)}: ${style.dim('not installed locally (no host cleanup needed)')}`
    );
  } else {
    for (const act of hostActions) {
      if (act.action === 'protected') {
        lines.push(
          `  ${icon.warn()} ${style.yellow(`Protected unmanaged ${host} extension (left untouched):`)} ${style.path(act.path || extId)}`
        );
      } else {
        lines.push(
          `  ${icon.bullet()} ${style.white(label)}: ${formatActionTag(act.action)}${act.path ? ` ${style.path(act.path)}` : ''}`
        );
      }
    }
  }

  if (reloadHint && !dryRun) {
    lines.push('', callout('Reload required', [`${icon.bullet()} ${reloadHint}`], 'warn'));
  }

  lines.push('', formatNextSteps(label, dryRun));

  return {
    text: lines.join('\n'),
    kind: 'extension',
    host,
    id: extId,
    dryRun,
    removedUpstreams: matchedUpstreamKeys,
    actions: hostActions,
    reloadHint,
  };
}

function removeProjectSkill(cfg, projectName, id, { dryRun, envOpts = {} }) {
  if (!isValidProjectName(projectName)) {
    throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  if (!isValidId(id)) {
    throw new Error(`Invalid skill id "${id}". Expected lower-case letters, digits, hyphens, or underscores.`);
  }

  const repoSkillDir = join(cfg.repoPath, 'projects', projectName, 'skills', id);
  if (!safeLstat(repoSkillDir)) {
    throw new Error(
      `Skill "${id}" is not managed in project "${projectName}" (${join(cfg.repoPath, 'projects', projectName, 'skills')}). Run \`agear list projects\` to see managed project skills.`
    );
  }

  const fmKeys = collectSkillFrontmatterKeyNames(join(repoSkillDir, 'SKILL.md'));
  const upstreams = loadUpstreams(cfg.repoPath);
  const upstreamKey = `project/${projectName}/${id}`;
  const upstreamMeta = Object.hasOwn(upstreams.skills, upstreamKey) ? upstreams.skills[upstreamKey] : null;

  const repoSkillReal = safeRealpath(repoSkillDir);
  const repoSkillResolved = resolve(repoSkillDir);
  const repoSkillHash = directoryHash(repoSkillReal ?? repoSkillDir);

  const ledger = loadApplied();
  const prevProj = ledger.projects?.[projectName] ?? { skills: {}, ompExtensions: {}, files: {} };
  const nextProjSkills = { ...(prevProj.skills ?? {}) };

  const localDir = cfg.projects?.[projectName] ?? null;
  const resolvedBoundRoot = localDir ? resolve(localDir) : null;
  const targetBases = [];
  const seenBases = new Set();
  const addBase = base => {
    if (!base || !resolvedBoundRoot) return;
    const key = resolve(base);
    if (!key.startsWith(resolvedBoundRoot + sep)) return;
    if (!seenBases.has(key)) {
      seenBases.add(key);
      targetBases.push(base);
    }
  };

  if (localDir && existsSync(localDir)) {
    for (const targetBase of resolveProjectSkillTargets(localDir, cfg.skillTargets, cfg.projectSkillTargets?.[projectName])) {
      addBase(targetBase);
    }
    const keySuffix = `:${id}`;
    for (const key of Object.keys(nextProjSkills)) {
      if (key.endsWith(keySuffix)) {
        addBase(key.slice(0, key.length - keySuffix.length));
      }
    }
  }

  const targetActions = [];
  for (const targetBase of targetBases) {
    const ledgerKey = `${targetBase}:${id}`;
    const recorded = nextProjSkills[ledgerKey] ?? null;
    const destPath = join(targetBase, id);
    const stat = safeLstat(destPath);

    if (stat) {
      if (stat.isSymbolicLink()) {
        const rawTarget = readlinkSync(destPath);
        const matchesRepo = linkMatchesTarget(
          destPath,
          [repoSkillReal, repoSkillResolved, recorded?.target],
          { rawTarget },
        );
        if (matchesRepo) {
          targetActions.push({ action: 'remove', targetDir: targetBase, path: destPath });
          if (!dryRun) removeLinkSync(destPath);
        } else {
          targetActions.push({
            action: 'protected',
            targetDir: targetBase,
            path: destPath,
            hint: `unmanaged symlink points to ${rawTarget}`,
          });
        }
      } else if (stat.isDirectory()) {
        const localHash = directoryHash(destPath);
        const isUnmodifiedManaged = localHash === repoSkillHash || (recorded?.hash && localHash === recorded.hash);
        if (isUnmodifiedManaged) {
          targetActions.push({ action: 'remove', targetDir: targetBase, path: destPath });
          if (!dryRun) removeEntrySync(destPath);
        } else {
          targetActions.push({
            action: 'protected',
            targetDir: targetBase,
            path: destPath,
            hint: recorded?.hash ? 'locally modified copy differs from repo' : 'unmanaged local directory',
          });
        }
      } else {
        targetActions.push({
          action: 'protected',
          targetDir: targetBase,
          path: destPath,
          hint: 'unmanaged local file',
        });
      }
    }
  }

  if (!dryRun) {
    const keySuffix = `:${id}`;
    for (const key of Object.keys(nextProjSkills)) {
      if (key.endsWith(keySuffix)) delete nextProjSkills[key];
    }
    rmSync(repoSkillDir, { recursive: true, force: true });
    ensureRepoProjectSkillsDir(cfg.repoPath, projectName);
    if (upstreamMeta) {
      delete upstreams.skills[upstreamKey];
      saveUpstreams(cfg.repoPath, upstreams);
    }
    saveApplied({
      ...ledger,
      projects: {
        ...(ledger.projects ?? {}),
        [projectName]: {
          skills: nextProjSkills,
          ompExtensions: { ...(prevProj.ompExtensions ?? {}) },
          files: { ...(prevProj.files ?? {}) },
        },
      },
    });
    if (fmKeys.length > 0) {
      cleanupOrphanFrontmatterSecrets(cfg.repoPath, fmKeys, envOpts);
    }
  }

  const label = `project/${projectName}/skill/${id}`;
  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would remove ${label}:`)}`
      : `${icon.ok()} ${style.white(`Removed ${label}:`)}`,
    `  ${icon.bullet()} ${style.white('repo')}: ${formatActionTag('remove')} ${style.path(repoSkillDir)}`,
    ...(upstreamMeta
      ? [`  ${icon.bullet()} ${style.white('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(`${upstreamKey}${upstreamMeta.source ? ` (${upstreamMeta.source})` : ''}`)}`]
      : []),
  ];

  for (const act of targetActions) {
    if (act.action === 'remove') {
      lines.push(`  ${icon.bullet()} ${style.white(label)}: ${formatActionTag('remove')} ${style.path(act.path)}`);
    } else {
      lines.push(
        `  ${icon.warn()} ${style.yellow('Protected local entry (left untouched):')} ${style.path(act.path)} ${style.dim(`(${act.hint})`)}`
      );
    }
  }

  const ignoredEntry = ignoreProtectedLeftovers(`project/${projectName}/${id}`, targetActions, dryRun);
  if (ignoredEntry) lines.push(formatIgnoredLeftover(ignoredEntry, dryRun));

  lines.push('', formatNextSteps(label, dryRun));

  return {
    text: lines.join('\n'),
    kind: 'project-skill',
    project: projectName,
    id,
    dryRun,
    actions: targetActions,
    ...(ignoredEntry ? { ignoredLeftover: ignoredEntry } : {}),
  };
}

export function removeWholeProject(cfg, projectName, { dryRun = false, envOpts = {}, platform = process.platform } = {}) {
  if (!isValidProjectName(projectName)) {
    throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
  }
  const repoProjectDir = join(cfg.repoPath, 'projects', projectName);
  const existsInRepo = Boolean(safeLstat(repoProjectDir));
  const localDir = cfg.projects?.[projectName] ?? null;
  const ledger = loadApplied();
  const prevProj = ledger.projects?.[projectName] ?? null;
  const hasTargetCfg = Boolean(cfg.projectSkillTargets?.[projectName]);
  if (!existsInRepo && !localDir && !prevProj && !hasTargetCfg) {
    throw new Error(`Project "${projectName}" is not configured or managed in ${join(cfg.repoPath, 'projects')}.`);
  }

  const candidateEnvKeys = [];
  const skillsDir = join(repoProjectDir, 'skills');
  if (existsSync(skillsDir)) {
    for (const skillDirName of readdirSyncSafe(skillsDir)) {
      if (!skillDirName.startsWith('.') && isValidId(skillDirName)) {
        candidateEnvKeys.push(...collectSkillFrontmatterKeyNames(join(skillsDir, skillDirName, 'SKILL.md')));
      }
    }
  }
  const projEnvFile = join(repoProjectDir, 'env-profiles.json');
  if (existsSync(projEnvFile)) {
    try {
      const parsed = JSON.parse(readFileSync(projEnvFile, 'utf8'));
      for (const prof of Object.values(parsed?.profiles ?? {})) {
        const rawList = Array.isArray(prof?.keys) ? prof.keys : (Array.isArray(prof?.vars) ? prof.vars : []);
        for (const k of rawList) {
          const name = typeof k === 'string' ? k : String(k?.name ?? k?.key ?? '');
          if (name) candidateEnvKeys.push(name);
        }
      }
    } catch {
      // ignore malformed env-profiles.json
    }
  }

  const targetActions = [];
  if (localDir && existsSync(localDir) && prevProj?.skills) {
    const resolvedRoot = resolve(localDir);
    for (const [key, recorded] of Object.entries(prevProj.skills)) {
      const colonIdx = key.lastIndexOf(':');
      if (colonIdx <= 0) continue;
      const targetBase = key.slice(0, colonIdx);
      const id = key.slice(colonIdx + 1);
      if (!isValidId(id)) continue;
      if (!isPathWithin(targetBase, resolvedRoot, { platform })) continue;
      const destPath = join(targetBase, id);
      const st = safeLstat(destPath);
      if (!st) continue;
      const repoDir = join(repoProjectDir, 'skills', id);
      const repoHash = safeLstat(repoDir)?.isDirectory() ? directoryHash(repoDir) : null;
      if (st.isSymbolicLink()) {
        let rawTarget = null;
        try {
          rawTarget = readlinkSync(destPath);
        } catch {
          rawTarget = null;
        }
        const repoDirReal = safeRealpath(repoDir);
        const repoProjectReal = safeRealpath(repoProjectDir);
        const resolvedTarget = safeRealpath(destPath);
        const normalizedRaw = rawTarget ? normalizeLinkTarget(rawTarget, destPath, { platform }) : null;
        const matchesRecordedOrSkill = linkMatchesTarget(
          destPath,
          [repoDirReal, repoDir, recorded?.target],
          { platform, rawTarget },
        );
        const matchesProjectTree = existsInRepo && [resolvedTarget, normalizedRaw].some(candidate => (
          candidate && (
            isPathWithin(candidate, repoProjectDir, { platform })
            || (repoProjectReal && isPathWithin(candidate, repoProjectReal, { platform }))
          )
        ));
        if (matchesRecordedOrSkill || matchesProjectTree) {
          targetActions.push({ action: 'remove', path: destPath });
          if (!dryRun) removeLinkSync(destPath, { platform });
        } else {
          targetActions.push({ action: 'protected', path: destPath, hint: 'unmanaged symlink' });
        }
      } else if (st.isDirectory()) {
        const localHash = directoryHash(destPath);
        if ((repoHash && localHash === repoHash) || (recorded?.hash && localHash === recorded.hash)) {
          targetActions.push({ action: 'remove', path: destPath });
          if (!dryRun) removeEntrySync(destPath, { platform });
        } else {
          targetActions.push({ action: 'protected', path: destPath, hint: 'locally modified or unmanaged copy' });
        }
      }
    }
  }

  const upstreams = loadUpstreams(cfg.repoPath);
  const upPrefix = `project/${projectName}/`;
  const removedUpstreams = Object.keys(upstreams.skills ?? {}).filter(k => k.startsWith(upPrefix));

  if (!dryRun) {
    if (existsInRepo) rmSync(repoProjectDir, { recursive: true, force: true });
    if (removedUpstreams.length > 0) {
      for (const k of removedUpstreams) delete upstreams.skills[k];
      saveUpstreams(cfg.repoPath, upstreams);
    }
    const freshCfg = loadConfig();
    const nextProjectsCfg = { ...(freshCfg.projects ?? {}) };
    const nextProjectTargets = { ...(freshCfg.projectSkillTargets ?? {}) };
    delete nextProjectsCfg[projectName];
    delete nextProjectTargets[projectName];
    const nextIgnored = (freshCfg.ignoredSkills ?? []).filter(entry => !entry.startsWith(upPrefix));
    saveConfig({
      ...freshCfg,
      projects: nextProjectsCfg,
      projectSkillTargets: nextProjectTargets,
      ignoredSkills: nextIgnored,
    });
    const freshLedger = loadApplied();
    if (freshLedger.projects?.[projectName]) {
      const nextProjLedger = { ...(freshLedger.projects ?? {}) };
      delete nextProjLedger[projectName];
      saveApplied({ ...freshLedger, projects: nextProjLedger });
    }
    if (candidateEnvKeys.length > 0) {
      cleanupOrphanFrontmatterSecrets(cfg.repoPath, candidateEnvKeys, envOpts);
    }
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would remove project/${projectName}:`)}`
      : `${icon.ok()} ${style.white(`Removed project/${projectName}:`)}`,
    ...(existsInRepo ? [`  ${icon.bullet()} ${style.white('repo')}: ${formatActionTag('remove')} ${style.path(repoProjectDir)}`] : []),
    ...(localDir ? [`  ${icon.bullet()} ${style.white('binding')}: ${formatActionTag('remove')} ${style.dim(`${projectName} → ${localDir}`)}`] : []),
    ...(removedUpstreams.length
      ? [`  ${icon.bullet()} ${style.white('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(removedUpstreams.join(', '))}`]
      : []),
    ...targetActions.map(act => (act.action === 'remove'
      ? `  ${icon.bullet()} ${style.white('local copy')}: ${formatActionTag('remove')} ${style.path(act.path)}`
      : `  ${icon.warn()} ${style.yellow('Protected local entry (left untouched):')} ${style.path(act.path)} ${style.dim(`(${act.hint})`)}`)),
    '',
    formatNextSteps(`project/${projectName}`, dryRun),
  ];

  return {
    text: lines.join('\n'),
    kind: 'whole-project',
    project: projectName,
    id: projectName,
    dryRun,
    actions: targetActions,
    removedUpstreams,
  };
}

function readdirSyncSafe(dirPath) {
  try {
    return readdirSync(dirPath).sort();
  } catch {
    return [];
  }
}

function removeEnvTarget(cfg, profileId, { dryRun, envOpts = {}, forceDeleteProfile = false }) {
  const targets = [{ profile: profileId, forceDeleteProfile }];
  if (dryRun) {
    const plan = planEnvProfileRemoval(cfg.repoPath, targets, envOpts);
    const e = plan.entries[0];
    const lines = [
      `${icon.info()} ${style.yellow(`Dry run — would remove env/${profileId}:`)}`,
      plan.previewText,
      ...(plan.keysToUnset.length
        ? [`  ${icon.bullet()} ${style.white('secrets.env')}: ${formatActionTag('remove')} ${plan.keysToUnset.join(', ')}`]
        : []),
      '',
      formatNextSteps(`env/${profileId}`, true),
    ];
    return {
      text: lines.join('\n'),
      kind: 'env',
      id: profileId,
      profile: profileId,
      scope: e.scope,
      dryRun: true,
      keysToUnset: plan.keysToUnset,
      sharedKeysKept: plan.sharedKeysKept,
    };
  }
  const res = executeEnvProfileRemoval(cfg.repoPath, targets, envOpts);
  const e = res.plan.entries[0];
  const lines = [
    `${icon.ok()} ${style.white(`Removed env/${profileId}:`)} ${res.summary}`,
    ...(res.unsetKeys.length
      ? [`  ${icon.bullet()} ${style.white('secrets.env')}: ${formatActionTag('remove')} ${res.unsetKeys.join(', ')} ${style.dim(`(${res.secretsFile})`)}`]
      : []),
    ...(res.sharedKeysKept.length
      ? [`  ${style.dim('shared keys kept:')} ${res.sharedKeysKept.join(', ')}`]
      : []),
    '',
    formatNextSteps(`env/${profileId}`, false),
  ];
  return {
    text: lines.join('\n'),
    kind: 'env',
    id: profileId,
    profile: profileId,
    scope: e.scope,
    dryRun: false,
    unsetKeys: res.unsetKeys,
    sharedKeysKept: res.sharedKeysKept,
  };
}

function executeSingleRemove(cfg, target, { dryRun, envOpts = {}, forceDeleteProfile = false }) {
  if (target.kind === 'skill') {
    return removeSkill(cfg, target.id, { dryRun, envOpts });
  }
  if (target.kind === 'project-skill') {
    return removeProjectSkill(cfg, target.project, target.id, { dryRun, envOpts });
  }
  if (target.kind === 'whole-project') {
    return removeWholeProject(cfg, target.project, { dryRun, envOpts });
  }
  if (target.kind === 'env') {
    return removeEnvTarget(cfg, target.id, { dryRun, envOpts, forceDeleteProfile });
  }
  return removeExtension(cfg, target.host, target.id, { dryRun });
}

function targetKey(t) {
  if (t.kind === 'skill') return `skill:${t.id}`;
  if (t.kind === 'project-skill') return `project:${t.project}/${t.id}`;
  if (t.kind === 'whole-project') return `whole-project:${t.project}`;
  if (t.kind === 'env') return `env:${t.id}`;
  return `extension:${t.host}/${t.id}`;
}

/**
 * Remove one or more managed skills, project skills, host extensions, or env profiles from the sync repo,
 * upstreams.json, local targets / host registrations / secrets.env, and applied ledger.
 */
export function runRemove(args, opts = {}) {
  const cfg = loadConfig();
  assertWorkspaceInitialized(cfg.repoPath);

  const dryRun = Boolean(opts.dryRun);
  const forceDeleteProfile = Boolean(opts.force || opts.overwrite);
  const envOpts = { env: opts.env, secretsFile: opts.secretsFile };
  const rawTargets = parseRemoveTargets(args, opts);
  const seen = new Set();
  const targets = [];
  for (const t of rawTargets) {
    const key = targetKey(t);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(t);
    }
  }

  if (targets.length === 1) {
    return executeSingleRemove(cfg, targets[0], { dryRun, envOpts, forceDeleteProfile });
  }

  // Validate all targets via dry-run before deleting any item so batch removals fail fast cleanly.
  const dryResults = targets.map(t => executeSingleRemove(cfg, t, { dryRun: true, envOpts, forceDeleteProfile }));
  const finalResults = dryRun
    ? dryResults
    : targets.map(t => executeSingleRemove(cfg, t, { dryRun: false, envOpts, forceDeleteProfile }));

  const text = finalResults.map(r => r.text).join('\n\n');
  const removed = finalResults.map(({ text: _t, ...rest }) => rest);
  return {
    text,
    dryRun,
    count: removed.length,
    removed,
  };
}
