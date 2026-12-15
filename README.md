# agear

**Git-backed multi-machine sync and declarative host projector for Agent Skills & Extensions** (OMP, Pi, DSH-TUI, Codex, OpenCode).

## Quick Start

Requires **Node.js >= 24** and **git** (zero external npm dependencies).

### Install globally from npm

```sh
npm install -g agear
```

This installs `agear` (and keeps `agent-sync` as a compatibility alias).

### Or run directly with `npx`

```sh
npx agear --help
npx agear doctor
```

### Initialize and sync across machines

```sh
# 1. On your first machine (connect to your own GitHub / Gitea / Forgejo / SSH / local bare repo)
agear init <your-git-repo-url>
agear import skills --link
agear sync

# 2. On any other machine
agear init <your-git-repo-url>
agear apply --adopt --migrate-legacy

# 3. Daily workflow
agear status
agear diff
agear sync
```

## Core Model

1. **One editable Git workspace** (`~/.local/state/agear/repo` by default; existing `~/.local/state/agent-sync/repo` and `~/.config/agent-sync` directories are automatically detected and reused) acts as your single source of truth:
   - `skills/<id>/` — shared Skills projected as symlinks into configured `skillTargets` (`~/.agents/skills/<id>` by default, plus optional `claude`, `opencode`, `openclaw` targets or custom directories).
   - `extensions/<host>/<id>/` — host-specific Extensions for `omp`, `pi`, `dsh-tui`, `codex`, and `opencode`.
   - `projects/<name>/` — project-scoped skills, OMP extensions, and root files projected as in-workspace copies into bound local repositories.
2. **`agear sync`** handles bidirectional multi-machine Git sync:
   - Harvests safe, one-sided local edits from bound project directories back into `<repo>/projects/<name>/`.
   - Scans changed files for accidental secrets/credentials before committing (skipping binary files, reporting `file:line [rule]`, supporting inline `agear:allow-secret`, legacy `agent-sync:allow-secret`, and `<repo>/sync.json` `allowSecrets`).
   - Commits local edits, fetches, and merges (`diff3` auto-merge for non-overlapping edits).
   - On overlapping text conflicts, displays a unified diff and lets you choose `[Enter/a]` AI auto-merge (`omp`, `pi`, `codex`, `claude`, or a custom command in read-only mode), `[o]` keep local, `[t]` take remote, or `[s]` skip.
   - Pushes to remote and runs `agear apply`.
3. **`agear apply`** is an idempotent declarative projector:
   - Links `skills/*` into configured `skillTargets` without overwriting unmanaged directories (pass `--adopt` to link identical directories or `--migrate-legacy` to migrate v1 symlinks).
   - Registers, refreshes, and prunes `extensions/<host>/*` for hosts detected on `PATH` (`omp`, `pi`, `dsh-tui`, `codex`, `opencode`).
   - Materializes `projects/<name>/*` cleanly into bound project checkouts without clobbering locally modified files.

## Commands

### Setup & Sync

- `agear init [remote-url]` — Initialize a new sync workspace or clone an existing one (`--path <dir>`, `--branch <name>`).
- `agear status` — Show Git sync state, host projections, bound projects, and local skills hygiene (`--no-fetch`, `--host <host>`).
- `agear diff [filter]` — Show colored unified diffs for uncommitted workspace changes and bound-project local edits/conflicts.
- `agear path` — Print the raw sync workspace directory path for shell substitution (e.g. `cd "$(agear path)"`).
- `agear sync` — Harvest bound-project edits, scan secrets, commit, pull/merge, push, and apply (`-m`, `--no-push`, `--no-apply`, `--adopt`, `--migrate-legacy`, `--no-prune`, `--host`, `--ai`, `--model`, `--continue`, `--abort`).
- `agear apply` — Project repo skills, extensions, and bound-project assets onto this machine (`--dry-run`, `--host`, `--adopt`, `--migrate-legacy`, `--no-prune`).

### Skills, Extensions & Projects

- `agear import skills [source-dir]` — Copy local skills (default `~/.agents/skills`) into `<repo>/skills/` (`--overwrite`, `--link`).
- `agear import extension <host> <source-dir>` — Copy a local host extension (`omp|pi|dsh-tui|codex|opencode`) into `<repo>/extensions/<host>/` (`--overwrite`).
- `agear add <owner/repo | git-url>` — Install skill(s) from GitHub/Git and record upstream tracking in `upstreams.json` (`--subpath`, `--name`, `--ref`, `--exclude`, `--no-apply`).
- `agear update [skill-id...]` — Concurrently check or pull upstream updates for tracked skills (`--check`, `--sync`, `--host`).
- `agear upstream [list|import-lock|remove]` — Inspect, import from `~/.agents/.skill-lock.json`, or untrack `upstreams.json` sources.
- `agear remove [skill|extension] <id>` — Cleanly remove a skill or extension from repo, `upstreams.json`, and local hosts (alias: `agear rm`, supports `--dry-run`).
- `agear list [skills|extensions] [query]` — List or filter managed skills & extensions (`--host`, `--issues`, `--json`, alias: `agear ls`).
- `agear project [list|bind|unbind]` — Bind `<repo>/projects/<name>/` to a local project directory for bidirectional sync.

### Credentials & Configuration

- `agear env [list|check|setup|set|unset]` — Manage local-only variables declared in `env-profiles.json`; values live in `~/.config/agear/secrets.env` (mode `0600`) and are never committed to Git.
- `agear config [list|get|set]` — View or configure workspace, host, skill target, and AI merge settings:

```sh
agear config list
agear config set skillTargets all-detected   # or: agents,claude,opencode,openclaw / +claude / -claude
agear config set hosts omp,pi,codex,opencode # or: auto
agear config set ai.provider auto            # auto | omp | pi | codex | claude
agear config set ai.model opus               # optional model override (or "default")
agear config set remote <git-url>
```

### Diagnostics & Maintenance

- `agear doctor [--no-fetch] [--json]` — Run health diagnostics across Node.js runtime, Git/`gh` remote connectivity, detected host CLIs, `skillTargets`, local skills hygiene, bound projects, and `env` credentials with actionable remediation hints.
- `agear self-update [--check] [--json]` — Check for or install the latest `agear` version (`npm install -g agear@latest` for npm installs, or `git pull --ff-only` + global reinstall for Git checkouts).

## Environment Overrides

- `AGEAR_REPO` — Override local sync repository path.
- `AGEAR_SKILLS_DIR` — Override default primary skills target directory.
- `AGEAR_SECRETS_FILE` — Override local secrets env file path.

Legacy `AGENT_SYNC_*` variables remain supported as fallbacks when `AGEAR_*` variables are unset.

## Tests & License

```sh
npm test
```

Licensed under the [MIT License](LICENSE).
