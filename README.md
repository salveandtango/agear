# agear

[English](README.md) | [简体中文](README.zh-CN.md)

**Git-backed multi-machine sync for AI agent skills, extensions, and project configs.** Keep everything in one Git repo you own and project it into Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw.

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

| If you… | What Agear does |
| --- | --- |
| Use more than one AI coding agent | Links one shared set of skills and extensions into each tool's directory |
| Work across multiple machines | Syncs your setup through your own Git repo with `agear init` + `agear sync` |
| Already keep skills in `~/.agents/skills` or `~/.claude/skills` | Adopts new skills on sync, tracks upstream updates, and protects local edits |
| Want skills scoped to a project | Binds projects and syncs their skills/files bidirectionally with explicit diffs |
| Use API keys or tokens in skills | Keeps secrets local in a `0600` file, injects them on demand, and blocks accidental commits |
| Want AI agents to manage skills safely | Ships a companion skill, versioned `-j` JSON output, and semantic exit codes |

If you use one agent on one machine with a handful of static skills, manual symlinks may be enough. Agear is for setups that have outgrown one machine or one tool.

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

Run `agear` with no arguments to open the interactive TUI. On a new machine, it starts a 2-step guided setup; after that, it opens the dashboard. Each mutating action shows a preview (including the full code diff for sync) and waits for one confirmation.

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

The footer shows the keys available on the current screen. In the sync preview, `Enter` runs the sync and `Esc` cancels it. In the interactive conflict resolver, `Esc` exits without staging or committing, and the `Abort` confirmation defaults to `Cancel`.

## How it works

1. **One editable Git workspace** (default `~/.local/state/agear/repo`) is your source of truth: Agear symlinks `skills/<id>/` into each tool's skill directory, stores tool-specific extensions in `extensions/<host>/<id>/`, and keeps project-scoped skills and files in `projects/<name>/`.
2. **`agear sync`** adopts new skills from managed directories, harvests bound-project edits bidirectionally, scans for secrets before committing, then commits, merges, pushes, and applies locally. On conflicts or local deletions, Agear pauses and shows a diff instead of overwriting or restoring files without confirmation.
3. **`agear resolve`** handles both Git merge conflicts and unmanaged local projection conflicts through one interface. In a TTY, it opens an interactive two-level resolver; for scripts and AI agents, it keeps the strict `-j` JSON output and non-interactive CLI contract.
4. **Secrets stay local.** Declare variable names with `agear env add <skill> KEY1 'KEY2?'`; values live only in `~/.config/agear/secrets.env` (`0600`, never committed). Skill scripts read standard environment variables and run via `agear run --skill <skill-id> -- <cmd>`. Per-profile and per-skill injection with `agear run` limits accidental credential exposure (logs, crash dumps, unrelated child processes), but it is not a privilege isolation sandbox against an agent that can already run arbitrary shell commands. Before commits, adoption, and conflict resolution, Agear blocks plaintext tokens, `.env` files, private keys, and credential files (mark verified fixtures with `agear:allow-secret` to allowlist them).
5. **Built for AI agents too.** A fresh `agear init` installs the bundled `agear` companion skill by default (pass `--no-agear-skill` to opt out, or remove or ignore it anytime; Agear will not restore it). On existing repos without it, `agear status` prints a non-blocking hint to run `agear add agear`. Core commands support `-j / --json` (`schema_version: 1`) and semantic exit codes: `0` success, `1` error, `2` action required, `3` secret blocked, `4` not initialized. Non-interactive calls never block on TTY prompts.

### Interactive conflict resolver

In an interactive TTY, hitting conflicts during `agear sync`, running `agear resolve` with no arguments, or opening conflicts from the TUI dashboard launches a **two-level conflict resolver**:

- **Conflict list → hunk-by-hunk resolution**: pick a conflicted file to compare each hunk (`│ Local` vs `│ Remote`) using `[1]` keep local, `[2]` use remote (GitHub), `[3]` keep both (shows a merge preview first and warns about same-key or JSON syntax risks), or `[e]` edit in `$VISUAL` / `$EDITOR` (validated on save to reject leftover conflict markers and plaintext secrets). Once you resolve every hunk in a file, Agear stages it and returns to the file list.
- **One-step finish & safe defaults**: once all conflicts are resolved, you can run **`Preview merged diff`** and finish in one step with **`Commit merge & push`** (**`Apply projections`** for projection-only conflicts, or **`Commit merge (local only)`** when there is no remote or you pass `--no-push`). Delete/modify conflicts offer only two choices (no `Keep both`), `Esc` returns without staging or committing, and the **`Abort`** confirmation defaults to **`Cancel`**.
- **Agent & non-interactive contract**: passing `-j` / `--json` or `--dry-run` / `--abort`, running without a TTY, or specifying an explicit `<id>` (`agear resolve <id> ...`) bypasses the interactive UI and keeps the Agent JSON protocol unchanged.

### Windows link projection

On Windows, `agear` projects skill folders (and OMP agent-dir extensions) with NTFS **junctions** (`fs.symlink(..., 'junction')`), so you can run `agear sync` without Administrator rights or Windows Developer Mode. If junction creation still fails (for example, on FAT/exFAT or restricted directories), `agear` prints a warning and falls back to a **managed copy** tracked in its local ledger. It keeps those copies in sync with the repo, protects local edits as conflicts instead of overwriting them, and cleans them up on `agear remove` or `apply --prune`. Managed copies are a temporary fallback: when `agear apply` finds unmodified copies and junction creation works again (for example, after moving the workspace to NTFS or enabling Developer Mode), it upgrades them back to junctions and leaves locally modified copies untouched. `agear status` and `agear doctor` report how many items are managed copies. macOS and Linux continue to use regular symlinks.

Full guides: [For Humans & AI Agents](https://agear.cc/docs) · [中文文档](https://agear.cc/zh/docs)

## Commands

| Command | Purpose |
| --- | --- |
| `agear` / `agear tui` | Open the interactive TUI dashboard |
| `agear init [owner/repo \| git-url] [--no-agear-skill]` | Initialize or clone the sync repo, detect AI tools, and install the built-in `agear` skill on fresh init |
| `agear status [-j]` | Preview Git state, pending adoptions, deletions, bindings, and upstream updates |
| `agear diff [filter]` | Show unified diffs for workspace and bound-project changes |
| `agear sync` | Adopt, harvest, scan for secrets, commit, merge, push, and apply |
| `agear apply [--dry-run]` | Re-link repo skills, extensions, and projects onto this machine |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | Open the interactive conflict resolver (no args in TTY), or inspect/resolve a specific conflict non-interactively / with `-j` |
| `agear add <url \| owner/repo \| path \| agear>` | Add skills from Git, pasted `npx skills add ...` commands, or local folders; install the companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | Check or pull upstream updates; protects local edits unless you pass `--force` |
| `agear list [skills\|extensions\|projects] [query]` | List or filter managed items (also `search` / `find`) |
| `agear remove [skill\|extension\|project\|env] <id>` | Remove an item from the repo, upstreams, hosts, or `secrets.env` |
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

`agear sync` has no `--dry-run` by design: it adopts, commits, fetches/merges, pushes, and applies changes. Running `agear sync --dry-run` exits with status 1 and prints guidance. Use `agear status --no-fetch` (or the TUI sync preview) to inspect pending changes, or `agear apply --dry-run` for a read-only projection preview. Commands reject unknown or unsupported flags with an error instead of ignoring them.

**Automatic update checks:** When installed from npm and run in an interactive terminal, `agear` checks npm in the background at most once every 24 hours (cached in `~/.local/state/agear/update-check.json`) without blocking startup. If a newer version is available, it prints a one-line notice on `stderr` (or in the TUI header). `agear` skips these checks in non-TTY/piped execution, CI (`CI=1`/`true`), `-j`/`--json`, `run`, `path`, `self-update`, `--help`/`--version`, and local Git checkouts. Set `AGEAR_NO_UPDATE_CHECK=1` to opt out.

## Supported tools

Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw, plus custom paths. Choose your tools once with `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw`, and Agear derives global skill directories, project subdirectories, and extension hosts.

## Links

- Website: [agear.cc](https://agear.cc) · [中文](https://agear.cc/zh/)
- Docs: [English](https://agear.cc/docs) · [中文](https://agear.cc/zh/docs)
- Issues: [github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- [MIT License](LICENSE)
