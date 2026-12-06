import { existsSync, lstatSync } from 'node:fs';
import { loadConfig, resolvePathArg, saveConfig } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { discoverRepoProjects } from '../hosts/projects.mjs';

export function runProject(args) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }
  const [sub = 'list', name, dirArg] = args;

  if (sub === 'list' || sub === 'ls') {
    const repoProjects = discoverRepoProjects(cfg.repoPath);
    const bindings = cfg.projects ?? {};
    const names = [...new Set([...repoProjects.map(p => p.name), ...Object.keys(bindings)])].sort();
    if (!names.length) {
      return {
        text: 'No project-scoped entries in <repo>/projects/ yet.\nPlace project skills under <repo>/projects/<name>/skills/, then run `agent-sync project bind <name> <local-dir>`.',
        projects: [],
      };
    }
    const byName = new Map(repoProjects.map(p => [p.name, p]));
    const lines = [`Projects (${names.length}):`];
    for (const n of names) {
      const p = byName.get(n);
      const bound = bindings[n];
      const counts = p
        ? `${p.skills.length} skills, ${p.ompExtensions.length} omp-ext, ${p.files.length} files`
        : 'missing in repo';
      lines.push(`  - ${n}: ${bound ? `bound -> ${bound}` : '(unbound on this machine)'} (${counts})`);
    }
    lines.push('', 'Next: `agent-sync project bind <name> <local-dir>` then `agent-sync apply --adopt`.');
    return { text: lines.join('\n'), projects: names };
  }

  if (sub === 'bind') {
    if (!name || !dirArg) {
      throw new Error('Usage: agent-sync project bind <project-name> <local-directory>');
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
    const warn = existsInRepo ? '' : `\nNote: projects/${name}/ does not exist in the repo yet.`;
    return {
      text: `Bound project "${name}" -> ${localDir}.${warn}\nNext: run \`agent-sync apply --adopt\` to project skills, extensions, files, and .agents/skills.json.`,
      config: next,
    };
  }

  if (sub === 'unbind') {
    if (!name) throw new Error('Usage: agent-sync project unbind <project-name>');
    const nextProjects = { ...(cfg.projects ?? {}) };
    if (!Object.hasOwn(nextProjects, name)) {
      return { text: `Project "${name}" is not bound on this machine.`, config: cfg };
    }
    delete nextProjects[name];
    const next = saveConfig({ ...cfg, projects: nextProjects });
    return { text: `Unbound project "${name}" on this machine (local files left untouched).`, config: next };
  }

  throw new Error('Usage: agent-sync project [list | bind <name> <local-dir> | unbind <name>]');
}
