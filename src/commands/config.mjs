import { createInterface } from 'node:readline/promises';
import {
  assertWorkspaceInitialized,
  deriveTargetsFromTools,
  inferSelectedAiTools,
  knownAiTools,
  knownSkillTargets,
  loadConfig,
  normalizeIgnoredSkillEntry,
  normalizeSyncMode,
  resolvePathArg,
  saveConfig,
  SUPPORTED_HOSTS,
  SYNC_MODES,
} from '../core/config.mjs';
import { AgearError, SCHEMA_VERSION } from '../core/errors.mjs';
import { checkGitInstalled, getRemoteUrl, isGitRepo, redactGitCredentials, setRemoteUrl, validateGitRefName, validateGitRemoteUrl } from '../core/git.mjs';
import { callout, icon, kv, section, style } from '../core/ui.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { dedupeSkillTargets } from '../hosts/skills.mjs';

function createTerminalPromptIO() {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    interactive,
    log(msg) {
      console.log(msg);
    },
    async ask(prompt) {
      if (!interactive) return '';
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(prompt);
      } finally {
        rl.close();
      }
    },
  };
}

const CONFIG_KEYS = [
  { key: 'tools', desc: 'AI tools you use (claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw,cline,copilot,roo,codebuddy; auto derives dirs & hosts)' },
  { key: 'skillTargets', desc: 'Directories where shared Skills are symlinked (supports presets & +alias/-alias)' },
  { key: 'hosts', desc: 'Enabled host extension integrations (auto or comma-separated host list)' },
  { key: 'remote', desc: 'Git remote URL for syncing across machines (validated HTTPS/SSH/local bare path)' },
  { key: 'repo', desc: 'Local Git workspace directory path' },
  { key: 'branch', desc: 'Git branch name used for sync (default: main)' },
  { key: 'syncMode', desc: 'Machine-local sync mode: read-write (default) or read-only (pull + apply only)' },
  { key: 'ignoredSkills', desc: 'Machine-local skill ids never auto-adopted (<id> or project/<name>/<id>; +id/-id; none)' },
  { key: 'preferredCli', desc: 'Preferred local AI CLI for conflict/secret assist (claude|codex|gemini|opencode|pi|auto)' },
];
const VALID_PREFERRED_CLIS = new Set(['claude', 'codex', 'gemini', 'opencode', 'pi', 'auto']);
const CONFIG_KEY_WIDTH = Math.max(14, ...CONFIG_KEYS.map(k => k.key.length));

function formatConfigKeyRows() {
  return CONFIG_KEYS.map(k => `  ${icon.bullet()} ${style.white(k.key.padEnd(CONFIG_KEY_WIDTH))} ${style.dim(k.desc)}`);
}

function formatDetectionRows(entries, minWidth) {
  const width = Math.max(minWidth, ...entries.map(e => e.name.length));
  return entries.map(({ name, detected }) => {
    const badge = detected ? style.ok('detected') : style.dim('not detected');
    return `  ${icon.bullet()} ${style.white(name.padEnd(width))} ${style.dim('[')}${badge}${style.dim(']')}`;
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
    const detected = dedupeSkillTargets(known.filter(k => k.detected).map(k => k.path));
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

export function parseIgnoredSkillsValue(value, current = []) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed || trimmed === 'none' || trimmed === 'clear') return [];
  const tokens = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  const isIncremental = tokens.every(t => t.startsWith('+') || t.startsWith('-'));
  if (isIncremental) {
    const set = new Set(current);
    for (const token of tokens) {
      const entry = normalizeIgnoredSkillEntry(token.slice(1));
      if (token[0] === '+') set.add(entry);
      else set.delete(entry);
    }
    return [...set];
  }
  return [...new Set(tokens.map(t => normalizeIgnoredSkillEntry(t)))];
}

export function parseAiToolsValue(value, currentTools = [], catalog = knownAiTools()) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    throw new Error(`Provide AI tool names (${catalog.map(t => t.id).join(', ')}), +tool/-tool, "auto", or "all-detected".`);
  }
  if (trimmed === 'auto' || trimmed === 'all-detected') {
    const detected = catalog.filter(t => t.detected).map(t => t.id);
    if (trimmed === 'auto') {
      const skillTargets = [...new Set(catalog.filter(t => t.detected).map(t => t.skillTarget))];
      return {
        tools: null,
        skillTargets: skillTargets.length ? skillTargets : null,
        hosts: 'auto',
      };
    }
    return deriveTargetsFromTools(detected.length ? detected : ['codex'], catalog);
  }
  const resolveOne = token => {
    const clean = token.trim();
    const byIndex = /^[1-9][0-9]*$/u.test(clean) ? catalog[Number(clean) - 1] : null;
    if (byIndex) return byIndex.id;
    const match = catalog.find(t => t.id === clean.toLowerCase() || t.aliases.includes(clean.toLowerCase()));
    if (!match) {
      throw new Error(`Unknown AI tool "${clean}". Supported: ${catalog.map(t => t.id).join(', ')}`);
    }
    return match.id;
  };
  const tokens = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  const isIncremental = tokens.every(t => t.startsWith('+') || t.startsWith('-'));
  let selectedIds;
  if (isIncremental) {
    const set = new Set(currentTools);
    for (const token of tokens) {
      const id = resolveOne(token.slice(1));
      if (token[0] === '+') set.add(id);
      else set.delete(id);
    }
    if (!set.size) {
      throw new Error('Cannot remove all AI tools; keep at least one tool or use "auto".');
    }
    selectedIds = [...set];
  } else {
    selectedIds = [...new Set(tokens.map(resolveOne))];
  }
  return deriveTargetsFromTools(selectedIds, catalog);
}

export function formatKeyGuide(key, cfg = loadConfig()) {
  if (key === 'tools') {
    const catalog = knownAiTools();
    const active = new Set(inferSelectedAiTools(cfg, catalog));
    const idWidth = Math.max(9, ...catalog.map(c => c.id.length));
    const nameWidth = Math.max(12, ...catalog.map(c => c.name.length));
    const numWidth = `[${catalog.length}]`.length;
    const rows = catalog.map((c, idx) => {
      const num = style.dim(`[${idx + 1}]`.padEnd(numWidth));
      const tagParts = [
        c.detected ? style.ok('detected') : style.dim('not found'),
        active.has(c.id) ? style.green('active') : null,
      ].filter(Boolean);
      const extras = [c.projectRel ? `proj: ${c.projectRel}` : null, c.host ? `ext: ${c.host}` : null].filter(Boolean).join(', ');
      return `  ${num} ${style.white(c.id.padEnd(idWidth))} ${c.name.padEnd(nameWidth)} ${style.dim(`(${extras || 'global skills'})`)} ${style.dim('[')}${tagParts.join(style.dim(', '))}${style.dim(']')}`;
    });
    return [
      kv('Active AI tools:', active.size ? style.white([...active].join(', ')) : style.dim('auto')),
      style.dim('Selecting AI tools once automatically configures global skill dirs, project skill dirs, and extension hosts.'),
      style.dim('Note: GitHub Copilot and Roo Code also read ~/.agents/skills (.agents/skills); Rules/Workflows are outside skillTargets.'),
      '',
      section('Supported AI tools:'),
      ...rows,
      '',
      section('Examples:'),
      `  ${style.cmd('agear config set tools claude,codex,cursor,opencode,cline,copilot,roo,codebuddy')}`,
      `  ${style.cmd('agear config set tools +cline')}`,
      `  ${style.cmd('agear config set tools -claude')}`,
      `  ${style.cmd('agear config set tools auto')}`,
    ].join('\n');
  }
  if (key === 'syncMode') {
    return [
      kv('Current syncMode:', style.white(cfg.syncMode || 'read-write')),
      style.dim('Machine-local only (never committed to Git). In read-only mode, `agear sync` only pulls and applies changes.'),
      '',
      section('Supported values:'),
      `  ${icon.bullet()} ${style.white('read-write')} ${style.dim('(default) Adopt, harvest, commit, merge, push & apply')}`,
      `  ${icon.bullet()} ${style.white('read-only')}  ${style.dim('Fetch, align clean baseline & apply only; never commit or push')}`,
      '',
      section('Examples:'),
      `  ${style.cmd('agear config set syncMode read-only')}`,
      `  ${style.cmd('agear config set syncMode read-write')}`,
    ].join('\n');
  }

  if (key === 'ignoredSkills') {
    const list = cfg.ignoredSkills ?? [];
    return [
      kv('Current ignoredSkills:', list.length ? style.white(list.join(', ')) : style.dim('(none)')),
      style.dim('Machine-local only (never committed). Ignored skills are not adopted by `agear sync` or reported as untracked.'),
      '',
      section('Examples:'),
      `  ${style.cmd('agear config set ignoredSkills scratch-skill,project/my-app/wip')}`,
      `  ${style.cmd('agear config set ignoredSkills +scratch-skill')}`,
      `  ${style.cmd('agear config set ignoredSkills -scratch-skill')}`,
      `  ${style.cmd('agear config set ignoredSkills none')}`,
      `  ${style.cmd('agear ignore <id>')} ${style.dim('/')} ${style.cmd('agear unignore <id>')} ${style.dim('/')} ${style.cmd('agear ignore --list')}`,
    ].join('\n');
  }

  if (key === 'skillTargets') {
    const known = knownSkillTargets();
    const activeSet = new Set(cfg.skillTargets);
    const aliasWidth = Math.max(9, ...known.map(k => k.alias.length));
    const pathWidth = Math.max(22, ...known.map(k => k.path.length));
    const rows = known.map((k, idx) => {
      const num = style.dim(`[${idx + 1}]`);
      const alias = style.white(k.alias.padEnd(aliasWidth));
      const targetPath = style.path(k.path.padEnd(pathWidth));
      const tools = style.dim(`(${k.tools})`);
      const tagParts = [
        k.detected ? style.ok('detected') : style.dim('not found'),
        activeSet.has(k.path) ? style.green('active') : null,
      ].filter(Boolean);
      const tags = `${style.dim('[')}${tagParts.join(style.dim(', '))}${style.dim(']')}`;
      return `  ${num} ${alias} ${targetPath}  ${tools} ${tags}`;
    });
    const exRow = (cmd, comment) => `  ${style.cmd(cmd.padEnd(49))}  ${style.dim(comment)}`;
    return [
      kv('Current skillTargets:', style.white(cfg.skillTargets.join(', '))),
      style.dim('Note: GitHub Copilot and Roo Code also read ~/.agents/skills; Rules/Workflows are outside skillTargets.'),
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
    const rawCur = checkGitInstalled() && isGitRepo(cfg.repoPath) ? getRemoteUrl(cfg.repoPath, cfg.remote) : null;
    const cur = rawCur ? redactGitCredentials(rawCur) : null;
    return [
      kv(`Current remote (${cfg.remote}):`, cur ? style.white(cur) : style.yellow('(not set)')),
      '',
      section('Supported Git remote formats:'),
      `  ${icon.bullet()} ${style.white('HTTPS:')} ${style.white('https://github.com/<user>/<repo>.git')}`,
      `  ${icon.bullet()} ${style.white('SSH:')}   ${style.white('git@github.com:<user>/<repo>.git')}  ${style.dim('or')}  ${style.white('ssh://user@host/path/repo.git')}`,
      `  ${icon.bullet()} ${style.white('Local:')} ${style.path('/absolute/path/to/bare-repo.git')} ${style.dim('(must already exist)')}`,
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
      kv('Current hosts:', style.white(Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts)),
      '',
      section('Supported host extension projectors:'),
      ...rows,
      '',
      section('Examples:'),
      `  ${style.cmd('agear config set hosts auto')}`,
      `  ${style.cmd('agear config set hosts omp,pi,codex,opencode')}`,
    ].join('\n');
  }

  const info = CONFIG_KEYS.find(k => k.key === key);
  if (!info) {
    return [
      `${icon.warn()} ${style.yellow(`Unknown config key "${key}".`)}`,
      '',
      section('Available keys:'),
      ...formatConfigKeyRows(),
    ].join('\n');
  }
  return [
    `${style.white(info.key)}${style.dim(':')} ${info.desc}`,
    kv('Usage:', style.cmd(`agear config set ${info.key} <value>`)),
  ].join('\n');
}

export function formatConfigHelp(sub, key) {
  const cfg = loadConfig();
  if (!sub) {
    const subRow = (cmd, desc) => `  ${style.cmd(cmd.padEnd(20))}  ${style.dim(desc)}`;
    return [
      `${section('Usage:')} ${style.cmd('agear config')} ${style.white('<subcommand>')} ${style.dim('[args]')}`,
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
      style.dim('Show all configured workspace, host, and skillTargets settings.'),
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
    const rawRemoteUrl = checkGitInstalled(opts.env) && isGitRepo(cfg.repoPath, { env: opts.env })
      ? getRemoteUrl(cfg.repoPath, cfg.remote, { env: opts.env })
      : null;
    const remoteUrl = rawRemoteUrl ? redactGitCredentials(rawRemoteUrl) : null;
    if (opts.json) {
      const payload = {
        schema_version: SCHEMA_VERSION,
        ok: true,
        code: 'OK',
        config: {
          ...cfg,
          remoteUrl: remoteUrl ?? null,
        },
      };
      return { text: JSON.stringify(payload, null, 2), config: cfg };
    }
    const lines = [
      section('Configuration:'),
      `  ${kv('tools:', style.white(Array.isArray(cfg.tools) && cfg.tools.length ? cfg.tools.join(',') : (inferSelectedAiTools(cfg).join(',') || 'auto')))}`,
      `  ${kv('repo:', style.path(cfg.repoPath))}`,
      `  ${kv('remote:', remoteUrl ? style.white(remoteUrl) : style.yellow('(not set)'))} ${style.dim(`(name: ${cfg.remote})`)}`,
      `  ${kv('branch:', style.white(cfg.branch))}`,
      `  ${kv('syncMode:', style.white(cfg.syncMode || 'read-write'))}`,
      `  ${kv('hosts:', style.white(Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts))}`,
      `  ${kv('skillTargets:', style.path(cfg.skillTargets.join(',')))}`,
      `  ${kv('ignoredSkills:', cfg.ignoredSkills?.length ? style.white(cfg.ignoredSkills.join(',')) : style.dim('(none)'))}`,
      `  ${kv('preferredCli:', style.white(cfg.aiAssist?.preferredCli || 'auto'))}`,
      callout('Tip', [
        `Run ${style.cmd('agear config set <key>')} without a value to see detected options and examples.`,
      ], 'info'),
    ];
    return { text: lines.join('\n'), config: cfg };
  }

  if (sub === 'get') {
    if (!key) throw new Error('Usage: agear config get <tools|repo|remote|branch|syncMode|hosts|skillTargets|ignoredSkills|preferredCli>');
    const map = {
      tools: Array.isArray(cfg.tools) && cfg.tools.length ? cfg.tools.join(',') : (inferSelectedAiTools(cfg).join(',') || 'auto'),
      repo: cfg.repoPath,
      remote: checkGitInstalled(opts.env) && isGitRepo(cfg.repoPath, { env: opts.env })
        ? redactGitCredentials(getRemoteUrl(cfg.repoPath, cfg.remote, { env: opts.env }) ?? '')
        : '',
      branch: cfg.branch,
      syncMode: cfg.syncMode || 'read-write',
      hosts: Array.isArray(cfg.hosts) ? cfg.hosts.join(',') : cfg.hosts,
      skillTargets: cfg.skillTargets.join(','),
      ignoredSkills: (cfg.ignoredSkills ?? []).join(','),
      preferredCli: cfg.aiAssist?.preferredCli || 'auto',
    };
    if (!Object.hasOwn(map, key)) throw new Error(`Unknown config key: ${key}`);
    if (opts.json) {
      const payload = {
        schema_version: SCHEMA_VERSION,
        ok: true,
        code: 'OK',
        key,
        value: map[key],
      };
      return { text: JSON.stringify(payload, null, 2), value: map[key] };
    }
    return { text: String(map[key]), value: map[key] };
  }

  if (sub === 'set') {
    if (!key) {
      if (opts.json) {
        throw new AgearError('Usage: agear config set <key> <value>');
      }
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
      if (opts.json) {
        throw new AgearError(`Missing value for config key "${key}". Usage: agear config set ${key} <value>`);
      }
      const guide = formatKeyGuide(key, cfg);
      const io = opts.io ?? createTerminalPromptIO();
      if (!io.interactive || !CONFIG_KEYS.some(k => k.key === key)) {
        return { text: guide, config: cfg };
      }
      io.log(guide);
      const promptMap = {
        tools: '\nEnter numbers (e.g. 1,2), tool names (claude,codex,cursor), +tool/-tool, or "auto" (Enter to cancel): ',
        skillTargets: '\nEnter numbers (e.g. 1,2), aliases (agents,claude), +alias/-alias, or paths (Enter to cancel): ',
        syncMode: `\nEnter ${SYNC_MODES.join(' or ')} (Enter to cancel): `,
        hosts: '\nEnter "auto" or comma-separated hosts (Enter to cancel): ',
        remote: '\nEnter Git remote URL (Enter to cancel): ',
      };
      const answer = await io.ask(promptMap[key] ?? `\nEnter new value for ${key} (Enter to cancel): `);
      if (!answer) {
        return { text: `${icon.info()} ${style.dim('No changes made.')}`, config: cfg };
      }
      value = answer.trim();
    }

    const next = structuredClone(cfg);
    let nextHint = '';
    if (key === 'tools') {
      const derived = parseAiToolsValue(value, inferSelectedAiTools(cfg));
      next.tools = derived.tools;
      next.skillTargets = derived.skillTargets;
      next.hosts = derived.hosts;
      nextHint = `Run ${style.cmd('agear sync')} to link skills and extensions for your selected AI tools.`;
    } else if (key === 'repo') {
      next.repoPath = resolvePathArg(value);
      nextHint = `Run ${style.cmd('agear status')} to inspect the selected workspace.`;
    } else if (key === 'remote') {
      const validated = validateGitRemoteUrl(value);
      const safeValidated = redactGitCredentials(validated);
      assertWorkspaceInitialized(cfg.repoPath, {
        hint: `Initialize workspace first (\`agear init ${safeValidated}\`) before setting remote URL.`,
      });
      setRemoteUrl(cfg.repoPath, cfg.remote || 'origin', validated);
      if (opts.json) {
        const payload = {
          schema_version: SCHEMA_VERSION,
          ok: true,
          code: 'OK',
          key: 'remote',
          value: safeValidated,
          config: cfg,
        };
        return { text: JSON.stringify(payload, null, 2), config: cfg };
      }
      return {
        text: [
          `${icon.ok()} ${style.green(`Updated Git remote "${cfg.remote}"`)} ${icon.arrow()} ${style.white(safeValidated)}${style.dim('.')}`,
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear status')} or ${style.cmd('agear sync')} to verify connectivity.`,
          ], 'info'),
        ].join('\n'),
        config: cfg,
      };
    } else if (key === 'branch') {
      next.branch = validateGitRefName(value, 'Git branch');
    } else if (key === 'syncMode') {
      next.syncMode = normalizeSyncMode(value);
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
    } else if (key === 'ignoredSkills') {
      next.ignoredSkills = parseIgnoredSkillsValue(value, cfg.ignoredSkills ?? []);
    } else if (key === 'preferredCli') {
      const clean = String(value ?? '').trim().toLowerCase();
      if (!VALID_PREFERRED_CLIS.has(clean)) {
        throw new Error(`Invalid preferredCli "${value}". Expected one of: claude, codex, gemini, opencode, pi, auto.`);
      }
      if (clean === 'auto') {
        delete next.aiAssist;
      } else {
        next.aiAssist = { ...(next.aiAssist && typeof next.aiAssist === 'object' ? next.aiAssist : {}), preferredCli: clean };
      }
    } else {
      throw new Error(`Unknown config key: ${key}. Run \`agear config set\` to list valid keys.`);
    }

    const saved = saveConfig(next);
    const displayVal = key === 'tools'
      ? (Array.isArray(saved.tools) && saved.tools.length
        ? `${saved.tools.join(', ')} (dirs: ${saved.skillTargets.length}, hosts: ${Array.isArray(saved.hosts) ? saved.hosts.join(',') || 'none' : saved.hosts})`
        : 'auto')
      : key === 'skillTargets'
        ? saved.skillTargets.join(', ')
        : key === 'ignoredSkills'
          ? (saved.ignoredSkills.join(', ') || '(none)')
          : key === 'preferredCli'
            ? (saved.aiAssist?.preferredCli || 'auto')
            : value;
    if (opts.json) {
      const payload = {
        schema_version: SCHEMA_VERSION,
        ok: true,
        code: 'OK',
        key,
        value: displayVal,
        config: saved,
      };
      return { text: JSON.stringify(payload, null, 2), config: saved };
    }
    if (key === 'syncMode') {
      if (opts.json) {
        const payload = {
          schema_version: SCHEMA_VERSION,
          ok: true,
          code: 'OK',
          key,
          value: saved.syncMode,
          config: saved,
        };
        return { text: JSON.stringify(payload, null, 2), config: saved };
      }
      return {
        text: `${icon.ok()} ${style.green(`syncMode set to ${saved.syncMode} (this machine only).`)}`,
        config: saved,
      };
    }
    const lines = [
      `${icon.ok()} ${style.green(`Saved ${key}`)} ${style.dim('=')} ${style.white(displayVal)}`,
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
