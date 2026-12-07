# agent-sync v2

**Git-backed multi-machine sync and declarative host projector for Agent Skills & Extensions** (OMP, Pi, DSH-TUI, Codex, OpenCode).

## Installation

Requires **Node.js >= 24** and **git** (zero external npm dependencies).

### One-line install & upgrade (recommended)

```sh
gh api repos/progressive-2026/agent-sync/contents/install.sh -H "Accept: application/vnd.github.raw" | sh
```

The installer checks Node.js >= 24 and git, clones/updates the CLI into `~/.local/share/agent-sync-cli`, installs `agent-sync` globally, verifies your `PATH`, and prints onboarding next steps. Re-run the same command anytime to upgrade.

### Manual install (SSH)

```sh
npm install -g git+ssh://git@github.com/progressive-2026/agent-sync.git
```

## Core Model

1. **One editable Git workspace** (`~/.local/state/agent-sync/repo` by default) is the single source of truth:
   - `skills/<id>/` — shared Skills projected as symlinks into `~/.agents/skills/<id>`.
   - `extensions/<host>/<id>/` — host-specific Extensions (`omp`, `pi`, `dsh-tui`, `codex`).
2. **`agent-sync sync`** handles multi-machine Git sync:
   - Scans local changes for accidental secrets/credentials before committing (skipping binary files, reporting `file:line [rule]`, supporting `agent-sync:allow-secret`).
   - Commits local edits, fetches, and merges (`diff3` auto-merge for non-overlapping edits).
   - On overlapping text conflicts, automatically invokes your configured local CLI Agent (`omp`, `pi`, `codex`, or a custom command) in read-only/no-tools mode, displays a unified diff, and writes back only after your `y/N` confirmation.
   - Pushes to remote and runs `apply`.
3. **`agent-sync apply`** is an idempotent declarative projector:
   - Links `skills/*` into `~/.agents/skills/` without overwriting unmanaged directories (pass `--migrate-legacy` to switch v1 cloud symlinks).
   - Registers/updates/uninstalls `extensions/<host>/*` on hosts detected on `PATH`:
     - **OMP**: `omp plugin link --json [--force]` / `uninstall`
     - **Pi**: `pi install --no-approve` / `remove`
     - **DSH-TUI**: `dsh plugin --profile dsh-tui add --offline --ignore-scripts --ignore-pnpmfile link:<path>` / `remove`
     - **Codex**: maintains local `marketplace.json` and refreshes `$CODEX_HOME/plugins/cache` whenever the directory tree hash changes.

## Quick Start

Requires **Node.js >= 24** and **git**.

```sh
# 1. On your first machine (e.g. connect to a private GitHub / Gitea / Forgejo / SSH bare repo)
agent-sync init <your-git-repo-url>
agent-sync import skills --link
agent-sync sync

# 2. On any other machine
agent-sync init <your-git-repo-url>
agent-sync apply --adopt --migrate-legacy

# 3. Daily workflow (edit skills or extensions directly, then sync)
agent-sync status
agent-sync sync
```

## Upstream GitHub Skills

Track and pull updates when original GitHub skill authors release new versions:

```sh
# Import existing GitHub sources from ~/.agents/.skill-lock.json into upstreams.json
agent-sync upstream import-lock

# Or add a new GitHub skill directly (supports --subpath, --name, --ref, --exclude)
agent-sync add alchaincyf/darwin-skill --exclude assets,_archive

# Check which tracked skills have newer upstream commits
agent-sync update --check

# Pull latest updates (and optionally commit + push to all your machines with --sync)
agent-sync update --sync
```

## Configuration

```sh
./bin/agent-sync.mjs config
./bin/agent-sync.mjs config set ai.provider omp   # auto | omp | pi | codex
./bin/agent-sync.mjs config set ai.model opus     # optional model override
./bin/agent-sync.mjs config set hosts omp,pi,codex
./bin/agent-sync.mjs config set remote <git-url>
```

## Tests

```sh
npm test          # Run v2 unit, host projector, and 2-machine E2E sync + AI merge tests
```
