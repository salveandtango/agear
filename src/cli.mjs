import { readFileSync } from 'node:fs';
import { AgearError, EXIT_CODES, jsonEnvelope } from './core/errors.mjs';
import { checkGitInstalled, runWithGitCache } from './core/git.mjs';
import { callout, renderAsciiBrandLines, section, stripAnsi, style } from './core/ui.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const VERSION = pkg.version;

function isInteractiveTerminal(deps = {}) {
  if (deps.tuiIO) return Boolean(deps.tuiIO.interactive);
  if (deps.interactive !== undefined) return Boolean(deps.interactive);
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function renderMainHelp() {
  const row = (cmd, desc) => `  ${style.cmd(cmd.padEnd(28))} ${style.dim(desc)}`;
  const columns = process.stdout?.columns || 100;
  return [
    ...renderAsciiBrandLines([
      style.dim(`agear ${VERSION}  ·  Git-backed multi-machine sync for AI tool Skills & Extensions`),
      style.dim('Skills · Extensions · Bound Projects · Local Secrets'),
    ], { indent: '  ', columns }),
    '',
    `${section('Usage:')}`,
    `  ${style.cmd('agear')} ${style.white('<command>')} ${style.dim('[options]')}`,
    `  ${style.cmd('agear')}                        ${style.dim('Launch the interactive TUI dashboard (in a TTY)')}`,
    '',
    section('Core Commands:'),
    row('sync', 'Adopt new skills, confirm deletions, commit, pull/merge, push & apply'),
    row('add <url|cmd|path|agear>', 'Universal add: GitHub URL, npx skills add, local skill, or project'),
    row('remove <id...>', 'Cleanly remove skill(s), project skill(s), or extension(s) (alias: rm)'),
    row('join <url> [--project]', 'Join a shared/team or standalone project repo (works without init)'),
    row('leave <source>', 'Leave a joined external source (preserves dirty local copies)'),
    row('share [create|push|pull|...]', 'Publish a selective skill subset to an external Git repo'),
    row('list [scope] [query]', 'List or search skills, extensions & project skills (also: search / find)'),
    row('status', 'Show Git sync state, AI tools health, new/deleted skills & updates'),
    row('project [add|list|...]', 'Declare a project with one path (`project add .`) and manage its skills'),
    row('mcp [list|add|remove|...]', 'Manage & project MCP server templates (Claude, Cursor, OpenCode)'),
    row('env [list|add|setup|set]', 'Declare & store local-only skill secrets (never committed to Git)'),
    row('run --skill <id> -- <cmd>', 'Run a command with skill secrets injected (prompts on TTY if missing)'),
    '',
    section('Advanced & Maintenance:'),
    row('init [owner/repo|url]', 'Clone/init workspace, auto-detect AI tools & apply in one command'),
    row('onboard (alias: setup)', '2-step interactive setup for sync repo, GitHub login & AI tools'),
    row('config [list|get|set]', 'Configure AI tools (`config set tools`), remote, branch & ignores'),
    row('diff [filter]', 'Show unified diffs for uncommitted workspace & project edits'),
    row('resolve [<id> <choice>]', 'Inspect or resolve Git merge and local conflicts'),
    row('update [skill-id...]', 'Check or pull upstream GitHub updates (`--check`, `--sync`, `-j`)'),
    row('ignore [id...|--list]', 'Never auto-adopt specific local skills on this machine (unignore to undo)'),
    row('doctor [--no-fetch]', 'Run health diagnostics across runtime, Git/gh, AI tools & secrets'),
    row('apply / import / upstream', 'Low-level offline apply, manual dir import & upstream lock tools'),
    row('eject (alias: unlink)', 'Restore managed skill links as real folders & clear local state'),
    row('completion <shell>', 'Generate shell Tab completion (bash, zsh, fish, powershell)'),
    row('path / upgrade / tui', 'Print repo path, upgrade CLI (alias: self-update), or open TUI'),
    '',
    section('Common options:'),
    row('-j, --json', 'Output structured JSON (schema_version: 1)'),
    row('--version, -v', 'Show CLI version'),
    row('--help, -h', 'Show help (works on any subcommand, e.g. `agear add -h`)'),
    '',
    callout('Quick start', [
      `${style.white('0. Interactive TUI')}  ${style.dim('(easiest way to manage daily)')}`,
      `   ${style.cmd('agear')}                       ${style.dim('# open interactive status dashboard')}`,
      '',
      `${style.white('1. First machine')}  ${style.dim('(auto-detects AI tools; sync adopts local skills)')}`,
      `   ${style.cmd('agear init <owner/repo>')}`,
      `   ${style.cmd('agear sync')}`,
      '',
      `${style.white('2. Other machines')} ${style.dim('(clone, detect AI tools & apply in one command)')}`,
      `   ${style.cmd('agear init <owner/repo>')}`,
      `${style.white('3. Daily workflow')} ${style.dim('— paste any skill or project with')} ${style.cmd('agear add <url|path>')}${style.dim(', then run')} ${style.cmd('agear sync')}`,
    ], 'info'),
  ].join('\n');
}

export const MAIN_HELP = renderMainHelp();

const SUBCOMMAND_HELP = {
  tui: `Usage: agear tui

Launch the interactive TUI control center (same as running \`agear\` with no arguments in a TTY).
Provides a live status dashboard, smart recommended next action, searchable skill/extension browser,
guided onboarding/reconfiguration wizard, and preview-before-confirm safety for all modifying actions.`,

  onboard: `Usage: agear onboard (alias: agear setup)

Run the streamlined 2-step setup and reconfiguration flow (safe to re-run anytime):
  1. Connect or update your Git sync repository (accepts owner/repo shorthand, prompts inline \`gh auth login\` if needed)
  2. Confirm detected AI tools on this machine and apply projections in one pass`,

  init: `Usage: agear init [owner/repo|remote-url] [options]

Initialize a new sync workspace or clone an existing one from a Git remote.
Accepts GitHub \`owner/repo\` shorthand (expands to https://github.com/owner/repo.git) or any Git URL.
On a fresh machine, automatically enables detected AI tools and applies skills/extensions after cloning.
Fresh workspaces install the bundled \`agear\` companion skill by default (pass \`--no-agear-skill\` to opt out).

Options:
  --path <dir>              Custom local Git workspace directory
  -b, --branch <name>       Branch name (default: main)
  --read-only               Save this machine in read-only sync mode (pull + apply only)
  --no-apply                Skip automatic local apply after cloning
  --no-agear-skill          Skip auto-installing the built-in agear companion skill
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  import: `Usage: agear import <skills|extension> [args] [options]

Subcommands:
  skills [source-dir]       Copy local skills (default ~/.agents/skills) into the repo
  extension <host> <dir>    Copy a local host extension (omp|pi|dsh-tui|codex|opencode) into the repo

Run \`agear import <subcommand> -h\` for subcommand details.`,

  'import skills': `Usage: agear import skills [source-dir] [options]

Advanced: copy existing local skills from any directory into <repo>/skills/ (or
<repo>/projects/<name>/skills/ with --project). Skills inside configured skillTargets and bound
project skill dirs are adopted automatically by \`agear sync\`, so this is only needed for other dirs.
GitHub sources found in ~/.agents/.skill-lock.json (npx skills) are recorded in upstreams.json.

Options:
  --project <name>          Import into <repo>/projects/<name>/skills/ instead of global skills/
  --overwrite               Replace existing skills of the same name in the repo
  --link                    Immediately link/project imported skills back to configured targets
  -h, --help                Show this help`,

  'import extension': `Usage: agear import extension <omp|pi|dsh-tui|codex|opencode> <source-dir> [options]

Copy a local extension directory into <repo>/extensions/<host>/<id>.

Options:
  --overwrite               Replace existing extension of the same ID in the repo
  -h, --help                Show this help`,

  add: `Usage: agear add <url | owner/repo | "npx skills add ..." | local-path | agear> [options]

Universal add: paste a GitHub repo or folder URL, an \`npx skills add ...\` command, a local skill
directory, a folder of skills, a local project directory, or \`agear\` for the bundled companion skill.

Examples:
  agear add owner/repo                                        # GitHub repo
  agear add https://github.com/o/r/tree/main/skills/foo       # GitHub folder URL (auto ref + subpath)
  agear add "npx skills add owner/repo --skill foo -g"        # pasted npx skills command
  agear add ./my-skill                                        # local skill folder
  agear add ./my-app                                          # declare local project
  agear add owner/repo --project my-app                       # install GitHub skill into a project
  agear add agear                                             # bundled agear companion skill

Options:
  --project <name>          Install skill(s) into a specific project instead of global skills
  --subpath <dir>           Subdirectory inside the upstream repo containing SKILL.md
  --name <skill-id>         Override local skill ID (or select one skill from a multi-skill repo)
  --ref <branch|tag>        Pin to a specific upstream branch or tag
  --branch <name>           Alias for --ref (pin to a branch)
  --exclude <a,b>           Top-level directories/files to skip when copying (e.g. assets,_archive)
  --no-apply                Do not immediately apply links/copies after adding
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  update: `Usage: agear update [skill-id...] [options]

Check or pull latest upstream GitHub updates for tracked skills in upstreams.json.
Locally customized skills are skipped safely unless --force is passed (or pin merged edits with \`agear upstream pin\`).

Options:
  --check                   Check GitHub for newer upstream commits without modifying files
  --sync                    Automatically commit, push, and apply after updating skills
  -f, --force               Overwrite local customizations in tracked upstream skills (alias: --overwrite)
  --host <host>             Limit apply step to a single host (with --sync)
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  upstream: `Usage: agear upstream <list|import-lock|pin|remove> [args]

Manage tracked upstream GitHub skill sources in <repo>/upstreams.json.

Subcommands:
  list                      List all tracked upstream skills and pinned commits
  import-lock [path]        Import GitHub sources from ~/.agents/.skill-lock.json
  pin <skill-id> [commit]   Record current local customizations as merged at upstream commit
  remove <skill-id>         Stop tracking upstream updates for a skill (keeps local files)

Run \`agear upstream <subcommand> -h\` for subcommand details.`,

  'upstream list': `Usage: agear upstream list
List all tracked GitHub skill sources recorded in <repo>/upstreams.json.`,

  'upstream import-lock': `Usage: agear upstream import-lock [lockfile-path]
Import GitHub skill sources from a standard .skill-lock.json (default: ~/.agents/.skill-lock.json).`,

  'upstream pin': `Usage: agear upstream pin <skill-id> [commit]
Record the current local skill files as merged at [commit] (default: latest remote HEAD),
updating treeHash and commit in upstreams.json.`,

  'upstream remove': `Usage: agear upstream remove <skill-id>
Remove upstream tracking for <skill-id> from upstreams.json without deleting the skill files.`,

  remove: `Usage: agear remove [skill] <skill-id...> [options]
       agear remove extension <host>/<id...> | <host> <id> [options]
       agear remove project <project> | <project>/<skill-id...> | <project> <skill-id> [options]
       agear remove env <profile...> [options]
       agear remove skill/<id> extension/<host>/<id> project/<proj>[/<id>] env/<profile> [options]

Alias: rm

Cleanly remove a managed skill, host extension, project skill, or env profile (plus whole projects & batches)
from the sync workspace, upstreams.json, local host projections / secrets.env, and applied ledger, then run \`agear sync\`.
Pass \`--keep-local\` (global skills and project skills only) to restore each managed link/junction as an
independent local folder, remove it from sync, and add it to this machine's \`ignoredSkills\`.
Batch removals validate all targets before deleting any item.

Subcommands:
  skill <skill-id...>          Remove skill(s) from <repo>/skills/ and unlink targets
  extension <host>/<id...>     Remove extension(s) from <repo>/extensions/<host>/ and uninstall locally
  project <proj>[/<skill...>]  Remove a whole project or project skill(s) from <repo>/projects/<proj>/
  env <profile...>             Remove env profile(s) from env-profiles.json and unset exclusive secrets

Options:
  --project <name>             Scope skill removal to project <name>
  --keep-local                 Restore local folder copy, remove from sync & ignore locally (skills only)
  --dry-run                    Preview what would be removed without modifying files or hosts
  -f, --force                  Force deleting shared env profile(s) even when active skills reference them
  -j, --json                   Output structured JSON (schema_version: 1)
  -h, --help                   Show this help

Run \`agear remove <skill|extension|project|env> -h\` for details.`,

  'remove skill': `Usage: agear remove [skill] <skill-id> [--keep-local] [--dry-run] [-j]

Alias: agear rm [skill] <skill-id>

Remove <repo>/skills/<skill-id>, delete any matching entry in upstreams.json,
unlink managed symlinks across configured skillTargets (protecting unmanaged
local files/directories), and update the applied ledger.
With \`--keep-local\`, managed links/junctions are restored as independent local folders
first, then removed from sync and added to machine-local \`ignoredSkills\`.

Options:
  --keep-local              Keep an independent local folder copy and ignore on this machine
  --dry-run                 Preview actions without deleting files or updating state
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'remove extension': `Usage: agear remove extension <omp|pi|dsh-tui|codex|opencode>/<id> [--dry-run]
       agear remove extension <omp|pi|dsh-tui|codex|opencode> <id> [--dry-run]

Alias: agear rm extension ...

Remove <repo>/extensions/<host>/<id>, clean any matching upstreams.json entry,
uninstall/unlink from the local host if available, and update the applied ledger.

Options:
  --dry-run                 Preview actions without modifying files or hosts
  -h, --help                Show this help`,

  'remove project': `Usage: agear remove project <project> [--dry-run]
       agear remove project <project>/<skill-id> [--keep-local] [--dry-run] [-j]
       agear remove project <project> <skill-id> [--keep-local] [--dry-run] [-j]
       agear remove --project <project> <skill-id> [--keep-local] [--dry-run] [-j]

Alias: agear rm project ...

Remove a whole project (<repo>/projects/<project> and its binding/upstreams) or a single project skill
(<repo>/projects/<project>/skills/<skill-id>), deleting unmodified managed copies cleanly while protecting local edits.
For project skills, \`--keep-local\` restores/keeps local folders, removes the skill from sync, and adds
\`project/<project>/<skill-id>\` to machine-local \`ignoredSkills\`.

Options:
  --keep-local              Keep local project skill copy and ignore locally (project skills only)
  --dry-run                 Preview actions without deleting files or updating state
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  eject: `Usage: agear eject [options]

Alias: unlink

Safely detach this machine from agear without losing local skills:
  1. Restores all agear-managed global and project skill symlinks/junctions into
     independent local folders (existing copy-mode folders are preserved untouched).
  2. Clears the local projection ledger (v2-applied.json).
  3. Preserves your Git sync repository and prints its path so you can delete or keep it.

Options:
  --restore-copies          Restore managed links as independent local folders (default)
  --dry-run                 Preview all affected paths without writing to disk
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  list: `Usage: agear list [skills | extensions | projects] [query] [options]

List managed Skills and/or Extensions (plus Project Skills) in the sync workspace along with projection status.
Pass [query] to filter case-insensitively by ID, project name, description, host, or upstream source.

Subcommands:
  skills [query]            List only global Skills (with target projection state and upstream source)
  extensions [query]        List only host Extensions (omp, pi, dsh-tui, codex, opencode)
  projects [query]          List only Project Skills under <repo>/projects/*/skills/

Options:
  --host <host>             Filter extensions to one host (omp|pi|dsh-tui|codex|opencode)
  --project <name>          Filter project skills to a single project
  --issues                  Show only entries not in a clean synced state
  --json                    Output structured JSON
  -h, --help                Show this help`,

  'list skills': `Usage: agear list skills [query] [--issues] [--json]
List all Skills in <repo>/skills/ with projection status across skillTargets and upstream GitHub source.`,

  'list extensions': `Usage: agear list extensions [query] [--host <omp|pi|dsh-tui|codex|opencode>] [--issues] [--json]
List all Extensions in <repo>/extensions/<host>/ with version and local registration status.`,

  'list projects': `Usage: agear list projects [query] [--project <name>] [--issues] [--json]
List all Project Skills under <repo>/projects/*/skills/ with bound projection status.`,

  search: `Usage: agear search [skills | extensions | projects] <query> [options]

Alias: find

Search managed global Skills, host Extensions, and Project Skills across ID, description,
host, project name, and upstream source (supports multiple space-separated keywords).

Examples:
  agear search git                    # match across skills, extensions, and projects
  agear search extensions "omp git"   # match extensions where all tokens appear
  agear search projects my-app -j     # JSON results scoped to project skills

Options:
  --host <host>             Filter extensions to one host (omp|pi|dsh-tui|codex|opencode)
  --project <name>          Filter project skills to a single project
  --issues                  Show only entries not in a clean synced state
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  ignore: `Usage: agear ignore <skill-id | project/<name>/<skill-id>...> [-j]
       agear ignore --list [-j]
       agear unignore <entry...> [-j]

Keep local skills out of agear on this machine. Ignored skills are never adopted by \`agear sync\`
and are no longer reported as untracked by status, doctor, or the TUI. Local files are left untouched.
A bare <skill-id> matches that id in every managed dir (global targets and all bound projects);
project/<name>/<skill-id> matches one project only.

Stored as \`ignoredSkills\` in the machine-local config (v2-config.json), never committed to Git.
Also available as \`agear config get|set ignoredSkills\`.

Options:
  --list                    Show the current ignore list
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  unignore: `Usage: agear unignore <skill-id | project/<name>/<skill-id>...> [-j]

Remove entries from this machine's ignore list. The next \`agear sync\` adopts them again
if they are still inside a managed skill directory.`,

  project: `Usage: agear project <list | add | bind | targets | import | move | rename | unbind | remove> [args]

Configure local project folders, per-project skill subdirectories, and project-scoped assets under <repo>/projects/<name>/.

Subcommands:
  list                          List projects in the repo and their local bindings & untracked counts
  add <path>                    Declare a project from one path (root, skill dir, or skill) and import its skills
  bind <name> <local-dir>       Bind <repo>/projects/<name> to a local project directory on this machine
  targets <name> [dirs]         View or set project skill subdirectories (agents, claude, opencode, cursor, cline, copilot, roo, codebuddy, or relative paths)
  import <name> [source-dir]    Import local skills from a project's skill dirs into <repo>/projects/<name>/skills/
  move [name] [skill-id...]     Move skill(s) losslessly between global and a project (use --to-global to move back)
  rename <old> <new>            Rename a project (alias: mv; repo folder, local binding, upstreams, and ledger)
  unbind <name>                 Remove the local binding for <name> (leaves local files untouched)
  remove <name>                 Remove a project from repo, upstreams.json, binding, and unmodified local copies

Run \`agear project <subcommand> -h\` for details.`,

  'project move': `Usage: agear project move [<project>] [<skill-id...>] [options]

Bidirectionally move managed skill(s) between global <repo>/skills/ and <repo>/projects/<project>/skills/.
Migrates upstreams.json keys, exclusive/shared env-profiles.json entries, local projections, and v2-applied.json
losslessly with per-skill rollback on failure. Local secret values in ~/.config/agear/secrets.env stay untouched.

With --to-global, any un-synced local-modified edits in the bound project are secret-scanned and harvested first.
In an interactive TTY (without -j), omitted <project> or <skill-id...> launches a searchable selector.

Examples:
  agear project move my-app deploy-skill                 # global → project
  agear project move my-app deploy-skill --to-global     # project → global
  agear project move my-app s1 s2 --dry-run -j           # read-only JSON preview
  agear project move                                     # interactive TTY picker

Options:
  --to-global               Move project skill(s) back to global skills/
  --dry-run                 Preview changes without modifying files, upstreams, env profiles, or ledger
  -f, --force               Overwrite destination skill(s) or proceed past unmanaged local conflicts
  --no-apply                Skip projecting moved skill(s) onto destination targets
  -y, --yes                 Skip interactive TTY confirmation prompt
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'project rename': `Usage: agear project rename <old-name> <new-name>
Alias: agear project mv <old-name> <new-name>
Rename <repo>/projects/<old-name> and this machine's binding, skill dirs, ignore entries, and ledger.
To move a skill between global and a project, use \`agear project move <project> <skill-id...>\`.
Run \`agear sync\` afterwards to commit the rename.`,

  'project list': `Usage: agear project list
List all projects under <repo>/projects/ and show local bindings, custom skill dirs, and untracked skill counts.`,

  'project add': `Usage: agear project add <path> [options]
       agear project add .

Declare a project from one pasted path. No questions are asked:
  - Project root: name = folder name; existing .agents/.claude/.opencode/.cursor/.cline/.github/.roo/.codebuddy
    skill dirs are detected (none → default .agents/skills; .github requires .github/skills).
  - Skill directory inside a project (e.g. <root>/.claude/skills or <root>/docs/ai-skills) or a single
    skill folder: the root is inferred (parent of .<tool>/skills, an already-bound project, or the nearest
    folder containing .git) and that directory is registered as a skill dir.
  - Already-bound project: the new skill dir is added and skills are re-imported (safe to re-run).
Then existing skills are imported into <repo>/projects/<name>/skills/ and mirrored across the skill dirs.
New skills added later are adopted automatically by \`agear sync\`.

Options:
  --name <name>             Project name in <repo>/projects/ (default: root folder name)
  --targets <dirs>          Override skill dirs: presets (agents,claude,opencode,cursor,cline,copilot,roo,codebuddy),
                            relative subdirs, or +dir/-dir relative to the inferred list (alias: --skill-dirs)
  --no-import               Bind only without importing existing local skills
  --overwrite               Overwrite existing skills of the same name in <repo>/projects/<name>/skills/
  --no-apply                Skip mirroring imported skills back to configured project skill dirs
  -h, --help                Show this help`,

  'project bind': `Usage: agear project bind <name> <local-dir> [options]
Bind <repo>/projects/<name> to <local-dir>. Then run \`agear apply --adopt\` to project in-workspace managed copies:
  • projects/<name>/skills/*          → configured project skill dirs (default .agents/skills + conditional .claude/skills)
  • projects/<name>/extensions/omp/*  → <local-dir>/.omp/extensions/*
  • projects/<name>/files/**          → <local-dir>/**

Options:
  --skill-dirs <dirs>       Comma-separated presets (agents,claude,opencode,cursor,cline,copilot,roo,codebuddy) or relative subdirs
  --import                  Immediately import existing local skills from the bound project
  --overwrite               Overwrite existing repo skills when importing
  --no-apply                Skip projecting immediately after --import
  -h, --help                Show this help`,

  'project targets': `Usage: agear project targets <name> [agents,claude,opencode,cline,copilot,roo,codebuddy | +dir/-dir | <rel-dir> | auto]
Inspect or customize which subdirectories inside a bound project receive project skills (must remain inside project root).`,

  'project import': `Usage: agear project import <name> [source-dir] [--overwrite] [--no-apply]
Scan a bound project's skill subdirectories (or [source-dir]) and import valid skills into <repo>/projects/<name>/skills/.`,

  'project unbind': `Usage: agear project unbind <name>
Remove the local binding for <name> from v2-config.json (does not delete local files).`,

  'project remove': `Usage: agear project remove <name> [--dry-run] [-j]
Remove <repo>/projects/<name>, clean project upstreams, unbind this machine, and delete unmodified managed copies.`,

  'project detach': `Usage: agear project detach <project> <repo-url> [options]

Detach an embedded project (<repo>/projects/<project>) into its own standalone Git repository.
Pushes the standalone repository FIRST (rolling back cleanly on failure with 0 changes to your personal repo).
Writes <repo>/projects/<project>/source.json unless --no-pointer is passed so other machines auto-switch on \`agear sync\`.

Options:
  --read-only               Write migration pointer & register locally as read-only
  --no-pointer              Remove projects/<project>/ completely without leaving source.json
  -b, --branch <name>       Target branch name in standalone repo (default: main)
  --dry-run                 Preview detach without modifying files or remotes
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  join: `Usage: agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]

Join an external shared/team skills repo or standalone project repo without requiring \`agear init\`.
Defaults to read-only consumer mode (zero harvest into any personal repo).

Options:
  --project [dir]           Project scope (uses cwd when dir is omitted)
  --read-write              Join in read-write mode (syncs edits back on \`agear sync\`)
  -b, --branch <name>       Branch name (default: main)
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  leave: `Usage: agear leave <source-id|repo|project> [-j]

Leave a joined external source, removing only unmodified managed projections and its .git/info/exclude entries.
Locally modified dirty copies are always preserved.

Options:
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  share: `Usage: agear share [create|push|pull|list|remove] [args] [options]

Publish a selective subset of global or project skills to an external Git repository
so teammates can subscribe with \`agear join <repo>\`. Running \`agear share\` with no
subcommand launches the interactive wizard in a TTY (or lists shares otherwise).

Subcommands:
  create <name> <repo>      Create and push a new selective skill share
  push [name]               Push updates for a share (or --all) with secret scanning
  pull <name> [skill...]    Pull remote share changes back (secret-scanned before import)
  list                      List configured shares from shares.json
  remove <name>             Remove share config and local cache (never touches remote)

Options:
  --project <name>          Share from project/<name> instead of global skills
  --skills <a,b>            Comma-separated skill IDs to include in the share
  -b, --branch <name>       Target branch name (default: main)
  --all                     Push all configured shares (with \`share push\`)
  --create-repo             Create missing private GitHub repo via \`gh\` (non-TTY)
  --dry-run                 Preview diff without touching remote or local files
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'share create': `Usage: agear share create <name> <repo> [--project <proj>] [--skills <a,b>] [-b <branch>] [--create-repo] [--dry-run] [-j]

Create a share definition in shares.json and push selected skills to <repo>
with unified \`agear-source.json\` manifest and \`README.md\`.`,

  'share push': `Usage: agear share push [name] [--skills <a,b>] [--all] [--dry-run] [--create-repo] [-j]

Scan selected skills for secrets (exit 3 on hit), generate deprecated tombstones for
deselected skills, and push updates to the target Git repository.`,

  'share pull': `Usage: agear share pull <name> [skill...] [--dry-run] [-j]

Pull changes from the target share repository, run a mandatory pre-import secret scan
(exit 3 on hit), and copy updated skills back into your global or project directory.`,

  'share list': `Usage: agear share list [-j]
List all configured shares from shares.json.`,

  'share remove': `Usage: agear share remove <name> [-j]
Remove <name> from shares.json and delete its local push cache. Never touches the remote repo.`,

  status: `Usage: agear status [options]

Show local vs remote Git sync state, current project context, dangling env checks, local projections,
and the new local skills the next \`agear sync\` would adopt (read-only preview).

Options:
  --no-fetch                Skip \`git fetch\` (offline check)
  --host <host>             Inspect only one host (omp|pi|dsh-tui|codex|opencode)
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  diff: `Usage: agear diff [filter] [options]

Show colored unified diffs for uncommitted sync workspace changes (edits, added,
and deleted files) as well as unharvested local-modified or conflicting items in
bound projects.

Pass [filter] to match file paths, unit names (e.g. skill/foo, project/App), or IDs.

Options:
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  path: `Usage: agear path [options]

Print the resolved local sync workspace directory path cleanly (with no ANSI
codes or extra text), suitable for shell substitution:
  cd "$(agear path)"
  code "$(agear path)"

Options:
  -h, --help                Show this help`,

  sync: `Usage: agear sync [options]

Adopt new local skills, scan secrets, commit local edits, pull/merge remote changes, push, and apply.
New skill folders (with SKILL.md) dropped into any configured skillTargets dir or a bound project's
skill dirs are copied into the repo and replaced by managed links/copies automatically. Same-id copies
that differ are reported and skipped; ids already in the repo are never overwritten. Preview with
\`agear status\`; hide skills with \`agear ignore <id>\`.
If a merge is in progress, re-running \`agear sync\` auto-stages files without conflict markers
and finishes the sync (or pauses with unresolved conflict details).

\`agear sync\` always performs real workspace, Git, and host changes and does not support \`--dry-run\`.
Use \`agear status --no-fetch\` (or the interactive TUI sync preview) to inspect pending changes, or
\`agear apply --dry-run\` for a read-only projection preview.

Options:
  -m, --message <msg>       Custom commit message
  --pull-only               Fetch and apply remote changes only; no adopt, commit, or push (one-shot)
  --no-push                 Commit and merge locally without pushing
  --no-apply                Skip local apply after syncing
  --no-adopt-new            Do not adopt new local skills found in managed dirs
  --delete-removed          Remove previously applied skills that were deleted locally from repo
  --restore-removed         Restore locally deleted skills from repo instead of removing them
  --with-updates            Also pull available upstream skill updates before committing
  --abort                   Abort an in-progress merge
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  resolve: `Usage: agear resolve [<id> [local | repo | <file> | -]] [options]

List, inspect, or resolve Git merge conflicts and unmanaged local projection conflicts.
Automatically checks resolved content for leftover Git conflict markers and secret leaks.

Examples:
  agear resolve                                     # list all active conflicts
  agear resolve git:skills/foo/SKILL.md             # inspect diff & 3-way stages
  agear resolve git:skills/foo/SKILL.md local       # keep local version (or \`ours\`)
  agear resolve git:skills/foo/SKILL.md repo        # use repo/remote version (or \`theirs\`)
  agear resolve git:skills/foo/SKILL.md merged.md   # apply resolved file (or \`-\` for stdin)

Options:
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  apply: `Usage: agear apply [options]

Project repo skills, extensions, bound projects, and MCP server templates onto this machine's configured targets and installed hosts.

Options:
  --dry-run                 Preview actions without modifying local files or host registrations
  --host <host>             Limit extension projection to one host (omp|pi|dsh-tui|codex|opencode)
  --adopt                   Replace identical local skill directories with repo symlinks
  --no-prune                Keep previously projected skills/extensions/MCP entries even if removed from repo
  --force-mcp               Overwrite locally modified managed MCP entries on host configs
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  mcp: `Usage: agear mcp <list|add|remove|apply|import> [args] [options]

Manage canonical MCP server templates under <repo>/mcp/<id>.json (schema_version: 1) and
project them non-invasively into Claude Code, Cursor, and OpenCode plain JSON configs.
Real secret values stay local in ~/.config/agear/secrets.env (mode 0600, NEVER in Git).

Subcommands:
  list [-j]                       List repo MCP templates, host projection state & missing env names
  add <id> [options]              Add a stdio or http MCP template (registers mcp-<id> env profile)
  remove <id> [--dry-run] [-j]    Remove template, env profile & unmodified host entries
  apply [--dry-run] [--force]     Project repo MCP templates onto local host configs
  import --dry-run [-j]           Read-only scan of existing host MCP configs (redacts secrets)

Run \`agear mcp <subcommand> -h\` for subcommand details.`,

  'mcp list': `Usage: agear mcp list [-j|--json]

Alias: agear mcp ls

List canonical MCP server templates in <repo>/mcp/*.json along with host projection status
(Claude Code, Cursor, OpenCode), conflict state (mcp-modified), and missing env variable names.`,

  'mcp add': `Usage: agear mcp add <id> (--command <cmd> [--arg <a> ...] | --url <url> [--header 'K=V']) [options]

Create <repo>/mcp/<id>.json, register env-<profile> variable names in env-profiles.json (never
plaintext values), and project onto target hosts unless --no-apply is passed.
Blocked in read-only sync mode (READ_ONLY_MODE, exit 2).

Options:
  --command <cmd>           Executable for stdio MCP server
  --arg <value>             Argument for stdio command (repeatable; accepts leading '-')
  --url <url>               Endpoint URL for http MCP server (supports \${VAR} placeholders)
  --header <K=V>            HTTP header for http MCP server (repeatable; use \${VAR} for secrets)
  --env <VAR1,VAR2>         Required env variable names (never KEY=value pairs; repeatable)
  -p, --profile <name>      Custom env profile name (default: mcp-<id>)
  --delivery <mode>         Secret delivery: wrap (default for stdio) or env-ref (required for http)
  --hosts <list>            Target hosts: claude,cursor,opencode (comma-separated or repeatable)
  --no-apply                Save template without projecting to local host configs yet
  --dry-run                 Validate and preview template & host projections without writing files
  -f, --force               Overwrite existing template and conflicting local host entry
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'mcp remove': `Usage: agear mcp remove <id> [--dry-run] [--force] [-j]

Alias: agear mcp rm <id>

Remove <repo>/mcp/<id>.json, clean up its env-profiles.json mcp reference, and remove unmodified
managed entries from Claude Code, Cursor, and OpenCode configs. Locally modified entries
(mcp-modified) are protected unless --force is passed. Blocked in read-only sync mode.

Options:
  --dry-run                 Preview removals without modifying repo or host configs
  -f, --force               Also remove locally modified MCP entries from host configs
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'mcp apply': `Usage: agear mcp apply [--dry-run] [--force] [-j]

Project <repo>/mcp/*.json templates onto Claude Code, Cursor, and OpenCode configs.
Skips JSONC / commented files safely with a warning and protects mcp-modified entries unless --force.

Options:
  --dry-run                 Preview changes without modifying host configs
  -f, --force               Overwrite locally modified or conflicting MCP entries
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  'mcp import': `Usage: agear mcp import --dry-run [-j]

Read-only preview scanning local Claude Code, Cursor, and OpenCode MCP configs.
Redacts secret-bearing fields and suggests \${VAR} placeholder names without ever printing plaintext
secrets or writing to the repo or host configs. Full write import is planned for a future release.`,

  'remove env': `Usage: agear remove env <profile...> [--dry-run] [--force] [-j]

Alias: agear rm env ...

Remove declared env profile(s) from env-profiles.json (or prune removed skills on shared profiles
unless --force is passed) and unset exclusive keys from ~/.config/agear/secrets.env.

Options:
  --dry-run                 Preview actions without modifying env-profiles.json or secrets.env
  -f, --force               Delete shared profile(s) completely instead of pruning removed skills
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,

  env: `Usage: agear env [list|add|check|setup|set|unset|remove] [args] [options]

Manage local-only secrets and environment variables for skills (declared in SKILL.md \`env:\`
frontmatter or env-profiles.json). Values live in ~/.config/agear/secrets.env (mode 0600), NEVER in Git.

Subcommands:
  list [-j]                             List all declared skill/env profiles and readiness counts
  add <skill> <KEY...> [--project <p>]  Declare required env vars for a skill (append ? for optional)
  check [profile] [--skill <id>] [-j]   Check required variables (never prints values)
  setup <skill|profile> [--all]         Interactive masked TTY setup for missing variables
  set <KEY> [--stdin]                   Save one variable (masked TTY input, or --stdin for scripts)
  unset <KEY>                           Remove one variable from local secrets.env
  remove <profile...> [--dry-run]       Remove env profile(s) and unset exclusive secrets

Run \`agear env <subcommand> -h\` for subcommand details.`,

  'env add': `Usage: agear env add <skill-id> <KEY1> ['KEY2?'...] [--project <name>] [-p <profile>]
Declare required (or optional with quoted trailing '?' e.g. 'API_KEY?') environment variables for a skill.
Profile name defaults to the skill ID unless -p <profile> is given to share across skills.`,

  'env list': `Usage: agear env list [-j|--json]
List all global and project env profiles with linked skills and readiness counts.`,

  'env check': `Usage: agear env check [profile] [--skill <skill-id>] [-j|--json]
Check whether required variables exist in secrets.env or process.env.
Exits 0 when ready, 2 when required variables are missing. Never prints secret values.`,

  'env setup': `Usage: agear env setup <profile> [--all]
Interactive terminal prompt for missing variables in <profile> (pass --all to re-enter existing ones).
Uses masked TTY input so values never appear in terminal scrollback or LLM context.`,

  'env set': `Usage: agear env set <KEY>                  # masked TTY input (human owner terminal)
       printf '%s' ... | agear env set <KEY> --stdin   # CI / scripts only
Save one variable to ~/.config/agear/secrets.env (mode 0600). Positional values on argv are always rejected.`,

  'env unset': `Usage: agear env unset <KEY>
Remove <KEY> from ~/.config/agear/secrets.env.`,

  'env remove': `Usage: agear env remove <profile...> [--dry-run] [--force] [-j]
Remove declared env profile(s) from env-profiles.json (or prune removed skills on shared profiles
unless --force is passed) and unset any exclusive keys from ~/.config/agear/secrets.env.`,

  run: `Usage: agear run -p <profile> [-p <profile2> ...] -- <cmd...>
       agear run --skill <skill-id> -- <cmd...>

Execute a command with explicit environment variables merged from SecretStore (~/.config/agear/secrets.env)
and env-profiles.json, keeping skill scripts 100% decoupled from agear.

Rules:
  - \`-p/--profile\` and \`--skill\` are mutually exclusive (never guessed from cwd or command)
  - \`--skill\` fails fast if 0 or >1 profiles declare that skill
  - Multiple \`-p\` profiles fail fast on duplicate key collisions (no silent override)
  - Store values override parent env; required keys present only in parent env inherit with a stderr warning
  - Missing required keys fail fast before starting the command; optional keys leave parent env untouched
  - Child stdout, stderr, TTY, signals, and exit code pass through transparently (agear diagnostics stay on stderr)

Security boundary:
  Per-profile / per-skill injection reduces accidental credential exposure surface (logs, crash
  dumps, unrelated child processes); it is not a privilege isolation sandbox against an agent
  that can already execute arbitrary shell commands.

Options:
  -p, --profile <name>      Explicit env profile to inject (repeatable)
  --skill <skill-id>        Explicit skill ID matching a single env profile
  -h, --help                Show this help`,

  doctor: `Usage: agear doctor [options]

Run one-shot health diagnostics across Node.js, Git/gh remote connectivity,
detected host CLIs, skillTargets, local skills hygiene, bound projects, and env credentials.

Options:
  --no-fetch                Skip remote Git connectivity checks (offline mode)
  --json                    Output structured diagnostic JSON
  -h, --help                Show this help`,

  'self-update': `Usage: agear self-update (alias: agear upgrade) [options]

Check for and install the latest version of the agear CLI itself
(via \`npm install -g @salveandtango/agear@latest\` for npm installs, or git pull + reinstall for Git checkouts).

Options:
  --check                   Check for available update without installing
  --json                    Output structured JSON
  -h, --help                Show this help`,

  completion: `Usage: agear completion <bash|zsh|fish|powershell> [options]

Generate a dynamic shell Tab completion script powered by \`agear __complete\`.

Examples:
  eval "$(agear completion bash)"                          # Bash (~/.bashrc)
  eval "$(agear completion zsh)"                           # Zsh (~/.zshrc, after compinit)
  agear completion fish > ~/.config/fish/completions/agear.fish
  agear completion powershell | Out-String | Invoke-Expression

Options:
  -j, --json                Output structured JSON (schema_version: 1)
  -h, --help                Show this help`,
};

const HELP_ALIASES = {
  upgrade: 'self-update',
  'import skill': 'import skills',
  'import extensions': 'import extension',
  'upstream untrack': 'upstream remove',
  rm: 'remove',
  'rm skill': 'remove skill',
  'rm skills': 'remove skill',
  'rm extension': 'remove extension',
  'remove extensions': 'remove extension',
  'rm project': 'remove project',
  'rm projects': 'remove project',
  'rm project-skill': 'remove project',
  'rm project-skills': 'remove project',
  'remove env': 'remove env',
  'rm env': 'remove env',
  'remove envs': 'remove env',
  'rm envs': 'remove env',
  'remove projects': 'remove project',
  'remove project-skill': 'remove project',
  'remove project-skills': 'remove project',
  ls: 'list',
  find: 'search',
  'search skills': 'list skills',
  'search extensions': 'list extensions',
  'search projects': 'list projects',
  'ls skills': 'list skills',
  'ls skill': 'list skills',
  'ls extensions': 'list extensions',
  'ls extension': 'list extensions',
  'ls projects': 'list projects',
  'ls project': 'list projects',
  'list skill': 'list skills',
  'list extension': 'list extensions',
  'list project': 'list projects',
  'list project-skill': 'list projects',
  'list project-skills': 'list projects',
  'project ls': 'project list',
  'project mv': 'project rename',
  'project rm': 'project remove',
  'project skill-dirs': 'project targets',
  'env ls': 'env list',
  'env rm': 'env unset',
  'mcp ls': 'mcp list',
  'mcp rm': 'mcp remove',
  setup: 'onboard',
  unlink: 'eject',
};

const COMMON_FLAG_KEYS = ['help', 'version'];

const COMMAND_CANONICAL = Object.freeze({
  ls: 'list',
  find: 'search',
  rm: 'remove',
  setup: 'onboard',
  upgrade: 'self-update',
  unlink: 'eject',
});

// Command-level allowlist: every command only accepts the flags it actually consumes.
const COMMAND_FLAG_KEYS = Object.freeze({
  tui: ['noAgearSkill'],
  onboard: ['noAgearSkill'],
  init: ['path', 'branch', 'readOnly', 'noApply', 'noAgearSkill', 'json'],
  import: ['overwrite', 'link', 'project', 'json'],
  // Keep harmless pasted-npx passthrough flags accepted for unquoted `agear add npx skills add ...` commands.
  add: ['subpath', 'name', 'skill', 'project', 'ref', 'branch', 'exclude', 'noApply', 'host', 'json', 'agent', 'global', 'yes', 'all', 'copy'],
  update: ['check', 'sync', 'overwrite', 'host', 'json'],
  upstream: ['project', 'json'],
  ignore: ['list', 'json'],
  unignore: ['json'],
  remove: ['dryRun', 'project', 'overwrite', 'keepLocal', 'json'],
  eject: ['restoreCopies', 'dryRun', 'json'],
  list: ['host', 'project', 'json', 'issues'],
  search: ['host', 'project', 'json', 'issues'],
  project: ['name', 'skillDirs', 'importProjectSkills', 'noImport', 'overwrite', 'noApply', 'dryRun', 'toGlobal', 'yes', 'readOnly', 'noPointer', 'branch', 'noPush', 'json'],
  join: ['project', 'readWrite', 'branch', 'json'],
  leave: ['json'],
  share: ['project', 'skills', 'branch', 'all', 'createRepo', 'dryRun', 'json'],
  env: ['json', 'all', 'stdin', 'dryRun', 'overwrite', 'skill', 'project', 'profiles'],
  status: ['noFetch', 'host', 'json'],
  diff: ['json'],
  path: ['json'],
  apply: ['dryRun', 'host', 'adopt', 'noAdopt', 'migrateLegacy', 'noMigrateLegacy', 'noPrune', 'forceMcp', 'json'],
  mcp: ['command', 'args', 'url', 'headers', 'envVars', 'profiles', 'delivery', 'hosts', 'noApply', 'dryRun', 'overwrite', 'json'],
  sync: ['message', 'pullOnly', 'noPush', 'noApply', 'noPrune', 'noAdoptNew', 'deleteRemoved', 'restoreRemoved', 'withUpdates', 'adopt', 'noAdopt', 'migrateLegacy', 'noMigrateLegacy', 'continueMerge', 'abort', 'host', 'json'],
  resolve: ['json', 'dryRun', 'abort'],
  // `run` accepts -j only so the handler can emit its explicit "does not accept -j/--json" error.
  run: ['profiles', 'skill', 'json'],
  config: ['json'],
  doctor: ['noFetch', 'json'],
  'self-update': ['check', 'json'],
  completion: ['json'],
});

function canonicalCommandName(command) {
  return COMMAND_CANONICAL[command] ?? command;
}

function assertFlagsAllowed(command, usedOptions) {
  const canonical = canonicalCommandName(command);
  const allowed = COMMAND_FLAG_KEYS[canonical];
  if (!allowed) return;
  const dryRunOpt = canonical === 'sync' ? usedOptions.find(opt => opt.key === 'dryRun') : null;
  if (dryRunOpt) {
    throw new AgearError(
      `Unknown option: ${dryRunOpt.token} — \`agear sync ${dryRunOpt.token}\` is not supported because sync performs real workspace, Git, and host changes. Use \`agear status --no-fetch\` (or the interactive TUI sync preview) to inspect pending changes, or \`agear apply --dry-run\` for a read-only projection preview.`,
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'UNSUPPORTED_OPTION',
        nextActions: [
          { command: 'agear status --no-fetch', reason: 'Read-only preview of pending sync changes' },
          { command: 'agear apply --dry-run', reason: 'Read-only preview of local projection changes' },
        ],
      },
    );
  }
  const allowedKeys = new Set([...COMMON_FLAG_KEYS, ...allowed]);
  for (const opt of usedOptions) {
    if (!allowedKeys.has(opt.key)) {
      throw new AgearError(
        `Unknown option: ${opt.token} (not supported by this command \`agear ${command}\`). Run \`agear ${canonical} --help\` to see supported options.`,
        { exitCode: EXIT_CODES.ERROR, code: 'UNKNOWN_OPTION' },
      );
    }
    if (opt.valueOnBoolean) {
      throw new AgearError(
        `Unknown option: ${opt.token} (option does not accept a value). Run \`agear ${canonical} --help\` to see supported options.`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_OPTION_VALUE' },
      );
    }
  }
  if (canonical === 'sync' && usedOptions.some(opt => opt.key === 'pullOnly')) {
    const writeOnlyKeys = new Set(['message', 'withUpdates', 'deleteRemoved', 'restoreRemoved', 'noPush']);
    const conflicting = usedOptions.filter(opt => writeOnlyKeys.has(opt.key)).map(opt => opt.token);
    if (conflicting.length > 0) {
      throw new AgearError(
        `Option(s) not allowed with --pull-only: ${conflicting.join(', ')}. \`agear sync --pull-only\` only fetches and applies remote changes (no adopt, commit, update, delete, or push).`,
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'UNSUPPORTED_OPTION',
          nextActions: [
            { command: 'agear sync --pull-only', reason: 'Fetch and apply remote changes only' },
          ],
        },
      );
    }
  }
}

export function validateCommandFlags(command, argv = []) {
  const { usedOptions } = parseFlags(argv);
  assertFlagsAllowed(command, usedOptions);
  return true;
}

async function resolveHelp(parts) {
  if (!parts.length) return renderMainHelp();
  if (parts[0] === 'config') {
    const { formatConfigHelp } = await import('./commands/config.mjs');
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

const LONG_VALUE_FLAGS = new Set([
  '--message',
  '--path',
  '--branch',
  '--host',
  '--project',
  '--skill-dirs',
  '--targets',
  '--profile',
  '--skill',
  '--agent',
  '--subpath',
  '--name',
  '--ref',
  '--exclude',
  '--command',
  '--arg',
  '--url',
  '--header',
  '--env',
  '--delivery',
  '--hosts',
  '--skills',
]);

const BOOLEAN_LONG_FLAGS = new Set([
  '--no-adopt-new',
  '--delete-removed',
  '--restore-removed',
  '--with-updates',
  '--list',
  '--import',
  '--no-import',
  '--global',
  '--yes',
  '--to-global',
  '--check',
  '--sync',
  '--json',
  '--issues',
  '--all',
  '--stdin',
  '--dry-run',
  '--keep-local',
  '--restore-copies',
  '--overwrite',
  '--force',
  '--link',
  '--adopt',
  '--no-adopt',
  '--no-fetch',
  '--no-push',
  '--no-apply',
  '--read-only',
  '--read-write',
  '--create-repo',
  '--no-pointer',
  '--pull-only',
  '--no-agear-skill',
  '--no-prune',
  '--force-mcp',
  '--migrate-legacy',
  '--no-migrate-legacy',
  '--continue',
  '--abort',
  '--copy',
]);

function parseFlags(argv) {
  const positionals = [];
  const preDashPositionals = [];
  const usedOptions = [];
  let currentRawArg = '';
  let currentInlineValueOnBoolean = false;
  const mark = (token, key) => {
    const recordedToken = currentRawArg || token;
    usedOptions.push(currentInlineValueOnBoolean
      ? { token: recordedToken, key, valueOnBoolean: true }
      : { token: recordedToken, key });
  };
  const flags = {
    hasDoubleDash: false,
    afterDash: [],
    profiles: [],
    args: [],
    headers: [],
    envVars: [],
    hosts: [],
  };
  const takeValue = (flagName, idx) => {
    const val = argv[idx];
    if (val === undefined) {
      throw new AgearError(`Missing value for option: ${flagName}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i];
    currentRawArg = rawArg;
    currentInlineValueOnBoolean = false;
    if (rawArg === '--') {
      flags.hasDoubleDash = true;
      flags.afterDash = argv.slice(i + 1);
      positionals.push(...flags.afterDash);
      break;
    }
    let arg = rawArg;
    let inlineValue = null;
    let hasInlineValue = false;
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx > 2) {
        const candidate = arg.slice(0, eqIdx);
        if (LONG_VALUE_FLAGS.has(candidate)) {
          inlineValue = arg.slice(eqIdx + 1);
          arg = candidate;
          hasInlineValue = true;
        } else if (BOOLEAN_LONG_FLAGS.has(candidate)) {
          inlineValue = arg.slice(eqIdx + 1);
          arg = candidate;
          hasInlineValue = true;
          currentInlineValueOnBoolean = true;
        }
      }
    }
    const valueFor = (flagName) => (hasInlineValue ? inlineValue : takeValue(flagName, ++i));

    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      mark(arg, 'help');
    } else if (arg === '-v' || arg === '--version') {
      flags.version = true;
      mark(arg, 'version');
    } else if (arg === '-m' || arg === '--message') {
      flags.message = valueFor(arg);
      mark(arg, 'message');
    } else if (arg === '--path') {
      flags.path = valueFor(arg);
      mark(arg, 'path');
    } else if (arg === '--branch' || arg === '-b') {
      const val = valueFor(arg);
      if (!hasInlineValue && val.startsWith('-') && val !== '-') {
        throw new AgearError(`Missing value for option: ${arg}`);
      }
      flags.branch = val;
      mark(arg, 'branch');
    } else if (arg === '--host') {
      flags.host = valueFor(arg);
      mark(arg, 'host');
    } else if (arg === '--project') {
      const next = argv[i + 1];
      if (!hasInlineValue && (next === undefined || next.startsWith('-')) && positionals[0] === 'join') {
        flags.project = true;
      } else {
        flags.project = valueFor(arg);
      }
      mark(arg, 'project');
    } else if (arg === '--skill-dirs' || arg === '--targets') {
      flags.skillDirs = valueFor(arg);
      mark(arg, 'skillDirs');
    } else if (arg === '--no-adopt-new') {
      flags.noAdoptNew = true;
      mark(arg, 'noAdoptNew');
    } else if (arg === '--delete-removed') {
      flags.deleteRemoved = true;
      mark(arg, 'deleteRemoved');
    } else if (arg === '--restore-removed') {
      flags.restoreRemoved = true;
      mark(arg, 'restoreRemoved');
    } else if (arg === '--with-updates') {
      flags.withUpdates = true;
      mark(arg, 'withUpdates');
    } else if (arg === '--list') {
      flags.list = true;
      mark(arg, 'list');
    } else if (arg === '--import') {
      flags.importProjectSkills = true;
      mark(arg, 'importProjectSkills');
    } else if (arg === '--no-import') {
      flags.noImport = true;
      mark(arg, 'noImport');
    } else if (arg === '-p' || arg === '--profile') {
      flags.profiles.push(valueFor(arg));
      mark(arg, 'profiles');
    } else if (arg === '--skill' || arg === '-s') {
      flags.skill = valueFor(arg);
      mark(arg, 'skill');
    } else if (arg === '--skills') {
      flags.skills = valueFor(arg);
      mark(arg, 'skills');
    } else if (arg === '--create-repo') {
      flags.createRepo = true;
      mark(arg, 'createRepo');
    } else if (arg === '-a' || arg === '--agent') {
      flags.agent = valueFor(arg);
      mark(arg, 'agent');
    } else if (arg === '-g' || arg === '--global') {
      flags.global = true;
      mark(arg, 'global');
    } else if (arg === '-y' || arg === '--yes') {
      flags.yes = true;
      mark(arg, 'yes');
    } else if (arg === '--to-global') {
      flags.toGlobal = true;
      mark(arg, 'toGlobal');
    } else if (arg === '--subpath') {
      flags.subpath = valueFor(arg);
      mark(arg, 'subpath');
    } else if (arg === '--name') {
      flags.name = valueFor(arg);
      mark(arg, 'name');
    } else if (arg === '--ref') {
      flags.ref = valueFor(arg);
      mark(arg, 'ref');
    } else if (arg === '--exclude') {
      const next = valueFor(arg);
      flags.exclude = [...(flags.exclude ?? []), ...next.split(',').map(s => s.trim()).filter(Boolean)];
      mark(arg, 'exclude');
    } else if (arg === '--command') {
      flags.command = valueFor(arg);
      mark(arg, 'command');
    } else if (arg === '--arg') {
      flags.args.push(valueFor(arg));
      mark(arg, 'args');
    } else if (arg === '--url') {
      flags.url = valueFor(arg);
      mark(arg, 'url');
    } else if (arg === '--header') {
      flags.headers.push(valueFor(arg));
      mark(arg, 'headers');
    } else if (arg === '--env') {
      flags.envVars.push(valueFor(arg));
      mark(arg, 'envVars');
    } else if (arg === '--delivery') {
      flags.delivery = valueFor(arg);
      mark(arg, 'delivery');
    } else if (arg === '--hosts') {
      flags.hosts.push(valueFor(arg));
      mark(arg, 'hosts');
    } else if (arg === '--force-mcp') {
      flags.forceMcp = true;
      mark(arg, 'forceMcp');
    } else if (arg === '--check') {
      flags.check = true;
      mark(arg, 'check');
    } else if (arg === '--sync') {
      flags.sync = true;
      mark(arg, 'sync');
    } else if (arg === '-j' || arg === '--json') {
      flags.json = true;
      mark(arg, 'json');
    } else if (arg === '--issues') {
      flags.issues = true;
      mark(arg, 'issues');
    } else if (arg === '--all') {
      flags.all = true;
      mark(arg, 'all');
    } else if (arg === '--stdin') {
      flags.stdin = true;
      mark(arg, 'stdin');
    } else if (arg === '--dry-run') {
      flags.dryRun = true;
      mark(arg, 'dryRun');
    } else if (arg === '--keep-local') {
      flags.keepLocal = true;
      mark(arg, 'keepLocal');
    } else if (arg === '--restore-copies') {
      flags.restoreCopies = true;
      mark(arg, 'restoreCopies');
    } else if (arg === '--overwrite' || arg === '--force' || arg === '-f') {
      flags.overwrite = true;
      mark(arg, 'overwrite');
    } else if (arg === '--link') {
      flags.link = true;
      mark(arg, 'link');
    } else if (arg === '--adopt') {
      flags.adopt = true;
      mark(arg, 'adopt');
    } else if (arg === '--no-adopt') {
      flags.noAdopt = true;
      mark(arg, 'noAdopt');
    } else if (arg === '--no-fetch') {
      flags.noFetch = true;
      mark(arg, 'noFetch');
    } else if (arg === '--no-push') {
      flags.noPush = true;
      mark(arg, 'noPush');
    } else if (arg === '--no-apply') {
      flags.noApply = true;
      mark(arg, 'noApply');
    } else if (arg === '--read-only') {
      flags.readOnly = true;
      mark(arg, 'readOnly');
    } else if (arg === '--read-write') {
      flags.readWrite = true;
      mark(arg, 'readWrite');
    } else if (arg === '--no-pointer') {
      flags.noPointer = true;
      mark(arg, 'noPointer');
    } else if (arg === '--pull-only') {
      flags.pullOnly = true;
      mark(arg, 'pullOnly');
    } else if (arg === '--no-agear-skill') {
      flags.noAgearSkill = true;
      mark(arg, 'noAgearSkill');
    } else if (arg === '--no-prune') {
      flags.noPrune = true;
      mark(arg, 'noPrune');
    } else if (arg === '--migrate-legacy') {
      flags.migrateLegacy = true;
      mark(arg, 'migrateLegacy');
    } else if (arg === '--no-migrate-legacy') {
      flags.noMigrateLegacy = true;
      mark(arg, 'noMigrateLegacy');
    } else if (arg === '--continue') {
      flags.continueMerge = true;
      mark(arg, 'continueMerge');
    } else if (arg === '--abort') {
      flags.abort = true;
      mark(arg, 'abort');
    } else if (arg === '--copy') {
      flags.copy = true;
      mark(arg, 'copy');
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new AgearError(`Unknown option: ${rawArg}`);
    } else {
      positionals.push(arg);
      preDashPositionals.push(arg);
    }
  }
  return { positionals, preDashPositionals, flags, usedOptions };
}

export function detectJsonMode(argv = []) {
  try {
    const { positionals, flags } = parseFlags(argv);
    return {
      jsonMode: Boolean(flags.json),
      isRunCommand: positionals[0] === 'run',
    };
  } catch {
    const dashIdx = argv.indexOf('--');
    const preDash = dashIdx === -1 ? argv : argv.slice(0, dashIdx);
    const jsonMode = preDash.includes('-j') || preDash.includes('--json');
    const firstPos = preDash.find(a => !a.startsWith('-'));
    return { jsonMode, isRunCommand: firstPos === 'run' };
  }
}

function wrapGenericJson(res) {
  if (!res || typeof res !== 'object') {
    return { text: JSON.stringify(jsonEnvelope({ summary: String(res ?? '') }), null, 2), exitCode: EXIT_CODES.OK };
  }
  const { text, exitCode, code, warnings, nextActions, ...rest } = res;
  const cleaned = Object.fromEntries(
    Object.entries(rest).filter(([, v]) => typeof v !== 'function'),
  );
  const effExit = exitCode ?? EXIT_CODES.OK;
  const ok = effExit === EXIT_CODES.OK;
  const effCode = code ?? (ok ? 'OK' : 'ACTION_REQUIRED');
  const payload = jsonEnvelope(
    {
      ...cleaned,
      ...(text ? { summary: stripAnsi(text) } : {}),
    },
    { ok, code: effCode, warnings, nextActions },
  );
  return {
    text: JSON.stringify(payload, null, 2),
    exitCode: effExit,
    data: payload,
  };
}

const GIT_REQUIRED_COMMANDS = new Set([
  'init',
  'add',
  'update',
  'upstream',
  'resolve',
]);

export async function runCliResult(argv, deps = {}) {
  const { positionals } = parseFlags(argv);
  const command = positionals[0];
  // Interactive TUI/onboard sessions manage their own per-refresh cache scopes
  // so worker-thread sync mutations never leave stale state in an outer store.
  if (!command || command === 'tui' || command === 'onboard' || command === 'setup') {
    return dispatchCli(argv, deps);
  }
  return runWithGitCache(() => dispatchCli(argv, deps));
}

async function dispatchCli(argv, deps = {}) {
  const { positionals, preDashPositionals, flags, usedOptions } = parseFlags(argv);
  const [command, ...rest] = positionals;

  if (flags.version && !command) {
    return { text: `agear ${VERSION}`, exitCode: EXIT_CODES.OK };
  }
  if (command === 'help' || (flags.help && !command)) {
    return { text: await resolveHelp(command === 'help' ? rest : []), exitCode: EXIT_CODES.OK };
  }
  if (!command) {
    const isInteractive = isInteractiveTerminal(deps);
    if (isInteractive) {
      const { runTui } = await import('./tui/index.mjs');
      const res = await runTui({ ...deps, noAgearSkill: flags.noAgearSkill, io: deps.tuiIO });
      return { text: res.text ?? '', exitCode: EXIT_CODES.OK };
    }
    return { text: renderMainHelp(), exitCode: EXIT_CODES.OK };
  }
  if (flags.help) {
    return { text: await resolveHelp(positionals), exitCode: EXIT_CODES.OK };
  }
  assertFlagsAllowed(command, usedOptions);

  if (GIT_REQUIRED_COMMANDS.has(command) && !checkGitInstalled(deps.env)) {
    throw new AgearError('git is required on PATH.');
  }

  let res;
  switch (command) {
    case 'tui': {
      const { runTui } = await import('./tui/index.mjs');
      res = await runTui({ ...deps, noAgearSkill: flags.noAgearSkill, io: deps.tuiIO });
      return { text: res.text ?? '', exitCode: EXIT_CODES.OK };
    }
    case 'onboard':
    case 'setup': {
      const { runOnboardWizard } = await import('./tui/onboard.mjs');
      res = await runOnboardWizard({ ...deps, noAgearSkill: flags.noAgearSkill, io: deps.tuiIO });
      return { text: res?.text ?? '', exitCode: EXIT_CODES.OK };
    }
    case 'init': {
      const { runInit } = await import('./commands/init.mjs');
      res = await runInit({
        remoteUrl: rest[0],
        path: flags.path,
        branch: flags.branch,
        readOnly: Boolean(flags.readOnly),
        noApply: flags.noApply,
        noAgearSkill: flags.noAgearSkill,
        ...deps,
        autoAuth: flags.json ? false : deps.autoAuth,
      });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'import': {
      const { runImport } = await import('./commands/import.mjs');
      res = runImport(rest, {
        overwrite: flags.overwrite,
        link: flags.link,
        project: flags.project,
      });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'add': {
      const { runAddSkill } = await import('./commands/update.mjs');
      res = await runAddSkill(rest, {
        subpath: flags.subpath,
        name: flags.name,
        skill: flags.skill,
        project: flags.project,
        ref: flags.ref ?? flags.branch,
        exclude: flags.exclude,
        noApply: flags.noApply,
        host: flags.host,
        json: flags.json,
        ...deps,
      });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'update': {
      const { runUpdateSkills } = await import('./commands/update.mjs');
      res = await runUpdateSkills(rest, {
        check: flags.check,
        sync: flags.sync,
        overwrite: flags.overwrite,
        host: flags.host,
        json: flags.json,
        ...deps,
      });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'upstream': {
      const { runUpstream } = await import('./commands/update.mjs');
      res = runUpstream(rest, { ...deps, project: flags.project });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'ignore':
    case 'unignore': {
      const { runIgnore } = await import('./commands/ignore.mjs');
      res = runIgnore(rest, { remove: command === 'unignore', list: flags.list, json: flags.json });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'remove':
    case 'rm': {
      const { runRemove } = await import('./commands/remove.mjs');
      res = runRemove(rest, {
        dryRun: flags.dryRun,
        keepLocal: flags.keepLocal,
        project: flags.project,
        overwrite: flags.overwrite,
        platform: deps.platform,
        linkOps: deps.linkOps,
        env: deps.env,
        secretsFile: deps.secretsFile,
      });
      return flags.json ? wrapGenericJson(res) : { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'eject':
    case 'unlink': {
      if (rest.length > 0) {
        throw new AgearError(
          `Unexpected argument "${rest[0]}" for \`agear ${command}\`. Run \`agear eject --help\` for usage.`,
          { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
        );
      }
      const { runEject } = await import('./commands/eject.mjs');
      res = runEject({
        restoreCopies: flags.restoreCopies,
        dryRun: flags.dryRun,
        json: flags.json,
        platform: deps.platform,
        linkOps: deps.linkOps,
        env: deps.env,
        secretsFile: deps.secretsFile,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'list':
    case 'ls': {
      const { runList } = await import('./commands/list.mjs');
      res = runList(rest, { host: flags.host, project: flags.project, json: flags.json, issues: flags.issues });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'search':
    case 'find': {
      const { runSearch } = await import('./commands/list.mjs');
      res = runSearch(rest, { host: flags.host, project: flags.project, json: flags.json, issues: flags.issues });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'project': {
      const { runProject } = await import('./commands/project.mjs');
      res = await runProject(rest, {
        name: flags.name,
        skillDirs: flags.skillDirs,
        import: flags.importProjectSkills,
        noImport: flags.noImport,
        overwrite: flags.overwrite,
        noApply: flags.noApply,
        dryRun: flags.dryRun,
        toGlobal: flags.toGlobal,
        yes: flags.yes,
        readOnly: Boolean(flags.readOnly),
        noPointer: Boolean(flags.noPointer),
        branch: flags.branch,
        noPush: Boolean(flags.noPush),
        json: flags.json,
        interactive: isInteractiveTerminal(deps),
        tuiIO: deps.tuiIO,
        platform: deps.platform,
        linkOps: deps.linkOps,
        env: deps.env,
        secretsFile: deps.secretsFile,
        columns: deps.columns,
        usedOptions,
      });
      if (flags.json) {
        if (res && typeof res === 'object' && res.schema_version === 1 && typeof res.text === 'string') {
          return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
        }
        return wrapGenericJson(res);
      }
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'join': {
      const { runJoin } = await import('./commands/sources.mjs');
      res = await runJoin(rest, {
        project: flags.project,
        readWrite: Boolean(flags.readWrite),
        branch: flags.branch,
        interactive: isInteractiveTerminal(deps),
        json: flags.json,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'leave': {
      const { runLeave } = await import('./commands/sources.mjs');
      res = runLeave(rest, {
        json: flags.json,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'share': {
      const { runShare } = await import('./commands/share.mjs');
      res = await runShare(rest, {
        project: flags.project,
        skills: flags.skills,
        branch: flags.branch,
        all: Boolean(flags.all),
        createRepo: Boolean(flags.createRepo),
        dryRun: Boolean(flags.dryRun),
        interactive: isInteractiveTerminal(deps),
        json: flags.json,
        usedOptions,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'mcp': {
      const { runMcp } = await import('./commands/mcp.mjs');
      res = runMcp(rest, {
        command: flags.command,
        args: flags.args,
        url: flags.url,
        headers: flags.headers,
        envVars: flags.envVars,
        profiles: flags.profiles,
        delivery: flags.delivery,
        hosts: flags.hosts,
        noApply: flags.noApply,
        dryRun: flags.dryRun,
        overwrite: flags.overwrite,
        json: flags.json,
        usedOptions,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'env': {
      const { runEnv } = await import('./commands/env.mjs');
      res = await runEnv(rest, {
        json: flags.json,
        all: flags.all,
        stdin: flags.stdin,
        dryRun: flags.dryRun,
        overwrite: flags.overwrite,
        skill: flags.skill,
        project: flags.project,
        profiles: flags.profiles,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'status': {
      const { runStatus } = await import('./commands/status.mjs');
      res = await runStatus({
        noFetch: flags.noFetch,
        host: flags.host,
        json: flags.json,
        env: deps.env,
        secretsFile: deps.secretsFile,
        platform: deps.platform,
        checkGhAuth: deps.checkGhAuth,
        cwd: deps.cwd,
        stderr: deps.stderr,
        columns: deps.columns,
        progress: deps.progress,
        onProgress: deps.onProgress,
        progressEnabled: deps.progressEnabled,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'diff': {
      const { runDiff } = await import('./commands/inspect.mjs');
      res = runDiff(rest, { json: flags.json });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'path': {
      const { runPath } = await import('./commands/inspect.mjs');
      res = runPath();
      return flags.json
        ? { text: JSON.stringify(jsonEnvelope({ path: res.path }), null, 2), exitCode: EXIT_CODES.OK, data: res }
        : { text: res.text, exitCode: EXIT_CODES.OK, data: res };
    }
    case 'apply': {
      const { runApply } = await import('./commands/apply.mjs');
      res = await runApply({
        dryRun: flags.dryRun,
        host: flags.host,
        adopt: flags.adopt,
        noAdopt: flags.noAdopt,
        migrateLegacy: flags.migrateLegacy,
        noMigrateLegacy: flags.noMigrateLegacy,
        noPrune: flags.noPrune,
        forceMcp: Boolean(flags.forceMcp),
        json: flags.json,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'sync': {
      const { runSync } = await import('./commands/sync.mjs');
      res = await runSync({
        message: flags.message,
        pullOnly: Boolean(flags.pullOnly),
        noPush: flags.noPush,
        noApply: flags.noApply,
        noPrune: flags.noPrune,
        noAdoptNew: flags.noAdoptNew,
        deleteRemoved: flags.deleteRemoved,
        restoreRemoved: flags.restoreRemoved,
        withUpdates: flags.withUpdates,
        adopt: flags.adopt,
        noAdopt: flags.noAdopt,
        migrateLegacy: flags.migrateLegacy,
        noMigrateLegacy: flags.noMigrateLegacy,
        continueMerge: flags.continueMerge,
        abort: flags.abort,
        host: flags.host,
        json: flags.json,
        ...deps,
      });
      if (
        res.status === 'conflicts'
        && !flags.json
        && !flags.dryRun
        && !flags.abort
        && isInteractiveTerminal(deps)
      ) {
        const { loadApplied, loadConfig } = await import('./core/config.mjs');
        const cfg = loadConfig();
        const effectiveReadOnly = res.syncMode === 'read-only'
          || Boolean(flags.pullOnly)
          || cfg.syncMode === 'read-only';
        if (!effectiveReadOnly) {
          const { collectConflicts } = await import('./core/conflicts.mjs');
          if (collectConflicts(cfg, loadApplied()).length > 0) {
            const [{ createTuiIO }, { runConflictResolver }, { buildAiConflictAction }] = await Promise.all([
              import('./tui/terminal.mjs'),
              import('./tui/conflict-flow.mjs'),
              import('./tui/ai-assist.mjs'),
            ]);
            const io = deps.tuiIO ?? createTuiIO();
            const syncDeps = { ...(deps.syncDeps ?? {}) };
            for (const key of ['pullOnly', 'noPush', 'noApply', 'noPrune', 'noAdoptNew', 'adopt', 'noAdopt', 'migrateLegacy', 'noMigrateLegacy']) {
              if (flags[key] !== undefined) syncDeps[key] = flags[key];
            }
            if (flags.message) syncDeps.message = flags.message;
            if (flags.host) syncDeps.host = flags.host;
            const extraConflictActions = deps.extraConflictActions ?? buildAiConflictAction({
              env: deps.env ?? process.env,
              preferredCli: cfg?.aiAssist?.preferredCli ?? null,
            });
            const flow = await runConflictResolver({
              io,
              envOpts: {
                env: deps.env,
                secretsFile: deps.secretsFile,
                checkGhAuth: deps.checkGhAuth,
              },
              syncDeps,
              extraConflictActions,
              backLabel: 'Exit',
            });
            if (flow.action === 'finished' || flow.action === 'aborted') {
              return { text: flow.text ?? '', exitCode: flow.exitCode ?? EXIT_CODES.OK, data: flow };
            }
            if (flow.action === 'quit') {
              return { text: flow.text ?? '', exitCode: flow.exitCode ?? res.exitCode ?? EXIT_CODES.ACTION_REQUIRED, data: flow };
            }
            return { text: flow.text ?? res.text, exitCode: flow.exitCode ?? res.exitCode ?? EXIT_CODES.ACTION_REQUIRED, data: res };
          }
        }
      }
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'resolve': {
      const { runResolve } = await import('./commands/resolve.mjs');
      const interactive = isInteractiveTerminal(deps)
        && !flags.json
        && !flags.dryRun
        && !flags.abort;
      const io = interactive
        ? (deps.tuiIO ?? (await import('./tui/terminal.mjs')).createTuiIO())
        : deps.tuiIO;
      res = await runResolve(rest, {
        json: flags.json,
        dryRun: flags.dryRun,
        abort: flags.abort,
        stdinText: deps.stdinText,
        io,
        interactive,
        env: deps.env,
        secretsFile: deps.secretsFile,
        checkGhAuth: deps.checkGhAuth,
        syncDeps: deps.syncDeps,
        backLabel: 'Exit',
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'run': {
      if (flags.json) {
        throw new AgearError('`agear run` streams child stdout transparently and does not accept `-j/--json`.');
      }
      const { runRun } = await import('./commands/run.mjs');
      res = await runRun({
        profiles: flags.profiles,
        skill: flags.skill,
        hasDoubleDash: flags.hasDoubleDash,
        preDashPositionals: preDashPositionals.slice(1),
        afterDash: flags.afterDash,
        ...deps,
      });
      return { text: res.text ?? '', exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'config': {
      const { runConfig } = await import('./commands/config.mjs');
      res = await runConfig(rest, { ...deps, json: flags.json });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'doctor': {
      const { runDoctorAsync } = await import('./commands/doctor.mjs');
      res = await runDoctorAsync({
        noFetch: flags.noFetch,
        json: flags.json,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'self-update':
    case 'upgrade': {
      const { runSelfUpdate } = await import('./commands/self-update.mjs');
      res = await runSelfUpdate({
        check: flags.check,
        json: flags.json,
        ...deps,
      });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    case 'completion': {
      const { runCompletion } = await import('./commands/completion.mjs');
      res = runCompletion(rest, { json: flags.json });
      return { text: res.text, exitCode: res.exitCode ?? EXIT_CODES.OK, data: res };
    }
    default:
      throw new AgearError(`Unknown command "${command}". Run \`agear --help\` for usage.`);
  }
}

export async function runCli(argv, deps = {}) {
  const res = await runCliResult(argv, deps);
  return res.text;
}
