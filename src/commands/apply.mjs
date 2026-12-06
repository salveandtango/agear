import { loadApplied, loadConfig, saveApplied } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { activeHosts, HOST_PROJECTORS } from '../hosts/index.mjs';
import { applyProjects } from '../hosts/projects.mjs';
import { applySkills } from '../hosts/skills.mjs';

export function runApply(opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }
  const dryRun = Boolean(opts.dryRun);
  const migrateLegacy = Boolean(opts.migrateLegacy);
  const adopt = Boolean(opts.adopt);
  const prune = opts.noPrune ? false : true;
  const ledger = loadApplied();

  const skillResult = applySkills(cfg.repoPath, ledger, {
    dryRun,
    migrateLegacy,
    adopt,
    prune,
    targets: cfg.skillTargets,
  });
  const hosts = activeHosts(cfg, opts.host || null);
  const nextExtensions = { ...(ledger.extensions ?? {}) };
  const hostActions = [];
  const reloadHints = [];

  for (const host of hosts) {
    const res = HOST_PROJECTORS[host].apply(cfg.repoPath, ledger, { dryRun, prune });
    nextExtensions[host] = res.next;
    hostActions.push(...res.actions);
    if (res.needsReload) reloadHints.push(res.reloadHint);
  }

  const projectResult = opts.host
    ? { actions: [], nextProjects: ledger.projects ?? {} }
    : applyProjects(cfg.repoPath, cfg, ledger, { dryRun, adopt, migrateLegacy, prune });

  if (!dryRun) {
    saveApplied({
      version: 1,
      skills: skillResult.nextSkills,
      extensions: nextExtensions,
      projects: projectResult.nextProjects,
    });
  }

  const lines = [dryRun ? 'Dry run — no local host changes applied:' : 'Applied workspace projection:'];
  const formatAction = (prefix, a) => {
    const head = `  ${prefix}: ${a.action}${a.hint ? ` (${a.hint})` : ''}`;
    return a.diff ? `${head}\n${a.diff}` : head;
  };
  const allActions = [
    ...skillResult.actions.map(a => formatAction(`skill/${a.id}`, a)),
    ...hostActions.map(a => formatAction(`extension/${a.host}/${a.id}`, a)),
    ...projectResult.actions.map(a => formatAction(`project/${a.project}/${a.id}`, a)),
  ];

  if (!allActions.length) {
    lines.push('  All skills, host extensions, and bound projects are already up to date.');
  } else {
    lines.push(...allActions);
  }

  if (reloadHints.length && !dryRun) {
    lines.push('', 'Reload required:');
    for (const hint of reloadHints) lines.push(`  - ${hint}`);
  }

  return {
    text: lines.join('\n'),
    skillActions: skillResult.actions,
    hostActions,
    projectActions: projectResult.actions,
    reloadHints,
  };
}
