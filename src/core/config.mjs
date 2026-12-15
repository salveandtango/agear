import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const SUPPORTED_HOSTS = ['omp', 'pi', 'dsh-tui', 'codex', 'opencode'];

export const DEFAULT_CONFIG = Object.freeze({
  version: 2,
  repoPath: null,
  remote: 'origin',
  branch: 'main',
  hosts: 'auto',
  skillTargets: null,
  projects: {},
  ai: {
    provider: 'auto',
    model: null,
    command: null,
  },
});

export function userHome() {
  return process.env.HOME ? resolve(process.env.HOME) : homedir();
}

export function xdgConfigBase() {
  return process.env.XDG_CONFIG_HOME
    ? resolve(process.env.XDG_CONFIG_HOME)
    : join(userHome(), '.config');
}

export function xdgStateBase() {
  return process.env.XDG_STATE_HOME
    ? resolve(process.env.XDG_STATE_HOME)
    : join(userHome(), '.local', 'state');
}

function resolveBrandDir(base, markerFiles) {
  const preferred = join(base, 'agear');
  if (existsSync(preferred)) return preferred;
  const legacy = join(base, 'agent-sync');
  if (markerFiles.some(name => existsSync(join(legacy, name)))) {
    return legacy;
  }
  return preferred;
}

export function configDir() {
  return resolveBrandDir(xdgConfigBase(), ['v2-config.json', 'secrets.env']);
}

export function stateDir() {
  return resolveBrandDir(xdgStateBase(), ['repo', 'v2-applied.json']);
}

export function configFile() {
  return join(configDir(), 'v2-config.json');
}

export function appliedFile() {
  return join(stateDir(), 'v2-applied.json');
}

export function defaultRepoDir() {
  return join(stateDir(), 'repo');
}

export function skillsTargetDir() {
  const envDir = process.env.AGEAR_SKILLS_DIR || process.env.AGENT_SYNC_SKILLS_DIR;
  if (envDir) {
    return resolve(envDir);
  }
  return join(userHome(), '.agents', 'skills');
}

/**
 * Well-known Agent Skill directories with detection status on this machine.
 */
export function knownSkillTargets() {
  const home = userHome();
  const xdgConfig = process.env.XDG_CONFIG_HOME
    ? resolve(expandHome(process.env.XDG_CONFIG_HOME))
    : join(home, '.config');
  const candidates = [
    {
      alias: 'agents',
      path: skillsTargetDir(),
      tools: 'OMP / Pi / DSH-TUI / Codex / Antigravity',
      detectRoots: [join(home, '.agents'), join(home, '.omp'), join(home, '.codex'), join(home, '.pi'), join(home, '.dsh')],
    },
    {
      alias: 'claude',
      path: join(home, '.claude', 'skills'),
      tools: 'Claude Code',
      detectRoots: [join(home, '.claude')],
    },
    {
      alias: 'opencode',
      path: join(xdgConfig, 'opencode', 'skills'),
      tools: 'OpenCode',
      detectRoots: [join(xdgConfig, 'opencode'), join(home, '.opencode')],
    },
    {
      alias: 'openclaw',
      path: join(home, '.openclaw', 'workspace', 'skills'),
      tools: 'OpenClaw',
      detectRoots: [join(home, '.openclaw')],
    },
  ];
  return candidates.map(c => ({
    ...c,
    detected: existsSync(c.path) || c.detectRoots.some(r => existsSync(r)),
  }));
}

export function expandHome(input) {
  if (typeof input !== 'string' || !input) return input;
  if (input === '~') return userHome();
  if (input.startsWith('~/')) return join(userHome(), input.slice(2));
  return input;
}

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory()) {
    throw new Error(`Expected directory but found non-directory: ${dir}`);
  }
  return dir;
}

export function writeJsonAtomic(filePath, data, mode = 0o600) {
  const dir = dirname(filePath);
  ensurePrivateDir(dir);
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode, flag: 'wx' });
    chmodSync(tmp, mode);
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function loadConfig() {
  const file = configFile();
  let stored = {};
  if (existsSync(file)) {
    try {
      stored = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`Invalid agear config at ${file}: ${error.message}`);
    }
  }
  const merged = {
    ...DEFAULT_CONFIG,
    ...stored,
    ai: {
      ...DEFAULT_CONFIG.ai,
      ...(stored.ai && typeof stored.ai === 'object' ? stored.ai : {}),
    },
  };
  const envRepo = process.env.AGEAR_REPO || process.env.AGENT_SYNC_REPO;
  const repoPath = envRepo
    ? resolve(expandHome(envRepo))
    : merged.repoPath
      ? resolve(expandHome(merged.repoPath))
      : defaultRepoDir();
  const skillTargets = Array.isArray(merged.skillTargets) && merged.skillTargets.length
    ? merged.skillTargets.map(t => resolve(expandHome(t)))
    : [skillsTargetDir()];
  const projects = {};
  if (stored.projects && typeof stored.projects === 'object' && !Array.isArray(stored.projects)) {
    for (const [name, dir] of Object.entries(stored.projects)) {
      if (typeof dir === 'string' && dir.trim()) {
        projects[name] = resolve(expandHome(dir));
      }
    }
  }
  return { ...merged, repoPath, skillTargets, projects };
}

export function saveConfig(next) {
  const projects = {};
  if (next.projects && typeof next.projects === 'object' && !Array.isArray(next.projects)) {
    for (const [name, dir] of Object.entries(next.projects).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (typeof dir === 'string' && dir.trim()) {
        projects[name] = resolve(expandHome(dir));
      }
    }
  }
  const normalized = {
    version: 2,
    repoPath: next.repoPath ? resolve(expandHome(next.repoPath)) : defaultRepoDir(),
    remote: typeof next.remote === 'string' && next.remote.trim() ? next.remote.trim() : 'origin',
    branch: typeof next.branch === 'string' && next.branch.trim() ? next.branch.trim() : 'main',
    hosts: next.hosts === 'auto' || Array.isArray(next.hosts) ? next.hosts : 'auto',
    skillTargets: Array.isArray(next.skillTargets) && next.skillTargets.length
      ? [...new Set(next.skillTargets.map(t => resolve(expandHome(t))))]
      : null,
    projects,
    ai: {
      provider: next.ai?.provider ?? 'auto',
      model: next.ai?.model ?? null,
      command: next.ai?.command ?? null,
    },
  };
  writeJsonAtomic(configFile(), normalized);
  return {
    ...normalized,
    skillTargets: normalized.skillTargets ?? [skillsTargetDir()],
  };
}

export function loadApplied() {
  const file = appliedFile();
  if (!existsSync(file)) {
    return { version: 1, skills: {}, extensions: {}, projects: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: 1,
      skills: raw.skills && typeof raw.skills === 'object' ? raw.skills : {},
      extensions: raw.extensions && typeof raw.extensions === 'object' ? raw.extensions : {},
      projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
    };
  } catch (error) {
    throw new Error(`Invalid applied ledger at ${file}: ${error.message}`);
  }
}

export function saveApplied(ledger) {
  const clean = {
    version: 1,
    skills: ledger.skills ?? {},
    extensions: ledger.extensions ?? {},
    projects: ledger.projects ?? {},
  };
  writeJsonAtomic(appliedFile(), clean);
  return clean;
}

export function hostPaths() {
  const home = userHome();
  const piDir = process.env.PI_CODING_AGENT_DIR
    ? resolve(expandHome(process.env.PI_CODING_AGENT_DIR))
    : join(home, '.pi', 'agent');
  const dshHome = process.env.DSH_HOME
    ? resolve(expandHome(process.env.DSH_HOME))
    : join(home, '.dsh');
  const codexHome = process.env.CODEX_HOME
    ? resolve(expandHome(process.env.CODEX_HOME))
    : join(home, '.codex');
  const ompHome = join(home, '.omp');
  const opencodeDir = process.env.OPENCODE_CONFIG_DIR
    ? resolve(expandHome(process.env.OPENCODE_CONFIG_DIR))
    : join(process.env.XDG_CONFIG_HOME ? resolve(expandHome(process.env.XDG_CONFIG_HOME)) : join(home, '.config'), 'opencode');
  return {
    home,
    piDir,
    piSettings: join(piDir, 'settings.json'),
    dshHome,
    dshProfile: join(dshHome, 'profiles', 'dsh-tui'),
    codexHome,
    codexCache: join(codexHome, 'plugins', 'cache'),
    ompHome,
    ompPlugins: join(ompHome, 'plugins'),
    ompLock: join(ompHome, 'plugins', 'omp-plugins.lock.json'),
    ompAgentExtensions: join(ompHome, 'agent', 'extensions'),
    opencodeDir,
    opencodeConfig: join(opencodeDir, 'opencode.json'),
  };
}

export function resolvePathArg(value) {
  const expanded = expandHome(value);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
}
