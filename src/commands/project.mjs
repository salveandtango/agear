import { existsSync, lstatSync } from 'node:fs';
import { loadConfig, resolvePathArg, saveConfig } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { callout, icon, section, style } from '../core/ui.mjs';
import { discoverRepoProjects } from '../hosts/projects.mjs';

export function runProject(args) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }
  const [sub = 'list', name, dirArg] = args;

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
            `Place project skills under ${style.path('<repo>/projects/<name>/skills/')}, then run ${style.cmd('agear project bind <name> <local-dir>')}.`,
          ], 'info'),
        ].join('\n'),
        projects: [],
      };
    }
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
      lines.push(`  ${icon.bullet()} ${style.bold(paddedName)}  ${bindingPart}  ${counts}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear project bind <name> <local-dir>')} then ${style.cmd('agear apply --adopt')}.`,
    ], 'info'));
    return { text: lines.join('\n'), projects: names };
  }

  if (sub === 'bind') {
    if (!name || !dirArg) {
      throw new Error('Usage: agear project bind <project-name> <local-directory>');
    }
    const localDir = resolvePathArg(dirArg);
    if (!existsSync(localDir) || !lstatSync(localDir).isDirectory()) {
      throw new Error(`Local project directory does not exist: ${localDir}`);
    }
    const repoProjects = discoverRepoProjects(cfg.repoPath);
    const existsInRepo = repoProjects.some(p => p.name === name);
    const next = saveConfig({
      ...cfg,
      projects: { ...(cfg.projects ?? {}), [name]: localDir },
    });
    const lines = [
      `${icon.ok()} ${style.green(`Bound project "${name}"`)} ${icon.arrow()} ${style.path(localDir)}${style.dim('.')}`,
    ];
    if (!existsInRepo) {
      lines.push(`${icon.warn()} ${style.yellow(`Note: projects/${name}/ does not exist in the repo yet.`)}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear apply --adopt')} to project skills, extensions, files, and .agents/skills.json.`,
    ], 'info'));
    return {
      text: lines.join('\n'),
      config: next,
    };
  }

  if (sub === 'unbind') {
    if (!name) throw new Error('Usage: agear project unbind <project-name>');
    const nextProjects = { ...(cfg.projects ?? {}) };
    if (!Object.hasOwn(nextProjects, name)) {
      return {
        text: `${icon.info()} ${style.dim(`Project "${name}" is not bound on this machine.`)}`,
        config: cfg,
      };
    }
    delete nextProjects[name];
    const next = saveConfig({ ...cfg, projects: nextProjects });
    return {
      text: `${icon.ok()} ${style.green(`Unbound project "${name}"`)} ${style.dim('on this machine (local files left untouched).')}`,
      config: next,
    };
  }

  throw new Error('Usage: agear project [list | bind <name> <local-dir> | unbind <name>]');
}
