import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { runApply } from '../commands/apply.mjs';
import { runProject } from '../commands/project.mjs';
import {
  isSkillIgnored,
  loadApplied,
  loadConfig,
  normalizeProjectSkillTargetRel,
  resolvePathArg,
  saveApplied,
} from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { isValidProjectName } from '../core/safety.mjs';
import { formatInlineOrBulletList, formatSampleList, icon, style } from '../core/ui.mjs';
import {
  applyProjects,
  auditBoundProjects,
  auditProjectSkillsInDir,
  discoverRepoProjects,
  effectiveProjectSkillTargetRels,
  inferProjectFromPath,
  knownProjectSkillTargets,
} from '../hosts/projects.mjs';
import { runSkillBrowser } from './browser.mjs';
import {
  confirmAction,
  multiSelect,
  outputViewer,
  selectMenu,
  textPrompt,
} from './terminal.mjs';
import { t } from './theme.mjs';

/**
 * Interactive multi-select + optional custom relative subdirectory picker for a project.
 */
export async function selectProjectSkillDirs({
  projectName,
  localDir,
  globalSkillTargets = [],
  currentConfiguredRels = null,
  io,
}) {
  const presets = knownProjectSkillTargets(localDir, globalSkillTargets);
  const autoEffective = effectiveProjectSkillTargetRels(localDir, globalSkillTargets, null).rels;
  const activeSet = new Set(Array.isArray(currentConfiguredRels) && currentConfiguredRels.length ? currentConfiguredRels : []);
  const existingCustom = [...activeSet].filter(rel => !presets.some(p => p.rel === rel));

  const items = [
    ...presets.map(p => {
      const checked = activeSet.size > 0
        ? activeSet.has(p.rel)
        : (autoEffective.includes(p.rel) || p.detected || p.hasSkills);
      const tag = p.hasSkills ? 'has skills' : p.detected ? 'detected' : 'not found';
      return {
        value: p.rel,
        label: `${p.alias} (${p.rel})`,
        hint: `${p.tools} · ${tag}`,
        checked,
      };
    }),
    ...existingCustom.map(rel => ({
      value: rel,
      label: `custom (${rel})`,
      hint: 'configured',
      checked: true,
    })),
    {
      value: '__custom__',
      label: 'Add custom relative skill folder(s)...',
      hint: 'e.g. docs/ai-skills, .windsurf/skills',
      checked: false,
    },
  ];

  const pick = await multiSelect({
    title: `Skill Subdirectories for "${projectName}"`,
    subtitle: `Select folder(s) inside ${localDir} to scan and project skills (Space to toggle, Enter to confirm).`,
    items,
    minSelected: 1,
    io,
  });
  if (pick.cancelled) return { cancelled: true, rels: [] };

  let rels = pick.values.filter(v => v !== '__custom__');
  if (pick.values.includes('__custom__')) {
    const customPrompt = await textPrompt({
      title: `Custom Skill Subdirectories for "${projectName}"`,
      subtitle: `Enter comma-separated path(s) relative to ${localDir} (must remain inside project root).`,
      promptLabel: 'Relative folder(s):',
      placeholder: 'docs/ai-skills, .windsurf/skills',
      allowEmpty: rels.length > 0,
      validate: val => {
        if (!val && rels.length > 0) return null;
        const parts = val.split(',').map(s => s.trim()).filter(Boolean);
        if (!parts.length) return 'Enter at least one relative directory path.';
        for (const part of parts) {
          normalizeProjectSkillTargetRel(part, localDir);
        }
        return null;
      },
      io,
    });
    if (customPrompt.cancelled) return { cancelled: true, rels: [] };
    if (customPrompt.value) {
      const extras = customPrompt.value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => normalizeProjectSkillTargetRel(s, localDir));
      rels = [...new Set([...rels, ...extras])];
    }
  }

  if (!rels.length) return { cancelled: true, rels: [] };
  return { cancelled: false, rels };
}

function buildImportPreviewLines({ resolvedDir, projectName, rels, scanAll, repoSkillIds }) {
  const toImport = scanAll.untrackedSkills.filter(s => !repoSkillIds.has(s.id) && !s.conflictingSources);
  const alreadyTracked = scanAll.untrackedSkills.filter(s => repoSkillIds.has(s.id) && !s.conflictingSources);
  const conflicting = scanAll.untrackedSkills.filter(s => s.conflictingSources);

  const lines = [
    `Project name: ${projectName}`,
    `Local root:   ${resolvedDir}`,
    `Skill dirs:   ${rels.join(', ')}`,
    '',
    ...(toImport.length
      ? formatInlineOrBulletList(
          `Skills to import (${toImport.length}):`,
          toImport,
          { width: null, limit: 8, inlineMax: 1, formatItem: s => `${s.id} [${s.relDirs.join(', ')}]` },
        )
      : ['Skills to import: none (future skills placed here will be detected automatically)']),
  ];
  if (alreadyTracked.length) {
    lines.push(...formatInlineOrBulletList(
      `Already in repo (${alreadyTracked.length}):`,
      alreadyTracked,
      { width: null, limit: 8, inlineMax: 1, formatItem: s => s.id },
    ));
  }
  if (conflicting.length) {
    lines.push(...formatInlineOrBulletList(
      `Conflicting across local dirs (skipped, ${conflicting.length}):`,
      conflicting,
      { width: null, limit: 8, inlineMax: 1, formatItem: c => `${c.id} (${c.relDirs.join(' vs ')})` },
    ));
  }
  if (scanAll.invalidEntries.length) {
    lines.push(...formatInlineOrBulletList(
      `Ignored messy entries (${scanAll.invalidEntries.length}):`,
      scanAll.invalidEntries,
      { width: null, limit: 8, inlineMax: 1, formatItem: e => `${e.name} (${e.reason})` },
    ));
  }
  return { lines, toImport, conflicting };
}

/**
 * One-path project declaration: paste a path (project root, a skill dir inside it, or one skill folder),
 * review a single preview (inferred name, root, skill dirs, skills to import), press Enter to confirm.
 * Renaming and skill-dir editing stay in the project detail menu.
 */
export async function runAddProjectFlow({ io }) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }

  let inferred = null;
  const dirPrompt = await textPrompt({
    title: 'Add a Local Project',
    subtitle: 'Paste a project folder, a skill folder inside it (e.g. .claude/skills), or a single skill folder.',
    promptLabel: 'Path:',
    placeholder: '~/workspace/my-app',
    allowEmpty: false,
    validate: val => {
      const resolved = resolvePathArg(val);
      if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
        return `Directory does not exist: ${resolved}`;
      }
      inferred = inferProjectFromPath(resolved, cfg);
      return null;
    },
    io,
  });
  if (dirPrompt.cancelled || !inferred) return { added: false, cancelled: true, quit: false };

  const projectName = inferred.name;
  const resolvedDir = inferred.root;
  const repoProj = discoverRepoProjects(cfg.repoPath).find(p => p.name === projectName);
  const repoSkillIds = new Set((repoProj?.skills ?? []).map(s => s.id));
  const scanAll = auditProjectSkillsInDir(resolvedDir, inferred.rels.map(rel => join(resolvedDir, rel)), new Set());
  scanAll.untrackedSkills = scanAll.untrackedSkills.filter(s => !isSkillIgnored(cfg.ignoredSkills, { id: s.id, project: projectName }));
  const { lines: previewLines, toImport } = buildImportPreviewLines({
    resolvedDir,
    projectName,
    rels: inferred.rels,
    scanAll,
    repoSkillIds,
  });
  if (inferred.kind !== 'root') {
    previewLines.splice(2, 0, `Inferred from: ${inferred.kind === 'skill' ? 'skill' : 'skill dir'} ${inferred.inputPath}`);
  }
  if (inferred.boundName) {
    previewLines.splice(1, 0, `Already bound on this machine${inferred.addedRel ? ` — adds skill dir ${inferred.addedRel}` : ''}`);
  }

  const ok = await confirmAction({
    title: inferred.boundName ? `Update Project "${projectName}"` : `Add Project "${projectName}"`,
    willDo: [
      inferred.boundName ? `Keep binding "${projectName}" → ${resolvedDir}` : `Bind "${projectName}" → ${resolvedDir} in local config`,
      `Skill dirs: ${inferred.rels.join(', ')}`,
      toImport.length > 0
        ? `Import ${toImport.length} skill(s) into <repo>/projects/${projectName}/skills/ and mirror copies`
        : `Track <repo>/projects/${projectName}/skills/ (new skills are adopted by sync automatically)`,
    ],
    willNotTouch: [
      'Project files outside the skill dirs',
      'Remote Git repository until you run `agear sync`',
    ],
    previewText: previewLines.join('\n'),
    confirmLabel: inferred.boundName ? 'Update project' : 'Add project',
    cancelLabel: 'Cancel (rename or edit skill dirs later from the project menu)',
    defaultConfirm: true,
    io,
  });
  if (!ok) return { added: false, cancelled: true, quit: false };

  const res = await runProject(['add', inferred.inputPath]);
  const viewer = await outputViewer({
    title: `Project Configured: ${res.name}`,
    content: res.text,
    tone: res.findings?.length ? 'warn' : 'ok',
    io,
  });
  return {
    added: true,
    cancelled: false,
    quit: viewer.action === 'quit',
    name: res.name,
    localDir: res.localDir,
    importedCount: res.imported.length,
  };
}

async function runProjectDetailMenu({ name, io, envOpts }) {
  while (true) {
    const cfg = loadConfig();
    const localDir = cfg.projects?.[name];
    if (!localDir) return { quit: false };

    const repoProj = discoverRepoProjects(cfg.repoPath).find(p => p.name === name);
    const audit = auditBoundProjects(cfg.repoPath, cfg).byProject[name];
    const effective = effectiveProjectSkillTargetRels(
      localDir,
      cfg.skillTargets,
      cfg.projectSkillTargets?.[name] ?? null,
    );
    const untracked = audit?.untrackedSkills ?? [];
    const invalid = audit?.invalidEntries ?? [];
    const skillCount = repoProj?.skills?.length ?? 0;

    const headerLines = [
      `  ${t.heading(`Project "${name}"`)}`,
      `  ${t.muted('Directory')}   ${t.muted(localDir)}${audit?.missingLocalDir ? `  ${t.err('missing')}` : ''}`,
      `  ${t.muted('Skill dirs')}  ${effective.rels.join(', ')}  ${t.muted(`(${effective.mode})`)}`,
      `  ${t.muted('Tracked')}     ${skillCount} skill(s)${untracked.length ? `  ${t.muted('·')}  ${t.warn(`${untracked.length} untracked`)}` : ''}${invalid.length ? `  ${t.muted('·')}  ${t.warn(`${invalid.length} messy`)}` : ''}`,
    ];

    const items = [
      ...(untracked.length > 0 ? [{
        value: 'import-untracked',
        label: `Import ${untracked.length} untracked local skill(s)`,
        badge: `${untracked.length} new`,
        badgeTone: 'warn',
        mode: 'confirm',
        description: `Copy ${formatSampleList(untracked, 4, s => s.id)} into <repo>/projects/${name}/skills/ and mirror copies.`,
        safetyNote: 'Previews valid/skipped entries and asks confirmation before copying.',
      }] : []),
      {
        value: 'configure-dirs',
        label: 'Configure skill subdirectories',
        badge: effective.rels.join(', '),
        badgeTone: 'muted',
        mode: 'confirm',
        description: 'Choose presets (agents, claude, opencode, cursor, cline, copilot, roo, codebuddy) or add custom in-project relative folders.',
        safetyNote: 'Asks confirmation before saving config and projecting skills.',
      },
      {
        value: 'rename',
        label: 'Rename project',
        mode: 'confirm',
        description: `Rename "${name}" in the sync repo (<repo>/projects/${name}) and on this machine.`,
        safetyNote: 'Asks confirmation before renaming.',
      },
      {
        value: 'rebind-dir',
        label: 'Change local project directory',
        mode: 'confirm',
        description: `Update where project "${name}" points on this machine (currently ${localDir}).`,
        safetyNote: 'Previews changes and asks confirmation before updating config.',
      },
      {
        value: 'browse-skills',
        label: `Browse project skills (${skillCount})`,
        mode: 'read-only',
        description: `Open the searchable browser filtered to project "${name}" skills (view diffs or remove).`,
      },
      {
        value: 'unbind',
        label: `Unbind "${name}" on this machine`,
        mode: 'confirm',
        description: 'Remove local binding from v2-config.json (leaves local files and sync repo untouched).',
        safetyNote: 'Asks confirmation before unbinding (Enter confirms, Esc cancels).',
      },
      {
        value: 'detach',
        label: '[d] Detach to standalone repo…',
        mode: 'confirm',
        description: `Export "${name}" into its own standalone Git repo and leave a source.json migration pointer.`,
        safetyNote: 'Pushes external repo FIRST; personal repo is untouched if push fails.',
      },
      {
        value: '__back__',
        label: 'Back to projects',
        mode: 'read-only',
        description: 'Return to the projects manager.',
      },
    ];

    const pick = await selectMenu({
      headerLines,
      items,
      hotkeys: { d: 'detach' },
      footerHint: '↑/↓ Move · Enter Select · Esc Back',
      io,
    });
    if (pick.type === 'quit') return { quit: true };
    if (pick.type !== 'select' || pick.value === '__back__') return { quit: false };

    if (pick.value === 'import-untracked') {
      const previewText = [
        `Project: ${name} (${localDir})`,
        ...formatInlineOrBulletList(
          `Skills to import (${untracked.length}):`,
          untracked,
          { width: null, limit: 8, inlineMax: 1, formatItem: s => `${s.id} [${s.relDirs.join(', ')}]` },
        ),
        ...(invalid.length
          ? formatInlineOrBulletList(
              `Messy entries ignored (${invalid.length}):`,
              invalid,
              { width: null, limit: 8, inlineMax: 1, formatItem: e => `${e.name} (${e.reason})` },
            )
          : []),
      ].join('\n');
      const ok = await confirmAction({
        title: `Import ${untracked.length} Skill(s) into Project "${name}"`,
        willDo: [
          `Copy ${untracked.length} valid skill(s) into <repo>/projects/${name}/skills/`,
          'Mirror copies across configured project skill directories',
        ],
        willNotTouch: ['Conflicting or messy entries', 'Remote Git repository until you run sync'],
        previewText,
        confirmLabel: 'Import project skills',
        io,
      });
      if (ok) {
        const res = await runProject(['import', name]);
        const v = await outputViewer({
          title: `Imported Project Skills: ${name}`,
          content: res.text,
          tone: res.findings?.length ? 'warn' : 'ok',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
    } else if (pick.value === 'detach') {
      const repoPrompt = await textPrompt({
        title: `Detach "${name}" to Standalone Repo`,
        subtitle: 'Enter the destination Git repo URL or local bare repo path.',
        promptLabel: 'Repo URL / path:',
        placeholder: 'https://github.com/team/project-skills.git',
        allowEmpty: false,
        io,
      });
      if (repoPrompt.cancelled) continue;
      const { runProjectDetach } = await import('../commands/sources.mjs');
      try {
        const res = await runProjectDetach([name, repoPrompt.value], { env: envOpts?.env, checkGhAuth: envOpts?.checkGhAuth });
        const v = await outputViewer({
          title: `Detached Project: ${name}`,
          content: res.text,
          tone: 'ok',
          io,
        });
        if (v.action === 'quit') return { quit: true };
        return { quit: false, statusBanner: `${icon.ok()} ${t.ok(`Detached "${name}" to standalone repo`)}` };
      } catch (err) {
        const v = await outputViewer({
          title: `Detach Failed: ${name}`,
          content: err.message,
          tone: 'err',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
    } else if (pick.value === 'configure-dirs') {
      const dirPick = await selectProjectSkillDirs({
        projectName: name,
        localDir,
        globalSkillTargets: cfg.skillTargets,
        currentConfiguredRels: cfg.projectSkillTargets?.[name] ?? effective.rels,
        io,
      });
      if (dirPick.cancelled) continue;

      const scanAfter = existsSync(localDir)
        ? auditProjectSkillsInDir(localDir, dirPick.rels.map(r => join(localDir, r)), new Set((repoProj?.skills ?? []).map(s => s.id)))
        : { untrackedSkills: [], invalidEntries: [] };
      const previewLines = [
        `Project: ${name} (${localDir})`,
        `Current dirs: ${effective.rels.join(', ')}`,
        `New dirs:     ${dirPick.rels.join(', ')}`,
        ...(scanAfter.untrackedSkills.length
          ? formatInlineOrBulletList(
              `Detected untracked skills in selected dirs (${scanAfter.untrackedSkills.length}):`,
              scanAfter.untrackedSkills,
              { width: null, limit: 8, inlineMax: 1, formatItem: s => s.id },
            )
          : []),
      ];
      const ok = await confirmAction({
        title: `Update Skill Directories for "${name}"`,
        willDo: [
          `Save projectSkillTargets["${name}"] = [${dirPick.rels.join(', ')}]`,
          'Project managed skills into the updated directories',
        ],
        willNotTouch: ['Existing differing local skill files (protected as conflicts)', 'Removed directories on disk'],
        previewText: previewLines.join('\n'),
        confirmLabel: 'Save & project',
        io,
      });
      if (ok) {
        const tgtOut = await runProject(['targets', name, dirPick.rels.join(',')]);
        const ledger = loadApplied();
        const nextCfg = loadConfig();
        const applied = applyProjects(nextCfg.repoPath, nextCfg, ledger, {
          adopt: true,
          migrateLegacy: true,
          prune: false,
          onlyProject: name,
        });
        saveApplied({ ...ledger, projects: applied.nextProjects });
        const v = await outputViewer({
          title: `Updated Skill Directories: ${name}`,
          content: `${tgtOut.text}\n\n${icon.ok()} ${style.green(`Projected ${applied.actions.length} action(s).`)}`,
          tone: 'ok',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
    } else if (pick.value === 'rename') {
      const namePrompt = await textPrompt({
        title: `Rename Project "${name}"`,
        subtitle: 'Project skills are stored under <repo>/projects/<name>/skills/.',
        promptLabel: 'New name:',
        defaultValue: name,
        allowEmpty: false,
        validate: val => {
          if (!isValidProjectName(val)) return 'Use letters, digits, dots, hyphens, or underscores (cannot be . or ..).';
          if (val !== name && (Object.hasOwn(cfg.projects ?? {}, val) || discoverRepoProjects(cfg.repoPath).some(p => p.name === val))) {
            return `Project "${val}" already exists.`;
          }
          return null;
        },
        io,
      });
      if (namePrompt.cancelled || namePrompt.value === name) continue;
      const okRename = await confirmAction({
        title: `Rename "${name}" → "${namePrompt.value}"`,
        willDo: [
          `Move <repo>/projects/${name} to <repo>/projects/${namePrompt.value}`,
          'Update the local binding, skill dirs, ignore entries, and projection ledger',
        ],
        willNotTouch: ['Files inside your project directory', 'Remote Git repository until you run sync'],
        confirmLabel: 'Rename project',
        io,
      });
      if (okRename) {
        await runProject(['rename', name, namePrompt.value]);
        return {
          quit: false,
          statusBanner: `${icon.ok()} ${t.ok(`Renamed project "${name}" → "${namePrompt.value}"`)}`,
        };
      }
    } else if (pick.value === 'rebind-dir') {
      const dirPrompt = await textPrompt({
        title: `Change Local Directory for "${name}"`,
        subtitle: 'Enter the new local root directory for this project on this machine.',
        promptLabel: 'Local project root:',
        defaultValue: localDir,
        placeholder: '~/workspace/my-app',
        allowEmpty: false,
        validate: val => {
          const resolved = resolvePathArg(val);
          if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
            return `Directory does not exist: ${resolved}`;
          }
          return null;
        },
        io,
      });
      if (dirPrompt.cancelled) continue;
      const newDir = resolvePathArg(dirPrompt.value);
      const ok = await confirmAction({
        title: `Confirm Directory Update for "${name}"`,
        willDo: [
          `Update binding "${name}": ${localDir} → ${newDir}`,
          'Run `agear apply --adopt` to project managed files and skills',
        ],
        willNotTouch: ['Files in the previous directory', 'Differing local files (protected as conflicts)'],
        confirmLabel: 'Update & apply',
        io,
      });
      if (ok) {
        const bindOut = await runProject(['bind', name, newDir]);
        const appOut = await runApply({ adopt: true, columns: Math.max(24, Math.min((io?.columns || 80) - 4, 140)), ...envOpts });
        const v = await outputViewer({
          title: `Updated Project Directory: ${name}`,
          content: `${bindOut.text}\n\n${appOut.text}`,
          tone: 'ok',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
    } else if (pick.value === 'browse-skills') {
      const res = await runSkillBrowser({
        io,
        envOpts,
        initialFilter: 'projects',
        initialQuery: name,
      });
      if (res.quit) return { quit: true };
    } else if (pick.value === 'unbind') {
      const okUnbind = await confirmAction({
        title: `Confirm Unbind "${name}"`,
        willDo: [`Remove local binding for project "${name}" from local config`],
        willNotTouch: ['Files inside your project directory', 'Repo files under projects/'],
        confirmLabel: `Unbind "${name}"`,
        dangerous: true,
        io,
      });
      if (okUnbind) {
        await runProject(['unbind', name]);
        return {
          quit: false,
          statusBanner: `${icon.ok()} ${t.ok(`Unbound project "${name}"`)}`,
        };
      }
    }
  }
}

/**
 * Interactive manager for configuring local project folders, skill subdirectories,
 * importing local project skills, and binding/unbinding repo projects.
 */
export async function runProjectsManager({ io, envOpts = {} }) {
  let projectQuery = '';
  let markedProjects = [];
  let statusBanner = '';
  while (true) {
    const cfg = loadConfig();
    const initialized = isGitRepo(cfg.repoPath);
    const repoProjects = initialized ? discoverRepoProjects(cfg.repoPath) : [];
    const bindings = cfg.projects ?? {};
    const audit = initialized ? auditBoundProjects(cfg.repoPath, cfg) : { byProject: {} };
    const byName = new Map(repoProjects.map(p => [p.name, p]));
    const names = [...new Set([...repoProjects.map(p => p.name), ...Object.keys(bindings)])].sort();
    const hasBound = Object.keys(bindings).length > 0;

    const items = [
      {
        value: '__add__',
        label: '+ Add a local project (paste one path)',
        mode: 'confirm',
        description: 'Paste a project folder, a skill folder inside it, or one skill; agear infers the rest and shows one preview.',
        safetyNote: 'Shows one preview (name, root, skill dirs, skills to import) before writing anything.',
        pinned: true,
      },
      ...names.map(n => {
        const bound = bindings[n];
        const proj = byName.get(n);
        const skillCount = proj?.skills?.length ?? 0;
        const projAudit = audit.byProject?.[n];
        const untrackedCount = projAudit?.untrackedSkills?.length ?? 0;

        const skillLabel = `${skillCount} skill${skillCount === 1 ? '' : 's'}`;
        let badge;
        let badgeTone;
        if (!bound) {
          badge = `${skillLabel} · unbound`;
          badgeTone = 'warn';
        } else if (projAudit?.missingLocalDir) {
          badge = 'missing dir';
          badgeTone = 'err';
        } else if (untrackedCount > 0) {
          badge = `${skillLabel} · +${untrackedCount} untracked`;
          badgeTone = 'warn';
        } else {
          badge = `${skillLabel} · bound`;
          badgeTone = 'muted';
        }

        const effectiveDesc = bound
          ? `Path: ${bound} · Skill dirs: ${effectiveProjectSkillTargetRels(bound, cfg.skillTargets, cfg.projectSkillTargets?.[n] ?? null).rels.join(', ')}`
          : `Repo project projects/${n} (${skillCount} skills, ${proj?.files?.length ?? 0} files) — select to bind locally.`;

        return {
          value: n,
          label: bound ? n : `Bind "${n}" to a local directory`,
          badge,
          badgeTone,
          mode: bound ? 'read-only' : 'confirm',
          description: effectiveDesc,
          searchTerms: [n, bound || 'unbound', ...(proj?.skills ?? []).map(s => s.id)],
          bound: Boolean(bound),
          unmarkable: !bound,
        };
      }),
      ...Object.values(cfg.sources ?? {})
        .filter(s => s.scope === 'project')
        .map(s => ({
          value: `__ext__:${s.id}`,
          label: s.project || s.name || s.id,
          badge: s.mode === 'read-write' ? '[ext · rw]' : '[ext · ro]',
          badgeTone: s.mode === 'read-write' ? 'ok' : 'muted',
          mode: 'read-only',
          description: `External project repo: ${s.repo}${s.projectDir ? ` · ${s.projectDir}` : ''}`,
          searchTerms: [s.id, s.project || '', s.repo],
          external: true,
          unmarkable: true,
        })),
      {
        value: '__join__',
        label: 'Join external project/team repo…',
        mode: 'wizard',
        description: 'Join a standalone project or shared team skills repository.',
        pinned: true,
      },
      {
        value: '__back__',
        label: 'Back to dashboard',
        mode: 'read-only',
        description: 'Return to the main dashboard.',
        pinned: true,
      },
    ];

    const pick = await selectMenu({
      headerLines: [
        `  ${t.heading('Manage Projects & Project Skills')}`,
        `  ${t.muted(hasBound ? 'Select a project to manage, or mark bound project(s) with Space (a for all) and press Enter twice to unbind.' : 'Configure local project folders, customize per-project skill subdirectories, or import untracked skills.')}`,
      ],
      items,
      searchable: names.length > 0,
      multiMark: hasBound,
      markBadge: 'unbind',
      markedHint: 'marked to unbind on this machine',
      submitMarkedLabel: n => `Enter Unbind ${n} marked`,
      submitCurrentLabel: 'Enter Select',
      initialQuery: projectQuery,
      initialMarked: markedProjects,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · Esc Back',
      io,
    });
    if (pick.type === 'quit') return { quit: true };
    if (pick.type === 'cancel' || (pick.type === 'select' && pick.value === '__back__')) return { quit: false };
    projectQuery = pick.query ?? projectQuery;
    markedProjects = pick.type === 'submit-marked' ? pick.values : (pick.markedValues ?? []);
    statusBanner = '';

    if (pick.type === 'submit-marked') {
      const targetNames = pick.values;
      if (!targetNames.length) continue;
      const isBatch = targetNames.length > 1;
      const okUnbind = await confirmAction({
        title: isBatch ? `Confirm Unbind (${targetNames.length} projects)` : `Confirm Unbind "${targetNames[0]}"`,
        willDo: [
          isBatch
            ? `Remove local bindings from v2-config.json: ${targetNames.join(', ')}`
            : `Remove local binding for project "${targetNames[0]}" from v2-config.json`,
        ],
        willNotTouch: ['Files inside your project directories', 'Repo files under projects/'],
        confirmLabel: isBatch ? `Unbind ${targetNames.length} projects` : `Unbind "${targetNames[0]}"`,
        cancelLabel: 'Cancel (stay in list)',
        dangerous: true,
        io,
      });
      if (okUnbind) {
        for (const pName of targetNames) {
          await runProject(['unbind', pName]);
        }
        markedProjects = [];
        statusBanner = isBatch
          ? `${icon.ok()} ${t.ok(`Unbound ${targetNames.length} project(s)`)}`
          : `${icon.ok()} ${t.ok(`Unbound project "${targetNames[0]}"`)}`;
      }
      continue;
    }

    if (pick.value === '__add__') {
      const added = await runAddProjectFlow({ io });
      if (added.quit) return { quit: true };
      continue;
    }

    if (pick.value === '__join__') {
      const repoPrompt = await textPrompt({
        title: 'Join External Project / Team Repo',
        subtitle: 'Enter the Git repo URL or local path to join.',
        promptLabel: 'Repo URL / path:',
        placeholder: 'https://github.com/team/skills.git',
        allowEmpty: false,
        io,
      });
      if (repoPrompt.cancelled) continue;
      const dirPrompt = await textPrompt({
        title: 'Local Project Directory',
        subtitle: 'Enter the local project root where these external skills will be mounted.',
        promptLabel: 'Project dir:',
        placeholder: process.cwd(),
        initialValue: process.cwd(),
        allowEmpty: false,
        io,
      });
      if (dirPrompt.cancelled) continue;
      const { runJoin } = await import('../commands/sources.mjs');
      try {
        const res = await runJoin([repoPrompt.value], {
          project: dirPrompt.value,
          env: envOpts?.env,
          checkGhAuth: envOpts?.checkGhAuth,
        });
        const v = await outputViewer({ title: 'Joined External Source', content: res.text, tone: 'ok', io });
        if (v.action === 'quit') return { quit: true };
        statusBanner = `${icon.ok()} ${t.ok(`Joined external source ${res.sourceId}`)}`;
      } catch (err) {
        const v = await outputViewer({ title: 'Join Failed', content: err.message, tone: 'err', io });
        if (v.action === 'quit') return { quit: true };
      }
      continue;
    }

    if (pick.item.external) {
      const extId = pick.value.replace(/^__ext__:/u, '');
      const src = cfg.sources?.[extId];
      if (src) {
        const v = await outputViewer({
          title: `External Project: ${src.project || src.id}`,
          content: [
            `Source ID: ${src.id}`,
            `Mode:      ${src.mode}`,
            `Repo:      ${src.repo}`,
            `Branch:    ${src.branch}`,
            `Local dir: ${src.projectDir || '(none)'}`,
            '',
            `To leave: agear leave ${src.id}`,
          ].join('\n'),
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
      continue;
    }

    if (pick.item.bound) {
      const detail = await runProjectDetailMenu({ name: pick.value, io, envOpts });
      if (detail.quit) return { quit: true };
      if (detail.statusBanner) statusBanner = detail.statusBanner;
      continue;
    }

    // Bind an unbound repo project
    const projName = pick.value;
    const dirPrompt = await textPrompt({
      title: `Bind Project "${projName}"`,
      subtitle: 'Enter the local root directory for this project on this machine.',
      promptLabel: 'Local project root:',
      placeholder: `~/${projName}`,
      allowEmpty: false,
      validate: val => {
        const resolved = resolvePathArg(val);
        if (!existsSync(resolved) || !lstatSync(resolved).isDirectory()) {
          return `Directory does not exist: ${resolved}`;
        }
        return null;
      },
      io,
    });
    if (dirPrompt.cancelled) continue;

    const resolvedDir = resolvePathArg(dirPrompt.value);
    const dirPick = await selectProjectSkillDirs({
      projectName: projName,
      localDir: resolvedDir,
      globalSkillTargets: cfg.skillTargets,
      currentConfiguredRels: cfg.projectSkillTargets?.[projName] ?? null,
      io,
    });
    if (dirPick.cancelled) continue;

    const repoSkillIds = new Set((byName.get(projName)?.skills ?? []).map(s => s.id));
    const localScan = auditProjectSkillsInDir(
      resolvedDir,
      dirPick.rels.map(rel => join(resolvedDir, rel)),
      repoSkillIds,
    );
    const importable = localScan.untrackedSkills.filter(s => !s.conflictingSources);
    const previewLines = [
      `Project: ${projName} → ${resolvedDir}`,
      `Skill dirs: ${dirPick.rels.join(', ')}`,
      ...(importable.length
        ? formatInlineOrBulletList(
            `Untracked local skills to import (${importable.length}):`,
            importable,
            { width: null, limit: 8, inlineMax: 1, formatItem: s => s.id },
          )
        : []),
    ];

    const okBind = await confirmAction({
      title: `Confirm Binding "${projName}"`,
      willDo: [
        `Bind "${projName}" → ${resolvedDir}`,
        `Configure skill subdirectories: ${dirPick.rels.join(', ')}`,
        ...(importable.length ? [`Import ${importable.length} local skill(s) into sync repo`] : []),
        'Run `agear apply --adopt` to project managed files & skills',
      ],
      willNotTouch: ['Differing local files (protected as conflicts)'],
      previewText: previewLines.join('\n'),
      confirmLabel: 'Bind & apply',
      io,
    });
    if (okBind) {
      const bindOut = await runProject(['bind', projName, resolvedDir], {
        skillDirs: dirPick.rels.join(','),
        import: importable.length > 0,
      });
      const appOut = await runApply({ adopt: true, columns: Math.max(24, Math.min((io?.columns || 80) - 4, 140)), ...envOpts });
      const v = await outputViewer({
        title: `Project Bound: ${projName}`,
        content: `${bindOut.text}\n\n${appOut.text}`,
        tone: 'ok',
        io,
      });
      if (v.action === 'quit') return { quit: true };
    }
  }
}
