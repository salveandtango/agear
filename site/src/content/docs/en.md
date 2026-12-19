> **Lead**: Agear keeps your AI agent skills, extensions, and bound projects in one Git repo and links them across machines and tools. This guide covers both **human workflows** (TUI, CLI, local secrets) and **AI agent integration** (companion skill, versioned JSON, semantic exit codes).


---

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

---

## Part 1: For Humans

### 1. Requirements & Installation

Agear requires **Node.js >= 20** and **Git**, with zero external npm runtime dependencies.

```sh
{{INSTALL_CMD_PRIMARY}}
```

Or run without installing globally:

```sh
{{INSTALL_CMD_ALT}}
```

Verify your environment anytime:

```sh
agear doctor
```

`agear doctor` checks your Node.js version, Git/GitHub connectivity, detected AI tools, skill target directories, bound projects, and local secret profiles.

---

### 2. Interactive TUI & Guided Setup

Run `agear` with no arguments in any interactive terminal to launch the live TUI dashboard:

```sh
agear
```

- **First run**: Automatically opens a 2-step guided setup (`agear onboard`, alias `agear setup`) to connect your Git repo (accepts `owner/repo` shorthand or any Git URL; offers inline `gh auth login` if needed) and confirm detected AI tools.
- **Daily control center**: View sync status, browse and search skills, extensions, and bound projects, and run sync/apply/import/remove actions.
- **Preview before confirm**: Every mutating action in the TUI displays a clear preview (including code diff on sync) and waits for confirmation before writing. Read-only checks run immediately.

#### TUI keyboard shortcuts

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

---

### 3. Core Model & Local Files

Agear uses one editable Git workspace as the single source of truth (`~/.local/state/agear/repo` by default):

```text
~/.local/state/agear/repo/
├── skills/<id>/              # Shared skills symlinked into configured tool directories
├── extensions/<host>/<id>/   # Host-specific extensions (omp, pi, dsh-tui, codex, opencode)
├── projects/<name>/          # Project-scoped skills & files copied into bound repos (bidirectional)
├── upstreams.json            # Tracked GitHub sources for `agear update`
└── sync.json                 # Shared sync config (e.g. explicit allowSecrets for verified fixtures)
```

Machine-local files (never committed to Git):

| Path | Purpose | Override Env Var |
| --- | --- | --- |
| `~/.local/state/agear/repo` | Local Git sync workspace | `AGEAR_REPO` |
| `~/.agents/skills` | Default primary skills directory | `AGEAR_SKILLS_DIR` |
| `~/.config/agear/v2-config.json` | Tool targets, enabled hosts, and machine-local `ignoredSkills` | — |
| `~/.config/agear/secrets.env` | Machine-local secrets (`0600` inside `0700` dir) | `AGEAR_SECRETS_FILE` |

---

### 4. Daily CLI Reference

#### Setup & Sync

| Command | What it does |
| --- | --- |
| `agear init <owner/repo \| git-url>` | Clone or initialize your sync repo, auto-enable detected tools, and link everything on this machine. |
| `agear status [--no-fetch]` | Preview Git sync status, new skills to auto-add, local deletions, bound projects, and upstream updates. |
| `agear diff [filter]` | Show unified diffs for uncommitted workspace edits and bound-project changes. |
| `agear sync` | Auto-add new skills from managed dirs, harvest bound-project edits, scan secrets, commit, merge, push, and link locally. |
| `agear resolve [<id> [local\|repo\|<file>\|-]]` | Open the two-level nested interactive conflict resolver (no args in a TTY), or inspect/resolve a specific conflict via scriptable CLI / `-j` JSON. |
| `agear apply [--dry-run]` | Offline re-link of repo skills, extensions, and bound projects onto this machine. |

#### Skills, Upstreams & Ignores

| Command | What it does |
| --- | --- |
| `agear add <url \| owner/repo \| "npx skills add ..." \| path \| agear>` | Add skills from GitHub URLs/subpaths, pasted install commands, local folders, or install the bundled `agear` companion skill. |
| `agear update [--check \| --sync \| --force] [id...]` | Check or pull upstream updates; skips locally modified skills unless `--force` is passed. |
| `agear upstream [list \| import-lock \| pin <id> [commit] \| remove <id>]` | Inspect tracked upstreams, import from `~/.agents/.skill-lock.json`, or pin a merged local customization. |
| `agear list [skills\|extensions\|projects] [query]` | List or filter managed items (aliases: `ls`, `search`, `find`). |
| `agear ignore <id \| project/<name>/<id>>` | Keep a skill machine-local forever (`ignore --list`, `unignore <id>`). |
| `agear remove <skill/<id> \| extension/<host>/<id> \| project/<name>[/<id>]> [--dry-run]` | Cleanly remove an asset from repo, upstreams, and local hosts (alias: `rm`). |

#### Bound Projects & Configuration

| Command | What it does |
| --- | --- |
| `agear project add <path>` | Declare a project from one path (e.g. `agear project add .`); detects `.agents/.claude/.opencode/.cursor` skill dirs automatically. |
| `agear project [list \| targets \| rename \| unbind]` | Inspect bound projects, customize per-project skill subdirs, rename, or unbind. |
| `agear config set tools <list>` | Pick your AI tools once (`claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw`) to derive dirs & hosts automatically. |
| `agear doctor [--no-fetch]` | Diagnose Node.js, Git/`gh`, tool targets, skills hygiene, bound projects, and env profiles. |
| `agear path` | Print the raw sync repo path (e.g. `cd "$(agear path)"`). |
| `agear upgrade [--check]` | Check for or install the latest Agear CLI (alias: `self-update`). |

---

### 5. Local Secrets & Runtime Injection

1. **Declare variable names (safe to commit)**:
   ```sh
   agear env add db-report DB_USER DB_PASSWORD
   agear env add ssh-health SSH_HOST SSH_PASSWORD
   ```
   Mark optional keys with a quoted `?` suffix (for example `agear env add db-report DB_USER DB_PASSWORD 'DB_PORT?'`), or declare `env: [DB_USER, DB_PASSWORD]` directly in a skill's `SKILL.md` frontmatter.

2. **Store values locally (never committed)**:
   ```sh
   agear env setup db-report
   agear env setup ssh-health
   ```
   Prompts with masked terminal input and saves to `~/.config/agear/secrets.env` (`0600` permissions). `agear env set <KEY>` always rejects secret values passed as positional CLI arguments (use `--stdin` for CI).

3. **Check readiness (never prints secret values)**:
   ```sh
   agear env check --skill db-report
   agear env check --skill ssh-health
   ```
   Use `agear env list` to inspect all profiles or `agear env check <profile>` to check by profile name.

4. **Run with scoped env injection**:
   ```sh
   agear run --skill db-report -- ./run-report.sh
   agear run --skill ssh-health -- ./check-host.sh
   ```
   Each skill receives only the variables it declared. Skill scripts read standard environment variables (`process.env` / `os.environ`) with zero Agear SDK coupling. Agear diagnostics go to `stderr`, keeping child `stdout` clean.

5. **Pre-commit secret scan**:
   Before committing, adopting, or resolving conflicts, Agear scans changed files and blocks with exit code `3` if it finds sensitive filenames (`.env`, `.env.*`, `id_rsa`, `id_ed25519`, `credentials.json`, `device.json`, `*.pem`, `*.key`, `*.p12`, `*.pfx`) or matching token/key patterns (GitHub, OpenAI, AWS, Slack, Google, npm, private keys, URL credentials, hardcoded secrets). Verified doc fixtures can be explicitly allowlisted via an inline `agear:allow-secret` comment or `sync.json`.

6. **Honest security boundary**:
   Per-profile `agear run` reduces accidental secret exposure (Git commits, logs, shell history, unrelated child processes) and keeps configuration boundaries explicit. It is **not** a privilege isolation sandbox against an agent that can already execute arbitrary shell commands—use containers or OS sandboxing for execution isolation.

---

### 6. Interactive Conflict Resolver

When you hit conflicts in an interactive TTY—during `agear sync`, by running `agear resolve` with no arguments, or by opening conflicts from the `agear` TUI dashboard—Agear launches a **two-level nested conflict resolver**:

1. **Level 1 — Conflict file list**: lists every Git merge conflict and unmanaged local projection conflict with status badges (`N hunks · unresolved`, `deleted locally` / `deleted remotely` / `deleted on both sides`, `binary · unresolved`, `unmanaged skill` / `unmanaged project`, `✓ staged`, or `✓ applied`). Already-staged Git entries can be reopened before committing; applied projection entries lock re-entry to protect the synced copy.
2. **Level 2 — Hunk-by-hunk resolution**: for parseable text merge conflicts, Agear displays each hunk with surrounding context and separate `│ Local` and `│ Remote` blocks:
   - `[1]` (`1` / `l`): **Keep local** — keep this machine's version of the hunk.
   - `[2]` (`2` / `r`): **Use remote (GitHub)** — take the remote version of the hunk.
   - `[3]` (`3` / `b`): **Keep both (preview merge)** — shows a preview first and warns if both sides modified the same config key differently or would concatenate into invalid JSON.
   - `[e]`: **Edit manually** — leaves raw mode and opens `$VISUAL` or `$EDITOR`; immediately validates saved output to reject leftover conflict markers (`<<<<<<<` / `=======` / `>>>>>>>`) and plaintext secrets.
   - `Esc`: return to the conflict list without staging the file.
   Once all hunks in a file are resolved, Agear auto-stages the file and moves focus to the next unresolved item.

- **Special conflict types**: delete/modify conflicts (`deleted-locally`, `deleted-remotely`) offer only two choices (no `Keep both`), `both-deleted` offers `Accept deletion`, binary conflicts offer whole-file `[1]` / `[2]`, and unmanaged projection conflicts (`skill-unmanaged`, `project-unmanaged`) offer `[1]` Keep local / `[2]` Use repo version.
- **One-step finish & safe defaults**: once every conflict is ready, optionally inspect **`Preview merged diff`** and finish with **`Commit merge & push`** (Git merge with a remote), **`Commit merge (local only)`** (no remote or `--no-push`), or **`Apply projections`** (projection-only conflicts). Choosing **`Abort in-progress merge (--abort)`** prompts with **`Cancel`** selected by default.
- **Split from For AI Agents (`-j`)**: the interactive resolver only runs for human TTY sessions. Passing `-j` / `--json`, running without a TTY (CI, pipes, or agent shells), passing `--dry-run` / `--abort`, or supplying an explicit `<id>` (`agear resolve <id> [local|repo|<file>|-]`) bypasses the interactive UI and preserves the deterministic contract in **Part 2: For AI Agents** below.

---

### 7. Windows Link Projection & Managed-Copy Fallback

On Windows, Agear projects skill directories and OMP agent-dir extensions with NTFS **junctions** (`fs.symlink(..., 'junction')`), so standard users can run `agear sync` without Administrator rights or Windows Developer Mode.

- **Managed-copy fallback**: if junction creation fails with a link-unavailable error (for example on FAT/exFAT or restricted directories), Agear prints a warning and falls back to a local-ledger-tracked **managed copy** (`mode: 'copy'`). Copies stay in sync with the repo, local edits are protected as conflicts instead of being silently overwritten, and `agear remove` / `agear apply --prune` still clean up unmodified copies.
- **Automatic recovery**: managed copies are a transient fallback. When a subsequent `agear apply` finds unmodified copies and junction creation works again (for example after moving the workspace to NTFS or enabling Developer Mode), it automatically upgrades them back to junctions (`relink` for skills, `relink-dir` for OMP extensions). Locally modified copies are never touched.
- **Visibility & platform parity**: `agear status` and `agear doctor` show how many items are currently managed copies. macOS and Linux continue to use regular symlinks.

---

## Part 2: For AI Agents

Agear is designed to be operated reliably by coding agents without fragile text scraping or accidental symlink/secret mistakes.

### 1. Install the Bundled Companion Skill

Install the offline companion skill directly into your synced skills library:

```sh
agear add agear
```

Any agent reading your skills directory then gets Agear's exact operating contract: when to pass `-j`, how to handle each exit code, how to resolve conflicts without overwriting local intent, and how to refactor blocked secrets safely.

---

### 2. Structured JSON Contract (`-j` / `--json`)

Core commands (`status`, `diff`, `sync`, `resolve`, `apply`, `add`, `update`, `list`, `search`, `remove`, `env`, `config`, `doctor`, `upstream`) accept `-j` / `--json`. Non-interactive invocations never block on TTY prompts.

Every JSON response uses `"schema_version": 1`:

```json
{
  "schema_version": 1,
  "ok": false,
  "code": "CONFLICTS_FOUND",
  "warnings": [],
  "next_actions": [
    "Inspect conflicts with `agear resolve -j`",
    "Resolve each item, then re-run `agear sync -j`"
  ]
}
```

- Edit managed assets inside `$(agear path)` (or the physical paths reported in JSON) and invoke `agear` subcommands instead of manually editing symlinks or `~/.local/state/agear/v2-applied.json`.

---

### 3. Semantic Exit Codes

| Exit Code | Constant | Meaning & Expected Agent Action |
| --- | --- | --- |
| `0` | `OK` | Command succeeded cleanly. |
| `1` | `ERROR` | Runtime error, failed `doctor` check, or directory-level merge required (`DIRECTORY_MERGE_REQUIRED`). |
| `2` | `ACTION_REQUIRED` | Paused safely for a decision or input: unresolved conflicts (`CONFLICTS_FOUND`), local deletions (`LOCAL_DELETIONS_DETECTED`), locally modified upstream skills (`UPSTREAM_LOCAL_MODIFIED`), multi-copy target divergence (`PROJECT_TARGET_CONFLICT`), or missing required env vars (`ENV_MISSING`). |
| `3` | `SECRET_BLOCKED` | Secret scan blocked commit, adoption, or conflict resolution (`SECRET_DETECTED`). Inspect `details.findings[]` and refactor real secrets to env vars. |
| `4` | `NOT_INITIALIZED` | Sync workspace not initialized yet; run `agear init <remote-url>` first. |

---

### 4. Recommended Agent Workflows

#### A. Inspect & Sync Without Blocking
1. Check local state offline: `agear status --no-fetch -j`.
2. Sync and link: `agear sync -j`.
3. On exit `2`:
   - `LOCAL_DELETIONS_DETECTED` → confirm intent with the human owner, then run `agear sync --delete-removed -j` or `agear sync --restore-removed -j`.
   - `CONFLICTS_FOUND` → inspect with `agear resolve -j`. Apply clean text merges via stdin (`agear resolve <id> - -j`), directory merges via a clean temp folder (`agear resolve <id> <merged-dir> -j`), or ask the owner before choosing `local` vs `repo` on contradictory deletions/edits. Finish with `agear sync -j`.

#### B. Updating Customized Upstream Skills
When `agear update -j` reports `UPSTREAM_LOCAL_MODIFIED` in `skippedModified[]`, Agear has preserved the user's edits. Merge upstream changes into the skill's `repoPath`, record the merged commit without overwriting local work via `agear upstream pin <id> <toCommit> -j`, then run `agear sync -j`. Use `--force` only when the user explicitly wants to discard local edits.

#### C. Running Credentialed Skills Safely
1. Check readiness (never returns secret values):
   ```sh
   agear env check --skill <skill-id> -j
   ```
2. If `ok: true` (`exit 0`), execute with `agear run --skill <skill-id> -- <cmd> [args...]`.
3. If `code: "ENV_MISSING"` (`exit 2`), report `missingRequired` variable names and instruct the owner to run `agear env setup <profile>` in their interactive terminal. Never ask for or echo raw secret values in chat or command arguments.
4. If `agear sync -j` exits `3` (`SECRET_DETECTED`), refactor scripts to read `process.env` / `os.environ`, declare keys via `agear env add`, ask the owner to run `agear env setup`, and re-run `agear sync -j`.

---

### 5. Multi-Tool Directory Derivation

Set your active tools once:

```sh
agear config set tools claude,codex,opencode,cursor,omp,pi,dsh-tui,openclaw
```

Agear derives global skill directories (`skillTargets`), per-project skill subdirectories, and extension host projectors (`omp`, `pi`, `dsh-tui`, `codex`, `opencode`) automatically. Fine-tune individual targets anytime with `agear config set skillTargets +claude` or custom paths.
