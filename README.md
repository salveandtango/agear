# agear

[English](README.md) | [简体中文](README.zh-CN.md)

**Git-backed multi-machine sync for AI agent skills, extensions, and project configs.** Keep everything in one Git repo you own, and project it cleanly into Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw.

Requires **Node.js >= 20** and **Git** · zero external runtime dependencies · [Website](https://agear.cc) · [Docs](https://agear.cc/docs) · [中文文档](https://agear.cc/zh/docs)

## Install

```sh
npm install -g @salveandtango/agear
```

Or run it without installing:

```sh
npx @salveandtango/agear --help
npx @salveandtango/agear doctor
```

## When to use Agear

| If you… | Agear helps by… |
| --- | --- |
| Use more than one AI coding agent | Keeping one shared set of skills and extensions, linked into every tool's directory |
| Work across multiple machines | Syncing your setup through your own Git repo with `agear init` + `agear sync` |
| Already keep skills in `~/.agents/skills` or `~/.claude/skills` | Automatically adopting new skills, tracking upstream updates, and protecting local edits |
| Want skills scoped to a project | Binding projects and syncing their skills/files bidirectionally with explicit diffs |
| Use API keys or tokens in skills | Keeping secrets local in a `0600` file, injecting them on demand, and blocking accidental commits |
| Want AI agents to manage skills safely | Shipping a companion skill, versioned `-j` JSON output, and semantic exit codes |

If you only use a single agent on a single machine and keep a handful of static skills, manual symlinks may be enough. Agear is built for people whose agent setup has outgrown one machine or one tool.

## Quick Start

```sh
# 1. First machine: connect your Git repo (owner/repo, HTTPS, SSH, or local bare repo)
agear init <owner/repo | git-url>
agear sync                    # adopt skills already in managed directories
agear project add .           # optional: bind the current project

# 2. Any other machine: clone and apply in one command
agear init <owner/repo | git-url>

# 3. Daily workflow
agear add <github-url | "npx skills add ..." | ./local-skill>
agear status                  # preview adoptions, deletions, and upstream updates
agear sync                    # adopt, confirm, sync, and apply
```

Prefer a visual interface? Run `agear` with no arguments to open the interactive TUI. On a new machine it starts a 2-step guided setup; afterwards it is your live control center. Every mutating action shows a preview (including the full code diff for sync) and waits for one confirmation.

## TUI shortcuts

| Key | What it does |
| --- | --- |
| `↑` / `↓` | Move selection; scroll lists and viewers |
| `←` / `→` / `Tab` | Switch options or tabs (confirm dialogs, browser categories) |
| `Enter` | Select, confirm, or apply the current preview |
| `Esc` | Go back, cancel without side effects, or exit the dashboard |
| `Ctrl+C` | Quit immediately |
| `/` (or start typing) | Live-filter the current list on searchable screens |
| `Backspace` | Delete characters while searching or editing an input |
| `Space` | Toggle or mark items for batch actions (skills, extensions, projects, env profiles) |
| `a` | Mark all visible items |
| `u` | Unmark all marked items |
| `PageUp` / `PageDown` | Scroll long output viewers |
| `1` / `2` / `3` / `e` | In the interactive conflict resolver: keep local (`1`), use remote (`2`), preview keep both (`3`), or edit manually in `$VISUAL` / `$EDITOR` (`e`) |

Each screen's footer always shows the keys available on that screen. In the single sync preview, `Enter` executes the sync and `Esc` cancels it. Inside the interactive conflict resolver, `Esc` backs out without staging or committing, and `Abort` confirmation defaults safely to `Cancel`.

## How it works

1. **One editable Git workspace** (default `~/.local/state/agear/repo`) is the single source of truth: `skills/<id>/` is symlinked into each tool's skill directory, `extensions/<host>/<id>/` holds tool-specific extensions, and `projects/<name>/` holds project-scoped skills and files.
2. **`agear sync`** adopts new skills from managed directories, harvests bound-project edits (bidirectional), runs a secret scan before committing, commits/merges/pushes, and applies locally. Conflicts and local deletions pause with a clear diff—nothing is silently overwritten or resurrected.
3. **`agear resolve`** unifies Git merge conflicts and unmanaged local projection conflicts under one inspect/resolve interface—opening an interactive two-level resolver in a TTY while preserving the strict `-j` JSON and non-interactive CLI contract for scripts and AI agents.
4. **Secrets stay local.** Declare variable names with `agear env add <skill> KEY1 'KEY2?'`; values live only in `~/.config/agear/secrets.env` (`0600`, never committed). Skill scripts read standard environment variables and run via `agear run --skill <skill-id> -- <cmd>`. Per-profile / per-skill `agear run` injection reduces accidental credential exposure surface (logs, crash dumps, unrelated child processes) rather than acting as a privilege isolation sandbox against an agent that can already execute arbitrary shell commands. Before commits, adoption, and conflict resolution, Agear blocks plaintext tokens, `.env` files, private keys, and credential files (`agear:allow-secret` can allowlist verified fixtures).
5. **Built for AI agents too.** Fresh `agear init` installs the bundled `agear` companion skill by default (pass `--no-agear-skill` to opt out, or remove/ignore it anytime without resurrection). Existing repos without it see a non-blocking `agear status` hint pointing to `agear add agear`. Core commands support `-j / --json` (`schema_version: 1`) and semantic exit codes: `0` success, `1` error, `2` action required, `3` secret blocked, `4` not initialized. Non-interactive calls never block on TTY prompts.

### Interactive conflict resolver

In an interactive TTY, hitting conflicts during `agear sync`, running `agear resolve` with no arguments, or entering conflicts from the TUI dashboard opens a **two-level nested conflict resolver**:

- **Conflict list → hunk-by-hunk resolution**: pick a conflicted file to compare each hunk (`│ Local` vs `│ Remote`) with `[1]` keep local, `[2]` use remote (GitHub), `[3]` keep both (shows a merge preview first and warns on same-key or JSON syntax risks), or `[e]` edit manually in `$VISUAL` / `$EDITOR` (validated immediately on save to reject leftover conflict markers and plaintext secrets). Resolved files auto-stage and return to the file list.
- **One-step finish & safe defaults**: once every conflict is ready, optionally run **`Preview merged diff`** and finish in one step with **`Commit merge & push`** (**`Apply projections`** for projection-only conflicts, or **`Commit merge (local only)`** when there is no remote or `--no-push`). Delete/modify conflicts only offer two choices (no `Keep both`), `Esc` returns without staging or committing, and **`Abort`** confirmation defaults safely to **`Cancel`**.
- **Agent & non-interactive contract preserved**: passing `-j` / `--json`, running without a TTY, passing `--dry-run` / `--abort`, or supplying an explicit `<id>` (`agear resolve <id> ...`) bypasses the interactive UI and keeps the Agent JSON protocol unchanged.

### Windows link projection

On Windows, `agear` projects skill folders (and OMP agent-dir extensions) with NTFS **junctions**
(`fs.symlink(..., 'junction')`), so a normal user can run `agear sync` without Administrator rights or
Windows Developer Mode. If junction creation still fails (for example on FAT/exFAT or restricted
directories), agear falls back to a **managed copy** tracked in its local ledger with a warning: copies stay
in sync with the repo, local edits are protected as conflicts instead of being overwritten, and
`agear remove` / `apply --prune` still clean them up. Managed copies are a transient fallback: when
`agear apply` finds unmodified copies and junction creation works again (for example after moving the
workspace to NTFS or enabling Developer Mode), it upgrades them back to junctions automatically; locally
modified copies are never touched. `agear status` / `agear doctor` show how many items are managed copies.
macOS and Linux continue to use regular symlinks.

Full guides: [For Humans & AI Agents](https://agear.cc/docs) · [中文文档](https://agear.cc/zh/docs)

## Commands

| Command | Purpose |
| --- | --- |
| `agear` / `agear tui` | Open the interactive TUI dashboard |
| `agear init [owner/repo \| git-url] [--no-agear-skill]` | Initialize or clone the sync repo, detect AI tools, and install the built-in `agear` skill on fresh init |
| `agear status [-j]` | Preview Git state, pending adoptions, deletions, bindings, and upstream updates |
| `agear diff [filter]` | Show unified diffs for workspace and bound-project changes |
| `agear sync` | Adopt, harvest, secret-scan, commit, merge, push, and apply |
| `agear apply [--dry-run]` | Re-link repo skills, extensions, and projects onto this machine |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | Open the interactive conflict resolver (no args in TTY), or inspect/resolve a specific conflict non-interactively / with `-j` |
| `agear add <url \| owner/repo \| path \| agear>` | Add skills from Git, pasted `npx skills add ...` commands, or local folders; install the companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | Check or pull upstream updates; local edits are protected unless `--force` |
| `agear list [skills\|extensions\|projects] [query]` | List or filter managed items (also `search` / `find`) |
| `agear remove [skill\|extension\|project\|env] <id>` | Cleanly remove an item from the repo, upstreams, hosts, or `secrets.env` |
| `agear import skills\|extension ...` | Advanced: copy local skills or host extensions into the repo |
| `agear project [list\|add\|bind\|targets\|import\|rename\|unbind\|remove]` | Manage bound projects and per-project skill directories |
| `agear ignore <id \| project/<name>/<id>>` | Keep a skill machine-local forever (`ignore --list`, `unignore`) |
| `agear upstream [list\|import-lock\|pin\|remove]` | Inspect or manage tracked upstream sources |
| `agear env [list\|add\|check\|setup\|set\|unset\|remove]` | Declare, check, and store local secret variables |
| `agear run -p <profile> -- <cmd>` | Run a command with scoped environment injection |
| `agear config [list\|get\|set]` | Configure tool targets, hosts, remote, and ignored skills |
| `agear path` | Print the sync workspace directory path |
| `agear doctor [--no-fetch]` | Diagnose Node.js, Git/`gh`, targets, projects, and credentials |
| `agear self-update [--check]` | Check for or install the latest CLI (alias: `agear upgrade`) |
| `agear onboard` | Re-run the 2-step setup wizard (alias: `agear setup`) |

Run `agear <command> --help` for flags and examples.

`agear sync` intentionally has no `--dry-run`: it always adopts, commits, fetches/merges, pushes, and applies for real. Passing `agear sync --dry-run` exits with status 1 and guidance. Use `agear status --no-fetch` (or the TUI sync preview) to inspect pending changes, or `agear apply --dry-run` for a read-only projection preview. Unknown or unsupported flags for any command are rejected with an error instead of being silently ignored.

**Automatic update checks:** When installed from npm and running in an interactive terminal, `agear` checks npm in the background at most once every 24 hours (cached in `~/.local/state/agear/update-check.json`) without blocking startup and shows a one-line notice on `stderr` (or in the TUI header) when a newer version is available. Checks are skipped automatically in non-TTY/piped execution, CI (`CI=1`/`true`), `-j`/`--json`, `run`, `path`, `self-update`, `--help`/`--version`, and local Git checkouts. Set `AGEAR_NO_UPDATE_CHECK=1` to opt out explicitly.

## Supported tools

Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw, plus custom paths. Choose your tools once with `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw` and Agear derives global skill directories, project subdirectories, and extension hosts automatically.

## Links

- Website: [agear.cc](https://agear.cc) · [中文](https://agear.cc/zh/)
- Docs: [English](https://agear.cc/docs) · [中文](https://agear.cc/zh/docs)
- Issues: [github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- [MIT License](LICENSE)
