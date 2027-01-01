# agear

[English](README.md) | [简体中文](README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/@salveandtango/agear)](https://www.npmjs.com/package/@salveandtango/agear) [![CI](https://github.com/salveandtango/agear/actions/workflows/ci.yml/badge.svg)](https://github.com/salveandtango/agear/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Switching machines shouldn't mean rebuilding your AI coding setup by hand.** Agear keeps your Claude Code, Codex, and Cursor skills and project configs in a Git repo you own and restores them in one command. Real credentials stay local (`0600`, never committed), and plaintext keys or `.env` files are blocked before they reach Git.

Git-backed sync for AI agent skills, extensions, and project configs — one repository, projected into each agent's skill, extension, and project directories.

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

Upgrade an existing install anytime with `agear upgrade` (alias: `agear self-update`).

<p align="center">
  <img src="https://agear.cc/media/readme-tui-demo.gif" alt="Agear CLI demo: sync across 8 tools, interactive TUI conflict resolution, and pre-commit secret guard" width="920" />
</p>

## Why not GNU Stow / chezmoi / manual symlinks?

GNU Stow, chezmoi, and hand-written symlinks are solid tools for keeping ordinary dotfiles and shell config in sync across machines. If that is all you need, they are lighter choices and you should keep using them. Agear targets a narrower, busier case: several AI coding agents, project-scoped skills, upstream skill updates, and credentials that must stay off Git.

| Need | Stow / chezmoi / manual symlinks | Agear |
| --- | --- | --- |
| Ordinary dotfiles | Purpose-built and often simpler | Not a general dotfiles manager |
| Multiple agents and projects | You define every link or template yourself | Knows Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, OpenClaw, Cline, GitHub Copilot, Roo Code, and CodeBuddy directories plus bound projects, and projects skills, extensions, and project files into them |
| Upstream skill updates | Managed by your own Git workflow | Tracks upstream commits; locally edited skills are skipped with `UPSTREAM_LOCAL_MODIFIED` (exit 2) instead of being overwritten. Choose `agear update --force` or `agear upstream pin` |
| Windows without admin | You pick the link strategy; native symlinks can require Developer Mode or admin | Projects skill folders with NTFS junctions; when linking is unavailable it falls back to a tracked managed copy and upgrades it back when possible |
| Local-only credentials | Handled separately with env files, templates, or a secret manager | Declares env keys with `agear env add`, stores values in `~/.config/agear/secrets.env` (`0600`), injects them per skill with `agear run --skill`, and blocks plaintext secrets before commit with `SECRET_DETECTED` (exit 3) |
| Conflict handling | Git plus your editor or scripts | Interactive TUI hunk-by-hunk resolver (keep local, use remote, keep both, edit) plus a versioned `-j / --json` protocol (`schema_version: 1`) and semantic exit codes for agents |

If you use one tool on one machine with a handful of hand-written static links, Stow or manual symlinks are plenty. Agear is for setups that have outgrown one machine or one tool.

## When to use Agear

| If you… | What Agear does |
| --- | --- |
| Use more than one AI coding agent | Links one shared set of skills and extensions into each tool's directory |
| Work across multiple machines | Syncs your setup through your own Git repo with `agear init` + `agear sync` |
| Already keep skills in `~/.agents/skills` or `~/.claude/skills` | Adopts new skills on sync, tracks upstream updates, and protects local edits |
| Want skills scoped to a project | Binds projects and syncs their skills/files bidirectionally with explicit diffs |
| Use API keys or tokens in skills | Keeps secrets local in a `0600` file, injects them on demand, and blocks accidental commits |
| Want AI agents to manage skills safely | Ships a companion skill, versioned `-j` JSON output, and semantic exit codes |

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
| `a` | In conflict or blocked-secret screens: ask your local AI CLI to assist merging a conflicted file or refactoring a blocked secret (explicit confirm first; see below). In Skills browser: add a skill in normal mode, or mark all visible items once `Space` enters selection mode |

The footer shows the keys available on the current screen. In the sync preview, `Enter` runs the sync and `Esc` cancels it. In the interactive conflict resolver, `Esc` exits without staging or committing, and the `Abort` confirmation defaults to `Cancel`.

**v0.3.0 TUI.** The dashboard now opens on a zero-write health-check first screen when the machine is not yet initialized (it runs `doctor` without touching disk), then a compact `80×24` home. The Skills armory adds single-key actions: `a` add a skill (normal mode; mark all in `Space` selection mode), `e` edit in `$EDITOR`, `o` open, `m` move between global and projects (`u` unmarks all). New MCP board and Settings screens manage `mcp/*.json` templates and local config (including `preferredCli`) without leaving the TUI.

## How it works

1. **One editable Git workspace** (default `~/.local/state/agear/repo`) is your source of truth: Agear symlinks `skills/<id>/` into each tool's skill directory, stores tool-specific extensions in `extensions/<host>/<id>/`, and keeps project-scoped skills and files in `projects/<name>/`.
2. **`agear sync`** adopts new skills from managed directories, harvests bound-project edits bidirectionally, scans for secrets before committing, then commits, merges, pushes, and applies locally. On conflicts or local deletions, Agear pauses and shows a diff instead of overwriting or restoring files without confirmation.
3. **`agear resolve`** handles both Git merge conflicts and unmanaged local projection conflicts through one interface. In a TTY, it opens an interactive two-level resolver; for scripts and AI agents, it keeps the strict `-j` JSON output and non-interactive CLI contract.
4. **Secrets stay local.** Declare variable names with `agear env add <skill> KEY1 'KEY2?'`; values live only in `~/.config/agear/secrets.env` (`0600`, never committed). Skill scripts read standard environment variables and run via `agear run --skill <skill-id> -- <cmd>`. Per-profile and per-skill injection with `agear run` limits accidental credential exposure (logs, crash dumps, unrelated child processes), but it is not a privilege isolation sandbox against an agent that can already run arbitrary shell commands. Before commits, adoption, and conflict resolution, Agear blocks plaintext tokens, `.env` files, private keys, and credential files (mark verified fixtures with `agear:allow-secret` to allowlist them).
5. **Built for AI agents too.** A fresh `agear init` installs the bundled `agear` companion skill by default (pass `--no-agear-skill` to opt out, or remove or ignore it anytime; Agear will not restore it). On existing repos without it, `agear status` prints a non-blocking hint to run `agear add agear`. Core commands support `-j / --json` (`schema_version: 1`) and semantic exit codes: `0` success, `1` error, `2` action required, `3` secret blocked, `4` not initialized. Non-interactive calls never block on TTY prompts.
6. **Clean offboarding.** To stop syncing one skill without deleting your local copy, run `agear remove <id> --keep-local` (or `agear remove project <proj>/<id> --keep-local`); Agear restores real folders first, removes the skill from the repo, and adds it to local `ignoredSkills`. To detach an entire machine, run `agear eject --restore-copies` (alias: `agear unlink`) to convert managed symlinks/junctions back to standalone folders and clear `v2-applied.json` while keeping your Git sync repository untouched.

### Interactive conflict resolver

In an interactive TTY, hitting conflicts during `agear sync`, running `agear resolve` with no arguments, or opening conflicts from the TUI dashboard launches a **two-level conflict resolver**:

- **Conflict list → hunk-by-hunk resolution**: pick a conflicted file to compare each hunk (`│ Local` vs `│ Remote`) using `[1]` keep local, `[2]` use remote (GitHub), `[3]` keep both (shows a merge preview first and warns about same-key or JSON syntax risks), or `[e]` edit in `$VISUAL` / `$EDITOR` (validated on save to reject leftover conflict markers and plaintext secrets). Once you resolve every hunk in a file, Agear stages it and returns to the file list.
- **One-step finish & safe defaults**: once all conflicts are resolved, you can run **`Preview merged diff`** and finish in one step with **`Commit merge & push`** (**`Apply projections`** for projection-only conflicts, or **`Commit merge (local only)`** when there is no remote or you pass `--no-push`). Delete/modify conflicts offer only two choices (no `Keep both`), `Esc` returns without staging or committing, and the **`Abort`** confirmation defaults to **`Cancel`**.
- **Agent & non-interactive contract**: passing `-j` / `--json` or `--dry-run` / `--abort`, running without a TTY, or specifying an explicit `<id>` (`agear resolve <id> ...`) bypasses the interactive UI and keeps the Agent JSON protocol unchanged.
- **Local AI CLI assist (`[a]`)**: from the conflict list or a blocked-secret screen, `[a]` asks your local AI CLI (Claude, Codex, Gemini, OpenCode, or Pi — pick with `agear config set preferredCli`) to merge the conflicted file or refactor the secret. It always confirms explicitly first, and the result must pass three deterministic checks before Agear accepts it: zero leftover conflict markers, a valid `SKILL.md` frontmatter (for skill files), and zero secret findings.

### Zero-egress secret refactoring (v0.3.0)

When `agear sync` blocks a plaintext secret (`SECRET_DETECTED`, exit `3`), the TUI offers `[a]` to refactor it with your local AI CLI **without the real value ever leaving the machine**: Node replaces each detected secret with a `<SECRET_PLACEHOLDER_N>` token in local memory and sends only the redacted prompt so the CLI rewrites hardcoded literals into env-var references. Real secret values are written only to the local `0600` `~/.config/agear/secrets.env` and `env-profiles.json` — never back into the synced skill file. PEM private keys are intercepted and routed to manual handling instead of being sent to the CLI.

### Windows link projection

On Windows, `agear` projects skill folders (and OMP agent-dir extensions) with NTFS **junctions** (`fs.symlink(..., 'junction')`), so you can run `agear sync` without Administrator rights or Windows Developer Mode. If junction creation still fails (for example, on FAT/exFAT or restricted directories), `agear` prints a warning and falls back to a **managed copy** tracked in its local ledger. It keeps those copies in sync with the repo, protects local edits as conflicts instead of overwriting them, and cleans them up on `agear remove` or `apply --prune`. Managed copies are a temporary fallback: when `agear apply` finds unmodified copies and junction creation works again (for example, after moving the workspace to NTFS or enabling Developer Mode), it upgrades them back to junctions and leaves locally modified copies untouched. `agear status` and `agear doctor` report how many items are managed copies. macOS and Linux continue to use regular symlinks.

Full guides: [For Humans & AI Agents](https://agear.cc/docs) · [中文文档](https://agear.cc/zh/docs)

## Commands

| Command | Purpose |
| --- | --- |
| `agear` / `agear tui` | Open the interactive TUI dashboard |
| `agear init [owner/repo \| git-url] [--read-only] [--no-agear-skill]` | Initialize or clone the sync repo, detect AI tools, optionally save `read-only` mode, and install the built-in `agear` skill on fresh init |
| `agear status [-j]` | Preview Git state, sync mode (`read-only`), pending adoptions, deletions, bindings, duplicate workspace skills, and upstream updates |
| `agear diff [filter]` | Show unified diffs for workspace and bound-project changes |
| `agear sync [--pull-only]` | Adopt, harvest, scan for secrets, commit, merge, push, and apply (or one-shot pull + apply only with `--pull-only`) |
| `agear apply [--dry-run]` | Re-link repo skills, extensions, and projects onto this machine |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | Open the interactive conflict resolver (no args in TTY), or inspect/resolve a specific conflict non-interactively / with `-j` |
| `agear add <url \| owner/repo \| path \| agear>` | Add skills from Git, pasted `npx skills add ...` commands, or local folders; install the companion skill |
| `agear update [--check \| --sync \| --force] [id...]` | Check or pull upstream updates; protects local edits unless you pass `--force` |
| `agear list [skills\|extensions\|projects] [query]` | List or filter managed items (also `agear search` / `agear find`) |
| `agear remove [skill\|extension\|project\|env] <id> [--keep-local]` | Remove an item from the repo, upstreams, hosts, or `secrets.env`; `--keep-local` keeps standalone local skill folders and adds them to `ignoredSkills` (alias: `agear rm`) |
| `agear eject [--restore-copies] [--dry-run] [-j]` | Restore all managed skill links/junctions to standalone local folders and clear local state (preserves sync repo; alias: `agear unlink`) |
| `agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]` | Join a shared/team or standalone project skills repo without requiring `agear init` (read-only consumer mode by default) |
| `agear leave <source-id\|repo\|project> [-j]` | Leave a joined external source, removing only unmodified managed projections and `.git/info/exclude` entries |
| `agear share [create\|push\|pull\|list\|remove]` | Publish a selective subset of global or project skills to an external Git repo (secret-scanned, tombstone-aware, ready for `agear join`) |
| `agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]` | Detach an embedded project into its own standalone Git repo (pushes external repo first, writes `source.json` migration pointer) |
| `agear import skills\|extension ...` | Advanced: copy local skills or host extensions into the repo |
| `agear project [list\|add\|bind\|targets\|import\|move\|rename\|unbind\|remove]` | Manage bound projects, per-project skill directories, and lossless skill moves between global and projects |
| `agear mcp [list\|add\|remove\|apply\|import --dry-run]` | Manage canonical `mcp/<id>.json` templates and project into Claude Code, Cursor, and OpenCode |
| `agear ignore <id \| project/<name>/<id>>` | Keep a skill machine-local forever (`ignore --list`, `unignore`) |
| `agear upstream [list\|import-lock\|pin\|remove]` | Inspect or manage tracked upstream sources |
| `agear env [list\|add\|check\|setup\|set\|unset\|remove]` | Declare, check, and store local secret variables |
| `agear run -p <profile> -- <cmd>` | Run a command with scoped environment injection |
| `agear config [list\|get\|set]` | Configure tool targets, hosts, remote, `syncMode`, ignored skills, and `preferredCli` (`agear config set preferredCli <claude\|codex\|gemini\|opencode\|pi\|auto>`) |
| `agear path` | Print the sync workspace directory path |
| `agear completion <bash\|zsh\|fish\|powershell>` | Generate dynamic shell Tab completion scripts |
| `agear doctor [--no-fetch]` | Diagnose Node.js, Git/`gh`, targets, projects, and credentials |
| `agear self-update [--check]` | Check for or install the latest CLI (alias: `agear upgrade`) |
| `agear onboard` | Re-run the 2-step setup wizard (alias: `agear setup`) |

Run `agear <command> --help` for flags and examples.

`agear sync` has no `--dry-run` by design: it adopts, commits, fetches/merges, pushes, and applies changes. Running `agear sync --dry-run` exits with status 1 and prints guidance. Use `agear status --no-fetch` (or the TUI sync preview) to inspect pending changes, or `agear apply --dry-run` for a read-only projection preview. Commands reject unknown or unsupported flags with an error instead of ignoring them.

**Automatic update checks:** When installed from npm and run in an interactive terminal, `agear` checks npm in the background at most once every 24 hours (cached in `~/.local/state/agear/update-check.json`) without blocking startup. If a newer version is available, it prints a one-line notice on `stderr` (or in the TUI header). `agear` skips these checks in non-TTY/piped execution, CI (`CI=1`/`true`), `-j`/`--json`, `doctor`, `run`, `path`, `self-update`, `completion`, `--help`/`--version`, and local Git checkouts (ensuring `agear doctor` writes zero files even on an uninitialized machine). Set `AGEAR_NO_UPDATE_CHECK=1` to opt out.

### Diagnostics, token estimates & upstream protection

- **Uninitialized full-disk inventory:** running `agear doctor` before `agear init` scans all configured and detected global skill directories (deduplicated by physical path) with zero disk writes, emits `skillInventory` and `skillsTokenEstimate` in `-j` output, and guides `agear init <git-remote-url>` in `Remediation` without recommending `agear sync` prematurely.
- **Resident metadata token estimate:** `agear doctor` and `agear status` estimate per-session prompt overhead strictly from each unique global skill's YAML frontmatter `name` (or ID) and `description` plus a fixed 20-token wrapper overhead (ASCII and CJK aware, ignoring `SKILL.md` bodies). `-j` output adds `skillsTokenEstimate` (`doctor`) and `skills_token_estimate` (`status`), with `top_heavy_skills` and a project-split suggestion once thresholds are reached.
- **Shadowed global skills:** when a bound project (`projects/<p>/skills/<id>`) shares an ID with a global skill (`skills/<id>`), `doctor` (`shadowedGlobalSkills`) and `status` (`shadowed_global_skills`) print a gentle informational line without altering exit codes or `next_actions`.
- **Pre-harvest before upstream updates:** non-check `agear update` and `agear update --sync` runs harvest unsynced edits from bound projects first (blocking immediately with `SECRET_DETECTED` exit `3` if a secret is found) so `UPSTREAM_LOCAL_MODIFIED` (exit `2`) protects local project edits while updating clean peers in the same batch.
- **Project lockfile upstream inheritance:** importing or adopting project skills automatically reads standard `<projectRoot>/skills-lock.json` and `<projectRoot>/.agents/.skill-lock.json` (or run `agear upstream import-lock --project <name>`), tracking GitHub sources under `project/<name>/<id>` in `upstreams.json`.

### Shell completion

Enable dynamic Tab completion for commands, flags, global/project skills, bound projects, MCP servers, env profiles, and config keys (served by a zero-subprocess `agear __complete` fast path):

```sh
# Bash (~/.bashrc or ~/.bash_profile on macOS)
eval "$(agear completion bash)"

# Zsh (~/.zshrc, after compinit)
eval "$(agear completion zsh)"

# Fish
agear completion fish > ~/.config/fish/completions/agear.fish

# PowerShell 5.1 / pwsh 7 ($PROFILE)
agear completion powershell | Out-String | Invoke-Expression
```

### Read-only sync & collaborator sharing

For teammates or secondary machines that should only receive updates from a shared repo, set the machine-local `syncMode` (saved in `v2-config.json`, never committed):

```sh
agear init <owner/repo> --read-only     # clone in read-only mode (no repo writes)
agear config set syncMode read-only     # switch this machine later
agear config set syncMode read-write    # switch back to normal sync
agear sync --pull-only                  # one-shot pull + apply without changing syncMode
```

- In `read-only` mode (or with `--pull-only`), `agear sync` fetches, aligns a clean baseline via fast-forward, and applies projections only — it never adopts, commits, updates upstreams, deletes removed skills, or pushes. Local edits in managed files stop sync with exit `2` (`READ_ONLY_LOCAL_CHANGES`) without overwriting anything.
- `--pull-only` rejects write-only flags (`-m/--message`, `--with-updates`, `--delete-removed`, `--restore-removed`, `--no-push`) with `UNSUPPORTED_OPTION`.
- Remote errors stay non-destructive: branch protection (`PUSH_PROTECTED`), push 403 (`PUSH_FORBIDDEN`), fetch 401 (`REMOTE_AUTH_FAILED`), fetch 403 (`REMOTE_ACCESS_DENIED`), fetch 404 (`REMOTE_NOT_FOUND`), and network timeouts keep local commits and never remove local skills. Repository permissions stay on your Git host.
- Unbound workspace check: `agear status`, `agear doctor`, and `agear sync` warn (read-only, without changing exit codes) if the current directory contains `.agents/skills`, `.claude/skills`, `.opencode/skills`, `.cursor/skills`, `.cline/skills`, `.github/skills`, `.roo/skills`, or `.codebuddy/skills` entries with the same ID as a global skill (`duplicateWorkspaceSkills` in `-j` output, never added to `next_actions`). Each entry also records ISO-8601 UTC `local_mtime` (latest file mtime in the skill tree), `global_mtime`, and `global_mtime_source` (`"git"` or `"fs"`), and diverged items show dimmed short dates in terminal output.

### MCP config template sync (v1)

Agear can keep one canonical JSON template per MCP server under `<repo>/mcp/<id>.json` (`schema_version: 1`, `stdio` or `http`) and project it non-invasively into **Claude Code** (`~/.claude.json`), **Cursor** (`~/.cursor/mcp.json`), and **OpenCode** (`~/.config/opencode/opencode.json`):

```sh
# stdio server with secrets injected at launch via absolute node + agear run -p mcp-<id>
agear mcp add github --command npx --arg -y --arg @modelcontextprotocol/server-github --env GITHUB_TOKEN

# http server with host-specific ${VAR} placeholder rewriting (never writes plaintext secrets)
agear mcp add docs --url https://mcp.example.com/mcp --header 'Authorization=Bearer ${DOCS_TOKEN}'

# Inspect, preview existing host configs (read-only, redacted), or remove cleanly
agear mcp list -j
agear mcp import --dry-run
agear mcp remove github
```

- **Surgical merge & conflict protection:** preserves unrelated host fields (such as Claude Code account/history/UI state and user-managed MCP servers), keeps original indentation and line endings, writes a one-time `.agear.bak` backup, and tracks entry hashes in local `v2-applied.json`. Locally edited entries are reported as `mcp-modified` and never overwritten unless you pass `agear mcp apply --force` or `agear apply --force-mcp`.
- **Safe JSONC skipping:** if OpenCode uses `opencode.jsonc` or a config contains comments/trailing commas that plain `JSON.parse` cannot read, Agear skips it untouched with a warning (`Skipped opencode MCP config (JSONC comments unsupported in v1; use plain JSON): ...`).
- **Secret guard & GUI safety:** plaintext secrets in `mcp/*.json` (`headers`, `env`, secret query params, or secret CLI flags) are blocked before commit with exit `3` (`SECRET_DETECTED`). Wrapped `stdio` servers invoke absolute `process.execPath` + absolute `bin/agear.mjs run -p <profile> -- ...` so GUI hosts work without inheriting shell `PATH` while keeping `stdout` 100% pure for JSON-RPC.
- **Lifecycle & read-only guard:** `agear apply`, `agear sync`, `agear status`, and `agear doctor` include MCP status automatically; `agear mcp add` and `agear mcp remove` are blocked in `read-only` mode (`READ_ONLY_MODE`, exit `2`). `agear mcp import` without `--dry-run` is not yet implemented in v1.

## Supported tools

Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, OpenClaw, Cline, GitHub Copilot, Roo Code, and CodeBuddy, plus custom paths. Choose your tools once with `agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw,cline,copilot,roo,codebuddy`, and Agear derives global skill directories, project subdirectories, and extension hosts.

Note: GitHub Copilot (`~/.copilot/skills`, `.github/skills`) and Roo Code (`~/.roo/skills`, `.roo/skills`) also natively read `~/.agents/skills` and `.agents/skills`, so you can use either their dedicated presets or `~/.agents/skills` without duplication conflicts (project Copilot detection checks `.github/skills` only, never `.github/`). `skillTargets` manages `SKILL.md` skill directories only — tool-specific Rules, Workflows, Instructions, and Roo `skills-<mode>/` folders are outside scope.

## Links

- Website: [agear.cc](https://agear.cc) · [中文](https://agear.cc/zh/)
- Docs: [English](https://agear.cc/docs) · [中文](https://agear.cc/zh/docs)
- Issues: [github.com/salveandtango/agear/issues](https://github.com/salveandtango/agear/issues)
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security: [SECURITY.md](SECURITY.md)
- [MIT License](LICENSE)
