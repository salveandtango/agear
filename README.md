# agear

[English](README.md) | [简体中文](README.zh-CN.md)

**Git-backed multi-machine sync and declarative host projector for Agent Skills & Extensions** (Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, OpenClaw).

## Quick Start

Requires **Node.js >= 20** and **git** (zero external npm dependencies).

### Install globally from npm

```sh
npm install -g @salveandtango/agear
```

This installs `agear` globally.

### Or run directly with `npx`

```sh
npx @salveandtango/agear --help
npx @salveandtango/agear doctor
```

### Interactive TUI & Guided Setup (Easiest)

Run `agear` with no arguments in any interactive terminal to open the live control center dashboard:

```sh
agear            # open the interactive TUI (launches 2-step guided setup on fresh machines)
agear onboard    # run or re-run the 2-step setup wizard anytime (alias: agear setup)
```

Every mutating action inside the TUI (syncing, applying, importing, removing, or changing config) shows a preview and asks for confirmation first; read-only checks run immediately. Non-interactive/scripted invocations (`agear sync`, `agear status`, or `-j` JSON output) never block on TTY prompts.

### Initialize and sync across machines (Direct CLI)

```sh
# 1. On your first machine (accepts owner/repo shorthand, GitHub/Gitea/SSH, or local bare repo;
#    auto-enables detected AI tools and triggers inline `gh auth login` on GitHub auth prompts)
agear init <owner/repo | git-url>
agear add agear                  # optional: install the built-in agear companion skill for AI agents
agear sync                       # adopts skills already in ~/.agents/skills and other skillTargets
agear project add .              # optional: declare the current project from one path

# 2. On any other machine (clones and applies in one command)
agear init <owner/repo | git-url>

# 3. Daily workflow
agear add <github-url | "npx skills add ..." | ./local-skill | ./my-app>
agear status                     # previews new skills to adopt, local deletions & upstream updates
agear sync                       # adopts new skills, confirms deletions, syncs & applies
```

### New skills are adopted automatically

agear never scans your disk, but it watches the directories it already manages. Any new skill folder
(containing `SKILL.md`) that appears in a configured `skillTargets` dir (e.g. after `npx skills add ...`
or an AI agent writing `~/.claude/skills/<id>/`) or in a bound project's skill dirs (e.g.
`<project>/.agents/skills/<id>/`) is adopted by the next `agear sync`:

- the folder is copied into `<repo>/skills/<id>/` (or `<repo>/projects/<name>/skills/<id>/`), secret-scanned like any commit (a finding blocks the sync with exit `3` before anything is moved), and the local copy is replaced with the managed symlink / managed copy;
- GitHub sources recorded by `npx skills` in `~/.agents/.skill-lock.json` are added to `upstreams.json`, so `agear update` keeps tracking them;
- an id that already exists in the repo is never overwritten (identical copies are linked by `apply --adopt`, differing ones stay in the normal conflict flow), and the same id with different content in two managed dirs is reported and skipped;
- `agear status` (and the TUI sync preview) lists what will be adopted; `agear sync --no-adopt-new` skips adoption for one run.

To keep a skill local-only on one machine, add it to the machine-local ignore list (stored as `ignoredSkills`
in `~/.config/agear/v2-config.json`, never committed): `agear ignore <id>` (every managed dir) or
`agear ignore project/<name>/<id>` (one project), `agear ignore --list`, `agear unignore <id>`. Ignored skills
are no longer reported as untracked by `status`, `doctor`, or the TUI. Local deletions listed in the single
sync preview can be restored with `agear sync --restore-removed`; press Enter once on the preview to sync,
or Esc to cancel without side effects.

### Declaring a project takes one path

```sh
agear project add .                          # project root: name = folder name, existing .agents/.claude/.opencode/.cursor skill dirs detected
agear project add ~/code/app/.claude/skills  # a skill dir: root inferred, that dir registered as a skill dir
agear project add ~/code/app/docs/ai-skills  # custom skill dir: root = nearest folder with .git (or an already-bound project)
```

Root inference for a skill dir (or a single skill folder) is: the parent of a `.<tool>/skills` folder, else
the nearest already-bound project above it, else the nearest ancestor containing `.git`. With no detected
skill dirs the project uses the default `.agents/skills` (plus `.claude/skills` when you use Claude Code).
Re-running on an already-bound project only adds the new skill dir and re-imports (idempotent). `--name`
and `--targets` override the inferred values; rename later with `agear project rename <old> <new>`.

## Core Model

1. **One editable Git workspace** (`~/.local/state/agear/repo` by default) acts as your single source of truth:
   - `skills/<id>/` — shared Skills projected as symlinks into configured `skillTargets` (`~/.agents/skills/<id>` by default, plus optional `claude`, `opencode`, `openclaw` targets or custom directories).
   - `extensions/<host>/<id>/` — host-specific Extensions for `omp`, `pi`, `dsh-tui`, `codex`, and `opencode`.
   - `projects/<name>/` — project-scoped skills, OMP extensions, and root files projected as in-workspace copies into bound local repositories.
2. **`agear sync`** handles bidirectional multi-machine Git sync:
   - Harvests safe, one-sided local edits from bound project directories back into `<repo>/projects/<name>/`.
   - Scans changed files for accidental secrets/credentials before committing (skipping binary files, reporting `file:line [rule]`, supporting inline `agear:allow-secret` and `<repo>/sync.json` `allowSecrets`).
   - Commits local edits, fetches, and merges (`diff3` auto-merge for non-overlapping edits).
   - On overlapping conflicts, `agear sync` pauses immediately (exit `2`) without spawning nested AI subprocesses; resolve via `agear resolve` or edit the conflicted file(s) and re-run `agear sync` directly to auto-stage and complete the merge.
   - Pushes to remote and runs `agear apply`.
3. **`agear resolve`** unifies Git merge conflicts and unmanaged local projection conflicts (`skill:*` and `project:*`) under one inspect/resolve interface (`local`, `repo`, `<file>`, or `-`), enforcing conflict-marker and secret-scan checks before applying.
4. **`agear add <anything>`** auto-detects GitHub repo/folder URLs (`/tree/<ref>/<subpath>`), pasted `npx skills add ...` commands, local skill directories, folders of skills, local project roots, and `--project <name>` targets.
5. **`agear config set tools <claude,codex,opencode,cursor,omp>`** lets you select your AI tools once and derives global skill dirs, project skill subdirs, and extension hosts automatically.
6. **Local deletion awareness**: deleting a previously applied local skill no longer resurrects silently on `agear sync` — `sync` pauses/prompts to either remove it from the repo (`--delete-removed`) or restore it locally (`--restore-removed`).
7. **Structured `-j / --json` & exit codes**:
   - Core commands support `-j` / `--json` returning `"schema_version": 1` payloads.
   - Exit codes: `0` success, `1` error (or failed `doctor` check), `2` conflicts, pending local deletions, or missing required env variables, `3` secret scan blocked, `4` workspace not initialized.

## Skill Credentials & `agear run`

- **Zero coupling to skill code**: Skill scripts only read standard environment variables (`process.env` / `os.environ`) and never need `agear`-specific imports or `secrets.env` paths.
- **Zero-ceremony declarations**: Declare a skill's keys via `agear env add <skill> KEY1 'KEY2?'` (profile name defaults to the skill ID) or directly in `SKILL.md` frontmatter (`env: [KEY1, KEY2?]`), or share a profile across skills in `env-profiles.json`.
- **Local `0600` store**: Values live locally in `~/.config/agear/secrets.env` (atomic `0600` creation inside `0700` dir, file + directory `fsync`), never committed to Git. Wide permissions (`>0600`) emit warnings on `stderr`.
- **No positional secret arguments**: `agear env set <KEY>` always rejects values on argv; human owners enter values via masked TTY input, while CI/scripts can pipe via `--stdin`.
- **Runtime injection**: Run commands explicitly with `agear run --skill <skill-id> -- <cmd...>` or `agear run -p <profile> -- <cmd...>`. In an interactive TTY, missing required variables prompt with masked input directly and save to `secrets.env` before starting the command (non-TTY / CI fails fast with exit `2`). All `agear` diagnostics stay on `stderr` so child `stdout` stays clean.
- **Honest security boundary**: Per-profile `agear run` injection reduces accidental secret exposure surface (logs, crash dumps, child telemetry) and clarifies configuration boundaries—it is **not** a privilege isolation sandbox against an agent that can already execute arbitrary shell commands. Session-level wrapping (e.g. `agear run -p foo -- claude`) works technically via child inheritance, but exposes secrets to every child in that session and is not recommended as the primary granularity; global shell `source secrets.env` in `.zshrc` / `.bashrc` is discouraged.

## Commands

### Interactive & Guided Setup

- `agear` / `agear tui` — Open the interactive TUI dashboard with live status, recommended next action, searchable skill/extension/project-skill browser, project folder manager, and preview-then-confirm actions.
- `agear onboard` (alias: `agear setup`) — Repeatable 2-step setup and reconfiguration wizard (Git remote + inline `gh auth login`, then AI tool detection & automatic apply).

### Setup, Sync & Conflicts

- `agear init [owner/repo | remote-url]` — Initialize a new sync workspace or clone an existing one (`--path <dir>`, `--branch <name>`); auto-enables detected AI tools on fresh setup.
- `agear status [-j]` — Show Git sync state, `cwd`-matched `current_project`, `dangling_skills` validation, local projections, hygiene, and the skills the next sync will adopt (`will_adopt[]` in JSON) (`--no-fetch`, `--host <host>`).
- `agear diff [filter] [-j]` — Show unified diffs for uncommitted workspace changes and bound-project local edits/conflicts.
- `agear path` — Print the raw sync workspace directory path for shell substitution (e.g. `cd "$(agear path)"`).
- `agear sync [-j]` — Adopt new skills from managed dirs, harvest bound-project edits, scan secrets, commit, pull/merge (auto-continuing resolved merges), push, and apply (`-m`, `--no-push`, `--no-apply`, `--no-adopt-new`, `--adopt`, `--no-prune`, `--host`, `--continue`, `--abort`). JSON output includes `adopted[]` (and `adopt_conflicts[]` / `adopt_skipped[]` / `inherited_upstreams[]` when present).
- `agear resolve [<id> [local|repo|<file>|-]] [-j]` — List, inspect, or resolve Git merge conflicts and unmanaged local projection conflicts.
- `agear apply [-j]` — Project repo skills, extensions, and bound-project assets onto this machine (`--dry-run`, `--host`, `--adopt`, `--no-prune`).

### Skills, Extensions & Projects

- `agear import skills [source-dir]` — Advanced: copy local skills from any directory (default `~/.agents/skills`) into `<repo>/skills/`, or pass `--project <name>` to import into `<repo>/projects/<name>/skills/` (`--overwrite`, `--link`). Managed dirs are adopted by `agear sync` automatically; GitHub sources in `~/.agents/.skill-lock.json` are recorded in `upstreams.json`.
- `agear ignore <id | project/<name>/<id>...>` / `agear ignore --list` / `agear unignore <id...>` — Manage this machine's `ignoredSkills` list (never committed; `-j` supported).
- `agear import extension <host> <source-dir>` — Copy a local host extension (`omp|pi|dsh-tui|codex|opencode`) into `<repo>/extensions/<host>/` (`--overwrite`).
- `agear add <owner/repo | git-url | agear>` — Install skill(s) from GitHub/Git (or pass `agear` / `builtin:agear` to install the bundled `agear` companion skill offline for AI agents) and record tracking in `upstreams.json` (`--subpath`, `--name`, `--ref`, `--exclude`, `--no-apply`).
- `agear update [skill-id...]` — Concurrently check or pull upstream updates for tracked skills, protecting locally customized skills unless `--force` is passed (`--check`, `--sync`, `--force`, `--host`).
- `agear upstream [list|import-lock|pin|remove]` — Inspect, import from `~/.agents/.skill-lock.json`, pin merged local customizations (`pin <id> [commit]`), or untrack `upstreams.json` sources.
- `agear remove [skill|extension|project|env] <id>` — Cleanly remove a skill, whole project, project skill, host extension, or env profile from repo, `upstreams.json`, and local hosts / `secrets.env` (alias: `agear rm`, supports `--project <name>`, `--dry-run`, `--force`).
- `agear list [skills|extensions|projects] [query]` — List or filter managed skills, extensions, and project skills (`--host`, `--project`, `--issues`, `-j/--json`, alias: `agear ls`).
- `agear search [skills|extensions|projects] <query>` — Multi-keyword search across ID, description, host, project, and upstream source (`--host`, `--project`, `--issues`, `-j/--json`, alias: `agear find`).
- `agear project [list|add|bind|targets|import|rename|unbind|remove]` — Declare a project from one path (`project add <path>` / `project add .`, `--name`, `--targets`), customize per-project skill subdirectories (`agents`, `claude`, `opencode`, `cursor`, or relative paths), import local project skills, rename or remove projects, and bind `<repo>/projects/<name>/` for bidirectional sync.

### Credentials, Runtime & Configuration

- `agear env [list|add|check|setup|set|unset|remove] [-j]` — Inspect profile readiness (`--skill <id>` supported, returning `retry_prefix` when ready), detect `dangling_skills`, remove stale/unused profiles (`remove`), and securely store local variables via masked TTY input or CI `--stdin`.
- `agear run -p <profile> -- <cmd...>` / `agear run --skill <skill-id> -- <cmd...>` — Execute a command with explicit profile/skill environment injection and transparent stream/signal/exit-code passthrough.
- `agear config [list|get|set] [-j]` — View or configure workspace, host, and skill target settings:

```sh
agear config list
agear config set skillTargets all-detected   # or: agents,claude,opencode,openclaw / +claude / -claude
agear config set hosts omp,pi,codex,opencode # or: auto
agear config set remote <git-url>
agear config set ignoredSkills +scratch-skill   # machine-local ignore list (same as `agear ignore`)
```

### Diagnostics & Maintenance

- `agear doctor [--no-fetch] [-j|--json]` — Run health diagnostics across Node.js runtime, Git/`gh` remote connectivity, detected host CLIs, `skillTargets`, local skills hygiene, bound projects, and `env` credentials with actionable remediation hints.
- `agear self-update [--check] [-j|--json]` (alias: `agear upgrade`) — Check for or install the latest `agear` version (`npm install -g @salveandtango/agear@latest` for npm installs, or `git pull --ff-only` + global reinstall for Git checkouts).

## Environment Overrides

- `AGEAR_REPO` — Override local sync repository path.
- `AGEAR_SKILLS_DIR` — Override default primary skills target directory.
- `AGEAR_SECRETS_FILE` — Override local secrets env file path.

## Tests & License

```sh
npm test
```

Licensed under the [MIT License](LICENSE).
