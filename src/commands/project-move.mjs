import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { appliedFile, configFile, loadApplied, loadConfig, saveApplied, saveConfig } from '../core/config.mjs';
import { migrateSkillEnvProfiles, planSkillEnvMigration, pruneSkillFromScopeEnvProfiles } from '../core/env.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { formatNotFoundWithSuggestions, suggestClosestIds } from '../core/fuzzy.mjs';
import { mergeInProgress } from '../core/git.mjs';
import {
  createSecretBlockError,
  directoryHash,
  IGNORED_DIR_NAMES,
  scanDirectoryTreeForSecrets,
} from '../core/safety.mjs';
import { callout, formatActionTag, icon, section, stripControlChars, style } from '../core/ui.mjs';
import { loadUpstreams, saveUpstreams, upstreamsFile } from '../core/upstream.mjs';
import { safeLstat, safeRealpath } from '../hosts/common.mjs';
import {
  isPathWithin,
  linkMatchesTarget,
  normalizeLinkTarget,
  pathKey,
  resolveLinkOps,
} from '../hosts/links.mjs';
import {
  discoverRepoProjects,
  ensureRepoProjectSkillsDir,
  inspectProjects,
  resolveProjectSkillTargets,
} from '../hosts/projects.mjs';
import {
  adoptDirectoryAsSymlink,
  discoverRepoSkills,
  groupSkillTargets,
  inspectSkillsForTarget,
  normalizeSkillLedger,
  projectLinkWithFallback,
} from '../hosts/skills.mjs';
import { confirmAction, createTuiIO, selectMenu } from '../tui/terminal.mjs';

const ACTION_REQUIRED_CODES = new Set([
  'READ_ONLY_MODE',
  'MERGE_IN_PROGRESS',
  'NO_PROJECTS_FOUND',
  'DESTINATION_EXISTS',
  'LOCAL_CONFLICT',
  'PARTIAL_MOVE',
]);

function readShortSkillDescription(skillDir) {
  const mdPath = join(skillDir, 'SKILL.md');
  if (!existsSync(mdPath)) return '';
  try {
    const text = readFileSync(mdPath, 'utf8');
    const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1] ?? '';
    let desc = fm.match(/^description:\s*(.+)$/mu)?.[1]?.trim() ?? '';
    desc = desc.replace(/^["'>|-]+\s*/u, '').replace(/["']$/u, '').trim();
    if (!desc) {
      const multi = fm.match(/^description:\s*[>|]-?\s*\n((?:[ \t]+.+\n?)+)/mu)?.[1];
      if (multi) desc = multi.split('\n').map(l => l.trim()).join(' ');
    }
    desc = stripControlChars(desc).replace(/\s+/gu, ' ').trim();
    return desc.length > 56 ? `${desc.slice(0, 53)}...` : desc;
  } catch {
    return '';
  }
}

function copyTreeClean(srcDir, dstDir, ops) {
  if (safeLstat(dstDir)) {
    ops.removeEntry(dstDir, ops);
  }
  mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const name of readdirSync(srcDir).sort()) {
    if (IGNORED_DIR_NAMES.has(name)) continue;
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyTreeClean(src, dst, ops);
    } else if (st.isFile()) {
      copyFileSync(src, dst);
      if (st.mode & 0o100) chmodSync(dst, 0o755);
    }
  }
}

function moveDirectorySync(srcDir, dstDir, ops) {
  mkdirSync(dirname(dstDir), { recursive: true, mode: 0o755 });
  try {
    ops.renameSync(srcDir, dstDir);
  } catch (err) {
    if (err?.code !== 'EXDEV') {
      throw err;
    }
    ops.copyTree(srcDir, dstDir);
    ops.removeEntry(srcDir, ops);
  }
}

function snapshotFile(filePath) {
  if (!existsSync(filePath)) return { path: filePath, existed: false, content: null };
  return { path: filePath, existed: true, content: readFileSync(filePath) };
}

function restoreFileSnapshot(snap) {
  if (!snap) return;
  if (snap.existed) {
    mkdirSync(dirname(snap.path), { recursive: true, mode: 0o755 });
    writeFileSync(snap.path, snap.content);
  } else {
    rmSync(snap.path, { force: true });
  }
}

function hasSymlinkedIntermediateDirLocal(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath) return true;
  const segs = relPath.split('/').filter(Boolean);
  if (!segs.length) return true;
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = join(cur, segs[i]);
    const st = safeLstat(cur);
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  }
  return false;
}

function collectProjectTargetBasesForSkill(projectDir, skillId, cfg, prevProjSkills, ops) {
  const resolvedRoot = resolve(projectDir);
  const bases = [];
  const seen = new Set();
  const addBase = base => {
    if (!base) return;
    if (!isPathWithin(base, resolvedRoot, { platform: ops.platform })) return;
    const key = pathKey(base, { platform: ops.platform });
    if (!seen.has(key)) {
      seen.add(key);
      bases.push(base);
    }
  };
  for (const base of resolveProjectSkillTargets(projectDir, cfg.skillTargets, cfg.projectSkillTargets?.[cfg.__moveProject] ?? null)) {
    addBase(base);
  }
  const suffix = `:${skillId}`;
  for (const ledgerKey of Object.keys(prevProjSkills ?? {})) {
    if (ledgerKey.endsWith(suffix)) {
      addBase(ledgerKey.slice(0, ledgerKey.length - suffix.length));
    }
  }
  return bases;
}

function backupLocalEntry(entryPath, txDir, name, ops) {
  const stat = safeLstat(entryPath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const readlink = ops.readlinkSync ?? readlinkSync;
    const rawTarget = readlink(entryPath);
    const restoreTarget = ops.platform === 'win32'
      ? (normalizeLinkTarget(rawTarget, entryPath, { platform: ops.platform }) ?? rawTarget)
      : rawTarget;
    return { kind: 'symlink', path: entryPath, rawTarget, restoreTarget };
  }
  const backupPath = join(txDir, name);
  if (stat.isDirectory()) {
    ops.copyTree(entryPath, backupPath);
    return { kind: 'dir', path: entryPath, backupPath };
  }
  copyFileSync(entryPath, backupPath);
  return { kind: 'file', path: entryPath, backupPath };
}

function restoreLocalEntry(backup, ops) {
  if (!backup) return;
  const current = safeLstat(backup.path);
  if (current) {
    if (current.isSymbolicLink()) ops.removeLink(backup.path, ops);
    else ops.removeEntry(backup.path, ops);
  }
  mkdirSync(dirname(backup.path), { recursive: true, mode: 0o755 });
  if (backup.kind === 'symlink') {
    const raw = backup.restoreTarget ?? backup.rawTarget;
    const linkTarget = ops.platform === 'win32'
      ? (normalizeLinkTarget(raw, backup.path, { platform: ops.platform }) ?? raw)
      : raw;
    ops.createLink(linkTarget, backup.path, ops);
  } else if (backup.kind === 'dir') {
    ops.copyTree(backup.backupPath, backup.path);
  } else if (backup.kind === 'file') {
    copyFileSync(backup.backupPath, backup.path);
  }
}

function formatMoveHuman(payload, { dryRun }) {
  const arrow = payload.direction === 'project-to-global'
    ? `project "${payload.project}" → global`
    : `global → project "${payload.project}"`;
  const lines = [];

  if (payload.failed.length === 0) {
    lines.push(dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would move ${payload.moved.length} skill(s) (${arrow}):`)}`
      : `${icon.ok()} ${style.green(`Moved ${payload.moved.length} skill(s) (${arrow}):`)}`);
  } else if (payload.moved.length > 0) {
    lines.push(`${icon.warn()} ${style.yellow(`Partially moved (${payload.moved.length} succeeded, ${payload.failed.length} failed) (${arrow}):`)}`);
  } else {
    lines.push(`${icon.err()} ${style.boldRed(`Move failed (${payload.failed.length} failed) (${arrow}):`)}`);
  }

  for (const m of payload.moved) {
    lines.push(`  ${icon.bullet()} ${style.white(m.id)}: ${style.path(m.from_repo_rel)} ${icon.arrow()} ${style.path(m.to_repo_rel)}`);
    if (m.upstream_migrated) {
      lines.push(`    ${style.dim('upstreams.json:')} ${formatActionTag('update')} ${style.dim('migrated upstream tracking')}`);
    }
    if (m.env_migrated.length > 0) {
      for (const env of m.env_migrated) {
        lines.push(`    ${style.dim('env-profiles.json:')} ${style.white(env.profile)} ${style.dim(`(${env.action}: ${env.from_scope} → ${env.to_scope})`)}`);
      }
    }
    if (m.unlinked_targets.length > 0) {
      lines.push(`    ${style.dim('cleaned source:')} ${m.unlinked_targets.map(p => style.path(p)).join(', ')}`);
    }
    if (m.projected_paths.length > 0) {
      lines.push(`    ${style.dim('projected target:')} ${m.projected_paths.map(p => style.path(p)).join(', ')}`);
    }
  }

  if (payload.failed.length > 0) {
    lines.push('', section('Failed:'));
    for (const f of payload.failed) {
      lines.push(`  ${icon.err()} ${style.white(f.id)} ${style.dim(`[${f.code}]`)}: ${f.reason}`);
      if (f.fix) lines.push(`    ${style.dim(`Fix: ${f.fix}`)}`);
    }
  }

  if (payload.warnings.length > 0) {
    lines.push('', section('Warnings:'));
    for (const w of payload.warnings) {
      lines.push(`  ${icon.warn()} ${style.yellow(w)}`);
    }
  }

  if (payload.next_actions.length > 0) {
    lines.push('', callout('Next steps', payload.next_actions.map(a => (
      `${style.cmd(a.command)} ${style.dim(`— ${a.reason}`)}`
    )), payload.failed.length > 0 ? 'warn' : 'info'));
  }

  return lines.join('\n');
}

function buildMoveResult(payload, isJson, exitCode) {
  const text = isJson
    ? JSON.stringify(payload, null, 2)
    : formatMoveHuman(payload, { dryRun: payload.dry_run });
  return { text, exitCode, ...payload };
}

function buildProjectPickerItems(availableProjects, repoByName, bindings) {
  return availableProjects.map(name => {
    const boundDir = bindings[name];
    const skillCount = repoByName.get(name)?.skills?.length ?? 0;
    const skillLabel = `${skillCount} skill${skillCount === 1 ? '' : 's'}`;
    return {
      value: name,
      label: name,
      badge: boundDir ? `${skillLabel} · bound` : `${skillLabel} · repo-only`,
      badgeTone: boundDir ? 'ok' : 'warn',
      description: boundDir ? `Bound to ${boundDir}` : `Repo-only project (projects/${name}/skills/)`,
      searchTerms: [name, boundDir || 'repo-only'],
    };
  });
}

function buildSkillPickerItems(sourceSkills, upstreams, targetSkillIds, projectName, toGlobal) {
  return sourceSkills.map(s => {
    const upKey = toGlobal ? `project/${projectName}/${s.id}` : s.id;
    const upMeta = upstreams.skills?.[upKey] ?? null;
    const desc = readShortSkillDescription(s.path);
    const existsInTarget = targetSkillIds.has(s.id);
    const descParts = [
      desc || null,
      upMeta?.source ? `[upstream: ${stripControlChars(upMeta.source)}]` : null,
    ].filter(Boolean);
    return {
      value: s.id,
      label: s.id,
      badge: existsInTarget ? '[exists in target]' : (upMeta?.source ? `[upstream: ${stripControlChars(upMeta.source)}]` : ''),
      badgeTone: existsInTarget ? 'warn' : 'muted',
      description: descParts.join(' · ') || (toGlobal ? `Project skill in ${projectName}` : 'Global skill'),
      searchTerms: [s.id, desc, upMeta?.source ?? ''],
    };
  });
}

function buildPreviewLines(foundIds, projectName, toGlobal, repoPath, upstreams) {
  const fromScope = toGlobal ? `project/${projectName}` : 'global';
  const toScope = toGlobal ? 'global' : `project/${projectName}`;
  const plannedSkills = new Set();
  const lines = [];
  for (const id of foundIds) {
    const fromRel = toGlobal ? `projects/${projectName}/skills/${id}` : `skills/${id}`;
    const toRel = toGlobal ? `skills/${id}` : `projects/${projectName}/skills/${id}`;
    lines.push(`${id}: ${fromRel} → ${toRel}`);
    const upKey = toGlobal ? `project/${projectName}/${id}` : id;
    if (Object.hasOwn(upstreams.skills ?? {}, upKey)) {
      lines.push(`  upstream: ${upKey} → ${toGlobal ? id : `project/${projectName}/${id}`}`);
    }
    const envPlan = planSkillEnvMigration(repoPath, id, { fromScope, toScope, excludeSkills: plannedSkills });
    for (const env of envPlan.entries) {
      lines.push(`  env: ${env.profile} (${env.action}: ${env.from_scope} → ${env.to_scope})`);
    }
    plannedSkills.add(id);
  }
  return lines;
}

function inspectPreHarvestProjectState(cfg, projectName, foundIds, ledger) {
  const reports = inspectProjects(cfg.repoPath, cfg, ledger);
  const report = reports.find(r => r.name === projectName);
  const bySkill = new Map();
  if (!report || report.missingInRepo || report.missingLocalDir) return bySkill;
  const hasSymlinkEscape = report.items.some(i => i.kind === 'project-skills-dir' && i.status === 'symlink-escape');
  for (const id of foundIds) {
    const items = report.items.filter(i => i.kind === 'project-skill' && i.id === id);
    bySkill.set(id, { items, hasSymlinkEscape });
  }
  return bySkill;
}

/**
 * Bidirectionally move managed skill(s) between global `<repo>/skills/` and `<repo>/projects/<project>/skills/`
 * while migrating upstreams.json, env-profiles.json, local projections, and v2-applied.json atomically per skill.
 */
export async function runProjectMove(rest = [], cfg, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.overwrite || opts.force);
  const noApply = Boolean(opts.noApply);
  const toGlobal = Boolean(opts.toGlobal);
  const yes = Boolean(opts.yes);
  const isJson = Boolean(opts.json);
  const direction = toGlobal ? 'project-to-global' : 'global-to-project';

  if (cfg.syncMode === 'read-only' && !dryRun) {
    throw new AgearError(
      'Cannot move skills while this machine is in read-only sync mode. Switch to read-write with `agear config set syncMode read-write` first.',
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'READ_ONLY_MODE',
        syncMode: 'read-only',
        nextActions: [
          { command: 'agear config set syncMode read-write', reason: 'Switch to read-write mode before moving skills' },
        ],
      },
    );
  }

  if (mergeInProgress(cfg.repoPath)) {
    throw new AgearError(
      'Cannot move skills while a Git merge is in progress. Finish resolving conflicts with `agear resolve` or abort with `agear sync --abort`.',
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'MERGE_IN_PROGRESS',
        nextActions: [
          { command: 'agear resolve', reason: 'Resolve pending Git merge conflicts' },
          { command: 'agear sync --abort', reason: 'Abort the in-progress merge' },
        ],
      },
    );
  }

  const repoProjects = discoverRepoProjects(cfg.repoPath);
  const repoByName = new Map(repoProjects.map(p => [p.name, p]));
  const bindings = cfg.projects ?? {};
  const availableProjects = [...new Set([...repoProjects.map(p => p.name), ...Object.keys(bindings)])].sort();
  const globalSkills = discoverRepoSkills(cfg.repoPath);
  const upstreamsInitial = loadUpstreams(cfg.repoPath);

  const isInteractive = !isJson && (opts.tuiIO ? Boolean(opts.tuiIO.interactive) : Boolean(opts.interactive));
  const io = isInteractive ? (opts.tuiIO ?? createTuiIO()) : null;

  let projectName = rest[0] ? String(rest[0]).trim() : null;
  let requestedIds = rest.slice(1).map(s => String(s ?? '').trim()).filter(Boolean);
  let missingIds = [];
  let sourceSkills = [];
  let sourceSkillIds = [];
  let targetSkillIds = new Set();
  let usedTui = false;

  try {
    if (!projectName) {
      if (availableProjects.length === 0) {
        throw new AgearError(
          'No projects found in the sync repo or local bindings. Run `agear project add <dir>` first.',
          {
            exitCode: EXIT_CODES.ACTION_REQUIRED,
            code: 'NO_PROJECTS_FOUND',
            details: { available_projects: [] },
            nextActions: [
              { command: 'agear project add <dir>', reason: 'Declare a project first' },
            ],
          },
        );
      }
      if (!isInteractive) {
        throw new AgearError(
          `Missing required <project> argument. Available projects: ${availableProjects.join(', ')}`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'MISSING_ARGUMENT',
            details: {
              missing: 'project',
              direction,
              available_projects: availableProjects,
              available_skills: toGlobal ? [] : globalSkills.map(s => s.id),
            },
          },
        );
      }
      usedTui = true;
      const projPick = await selectMenu({
        headerLines: [
          `  ${style.bold(toGlobal ? 'Move skill(s): Project → Global' : 'Move skill(s): Global → Project')}`,
          `  ${style.dim('Select a project (press / to search):')}`,
        ],
        items: buildProjectPickerItems(availableProjects, repoByName, bindings),
        searchable: true,
        footerHint: '↑/↓ Move · Enter Select · / Search · Esc Cancel',
        io,
      });
      if (projPick.type !== 'select') {
        return { text: 'Cancelled.', exitCode: EXIT_CODES.OK, cancelled: true };
      }
      projectName = projPick.value;
    }

    if (!availableProjects.includes(projectName)) {
      const suggestions = suggestClosestIds(projectName, availableProjects);
      throw new AgearError(
        formatNotFoundWithSuggestions({
          kind: 'project',
          unknown: projectName,
          candidates: availableProjects,
          suggestions,
        }),
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'PROJECT_NOT_FOUND',
          details: {
            unknown: projectName,
            suggestions,
            available: availableProjects,
          },
        },
      );
    }

    const projectSkills = repoByName.get(projectName)?.skills ?? [];
    sourceSkills = toGlobal ? projectSkills : globalSkills;
    sourceSkillIds = sourceSkills.map(s => s.id);
    targetSkillIds = new Set((toGlobal ? globalSkills : projectSkills).map(s => s.id));

    if (!requestedIds.length) {
      if (!isInteractive) {
        throw new AgearError(
          `Missing required <skill-id...> argument. Available skills: ${sourceSkillIds.join(', ') || '(none)'}`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'MISSING_ARGUMENT',
            details: {
              missing: 'skill',
              direction,
              project: projectName,
              available_projects: availableProjects,
              available_skills: sourceSkillIds,
            },
          },
        );
      }
      if (!sourceSkills.length) {
        throw new AgearError(
          formatNotFoundWithSuggestions({
            kind: 'skill',
            unknown: '(none)',
            candidates: [],
            scopeLabel: toGlobal ? `project "${projectName}"` : 'global skills',
            suggestions: [],
          }),
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'SKILL_NOT_FOUND',
            details: { unknown: null, suggestions: [], available: [] },
          },
        );
      }
      usedTui = true;
      const skillPick = await selectMenu({
        headerLines: [
          `  ${style.bold(toGlobal ? `Move skill(s): project "${projectName}" → global` : `Move skill(s): global → project "${projectName}"`)}`,
          `  ${style.dim('Space to multi-select, / to search, Enter to continue:')}`,
        ],
        items: buildSkillPickerItems(sourceSkills, upstreamsInitial, targetSkillIds, projectName, toGlobal),
        searchable: true,
        multiMark: true,
        markBadge: 'move',
        markedHint: 'marked to move',
        submitMarkedLabel: n => `Enter Move ${n} marked`,
        submitCurrentLabel: 'Enter Move current',
        io,
      });
      if (skillPick.type === 'submit-marked') {
        requestedIds = skillPick.values;
      } else if (skillPick.type === 'select') {
        requestedIds = [skillPick.value];
      } else {
        return { text: 'Cancelled.', exitCode: EXIT_CODES.OK, cancelled: true };
      }
    }

    const dedupedIds = [...new Set(requestedIds)];
    const sourceIdSet = new Set(sourceSkillIds);
    const foundIds = dedupedIds.filter(id => sourceIdSet.has(id));
    missingIds = dedupedIds.filter(id => !sourceIdSet.has(id));

    if (foundIds.length === 0) {
      const firstUnknown = missingIds[0];
      const suggestions = suggestClosestIds(firstUnknown, sourceSkillIds);
      throw new AgearError(
        formatNotFoundWithSuggestions({
          kind: 'skill',
          unknown: firstUnknown,
          candidates: sourceSkillIds,
          scopeLabel: toGlobal ? `project "${projectName}"` : 'global skills',
          suggestions,
        }),
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'SKILL_NOT_FOUND',
          details: {
            unknown: missingIds.length === 1 ? firstUnknown : missingIds,
            suggestions,
            available: sourceSkillIds,
            project: projectName,
            direction,
          },
        },
      );
    }

    if (isInteractive && !yes && !dryRun) {
      const previewLines = buildPreviewLines(foundIds, projectName, toGlobal, cfg.repoPath, upstreamsInitial);
      const willDo = [
        toGlobal
          ? `Move ${foundIds.length} skill(s) from projects/${projectName}/skills/ to skills/`
          : `Move ${foundIds.length} skill(s) from skills/ to projects/${projectName}/skills/`,
        'Migrate matching upstreams.json and env-profiles.json entries losslessly',
        noApply ? 'Skip target projection (--no-apply)' : 'Clean source projections and project destination targets',
      ];
      if (foundIds.some(id => targetSkillIds.has(id)) && force) {
        willDo.push('Overwrite existing skill(s) at destination (--force)');
      }
      usedTui = true;
      const confirmed = await confirmAction({
        title: toGlobal
          ? `Move ${foundIds.length} skill(s) from "${projectName}" to global?`
          : `Move ${foundIds.length} skill(s) from global to "${projectName}"?`,
        willDo,
        willNotTouch: [
          '~/.config/agear/secrets.env (local secret values remain intact)',
          'Remote Git repository until you run `agear sync`',
        ],
        ...(missingIds.length > 0
          ? { notices: [`Skipping ${missingIds.length} unknown skill(s) (will report as failed): ${missingIds.join(', ')}`] }
          : {}),
        previewText: previewLines.join('\n'),
        confirmLabel: `Move ${foundIds.length} skill(s)`,
        defaultConfirm: true,
        io,
      });
      if (!confirmed) {
        return { text: 'Cancelled.', exitCode: EXIT_CODES.OK, cancelled: true };
      }
    }

    requestedIds = foundIds;
  } finally {
    if (io) {
      io.exitRaw?.();
      if (usedTui) io.clear?.();
    }
  }

  const foundIds = requestedIds;
  const ops = resolveLinkOps({ platform: opts.platform ?? process.platform, ...(opts.linkOps ?? {}) });
  const readlink = ops.readlinkSync ?? readlinkSync;
  const projectDir = cfg.projects?.[projectName] ?? null;
  const projectBound = Boolean(projectDir);
  const projectDirExists = Boolean(projectDir && existsSync(projectDir));
  const warnings = [];
  const moved = [];
  const failed = [];

  for (const miss of missingIds) {
    const sug = suggestClosestIds(miss, sourceSkillIds);
    failed.push({
      id: miss,
      code: 'SKILL_NOT_FOUND',
      reason: formatNotFoundWithSuggestions({
        kind: 'skill',
        unknown: miss,
        candidates: sourceSkillIds,
        scopeLabel: toGlobal ? `project "${projectName}"` : 'global skills',
        suggestions: sug,
      }),
      fix: sug.length ? `Try one of: ${sug.join(', ')}` : 'Check available skills with `agear list`.',
    });
  }

  if (projectBound && !projectDirExists) {
    warnings.push(`Bound project directory does not exist on this machine: ${projectDir}`);
  }

  const fromScope = toGlobal ? `project/${projectName}` : 'global';
  const toScope = toGlobal ? 'global' : `project/${projectName}`;
  const targetGroups = groupSkillTargets(cfg.skillTargets, { platform: ops.platform });
  const ledgerSnapshot = loadApplied();
  const projectStateBySkill = toGlobal && projectDirExists
    ? inspectPreHarvestProjectState(cfg, projectName, foundIds, ledgerSnapshot)
    : new Map();

  // Pre-scan secrets for all consistent local-modified project skills before mutating any skill.
  if (toGlobal && projectDirExists) {
    const preFindings = [];
    for (const id of foundIds) {
      const state = projectStateBySkill.get(id);
      if (!state || state.hasSymlinkEscape) continue;
      const modified = state.items.filter(i => i.status === 'local-modified');
      if (!modified.length) continue;
      const distinct = new Set(modified.map(i => i.localHash));
      if (distinct.size > 1) continue;
      const lead = modified[0];
      if (!safeLstat(join(lead.destPath, 'SKILL.md'))?.isFile()) continue;
      preFindings.push(...scanDirectoryTreeForSecrets(lead.destPath, `projects/${projectName}/skills/${id}`, cfg.repoPath));
    }
    if (preFindings.length > 0) {
      throw createSecretBlockError(preFindings, { repoDir: cfg.repoPath });
    }
  }

  const cfgWithProj = { ...cfg, __moveProject: projectName };
  const dryRunMovedSkills = new Set();

  for (const id of foundIds) {
    const fromRepoRel = toGlobal ? `projects/${projectName}/skills/${id}` : `skills/${id}`;
    const toRepoRel = toGlobal ? `skills/${id}` : `projects/${projectName}/skills/${id}`;
    const srcRepoDir = join(cfg.repoPath, ...(toGlobal ? ['projects', projectName, 'skills', id] : ['skills', id]));
    const dstRepoDir = join(cfg.repoPath, ...(toGlobal ? ['skills', id] : ['projects', projectName, 'skills', id]));
    const projectSkillsDir = join(cfg.repoPath, 'projects', projectName, 'skills');
    const gitkeepPath = join(projectSkillsDir, '.gitkeep');

    const ledger = loadApplied();
    const normalizedGlobalLedger = normalizeSkillLedger(ledger.skills, targetGroups[0]?.target ?? cfg.skillTargets[0]);
    const prevProjLedger = ledger.projects?.[projectName] ?? { skills: {}, ompExtensions: {}, files: {} };
    const prevProjSkills = prevProjLedger.skills ?? {};
    const dstExists = Boolean(safeLstat(dstRepoDir));

    if (dstExists && !force) {
      failed.push({
        id,
        code: 'DESTINATION_EXISTS',
        reason: `Destination already exists in repo: ${toRepoRel}`,
        fix: `Pass --force to overwrite ${toRepoRel}, or rename/remove the existing destination skill first.`,
      });
      continue;
    }

    const srcRepoReal = safeRealpath(srcRepoDir);
    const srcRepoResolved = resolve(srcRepoDir);
    const preRepoHash = directoryHash(srcRepoReal ?? srcRepoDir);

    // Pre-inspect source & destination local entries BEFORE any move.
    let localModifiedLead = null;
    const preGlobalEntries = [];
    for (const group of targetGroups) {
      const targetBase = group.target;
      const memberTargets = [targetBase, ...group.aliases.filter(t => t !== targetBase)];
      const recordedEntries = memberTargets.map(t => normalizedGlobalLedger[t]?.[id]).filter(Boolean);
      const recordedTargets = recordedEntries.map(r => r?.target).filter(t => typeof t === 'string' && t.length > 0);
      const linkPath = join(targetBase, id);
      const stat = safeLstat(linkPath);
      const info = { targetBase, memberTargets, recordedEntries, recordedTargets, linkPath, stat };
      if (stat?.isSymbolicLink()) {
        info.isSymlink = true;
        info.rawTarget = readlink(linkPath);
        info.matchesSrc = linkMatchesTarget(linkPath, [srcRepoReal, srcRepoResolved, ...recordedTargets], { platform: ops.platform, rawTarget: info.rawTarget });
        info.matchesDst = dstExists
          ? linkMatchesTarget(linkPath, [safeRealpath(dstRepoDir), resolve(dstRepoDir), ...recordedTargets], { platform: ops.platform, rawTarget: info.rawTarget })
          : false;
      } else if (stat?.isDirectory()) {
        info.isDir = true;
        info.localHash = directoryHash(linkPath);
      }
      preGlobalEntries.push(info);
    }

    const projTargetBases = projectDirExists
      ? collectProjectTargetBasesForSkill(projectDir, id, cfgWithProj, prevProjSkills, ops)
      : [];
    const preProjEntries = [];
    for (const targetBase of projTargetBases) {
      const relTargetBase = relative(resolve(projectDir), resolve(targetBase)).replace(/\\/gu, '/');
      const symlinkEscaped = hasSymlinkedIntermediateDirLocal(projectDir, relTargetBase);
      const baseStat = safeLstat(targetBase);
      const legacyDirSymlink = Boolean(baseStat?.isSymbolicLink());
      const ledgerKey = `${targetBase}:${id}`;
      const recorded = prevProjSkills[ledgerKey] ?? null;
      const destPath = join(targetBase, id);
      const stat = (!symlinkEscaped && !legacyDirSymlink) ? safeLstat(destPath) : null;
      const info = { targetBase, relTargetBase, symlinkEscaped, legacyDirSymlink, ledgerKey, recorded, destPath, stat };
      if (stat?.isSymbolicLink()) {
        info.isSymlink = true;
        info.rawTarget = readlink(destPath);
        info.matchesSrc = linkMatchesTarget(destPath, [srcRepoReal, srcRepoResolved, recorded?.target], { platform: ops.platform, rawTarget: info.rawTarget });
        info.matchesDst = dstExists
          ? linkMatchesTarget(destPath, [safeRealpath(dstRepoDir), resolve(dstRepoDir), recorded?.target], { platform: ops.platform, rawTarget: info.rawTarget })
          : false;
      } else if (stat?.isDirectory()) {
        info.isDir = true;
        info.localHash = directoryHash(destPath);
      }
      preProjEntries.push(info);
    }

    // Conflict validation per direction
    let conflictFound = null;
    if (!toGlobal) {
      // Check global source conflicts
      for (const group of targetGroups) {
        const items = inspectSkillsForTarget(
          cfg.repoPath,
          group.target,
          normalizedGlobalLedger[group.target] ?? {},
          { platform: ops.platform, repoSkills: [{ id, path: srcRepoReal ?? srcRepoResolved, treeHash: preRepoHash }] },
        );
        const match = items.find(i => i.id === id);
        if (match?.status === 'unmanaged-conflict' && !force) {
          conflictFound = {
            id,
            code: 'LOCAL_CONFLICT',
            reason: `Global target has an unmanaged or locally modified conflict at ${match.linkPath}`,
            fix: `Resolve ${match.linkPath} first, or pass --force to move the repo skill while leaving conflicting local files untouched.`,
          };
          break;
        }
      }
      // Check bound project destination conflicts
      if (!conflictFound && projectDirExists && !noApply) {
        const dstHash = dstExists ? directoryHash(safeRealpath(dstRepoDir) ?? dstRepoDir) : null;
        for (const pe of preProjEntries) {
          if (pe.symlinkEscaped || pe.legacyDirSymlink || !pe.stat) continue;
          if (pe.isSymlink && (pe.matchesSrc || pe.matchesDst)) continue;
          if (pe.isDir) {
            const sameAsSrc = pe.localHash === preRepoHash;
            const sameAsDst = dstHash && pe.localHash === dstHash;
            const unmodifiedManaged = pe.recorded?.hash && pe.localHash === pe.recorded.hash;
            if (sameAsSrc || sameAsDst || unmodifiedManaged) continue;
          }
          if (!force) {
            conflictFound = {
              id,
              code: 'LOCAL_CONFLICT',
              reason: `Project target has an unmanaged or locally modified entry at ${pe.destPath}`,
              fix: `Reconcile ${pe.destPath} first, or pass --force to overwrite it.`,
            };
            break;
          }
        }
      }
    } else {
      // Project -> Global
      if (projectDirExists) {
        const state = projectStateBySkill.get(id);
        if (state?.hasSymlinkEscape && !force) {
          conflictFound = {
            id,
            code: 'LOCAL_CONFLICT',
            reason: `Project "${projectName}" has a symlink-escaped skill directory`,
            fix: 'Fix the symlinked project skill directory before moving.',
          };
        } else if (state) {
          const conflicting = state.items.filter(i => i.status === 'unmanaged-conflict' || i.status === 'symlink-escape');
          if (conflicting.length > 0 && !force) {
            conflictFound = {
              id,
              code: 'LOCAL_CONFLICT',
              reason: `Project target has an unmanaged conflict at ${conflicting[0].destPath}`,
              fix: `Resolve ${conflicting[0].destPath} first, or pass --force to proceed while protecting unmanaged local files.`,
            };
          } else {
            const modified = state.items.filter(i => i.status === 'local-modified');
            if (modified.length > 0) {
              const distinct = new Set(modified.map(i => i.localHash));
              if (distinct.size > 1) {
                conflictFound = {
                  id,
                  code: 'LOCAL_CONFLICT',
                  reason: `Divergent local edits across project skill targets: ${modified.map(i => i.destPath).join(' vs ')}`,
                  fix: 'Reconcile divergent local edits so all project copies match before moving to global.',
                };
              } else {
                const siblingConflict = state.items.find(i => (
                  i.status !== 'local-modified'
                  && i.status !== 'synced'
                  && (i.status === 'unmanaged-conflict' || i.status === 'symlink-escape')
                ));
                if (siblingConflict && !force) {
                  conflictFound = {
                    id,
                    code: 'LOCAL_CONFLICT',
                    reason: `Inconsistent project target state at ${siblingConflict.destPath}`,
                    fix: 'Reconcile the conflicting project copy before moving to global.',
                  };
                } else {
                  const lead = modified[0];
                  if (!safeLstat(join(lead.destPath, 'SKILL.md'))?.isFile()) {
                    conflictFound = {
                      id,
                      code: 'LOCAL_CONFLICT',
                      reason: `Locally modified project skill at ${lead.destPath} is missing a regular SKILL.md file`,
                      fix: 'Restore SKILL.md before moving this skill to global.',
                    };
                  } else {
                    const findings = scanDirectoryTreeForSecrets(lead.destPath, `projects/${projectName}/skills/${id}`, cfg.repoPath);
                    if (findings.length > 0) {
                      throw createSecretBlockError(findings, { repoDir: cfg.repoPath });
                    }
                    localModifiedLead = lead;
                  }
                }
              }
            }
          }
        }
      }
      // Check global destination conflicts
      if (!conflictFound && !noApply) {
        const dstHash = dstExists ? directoryHash(safeRealpath(dstRepoDir) ?? dstRepoDir) : null;
        for (const ge of preGlobalEntries) {
          if (!ge.stat) continue;
          if (ge.isSymlink && (ge.matchesSrc || ge.matchesDst)) continue;
          if (ge.isDir) {
            const sameAsSrc = ge.localHash === preRepoHash || (localModifiedLead && ge.localHash === localModifiedLead.localHash);
            const sameAsDst = dstHash && ge.localHash === dstHash;
            const unmodifiedCopy = ge.recordedEntries.some(r => r?.mode === 'copy' && r.treeHash && ge.localHash === r.treeHash);
            if (sameAsSrc || sameAsDst || unmodifiedCopy) continue;
          }
          if (!force) {
            conflictFound = {
              id,
              code: 'LOCAL_CONFLICT',
              reason: `Global target has an unmanaged or locally modified entry at ${ge.linkPath}`,
              fix: `Reconcile ${ge.linkPath} first, or pass --force to overwrite it.`,
            };
            break;
          }
        }
      }
    }

    if (conflictFound) {
      failed.push(conflictFound);
      continue;
    }

    // Plan upstreams & env migration
    const upstreams = loadUpstreams(cfg.repoPath);
    const fromUpKey = toGlobal ? `project/${projectName}/${id}` : id;
    const toUpKey = toGlobal ? id : `project/${projectName}/${id}`;
    const hasSrcUpstream = Object.hasOwn(upstreams.skills ?? {}, fromUpKey);
    const envPlan = planSkillEnvMigration(cfg.repoPath, id, {
      fromScope,
      toScope,
      excludeSkills: dryRun ? dryRunMovedSkills : undefined,
    });
    const envMigratedPreview = envPlan.entries.map(({ profile, action, from_scope, to_scope, keys }) => ({
      profile,
      action,
      from_scope,
      to_scope,
      keys,
    }));

    if (dryRun) {
      const plannedUnlinked = [];
      const plannedProjected = [];
      if (!toGlobal) {
        for (const ge of preGlobalEntries) {
          if (!ge.stat) continue;
          if (ge.isSymlink && ge.matchesSrc) plannedUnlinked.push(ge.linkPath);
          else if (ge.isDir && ge.recordedEntries.some(r => r?.mode === 'copy' && ((r.treeHash && ge.localHash === r.treeHash) || ge.localHash === preRepoHash))) {
            plannedUnlinked.push(ge.linkPath);
          }
        }
        if (!noApply && projectDirExists) {
          for (const pe of preProjEntries) {
            if (!pe.symlinkEscaped && !pe.legacyDirSymlink) plannedProjected.push(pe.destPath);
          }
        }
      } else {
        for (const pe of preProjEntries) {
          if (pe.symlinkEscaped || pe.legacyDirSymlink || !pe.stat) continue;
          if (pe.isSymlink && pe.matchesSrc) plannedUnlinked.push(pe.destPath);
          else if (pe.isDir && ((pe.localHash === preRepoHash) || (pe.recorded?.hash && pe.localHash === pe.recorded.hash) || (localModifiedLead && pe.localHash === localModifiedLead.localHash))) {
            plannedUnlinked.push(pe.destPath);
          }
        }
        if (!noApply) {
          for (const ge of preGlobalEntries) plannedProjected.push(ge.linkPath);
        }
      }
      dryRunMovedSkills.add(id);
      moved.push({
        id,
        from_repo_rel: fromRepoRel,
        to_repo_rel: toRepoRel,
        upstream_migrated: hasSrcUpstream,
        env_migrated: envMigratedPreview,
        unlinked_targets: plannedUnlinked,
        projected_paths: plannedProjected,
      });
      continue;
    }

    // Real per-skill transaction with full rollback on failure
    const txDir = mkdtempSync(join(tmpdir(), 'agear-move-tx-'));
    const upSnap = snapshotFile(upstreamsFile(cfg.repoPath));
    const fromEnvSnap = snapshotFile(envPlan.fromFile);
    const toEnvSnap = snapshotFile(envPlan.toFile);
    const appliedSnap = snapshotFile(appliedFile());
    const configSnap = snapshotFile(configFile());
    const gitkeepSnap = snapshotFile(gitkeepPath);
    const srcBackupDir = join(txDir, 'src-repo');
    const dstBackupDir = join(txDir, 'dst-repo');
    const localRollbackOps = [];
    let srcHarvested = false;
    let moveAttempted = false;
    let dstMutated = false;

    try {
      ops.copyTree(srcRepoReal ?? srcRepoDir, srcBackupDir);
      if (dstExists) {
        ops.copyTree(safeRealpath(dstRepoDir) ?? dstRepoDir, dstBackupDir);
      }

      // 1. Harvest local-modified edits for project -> global before moving
      let postHarvestHash = preRepoHash;
      if (toGlobal && localModifiedLead) {
        srcHarvested = true;
        copyTreeClean(localModifiedLead.destPath, srcRepoDir, ops);
        postHarvestHash = directoryHash(safeRealpath(srcRepoDir) ?? srcRepoDir);
      }

      // 2. Move repo directory (backup already captured for --force overwrite)
      if (dstExists) {
        dstMutated = true;
        ops.removeEntry(dstRepoDir, ops);
      }
      moveAttempted = true;
      moveDirectorySync(srcRepoDir, dstRepoDir, ops);
      dstMutated = true;

      // 3. Manage .gitkeep
      if (!toGlobal) {
        rmSync(gitkeepPath, { force: true });
      } else {
        ensureRepoProjectSkillsDir(cfg.repoPath, projectName);
      }

      // 4. Migrate upstreams.json
      let upstreamMigrated = false;
      const curUpstreams = loadUpstreams(cfg.repoPath);
      if (Object.hasOwn(curUpstreams.skills ?? {}, fromUpKey)) {
        const meta = curUpstreams.skills[fromUpKey];
        if (!toGlobal) {
          curUpstreams.skills[toUpKey] = { ...meta, project: projectName, skillId: id };
        } else {
          const { project: _p, skillId: _s, ...cleanMeta } = meta && typeof meta === 'object' ? meta : {};
          curUpstreams.skills[toUpKey] = cleanMeta;
        }
        delete curUpstreams.skills[fromUpKey];
        saveUpstreams(cfg.repoPath, curUpstreams);
        upstreamMigrated = true;
      } else if (dstExists && Object.hasOwn(curUpstreams.skills ?? {}, toUpKey)) {
        delete curUpstreams.skills[toUpKey];
        saveUpstreams(cfg.repoPath, curUpstreams);
      }

      // 5. Clean overwritten target env profiles (--force) before migrating source env-profiles.json
      if (dstExists) {
        pruneSkillFromScopeEnvProfiles(cfg.repoPath, id, toScope);
      }
      const envRes = migrateSkillEnvProfiles(cfg.repoPath, id, { fromScope, toScope, dryRun: false });

      // 6. Clean source local projections & source ledger entries; 7. Project destination
      const unlinkedTargets = [];
      const projectedPaths = [];
      const nextLedger = loadApplied();
      const nextGlobalLedger = normalizeSkillLedger(nextLedger.skills, targetGroups[0]?.target ?? cfg.skillTargets[0]);
      const nextProjAll = { ...(nextLedger.projects ?? {}) };
      const curProj = nextProjAll[projectName] ?? { skills: {}, ompExtensions: {}, files: {} };
      const nextProjSkills = { ...(curProj.skills ?? {}) };

      const dstRepoReal = safeRealpath(dstRepoDir) ?? resolve(dstRepoDir);
      const dstRepoHash = directoryHash(dstRepoReal);

      const recordLocalBackup = (entryPath, label) => {
        const bk = backupLocalEntry(entryPath, txDir, label, ops);
        if (bk) {
          localRollbackOps.push(() => restoreLocalEntry(bk, ops));
        } else {
          localRollbackOps.push(() => {
            const st = safeLstat(entryPath);
            if (!st) return;
            if (st.isSymbolicLink()) ops.removeLink(entryPath, ops);
            else ops.removeEntry(entryPath, ops);
          });
        }
      };

      if (!toGlobal) {
        // Global -> Project: unlink global targets
        for (let i = 0; i < preGlobalEntries.length; i += 1) {
          const ge = preGlobalEntries[i];
          if (ge.stat) {
            if (ge.isSymlink && ge.matchesSrc) {
              recordLocalBackup(ge.linkPath, `g-src-${i}`);
              ops.removeLink(ge.linkPath, ops);
              unlinkedTargets.push(ge.linkPath);
            } else if (ge.isDir) {
              const isManagedCopy = ge.recordedEntries.some(r => (
                r?.mode === 'copy'
                && ((r.treeHash && ge.localHash === r.treeHash) || ge.localHash === preRepoHash)
              ));
              if (isManagedCopy) {
                recordLocalBackup(ge.linkPath, `g-src-${i}`);
                ops.removeEntry(ge.linkPath, ops);
                unlinkedTargets.push(ge.linkPath);
              } else {
                warnings.push(`Protected unmanaged global entry (left untouched): ${ge.linkPath} — running \`agear sync\` directly will re-adopt it as a global skill; move, remove, or align this directory first, or run \`agear sync --no-adopt-new\`.`);
              }
            } else {
              warnings.push(`Protected unmanaged global entry (left untouched): ${ge.linkPath} — running \`agear sync\` directly will re-adopt it as a global skill; move, remove, or align this directory first, or run \`agear sync --no-adopt-new\`.`);
            }
          }
          if (nextGlobalLedger[ge.targetBase]) {
            const nextForBase = { ...nextGlobalLedger[ge.targetBase] };
            delete nextForBase[id];
            nextGlobalLedger[ge.targetBase] = nextForBase;
          }
          for (const aliasTarget of ge.memberTargets) {
            if (aliasTarget === ge.targetBase || !nextGlobalLedger[aliasTarget]) continue;
            const nextForAlias = { ...nextGlobalLedger[aliasTarget] };
            delete nextForAlias[id];
            nextGlobalLedger[aliasTarget] = nextForAlias;
          }
        }

        // Remove stale project-scoped ignore entry when moving back into the project
        const staleIgnoreKey = `project/${projectName}/${id}`;
        const freshCfg = loadConfig();
        if ((freshCfg.ignoredSkills ?? []).includes(staleIgnoreKey)) {
          saveConfig({
            ...freshCfg,
            ignoredSkills: (freshCfg.ignoredSkills ?? []).filter(entry => entry !== staleIgnoreKey),
          });
        }

        // Project destination copies into bound project
        if (!noApply && projectDirExists) {
          for (let i = 0; i < preProjEntries.length; i += 1) {
            const pe = preProjEntries[i];
            if (pe.symlinkEscaped) {
              warnings.push(`Skipped symlink-escaped project skill directory: ${pe.targetBase}`);
              continue;
            }
            if (pe.legacyDirSymlink) {
              warnings.push(`Skipped legacy symlinked project skill directory: ${pe.targetBase}`);
              continue;
            }
            recordLocalBackup(pe.destPath, `p-dst-${i}`);
            copyTreeClean(dstRepoReal, pe.destPath, ops);
            nextProjSkills[pe.ledgerKey] = { target: dstRepoReal, hash: dstRepoHash, mode: 'copy' };
            projectedPaths.push(pe.destPath);
          }
        }
      } else {
        // Project -> Global: remove unmodified/harvested project local copies
        const protectedProjectPaths = [];
        for (let i = 0; i < preProjEntries.length; i += 1) {
          const pe = preProjEntries[i];
          if (pe.symlinkEscaped || pe.legacyDirSymlink) continue;
          if (pe.stat) {
            if (pe.isSymlink && pe.matchesSrc) {
              recordLocalBackup(pe.destPath, `p-src-${i}`);
              ops.removeLink(pe.destPath, ops);
              unlinkedTargets.push(pe.destPath);
            } else if (pe.isDir) {
              const isSafeToRemove = pe.localHash === preRepoHash
                || pe.localHash === postHarvestHash
                || Boolean(pe.recorded?.hash && pe.localHash === pe.recorded.hash)
                || Boolean(localModifiedLead && pe.localHash === localModifiedLead.localHash);
              if (isSafeToRemove) {
                recordLocalBackup(pe.destPath, `p-src-${i}`);
                ops.removeEntry(pe.destPath, ops);
                unlinkedTargets.push(pe.destPath);
              } else {
                protectedProjectPaths.push(pe.destPath);
                warnings.push(`Protected unmanaged project entry (left untouched): ${pe.destPath}`);
              }
            } else {
              protectedProjectPaths.push(pe.destPath);
              warnings.push(`Protected unmanaged project entry (left untouched): ${pe.destPath}`);
            }
          }
          delete nextProjSkills[pe.ledgerKey];
        }
        if (protectedProjectPaths.length > 0) {
          const ignoreKey = `project/${projectName}/${id}`;
          const freshCfg = loadConfig();
          if (!(freshCfg.ignoredSkills ?? []).includes(ignoreKey)) {
            saveConfig({
              ...freshCfg,
              ignoredSkills: [...(freshCfg.ignoredSkills ?? []), ignoreKey],
            });
          }
          warnings.push(`Added "${ignoreKey}" to local ignoredSkills so \`agear sync\` will not re-adopt the kept local copy (undo with \`agear unignore ${ignoreKey}\`).`);
        }
        const suffix = `:${id}`;
        for (const ledgerKey of Object.keys(nextProjSkills)) {
          if (ledgerKey.endsWith(suffix)) delete nextProjSkills[ledgerKey];
        }

        // Project destination links into global skill targets
        if (!noApply) {
          for (let i = 0; i < preGlobalEntries.length; i += 1) {
            const ge = preGlobalEntries[i];
            const nextForBase = { ...(nextGlobalLedger[ge.targetBase] ?? {}) };
            const curStat = safeLstat(ge.linkPath);
            recordLocalBackup(ge.linkPath, `g-dst-${i}`);

            let mode = 'link';
            if (!curStat) {
              const proj = projectLinkWithFallback(dstRepoReal, ge.linkPath, ops);
              mode = proj.mode;
            } else if (curStat.isSymbolicLink()) {
              const rawT = readlink(ge.linkPath);
              if (linkMatchesTarget(ge.linkPath, [dstRepoReal, resolve(dstRepoDir)], { platform: ops.platform, rawTarget: rawT })) {
                mode = 'link';
              } else {
                const proj = projectLinkWithFallback(dstRepoReal, ge.linkPath, ops);
                mode = proj.mode;
              }
            } else if (curStat.isDirectory()) {
              const curHash = directoryHash(ge.linkPath);
              if (curHash === dstRepoHash) {
                const adopted = adoptDirectoryAsSymlink(dstRepoReal, ge.linkPath, dstRepoHash, ops);
                mode = adopted.mode;
              } else if (force) {
                ops.removeEntry(ge.linkPath, ops);
                const proj = projectLinkWithFallback(dstRepoReal, ge.linkPath, ops);
                mode = proj.mode;
              } else {
                throw new AgearError(
                  `Global target has an unmanaged conflict at ${ge.linkPath}`,
                  { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'LOCAL_CONFLICT' },
                );
              }
            } else if (force) {
              ops.removeEntry(ge.linkPath, ops);
              const proj = projectLinkWithFallback(dstRepoReal, ge.linkPath, ops);
              mode = proj.mode;
            } else {
              throw new AgearError(
                `Global target has an unmanaged conflict at ${ge.linkPath}`,
                { exitCode: EXIT_CODES.ACTION_REQUIRED, code: 'LOCAL_CONFLICT' },
              );
            }

            nextForBase[id] = mode === 'copy'
              ? { target: dstRepoReal, treeHash: dstRepoHash, mode: 'copy' }
              : { target: dstRepoReal, treeHash: dstRepoHash };
            nextGlobalLedger[ge.targetBase] = nextForBase;
            projectedPaths.push(ge.linkPath);
          }
        }
      }

      nextProjAll[projectName] = {
        skills: nextProjSkills,
        ompExtensions: { ...(curProj.ompExtensions ?? {}) },
        files: { ...(curProj.files ?? {}) },
      };
      saveApplied({ ...nextLedger, skills: nextGlobalLedger, projects: nextProjAll });

      moved.push({
        id,
        from_repo_rel: fromRepoRel,
        to_repo_rel: toRepoRel,
        upstream_migrated: upstreamMigrated,
        env_migrated: envRes.migrated,
        unlinked_targets: unlinkedTargets,
        projected_paths: projectedPaths,
      });
    } catch (err) {
      // Roll back this item completely
      for (let i = localRollbackOps.length - 1; i >= 0; i -= 1) {
        try {
          localRollbackOps[i]();
        } catch {
          // best-effort rollback
        }
      }
      if (dstMutated) {
        try {
          if (safeLstat(dstRepoDir)) ops.removeEntry(dstRepoDir, ops);
          if (dstExists && existsSync(dstBackupDir)) {
            ops.copyTree(dstBackupDir, dstRepoDir);
          }
        } catch {
          // best-effort rollback
        }
      }
      if (srcHarvested || (moveAttempted && !existsSync(srcRepoDir))) {
        try {
          if (safeLstat(srcRepoDir)) ops.removeEntry(srcRepoDir, ops);
          if (existsSync(srcBackupDir)) {
            ops.copyTree(srcBackupDir, srcRepoDir);
          }
        } catch {
          // best-effort rollback
        }
      }
      restoreFileSnapshot(gitkeepSnap);
      restoreFileSnapshot(upSnap);
      restoreFileSnapshot(fromEnvSnap);
      restoreFileSnapshot(toEnvSnap);
      restoreFileSnapshot(appliedSnap);
      restoreFileSnapshot(configSnap);

      if (err instanceof AgearError && err.code === 'SECRET_DETECTED') {
        throw err;
      }
      failed.push({
        id,
        code: err?.code || 'MOVE_FAILED',
        reason: err instanceof Error ? err.message : String(err),
        fix: 'Inspect disk permissions or conflicting entries, then retry.',
      });
    } finally {
      try {
        if (safeLstat(txDir)) ops.removeEntry(txDir, ops);
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  let ok;
  let code;
  let status;
  let exitCode;
  if (failed.length === 0) {
    ok = true;
    code = 'OK';
    status = dryRun ? 'dry-run' : 'moved';
    exitCode = EXIT_CODES.OK;
  } else if (moved.length > 0) {
    ok = false;
    code = 'PARTIAL_MOVE';
    status = 'partial';
    exitCode = EXIT_CODES.ACTION_REQUIRED;
  } else {
    ok = false;
    code = failed[0].code;
    status = 'failed';
    exitCode = ACTION_REQUIRED_CODES.has(code) ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.ERROR;
  }

  const nextActions = [];
  const buildRetryFlags = ({ includeForce = false } = {}) => [
    toGlobal ? '--to-global' : null,
    (includeForce || force) ? '--force' : null,
    noApply ? '--no-apply' : null,
  ].filter(Boolean).join(' ');
  if (dryRun) {
    if (moved.length > 0) {
      const cmdFlags = buildRetryFlags();
      nextActions.push({
        command: `agear project move ${projectName} ${moved.map(m => m.id).join(' ')}${cmdFlags ? ` ${cmdFlags}` : ''}`,
        reason: 'Execute this move without --dry-run',
      });
    }
  } else if (moved.length > 0) {
    if (!toGlobal && !projectBound) {
      nextActions.push({
        command: `agear project bind ${projectName} <local-dir>`,
        reason: `Bind "${projectName}" locally to project its moved skills`,
      });
    } else if (noApply) {
      nextActions.push({
        command: 'agear apply',
        reason: 'Project moved skill(s) to destination targets',
      });
    }
    nextActions.push({
      command: 'agear sync',
      reason: 'Commit and push the migrated skill(s)',
    });
  }
  const forceRetryIds = failed
    .filter(f => f.code === 'DESTINATION_EXISTS' || f.code === 'LOCAL_CONFLICT')
    .map(f => f.id);
  if (forceRetryIds.length > 0) {
    const retryFlags = buildRetryFlags({ includeForce: true });
    nextActions.push({
      command: `agear project move ${projectName} ${forceRetryIds.join(' ')} ${retryFlags}`,
      reason: 'Retry conflicting or existing skill(s) with --force',
    });
  }

  const payload = jsonEnvelope(
    {
      status,
      dry_run: dryRun,
      direction,
      project: projectName,
      project_bound: projectBound,
      project_dir: projectDir,
      moved,
      failed,
    },
    { ok, code, warnings, nextActions },
  );
  if (!payload.warnings) payload.warnings = [];
  if (!payload.next_actions) payload.next_actions = [];

  return buildMoveResult(payload, isJson, exitCode);
}
