import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const MAX_COMPLETIONS = 200;
const MAX_COMPLETION_READ_BYTES = 1024 * 1024;

const JSON_HELP_FLAGS = Object.freeze([
  ['--json', 'Output structured JSON'],
  ['-j', 'Output structured JSON'],
  ['--help', 'Show help'],
  ['-h', 'Show help'],
]);

const TOP_LEVEL_COMMANDS = Object.freeze([
  ['add', 'Add skill(s) from GitHub, npx skills, or local path'],
  ['apply', 'Project repo skills, extensions, projects & MCP locally'],
  ['completion', 'Generate shell Tab completion script'],
  ['config', 'Configure AI tools, targets, remote, branch & syncMode'],
  ['diff', 'Show unified diffs for workspace & project edits'],
  ['doctor', 'Run health diagnostics across runtime, Git & tools'],
  ['eject', 'Restore managed skill links as local folders & detach'],
  ['env', 'Manage local-only skill secrets & env profiles'],
  ['find', 'Alias for search'],
  ['ignore', 'Never auto-adopt specific local skills on this machine'],
  ['import', 'Import local skills or host extensions into the repo'],
  ['init', 'Clone or initialize sync workspace & auto-detect tools'],
  ['join', 'Join a shared/team or standalone project skills repo'],
  ['leave', 'Leave a joined external skills source'],
  ['list', 'List managed skills, extensions & project skills'],
  ['ls', 'Alias for list'],
  ['mcp', 'Manage & project canonical MCP server templates'],
  ['onboard', 'Run 2-step interactive setup wizard'],
  ['path', 'Print resolved local sync workspace directory'],
  ['project', 'Manage bound projects and project-scoped skills'],
  ['remove', 'Remove skill, extension, project, or env profile'],
  ['resolve', 'Inspect or resolve Git merge and local conflicts'],
  ['rm', 'Alias for remove'],
  ['run', 'Run a command with scoped skill secrets injected'],
  ['search', 'Search managed skills, extensions & project skills'],
  ['self-update', 'Check for or install the latest agear CLI'],
  ['setup', 'Alias for onboard'],
  ['share', 'Publish a selective skill subset to an external Git repo'],
  ['status', 'Show Git sync state, tools health & pending changes'],
  ['sync', 'Adopt, harvest, scan secrets, commit, merge, push & apply'],
  ['tui', 'Launch the interactive TUI control center'],
  ['unignore', 'Remove entries from machine-local ignore list'],
  ['unlink', 'Alias for eject'],
  ['update', 'Check or pull upstream GitHub skill updates'],
  ['upgrade', 'Alias for self-update'],
  ['upstream', 'Manage tracked upstream GitHub skill sources'],
]);

const PROJECT_SUBCOMMANDS = Object.freeze([
  ['list', 'List projects, bindings & untracked skill counts'],
  ['add', 'Declare a project from one path and import skills'],
  ['bind', 'Bind a repo project to a local directory'],
  ['targets', 'View or set project skill subdirectories'],
  ['import', 'Import local skills into a repo project'],
  ['move', 'Move skills between global and project scope'],
  ['detach', 'Detach an embedded project into a standalone repo'],
  ['rename', 'Rename a project across repo, bindings & ledger'],
  ['unbind', 'Remove the local binding for a project'],
  ['remove', 'Remove a project from repo and local bindings'],
]);

const REMOVE_TYPES = Object.freeze([
  ['skill', 'Remove global skill(s) from repo and unlink targets'],
  ['extension', 'Remove host extension(s) from repo and host'],
  ['project', 'Remove whole project or project skill(s)'],
  ['env', 'Remove env profile(s) and exclusive secrets'],
]);

const UPSTREAM_SUBCOMMANDS = Object.freeze([
  ['list', 'List all tracked upstream skills and commits'],
  ['import-lock', 'Import sources from .skill-lock.json'],
  ['pin', 'Pin local customizations at upstream commit'],
  ['remove', 'Stop tracking upstream updates for a skill'],
]);

const MCP_SUBCOMMANDS = Object.freeze([
  ['list', 'List MCP templates, host status & missing env names'],
  ['add', 'Add a stdio or http canonical MCP template'],
  ['remove', 'Remove an MCP template and unmodified host entries'],
  ['apply', 'Project MCP templates onto local host configs'],
  ['import', 'Preview existing host MCP configs (read-only)'],
]);

const ENV_SUBCOMMANDS = Object.freeze([
  ['list', 'List declared env profiles and readiness counts'],
  ['add', 'Declare env variable names for a skill'],
  ['check', 'Check whether required env variables are set'],
  ['setup', 'Interactive masked setup for missing variables'],
  ['set', 'Save one secret variable to secrets.env'],
  ['unset', 'Remove one variable from local secrets.env'],
  ['remove', 'Remove env profile(s) and exclusive secrets'],
]);

const CONFIG_SUBCOMMANDS = Object.freeze([
  ['list', 'Show all effective configuration values'],
  ['get', 'Print a single configuration value'],
  ['set', 'Update a configuration value'],
]);

const CONFIG_KEYS = Object.freeze([
  ['tools', 'AI tools list (auto-derives targets & hosts)'],
  ['skillTargets', 'Global skill projection directories'],
  ['hosts', 'Enabled host extension integrations'],
  ['remote', 'Git remote name or URL'],
  ['repo', 'Local Git workspace directory path'],
  ['branch', 'Git branch used for sync'],
  ['syncMode', 'read-write or read-only sync mode'],
  ['ignoredSkills', 'Machine-local ignored skill entries'],
  ['preferredCli', 'Preferred local AI CLI for conflict & secret assist'],
]);

const SYNC_MODE_VALUES = Object.freeze([
  ['read-write', 'Normal bidirectional sync (default)'],
  ['read-only', 'Pull and apply only; no repo writes'],
]);

const PREFERRED_CLI_VALUES = Object.freeze([
  ['auto', 'Auto-detect installed AI CLI'],
  ['claude', 'Claude Code'],
  ['codex', 'Codex CLI'],
  ['gemini', 'Gemini CLI'],
  ['opencode', 'OpenCode'],
  ['pi', 'Pi'],
]);

const TOOL_VALUES = Object.freeze([
  ['claude', 'Claude Code (~/.claude/skills)'],
  ['codex', 'Codex (~/.agents/skills)'],
  ['opencode', 'OpenCode (~/.config/opencode/skills)'],
  ['cursor', 'Cursor (~/.cursor/skills)'],
  ['omp', 'OMP (~/.agents/skills)'],
  ['pi', 'Pi (~/.agents/skills)'],
  ['dsh-tui', 'DSH-TUI (~/.agents/skills)'],
  ['openclaw', 'OpenClaw (~/.openclaw/workspace/skills)'],
  ['cline', 'Cline (~/.cline/skills)'],
  ['copilot', 'GitHub Copilot (~/.copilot/skills)'],
  ['roo', 'Roo Code (~/.roo/skills)'],
  ['codebuddy', 'CodeBuddy (~/.codebuddy/skills)'],
  ['auto', 'Auto-detect installed AI tools'],
]);

const HOST_VALUES = Object.freeze([
  ['omp', 'OMP extension host'],
  ['pi', 'Pi extension host'],
  ['dsh-tui', 'DSH-TUI extension host'],
  ['codex', 'Codex extension host'],
  ['opencode', 'OpenCode extension host'],
]);

const MCP_HOST_VALUES = Object.freeze([
  ['claude', 'Claude Code (~/.claude.json)'],
  ['cursor', 'Cursor (~/.cursor/mcp.json)'],
  ['opencode', 'OpenCode (~/.config/opencode/opencode.json)'],
]);

const SKILL_TARGET_VALUES = Object.freeze([
  ['agents', '~/.agents/skills'],
  ['claude', '~/.claude/skills'],
  ['opencode', '~/.config/opencode/skills'],
  ['cursor', '~/.cursor/skills'],
  ['openclaw', '~/.openclaw/workspace/skills'],
  ['cline', '~/.cline/skills'],
  ['copilot', '~/.copilot/skills'],
  ['roo', '~/.roo/skills'],
  ['codebuddy', '~/.codebuddy/skills'],
  ['default', 'Reset to default skill target'],
  ['all-detected', 'Enable all detected skill target dirs'],
]);

const PROJECT_TARGET_VALUES = Object.freeze([
  ['agents', '.agents/skills'],
  ['claude', '.claude/skills'],
  ['opencode', '.opencode/skills'],
  ['cursor', '.cursor/skills'],
  ['cline', '.cline/skills'],
  ['copilot', '.github/skills'],
  ['roo', '.roo/skills'],
  ['codebuddy', '.codebuddy/skills'],
  ['auto', 'Reset to auto-detected project targets'],
]);

const COMPLETION_SHELLS = Object.freeze([
  ['bash', 'Bash completion script'],
  ['zsh', 'Zsh completion script'],
  ['fish', 'Fish completion script'],
  ['powershell', 'PowerShell completion script (5.1 & pwsh 7)'],
]);

const LIST_SCOPES = Object.freeze([
  ['skills', 'Global skills in <repo>/skills'],
  ['extensions', 'Host extensions in <repo>/extensions'],
  ['projects', 'Project skills under <repo>/projects'],
]);

const IMPORT_SUBCOMMANDS = Object.freeze([
  ['skills', 'Copy local skills directory into the repo'],
  ['extension', 'Copy a local host extension into the repo'],
]);

const DELIVERY_VALUES = Object.freeze([
  ['wrap', 'Wrap stdio command with agear run'],
  ['env-ref', 'Use host-native env placeholder references'],
]);

const RESOLVE_CHOICES = Object.freeze([
  ['local', 'Keep local version (alias: ours)'],
  ['repo', 'Use repo/remote version (alias: theirs)'],
]);

const GLOBAL_FLAGS = Object.freeze([
  ['--help', 'Show help'],
  ['-h', 'Show help'],
  ['--version', 'Show CLI version'],
  ['-v', 'Show CLI version'],
  ['--json', 'Output structured JSON (schema_version: 1)'],
  ['-j', 'Output structured JSON (schema_version: 1)'],
  ['--no-agear-skill', 'Skip auto-installing the built-in agear skill'],
]);

const VALUE_FLAGS = new Set([
  '-m', '--message', '--path', '-b', '--branch', '--host', '--project',
  '--skill-dirs', '--targets', '-p', '--profile', '-s', '--skill',
  '-a', '--agent', '--subpath', '--name', '--ref', '--exclude',
  '--command', '--arg', '--url', '--header', '--env', '--delivery', '--hosts', '--skills',
]);

const REPEATABLE_FLAGS = new Set(['-p', '--profile', '--arg', '--header', '--env', '--hosts', '--exclude']);

const COMMAND_FLAGS = Object.freeze({
  init: [
    ['--path', 'Custom local Git workspace directory'],
    ['--branch', 'Branch name (default: main)'],
    ['-b', 'Branch name (default: main)'],
    ['--read-only', 'Save machine in read-only sync mode'],
    ['--no-apply', 'Skip automatic local apply after cloning'],
    ['--no-agear-skill', 'Skip built-in agear companion skill'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  import: [
    ['--project', 'Import into a specific project'],
    ['--overwrite', 'Replace existing entries in the repo'],
    ['--link', 'Immediately link imported skills locally'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  add: [
    ['--project', 'Install skill(s) into a specific project'],
    ['--subpath', 'Subdirectory inside upstream repo containing SKILL.md'],
    ['--name', 'Override local skill ID'],
    ['--ref', 'Pin to an upstream branch or tag'],
    ['--branch', 'Alias for --ref'],
    ['--exclude', 'Comma-separated top-level paths to skip'],
    ['--no-apply', 'Do not apply links/copies after adding'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  update: [
    ['--check', 'Check upstream updates without modifying files'],
    ['--sync', 'Commit, push & apply after updating'],
    ['--force', 'Overwrite local customizations'],
    ['-f', 'Overwrite local customizations'],
    ['--overwrite', 'Overwrite local customizations'],
    ['--host', 'Limit apply step to a single host'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  upstream: [
    ['--project', 'Scope upstream command to a project'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  remove: [
    ['--keep-local', 'Restore local folder copy and ignore locally'],
    ['--dry-run', 'Preview removals without modifying files'],
    ['--force', 'Force deleting shared env profile(s)'],
    ['-f', 'Force deleting shared env profile(s)'],
    ['--project', 'Scope skill removal to a project'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  eject: [
    ['--restore-copies', 'Restore managed links as local folders'],
    ['--dry-run', 'Preview affected paths without writing'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  list: [
    ['--host', 'Filter extensions to one host'],
    ['--project', 'Filter project skills to a single project'],
    ['--issues', 'Show only entries needing attention'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  search: [
    ['--host', 'Filter extensions to one host'],
    ['--project', 'Filter project skills to a single project'],
    ['--issues', 'Show only entries needing attention'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  ignore: [
    ['--list', 'Show the current ignore list'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  unignore: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  project: [
    ['--name', 'Project name in <repo>/projects/'],
    ['--targets', 'Override project skill dirs'],
    ['--skill-dirs', 'Override project skill dirs'],
    ['--import', 'Import existing local project skills'],
    ['--no-import', 'Bind without importing existing skills'],
    ['--overwrite', 'Overwrite existing skills in repo'],
    ['--no-apply', 'Skip projecting after operation'],
    ['--dry-run', 'Preview changes without writing files'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project list': JSON_HELP_FLAGS,
  'project rename': JSON_HELP_FLAGS,
  'project unbind': JSON_HELP_FLAGS,
  'project add': [
    ['--name', 'Project name in <repo>/projects/'],
    ['--targets', 'Override project skill dirs'],
    ['--skill-dirs', 'Override project skill dirs'],
    ['--no-import', 'Bind without importing existing skills'],
    ['--overwrite', 'Overwrite existing skills in repo'],
    ['--no-apply', 'Skip projecting after import'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project bind': [
    ['--skill-dirs', 'Comma-separated presets or relative subdirs'],
    ['--import', 'Immediately import existing local skills'],
    ['--overwrite', 'Overwrite existing repo skills when importing'],
    ['--no-apply', 'Skip projecting after --import'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project targets': [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project import': [
    ['--overwrite', 'Overwrite existing skills in repo'],
    ['--no-apply', 'Skip projecting after import'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project move': [
    ['--to-global', 'Move project skill(s) into global scope'],
    ['--dry-run', 'Preview moves without modifying files'],
    ['--force', 'Overwrite conflicting destination skill'],
    ['-f', 'Overwrite conflicting destination skill'],
    ['--no-apply', 'Skip re-applying projections after moving'],
    ['--yes', 'Skip interactive confirmation'],
    ['-y', 'Skip interactive confirmation'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project remove': [
    ['--dry-run', 'Preview project removal without deleting files'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'project detach': [
    ['--read-only', 'Register detached source as read-only'],
    ['--no-pointer', 'Remove project without leaving source.json'],
    ['--branch', 'Branch name in standalone repo'],
    ['-b', 'Branch name in standalone repo'],
    ['--dry-run', 'Preview detach without modifying files'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  join: [
    ['--project', 'Join as project-scoped source (optional dir)'],
    ['--read-write', 'Join in read-write mode'],
    ['--branch', 'Branch name (default: main)'],
    ['-b', 'Branch name (default: main)'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  leave: JSON_HELP_FLAGS,
  share: [
    ['--project', 'Share from a project instead of global skills'],
    ['--skills', 'Comma-separated skill IDs to include'],
    ['--branch', 'Target branch name (default: main)'],
    ['-b', 'Target branch name (default: main)'],
    ['--all', 'Push all configured shares'],
    ['--create-repo', 'Create missing private GitHub repo via gh'],
    ['--dry-run', 'Preview diff without modifying remote'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'share create': [
    ['--project', 'Share from a project instead of global skills'],
    ['--skills', 'Comma-separated skill IDs to include'],
    ['--branch', 'Target branch name (default: main)'],
    ['-b', 'Target branch name (default: main)'],
    ['--create-repo', 'Create missing private GitHub repo via gh'],
    ['--dry-run', 'Preview diff without modifying remote'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'share push': [
    ['--skills', 'Override comma-separated skill IDs'],
    ['--all', 'Push all configured shares'],
    ['--create-repo', 'Create missing private GitHub repo via gh'],
    ['--dry-run', 'Preview diff without modifying remote'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'share pull': [
    ['--dry-run', 'Preview import without modifying files'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'share list': JSON_HELP_FLAGS,
  'share remove': JSON_HELP_FLAGS,
  mcp: [
    ['--dry-run', 'Preview changes without writing files'],
    ['--force', 'Overwrite conflicting local MCP entries'],
    ['-f', 'Overwrite conflicting local MCP entries'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'mcp list': JSON_HELP_FLAGS,
  'mcp add': [
    ['--command', 'Executable for stdio MCP server'],
    ['--arg', 'Argument for stdio command (repeatable)'],
    ['--url', 'Endpoint URL for http MCP server'],
    ['--header', 'HTTP header K=V (repeatable)'],
    ['--env', 'Required env variable names'],
    ['--profile', 'Custom env profile name'],
    ['-p', 'Custom env profile name'],
    ['--delivery', 'Secret delivery: wrap or env-ref'],
    ['--hosts', 'Target hosts: claude,cursor,opencode'],
    ['--no-apply', 'Save template without projecting locally'],
    ['--dry-run', 'Preview template & projections'],
    ['--force', 'Overwrite existing template & host entry'],
    ['-f', 'Overwrite existing template & host entry'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'mcp remove': [
    ['--dry-run', 'Preview removals without modifying files'],
    ['--force', 'Also remove locally modified host entries'],
    ['-f', 'Also remove locally modified host entries'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'mcp apply': [
    ['--dry-run', 'Preview host config changes'],
    ['--force', 'Overwrite locally modified MCP entries'],
    ['-f', 'Overwrite locally modified MCP entries'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'mcp import': [
    ['--dry-run', 'Read-only preview of local host MCP configs'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  env: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'env list': JSON_HELP_FLAGS,
  'env unset': JSON_HELP_FLAGS,
  'env add': [
    ['--project', 'Declare env vars on a project skill'],
    ['--profile', 'Custom env profile name'],
    ['-p', 'Custom env profile name'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'env check': [
    ['--skill', 'Check env profile linked to a skill ID'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'env setup': [
    ['--all', 'Re-enter existing variables as well'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'env set': [
    ['--stdin', 'Read value from stdin (scripts/CI only)'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'env remove': [
    ['--dry-run', 'Preview profile removal without writing'],
    ['--force', 'Force deleting shared env profile(s)'],
    ['-f', 'Force deleting shared env profile(s)'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  status: [
    ['--no-fetch', 'Skip git fetch (offline check)'],
    ['--host', 'Inspect only one host'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  diff: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  path: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  apply: [
    ['--dry-run', 'Preview actions without modifying files'],
    ['--host', 'Limit extension projection to one host'],
    ['--adopt', 'Replace identical local skill dirs with links'],
    ['--no-prune', 'Keep previously projected removed entries'],
    ['--force-mcp', 'Overwrite locally modified managed MCP entries'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  sync: [
    ['--message', 'Custom commit message'],
    ['-m', 'Custom commit message'],
    ['--pull-only', 'Fetch and apply remote changes only'],
    ['--no-push', 'Commit and merge locally without pushing'],
    ['--no-apply', 'Skip local apply after syncing'],
    ['--no-adopt-new', 'Do not auto-adopt new local skills'],
    ['--delete-removed', 'Remove locally deleted skills from repo'],
    ['--restore-removed', 'Restore locally deleted skills from repo'],
    ['--with-updates', 'Pull upstream skill updates before commit'],
    ['--abort', 'Abort an in-progress merge'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  resolve: [
    ['--dry-run', 'Preview resolution without writing'],
    ['--abort', 'Abort in-progress merge'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  run: [
    ['--profile', 'Env profile to inject (repeatable)'],
    ['-p', 'Env profile to inject (repeatable)'],
    ['--skill', 'Skill ID matching a single env profile'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  config: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  doctor: [
    ['--no-fetch', 'Skip remote Git connectivity checks'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  'self-update': [
    ['--check', 'Check for update without installing'],
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  tui: [
    ['--no-agear-skill', 'Skip built-in agear companion skill'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  onboard: [
    ['--no-agear-skill', 'Skip built-in agear companion skill'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
  completion: [
    ['--json', 'Output structured JSON'],
    ['-j', 'Output structured JSON'],
    ['--help', 'Show help'],
    ['-h', 'Show help'],
  ],
});

const COMMAND_ALIASES = Object.freeze({
  rm: 'remove',
  ls: 'list',
  find: 'search',
  setup: 'onboard',
  upgrade: 'self-update',
  unlink: 'eject',
});

const SHARE_SUBCOMMANDS = Object.freeze([
  ['create', 'Create and push a selective skill share'],
  ['push', 'Push updates for a share (or --all)'],
  ['pull', 'Pull remote share changes back locally'],
  ['list', 'List configured shares from shares.json'],
  ['remove', 'Remove share config and local cache'],
]);

const SUBCOMMAND_ALIASES = Object.freeze({
  project: Object.freeze({ ls: 'list', mv: 'rename', rm: 'remove', 'skill-dirs': 'targets' }),
  mcp: Object.freeze({ ls: 'list', rm: 'remove' }),
  env: Object.freeze({ ls: 'list', rm: 'unset' }),
  share: Object.freeze({ ls: 'list', rm: 'remove' }),
});

function listShareEntriesFast(state, env = process.env) {
  const candidates = [];
  if (state.repoPath && existsSync(join(state.repoPath, '.git'))) {
    candidates.push(join(state.repoPath, 'shares.json'));
  }
  const home = resolveHome(env);
  if (home || env?.AGEAR_CONFIG_DIR || env?.XDG_CONFIG_HOME) {
    const cfgDir = env?.AGEAR_CONFIG_DIR
      ? resolve(expandHome(env.AGEAR_CONFIG_DIR, home))
      : join(env?.XDG_CONFIG_HOME ? resolve(expandHome(env.XDG_CONFIG_HOME, home)) : join(home, '.config'), 'agear');
    candidates.push(join(cfgDir, 'shares.json'));
  }
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const raw = readSmallRegularFile(file);
      if (!raw) continue;
      const parsed = JSON.parse(raw);
      if (!parsed?.shares || typeof parsed.shares !== 'object' || Array.isArray(parsed.shares)) continue;
      return Object.entries(parsed.shares).sort(([a], [b]) => a.localeCompare(b)).map(([name, entry]) => {
        const scope = entry?.source?.kind === 'project' ? `project/${entry.source.project}` : 'global';
        const count = Array.isArray(entry?.skills) ? entry.skills.length : 0;
        return {
          value: sanitizeValue(name),
          description: sanitizeText(`${scope} · ${count} skill(s) · ${entry?.repo || ''}`),
        };
      });
    } catch {
      // try next candidate
    }
  }
  return [];
}

function readSmallRegularFile(filePath) {
  const info = statSync(filePath);
  if (!info.isFile() || info.size > MAX_COMPLETION_READ_BYTES) return null;
  return readFileSync(filePath, 'utf8');
}

function sanitizeText(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeValue(raw) {
  return String(raw ?? '').replace(/[\t\r\n\0]+/gu, '');
}

function toItems(pairs) {
  return pairs.map(([value, description]) => ({
    value: sanitizeValue(value),
    description: sanitizeText(description),
  }));
}

function resolveHome(env) {
  try {
    if (env?.HOME) return resolve(env.HOME);
    if (env?.USERPROFILE) return resolve(env.USERPROFILE);
    return homedir();
  } catch {
    return '';
  }
}

function expandHome(input, home) {
  if (typeof input !== 'string' || !input) return input;
  if (!home) return input;
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(home, input.slice(2));
  return input;
}

function resolveConfigFile(env, home) {
  if (env?.AGEAR_CONFIG_DIR) {
    return join(resolve(expandHome(env.AGEAR_CONFIG_DIR, home)), 'v2-config.json');
  }
  const xdgConfigBase = env?.XDG_CONFIG_HOME
    ? resolve(expandHome(env.XDG_CONFIG_HOME, home))
    : join(home, '.config');
  return join(xdgConfigBase, 'agear', 'v2-config.json');
}

function resolveDefaultRepoDir(env, home) {
  const xdgStateBase = env?.XDG_STATE_HOME
    ? resolve(expandHome(env.XDG_STATE_HOME, home))
    : join(home, '.local', 'state');
  return join(xdgStateBase, 'agear', 'repo');
}

function loadFastState(env = process.env) {
  const home = resolveHome(env);
  let raw = {};
  if (home || env?.AGEAR_CONFIG_DIR || env?.XDG_CONFIG_HOME) {
    try {
      const cfgFile = resolveConfigFile(env, home);
      if (existsSync(cfgFile)) {
        const parsed = JSON.parse(readFileSync(cfgFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          raw = parsed;
        }
      }
    } catch {
      raw = {};
    }
  }

  let repoPath = '';
  try {
    if (env?.AGEAR_REPO) {
      repoPath = resolve(expandHome(env.AGEAR_REPO, home));
    } else if (typeof raw.repoPath === 'string' && raw.repoPath.trim()) {
      repoPath = resolve(expandHome(raw.repoPath, home));
    } else if (home || env?.XDG_STATE_HOME) {
      repoPath = resolveDefaultRepoDir(env, home);
    }
  } catch {
    repoPath = '';
  }

  const projects = Object.create(null);
  if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
    for (const [k, v] of Object.entries(raw.projects)) {
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (typeof v === 'string' && v.trim()) {
        projects[k] = v.trim();
      }
    }
  }

  const ignoredSkills = Array.isArray(raw.ignoredSkills)
    ? raw.ignoredSkills.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => entry.trim())
    : [];

  const sources = Object.create(null);
  if (raw.sources && typeof raw.sources === 'object' && !Array.isArray(raw.sources)) {
    for (const [k, v] of Object.entries(raw.sources)) {
      if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v && typeof v === 'object') sources[k] = v;
    }
  }

  return { repoPath, projects, ignoredSkills, sources };
}

function isDirectoryEntry(parentDir, dirent) {
  if (dirent.isDirectory()) return true;
  if (dirent.isSymbolicLink()) {
    try {
      return statSync(join(parentDir, dirent.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function listSubdirs(dir) {
  if (!dir) return [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries
      .filter(entry => entry.name && !entry.name.startsWith('.') && isDirectoryEntry(dir, entry))
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function isSafeSegment(name) {
  return typeof name === 'string'
    && name.length > 0
    && name !== '.'
    && name !== '..'
    && !name.includes('/')
    && !name.includes('\\')
    && !name.includes('\0');
}

function readSkillDescription(skillDir) {
  try {
    const file = join(skillDir, 'SKILL.md');
    if (!existsSync(file)) return '';
    const text = readSmallRegularFile(file);
    if (text === null) return '';
    const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1] ?? '';
    if (!fm) return '';
    let desc = '';
    const single = fm.match(/^description:\s*(.+)$/mu)?.[1]?.trim() ?? '';
    if (single && single !== '|' && single !== '>' && single !== '|-' && single !== '>-') {
      desc = single.replace(/^["']|["']$/gu, '').trim();
    } else {
      const multi = fm.match(/^description:\s*[>|]-?\s*\r?\n((?:[ \t]+.+\r?\n?)+)/mu)?.[1];
      if (multi) desc = multi.split(/\r?\n/u).map(line => line.trim()).join(' ');
    }
    desc = sanitizeText(desc);
    return desc.length > 68 ? `${desc.slice(0, 65)}...` : desc;
  } catch {
    return '';
  }
}

function listGlobalSkills(repoPath) {
  const skillsDir = repoPath ? join(repoPath, 'skills') : '';
  return listSubdirs(skillsDir).map(id => ({
    value: id,
    description: readSkillDescription(join(skillsDir, id)) || 'global skill',
  }));
}

function listProjects(state) {
  const map = new Map();
  for (const [name, localDir] of Object.entries(state.projects)) {
    if (isSafeSegment(name)) map.set(name, sanitizeText(localDir));
  }
  const projectsDir = state.repoPath ? join(state.repoPath, 'projects') : '';
  for (const name of listSubdirs(projectsDir)) {
    if (!map.has(name)) map.set(name, 'repo-only');
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([value, description]) => ({ value, description }));
}

function listProjectSkills(repoPath, projectName) {
  if (!repoPath || !isSafeSegment(projectName)) return [];
  const dir = join(repoPath, 'projects', projectName, 'skills');
  return listSubdirs(dir).map(id => ({
    value: id,
    description: readSkillDescription(join(dir, id)) || `project skill (${projectName})`,
  }));
}

function listAllProjectSkillRefs(state) {
  if (!state.repoPath) return [];
  const out = [];
  for (const proj of listProjects(state)) {
    const dir = join(state.repoPath, 'projects', proj.value, 'skills');
    for (const id of listSubdirs(dir)) {
      out.push({
        value: `project/${proj.value}/${id}`,
        description: readSkillDescription(join(dir, id)) || `project skill (${proj.value})`,
      });
    }
  }
  return out;
}

function listExtensions(repoPath) {
  if (!repoPath) return [];
  const extRoot = join(repoPath, 'extensions');
  const out = [];
  for (const host of listSubdirs(extRoot)) {
    for (const id of listSubdirs(join(extRoot, host))) {
      out.push({ value: `${host}/${id}`, description: `${host} extension` });
    }
  }
  return out;
}

function listUpstreamSkillKeys(repoPath) {
  if (!repoPath) return [];
  try {
    const file = join(repoPath, 'upstreams.json');
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed?.skills || typeof parsed.skills !== 'object' || Array.isArray(parsed.skills)) return [];
    const out = [];
    for (const [key, meta] of Object.entries(parsed.skills)) {
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const desc = sanitizeText(meta?.source || meta?.url || 'tracked upstream skill');
      out.push({ value: key, description: desc || 'tracked upstream skill' });
    }
    return out;
  } catch {
    return [];
  }
}

function listMcpServerIds(repoPath) {
  if (!repoPath) return [];
  try {
    const dir = join(repoPath, 'mcp');
    if (!existsSync(dir)) return [];
    const entries = readdirSync(dir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (!id) continue;
      let desc = 'MCP server template';
      try {
        const raw = readSmallRegularFile(join(dir, entry.name));
        if (raw !== null) {
          const parsed = JSON.parse(raw);
          const transport = sanitizeText(parsed?.transport || '');
          const target = sanitizeText(parsed?.command || parsed?.url || '');
          if (transport && target) desc = `${transport}: ${target}`;
          else if (transport) desc = `${transport} MCP server`;
        }
      } catch {
        desc = 'MCP server template';
      }
      out.push({ value: id, description: desc });
    }
    return out;
  } catch {
    return [];
  }
}

function describeEnvProfile(raw, fallback) {
  const explicit = sanitizeText(raw?.description || '');
  if (explicit) return explicit;
  const keys = Array.isArray(raw?.keys) ? raw.keys : (Array.isArray(raw?.vars) ? raw.vars : []);
  if (keys.length) return `${keys.length} env var(s)`;
  return fallback;
}

function readEnvProfilesFile(filePath, scopePrefix, fallback, out) {
  try {
    if (!existsSync(filePath)) return;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed?.profiles || typeof parsed.profiles !== 'object' || Array.isArray(parsed.profiles)) return;
    for (const [id, raw] of Object.entries(parsed.profiles)) {
      if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
      const value = scopePrefix ? `${scopePrefix}:${id}` : id;
      out.push({ value, description: describeEnvProfile(raw, fallback) });
    }
  } catch {
    // ignore corrupt env-profiles.json
  }
}

function listEnvProfiles(repoPath) {
  if (!repoPath) return [];
  const out = [];
  readEnvProfilesFile(join(repoPath, 'env-profiles.json'), '', 'env profile', out);
  const projectsDir = join(repoPath, 'projects');
  for (const proj of listSubdirs(projectsDir)) {
    readEnvProfilesFile(
      join(projectsDir, proj, 'env-profiles.json'),
      `project/${proj}`,
      `project env profile (${proj})`,
      out,
    );
  }
  return out;
}

function extractPositionals(tokens) {
  const positionals = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i] ?? '');
    if (tok === '--') {
      for (let j = i + 1; j < tokens.length; j++) positionals.push(String(tokens[j] ?? ''));
      break;
    }
    if (VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    positionals.push(tok);
  }
  return positionals;
}

function getFlagValue(tokens, flagNames) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = String(tokens[i] ?? '');
    if (tok === '--') break;
    for (const name of flagNames) {
      if (tok === name && i + 1 < tokens.length) return String(tokens[i + 1] ?? '');
      if (name.startsWith('--') && tok.startsWith(`${name}=`)) return tok.slice(name.length + 1);
    }
  }
  return '';
}

function hasFlag(tokens, flagName) {
  for (const tok of tokens) {
    if (tok === '--') break;
    if (tok === flagName) return true;
  }
  return false;
}

function filterOutEntered(items, enteredList) {
  const entered = new Set(enteredList);
  return items.filter(item => !entered.has(item.value));
}

function completeCommaSeparated(items, current) {
  const commaIdx = current.lastIndexOf(',');
  if (commaIdx === -1) return items;
  const prefix = current.slice(0, commaIdx + 1);
  const chosen = new Set(
    current
      .slice(0, commaIdx)
      .split(',')
      .map(part => part.trim())
      .filter(Boolean),
  );
  return items
    .filter(item => !chosen.has(item.value) && item.value !== 'auto')
    .map(item => ({
      value: `${prefix}${item.value}`,
      description: item.description,
    }));
}

function completeFlags(command, subcommand, before, current) {
  const canonical = COMMAND_ALIASES[command] ?? command;
  const canonicalSub = subcommand ? (SUBCOMMAND_ALIASES[canonical]?.[subcommand] ?? subcommand) : '';
  const subKey = canonicalSub ? `${canonical} ${canonicalSub}` : '';
  const list = COMMAND_FLAGS[subKey] ?? COMMAND_FLAGS[canonical] ?? GLOBAL_FLAGS;
  const used = new Set();
  for (const tok of before) {
    if (tok === '--') break;
    const eqIdx = tok.indexOf('=');
    const name = tok.startsWith('--') && eqIdx > 2 ? tok.slice(0, eqIdx) : tok;
    if (name.startsWith('-') && !REPEATABLE_FLAGS.has(name)) {
      used.add(name);
    }
  }
  return toItems(list).filter(item => !used.has(item.value) || item.value === current);
}

function filterAndRank(items, prefix) {
  const seen = new Map();
  for (const item of items) {
    const value = sanitizeValue(item?.value);
    if (!value) continue;
    const description = sanitizeText(item?.description);
    if (!seen.has(value)) {
      seen.set(value, description);
    } else if (!seen.get(value) && description) {
      seen.set(value, description);
    }
  }

  const p = String(prefix ?? '');
  const pLower = p.toLowerCase();
  const exact = [];
  const ci = [];
  for (const [value, description] of seen.entries()) {
    if (!p || value.startsWith(p)) {
      exact.push({ value, description });
    } else if (value.toLowerCase().startsWith(pLower)) {
      ci.push({ value, description });
    }
  }
  const byValue = (a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  exact.sort(byValue);
  ci.sort(byValue);
  return [...exact, ...ci].slice(0, MAX_COMPLETIONS);
}

/**
 * Parse `agear __complete --shell <sh> --cword <n> -- <words...>` arguments.
 * Also handles shells (like Windows PowerShell 5.1) that may drop a standalone `--`.
 */
export function parseCompleteArgv(argv = []) {
  const args = Array.isArray(argv) ? argv.map(a => String(a ?? '')) : [];
  let shell = '';
  let cword = NaN;
  let wordsStart = 0;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      wordsStart = i + 1;
      break;
    }
    if (arg === '--shell') {
      shell = args[++i] ?? '';
      wordsStart = i + 1;
      continue;
    }
    if (arg.startsWith('--shell=')) {
      shell = arg.slice('--shell='.length);
      wordsStart = i + 1;
      continue;
    }
    if (arg === '--cword') {
      cword = Number.parseInt(args[++i] ?? '', 10);
      wordsStart = i + 1;
      continue;
    }
    if (arg.startsWith('--cword=')) {
      cword = Number.parseInt(arg.slice('--cword='.length), 10);
      wordsStart = i + 1;
      continue;
    }
    wordsStart = i;
    break;
  }

  return {
    shell: shell.toLowerCase(),
    cword,
    words: args.slice(wordsStart),
  };
}

/**
 * Compute ranked dynamic completions without spawning subprocesses or writing to disk.
 */
export function getCompletions({ shell: _shell = '', cword, words = [], env = process.env } = {}) {
  try {
    if (!Number.isInteger(cword) || cword < 0) return [];
    if (cword === 0) return [];

    const wordList = Array.isArray(words) ? words.map(w => String(w ?? '')) : [];
    const current = cword < wordList.length ? wordList[cword] : '';
    const before = wordList.slice(1, Math.min(cword, wordList.length));
    const after = cword < wordList.length ? wordList.slice(cword + 1) : [];

    // Top-level command position
    if (before.length === 0) {
      if (current.startsWith('-')) {
        return filterAndRank(toItems(GLOBAL_FLAGS), current);
      }
      return filterAndRank(toItems(TOP_LEVEL_COMMANDS), current);
    }

    const command = before[0];
    const canonical = COMMAND_ALIASES[command] ?? command;
    const argsBefore = before.slice(1);
    const allOtherArgs = [...argsBefore, ...after];
    const prev = before[before.length - 1];
    const state = loadFastState(env);

    // Value-flag completion (only when not typing a new flag)
    if (!current.startsWith('-') && VALUE_FLAGS.has(prev)) {
      if (prev === '--project') return filterAndRank(listProjects(state), current);
      if (prev === '-p' || prev === '--profile') return filterAndRank(listEnvProfiles(state.repoPath), current);
      if (prev === '--skill' || prev === '-s') return filterAndRank(listGlobalSkills(state.repoPath), current);
      if (prev === '--host') return filterAndRank(toItems(HOST_VALUES), current);
      if (prev === '--hosts') return filterAndRank(completeCommaSeparated(toItems(MCP_HOST_VALUES), current), current);
      if (prev === '--delivery') return filterAndRank(toItems(DELIVERY_VALUES), current);
      if (prev === '--skills' && canonical === 'share') {
        const posForShare = extractPositionals(argsBefore);
        const shareSub = SUBCOMMAND_ALIASES.share[posForShare[0]] || posForShare[0];
        let projName = null;
        for (let i = 0; i < argsBefore.length; i++) {
          const tok = argsBefore[i];
          if (tok === '--project' && i + 1 < argsBefore.length) {
            projName = argsBefore[i + 1];
          } else if (tok.startsWith('--project=')) {
            projName = tok.slice('--project='.length);
          }
        }
        if (!projName && shareSub === 'push' && posForShare[1]) {
          const shareItem = listShareEntriesFast(state, env).find(s => s.value === posForShare[1]);
          const scopeMatch = shareItem?.description?.match(/^project\/([^ ]+)/u);
          if (scopeMatch) projName = scopeMatch[1];
        }
        const candidates = projName
          ? listProjectSkills(state.repoPath, projName)
          : listGlobalSkills(state.repoPath);
        return filterAndRank(completeCommaSeparated(candidates, current), current);
      }
      return [];
    }

    const pos = extractPositionals(argsBefore);

    // Flag completion when current token starts with '-'
    if (current.startsWith('-')) {
      return filterAndRank(completeFlags(command, pos[0] ?? '', argsBefore, current), current);
    }

    // Handle `project`
    if (canonical === 'project') {
      if (pos.length === 0) return filterAndRank(toItems(PROJECT_SUBCOMMANDS), current);
      const sub = pos[0];
      if (pos.length === 1 && ['move', 'detach', 'bind', 'targets', 'import', 'rename', 'unbind', 'remove', 'rm', 'mv', 'skill-dirs'].includes(sub)) {
        return filterAndRank(listProjects(state), current);
      }
      if (sub === 'move' && pos.length >= 2) {
        const projName = pos[1];
        const toGlobal = hasFlag(allOtherArgs, '--to-global');
        const enteredSkills = pos.slice(2);
        const candidates = toGlobal
          ? listProjectSkills(state.repoPath, projName)
          : listGlobalSkills(state.repoPath);
        return filterAndRank(filterOutEntered(candidates, enteredSkills), current);
      }
      if ((sub === 'targets' || sub === 'skill-dirs') && pos.length === 2) {
        return filterAndRank(completeCommaSeparated(toItems(PROJECT_TARGET_VALUES), current), current);
      }
      return [];
    }

    // Handle `remove` / `rm`
    if (canonical === 'remove') {
      const explicitProject = getFlagValue(allOtherArgs, ['--project']);
      if (explicitProject) {
        const entered = pos[0] === 'skill' || pos[0] === 'skills' ? pos.slice(1) : pos;
        return filterAndRank(filterOutEntered(listProjectSkills(state.repoPath, explicitProject), entered), current);
      }
      if (pos.length === 0) {
        return filterAndRank([
          ...toItems(REMOVE_TYPES),
          ...listGlobalSkills(state.repoPath),
          ...listAllProjectSkillRefs(state),
        ], current);
      }
      const head = pos[0];
      if (head === 'skill' || head === 'skills') {
        return filterAndRank(filterOutEntered(listGlobalSkills(state.repoPath), pos.slice(1)), current);
      }
      if (head === 'project' || head === 'projects') {
        const projCandidates = listProjects(state);
        const refCandidates = [];
        for (const p of projCandidates) {
          for (const sk of listProjectSkills(state.repoPath, p.value)) {
            refCandidates.push({ value: `${p.value}/${sk.value}`, description: sk.description });
          }
        }
        if (pos.length >= 2 && !pos[1].includes('/')) {
          return filterAndRank(filterOutEntered([
            ...listProjectSkills(state.repoPath, pos[1]),
            ...projCandidates,
            ...refCandidates,
          ], pos.slice(2)), current);
        }
        return filterAndRank(filterOutEntered([...projCandidates, ...refCandidates], pos.slice(1)), current);
      }
      if (head === 'extension' || head === 'extensions') {
        return filterAndRank(filterOutEntered([
          ...listExtensions(state.repoPath),
          ...toItems(HOST_VALUES),
        ], pos.slice(1)), current);
      }
      if (head === 'env' || head === 'envs') {
        return filterAndRank(filterOutEntered(listEnvProfiles(state.repoPath), pos.slice(1)), current);
      }
      return filterAndRank(filterOutEntered([
        ...listGlobalSkills(state.repoPath),
        ...listAllProjectSkillRefs(state),
      ], pos), current);
    }

    // Handle `leave`
    if (canonical === 'leave') {
      if (pos.length === 0) {
        const sourceItems = Object.entries(state.sources ?? {}).map(([id, entry]) => ({
          value: id,
          description: sanitizeText(`${entry.mode || 'read-only'} · ${entry.scope || 'global'} · ${entry.repo || ''}`),
        }));
        return filterAndRank(sourceItems, current);
      }
      return [];
    }

    // Handle `share`
    if (canonical === 'share') {
      if (pos.length === 0) {
        return filterAndRank(toItems(SHARE_SUBCOMMANDS), current);
      }
      const sub = SUBCOMMAND_ALIASES.share[pos[0]] || pos[0];
      if (['push', 'pull', 'remove'].includes(sub) && pos.length === 1) {
        const shareItems = listShareEntriesFast(state, env);
        return filterAndRank(shareItems, current);
      }
      return [];
    }

    // Handle `ignore` / `unignore`
    if (canonical === 'ignore') {
      const excluded = [...pos, ...state.ignoredSkills];
      return filterAndRank(filterOutEntered([
        ...listGlobalSkills(state.repoPath),
        ...listAllProjectSkillRefs(state),
      ], excluded), current);
    }
    if (canonical === 'unignore') {
      const items = state.ignoredSkills.map(value => ({ value, description: 'ignored locally' }));
      return filterAndRank(filterOutEntered(items, pos), current);
    }

    // Handle `update` / `upstream`
    if (canonical === 'update') {
      return filterAndRank(filterOutEntered(listUpstreamSkillKeys(state.repoPath), pos), current);
    }
    if (canonical === 'upstream') {
      if (pos.length === 0) return filterAndRank(toItems(UPSTREAM_SUBCOMMANDS), current);
      if (['pin', 'remove', 'untrack'].includes(pos[0]) && pos.length === 1) {
        return filterAndRank(listUpstreamSkillKeys(state.repoPath), current);
      }
      return [];
    }

    // Handle `mcp`
    if (canonical === 'mcp') {
      if (pos.length === 0) return filterAndRank(toItems(MCP_SUBCOMMANDS), current);
      if ((pos[0] === 'remove' || pos[0] === 'rm') && pos.length === 1) {
        return filterAndRank(listMcpServerIds(state.repoPath), current);
      }
      return [];
    }

    // Handle `env`
    if (canonical === 'env') {
      if (pos.length === 0) return filterAndRank(toItems(ENV_SUBCOMMANDS), current);
      const sub = pos[0];
      if (['check', 'setup', 'remove', 'rm'].includes(sub)) {
        return filterAndRank(filterOutEntered(listEnvProfiles(state.repoPath), pos.slice(1)), current);
      }
      if (sub === 'add' && pos.length === 1) {
        const proj = getFlagValue(allOtherArgs, ['--project']);
        const skills = proj ? listProjectSkills(state.repoPath, proj) : listGlobalSkills(state.repoPath);
        return filterAndRank(skills, current);
      }
      return [];
    }

    // Handle `config`
    if (canonical === 'config') {
      if (pos.length === 0) return filterAndRank(toItems(CONFIG_SUBCOMMANDS), current);
      const sub = pos[0];
      if ((sub === 'get' || sub === 'set') && pos.length === 1) {
        return filterAndRank(toItems(CONFIG_KEYS), current);
      }
      if (sub === 'set' && pos.length === 2) {
        const key = pos[1];
        if (key === 'syncMode') return filterAndRank(toItems(SYNC_MODE_VALUES), current);
        if (key === 'preferredCli') return filterAndRank(toItems(PREFERRED_CLI_VALUES), current);
        if (key === 'tools') return filterAndRank(completeCommaSeparated(toItems(TOOL_VALUES), current), current);
        if (key === 'hosts') return filterAndRank(completeCommaSeparated(toItems([...HOST_VALUES, ['auto', 'Auto-detect hosts']]), current), current);
        if (key === 'skillTargets') return filterAndRank(completeCommaSeparated(toItems(SKILL_TARGET_VALUES), current), current);
      }
      return [];
    }

    // Handle `completion`
    if (canonical === 'completion') {
      if (pos.length === 0) return filterAndRank(toItems(COMPLETION_SHELLS), current);
      return [];
    }

    // Handle `list` / `search`
    if (canonical === 'list' || canonical === 'search') {
      if (pos.length === 0) return filterAndRank(toItems(LIST_SCOPES), current);
      return [];
    }

    // Handle `import`
    if (canonical === 'import') {
      if (pos.length === 0) return filterAndRank(toItems(IMPORT_SUBCOMMANDS), current);
      if (pos[0] === 'extension' && pos.length === 1) return filterAndRank(toItems(HOST_VALUES), current);
      return [];
    }

    // Handle `resolve`
    if (canonical === 'resolve' && pos.length === 1) {
      return filterAndRank(toItems(RESOLVE_CHOICES), current);
    }

    // Handle `help`
    if (canonical === 'help' && pos.length === 0) {
      return filterAndRank(toItems(TOP_LEVEL_COMMANDS), current);
    }

    return [];
  } catch {
    return [];
  }
}

/**
 * Format completion candidates as LF-separated `value\tdescription` lines.
 */
export function formatCompletions(items = []) {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map(item => `${sanitizeValue(item?.value)}\t${sanitizeText(item?.description)}`)
    .join('\n') + '\n';
}

/**
 * Ultra-fast CLI entry for `agear __complete ...`. Never throws or writes to stderr.
 */
export function runFastComplete(argv = [], { stdout = process.stdout, env = process.env } = {}) {
  try {
    const parsed = parseCompleteArgv(argv);
    const items = getCompletions({ ...parsed, env });
    const output = formatCompletions(items);
    if (output) stdout.write(output);
    return items;
  } catch {
    return [];
  }
}
