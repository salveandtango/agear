import { readFileSync } from 'node:fs';
import { runApply } from './commands/apply.mjs';
import { formatConfigHelp, runConfig } from './commands/config.mjs';
import { runDoctor } from './commands/doctor.mjs';
import { runEnv } from './commands/env.mjs';
import { runImport } from './commands/import.mjs';
import { runInit } from './commands/init.mjs';
import { runDiff, runPath } from './commands/inspect.mjs';
import { runList } from './commands/list.mjs';
import { runProject } from './commands/project.mjs';
import { runRemove } from './commands/remove.mjs';
import { runSelfUpdate } from './commands/self-update.mjs';
import { runStatus } from './commands/status.mjs';
import { runSync } from './commands/sync.mjs';
import { runAddSkill, runUpdateSkills, runUpstream } from './commands/update.mjs';
import { checkGitInstalled } from './core/git.mjs';
import { callout, section, style } from './core/ui.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const VERSION = pkg.version;

export function renderMainHelp() {
  const row = (cmd, desc) => `  ${style.cmd(cmd.padEnd(28))} ${style.dim(desc)}`;
  return [
    `${style.title(`agear ${VERSION}`)} ${style.dim('— Git-backed multi-machine sync for Agent Skills & Extensions')}`,
    '',
    `${section('Usage:')}`,
    `  ${style.cmd('agear')} ${style.cyan('<command>')} ${style.dim('[options]')}`,
    '',
    section('Setup & Sync:'),
    row('init [remote-url]', 'Initialize or clone the local sync Git workspace'),
    row('status', 'Show Git sync state, host projections & local skills audit'),
    row('diff [filter]', 'Show colored diffs for workspace & bound-project edits'),
    row('path', 'Print the resolved sync workspace directory path'),
    row('sync', 'Scan secrets, commit, pull/merge (AI conflicts), push & apply'),
    row('apply', 'Project repo skills & extensions onto this machine'),
    '',
    section('Skills, Extensions & Projects:'),
    row('import skills [dir]', 'Copy valid local skills (default ~/.agents/skills) into repo'),
    row('import extension <h> <d>', 'Copy a local host extension (omp|pi|dsh-tui|codex) into repo'),
    row('add <owner/repo|url>', 'Install skill(s) from GitHub and track upstream updates'),
    row('update [skill-id...]', 'Check or pull latest upstream GitHub updates for skills'),
    row('remove [skill|ext] <id>', 'Remove a skill or extension from repo, upstreams & host (alias: rm)'),
    row('upstream [list|import-lock]', 'Manage tracked GitHub skill upstreams (upstreams.json)'),
    row('list [scope] [query]', 'List/search managed skills & extensions (--issues for unsynced)'),
    row('project [list|bind|unbind]', 'Bind and project per-project skills, extensions, and files'),
    '',
    section('Credentials & Configuration:'),
    row('env [list|check|setup|set]', 'Manage local-only skill credentials (never committed to Git)'),
    row('config [list|get|set]', 'View or change workspace, host, and AI resolver settings'),
    '',
    section('Diagnostics & Maintenance:'),
    row('doctor [--no-fetch]', 'Check runtime, Git/gh auth, hosts, skills, projects & env health'),
    row('self-update [--check]', 'Check for and install the latest version of agear'),
    '',
    section('Common options:'),
    row('--version, -v', 'Show CLI version'),
    row('--help, -h', 'Show help (works on any subcommand, e.g. `agear apply -h`)'),
    '',
    section('How it works:'),
    `  ${style.dim('GitHub Upstreams --(')}${style.cmd('update')}${style.dim(')-->')} ${style.bold('Local Sync Repo')} ${style.dim('<--(')}${style.cmd('sync')}${style.dim(')--> Your Git Remote')}`,
    `                                        ${style.dim('|')}`,
    `                                     ${style.dim('(')}${style.cmd('apply')}${style.dim(')')}`,
    `                                        ${style.dim('v')}`,
    `                        ${style.dim('~/.agents/skills, Hosts & Projects')}`,
    '',
    callout('Quick start', [
      `${style.bold('1. First machine')}  ${style.dim('(organize or import existing skills)')}`,
      `   ${style.cmd('agear init <your-git-repo-url>')}`,
      `   ${style.cmd('agear import skills --link')}  ${style.dim('# or manually copy useful skills into <repo>/skills/')}`,
      `   ${style.cmd('agear sync')}`,
      '',
      `${style.bold('2. Other machines')} ${style.dim('(clone & project onto local hosts)')}`,
      `   ${style.cmd('agear init <your-git-repo-url>')}`,
      `   ${style.cmd('agear apply --adopt --migrate-legacy')}`,
      '',
      `${style.bold('3. Daily workflow')} ${style.dim('— edit skills/extensions directly, then run')} ${style.cmd('agear sync')}`,
    ], 'info'),
  ].join('\n');
}

export const MAIN_HELP = renderMainHelp();

const SUBCOMMAND_HELP = {
  init: `Usage: agear init [remote-url] [options]

Initialize a new sync workspace or clone an existing one from a Git remote.

Options:
  --path <dir>              Custom local Git workspace directory
  --branch <name>           Branch name (default: main)
  -h, --help                Show this help`,

  import: `Usage: agear import <skills|extension> [args] [options]

Subcommands:
  skills [source-dir]       Copy local skills (default ~/.agents/skills) into the repo
  extension <host> <dir>    Copy a local host extension (omp|pi|dsh-tui|codex|opencode) into the repo

Run \`agear import <subcommand> -h\` for subcommand details.`,

  'import skills': `Usage: agear import skills [source-dir] [options]

Copy existing local skills into <repo>/skills/ (dereferencing symlinks and skipping node_modules/.git).

Options:
  --overwrite               Replace existing skills of the same name in the repo
  --link                    Immediately link/adopt imported skills back to configured skillTargets
  -h, --help                Show this help`,

  'import extension': `Usage: agear import extension <omp|pi|dsh-tui|codex|opencode> <source-dir> [options]

Copy a local extension directory into <repo>/extensions/<host>/<id>.

Options:
  --overwrite               Replace existing extension of the same ID in the repo
  -h, --help                Show this help`,

  add: `Usage: agear add <owner/repo | git-url> [options]

Install skill(s) from a GitHub/Git repo and record upstream tracking in upstreams.json.

Options:
  --subpath <dir>           Subdirectory inside the upstream repo containing SKILL.md
  --name <skill-id>         Override local skill ID (or select one skill from a multi-skill repo)
  --ref <branch|tag>        Pin to a specific upstream branch or tag
  --exclude <a,b>           Top-level directories/files to skip when copying (e.g. assets,_archive)
  --no-apply                Do not immediately project links after adding
  -h, --help                Show this help`,

  update: `Usage: agear update [skill-id...] [options]

Check or pull latest upstream GitHub updates for tracked skills in upstreams.json.

Options:
  --check                   Check GitHub for newer upstream commits without modifying files
  --sync                    Automatically commit, push, and apply after updating skills
  --host <host>             Limit apply step to a single host (with --sync)
  -h, --help                Show this help`,

  upstream: `Usage: agear upstream <list|import-lock|remove> [args]

Manage tracked upstream GitHub skill sources in <repo>/upstreams.json.

Subcommands:
  list                      List all tracked upstream skills and pinned commits
  import-lock [path]        Import GitHub sources from ~/.agents/.skill-lock.json
  remove <skill-id>         Stop tracking upstream updates for a skill (keeps local files)

Run \`agear upstream <subcommand> -h\` for subcommand details.`,

  'upstream list': `Usage: agear upstream list
List all tracked GitHub skill sources recorded in <repo>/upstreams.json.`,

  'upstream import-lock': `Usage: agear upstream import-lock [lockfile-path]
Import GitHub skill sources from a standard .skill-lock.json (default: ~/.agents/.skill-lock.json).`,

  'upstream remove': `Usage: agear upstream remove <skill-id>
Remove upstream tracking for <skill-id> from upstreams.json without deleting the skill files.`,

  remove: `Usage: agear remove [skill] <skill-id> [options]
       agear remove extension <host>/<id> | <host> <id> [options]

Alias: rm

Cleanly remove a managed skill or host extension from the sync workspace,
upstreams.json, and local host links/registrations, then run \`agear sync\`
to propagate the deletion to other machines.

Subcommands:
  skill <skill-id>          Remove a skill from <repo>/skills/ and unlink targets
  extension <host>/<id>     Remove an extension from <repo>/extensions/<host>/ and uninstall locally

Options:
  --dry-run                 Preview what would be removed without modifying files or hosts
  -h, --help                Show this help

Run \`agear remove <skill|extension> -h\` for details.`,

  'remove skill': `Usage: agear remove [skill] <skill-id> [--dry-run]

Alias: agear rm [skill] <skill-id>

Remove <repo>/skills/<skill-id>, delete any matching entry in upstreams.json,
unlink managed symlinks across configured skillTargets (protecting unmanaged
local files/directories), and update the applied ledger.

Options:
  --dry-run                 Preview actions without deleting files or updating state
  -h, --help                Show this help`,

  'remove extension': `Usage: agear remove extension <omp|pi|dsh-tui|codex|opencode>/<id> [--dry-run]
       agear remove extension <omp|pi|dsh-tui|codex|opencode> <id> [--dry-run]

Alias: agear rm extension ...

Remove <repo>/extensions/<host>/<id>, clean any matching upstreams.json entry,
uninstall/unlink from the local host if available, and update the applied ledger.

Options:
  --dry-run                 Preview actions without modifying files or hosts
  -h, --help                Show this help`,

  list: `Usage: agear list [skills | extensions] [query] [options]

List managed Skills and/or Extensions in the sync workspace along with their local projection and upstream status.
Pass [query] to filter case-insensitively by ID, description, host, or upstream source.

Subcommands:
  skills [query]            List only Skills (with target projection state and upstream source)
  extensions [query]        List only host Extensions (omp, pi, dsh-tui, codex, opencode)

Options:
  --host <host>             Filter extensions to one host (omp|pi|dsh-tui|codex|opencode)
  --issues                  Show only entries not in a clean synced state
  --json                    Output structured JSON
  -h, --help                Show this help`,

  'list skills': `Usage: agear list skills [query] [--issues] [--json]
List all Skills in <repo>/skills/ with projection status across skillTargets and upstream GitHub source.`,

  'list extensions': `Usage: agear list extensions [query] [--host <omp|pi|dsh-tui|codex|opencode>] [--issues] [--json]
List all Extensions in <repo>/extensions/<host>/ with version and local registration status.`,

  project: `Usage: agear project <list | bind | unbind> [args]

Manage project-scoped skills, OMP extensions, and root files stored under <repo>/projects/<name>/.

Subcommands:
  list                      List projects in the repo and their local bindings
  bind <name> <local-dir>   Bind <repo>/projects/<name> to a local project directory on this machine
  unbind <name>             Remove the local binding for <name> (leaves files untouched)

Run \`agear project <subcommand> -h\` for details.`,

  'project list': `Usage: agear project list
List all projects under <repo>/projects/ and show where each is bound on this machine.`,

  'project bind': `Usage: agear project bind <name> <local-dir>
Bind <repo>/projects/<name> to <local-dir>. Then run \`agear apply --adopt\` to project in-workspace managed copies:
  - projects/<name>/skills/*          -> <local-dir>/.agents/skills/* (in-workspace copies so agy/OMP/Pi/DSH/Codex all see them)
  - projects/<name>/extensions/omp/*  -> <local-dir>/.omp/extensions/*
  - projects/<name>/files/**          -> <local-dir>/**`,

  'project unbind': `Usage: agear project unbind <name>
Remove the local binding for <name> from v2-config.json (does not delete local files).`,

  status: `Usage: agear status [options]

Show local vs remote Git sync state and local host projection state.

Options:
  --no-fetch                Skip \`git fetch\` (offline check)
  --host <host>             Inspect only one host (omp|pi|dsh-tui|codex|opencode)
  -h, --help                Show this help`,

  diff: `Usage: agear diff [filter] [options]

Show colored unified diffs for uncommitted sync workspace changes (edits, added,
and deleted files) as well as unharvested local-modified or conflicting items in
bound projects.

Pass [filter] to match file paths, unit names (e.g. skill/foo, project/App), or IDs.

Options:
  -h, --help                Show this help`,

  path: `Usage: agear path [options]

Print the resolved local sync workspace directory path cleanly (with no ANSI
codes or extra text), suitable for shell substitution:
  cd "$(agear path)"
  code "$(agear path)"

Options:
  -h, --help                Show this help`,

  sync: `Usage: agear sync [options]

Scan secrets, commit local edits, pull/merge remote changes (AI-assisted on conflicts), push, and apply.

Options:
  -m, --message <msg>       Custom commit message
  --no-push                 Commit and merge locally without pushing
  --no-apply                Skip local host projection after syncing
  --adopt                   Replace identical local skill directories with repo symlinks
  --migrate-legacy          Replace v1 cloud skill symlinks with repo symlinks
  --no-prune                Keep removed skills/extensions on this machine
  --host <host>             Limit apply step to a single host
  --ai <omp|pi|codex|claude>  Override AI CLI used for merge conflicts
  --model <name>            Override model passed to AI CLI
  --continue                Continue after resolving conflicts
  --abort                   Abort an in-progress merge
  -h, --help                Show this help`,

  apply: `Usage: agear apply [options]

Project repo skills & extensions onto this machine's configured targets and installed hosts.

Options:
  --dry-run                 Preview actions without modifying local files or host registrations
  --host <host>             Limit extension projection to one host (omp|pi|dsh-tui|codex|opencode)
  --adopt                   Replace identical local skill directories with repo symlinks
  --migrate-legacy          Replace v1 cloud skill symlinks with repo symlinks
  --no-prune                Keep previously projected skills/extensions even if removed from repo
  -h, --help                Show this help`,

  env: `Usage: agear env <list|check|setup|set|unset> [args] [options]

Manage local-only credentials and environment variables declared by global or project env-profiles.json.
Values are stored in ~/.config/agear/secrets.env (mode 0600) and are NEVER committed to Git.

Subcommands:
  list [--json]             List all declared env profiles and readiness counts
  check [profile] [--json]  Check which required variables are present or missing (never prints values)
  setup <profile> [--all]   Interactive terminal wizard (masked input for secrets, visible for config)
  set <KEY> [VAL] [--stdin] Save one variable locally (secrets require --stdin; argv rejected)
  unset <KEY>               Remove one variable from local secrets.env

Run \`agear env <subcommand> -h\` for subcommand details.`,

  'env list': `Usage: agear env list [--json]
List all global and project env profiles with configured/missing variable counts.`,

  'env check': `Usage: agear env check [profile] [--json]
Check whether required variables exist in process.env or ~/.config/agear/secrets.env.
Exits 0 when ready, 1 when required variables are missing. Never prints secret values.`,

  'env setup': `Usage: agear env setup <profile> [--all]
Interactive terminal prompt for missing variables in <profile> (pass --all to re-enter existing ones).
Secret variables use masked TTY input and never appear in terminal scrollback or LLM context.`,

  'env set': `Usage: agear env set <KEY> <VALUE>        # non-secret config only
       printf '%s' ... | agear env set <KEY> --stdin   # required for secrets
Save one variable to ~/.config/agear/secrets.env (mode 0600).`,

  'env unset': `Usage: agear env unset <KEY>
Remove <KEY> from ~/.config/agear/secrets.env.`,

  doctor: `Usage: agear doctor [options]

Run one-shot health diagnostics across Node.js, Git/gh remote connectivity,
detected host CLIs, skillTargets, local skills hygiene, bound projects, and env credentials.

Options:
  --no-fetch                Skip remote Git connectivity checks (offline mode)
  --json                    Output structured diagnostic JSON
  -h, --help                Show this help`,

  'self-update': `Usage: agear self-update [options]

Check for and install the latest version of the agear CLI itself
(via \`npm install -g agear@latest\` for npm installs, or git pull + reinstall for Git checkouts).

Options:
  --check                   Check for available update without installing
  --json                    Output structured JSON
  -h, --help                Show this help`,
};

const HELP_ALIASES = {
  'import skill': 'import skills',
  'import extensions': 'import extension',
  'upstream untrack': 'upstream remove',
  rm: 'remove',
  'rm skill': 'remove skill',
  'rm skills': 'remove skill',
  'rm extension': 'remove extension',
  'rm extensions': 'remove extension',
  'remove skills': 'remove skill',
  'remove extensions': 'remove extension',
  ls: 'list',
  'ls skills': 'list skills',
  'ls skill': 'list skills',
  'ls extensions': 'list extensions',
  'ls extension': 'list extensions',
  'list skill': 'list skills',
  'list extension': 'list extensions',
  'project ls': 'project list',
  'env ls': 'env list',
  'env rm': 'env unset',
};

function resolveHelp(parts) {
  if (!parts.length) return renderMainHelp();
  if (parts[0] === 'config') {
    return formatConfigHelp(parts[1] ?? null, parts[2] ?? null);
  }
  for (let len = Math.min(parts.length, 2); len >= 1; len--) {
    const rawKey = parts.slice(0, len).join(' ');
    const key = HELP_ALIASES[rawKey] ?? rawKey;
    if (Object.hasOwn(SUBCOMMAND_HELP, key)) {
      return SUBCOMMAND_HELP[key];
    }
  }
  return renderMainHelp();
}

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg === '-m' || arg === '--message') {
      flags.message = argv[++i];
    } else if (arg === '--path') {
      flags.path = argv[++i];
    } else if (arg === '--branch') {
      flags.branch = argv[++i];
    } else if (arg === '--host') {
      flags.host = argv[++i];
    } else if (arg === '--ai') {
      flags.aiProvider = argv[++i];
    } else if (arg === '--model') {
      flags.aiModel = argv[++i];
    } else if (arg === '--subpath') {
      flags.subpath = argv[++i];
    } else if (arg === '--name') {
      flags.name = argv[++i];
    } else if (arg === '--ref') {
      flags.ref = argv[++i];
    } else if (arg === '--exclude') {
      const next = argv[++i] ?? '';
      flags.exclude = [...(flags.exclude ?? []), ...next.split(',').map(s => s.trim()).filter(Boolean)];
    } else if (arg === '--check') {
      flags.check = true;
    } else if (arg === '--sync') {
      flags.sync = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--issues') {
      flags.issues = true;
    } else if (arg === '--all') {
      flags.all = true;
    } else if (arg === '--stdin') {
      flags.stdin = true;
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--overwrite') {
      flags.overwrite = true;
    } else if (arg === '--link') {
      flags.link = true;
    } else if (arg === '--adopt') {
      flags.adopt = true;
    } else if (arg === '--no-fetch') {
      flags.noFetch = true;
    } else if (arg === '--no-push') {
      flags.noPush = true;
    } else if (arg === '--no-apply') {
      flags.noApply = true;
    } else if (arg === '--no-prune') {
      flags.noPrune = true;
    } else if (arg === '--migrate-legacy') {
      flags.migrateLegacy = true;
    } else if (arg === '--continue') {
      flags.continueMerge = true;
    } else if (arg === '--abort') {
      flags.abort = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

export async function runCli(argv, deps = {}) {
  const { positionals, flags } = parseFlags(argv);
  const [command, ...rest] = positionals;

  if (flags.version && !command) {
    return `agear ${VERSION}`;
  }
  if (!command || command === 'help') {
    return resolveHelp(command === 'help' ? rest : []);
  }
  if (flags.help) {
    return resolveHelp(positionals);
  }

  if (command !== 'doctor' && command !== 'self-update' && !checkGitInstalled(deps.env)) {
    throw new Error('git is required on PATH.');
  }

  switch (command) {
    case 'init':
      return runInit({
        remoteUrl: rest[0],
        path: flags.path,
        branch: flags.branch,
        env: deps.env,
        secretsFile: deps.secretsFile,
        checkGhAuth: deps.checkGhAuth,
      }).text;
    case 'import':
      return runImport(rest, { overwrite: flags.overwrite, link: flags.link }).text;
    case 'add':
      return runAddSkill(rest, {
        subpath: flags.subpath,
        name: flags.name,
        ref: flags.ref,
        exclude: flags.exclude,
        noApply: flags.noApply,
        host: flags.host,
        ...deps,
      }).text;
    case 'update':
      return (await runUpdateSkills(rest, {
        check: flags.check,
        sync: flags.sync,
        host: flags.host,
        ...deps,
      })).text;
    case 'upstream':
      return runUpstream(rest).text;
    case 'remove':
    case 'rm':
      return runRemove(rest, { dryRun: flags.dryRun }).text;
    case 'list':
    case 'ls':
      return runList(rest, { host: flags.host, json: flags.json, issues: flags.issues }).text;
    case 'project':
      return runProject(rest).text;
    case 'env':
      return (await runEnv(rest, {
        json: flags.json,
        all: flags.all,
        stdin: flags.stdin,
        ...deps,
      })).text;
    case 'status':
      return runStatus({
        noFetch: flags.noFetch,
        host: flags.host,
        env: deps.env,
        secretsFile: deps.secretsFile,
        checkGhAuth: deps.checkGhAuth,
      }).text;
    case 'diff':
      return runDiff(rest).text;
    case 'path':
      return runPath().text;
    case 'apply':
      return runApply({
        dryRun: flags.dryRun,
        host: flags.host,
        adopt: flags.adopt,
        migrateLegacy: flags.migrateLegacy,
        noPrune: flags.noPrune,
        ...deps,
      }).text;
    case 'sync':
      return (await runSync({
        message: flags.message,
        noPush: flags.noPush,
        noApply: flags.noApply,
        noPrune: flags.noPrune,
        adopt: flags.adopt,
        migrateLegacy: flags.migrateLegacy,
        continueMerge: flags.continueMerge,
        abort: flags.abort,
        host: flags.host,
        aiProvider: flags.aiProvider,
        aiModel: flags.aiModel,
        ...deps,
      })).text;
    case 'config':
      return (await runConfig(rest, deps)).text;
    case 'doctor':
      return runDoctor({
        noFetch: flags.noFetch,
        json: flags.json,
        ...deps,
      }).text;
    case 'self-update':
      return (await runSelfUpdate({
        check: flags.check,
        json: flags.json,
        ...deps,
      })).text;
    default:
      throw new Error(`Unknown command "${command}". Run \`agear --help\` for usage.`);
  }
}
