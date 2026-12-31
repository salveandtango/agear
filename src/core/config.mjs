import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { AgearError, EXIT_CODES } from './errors.mjs';
import { checkGitInstalled, isGitRepo } from './git.mjs';
import { isValidProjectName } from './safety.mjs';
import { isHostCliAvailable } from '../hosts/common.mjs';

export const SUPPORTED_HOSTS = ['omp', 'pi', 'dsh-tui', 'codex', 'opencode'];

export const SYNC_MODES = Object.freeze(['read-write', 'read-only']);

export function normalizeSyncMode(value) {
  const trimmed = String(value ?? '').trim();
  if (SYNC_MODES.includes(trimmed)) return trimmed;
  throw new AgearError(
    `Invalid syncMode "${trimmed}". Expected "read-write" or "read-only".`,
    {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_CONFIG_VALUE',
      suppressPrefix: true,
    },
  );
}

export const PROJECT_SKILL_TARGET_PRESETS = Object.freeze([
  {
    alias: 'agents',
    rel: '.agents/skills',
    tools: 'OMP / Pi / DSH-TUI / Codex / Antigravity',
    detectDir: '.agents',
  },
  {
    alias: 'claude',
    rel: '.claude/skills',
    tools: 'Claude Code',
    detectDir: '.claude',
    globalSuffix: '/.claude/skills',
  },
  {
    alias: 'opencode',
    rel: '.opencode/skills',
    tools: 'OpenCode',
    detectDir: '.opencode',
    globalSuffix: '/opencode/skills',
  },
  {
    alias: 'cursor',
    rel: '.cursor/skills',
    tools: 'Cursor',
    detectDir: '.cursor',
    globalSuffix: '/.cursor/skills',
  },
  {
    alias: 'cline',
    rel: '.cline/skills',
    tools: 'Cline',
    detectDir: '.cline',
    globalSuffix: '/.cline/skills',
  },
  {
    alias: 'copilot',
    rel: '.github/skills',
    tools: 'GitHub Copilot',
    detectDir: '.github/skills',
    globalSuffix: '/.copilot/skills',
  },
  {
    alias: 'roo',
    rel: '.roo/skills',
    tools: 'Roo Code',
    detectDir: '.roo',
    globalSuffix: '/.roo/skills',
  },
  {
    alias: 'codebuddy',
    rel: '.codebuddy/skills',
    tools: 'CodeBuddy',
    detectDir: '.codebuddy',
    globalSuffix: '/.codebuddy/skills',
  },
]);

export const DEFAULT_CONFIG = Object.freeze({
  version: 2,
  repoPath: null,
  remote: 'origin',
  branch: 'main',
  syncMode: 'read-write',
  tools: null,
  hosts: 'auto',
  skillTargets: null,
  projects: {},
  projectSkillTargets: {},
  ignoredSkills: [],
  sources: {},
});

const IGNORE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/u;
const IGNORE_PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;

/**
 * Normalize one machine-local ignore entry: `<skill-id>` (any scope), `skill/<id>` (alias of `<id>`),
 * or `project/<name>/<id>` (one bound project only). Throws on invalid input.
 */
export function normalizeIgnoredSkillEntry(raw) {
  const clean = String(raw ?? '').trim().replace(/^\/+|\/+$/gu, '');
  if (!clean) throw new Error('Ignore entry cannot be empty.');
  const parts = clean.split('/');
  if (parts.length === 1 && IGNORE_ID_PATTERN.test(parts[0])) return parts[0];
  if (parts.length === 2 && parts[0] === 'skill' && IGNORE_ID_PATTERN.test(parts[1])) return parts[1];
  if (parts.length === 3 && parts[0] === 'project'
    && IGNORE_PROJECT_PATTERN.test(parts[1]) && parts[1] !== '.' && parts[1] !== '..'
    && IGNORE_ID_PATTERN.test(parts[2])) {
    return `project/${parts[1]}/${parts[2]}`;
  }
  throw new Error(`Invalid ignore entry "${raw}". Use <skill-id> or project/<name>/<skill-id>.`);
}

export function normalizeIgnoredSkillsList(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const entry of list) {
    try {
      out.add(normalizeIgnoredSkillEntry(entry));
    } catch {
      // drop invalid stored entries silently
    }
  }
  return [...out].sort();
}

/**
 * True when a skill is on this machine's ignore list. A bare `<id>` matches the id in every scope
 * (global skill targets and all bound projects); `project/<name>/<id>` matches one project only.
 */
export function isSkillIgnored(ignoredSkills, { id, project = null } = {}) {
  if (!Array.isArray(ignoredSkills) || !ignoredSkills.length || !id) return false;
  if (ignoredSkills.includes(id)) return true;
  return Boolean(project && ignoredSkills.includes(`project/${project}/${id}`));
}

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

export function configDir() {
  return join(xdgConfigBase(), 'agear');
}

export function stateDir() {
  return join(xdgStateBase(), 'agear');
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

export function sourcesDir() {
  return join(stateDir(), 'sources');
}

export function skillsTargetDir() {
  const envDir = process.env.AGEAR_SKILLS_DIR;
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
      alias: 'cursor',
      path: join(home, '.cursor', 'skills'),
      tools: 'Cursor',
      detectRoots: [join(home, '.cursor')],
    },
    {
      alias: 'openclaw',
      path: join(home, '.openclaw', 'workspace', 'skills'),
      tools: 'OpenClaw',
      detectRoots: [join(home, '.openclaw')],
    },
    {
      alias: 'cline',
      path: join(home, '.cline', 'skills'),
      tools: 'Cline',
      detectRoots: [join(home, '.cline')],
    },
    {
      alias: 'copilot',
      path: join(home, '.copilot', 'skills'),
      tools: 'GitHub Copilot',
      detectRoots: [join(home, '.copilot')],
    },
    {
      alias: 'roo',
      path: join(home, '.roo', 'skills'),
      tools: 'Roo Code',
      detectRoots: [join(home, '.roo')],
    },
    {
      alias: 'codebuddy',
      path: join(home, '.codebuddy', 'skills'),
      tools: 'CodeBuddy',
      detectRoots: [join(home, '.codebuddy')],
    },
  ];
  return candidates.map(c => ({
    ...c,
    detected: existsSync(c.path) || c.detectRoots.some(r => existsSync(r)),
  }));
}

/**
 * Unified catalog of supported AI tools. Selecting tools once derives global skill directories,
 * project skill subdirectories, and extension hosts automatically.
 */
export function knownAiTools() {
  const home = userHome();
  const xdgConfig = process.env.XDG_CONFIG_HOME
    ? resolve(expandHome(process.env.XDG_CONFIG_HOME))
    : join(home, '.config');
  const agentsDir = skillsTargetDir();
  const entries = [
    {
      id: 'claude',
      name: 'Claude Code',
      aliases: ['claude', 'claude-code'],
      skillTarget: join(home, '.claude', 'skills'),
      projectRel: '.claude/skills',
      host: null,
      detectRoots: [join(home, '.claude')],
    },
    {
      id: 'codex',
      name: 'Codex',
      aliases: ['codex'],
      skillTarget: agentsDir,
      projectRel: '.agents/skills',
      host: 'codex',
      detectRoots: [join(home, '.codex')],
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      aliases: ['opencode'],
      skillTarget: join(xdgConfig, 'opencode', 'skills'),
      projectRel: '.opencode/skills',
      host: 'opencode',
      detectRoots: [join(xdgConfig, 'opencode'), join(home, '.opencode')],
    },
    {
      id: 'cursor',
      name: 'Cursor',
      aliases: ['cursor'],
      skillTarget: join(home, '.cursor', 'skills'),
      projectRel: '.cursor/skills',
      host: null,
      detectRoots: [join(home, '.cursor')],
    },
    {
      id: 'omp',
      name: 'OMP',
      aliases: ['omp'],
      skillTarget: agentsDir,
      projectRel: '.agents/skills',
      host: 'omp',
      detectRoots: [join(home, '.omp')],
    },
    {
      id: 'pi',
      name: 'Pi',
      aliases: ['pi'],
      skillTarget: agentsDir,
      projectRel: '.agents/skills',
      host: 'pi',
      detectRoots: [join(home, '.pi')],
    },
    {
      id: 'dsh-tui',
      name: 'DSH-TUI',
      aliases: ['dsh-tui', 'dsh'],
      skillTarget: agentsDir,
      projectRel: '.agents/skills',
      host: 'dsh-tui',
      detectRoots: [join(home, '.dsh')],
    },
    {
      id: 'openclaw',
      name: 'OpenClaw',
      aliases: ['openclaw'],
      skillTarget: join(home, '.openclaw', 'workspace', 'skills'),
      projectRel: null,
      host: null,
      detectRoots: [join(home, '.openclaw')],
    },
    {
      id: 'cline',
      name: 'Cline',
      aliases: ['cline'],
      skillTarget: join(home, '.cline', 'skills'),
      projectRel: '.cline/skills',
      host: null,
      detectRoots: [join(home, '.cline')],
    },
    {
      id: 'copilot',
      name: 'GitHub Copilot',
      aliases: ['copilot', 'github-copilot'],
      skillTarget: join(home, '.copilot', 'skills'),
      projectRel: '.github/skills',
      host: null,
      detectRoots: [join(home, '.copilot')],
    },
    {
      id: 'roo',
      name: 'Roo Code',
      aliases: ['roo', 'roo-code', 'roocode'],
      skillTarget: join(home, '.roo', 'skills'),
      projectRel: '.roo/skills',
      host: null,
      detectRoots: [join(home, '.roo')],
    },
    {
      id: 'codebuddy',
      name: 'CodeBuddy',
      aliases: ['codebuddy', 'code-buddy'],
      skillTarget: join(home, '.codebuddy', 'skills'),
      projectRel: '.codebuddy/skills',
      host: null,
      detectRoots: [join(home, '.codebuddy')],
    },
  ];
  return entries.map(e => {
    const sharedAgentsDir = e.skillTarget === agentsDir;
    const hasDedicatedSkillDir = !sharedAgentsDir && existsSync(e.skillTarget);
    const hasDetectRoot = e.detectRoots.some(r => existsSync(r));
    const hasCli = e.host ? isHostCliAvailable(e.host) : false;
    return {
      ...e,
      detected: hasDedicatedSkillDir || hasDetectRoot || hasCli,
    };
  });
}

/**
 * Derive global skillTargets, extension hosts, and project skill subdirs from selected AI tool IDs.
 */
export function deriveTargetsFromTools(toolIds, catalog = knownAiTools()) {
  const byId = new Map(catalog.map(t => [t.id, t]));
  const selected = [];
  const seen = new Set();
  for (const raw of toolIds ?? []) {
    const key = String(raw).trim().toLowerCase();
    const match = byId.get(key) ?? catalog.find(t => t.aliases.includes(key));
    if (!match) {
      throw new Error(`Unknown AI tool "${raw}". Supported: ${catalog.map(t => t.id).join(', ')}`);
    }
    if (!seen.has(match.id)) {
      seen.add(match.id);
      selected.push(match);
    }
  }
  const skillTargets = [...new Set(selected.map(t => t.skillTarget).filter(Boolean))];
  const hosts = [...new Set(selected.map(t => t.host).filter(Boolean))];
  const projectSkillRels = [...new Set(selected.map(t => t.projectRel).filter(Boolean))];
  return {
    tools: selected.map(t => t.id),
    skillTargets: skillTargets.length ? skillTargets : [skillsTargetDir()],
    hosts,
    projectSkillRels: projectSkillRels.length ? projectSkillRels : ['.agents/skills'],
  };
}

export function inferSelectedAiTools(cfg, catalog = knownAiTools()) {
  if (Array.isArray(cfg?.tools) && cfg.tools.length) {
    const knownIds = new Set(catalog.map(t => t.id));
    return cfg.tools.filter(id => knownIds.has(id));
  }
  const activeTargets = new Set(cfg?.skillTargets ?? [skillsTargetDir()]);
  const hosts = cfg?.hosts;
  const out = [];
  for (const tool of catalog) {
    if (tool.host) {
      const hostActive = Array.isArray(hosts) ? hosts.includes(tool.host) : tool.detected;
      if (hostActive && activeTargets.has(tool.skillTarget)) out.push(tool.id);
    } else if (activeTargets.has(tool.skillTarget)) {
      out.push(tool.id);
    }
  }
  return out;
}

export function expandHome(input) {
  if (typeof input !== 'string' || !input) return input;
  if (input === '~') return userHome();
  if (input.startsWith('~/')) return join(userHome(), input.slice(2));
  return input;
}

/**
 * Normalize a project skill subdirectory token (preset alias, relative path, or inside-project path)
 * into a POSIX relative path strictly contained inside the project root.
 */
export function normalizeProjectSkillTargetRel(token, localDir = null) {
  const clean = String(token ?? '').trim();
  if (!clean) {
    throw new Error('Project skill directory cannot be empty.');
  }
  const byAlias = PROJECT_SKILL_TARGET_PRESETS.find(p => p.alias === clean.toLowerCase());
  if (byAlias) return byAlias.rel;

  let relInput = clean;
  const looksHomeOrAbs = clean === '~' || clean.startsWith('~/') || clean.startsWith('~\\')
    || isAbsolute(clean) || /^[A-Za-z]:[\\/]/u.test(clean);
  if (looksHomeOrAbs) {
    if (!localDir) {
      throw new Error(`Absolute project skill path "${clean}" requires a bound project directory; use a relative path inside the project instead.`);
    }
    const rootAbs = resolve(expandHome(localDir));
    const abs = resolve(expandHome(clean));
    const relFromRoot = relative(rootAbs, abs).replace(/\\/gu, '/');
    if (!relFromRoot || relFromRoot === '.' || relFromRoot.startsWith('../') || relFromRoot === '..' || isAbsolute(relFromRoot)) {
      throw new Error(`Project skill directory "${clean}" must stay inside project root (${rootAbs}).`);
    }
    relInput = relFromRoot;
  }

  const normalized = relInput
    .replace(/\\/gu, '/')
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
    .replace(/\/{2,}/gu, '/');

  if (!normalized || normalized === '.') {
    throw new Error(`Invalid project skill directory "${clean}": cannot be project root ".".`);
  }
  if (normalized.startsWith('/')) {
    throw new Error(`Project skill directory "${clean}" must be relative to the project root.`);
  }
  const segments = normalized.split('/');
  if (segments.some(s => !s || s === '.' || s === '..')) {
    throw new Error(`Project skill directory "${clean}" cannot contain ".." or empty path segments.`);
  }
  if (segments[0] === '.git') {
    throw new Error(`Project skill directory "${clean}" cannot target ".git".`);
  }
  return normalized;
}

/**
 * Parse a CLI/TUI project skill-dirs specification ("auto", aliases, paths, or +alias/-alias).
 */
export function parseProjectSkillTargetsValue(value, localDir = null, currentRels = []) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    throw new Error('Provide at least one preset alias, relative path, +dir/-dir, or "auto".');
  }
  if (trimmed === 'auto' || trimmed === 'default') return null;

  const tokens = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  if (!tokens.length) {
    throw new Error('Provide at least one preset alias, relative path, +dir/-dir, or "auto".');
  }

  const isIncremental = tokens.every(t => t.startsWith('+') || t.startsWith('-'));
  if (isIncremental) {
    const set = new Set((currentRels ?? []).map(r => normalizeProjectSkillTargetRel(r, localDir)));
    for (const token of tokens) {
      const op = token[0];
      const rel = normalizeProjectSkillTargetRel(token.slice(1), localDir);
      if (op === '+') set.add(rel);
      else set.delete(rel);
    }
    if (!set.size) {
      throw new Error('Cannot remove all project skill directories; keep at least one directory or use "auto".');
    }
    return [...set];
  }

  return [...new Set(tokens.map(t => normalizeProjectSkillTargetRel(t, localDir)))];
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
  // Legacy `ai` field in older configs is ignored intentionally.
  const { ai: _legacyAi, ...restStored } = (stored && typeof stored === 'object' ? stored : {});
  const merged = {
    ...DEFAULT_CONFIG,
    ...restStored,
  };
  const envRepo = process.env.AGEAR_REPO;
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
      if (!isValidProjectName(name)) continue;
      if (typeof dir === 'string' && dir.trim()) {
        projects[name] = resolve(expandHome(dir));
      }
    }
  }
  const projectSkillTargets = normalizeProjectSkillTargetMap(stored.projectSkillTargets);
  const ignoredSkills = normalizeIgnoredSkillsList(stored.ignoredSkills);
  const syncMode = stored.syncMode === 'read-only' ? 'read-only' : 'read-write';
  const tools = Array.isArray(stored.tools) ? [...new Set(stored.tools.map(String).filter(Boolean))] : null;
  const aiAssist = normalizeAiAssist(stored.aiAssist);
  const sources = normalizeSourcesMap(stored.sources);
  return {
    ...merged,
    repoPath,
    syncMode,
    tools,
    skillTargets,
    projects,
    projectSkillTargets,
    ignoredSkills,
    sources,
    ...(aiAssist ? { aiAssist } : {}),
  };
}

function normalizeSourceEntry(id, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entryId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : id;
  const repo = typeof raw.repo === 'string' && raw.repo.trim() ? raw.repo.trim() : null;
  if (!entryId || !repo) return null;
  const branch = typeof raw.branch === 'string' && raw.branch.trim() ? raw.branch.trim() : 'main';
  const mode = raw.mode === 'read-write' ? 'read-write' : 'read-only';
  const scope = raw.scope === 'project' ? 'project' : 'global';
  const origin = raw.origin === 'detached-project' ? 'detached-project' : 'join';
  const joinedAt = typeof raw.joinedAt === 'string' && raw.joinedAt.trim() ? raw.joinedAt.trim() : new Date().toISOString();
  const out = { id: entryId, repo, branch, mode, scope, origin, joinedAt };
  if (typeof raw.project === 'string' && raw.project.trim() && isValidProjectName(raw.project.trim())) {
    out.project = raw.project.trim();
  }
  if (typeof raw.projectDir === 'string' && raw.projectDir.trim()) {
    out.projectDir = resolve(expandHome(raw.projectDir.trim()));
  }
  if (typeof raw.name === 'string' && raw.name.trim()) {
    out.name = raw.name.trim();
  }
  if (typeof raw.kind === 'string' && (raw.kind === 'project' || raw.kind === 'share')) {
    out.kind = raw.kind;
  }
  return out;
}

function normalizeSourcesMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [id, entry] of Object.entries(rawMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const clean = normalizeSourceEntry(id, entry);
    if (clean) out[clean.id] = clean;
  }
  return out;
}

function normalizeAiAssist(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const preferredCli = typeof raw.preferredCli === 'string' && raw.preferredCli.trim()
    ? raw.preferredCli.trim().toLowerCase()
    : null;
  if (!preferredCli) return null;
  return { preferredCli };
}

function normalizeProjectSkillTargetMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
  for (const [name, rels] of Object.entries(rawMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isValidProjectName(name) || !Array.isArray(rels)) continue;
    const clean = [];
    for (const r of rels) {
      if (typeof r !== 'string' || !r.trim()) continue;
      try {
        clean.push(normalizeProjectSkillTargetRel(r));
      } catch {
        // ignore invalid stored relative target
      }
    }
    const uniq = [...new Set(clean)];
    if (uniq.length) out[name] = uniq;
  }
  return out;
}

export function saveConfig(next) {
  const projects = {};
  if (next.projects && typeof next.projects === 'object' && !Array.isArray(next.projects)) {
    for (const [name, dir] of Object.entries(next.projects).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (!isValidProjectName(name)) continue;
      if (typeof dir === 'string' && dir.trim()) {
        projects[name] = resolve(expandHome(dir));
      }
    }
  }
  const projectSkillTargets = normalizeProjectSkillTargetMap(next.projectSkillTargets);
  const ignoredSkills = normalizeIgnoredSkillsList(next.ignoredSkills);
  const syncMode = next.syncMode === 'read-only' ? 'read-only' : 'read-write';
  const tools = Array.isArray(next.tools) && next.tools.length
    ? [...new Set(next.tools.map(String).filter(Boolean))]
    : null;
  const aiAssist = normalizeAiAssist(next.aiAssist);
  const sources = normalizeSourcesMap(next.sources);
  const normalized = {
    version: 2,
    repoPath: next.repoPath ? resolve(expandHome(next.repoPath)) : defaultRepoDir(),
    remote: typeof next.remote === 'string' && next.remote.trim() ? next.remote.trim() : 'origin',
    branch: typeof next.branch === 'string' && next.branch.trim() ? next.branch.trim() : 'main',
    syncMode,
    ...(tools ? { tools } : {}),
    hosts: next.hosts === 'auto' || Array.isArray(next.hosts) ? next.hosts : 'auto',
    skillTargets: Array.isArray(next.skillTargets) && next.skillTargets.length
      ? [...new Set(next.skillTargets.map(t => resolve(expandHome(t))))]
      : null,
    projects,
    ...(Object.keys(projectSkillTargets).length ? { projectSkillTargets } : {}),
    ...(ignoredSkills.length ? { ignoredSkills } : {}),
    ...(Object.keys(sources).length ? { sources } : {}),
    ...(aiAssist ? { aiAssist } : {}),
  };
  writeJsonAtomic(configFile(), normalized);
  return {
    ...normalized,
    syncMode,
    tools,
    projectSkillTargets,
    ignoredSkills,
    sources,
    ...(aiAssist ? { aiAssist } : {}),
    skillTargets: normalized.skillTargets ?? [skillsTargetDir()],
  };
}

export function loadApplied() {
  const file = appliedFile();
  if (!existsSync(file)) {
    return { version: 1, skills: {}, extensions: {}, projects: {}, mcp: {}, sources: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: 1,
      skills: raw.skills && typeof raw.skills === 'object' ? raw.skills : {},
      extensions: raw.extensions && typeof raw.extensions === 'object' ? raw.extensions : {},
      projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
      mcp: raw.mcp && typeof raw.mcp === 'object' && !Array.isArray(raw.mcp) ? raw.mcp : {},
      sources: raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources) ? raw.sources : {},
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
    mcp: ledger.mcp ?? {},
    sources: ledger.sources ?? {},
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

export function assertWorkspaceInitialized(repoPath, { hint, env } = {}) {
  if (!isGitRepo(repoPath, { env })) {
    if (!checkGitInstalled(env)) {
      throw new AgearError('git is required on PATH.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'GIT_NOT_INSTALLED',
      });
    }
    throw new AgearError(hint || `Workspace is not initialized at ${repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }
}

export function resolvePathArg(value) {
  const expanded = expandHome(value);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
}
