import { existsSync, lstatSync, realpathSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertWorkspaceInitialized,
  isSkillIgnored,
  loadApplied,
  loadConfig,
  parseProjectSkillTargetsValue,
  PROJECT_SKILL_TARGET_PRESETS,
  resolvePathArg,
  saveApplied,
  saveConfig,
} from '../core/config.mjs';
import { dirtyPaths } from '../core/git.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import { formatSecretFindings, isValidProjectName, loadAllowSecretRules, scanFilesForSecrets } from '../core/safety.mjs';
import { callout, formatInlineOrBulletList, getTerminalWidth, icon, kv, section, style } from '../core/ui.mjs';
import { loadUpstreams, saveUpstreams } from '../core/upstream.mjs';
import {
  applyProjects,
  auditBoundProjects,
  discoverRepoProjects,
  effectiveProjectSkillTargetRels,
  ensureRepoProjectSkillsDir,
  importProjectSkills,
  inferProjectFromPath,
  knownProjectSkillTargets,
} from '../hosts/projects.mjs';
import { discoverRepoSkillIds } from '../hosts/skills.mjs';
import { readProjectSourcePointer } from '../core/sources.mjs';
import { runProjectMove } from './project-move.mjs';
import { removeWholeProject } from './remove.mjs';
import { runJoin, runProjectDetach } from './sources.mjs';

function formatProjectImportSummary(projectName, result, cfg, opts = {}) {
  const width = getTerminalWidth({ columns: opts.columns });
  const lines = [
    `${icon.ok()} ${style.white(`Imported ${result.imported.length} skill(s)`)} ${style.dim('into')} ${style.path(result.repoSkillsDir)}.`,
  ];
  if (result.imported.length) {
    lines.push(...formatInlineOrBulletList(
      style.dim('Imported:'),
      result.imported,
      { width, indent: '  ', limit: 6, inlineMax: 1, formatItem: s => style.white(s.id) },
    ));
  }
  if (result.skipped.length) {
    lines.push(...formatInlineOrBulletList(
      style.dim(`Skipped ${result.skipped.length} skill(s):`),
      result.skipped,
      { width, indent: '  ', limit: 6, inlineMax: 1, formatItem: s => `${style.white(s.id)} ${style.dim(`(${s.reason})`)}` },
    ));
  }
  if (result.conflicts.length) {
    lines.push(
      '',
      callout(`Skipped ${result.conflicts.length} conflicting project skill(s)`, [
        ...formatInlineOrBulletList(
          style.yellow('Conflicting skills:'),
          result.conflicts,
          { width: null, limit: 6, inlineMax: 1, formatItem: c => `${style.white(c.id)} ${style.dim(`(${c.relDirs.join(' vs ')})`)}` },
        ),
        style.dim('Local copies in multiple project skill directories differ. Reconcile them before re-running import.'),
      ], 'warn', { width }),
    );
  }
  if (result.ignored.length) {
    lines.push(
      '',
      callout(`Ignored ${result.ignored.length} non-skill / messy entry(s)`, [
        ...formatInlineOrBulletList(
          style.yellow('Ignored entries:'),
          result.ignored,
          { width: null, limit: 6, inlineMax: 1, formatItem: i => `${style.white(i.name)} ${style.dim(`(${i.reason})`)}` },
        ),
        style.dim(`Only valid skill directories containing SKILL.md are imported into projects/${projectName}/skills/.`),
      ], 'warn', { width }),
    );
  }
  const dirty = dirtyPaths(cfg.repoPath).filter(p => p.startsWith(`projects/${projectName}/skills/`));
  const findings = scanFilesForSecrets(cfg.repoPath, dirty, loadAllowSecretRules(cfg.repoPath));
  if (findings.length) {
    lines.push('', `${icon.warn()} ${style.yellow(`Warning: ${findings.length} potential secret match(es) detected (will block sync until reviewed):`)}`);
    lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
  }
  return { lines, findings };
}

function formatTargetsGuide(name, cfg, boundDir) {
  const configured = cfg.projectSkillTargets?.[name] ?? null;
  const effective = boundDir
    ? effectiveProjectSkillTargetRels(boundDir, cfg.skillTargets, configured)
    : { mode: configured ? 'custom' : 'auto', rels: configured ?? ['.agents/skills'] };
  const presets = boundDir
    ? knownProjectSkillTargets(boundDir, cfg.skillTargets)
    : PROJECT_SKILL_TARGET_PRESETS.map(p => ({ ...p, detected: false, hasSkills: false }));
  const activeSet = new Set(effective.rels);
  const aliasWidth = Math.max(10, ...presets.map(p => p.alias.length));
  const relWidth = Math.max(18, ...presets.map(p => p.rel.length));
  const rows = presets.map((p, idx) => {
    const tags = [
      p.hasSkills ? style.green('has-skills') : p.detected ? style.ok('detected') : style.dim('not found'),
      activeSet.has(p.rel) ? style.green('active') : null,
    ].filter(Boolean).join(style.dim(', '));
    return `  ${style.dim(`[${idx + 1}]`)} ${style.white(p.alias.padEnd(aliasWidth))} ${style.path(p.rel.padEnd(relWidth))} ${style.dim(`(${p.tools})`)} ${style.dim('[')}${tags}${style.dim(']')}`;
  });
  const customRels = effective.rels.filter(r => !presets.some(p => p.rel === r));
  const lines = [
    kv(`Project "${name}" skill dirs:`, `${style.white(effective.rels.join(', '))} ${style.dim(`(${effective.mode})`)}`),
    ...(boundDir ? [kv('Local directory:', style.path(boundDir))] : [style.yellow('Note: project is not bound locally on this machine yet.')]),
    '',
    section('Preset project skill subdirectories:'),
    ...rows,
  ];
  if (customRels.length) {
    lines.push('', section('Active custom subdirectories:'), ...customRels.map(r => `  ${icon.bullet()} ${style.path(r)}`));
  }
  lines.push(
    '',
    section('Examples:'),
    `  ${style.cmd(`agear project targets ${name} agents,claude,opencode`)}`,
    `  ${style.cmd(`agear project targets ${name} +opencode`)}`,
    `  ${style.cmd(`agear project targets ${name} .agents/skills,docs/skills`)}`,
    `  ${style.cmd(`agear project targets ${name} auto`)}`,
  );
  return lines.join('\n');
}

const PROJECT_SUBCOMMAND_CANONICAL = Object.freeze({
  list: 'list',
  ls: 'list',
  add: 'add',
  bind: 'bind',
  targets: 'targets',
  'skill-dirs': 'targets',
  import: 'import',
  move: 'move',
  detach: 'detach',
  rename: 'rename',
  mv: 'rename',
  unbind: 'unbind',
  remove: 'remove',
  rm: 'remove',
});

const PROJECT_SUBCOMMAND_ALLOWED_FLAGS = Object.freeze({
  list: new Set(['json']),
  targets: new Set(['json']),
  rename: new Set(['json']),
  unbind: new Set(['json']),
  add: new Set(['name', 'skillDirs', 'noImport', 'overwrite', 'noApply', 'json']),
  bind: new Set(['skillDirs', 'importProjectSkills', 'overwrite', 'noApply', 'json']),
  import: new Set(['overwrite', 'noApply', 'json']),
  remove: new Set(['dryRun', 'json']),
  move: new Set(['dryRun', 'overwrite', 'noApply', 'toGlobal', 'yes', 'json']),
  detach: new Set(['readOnly', 'noPointer', 'branch', 'dryRun', 'noPush', 'json']),
});

function inferProjectUsedOptions(opts = {}) {
  const keys = [];
  if (opts.name) keys.push({ key: 'name', token: '--name' });
  if (opts.skillDirs) keys.push({ key: 'skillDirs', token: '--skill-dirs' });
  if (opts.import || opts.importProjectSkills) keys.push({ key: 'importProjectSkills', token: '--import' });
  if (opts.noImport) keys.push({ key: 'noImport', token: '--no-import' });
  if (opts.overwrite || opts.force) keys.push({ key: 'overwrite', token: '--force' });
  if (opts.noApply) keys.push({ key: 'noApply', token: '--no-apply' });
  if (opts.dryRun) keys.push({ key: 'dryRun', token: '--dry-run' });
  if (opts.toGlobal) keys.push({ key: 'toGlobal', token: '--to-global' });
  if (opts.yes) keys.push({ key: 'yes', token: '--yes' });
  if (opts.readOnly) keys.push({ key: 'readOnly', token: '--read-only' });
  if (opts.noPointer) keys.push({ key: 'noPointer', token: '--no-pointer' });
  if (opts.branch) keys.push({ key: 'branch', token: '--branch' });
  if (opts.noPush) keys.push({ key: 'noPush', token: '--no-push' });
  if (opts.json) keys.push({ key: 'json', token: '--json' });
  return keys;
}

function assertProjectSubcommandFlags(sub, opts = {}) {
  const canonical = PROJECT_SUBCOMMAND_CANONICAL[sub];
  if (!canonical) return;
  const allowed = PROJECT_SUBCOMMAND_ALLOWED_FLAGS[canonical];
  const used = Array.isArray(opts.usedOptions) ? opts.usedOptions : inferProjectUsedOptions(opts);
  for (const opt of used) {
    if (opt.key === 'help' || opt.key === 'version') continue;
    if (!allowed.has(opt.key)) {
      throw new AgearError(
        `Option ${opt.token} is not supported by \`agear project ${canonical}\`. Run \`agear project ${canonical} --help\` for usage.`,
        { exitCode: EXIT_CODES.ERROR, code: 'UNSUPPORTED_OPTION' },
      );
    }
  }
}

export async function runProject(args, opts = {}) {
  const cfg = loadConfig();
  const [sub = 'list', ...rest] = args;
  assertProjectSubcommandFlags(sub, opts);
  if (sub === 'detach') {
    return await runProjectDetach(rest, {
      readOnly: Boolean(opts.readOnly),
      noPointer: Boolean(opts.noPointer),
      branch: opts.branch,
      dryRun: Boolean(opts.dryRun),
      noPush: Boolean(opts.noPush),
      json: Boolean(opts.json),
      interactive: Boolean(opts.interactive),
      env: opts.env,
      checkGhAuth: opts.checkGhAuth,
    });
  }
  assertWorkspaceInitialized(cfg.repoPath);

  if (sub === 'list' || sub === 'ls') {
    const repoProjects = discoverRepoProjects(cfg.repoPath);
    const bindings = cfg.projects ?? {};
    const names = [...new Set([...repoProjects.map(p => p.name), ...Object.keys(bindings)])].sort();
    if (!names.length) {
      return {
        text: [
          `${icon.info()} ${style.dim('No project-scoped entries in')} ${style.path('<repo>/projects/')} ${style.dim('yet.')}`,
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear project add <local-dir>')} to configure a project folder and import its skills, or place assets under ${style.path('<repo>/projects/<name>/skills/')}.`,
          ], 'info'),
        ].join('\n'),
        projects: [],
      };
    }
    const audit = auditBoundProjects(cfg.repoPath, cfg);
    const byName = new Map(repoProjects.map(p => [p.name, p]));
    const nameWidth = Math.max(10, ...names.map(n => n.length));
    const lines = [section(`Projects (${names.length}):`)];
    for (const n of names) {
      const p = byName.get(n);
      const bound = bindings[n];
      const paddedName = n.padEnd(nameWidth);
      const bindingPart = bound
        ? `${style.ok('bound')} ${icon.arrow()} ${style.path(bound)}`
        : style.yellow('(unbound on this machine)');
      const counts = p
        ? style.dim(`(${p.skills.length} skills, ${p.ompExtensions.length} omp-ext, ${p.files.length} files)`)
        : style.yellow('(missing in repo)');
      const customDirs = cfg.projectSkillTargets?.[n];
      const dirBadge = customDirs?.length ? ` ${style.dim(`[dirs: ${customDirs.join(', ')}]`)}` : '';
      const untrackedCount = audit.byProject[n]?.untrackedSkills?.length ?? 0;
      const untrackedBadge = untrackedCount > 0 ? ` ${style.yellow(`(+${untrackedCount} untracked)`)}` : '';
      lines.push(`  ${icon.bullet()} ${style.white(paddedName)}  ${bindingPart}  ${counts}${dirBadge}${untrackedBadge}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear project add <local-dir>')} to add a new project folder, or ${style.cmd('agear project bind <name> <local-dir>')} then ${style.cmd('agear apply --adopt')}.`,
    ], 'info'));
    return { text: lines.join('\n'), projects: names, audit };
  }

  if (sub === 'add') {
    const [dirArg] = rest;
    if (!dirArg) {
      throw new Error('Usage: agear project add <path> [--name <name>] [--targets <dirs>] [--no-import] [--overwrite] [--no-apply]');
    }
    const inputPath = resolvePathArg(dirArg);
    if (!existsSync(inputPath) || !lstatSync(inputPath).isDirectory()) {
      throw new Error(`Local project directory does not exist: ${inputPath}`);
    }
    const inferred = inferProjectFromPath(inputPath, cfg);
    const localDir = inferred.root;
    const requestedName = opts.name ? String(opts.name).trim() : null;
    if (inferred.boundName && requestedName && requestedName !== inferred.boundName) {
      throw new Error(`${localDir} is already bound as project "${inferred.boundName}". Rename it from the project menu or unbind it first.`);
    }
    const projectName = inferred.boundName ?? requestedName ?? inferred.name;
    if (!isValidProjectName(projectName)) {
      throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
    }
    if (Object.hasOwn(cfg.projects ?? {}, projectName) && cfg.projects[projectName] !== localDir) {
      throw new Error(`Project "${projectName}" is already bound to ${cfg.projects[projectName]}. Pass --name <unique-name> or unbind it first.`);
    }

    let configuredRels = inferred.configuredRels;
    if (opts.skillDirs) {
      configuredRels = parseProjectSkillTargetsValue(opts.skillDirs, localDir, inferred.rels);
    }

    const nextSkillTargets = { ...(cfg.projectSkillTargets ?? {}) };
    if (configuredRels && configuredRels.length > 0) {
      nextSkillTargets[projectName] = configuredRels;
    } else {
      delete nextSkillTargets[projectName];
    }

    const nextCfg = saveConfig({
      ...cfg,
      projects: { ...(cfg.projects ?? {}), [projectName]: localDir },
      projectSkillTargets: nextSkillTargets,
    });

    let importResult = { imported: [], skipped: [], ignored: [], conflicts: [], scannedDirs: [], repoSkillsDir: join(cfg.repoPath, 'projects', projectName, 'skills') };
    if (!opts.noImport) {
      importResult = importProjectSkills(cfg.repoPath, projectName, localDir, {
        globalSkillTargets: nextCfg.skillTargets,
        configuredRels: nextCfg.projectSkillTargets?.[projectName] ?? null,
        overwrite: Boolean(opts.overwrite),
        isIgnored: id => isSkillIgnored(nextCfg.ignoredSkills, { id, project: projectName }),
      });
    }
    ensureRepoProjectSkillsDir(cfg.repoPath, projectName);

    const effectiveAfter = effectiveProjectSkillTargetRels(localDir, nextCfg.skillTargets, nextCfg.projectSkillTargets?.[projectName] ?? null);
    const lines = [
      `${icon.ok()} ${style.green(`${inferred.boundName ? 'Updated' : 'Configured'} project "${projectName}"`)} ${icon.arrow()} ${style.path(localDir)}`,
      ...(inferred.kind !== 'root'
        ? [`  ${kv('Inferred root:', `${style.path(localDir)} ${style.dim(`(from ${inferred.kind === 'skill' ? 'skill' : 'skill dir'} ${inferred.inputPath})`)}`)}`]
        : []),
      `  ${kv('Skill dirs:', `${style.white(effectiveAfter.rels.join(', '))} ${style.dim(`(${effectiveAfter.mode})`)}`)}`,
    ];

    let findings = [];
    if (!opts.noImport) {
      const imp = formatProjectImportSummary(projectName, importResult, cfg, opts);
      lines.push(...imp.lines);
      findings = imp.findings;
    }

    let appliedActions = [];
    if (!opts.noApply) {
      const ledger = loadApplied();
      const applied = applyProjects(cfg.repoPath, nextCfg, ledger, {
        adopt: true,
        migrateLegacy: true,
        prune: false,
        onlyProject: projectName,
      });
      saveApplied({ ...ledger, projects: applied.nextProjects });
      appliedActions = applied.actions;
      const projectedCount = appliedActions.filter(a => ['copy', 'update', 'adopt', 'materialize-copy'].includes(a.action)).length;
      if (projectedCount > 0) {
        lines.push(`${icon.ok()} ${style.green(`Projected ${projectedCount} managed project item(s)`)} ${style.dim(`into ${localDir}.`)}`);
      }
    }

    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear sync')} to commit and push "${projectName}". New skills added to its skill dirs later are adopted by ${style.cmd('agear sync')} automatically.`,
    ], 'info'));

    return {
      text: lines.join('\n'),
      name: projectName,
      localDir,
      inferredFrom: inferred.kind,
      alreadyBound: Boolean(inferred.boundName),
      skillTargets: effectiveAfter.rels,
      imported: importResult.imported,
      skipped: importResult.skipped,
      ignored: importResult.ignored,
      conflicts: importResult.conflicts,
      findings,
      appliedActions,
      config: nextCfg,
    };
  }

  if (sub === 'bind') {
    const [name, dirArg] = rest;
    if (!name || !dirArg) {
      throw new Error('Usage: agear project bind <project-name> <local-directory> [--skill-dirs <dirs>] [--import]');
    }
    if (!isValidProjectName(name)) {
      throw new Error(`Invalid project name "${name}". Use letters, digits, dots, hyphens, or underscores.`);
    }
    const localDir = resolvePathArg(dirArg);
    if (!existsSync(localDir) || !lstatSync(localDir).isDirectory()) {
      throw new Error(`Local project directory does not exist: ${localDir}`);
    }

    // Forward detached projects (with `projects/<name>/source.json`) straight to `agear join`.
    const sourcePtr = readProjectSourcePointer(cfg.repoPath, name);
    if (sourcePtr) {
      return await runJoin([sourcePtr.repo], {
        project: localDir,
        readWrite: sourcePtr.mode === 'read-write',
        branch: sourcePtr.branch,
        json: Boolean(opts.json),
        env: opts.env,
        checkGhAuth: opts.checkGhAuth,
      });
    }

    const nextSkillTargets = { ...(cfg.projectSkillTargets ?? {}) };
    if (opts.skillDirs) {
      const autoEffective = effectiveProjectSkillTargetRels(localDir, cfg.skillTargets, null).rels;
      const parsed = parseProjectSkillTargetsValue(opts.skillDirs, localDir, cfg.projectSkillTargets?.[name] ?? autoEffective);
      if (parsed && parsed.length > 0) nextSkillTargets[name] = parsed;
      else delete nextSkillTargets[name];
    }

    const prevLocalDir = cfg.projects?.[name] ?? null;
    const repoProjects = discoverRepoProjects(cfg.repoPath);
    const existsInRepo = repoProjects.some(p => p.name === name);
    const next = saveConfig({
      ...cfg,
      projects: { ...(cfg.projects ?? {}), [name]: localDir },
      projectSkillTargets: nextSkillTargets,
    });
    const effective = effectiveProjectSkillTargetRels(localDir, next.skillTargets, next.projectSkillTargets?.[name] ?? null);
    const allowedTargetBases = new Set(effective.rels.map(rel => resolve(localDir, rel)));
    const existingLedger = loadApplied();
    if (existingLedger.projects?.[name]?.skills && ((prevLocalDir && resolve(prevLocalDir) !== resolve(localDir)) || opts.skillDirs)) {
      const prevProj = existingLedger.projects[name];
      const prunedSkills = Object.fromEntries(
        Object.entries(prevProj.skills).filter(([k]) => {
          const colonIdx = k.lastIndexOf(':');
          return colonIdx > 0 && allowedTargetBases.has(resolve(k.slice(0, colonIdx)));
        })
      );
      saveApplied({
        ...existingLedger,
        projects: { ...existingLedger.projects, [name]: { ...prevProj, skills: prunedSkills } },
      });
    }
    const lines = [
      `${icon.ok()} ${style.green(`Bound project "${name}"`)} ${icon.arrow()} ${style.path(localDir)}${style.dim('.')}`,
      ...(opts.skillDirs ? [`  ${kv('Skill dirs:', `${style.white(effective.rels.join(', '))} ${style.dim(`(${effective.mode})`)}`)}`] : []),
    ];
    if (!existsInRepo && !opts.import) {
      lines.push(`${icon.warn()} ${style.yellow(`Note: projects/${name}/ does not exist in the repo yet.`)}`);
    }

    let importResult = null;
    let findings = [];
    if (opts.import) {
      importResult = importProjectSkills(cfg.repoPath, name, localDir, {
        globalSkillTargets: next.skillTargets,
        configuredRels: next.projectSkillTargets?.[name] ?? null,
        overwrite: Boolean(opts.overwrite),
      });
      ensureRepoProjectSkillsDir(cfg.repoPath, name);
      const imp = formatProjectImportSummary(name, importResult, cfg, opts);
      lines.push(...imp.lines);
      findings = imp.findings;
      if (!opts.noApply) {
        const ledger = loadApplied();
        const applied = applyProjects(cfg.repoPath, next, ledger, {
          adopt: true,
          migrateLegacy: true,
          prune: false,
          onlyProject: name,
        });
        saveApplied({ ...ledger, projects: applied.nextProjects });
      }
    }

    lines.push('', callout('Next steps', [
      opts.import
        ? `Run ${style.cmd('agear sync')} to commit and push imported skills, or ${style.cmd('agear apply --adopt')} to refresh projections.`
        : `Run ${style.cmd('agear apply --adopt')} to project skills, extensions, and files.`,
    ], 'info'));
    return {
      text: lines.join('\n'),
      config: next,
      imported: importResult?.imported ?? [],
      findings,
    };
  }

  if (sub === 'targets' || sub === 'skill-dirs') {
    const [name, ...valParts] = rest;
    if (!name) {
      throw new Error('Usage: agear project targets <project-name> [agents,claude,opencode | +dir/-dir | <rel-dir> | auto]');
    }
    if (!isValidProjectName(name)) {
      throw new Error(`Invalid project name "${name}". Use letters, digits, dots, hyphens, or underscores.`);
    }
    const boundDir = cfg.projects?.[name] ?? null;
    const existsInRepo = discoverRepoProjects(cfg.repoPath).some(p => p.name === name);
    if (!boundDir && !existsInRepo) {
      throw new Error(`Project "${name}" is neither bound locally nor in <repo>/projects/. Run \`agear project add <local-dir>\` first.`);
    }
    const rawValue = valParts.join(' ').trim();
    if (!rawValue) {
      return {
        text: formatTargetsGuide(name, cfg, boundDir),
        config: cfg,
      };
    }

    const currentEffective = boundDir
      ? effectiveProjectSkillTargetRels(boundDir, cfg.skillTargets, cfg.projectSkillTargets?.[name] ?? null).rels
      : (cfg.projectSkillTargets?.[name] ?? ['.agents/skills']);
    const parsed = parseProjectSkillTargetsValue(rawValue, boundDir, currentEffective);
    const nextSkillTargets = { ...(cfg.projectSkillTargets ?? {}) };
    if (parsed === null) {
      delete nextSkillTargets[name];
    } else {
      nextSkillTargets[name] = parsed;
    }
    const next = saveConfig({ ...cfg, projectSkillTargets: nextSkillTargets });
    const after = boundDir
      ? effectiveProjectSkillTargetRels(boundDir, next.skillTargets, next.projectSkillTargets?.[name] ?? null)
      : { mode: parsed ? 'custom' : 'auto', rels: parsed ?? ['.agents/skills'] };
    if (boundDir) {
      const existingLedger = loadApplied();
      if (existingLedger.projects?.[name]?.skills) {
        const allowedBases = new Set(after.rels.map(rel => resolve(boundDir, rel)));
        const prevProj = existingLedger.projects[name];
        const prunedSkills = Object.fromEntries(
          Object.entries(prevProj.skills).filter(([k]) => {
            const colonIdx = k.lastIndexOf(':');
            return colonIdx > 0 && allowedBases.has(resolve(k.slice(0, colonIdx)));
          })
        );
        saveApplied({
          ...existingLedger,
          projects: { ...existingLedger.projects, [name]: { ...prevProj, skills: prunedSkills } },
        });
      }
    }
    return {
      text: [
        `${icon.ok()} ${style.green(`Updated skill dirs for project "${name}"`)} ${style.dim('=')} ${style.white(after.rels.join(', '))} ${style.dim(`(${after.mode})`)}`,
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear apply')} to project skills into the updated directories, or ${style.cmd(`agear project import ${name}`)} to import existing local skills from them.`,
        ], 'info'),
      ].join('\n'),
      config: next,
      skillTargets: after.rels,
    };
  }

  if (sub === 'import') {
    const [name, sourceArg] = rest;
    if (!name) {
      throw new Error('Usage: agear project import <project-name> [source-skills-dir] [--overwrite] [--no-apply]');
    }
    if (!isValidProjectName(name)) {
      throw new Error(`Invalid project name "${name}". Use letters, digits, dots, hyphens, or underscores.`);
    }
    const boundDir = cfg.projects?.[name] ?? null;
    const explicitSource = sourceArg ? resolvePathArg(sourceArg) : null;
    if (!boundDir && !explicitSource) {
      throw new Error(`Project "${name}" is not bound on this machine. Run \`agear project bind ${name} <local-dir>\` or pass a source directory.`);
    }
    const result = importProjectSkills(cfg.repoPath, name, boundDir, {
      sourceDir: explicitSource,
      globalSkillTargets: cfg.skillTargets,
      configuredRels: cfg.projectSkillTargets?.[name] ?? null,
      overwrite: Boolean(opts.overwrite),
    });
    const imp = formatProjectImportSummary(name, result, cfg, opts);
    const lines = [...imp.lines];

    if (!opts.noApply && boundDir && existsSync(boundDir)) {
      const ledger = loadApplied();
      const applied = applyProjects(cfg.repoPath, cfg, ledger, {
        adopt: true,
        migrateLegacy: true,
        prune: false,
        onlyProject: name,
      });
      saveApplied({ ...ledger, projects: applied.nextProjects });
      const projectedCount = applied.actions.filter(a => ['copy', 'update', 'adopt', 'materialize-copy'].includes(a.action)).length;
      if (projectedCount > 0) {
        lines.push(`${icon.ok()} ${style.green(`Projected ${projectedCount} item(s)`)} ${style.dim(`back to ${boundDir}.`)}`);
      }
    }

    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear status')} to review, then ${style.cmd('agear sync')} to commit and push.`,
    ], 'info'));

    return {
      text: lines.join('\n'),
      project: name,
      ...result,
      findings: imp.findings,
    };
  }

  if (sub === 'move') {
    return runProjectMove(rest, cfg, opts);
  }

  if (sub === 'rename' || sub === 'mv') {
    const [oldName, newName] = rest;
    if (!oldName || !newName) throw new Error('Usage: agear project rename <old-name> <new-name>');
    const globalSkillIds = discoverRepoSkillIds(cfg.repoPath);
    const oldRepoDir = join(cfg.repoPath, 'projects', oldName);
    const isOldProject = Object.hasOwn(cfg.projects ?? {}, oldName) || existsSync(oldRepoDir);
    if (rest.length > 2 && isOldProject && rest.slice(1).some(arg => globalSkillIds.has(arg))) {
      throw new Error(
        `Usage: agear project rename <old-name> <new-name>. Did you mean: agear project move ${oldName} ${rest.slice(1).join(' ')}?`,
      );
    }
    for (const n of [oldName, newName]) {
      if (!isValidProjectName(n)) {
        throw new Error(`Invalid project name "${n}". Use letters, digits, dots, hyphens, or underscores.`);
      }
    }
    const moveHint = isOldProject && globalSkillIds.has(newName)
      ? `Did you mean: agear project move ${oldName} ${newName}?`
      : '';
    if (oldName === newName) {
      return {
        text: [
          `${icon.info()} ${style.dim('Name unchanged.')}`,
          ...(moveHint ? [`${icon.info()} ${style.yellow(moveHint)}`] : []),
        ].join('\n'),
        config: cfg,
      };
    }
    const newRepoDir = join(cfg.repoPath, 'projects', newName);
    const isBound = Object.hasOwn(cfg.projects ?? {}, oldName);
    if (!isBound && !existsSync(oldRepoDir)) {
      const reverseHint = globalSkillIds.has(oldName) && (Object.hasOwn(cfg.projects ?? {}, newName) || existsSync(newRepoDir))
        ? ` Did you mean: agear project move ${newName} ${oldName}?`
        : '';
      throw new Error(`Project "${oldName}" is neither bound locally nor in <repo>/projects/.${reverseHint}`);
    }
    if (Object.hasOwn(cfg.projects ?? {}, newName) || existsSync(newRepoDir)) {
      throw new Error(`Project "${newName}" already exists. Pick another name.${moveHint ? ` ${moveHint}` : ''}`);
    }
    const oldReal = existsSync(oldRepoDir) ? realpathSync(oldRepoDir) : null;
    if (oldReal) renameSync(oldRepoDir, newRepoDir);
    const newReal = oldReal ? realpathSync(newRepoDir) : null;

    const projects = { ...(cfg.projects ?? {}) };
    if (isBound) {
      projects[newName] = projects[oldName];
      delete projects[oldName];
    }
    const projectSkillTargets = { ...(cfg.projectSkillTargets ?? {}) };
    if (projectSkillTargets[oldName]) {
      projectSkillTargets[newName] = projectSkillTargets[oldName];
      delete projectSkillTargets[oldName];
    }
    const prefix = `project/${oldName}/`;
    const ignoredSkills = (cfg.ignoredSkills ?? []).map(e => (e.startsWith(prefix) ? `project/${newName}/${e.slice(prefix.length)}` : e));
    const next = saveConfig({ ...cfg, projects, projectSkillTargets, ignoredSkills });

    const ledger = loadApplied();
    if (ledger.projects?.[oldName]) {
      const swaps = [[`${oldRepoDir}/`, `${newRepoDir}/`], ...(oldReal ? [[`${oldReal}/`, `${newReal}/`]] : [])];
      const remap = rec => Object.fromEntries(Object.entries(rec ?? {}).map(([k, v]) => {
        let target = v?.target;
        const swap = typeof target === 'string' ? swaps.find(([from]) => target.startsWith(from)) : null;
        if (swap) target = `${swap[1]}${target.slice(swap[0].length)}`;
        return [k, { ...v, target }];
      }));
      const prev = ledger.projects[oldName];
      const projectsLedger = { ...ledger.projects, [newName]: { skills: remap(prev.skills), ompExtensions: remap(prev.ompExtensions), files: remap(prev.files) } };
      delete projectsLedger[oldName];
      saveApplied({ ...ledger, projects: projectsLedger });
    }
    const upstreams = loadUpstreams(cfg.repoPath);
    const oldUpPrefix = `project/${oldName}/`;
    let upstreamsChanged = false;
    for (const [uKey, uMeta] of Object.entries(upstreams.skills ?? {})) {
      if (!uKey.startsWith(oldUpPrefix)) continue;
      const skillId = uKey.slice(oldUpPrefix.length);
      upstreams.skills[`project/${newName}/${skillId}`] = { ...uMeta, project: newName };
      delete upstreams.skills[uKey];
      upstreamsChanged = true;
    }
    if (upstreamsChanged) {
      saveUpstreams(cfg.repoPath, upstreams);
    }
    return {
      text: [
        `${icon.ok()} ${style.green(`Renamed project "${oldName}" → "${newName}"`)}${isBound ? ` ${style.dim(`(still bound to ${projects[newName]})`)}` : ''}`,
        ...(moveHint ? [`${icon.info()} ${style.yellow(`Note: "${newName}" also matches a global skill ID. ${moveHint}`)}`] : []),
        '',
        callout('Next steps', [
          `Run ${style.cmd('agear sync')} to commit the rename. Other machines bound to "${oldName}" need ${style.cmd(`agear project bind ${newName} <local-dir>`)}.`,
        ], 'info'),
      ].join('\n'),
      config: next,
      oldName,
      newName,
    };
  }

  if (sub === 'unbind') {
    const [name] = rest;
    if (!name) throw new Error('Usage: agear project unbind <project-name>');
    const nextProjects = { ...(cfg.projects ?? {}) };
    if (!Object.hasOwn(nextProjects, name)) {
      return {
        text: `${icon.info()} ${style.dim(`Project "${name}" is not bound on this machine.`)}`,
        config: cfg,
      };
    }
    delete nextProjects[name];
    const nextSkillTargets = { ...(cfg.projectSkillTargets ?? {}) };
    delete nextSkillTargets[name];
    const next = saveConfig({ ...cfg, projects: nextProjects, projectSkillTargets: nextSkillTargets });
    const ledger = loadApplied();
    if (ledger.projects?.[name]) {
      const nextProjLedger = { ...(ledger.projects ?? {}) };
      delete nextProjLedger[name];
      saveApplied({ ...ledger, projects: nextProjLedger });
    }
    return {
      text: `${icon.ok()} ${style.green(`Unbound project "${name}"`)} ${style.dim('on this machine (local files left untouched).')}`,
      config: next,
    };
  }

  if (sub === 'remove' || sub === 'rm') {
    const [name] = rest;
    if (!name) throw new Error('Usage: agear project remove <project-name> [--dry-run]');
    return removeWholeProject(cfg, name, {
      dryRun: Boolean(opts.dryRun),
      envOpts: { env: opts.env, secretsFile: opts.secretsFile },
    });
  }

  throw new Error('Usage: agear project [list | add <path> | bind <name> <local-dir> | targets <name> [dirs] | import <name> [dir] | move [name] [skill...] | rename <old> <new> | unbind <name> | remove <name>]');
}
