import { AI_PROVIDERS, commandExists, createTerminalPromptIO } from '../ai/resolver.mjs';
import { knownSkillTargets, loadConfig, resolvePathArg, saveConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { getRemoteUrl, isGitRepo, setRemoteUrl, validateGitRemoteUrl } from '../core/git.mjs';
import { callout, icon, kv, section, style } from '../core/ui.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';

const CONFIG_KEYS = [
  { key: 'skillTargets', desc: 'Directories where shared Skills are symlinked (supports presets & +alias/-alias)' },
  { key: 'hosts', desc: 'Enabled host extension projectors (auto or comma-separated host list)' },
  { key: 'remote', desc: 'Git remote URL for syncing across machines (validated HTTPS/SSH/local bare path)' },
  { key: 'repo', desc: 'Local Git workspace directory path' },
  { key: 'branch', desc: 'Git branch name used for sync (default: main)' },
  { key: 'ai.provider', desc: `CLI Agent used for merge conflicts (auto, ${AI_PROVIDERS.join(', ')})` },
  { key: 'ai.model', desc: 'Optional model override passed to the AI CLI (or "default")' },
  { key: 'ai.command', desc: 'Custom shell command reading merge prompt on stdin (or "none")' },
];

const CONFIG_KEY_WIDTH = Math.max(14, ...CONFIG_KEYS.map(k => k.key.length));

function formatConfigKeyRows() {
  return CONFIG_KEYS.map(k => `  ${icon.bullet()} ${style.bold(k.key.padEnd(CONFIG_KEY_WIDTH))} ${style.dim(k.desc)}`);
}

function formatDetectionRows(entries, minWidth) {
  const width = Math.max(minWidth, ...entries.map(e => e.name.length));
  return entries.map(({ name, detected }) => {
    const badge = detected ? style.ok('detected') : style.dim('not detected');
    return `  ${icon.bullet()} ${style.bold(name.padEnd(width))} ${style.dim('[')}${badge}${style.dim(']')}`;
  });
}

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
    const aliasWidth = Math.max(9, ...known.map(k => k.alias.length));
    const pathWidth = Math.max(22, ...known.map(k => k.path.length));
    const rows = known.map((k, idx) => {
      const num = style.dim(`[${idx + 1}]`);
      const alias = style.bold(k.alias.padEnd(aliasWidth));
      const targetPath = style.path(k.path.padEnd(pathWidth));
      const tools = style.dim(`(${k.tools})`);
      const tagParts = [
        k.detected ? style.ok('detected') : style.dim('not found'),
        activeSet.has(k.path) ? style.cyan('active') : null,
      ].filter(Boolean);
      const tags = `${style.dim('[')}${tagParts.join(style.dim(', '))}${style.dim(']')}`;
      return `  ${num} ${alias} ${targetPath}  ${tools} ${tags}`;
    });
    const exRow = (cmd, comment) => `  ${style.cmd(cmd.padEnd(49))}  ${style.dim(comment)}`;
    return [
      kv('Current skillTargets:', style.bold(cfg.skillTargets.join(', '))),
      '',
      section('Well-known & detected Agent Skill directories:'),
      ...rows,
      '',
      section('Examples:'),
      exRow('agear config set skillTargets agents,claude', '# use aliases'),
      exRow('agear config set skillTargets +claude', '# add Claude Code without losing existing targets'),
      exRow('agear config set skillTargets -claude', '# remove Claude Code'),
      exRow('agear config set skillTargets all-detected', '# enable all detected directories above'),
      exRow('agear config set skillTargets /custom/skills', '# custom path'),
      exRow('agear config set skillTargets default', '# reset to ~/.agents/skills only'),
    ].join('\n');
  }

  if (key === 'remote') {
    const cur = isGitRepo(cfg.repoPath) ? getRemoteUrl(cfg.repoPath, cfg.remote) : null;
    return [
      kv(`Current remote (${cfg.remote}):`, cur ? style.cyan(cur) : style.yellow('(not set)')),
      '',
      section('Supported Git remote formats:'),
      `  ${icon.bullet()} ${style.bold('HTTPS:')} ${style.cyan('https://github.com/<user>/<repo>.git')}`,
      `  ${icon.bullet()} ${style.bold('SSH:')}   ${style.cyan('git@github.com:<user>/<repo>.git')}  ${style.dim('or')}  ${style.cyan('ssh://user@host/path/repo.git')}`,
      `  ${icon.bullet()} ${style.bold('Local:')} ${style.path('/absolute/path/to/bare-repo.git')} ${style.dim('(must already exist)')}`,
      '',
      section('Example:'),
      `  ${style.cmd('agear config set remote https://github.com/<user>/<repo>.git')}`,
    ].join('\n');
  }

  if (key === 'hosts') {
    const rows = formatDetectionRows(
      SUPPORTED_HOSTS.map(h => ({ name: h, detected: HOST_PROJECTORS[h].isAvailable() })),
      9,
    );
    return [
      kv('Current hosts:', style.bold(Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts)),
      '',
      section('Supported host extension projectors:'),
      ...rows,
      '',
      section('Examples:'),
      `  ${style.cmd('agear config set hosts auto')}`,
      `  ${style.cmd('agear config set hosts omp,pi,codex,opencode')}`,
    ].join('\n');
  }

  if (key === 'ai.provider') {
    const rows = formatDetectionRows(
      AI_PROVIDERS.map(p => ({ name: p, detected: commandExists(p) })),
      8,
    );
    return [
      kv('Current ai.provider:', style.bold(cfg.ai.provider)),
      '',
      section('Supported AI conflict-merge CLI providers:'),
      `  ${icon.bullet()} ${style.bold('auto'.padEnd(8))} ${style.dim('(automatically picks the first available CLI below)')}`,
      ...rows,
      '',
      section('Example:'),
      `  ${style.cmd('agear config set ai.provider omp')}`,
    ].join('\n');
  }

  const info = CONFIG_KEYS.find(k => k.key === key);
  if (!info) {
    return [
      `${icon.warn()} ${style.boldYellow(`Unknown config key "${key}".`)}`,
      '',
      section('Available keys:'),
      ...formatConfigKeyRows(),
    ].join('\n');
  }
  return [
    `${style.bold(info.key)}${style.dim(':')} ${info.desc}`,
    kv('Usage:', style.cmd(`agear config set ${info.key} <value>`)),
  ].join('\n');
}

export function formatConfigHelp(sub, key) {
  const cfg = loadConfig();
  if (!sub) {
    const subRow = (cmd, desc) => `  ${style.cmd(cmd.padEnd(20))}  ${style.dim(desc)}`;
    return [
      `${section('Usage:')} ${style.cmd('agear config')} ${style.cyan('<subcommand>')} ${style.dim('[args]')}`,
      '',
      section('Subcommands:'),
      subRow('list', 'Show all current settings'),
      subRow('get <key>', 'Print the value of one setting'),
      subRow('set [key] [value]', 'Update a setting (omit value for interactive guide)'),
      '',
      section('Keys:'),
      ...formatConfigKeyRows(),
      '',
      callout('Tip', [
        `Run ${style.cmd('agear config set <key> -h')} to see detected options for any key.`,
      ], 'info'),
    ].join('\n');
  }
  if (sub === 'list') {
    return [
      `${section('Usage:')} ${style.cmd('agear config list')}`,
      style.dim('Show all configured workspace, host, skillTargets, and AI merge settings.'),
    ].join('\n');
  }
  if (sub === 'get') {
    if (key) {
      const info = CONFIG_KEYS.find(k => k.key === key);
      if (info) {
        return [
          `${section('Usage:')} ${style.cmd(`agear config get ${info.key}`)}`,
          style.dim(info.desc),
        ].join('\n');
      }
    }
    return [
      `${section('Usage:')} ${style.cmd('agear config get <key>')}`,
      '',
      section('Available keys:'),
      ...formatConfigKeyRows(),
    ].join('\n');
  }
  if (sub === 'set') {
    if (key) return formatKeyGuide(key, cfg);
    return [
      `${section('Usage:')} ${style.cmd('agear config set [key] [value]')}`,
      '',
      style.dim('Omit [value] in an interactive terminal to choose from detected options.'),
      `${style.dim('Pass `-h` after a key (e.g.')} ${style.cmd('agear config set skillTargets -h')}${style.dim(') to inspect options without prompting.')}`,
      '',
      section('Available keys:'),
      ...formatConfigKeyRows(),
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
      section('Configuration:'),
      `  ${kv('repo:', style.path(cfg.repoPath))}`,
      `  ${kv('remote:', remoteUrl ? style.cyan(remoteUrl) : style.yellow('(not set)'))} ${style.dim(`(name: ${cfg.remote})`)}`,
      `  ${kv('branch:', style.bold(cfg.branch))}`,
      `  ${kv('hosts:', style.bold(Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts))}`,
      `  ${kv('skillTargets:', style.path(cfg.skillTargets.join(',')))}`,
      `  ${kv('ai.provider:', style.bold(cfg.ai.provider))}`,
      `  ${kv('ai.model:', cfg.ai.model ? style.bold(cfg.ai.model) : style.dim('(default)'))}`,
      `  ${kv('ai.command:', cfg.ai.command ? style.cyan(cfg.ai.command) : style.dim('(none)'))}`,
      '',
      callout('Tip', [
        `Run ${style.cmd('agear config set <key>')} without a value to see detected options and examples.`,
      ], 'info'),
    ];
    return { text: lines.join('\n'), config: cfg };
  }

  if (sub === 'get') {
    if (!key) throw new Error('Usage: agear config get <repo|remote|branch|hosts|skillTargets|ai.provider|ai.model|ai.command>');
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
          `${section('Usage:')} ${style.cmd('agear config set <key> [value]')}`,
          '',
          section('Configurable keys (omit <value> for guided selection & detected options):'),
          ...formatConfigKeyRows(),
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
        'ai.provider': `\nEnter provider (auto, ${AI_PROVIDERS.join(', ')}) (Enter to cancel): `,
      };
      const answer = await io.ask(promptMap[key] ?? `\nEnter new value for ${key} (Enter to cancel): `);
      if (!answer) {
        return { text: `${icon.info()} ${style.dim('No changes made.')}`, config: cfg };
      }
      value = answer.trim();
    }

    const next = structuredClone(cfg);
    let nextHint = '';
    if (key === 'repo') {
      next.repoPath = resolvePathArg(value);
      nextHint = `Run ${style.cmd('agear status')} to inspect the selected workspace.`;
    } else if (key === 'remote') {
      const validated = validateGitRemoteUrl(value);
      if (isGitRepo(cfg.repoPath)) {
        setRemoteUrl(cfg.repoPath, cfg.remote || 'origin', validated);
      } else {
        throw new Error(`Initialize workspace first (\`agear init ${validated}\`) before setting remote URL.`);
      }
      return {
        text: [
          `${icon.ok()} ${style.green(`Updated Git remote "${cfg.remote}"`)} ${icon.arrow()} ${style.cyan(validated)}${style.dim('.')}`,
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear status')} or ${style.cmd('agear sync')} to verify connectivity.`,
          ], 'info'),
        ].join('\n'),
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
      nextHint = `Run ${style.cmd('agear apply')} to project extensions for the configured hosts.`;
    } else if (key === 'skillTargets') {
      next.skillTargets = parseSkillTargetsValue(value, cfg.skillTargets);
      nextHint = `Run ${style.cmd('agear apply')} to link shared skills into the updated target directories.`;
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
      throw new Error(`Unknown config key: ${key}. Run \`agear config set\` to list valid keys.`);
    }

    const saved = saveConfig(next);
    const displayVal = key === 'skillTargets' ? saved.skillTargets.join(', ') : value;
    const lines = [
      `${icon.ok()} ${style.green(`Saved ${key}`)} ${style.dim('=')} ${style.bold(displayVal)}`,
    ];
    if (nextHint) {
      lines.push('', callout('Next steps', [nextHint], 'info'));
    }
    return {
      text: lines.join('\n'),
      config: saved,
    };
  }

  throw new Error('Usage: agear config [list | get <key> | set [key] [value]]');
}
