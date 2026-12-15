import { readlinkSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { loadApplied, loadConfig, saveApplied, SUPPORTED_HOSTS } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { isValidId } from '../core/safety.mjs';
import { callout, formatActionTag, icon, style } from '../core/ui.mjs';
import { loadUpstreams, saveUpstreams } from '../core/upstream.mjs';
import { discoverHostExtensions, safeLstat, safeRealpath } from '../hosts/common.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { normalizeSkillLedger } from '../hosts/skills.mjs';

const INSTALLED_EXT_STATUSES = new Set(['synced', 'code-updated', 'needs-relink', 'needs-refresh']);

function parseRemoveTarget(args) {
  if (!args.length) {
    throw new Error('Usage: agear remove [skill] <skill-id> | agear remove extension <host>/<id> | <host> <id> [--dry-run]');
  }

  const [head, ...rest] = args;

  if (head === 'skill' || head === 'skills') {
    if (rest.length !== 1) {
      throw new Error('Usage: agear remove skill <skill-id> [--dry-run]');
    }
    return { kind: 'skill', id: rest[0] };
  }

  if (head === 'extension' || head === 'extensions') {
    if (rest.length === 1) {
      const slashIdx = rest[0].indexOf('/');
      if (slashIdx === -1) {
        throw new Error('Usage: agear remove extension <host>/<id> | <host> <id> [--dry-run]');
      }
      const host = rest[0].slice(0, slashIdx);
      const id = rest[0].slice(slashIdx + 1);
      if (!host || !id) {
        throw new Error('Usage: agear remove extension <host>/<id> | <host> <id> [--dry-run]');
      }
      return { kind: 'extension', host, id };
    }
    if (rest.length === 2) {
      return { kind: 'extension', host: rest[0], id: rest[1] };
    }
    throw new Error('Usage: agear remove extension <host>/<id> | <host> <id> [--dry-run]');
  }

  if (args.length === 2 && SUPPORTED_HOSTS.includes(args[0])) {
    throw new Error(
      `Unknown target "${args.join(' ')}". To remove a host extension, run \`agear remove extension ${args[0]}/${args[1]}\`.`
    );
  }
  if (args.length !== 1) {
    throw new Error('Usage: agear remove [skill] <skill-id> | agear remove extension <host>/<id> | <host> <id> [--dry-run]');
  }
  return { kind: 'skill', id: head };
}

function formatNextSteps(targetLabel, dryRun) {
  const step = dryRun
    ? `Re-run without ${style.cmd('--dry-run')} to remove ${style.bold(targetLabel)}, then run ${style.cmd('agear sync')} to propagate the deletion to other machines.`
    : `Run ${style.cmd('agear sync')} to commit, push, and propagate this deletion to other machines.`;
  return callout('Next steps', [step], 'info');
}

function removeSkill(cfg, id, { dryRun }) {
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

  // Resolve realpath before removing repoSkillDir so symlinks to it resolve accurately even without a ledger entry.
  const repoSkillReal = safeRealpath(repoSkillDir);
  const repoSkillResolved = resolve(repoSkillDir);

  const upstreams = loadUpstreams(cfg.repoPath);
  const upstreamMeta = Object.hasOwn(upstreams.skills, id) ? upstreams.skills[id] : null;

  const ledger = loadApplied();
  const normalizedSkills = normalizeSkillLedger(ledger.skills, cfg.skillTargets[0]);
  const nextSkills = { ...normalizedSkills };
  const targetActions = [];

  for (const targetBase of cfg.skillTargets) {
    const nextForTarget = { ...(normalizedSkills[targetBase] ?? {}) };
    const recordedTarget = nextForTarget[id]?.target ?? null;
    const linkPath = join(targetBase, id);
    const stat = safeLstat(linkPath);

    if (stat) {
      if (stat.isSymbolicLink()) {
        const rawTarget = readlinkSync(linkPath);
        const resolvedTarget = safeRealpath(linkPath) ?? resolve(dirname(linkPath), rawTarget);
        const matchesRepo = (repoSkillReal && resolvedTarget === repoSkillReal)
          || resolve(dirname(linkPath), rawTarget) === repoSkillResolved
          || (recordedTarget && (
            rawTarget === recordedTarget
            || resolvedTarget === recordedTarget
            || resolve(dirname(linkPath), rawTarget) === recordedTarget
          ));

        if (matchesRepo) {
          targetActions.push({ action: 'unlink', targetDir: targetBase, path: linkPath });
          if (!dryRun) {
            rmSync(linkPath, { force: true });
          }
        } else {
          targetActions.push({
            action: 'protected',
            targetDir: targetBase,
            path: linkPath,
            hint: `unmanaged symlink points to ${rawTarget}`,
          });
        }
      } else {
        targetActions.push({
          action: 'protected',
          targetDir: targetBase,
          path: linkPath,
          hint: `unmanaged local ${stat.isDirectory() ? 'directory' : 'file'}`,
        });
      }
    }

    if (!dryRun && Object.hasOwn(nextForTarget, id)) {
      delete nextForTarget[id];
    }
    nextSkills[targetBase] = nextForTarget;
  }

  if (!dryRun) {
    rmSync(repoSkillDir, { recursive: true, force: true });
    if (upstreamMeta) {
      delete upstreams.skills[id];
      saveUpstreams(cfg.repoPath, upstreams);
    }
    saveApplied({ ...ledger, skills: nextSkills });
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.boldYellow(`Dry run — would remove skill/${id}:`)}`
      : `${icon.ok()} ${style.bold(`Removed skill/${id}:`)}`,
    `  ${style.bold('repo')}: ${formatActionTag('remove')} ${style.path(repoSkillDir)}`,
  ];

  if (upstreamMeta) {
    lines.push(
      `  ${style.bold('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(`skill/${id}${upstreamMeta.source ? ` (${upstreamMeta.source})` : ''}`)}`
    );
  }

  for (const act of targetActions) {
    if (act.action === 'unlink') {
      lines.push(`  ${style.bold(`skill/${id}`)}: ${formatActionTag('unlink')} ${style.path(act.path)}`);
    } else {
      lines.push(
        `  ${icon.warn()} ${style.yellow('Protected unmanaged local entry (left untouched):')} ${style.path(act.path)} ${style.dim(`(${act.hint})`)}`
      );
    }
  }

  lines.push('', formatNextSteps(`skill/${id}`, dryRun));

  return {
    text: lines.join('\n'),
    kind: 'skill',
    id,
    dryRun,
    removedUpstream: Boolean(upstreamMeta),
    actions: targetActions,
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
      ? `${icon.info()} ${style.boldYellow(`Dry run — would remove ${label}:`)}`
      : `${icon.ok()} ${style.bold(`Removed ${label}:`)}`,
    `  ${style.bold('repo')}: ${formatActionTag('remove')} ${style.path(repoExtPath)}`,
  ];

  if (matchedUpstreamKeys.length > 0) {
    lines.push(
      `  ${style.bold('upstreams.json')}: ${formatActionTag('remove')} ${style.dim(matchedUpstreamKeys.join(', '))}`
    );
  }

  if (!hostAvailable) {
    lines.push(
      `  ${style.bold(`host/${host}`)}: ${style.dim('not available on this machine (skipped host uninstall)')}`
    );
  } else if (!hostActions.length) {
    lines.push(
      `  ${style.bold(`host/${host}`)}: ${style.dim('not installed locally (no host cleanup needed)')}`
    );
  } else {
    for (const act of hostActions) {
      if (act.action === 'protected') {
        lines.push(
          `  ${icon.warn()} ${style.yellow(`Protected unmanaged ${host} extension (left untouched):`)} ${style.path(act.path || extId)}`
        );
      } else {
        lines.push(
          `  ${style.bold(label)}: ${formatActionTag(act.action)}${act.path ? ` ${style.path(act.path)}` : ''}`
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

/**
 * Remove a managed skill or host extension from the sync repo, upstreams.json,
 * local skillTargets / host registrations, and applied ledger.
 */
export function runRemove(args, opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }

  const dryRun = Boolean(opts.dryRun);
  const target = parseRemoveTarget(args);

  if (target.kind === 'skill') {
    return removeSkill(cfg, target.id, { dryRun });
  }
  return removeExtension(cfg, target.host, target.id, { dryRun });
}
