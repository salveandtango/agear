import { join } from 'node:path';
import { loadApplied, loadConfig, saveApplied } from '../core/config.mjs';
import { collectConflicts } from '../core/conflicts.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { checkGitInstalled, isGitRepo, runWithGitCache } from '../core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import {
  aiPromptLine,
  callout,
  createProgress,
  formatActionTag,
  formatInlineOrBulletList,
  getTerminalWidth,
  icon,
  style,
} from '../core/ui.mjs';
import { MCP_HOSTS } from '../core/mcp.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { applyMcp } from '../hosts/mcp.mjs';
import { applyProjects, auditBoundProjects, discoverRepoProjectSkillEntries } from '../hosts/projects.mjs';
import { applySkillsAsync, auditLocalSkills, discoverRepoSkillsAsync, uniqueUntrackedSkills } from '../hosts/skills.mjs';
import { applyAllExternalSources } from './sources.mjs';

export async function runApply(opts = {}) {
  return runWithGitCache(() => runApplyInner(opts));
}

async function runApplyInner(opts = {}) {
  const cfg = loadConfig();
  const hasPersonalRepo = isGitRepo(cfg.repoPath, { env: opts.env });
  const hasExternalSources = Object.keys(cfg.sources ?? {}).length > 0;
  const consumerMode = !hasPersonalRepo && hasExternalSources;
  if (!hasPersonalRepo && !hasExternalSources) {
    if (!checkGitInstalled(opts.env)) {
      throw new AgearError('git is required on PATH.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'GIT_NOT_INSTALLED',
      });
    }
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }
  const dryRun = Boolean(opts.dryRun);
  const migrateLegacy = opts.noMigrateLegacy ? false : (opts.migrateLegacy ?? true);
  const adopt = opts.noAdopt ? false : (opts.adopt ?? true);
  const prune = opts.noPrune ? false : true;
  const ledger = loadApplied();
  if (consumerMode) {
    const extRes = applyAllExternalSources(cfg, ledger, {
      dryRun,
      platform: opts.platform,
      linkOps: opts.linkOps,
      env: opts.env,
    });
    if (!dryRun) {
      saveApplied({ ...ledger, sources: extRes.nextSources });
    }
    const data = {
      consumer_mode: true,
      dryRun,
      skills: [],
      extensions: [],
      projects: [],
      mcp: [],
      externalSources: extRes.actions,
      warnings: extRes.warnings,
      conflicts: [],
    };
    const lines = [
      dryRun
        ? `${icon.info()} ${style.yellow('Dry run — consumer mode external source projection:')}`
        : `${icon.ok()} ${style.white('Applied external source projection (consumer mode):')}`,
      ...(extRes.actions.length
        ? extRes.actions.map(a => `  ${icon.bullet()} ${style.white(`${a.source}/${a.id}`)}: ${formatActionTag(a.action)}`)
        : [`  ${style.dim('All joined sources are up to date.')}`]),
      ...extRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
    ];
    return {
      text: opts.json ? JSON.stringify(jsonEnvelope(data, { warnings: extRes.warnings }), null, 2) : lines.join('\n'),
      data,
      conflicts: [],
      exitCode: EXIT_CODES.OK,
      skillActions: [],
      hostActions: [],
      projectActions: [],
      mcpActions: [],
      mcpWarnings: [],
      reloadHints: [],
    };
  }
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({
    stream: opts.stderr ?? process.stderr,
    onUpdate: opts.onProgress,
    enabled: opts.json ? false : opts.progressEnabled,
  });
  const width = getTerminalWidth({ columns: opts.columns });

  let skillResult;
  let hosts;
  const nextExtensions = { ...(ledger.extensions ?? {}) };
  const hostActions = [];
  const reloadHints = [];
  let projectResult;
  let mcpResult;
  let projectAudit;
  let audit;
  let onboarding;

  try {
    const hashCache = new Map();
    progress.update('Scanning repository skills...');
    const repoSkills = await discoverRepoSkillsAsync(cfg.repoPath, {
      hashCache,
      onProgress: (done, total) => {
        if (total > 0 && (done === total || done % 10 === 0)) {
          progress.update(`Scanning skills... ${done}/${total}`);
        }
      },
    });
    const repoSkillIds = new Set(repoSkills.map(s => s.id));
    progress.update(`Projecting skills across ${cfg.skillTargets.length} target dir(s)...`);
    skillResult = await applySkillsAsync(cfg.repoPath, ledger, {
      dryRun,
      migrateLegacy,
      adopt,
      prune,
      targets: cfg.skillTargets,
      repoSkills,
      hashCache,
      onProgress: (done, total) => {
        if (total > 0 && (done === total || done % 10 === 0)) {
          progress.update(`Projecting skills... ${done}/${total}`);
        }
      },
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.linkOps ? { linkOps: opts.linkOps } : {}),
    });
    hosts = activeHosts(cfg, opts.host || null);

    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i];
      progress.update(`Projecting host extensions (${i + 1}/${hosts.length}): ${host}...`);
      const res = HOST_PROJECTORS[host].apply(cfg.repoPath, ledger, {
        dryRun,
        prune,
        ...(opts.platform ? { platform: opts.platform } : {}),
        ...(opts.linkOps ? { linkOps: opts.linkOps } : {}),
      });
      nextExtensions[host] = res.next;
      hostActions.push(...res.actions);
      if (res.needsReload) reloadHints.push(res.reloadHint);
    }

    const boundCount = Object.keys(cfg.projects ?? {}).length;
    if (!opts.host && boundCount > 0) {
      progress.update(`Projecting ${boundCount} bound project(s)...`);
    }
    projectResult = opts.host
      ? { actions: [], nextProjects: ledger.projects ?? {} }
      : applyProjects(cfg.repoPath, cfg, ledger, { dryRun, adopt, migrateLegacy, prune });

    const shouldApplyMcp = !opts.host || MCP_HOSTS.includes(opts.host);
    mcpResult = shouldApplyMcp
      ? applyMcp(cfg.repoPath, cfg, ledger, {
          dryRun,
          prune,
          force: Boolean(opts.forceMcp),
          onlyHost: opts.host && MCP_HOSTS.includes(opts.host) ? opts.host : null,
          env: opts.env,
          secretsFile: opts.secretsFile,
          stderr: opts.stderr,
          platform: opts.platform,
          hostPaths: opts.mcpHostPaths,
          wrapperNodePath: opts.wrapperNodePath,
          wrapperBinPath: opts.wrapperBinPath,
          renameSyncImpl: opts.renameSyncImpl,
          retryDelays: opts.retryDelays,
        })
      : { actions: [], nextMcp: ledger.mcp ?? {}, warnings: [], conflicts: [], missingEnv: [], invalidTemplates: [] };

    const extResult = hasExternalSources
      ? applyAllExternalSources(cfg, { ...ledger, skills: skillResult.nextSkills, projects: projectResult.nextProjects }, {
          dryRun,
          platform: opts.platform,
          linkOps: opts.linkOps,
          env: opts.env,
        })
      : { actions: [], warnings: [], nextSources: ledger.sources ?? {} };

    if (!dryRun) {
      progress.update('Saving projection state...');
      saveApplied({
        version: 1,
        skills: skillResult.nextSkills,
        extensions: nextExtensions,
        projects: projectResult.nextProjects,
        mcp: mcpResult.nextMcp,
        sources: extResult.nextSources,
      });
    }

    progress.update('Auditing local skills directories...');
    audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets, {
      ignoredSkills: cfg.ignoredSkills,
      recordedSkills: ledger.skills,
      externalSources: extResult.nextSources,
      repoSkillIds,
      hashCache,
    });
    const repoProjectSkills = opts.host ? null : discoverRepoProjectSkillEntries(cfg.repoPath);
    projectAudit = opts.host
      ? { byProject: {}, untrackedSkills: [], invalidEntries: [] }
      : auditBoundProjects(cfg.repoPath, cfg, { repoProjectSkills, hashCache, ledger: { ...ledger, sources: extResult.nextSources } });
    onboarding = inspectOnboarding(cfg, cfg.repoPath, {
      env: opts.env,
      secretsFile: opts.secretsFile,
      checkGhAuth: opts.checkGhAuth,
    });
  } finally {
    if (ownsProgress) progress.stop();
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow('Dry run — no local host changes applied:')}`
      : `${icon.ok()} ${style.white('Applied workspace projection:')}`,
  ];
  const formatAction = (prefix, a) => {
    const tag = formatActionTag(a.action);
    const hint = a.hint ? ` ${style.dim(`(${a.hint})`)}` : '';
    const head = `  ${icon.bullet()} ${style.white(prefix)}: ${tag}${hint}`;
    return a.diff ? `${head}\n${a.diff}` : head;
  };
  const allActions = [
    ...skillResult.actions.map(a => formatAction(`skill/${a.id}`, a)),
    ...hostActions.map(a => formatAction(`extension/${a.host}/${a.id}`, a)),
    ...projectResult.actions.map(a => formatAction(`project/${a.project}/${a.id}`, a)),
    ...mcpResult.actions.map(a => formatAction(`mcp/${a.host}/${a.id}`, a)),
  ];

  if (!allActions.length) {
    lines.push(`  ${style.dim('All skills, host extensions, and bound projects are already up to date.')}`);
  } else {
    lines.push(...allActions);
  }

  if (reloadHints.length && !dryRun) {
    lines.push('', callout('Reload required', reloadHints.map(h => `${icon.bullet()} ${h}`), 'warn', { width }));
  }

  const tips = [];
  const hasSkippedAdoptable = skillResult.actions.some(a => a.action === 'skipped-adoptable')
    || projectResult.actions.some(a => a.action === 'skipped-adoptable');
  const hasSkippedLegacy = skillResult.actions.some(a => a.action === 'skipped-legacy')
    || projectResult.actions.some(a => a.action === 'skipped-legacy');
  const copyFallbacks = [...skillResult.actions, ...hostActions, ...projectResult.actions].filter(a => a.fallback === 'copy');
  const skillConflicts = skillResult.actions.filter(a => a.action === 'conflict');
  const projectConflicts = projectResult.actions.filter(a => a.action === 'conflict');
  const projectLocalModified = projectResult.actions.filter(a => a.action === 'local-modified');
  const mcpConflicts = mcpResult.conflicts ?? [];
  const totalConflicts = skillConflicts.length + projectConflicts.length + mcpConflicts.length;

  if (hasSkippedAdoptable) {
    tips.push(`${style.yellow('Identical local skill/project entries were skipped:')} run ${style.cmd('agear apply --adopt')} to adopt them.`);
  }
  if (hasSkippedLegacy) {
    tips.push(`${style.yellow('Legacy v1 symlinks were skipped:')} run ${style.cmd('agear apply')} to switch them to this Git repo.`);
  }
  if (copyFallbacks.length) {
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`Projected ${copyFallbacks.length} item(s) as managed copies because Windows junction creation is unavailable:`),
        copyFallbacks,
        {
          width: null,
          limit: 6,
          inlineMax: 1,
          formatItem: a => style.white(a.kind === 'skill' ? `skill/${a.id}` : a.host ? `extension/${a.host}/${a.id}` : a.project ? `project/${a.project}/${a.id}` : a.id),
        },
      ),
      `  ${style.dim('Managed copies stay in sync with the repo; local edits are protected and reported as conflicts.')}`
    );
  }
  if (projectLocalModified.length) {
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`${projectLocalModified.length} bound project edit(s) pending harvest (not overwritten):`),
        projectLocalModified,
        { width: null, limit: 6, inlineMax: 1, formatItem: m => style.white(`project/${m.project}/${m.id}`) },
      ),
      `  ${icon.bullet()} ${style.dim('Harvest & push local project edits:')} run ${style.cmd('agear sync')}`
    );
  }
  if (skillConflicts.length + projectConflicts.length > 0) {
    const conflictNames = [
      ...skillConflicts.map(c => `skill/${c.id}`),
      ...projectConflicts.map(c => `project/${c.project}/${c.id}`),
    ];
    tips.push(
      ...formatInlineOrBulletList(
        style.red(`${conflictNames.length} conflict(s) protected (not overwritten):`),
        conflictNames,
        { width: null, limit: 6, inlineMax: 1, bullet: icon.err() },
      ),
      `  ${icon.bullet()} ${style.dim('Manual:')}  ${style.cmd('agear resolve')} ${style.dim('or')} ${style.cmd('agear resolve <id> local | repo | <file>')} ${style.dim('(preview:')} ${style.cmd('agear apply --dry-run')}${style.dim(')')}`,
      `  ${icon.bullet()} ${aiPromptLine('Run agear resolve -j, merge the conflicting local and repo items, then run agear apply -j.')}`,
    );
  }
  if (mcpConflicts.length > 0) {
    tips.push(
      ...formatInlineOrBulletList(
        style.red(`${mcpConflicts.length} MCP conflict(s) protected (not overwritten):`),
        mcpConflicts.map(c => c.id),
        { width: null, limit: 6, inlineMax: 1, bullet: icon.err() },
      ),
      `  ${icon.bullet()} ${style.dim('Overwrite locally modified MCP entries:')} ${style.cmd('agear mcp apply --force')} ${style.dim('or')} ${style.cmd('agear apply --force-mcp')}`,
    );
  }
  for (const w of mcpResult.warnings ?? []) {
    tips.push(`${icon.warn()} ${style.yellow(w)}`);
  }
  if (mcpResult.invalidTemplates?.length > 0) {
    tips.push(
      ...formatInlineOrBulletList(
        style.red(`${mcpResult.invalidTemplates.length} invalid MCP template(s):`),
        mcpResult.invalidTemplates,
        { width: null, limit: 6, inlineMax: 1, bullet: icon.err(), formatItem: e => `${style.white(e.file)} ${style.dim(`(${e.error})`)}` },
      ),
    );
  }
  if (mcpResult.missingEnv?.length > 0) {
    const wrapMissing = mcpResult.missingEnv.filter(m => m.delivery !== 'env-ref');
    const envRefMissing = mcpResult.missingEnv.filter(m => m.delivery === 'env-ref');
    if (wrapMissing.length > 0) {
      tips.push(
        ...formatInlineOrBulletList(
          style.yellow('MCP server(s) missing local env variable(s) (wrap):'),
          wrapMissing,
          { width: null, limit: 6, inlineMax: 1, formatItem: m => `${style.white(m.id)} ${style.dim(`(${m.missingKeys.join(', ')})`)}` },
        ),
        `  ${icon.bullet()} ${style.dim('Configure locally:')} ${wrapMissing.map(m => style.cmd(`agear env setup ${m.profile}`)).join(style.dim(', '))}`,
      );
    }
    if (envRefMissing.length > 0) {
      tips.push(
        ...formatInlineOrBulletList(
          style.yellow('MCP server(s) missing host-exported env variable(s) (env-ref):'),
          envRefMissing,
          {
            width: null,
            limit: 6,
            inlineMax: 1,
            formatItem: m => {
              const note = m.inSecretsOnly?.length
                ? ` — in secrets.env only (invisible to host process): ${m.inSecretsOnly.join(', ')}`
                : '';
              return `${style.white(m.id)} ${style.dim(`(${m.missingKeys.join(', ')}${note})`)}`;
            },
          },
        ),
        `  ${icon.bullet()} ${style.dim('Export in the shell / OS environment that launches your AI host (secrets.env is NOT read by env-ref / HTTP servers):')} ${envRefMissing.flatMap(m => m.missingKeys).filter((k, i, a) => a.indexOf(k) === i).map(k => style.cmd(`export ${k}=<value>`)).join(style.dim(', '))}`,
      );
    }
  }

  const uniqueUntracked = uniqueUntrackedSkills(audit.untrackedSkills);
  if (uniqueUntracked.length) {
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`${uniqueUntracked.length} untracked local skill(s) found:`),
        uniqueUntracked,
        { width: null, limit: 6, inlineMax: 1, formatItem: s => style.white(s.id) },
      ),
      `  ${style.dim('Adopt them:')} ${style.cmd('agear sync')}  ${style.dim('|  Keep one out:')} ${style.cmd('agear ignore <id>')}`
    );
  }
  if (audit.invalidEntries.length) {
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`${audit.invalidEntries.length} non-skill / messy local entry(s) ignored:`),
        audit.invalidEntries,
        { width: null, limit: 6, inlineMax: 1, formatItem: e => `${style.white(e.name)} ${style.dim(`(${e.reason})`)}` },
      ),
      `  ${style.dim('Valid skills must be directories containing SKILL.md inside')} ${style.path(join(cfg.repoPath, 'skills'))}`
    );
  }
  if (projectAudit.untrackedSkills.length) {
    const firstProj = projectAudit.untrackedSkills[0].project;
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`${projectAudit.untrackedSkills.length} untracked local project skill(s) found:`),
        projectAudit.untrackedSkills,
        { width: null, limit: 6, inlineMax: 1, formatItem: s => style.white(`${s.project}/${s.id}`) },
      ),
      `  ${style.dim('Adopt them:')} ${style.cmd('agear sync')}  ${style.dim('|  Keep one out:')} ${style.cmd(`agear ignore project/${firstProj}/<id>`)}`
    );
  }
  if (projectAudit.invalidEntries.length) {
    tips.push(
      ...formatInlineOrBulletList(
        style.yellow(`${projectAudit.invalidEntries.length} messy entry(s) in project skill dirs:`),
        projectAudit.invalidEntries,
        { width: null, limit: 6, inlineMax: 1, formatItem: e => `${style.white(`${e.project}/${e.name}`)} ${style.dim(`(${e.reason})`)}` },
      ),
    );
  }

  const onboardingLines = formatOnboardingNotices(onboarding, {
    width: Math.max(20, width - 2),
    includeCompanionSkill: false,
  });
  if (onboardingLines.length) {
    tips.push(...onboardingLines);
  }

  if (tips.length) {
    lines.push('', callout('Tips & Next steps', tips, 'warn', { width }));
  }

  const projectionConflicts = [
    ...(skillConflicts.length + projectConflicts.length > 0
      ? collectConflicts(cfg, dryRun ? ledger : loadApplied())
          .filter(c => c.kind !== 'git-merge')
          .map(c => ({
            id: c.id,
            kind: c.kind,
            ...(c.project ? { project: c.project } : {}),
            ...(c.itemId ? { itemId: c.itemId } : {}),
            repoPath: c.repoPath,
            localPaths: c.localPaths,
            diff: c.diff,
          }))
      : []),
    ...mcpConflicts,
  ];
  const exitCode = totalConflicts > 0 ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK;
  const data = {
    dryRun,
    skills: skillResult.actions,
    extensions: hostActions,
    projects: projectResult.actions,
    mcp: mcpResult.actions,
    mcpWarnings: mcpResult.warnings ?? [],
    mcpMissingEnv: mcpResult.missingEnv ?? [],
    reloadHints,
    conflicts: projectionConflicts,
    untrackedSkills: uniqueUntracked.map(s => s.id),
    projectUntrackedSkills: projectAudit.untrackedSkills.map(s => `${s.project}/${s.id}`),
  };

  if (opts.json) {
    const nextActions = [
      ...projectionConflicts
        .filter(c => !String(c.kind).startsWith('mcp-'))
        .map(c => ({
          command: `agear resolve ${c.id} local|repo|-`,
          reason: `Resolve ${c.kind} conflict`,
        })),
      ...(mcpConflicts.length > 0
        ? [{ command: 'agear mcp apply --force', reason: 'Overwrite locally modified MCP entries if intended' }]
        : []),
    ];
    const payload = jsonEnvelope(data, {
      ok: totalConflicts === 0,
      code: totalConflicts > 0 ? 'CONFLICTS_FOUND' : 'OK',
      warnings: mcpResult.warnings ?? [],
      nextActions,
    });
    return {
      text: JSON.stringify(payload, null, 2),
      data,
      conflicts: projectionConflicts,
      exitCode,
      skillActions: skillResult.actions,
      hostActions,
      projectActions: projectResult.actions,
      mcpActions: mcpResult.actions,
      mcpWarnings: mcpResult.warnings ?? [],
      reloadHints,
      projectAudit,
      audit,
      onboarding,
    };
  }

  return {
    text: lines.join('\n'),
    data,
    conflicts: projectionConflicts,
    exitCode,
    skillActions: skillResult.actions,
    hostActions,
    projectActions: projectResult.actions,
    mcpActions: mcpResult.actions,
    mcpWarnings: mcpResult.warnings ?? [],
    reloadHints,
    projectAudit,
    audit,
    onboarding,
  };
}
