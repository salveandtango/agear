# agear

**Git-backed multi-machine sync and declarative host projector for Agent Skills & Extensions** (OMP, Pi, DSH-TUI, Codex, OpenCode).

## Installation

Requires **Node.js >= 24** and **git** (zero external npm dependencies).

### One-line install & upgrade (recommended)

```sh
gh api repos/progressive-2026/agent-sync/contents/install.sh -H "Accept: application/vnd.github.raw" | sh
```

The installer checks Node.js >= 24 and git, clones/updates the CLI into `~/.local/share/agear-cli`, installs `agear` globally (with `agent-sync` kept as a compatibility alias), verifies your `PATH`, and prints onboarding next steps. Re-run the same command anytime to upgrade.

### Manual install (SSH)

```sh
npm install -g git+ssh://git@github.com/progressive-2026/agent-sync.git
```

## Core Model

1. **One editable Git workspace** (`~/.local/state/agear/repo` by default; existing `~/.local/state/agent-sync/repo` and `~/.config/agent-sync` directories are automatically detected and reused) is the single source of truth:
   - `skills/<id>/` — shared Skills projected as symlinks into `~/.agents/skills/<id>`.
   - `extensions/<host>/<id>/` — host-specific Extensions (`omp`, `pi`, `dsh-tui`, `codex`, `opencode`).
2. **`agear sync`** handles multi-machine Git sync:
   - Scans local changes for accidental secrets/credentials before committing (skipping binary files, reporting `file:line [rule]`, supporting inline `agear:allow-secret`, legacy `agent-sync:allow-secret`, and `sync.json` `allowSecrets`).
   - Commits local edits, fetches, and merges (`diff3` auto-merge for non-overlapping edits).
   - On overlapping text conflicts, displays a unified diff and lets you choose `[Enter/a]` AI auto-merge (`omp`, `pi`, `codex`, `claude`, or a custom command in read-only/no-tools mode), `[o]` keep local, `[t]` take remote, or `[s]` skip.
   - Pushes to remote and runs `apply`.
3. **`agear apply`** is an idempotent declarative projector:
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
agear init <your-git-repo-url>
agear import skills --link
agear sync

# 2. On any other machine
agear init <your-git-repo-url>
agear apply --adopt --migrate-legacy

# 3. Daily workflow (edit skills or extensions directly, then sync)
agear status
agear sync
```

## Upstream GitHub Skills

Track and pull updates when original GitHub skill authors release new versions:

```sh
# Import existing GitHub sources from ~/.agents/.skill-lock.json into upstreams.json
agear upstream import-lock

# Or add a new GitHub skill directly (supports --subpath, --name, --ref, --exclude)
agear add alchaincyf/darwin-skill --exclude assets,_archive

# Check which tracked skills have newer upstream commits
agear update --check

# Pull latest updates (and optionally commit + push to all your machines with --sync)
agear update --sync
```

## Configuration

```sh
./bin/agear.mjs config
./bin/agear.mjs config set ai.provider omp   # auto | omp | pi | codex | claude
./bin/agear.mjs config set ai.model opus     # optional model override
./bin/agear.mjs config set hosts omp,pi,codex
./bin/agear.mjs config set remote <git-url>
```

Environment overrides: `AGEAR_REPO`, `AGEAR_SKILLS_DIR`, `AGEAR_SECRETS_FILE` (legacy `AGENT_SYNC_*` variables also remain supported as fallbacks).

## Tests

```sh
npm test          # Run unit, host projector, and 2-machine E2E sync + AI merge tests
```
