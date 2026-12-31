import { existsSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { appliedFile, configFile, loadApplied, loadConfig, saveConfig, skillsTargetDir } from '../core/config.mjs';
import { EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { isValidId } from '../core/safety.mjs';
import { secretsEnvFile } from '../core/secret-store.mjs';
import { removeDirWithRetry, removeGitInfoExclude, sourceCacheDir } from '../core/sources.mjs';
import { callout, formatActionTag, icon, style } from '../core/ui.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import {
  isPathWithin,
  linkMatchesTarget,
  normalizeLinkTarget,
  pathKey,
  replaceLinkWithCopy,
  resolveLinkOps,
  samePath,
} from '../hosts/links.mjs';
import { resolveProjectSkillTargets } from '../hosts/projects.mjs';
import { groupSkillTargets, normalizeSkillLedger } from '../hosts/skills.mjs';

function readdirSafe(dirPath) {
  try {
    return readdirSync(dirPath).sort();
  } catch {
    return [];
  }
}

function safeReadlink(linkPath) {
  try {
    return readlinkSync(linkPath);
  } catch {
    return null;
  }
}

function findExistingDir(candidates) {
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'string') continue;
    const resolved = safeRealpath(candidate) ?? candidate;
    const st = safeLstat(resolved);
    if (st?.isDirectory()) return resolved;
  }
  return null;
}

function splitProjectSkillLedgerKey(key) {
  const colonIdx = key.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const targetBase = key.slice(0, colonIdx);
  const id = key.slice(colonIdx + 1);
  if (!targetBase || !isValidId(id)) return null;
  return { targetBase, id };
}

function isLinkPointingInto(linkPath, rawTarget, resolvedLink, baseDirs, platform) {
  const normalizedRaw = rawTarget ? normalizeLinkTarget(rawTarget, linkPath, { platform }) : null;
  const candidates = [resolvedLink, normalizedRaw].filter(Boolean);
  for (const base of baseDirs) {
    if (!base) continue;
    for (const candidate of candidates) {
      if (isPathWithin(candidate, base, { platform })) return true;
    }
  }
  return false;
}

function planGlobalActions(cfg, ledger, repoSkillsDir, repoSkillsReal, platform) {
  const actions = [];
  const defaultTarget = cfg.skillTargets?.[0] ?? skillsTargetDir();
  const normalizedSkills = normalizeSkillLedger(ledger.skills, defaultTarget);
  const allTargets = [
    ...(Array.isArray(cfg.skillTargets) && cfg.skillTargets.length ? cfg.skillTargets : [skillsTargetDir()]),
    ...Object.keys(normalizedSkills),
  ];
  const targetGroups = groupSkillTargets(allTargets, { platform });
  const repoSkillNames = existsSync(repoSkillsDir)
    ? readdirSafe(repoSkillsDir).filter(name => !name.startsWith('.') && isValidId(name))
    : [];

  for (const group of targetGroups) {
    const targetBase = group.target;
    const memberTargets = [targetBase, ...group.aliases.filter(a => a !== targetBase)];
    const candidateIds = new Set();

    for (const member of memberTargets) {
      for (const id of Object.keys(normalizedSkills[member] ?? {})) {
        if (isValidId(id)) candidateIds.add(id);
      }
    }
    for (const id of repoSkillNames) candidateIds.add(id);

    if (existsSync(targetBase)) {
      for (const name of readdirSafe(targetBase)) {
        if (name.startsWith('.') || !isValidId(name)) continue;
        const entryPath = join(targetBase, name);
        const st = safeLstat(entryPath);
        if (!st?.isSymbolicLink()) continue;
        const rawTarget = safeReadlink(entryPath);
        const resolvedLink = safeRealpath(entryPath);
        if (isLinkPointingInto(entryPath, rawTarget, resolvedLink, [repoSkillsDir, repoSkillsReal], platform)) {
          candidateIds.add(name);
        }
      }
    }

    for (const id of [...candidateIds].sort()) {
      const linkPath = join(targetBase, id);
      const stat = safeLstat(linkPath);
      if (!stat) continue;

      const recordedEntries = memberTargets.map(t => normalizedSkills[t]?.[id]).filter(Boolean);
      const recordedTargets = recordedEntries
        .map(r => r?.target)
        .filter(t => typeof t === 'string' && t.length > 0);
      const repoSkillDir = join(repoSkillsDir, id);
      const repoSkillReal = safeRealpath(repoSkillDir);

      if (stat.isSymbolicLink()) {
        const rawTarget = safeReadlink(linkPath);
        const resolvedLink = safeRealpath(linkPath);
        const matchesKnown = linkMatchesTarget(
          linkPath,
          [repoSkillReal, resolve(repoSkillDir), ...recordedTargets],
          { platform, rawTarget },
        );
        const withinRepoSkills = isLinkPointingInto(
          linkPath,
          rawTarget,
          resolvedLink,
          [repoSkillsDir, repoSkillsReal],
          platform,
        );
        if (matchesKnown || withinRepoSkills) {
          const sourcePath = findExistingDir([
            resolvedLink,
            repoSkillReal,
            repoSkillDir,
            ...recordedTargets.map(t => safeRealpath(t) ?? t),
          ]);
          if (sourcePath) {
            actions.push({
              scope: 'global',
              id,
              targetDir: targetBase,
              path: linkPath,
              sourcePath,
              action: 'restore-copy',
            });
          } else {
            actions.push({
              scope: 'global',
              id,
              targetDir: targetBase,
              path: linkPath,
              action: 'skipped-broken',
              hint: 'managed symlink target is missing; left untouched to avoid data loss',
            });
          }
        } else if (recordedEntries.length > 0) {
          actions.push({
            scope: 'global',
            id,
            targetDir: targetBase,
            path: linkPath,
            action: 'protected',
            hint: `unmanaged symlink points to ${rawTarget ?? 'unknown target'}`,
          });
        }
      } else if (stat.isDirectory() && recordedEntries.length > 0) {
        actions.push({
          scope: 'global',
          id,
          targetDir: targetBase,
          path: linkPath,
          action: 'keep-copy',
          hint: recordedEntries.some(r => r?.mode === 'copy')
            ? 'managed copy is already an independent local directory (kept)'
            : 'already an independent local directory (kept)',
        });
      }
    }
  }

  return actions;
}

function planProjectActions(cfg, ledger, repoPath, platform) {
  const actions = [];
  const projectNames = [...new Set([
    ...Object.keys(cfg.projects ?? {}),
    ...Object.keys(ledger.projects ?? {}),
  ])].sort();

  for (const projectName of projectNames) {
    const localDir = cfg.projects?.[projectName] ?? null;
    if (!localDir || !existsSync(localDir)) continue;

    const resolvedRoot = resolve(localDir);
    const prevProj = ledger.projects?.[projectName] ?? { skills: {}, ompExtensions: {}, files: {} };
    const prevSkills = prevProj.skills ?? {};
    const repoProjSkillsDir = join(repoPath, 'projects', projectName, 'skills');
    const repoProjSkillsReal = safeRealpath(repoProjSkillsDir);

    const targetBases = [];
    const seenBases = new Set();
    const addBase = base => {
      if (!base) return;
      if (!isPathWithin(base, resolvedRoot, { platform })) return;
      const key = pathKey(base, { platform });
      if (!seenBases.has(key)) {
        seenBases.add(key);
        targetBases.push(base);
      }
    };

    for (const targetBase of resolveProjectSkillTargets(localDir, cfg.skillTargets, cfg.projectSkillTargets?.[projectName])) {
      addBase(targetBase);
    }
    for (const key of Object.keys(prevSkills)) {
      const parsed = splitProjectSkillLedgerKey(key);
      if (parsed) addBase(parsed.targetBase);
    }

    const repoSkillNames = existsSync(repoProjSkillsDir)
      ? readdirSafe(repoProjSkillsDir).filter(name => !name.startsWith('.') && isValidId(name))
      : [];

    for (const targetBase of targetBases) {
      const baseStat = safeLstat(targetBase);
      if (baseStat?.isSymbolicLink()) {
        if (linkMatchesTarget(targetBase, [repoProjSkillsReal, resolve(repoProjSkillsDir)], { platform })) {
          const sourcePath = findExistingDir([safeRealpath(targetBase), repoProjSkillsReal, repoProjSkillsDir]);
          const relId = relative(resolvedRoot, resolve(targetBase)).replace(/\\/gu, '/');
          if (sourcePath) {
            actions.push({
              scope: 'project',
              project: projectName,
              id: relId,
              targetDir: dirname(targetBase),
              path: targetBase,
              sourcePath,
              action: 'restore-copy',
            });
          } else {
            actions.push({
              scope: 'project',
              project: projectName,
              id: relId,
              targetDir: dirname(targetBase),
              path: targetBase,
              action: 'skipped-broken',
              hint: 'managed project skills symlink target is missing; left untouched to avoid data loss',
            });
          }
        }
        continue;
      }

      const candidateIds = new Set();
      const recordedById = new Map();
      for (const [key, val] of Object.entries(prevSkills)) {
        const parsed = splitProjectSkillLedgerKey(key);
        if (!parsed) continue;
        if (samePath(parsed.targetBase, targetBase, { platform })) {
          candidateIds.add(parsed.id);
          recordedById.set(parsed.id, val);
        }
      }
      for (const id of repoSkillNames) candidateIds.add(id);

      if (existsSync(targetBase)) {
        for (const name of readdirSafe(targetBase)) {
          if (name.startsWith('.') || !isValidId(name)) continue;
          const entryPath = join(targetBase, name);
          const st = safeLstat(entryPath);
          if (!st?.isSymbolicLink()) continue;
          const rawTarget = safeReadlink(entryPath);
          const resolvedLink = safeRealpath(entryPath);
          if (isLinkPointingInto(entryPath, rawTarget, resolvedLink, [repoProjSkillsDir, repoProjSkillsReal], platform)) {
            candidateIds.add(name);
          }
        }
      }

      for (const id of [...candidateIds].sort()) {
        const destPath = join(targetBase, id);
        const stat = safeLstat(destPath);
        if (!stat) continue;

        const recorded = recordedById.get(id) ?? null;
        const repoSkillDir = join(repoProjSkillsDir, id);
        const repoSkillReal = safeRealpath(repoSkillDir);

        if (stat.isSymbolicLink()) {
          const rawTarget = safeReadlink(destPath);
          const resolvedLink = safeRealpath(destPath);
          const matchesKnown = linkMatchesTarget(
            destPath,
            [repoSkillReal, resolve(repoSkillDir), recorded?.target],
            { platform, rawTarget },
          );
          const withinRepoProjSkills = isLinkPointingInto(
            destPath,
            rawTarget,
            resolvedLink,
            [repoProjSkillsDir, repoProjSkillsReal],
            platform,
          );
          if (matchesKnown || withinRepoProjSkills) {
            const sourcePath = findExistingDir([
              resolvedLink,
              repoSkillReal,
              repoSkillDir,
              recorded?.target ? (safeRealpath(recorded.target) ?? recorded.target) : null,
            ]);
            if (sourcePath) {
              actions.push({
                scope: 'project',
                project: projectName,
                id,
                targetDir: targetBase,
                path: destPath,
                sourcePath,
                action: 'restore-copy',
              });
            } else {
              actions.push({
                scope: 'project',
                project: projectName,
                id,
                targetDir: targetBase,
                path: destPath,
                action: 'skipped-broken',
                hint: 'managed symlink target is missing; left untouched to avoid data loss',
              });
            }
          } else if (recorded) {
            actions.push({
              scope: 'project',
              project: projectName,
              id,
              targetDir: targetBase,
              path: destPath,
              action: 'protected',
              hint: `unmanaged symlink points to ${rawTarget ?? 'unknown target'}`,
            });
          }
        } else if (stat.isDirectory() && recorded) {
          actions.push({
            scope: 'project',
            project: projectName,
            id,
            targetDir: targetBase,
            path: destPath,
            action: 'keep-copy',
            hint: 'already an independent local directory (kept)',
          });
        }
      }
    }
  }

  return actions;
}

function actionLabel(act) {
  return act.scope === 'project' ? `project/${act.project}/${act.id}` : `skill/${act.id}`;
}

/**
 * Safely detach this machine from agear without losing local skills:
 * restores managed global and project skill symlinks/junctions into independent directories
 * (preserving existing copy-mode folders), clears the local projection ledger (`v2-applied.json`),
 * and leaves the Git sync repository untouched.
 */
export function runEject(opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const restoreCopies = opts.restoreCopies !== false;
  const ops = resolveLinkOps({
    platform: opts.platform ?? process.platform,
    ...(opts.linkOps ?? {}),
  });

  const cfg = loadConfig();
  const appliedPath = appliedFile();
  const cfgPath = configFile();
  const secretsPath = opts.secretsFile ? resolve(opts.secretsFile) : secretsEnvFile();
  const hasAppliedFile = existsSync(appliedPath);
  const ledger = loadApplied();
  const repoPath = cfg.repoPath;
  const repoExists = existsSync(repoPath);
  const repoSkillsDir = join(repoPath, 'skills');
  const repoSkillsReal = safeRealpath(repoSkillsDir);

  // Phases A & B: pre-resolve every global, project, and external source link before writing anything.
  const sourceActions = [];
  const excludeCleanupDirs = [];
  for (const [sourceId, srcRec] of Object.entries(ledger.sources ?? {})) {
    const srcCfg = cfg.sources?.[sourceId];
    const cacheDir = sourceCacheDir(sourceId);
    const cacheReal = safeRealpath(cacheDir);
    if (srcRec?.scope === 'project') {
      const localDir = srcCfg?.projectDir ?? srcRec?.projectDir ?? null;
      if (localDir && existsSync(localDir)) {
        excludeCleanupDirs.push(localDir);
      }
      for (const [key, rec] of Object.entries(srcRec.projectItems?.skills ?? {})) {
        const parsed = splitProjectSkillLedgerKey(key);
        if (!parsed) continue;
        const destPath = join(parsed.targetBase, parsed.id);
        if (!safeLstat(destPath)) continue;
        sourceActions.push({
          scope: 'source',
          source: sourceId,
          id: parsed.id,
          targetDir: parsed.targetBase,
          path: destPath,
          action: 'keep-copy',
          hint: 'external project skill kept as independent local directory',
        });
      }
    } else {
      for (const [targetBase, targetMap] of Object.entries(srcRec?.skills ?? {})) {
        for (const [id, rec] of Object.entries(targetMap ?? {})) {
          const linkPath = join(targetBase, id);
          const stat = safeLstat(linkPath);
          if (!stat) continue;
          if (stat.isSymbolicLink()) {
            const rawTarget = safeReadlink(linkPath);
            const resolvedLink = safeRealpath(linkPath);
            if (isLinkPointingInto(linkPath, rawTarget, resolvedLink, [cacheDir, cacheReal, rec?.target].filter(Boolean), ops.platform)) {
              const sourcePath = findExistingDir([resolvedLink, rec?.target ? (safeRealpath(rec.target) ?? rec.target) : null]);
              if (sourcePath) {
                sourceActions.push({
                  scope: 'source',
                  source: sourceId,
                  id,
                  targetDir: targetBase,
                  path: linkPath,
                  sourcePath,
                  action: 'restore-copy',
                });
              }
            }
          } else if (stat.isDirectory()) {
            sourceActions.push({
              scope: 'source',
              source: sourceId,
              id,
              targetDir: targetBase,
              path: linkPath,
              action: 'keep-copy',
              hint: 'external skill kept as independent local directory',
            });
          }
        }
      }
    }
  }
  const actions = [
    ...planGlobalActions(cfg, ledger, repoSkillsDir, repoSkillsReal, ops.platform),
    ...planProjectActions(cfg, ledger, repoPath, ops.platform),
    ...sourceActions,
  ];

  // Phase C: restore all managed links/junctions to independent directories before clearing state.
  if (!dryRun && restoreCopies) {
    for (const act of actions) {
      if (act.action === 'restore-copy') {
        replaceLinkWithCopy(act.sourcePath, act.path, ops);
      }
    }
  }

  // Phase D: clear local projection state ledger (never delete repoPath, configFile, or secrets.env).
  if (!dryRun) {
    for (const localDir of excludeCleanupDirs) {
      removeGitInfoExclude(localDir, { env: opts.env });
    }
    const sourceIdsToClear = new Set([
      ...Object.keys(cfg.sources ?? {}),
      ...Object.keys(ledger.sources ?? {}),
    ]);
    for (const sourceId of sourceIdsToClear) {
      removeDirWithRetry(sourceCacheDir(sourceId));
    }
    if (Object.keys(cfg.sources ?? {}).length > 0) {
      saveConfig({ ...cfg, sources: {} });
    }
    if (hasAppliedFile) {
      rmSync(appliedPath, { force: true });
    }
  }

  const restored = actions.filter(a => a.action === 'restore-copy');
  const keptCopies = actions.filter(a => a.action === 'keep-copy');
  const protectedEntries = actions.filter(a => a.action === 'protected');
  const skippedBroken = actions.filter(a => a.action === 'skipped-broken');

  const warnings = [];
  for (const act of skippedBroken) {
    warnings.push(`Skipped broken managed link at ${act.path} (${act.hint}).`);
  }
  const hasRecordedExtensions = Object.values(ledger.extensions ?? {})
    .some(m => m && typeof m === 'object' && Object.keys(m).length > 0);
  if (hasRecordedExtensions) {
    warnings.push(
      'Host extension ledger entries were cleared from v2-applied.json; host registrations were left untouched.',
    );
  }
  const hasRecordedMcp = Object.values(ledger.mcp ?? {})
    .some(m => m && typeof m === 'object' && Object.keys(m).length > 0);
  if (hasRecordedMcp) {
    warnings.push(
      'Host MCP config entries were left untouched (ledger entries cleared from v2-applied.json); wrapped stdio MCP servers still depend on the agear CLI and env-profiles.json.',
    );
  }

  const lines = [];
  const nothingToDo = actions.length === 0 && !hasAppliedFile;
  if (dryRun) {
    lines.push(`${icon.info()} ${style.yellow('Dry run — would eject this machine from agear (restoring independent local copies):')}`);
  } else if (nothingToDo) {
    lines.push(`${icon.info()} ${style.dim('Nothing to eject — no managed skill links or local state ledger found.')}`);
  } else {
    lines.push(`${icon.ok()} ${style.white('Ejected this machine from agear:')}`);
  }

  for (const act of actions) {
    const label = actionLabel(act);
    if (act.action === 'restore-copy' || act.action === 'keep-copy') {
      const hintSuffix = act.hint ? ` ${style.dim(`(${act.hint})`)}` : '';
      lines.push(`  ${icon.bullet()} ${style.white(label)}: ${formatActionTag(act.action)} ${style.path(act.path)}${hintSuffix}`);
    } else {
      lines.push(
        `  ${icon.warn()} ${style.yellow(act.action === 'protected' ? 'Protected unmanaged local entry (left untouched):' : 'Skipped broken managed link:')} ${style.path(act.path)} ${style.dim(`(${act.hint})`)}`,
      );
    }
  }

  if (hasAppliedFile) {
    const stateVerb = dryRun ? 'Would clear' : 'Cleared';
    lines.push(`  ${icon.bullet()} ${style.white('state ledger')}: ${formatActionTag('clear-state')} ${style.path(appliedPath)} ${style.dim(`(${stateVerb})`)}`);
  } else {
    lines.push(`  ${icon.bullet()} ${style.white('state ledger')}: ${style.dim(`already absent (${appliedPath})`)}`);
  }

  if (warnings.length) {
    for (const w of warnings) {
      lines.push(`  ${icon.warn()} ${style.yellow(w)}`);
    }
  }

  lines.push('');
  lines.push(
    repoExists
      ? `  ${icon.info()} ${style.white('Sync repository preserved (not deleted):')} ${style.path(repoPath)}`
      : `  ${icon.info()} ${style.dim('Sync repository path (not found on disk):')} ${style.path(repoPath)}`,
  );
  lines.push(`  ${icon.info()} ${style.dim('Local config preserved:')} ${style.path(cfgPath)}`);
  if (existsSync(secretsPath)) {
    lines.push(`  ${icon.info()} ${style.dim('Local secrets preserved:')} ${style.path(secretsPath)}`);
  }

  const nextSteps = dryRun
    ? [`Re-run without ${style.cmd('--dry-run')} to restore standalone directories and clear local Agear state.`]
    : [
        `Your local skills are now independent folders and Agear's local state ledger has been cleared.`,
        ...(repoExists
          ? [hasRecordedMcp
              ? `Host MCP configs still contain agear-managed entries; run ${style.cmd('agear mcp remove <id>')} (or unwrap \`agear run\` commands in your host MCP JSON files) before deleting ${style.path(repoPath)}.`
              : hasRecordedExtensions
                ? `Host extensions may still reference ${style.path(join(repoPath, 'extensions'))}; unregister them from your AI hosts before deleting ${style.path(repoPath)}.`
                : `To delete the preserved sync repository manually: ${style.cmd(`rm -rf "${repoPath}"`)}`]
          : []),
        hasRecordedMcp
          ? `Before uninstalling ${style.cmd('@salveandtango/agear')}, remove or unwrap any \`agear run\` stdio MCP entries in your host configs so they keep starting.`
          : `To uninstall the CLI: ${style.cmd('npm uninstall -g @salveandtango/agear')}`,
        `If you run ${style.cmd('agear sync')} again later, identical folders are re-linked safely and local edits are protected.`,
      ];
  lines.push('', callout('Next steps', nextSteps, 'info'));

  const payload = jsonEnvelope(
    {
      dryRun,
      restoreCopies,
      repoPath,
      repoExists,
      repoPreserved: true,
      configFile: cfgPath,
      appliedFile: appliedPath,
      ledgerCleared: !dryRun && hasAppliedFile,
      wouldClearLedger: hasAppliedFile,
      clearedStateFiles: (!dryRun && hasAppliedFile) ? [appliedPath] : [],
      stateFiles: hasAppliedFile ? [appliedPath] : [],
      restored,
      keptCopies,
      protected: protectedEntries,
      skippedBroken,
      actions,
      counts: {
        restored: restored.length,
        keptCopies: keptCopies.length,
        protected: protectedEntries.length,
        skippedBroken: skippedBroken.length,
      },
    },
    { ok: true, code: 'OK', warnings },
  );

  if (opts.json) {
    return {
      text: JSON.stringify(payload, null, 2),
      exitCode: EXIT_CODES.OK,
      ...payload,
    };
  }

  return {
    text: lines.join('\n'),
    exitCode: EXIT_CODES.OK,
    ...payload,
  };
}
