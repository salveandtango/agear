import { AI_PROVIDERS, commandExists, createTerminalPromptIO } from '../ai/resolver.mjs';
import { knownSkillTargets, loadConfig, resolvePathArg, saveConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { getRemoteUrl, isGitRepo, setRemoteUrl, validateGitRemoteUrl } from '../core/git.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';

const CONFIG_KEYS = [
  { key: 'skillTargets', desc: 'Directories where shared Skills are symlinked (supports presets & +alias/-alias)' },
  { key: 'hosts', desc: 'Enabled host extension projectors (auto or comma-separated host list)' },
  { key: 'remote', desc: 'Git remote URL for syncing across machines (validated HTTPS/SSH/local bare path)' },
  { key: 'repo', desc: 'Local Git workspace directory path' },
  { key: 'branch', desc: 'Git branch name used for sync (default: main)' },
  { key: 'ai.provider', desc: 'CLI Agent used for merge conflicts (auto, omp, pi, codex)' },
  { key: 'ai.model', desc: 'Optional model override passed to the AI CLI (or "default")' },
  { key: 'ai.command', desc: 'Custom shell command reading merge prompt on stdin (or "none")' },
];

export function resolveSkillTargetToken(token, known = knownSkillTargets()) {
  const clean = token.trim();
  const byIndex = /^[1-9][0-9]*$/u.test(clean) ? known[Number(clean) - 1] : null;
  if (byIndex) return byIndex.path;
  const byAlias = known.find(k => k.alias === clean.toLowerCase());
  if (byAlias) return byAlias.path;
  return resolvePathArg(clean);
}

export function parseSkillTargetsValue(value, currentTargets, known = knownSkillTargets()) {
  const trimmed = value.trim();
  if (trimmed === 'default') return null;
  if (trimmed === 'all-detected') {
    const detected = known.filter(k => k.detected).map(k => k.path);
    return detected.length ? detected : [known[0].path];
  }

  const tokens = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  if (!tokens.length) {
    throw new Error('Provide at least one target alias/path, +alias, -alias, "all-detected", or "default".');
  }

  const isIncremental = tokens.every(t => t.startsWith('+') || t.startsWith('-'));
  if (isIncremental) {
    const set = new Set(currentTargets);
    for (const token of tokens) {
      const op = token[0];
      const targetPath = resolveSkillTargetToken(token.slice(1), known);
      if (op === '+') set.add(targetPath);
      else set.delete(targetPath);
    }
    if (!set.size) {
      throw new Error('Cannot remove all skillTargets; at least one target directory must remain.');
    }
    return [...set];
  }

  return [...new Set(tokens.map(t => resolveSkillTargetToken(t, known)))];
}

export function formatKeyGuide(key, cfg = loadConfig()) {
  if (key === 'skillTargets') {
    const known = knownSkillTargets();
    const activeSet = new Set(cfg.skillTargets);
    const rows = known.map((k, idx) => {
      const tags = [k.detected ? 'detected' : 'not found', activeSet.has(k.path) ? 'active' : null].filter(Boolean).join(', ');
      return `  [${idx + 1}] ${k.alias.padEnd(9)} ${k.path}  (${k.tools}) [${tags}]`;
    });
    return [
      `Current skillTargets: ${cfg.skillTargets.join(', ')}`,
      '',
      'Well-known & detected Agent Skill directories:',
      ...rows,
      '',
      'Examples:',
      '  agent-sync config set skillTargets agents,claude        # use aliases',
      '  agent-sync config set skillTargets +claude              # add Claude Code without losing existing targets',
      '  agent-sync config set skillTargets -claude              # remove Claude Code',
      '  agent-sync config set skillTargets all-detected         # enable all detected directories above',
      '  agent-sync config set skillTargets /custom/skills       # custom path',
      '  agent-sync config set skillTargets default              # reset to ~/.agents/skills only',
    ].join('\n');
  }

  if (key === 'remote') {
    const cur = isGitRepo(cfg.repoPath) ? getRemoteUrl(cfg.repoPath, cfg.remote) : null;
    return [
      `Current remote (${cfg.remote}): ${cur ?? '(not set)'}`,
      '',
      'Supported Git remote formats:',
      '  - HTTPS: https://github.com/<user>/<repo>.git',
      '  - SSH:   git@github.com:<user>/<repo>.git  or  ssh://user@host/path/repo.git',
      '  - Local: /absolute/path/to/bare-repo.git (must already exist)',
      '',
      'Example:',
      '  agent-sync config set remote https://github.com/<user>/<repo>.git',
    ].join('\n');
  }

  if (key === 'hosts') {
    const rows = SUPPORTED_HOSTS.map(h => `  - ${h.padEnd(9)} [${HOST_PROJECTORS[h].isAvailable() ? 'detected' : 'not detected'}]`);
    return [
      `Current hosts: ${Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts}`,
      '',
      'Supported host extension projectors:',
      ...rows,
      '',
      'Examples:',
      '  agent-sync config set hosts auto',
      '  agent-sync config set hosts omp,pi,codex,opencode',
    ].join('\n');
  }

  if (key === 'ai.provider') {
    const rows = AI_PROVIDERS.map(p => `  - ${p.padEnd(8)} [${commandExists(p) ? 'detected' : 'not detected'}]`);
    return [
      `Current ai.provider: ${cfg.ai.provider}`,
      '',
      'Supported AI conflict-merge CLI providers:',
      '  - auto     (automatically picks the first available CLI below)',
      ...rows,
      '',
      'Example:',
      '  agent-sync config set ai.provider omp',
    ].join('\n');
  }

  const info = CONFIG_KEYS.find(k => k.key === key);
  if (!info) {
    return [
      `Unknown config key "${key}".`,
      '',
      'Available keys:',
      ...CONFIG_KEYS.map(k => `  - ${k.key.padEnd(14)} ${k.desc}`),
    ].join('\n');
  }
  return `${info.key}: ${info.desc}\nUsage: agent-sync config set ${info.key} <value>`;
}

export function formatConfigHelp(sub, key) {
  const cfg = loadConfig();
  if (!sub) {
    return [
      'Usage: agent-sync config <subcommand> [args]',
      '',
      'Subcommands:',
      '  list                  Show all current settings',
      '  get <key>             Print the value of one setting',
      '  set [key] [value]     Update a setting (omit value for interactive guide)',
      '',
      'Keys:',
      ...CONFIG_KEYS.map(k => `  - ${k.key.padEnd(14)} ${k.desc}`),
      '',
      'Tip: run `agent-sync config set <key> -h` to see detected options for any key.',
    ].join('\n');
  }
  if (sub === 'list') {
    return 'Usage: agent-sync config list\nShow all configured workspace, host, skillTargets, and AI merge settings.';
  }
  if (sub === 'get') {
    if (key) {
      const info = CONFIG_KEYS.find(k => k.key === key);
      if (info) return `Usage: agent-sync config get ${info.key}\n${info.desc}`;
    }
    return [
      'Usage: agent-sync config get <key>',
      '',
      'Available keys:',
      ...CONFIG_KEYS.map(k => `  - ${k.key.padEnd(14)} ${k.desc}`),
    ].join('\n');
  }
  if (sub === 'set') {
    if (key) return formatKeyGuide(key, cfg);
    return [
      'Usage: agent-sync config set [key] [value]',
      '',
      'Omit [value] in an interactive terminal to choose from detected options.',
      'Pass `-h` after a key (e.g. `agent-sync config set skillTargets -h`) to inspect options without prompting.',
      '',
      'Available keys:',
      ...CONFIG_KEYS.map(k => `  - ${k.key.padEnd(14)} ${k.desc}`),
    ].join('\n');
  }
  return formatConfigHelp(null, null);
}

export async function runConfig(args, opts = {}) {
  const cfg = loadConfig();
  const [sub = 'list', key, ...rest] = args;

  if (sub === 'list') {
    const remoteUrl = isGitRepo(cfg.repoPath) ? getRemoteUrl(cfg.repoPath, cfg.remote) : null;
    const lines = [
      `repo: ${cfg.repoPath}`,
      `remote: ${remoteUrl ?? '(not set)'} (name: ${cfg.remote})`,
      `branch: ${cfg.branch}`,
      `hosts: ${Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts}`,
      `skillTargets: ${cfg.skillTargets.join(',')}`,
      `ai.provider: ${cfg.ai.provider}`,
      `ai.model: ${cfg.ai.model ?? '(default)'}`,
      `ai.command: ${cfg.ai.command ?? '(none)'}`,
      '',
      'Tip: run `agent-sync config set <key>` without a value to see detected options and examples.',
    ];
    return { text: lines.join('\n'), config: cfg };
  }

  if (sub === 'get') {
    if (!key) throw new Error('Usage: agent-sync config get <repo|remote|branch|hosts|skillTargets|ai.provider|ai.model|ai.command>');
    const map = {
      repo: cfg.repoPath,
      remote: isGitRepo(cfg.repoPath) ? (getRemoteUrl(cfg.repoPath, cfg.remote) ?? '') : '',
      branch: cfg.branch,
      hosts: Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts,
      skillTargets: cfg.skillTargets.join(','),
      'ai.provider': cfg.ai.provider,
      'ai.model': cfg.ai.model ?? '',
      'ai.command': cfg.ai.command ?? '',
    };
    if (!Object.hasOwn(map, key)) throw new Error(`Unknown config key: ${key}`);
    return { text: String(map[key]), value: map[key] };
  }

  if (sub === 'set') {
    if (!key) {
      return {
        text: [
          'Usage: agent-sync config set <key> [value]',
          '',
          'Configurable keys (omit <value> for guided selection & detected options):',
          ...CONFIG_KEYS.map(k => `  - ${k.key.padEnd(14)} ${k.desc}`),
        ].join('\n'),
        config: cfg,
      };
    }

    let value = rest.join(' ').trim();
    if (!value) {
      const guide = formatKeyGuide(key, cfg);
      const io = opts.io ?? createTerminalPromptIO();
      if (!io.interactive || !CONFIG_KEYS.some(k => k.key === key)) {
        return { text: guide, config: cfg };
      }
      io.log(guide);
      const promptMap = {
        skillTargets: '\nEnter numbers (e.g. 1,2), aliases (agents,claude), +alias/-alias, or paths (Enter to cancel): ',
        hosts: '\nEnter "auto" or comma-separated hosts (Enter to cancel): ',
        remote: '\nEnter Git remote URL (Enter to cancel): ',
        'ai.provider': '\nEnter provider (auto, omp, pi, codex) (Enter to cancel): ',
      };
      const answer = await io.ask(promptMap[key] ?? `\nEnter new value for ${key} (Enter to cancel): `);
      if (!answer) {
        return { text: 'No changes made.', config: cfg };
      }
      value = answer.trim();
    }

    const next = structuredClone(cfg);
    let nextHint = '';
    if (key === 'repo') {
      next.repoPath = resolvePathArg(value);
      nextHint = 'Next: run `agent-sync status` to inspect the selected workspace.';
    } else if (key === 'remote') {
      const validated = validateGitRemoteUrl(value);
      if (isGitRepo(cfg.repoPath)) {
        setRemoteUrl(cfg.repoPath, cfg.remote || 'origin', validated);
      } else {
        throw new Error(`Initialize workspace first (\`agent-sync init ${validated}\`) before setting remote URL.`);
      }
      return {
        text: `Updated Git remote "${cfg.remote}" to ${validated}.\nNext: run \`agent-sync status\` or \`agent-sync sync\` to verify connectivity.`,
        config: cfg,
      };
    } else if (key === 'branch') {
      if (!/^[A-Za-z0-9._/-]+$/u.test(value) || value.startsWith('-')) {
        throw new Error(`Invalid Git branch name "${value}".`);
      }
      next.branch = value;
    } else if (key === 'hosts') {
      if (value === 'auto') {
        next.hosts = 'auto';
      } else {
        const list = value.split(',').map(s => s.trim()).filter(Boolean);
        for (const h of list) {
          if (!SUPPORTED_HOSTS.includes(h)) {
            throw new Error(`Unknown host "${h}". Supported: ${SUPPORTED_HOSTS.join(', ')}`);
          }
        }
        next.hosts = list;
      }
      nextHint = 'Next: run `agent-sync apply` to project extensions for the configured hosts.';
    } else if (key === 'skillTargets') {
      next.skillTargets = parseSkillTargetsValue(value, cfg.skillTargets);
      nextHint = 'Next: run `agent-sync apply` to link shared skills into the updated target directories.';
    } else if (key === 'ai.provider') {
      if (value !== 'auto' && !AI_PROVIDERS.includes(value)) {
        throw new Error(`Unsupported ai.provider "${value}". Use auto, ${AI_PROVIDERS.join(', ')}.`);
      }
      next.ai.provider = value;
    } else if (key === 'ai.model') {
      next.ai.model = value === 'none' || value === 'default' ? null : value;
    } else if (key === 'ai.command') {
      next.ai.command = value === 'none' ? null : value;
    } else {
      throw new Error(`Unknown config key: ${key}. Run \`agent-sync config set\` to list valid keys.`);
    }

    const saved = saveConfig(next);
    const displayVal = key === 'skillTargets' ? saved.skillTargets.join(', ') : value;
    return {
      text: [`Saved ${key} = ${displayVal}`, nextHint].filter(Boolean).join('\n'),
      config: saved,
    };
  }

  throw new Error('Usage: agent-sync config [list | get <key> | set [key] [value]]');
}
