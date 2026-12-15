import { join } from 'node:path';
import { loadApplied, loadConfig, saveApplied } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { callout, createProgress, formatActionTag, icon, style } from '../core/ui.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { applyProjects } from '../hosts/projects.mjs';
import { applySkills, auditLocalSkills } from '../hosts/skills.mjs';

export function runApply(opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }
  const dryRun = Boolean(opts.dryRun);
  const migrateLegacy = Boolean(opts.migrateLegacy);
  const adopt = Boolean(opts.adopt);
  const prune = opts.noPrune ? false : true;
  const ledger = loadApplied();
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({ onUpdate: opts.onProgress });

  let skillResult;
  let hosts;
  const nextExtensions = { ...(ledger.extensions ?? {}) };
  const hostActions = [];
  const reloadHints = [];
  let projectResult;
  let audit;
  let onboarding;

  try {
    progress.update(`Projecting skills across ${cfg.skillTargets.length} target dir(s)...`);
    skillResult = applySkills(cfg.repoPath, ledger, {
      dryRun,
      migrateLegacy,
      adopt,
      prune,
      targets: cfg.skillTargets,
    });
    hosts = activeHosts(cfg, opts.host || null);

    for (let i = 0; i < hosts.length; i++) {
      const host = hosts[i];
      progress.update(`Projecting host extensions (${i + 1}/${hosts.length}): ${host}...`);
      const res = HOST_PROJECTORS[host].apply(cfg.repoPath, ledger, { dryRun, prune });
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

    if (!dryRun) {
      progress.update('Saving projection state...');
      saveApplied({
        version: 1,
        skills: skillResult.nextSkills,
        extensions: nextExtensions,
        projects: projectResult.nextProjects,
      });
    }

    progress.update('Auditing local skills directories...');
    audit = auditLocalSkills(cfg.repoPath, cfg.skillTargets);
    onboarding = inspectOnboarding(cfg, cfg.repoPath, { env: opts.env, secretsFile: opts.secretsFile });
  } finally {
    if (ownsProgress) progress.stop();
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.boldYellow('Dry run — no local host changes applied:')}`
      : `${icon.ok()} ${style.bold('Applied workspace projection:')}`,
  ];
  const formatAction = (prefix, a) => {
    const tag = formatActionTag(a.action);
    const hint = a.hint ? ` ${style.dim(`(${a.hint})`)}` : '';
    const head = `  ${style.bold(prefix)}: ${tag}${hint}`;
    return a.diff ? `${head}\n${a.diff}` : head;
  };
  const allActions = [
    ...skillResult.actions.map(a => formatAction(`skill/${a.id}`, a)),
    ...hostActions.map(a => formatAction(`extension/${a.host}/${a.id}`, a)),
    ...projectResult.actions.map(a => formatAction(`project/${a.project}/${a.id}`, a)),
  ];

  if (!allActions.length) {
    lines.push(`  ${style.dim('All skills, host extensions, and bound projects are already up to date.')}`);
  } else {
    lines.push(...allActions);
  }

  if (reloadHints.length && !dryRun) {
    lines.push('', callout('Reload required', reloadHints.map(h => `${icon.bullet()} ${h}`), 'warn'));
  }

  const tips = [];
  const hasSkippedAdoptable = skillResult.actions.some(a => a.action === 'skipped-adoptable')
    || projectResult.actions.some(a => a.action === 'skipped-adoptable');
  const hasSkippedLegacy = skillResult.actions.some(a => a.action === 'skipped-legacy')
    || projectResult.actions.some(a => a.action === 'skipped-legacy');
  const skillConflicts = skillResult.actions.filter(a => a.action === 'conflict');
  const projectConflicts = projectResult.actions.filter(a => a.action === 'conflict');
  const projectLocalModified = projectResult.actions.filter(a => a.action === 'local-modified');
  const totalConflicts = skillConflicts.length + projectConflicts.length;

  if (hasSkippedAdoptable) {
    tips.push(`${style.yellow('Identical local skill/project entries were skipped:')} run ${style.cmd('agear apply --adopt')} to adopt them.`);
  }
  if (hasSkippedLegacy) {
    tips.push(`${style.yellow('Legacy v1 symlinks were skipped:')} run ${style.cmd('agear apply --migrate-legacy')} to switch them to this Git repo.`);
  }
  if (projectLocalModified.length) {
    const modifiedNames = projectLocalModified.map(m => style.bold(`project/${m.project}/${m.id}`)).join(', ');
    tips.push(
      `${style.yellow(`${projectLocalModified.length} bound project edit(s) pending harvest (not overwritten):`)} ${modifiedNames}`,
      `  ${style.dim('• Harvest & push local project edits:')} run ${style.cmd('agear sync')}`
    );
  }
  if (totalConflicts > 0) {
    const conflictNames = [
      ...skillConflicts.map(c => `skill/${c.id}`),
      ...projectConflicts.map(c => `project/${c.project}/${c.id}`),
    ].map(n => style.bold(n)).join(', ');
    tips.push(
      `${style.boldRed(`${totalConflicts} conflict(s) protected (not overwritten):`)} ${conflictNames}`,
      `  ${style.dim('• Keep local version:')} copy changes back into ${style.path(cfg.repoPath)} (or ${style.cmd('agear import skills --overwrite --link')} for global skills)`,
      `  ${style.dim('• Keep repo version:')} remove the conflicting local file/folder and re-run ${style.cmd('agear apply')}`,
      `  ${style.dim('• Ask an AI assistant (copy & paste):')}`,
      `    ${style.cyan('Help me inspect and resolve these agear conflicts: run `agear apply --dry-run`, explain the diffs, and suggest whether to keep local, keep repo, or merge before making any changes.')}`
    );
  }

  if (audit.untrackedSkills.length) {
    const sample = audit.untrackedSkills.slice(0, 4).map(s => style.bold(s.id)).join(style.dim(', '));
    const more = audit.untrackedSkills.length > 4 ? style.dim(` (+${audit.untrackedSkills.length - 4} more)`) : '';
    tips.push(
      `${style.yellow(`${audit.untrackedSkills.length} untracked local skill(s) found:`)} ${sample}${more}`,
      `  ${style.dim('Import all:')} ${style.cmd('agear import skills --link')}  ${style.dim('|  Or copy selected ones into')} ${style.path(join(cfg.repoPath, 'skills'))}`
    );
  }
  if (audit.invalidEntries.length) {
    const sample = audit.invalidEntries.slice(0, 4).map(e => `${style.bold(e.name)} ${style.dim(`(${e.reason})`)}`).join(', ');
    const more = audit.invalidEntries.length > 4 ? style.dim(` (+${audit.invalidEntries.length - 4} more)`) : '';
    tips.push(
      `${style.yellow(`${audit.invalidEntries.length} non-skill / messy local entry(s) ignored:`)} ${sample}${more}`,
      `  ${style.dim('Valid skills must be directories containing SKILL.md inside')} ${style.path(join(cfg.repoPath, 'skills'))}`
    );
  }

  const onboardingLines = formatOnboardingNotices(onboarding);
  if (onboardingLines.length) {
    tips.push(...onboardingLines);
  }

  if (tips.length) {
    lines.push('', callout('Tips & Next steps', tips, totalConflicts ? 'warn' : 'info'));
  }

  return {
    text: lines.join('\n'),
    skillActions: skillResult.actions,
    hostActions,
    projectActions: projectResult.actions,
    reloadHints,
    audit,
    onboarding,
  };
}
