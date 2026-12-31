---
name: agear
description: Operate agear to sync or project skills, extensions, and bound projects across machines; resolve Git merge, unmanaged projection, or upstream customization conflicts; refactor blocked secrets to env vars via agear env and agear run; and diagnose or adopt local skills.
---

Use `agear` to inspect, sync, resolve, and run skills, host extensions, bound projects, and local-only skill credentials without manually manipulating symlinks, `~/.local/state/agear/v2-applied.json`, or plaintext secrets.

## Core Contract

- Pass `-j` (`--json`) on `agear` commands (`status`, `diff`, `sync`, `resolve`, `apply`, `add`, `update`, `list`, `search`, `remove`, `eject`, `mcp`, `env`, `config`, `doctor`, `upstream`, `completion`) for `"schema_version": 1` payloads (`ok`, `code`, `next_actions`, `warnings`).
- Act on semantic exit codes:
  - `0` — ok
  - `1` — error (or failed `doctor` check / `DIRECTORY_MERGE_REQUIRED`)
  - `2` — action required (unresolved conflicts, locally deleted skills awaiting confirmation, read-only local edits `READ_ONLY_LOCAL_CHANGES`, remote auth/access/branch-protection errors `REMOTE_AUTH_FAILED` / `REMOTE_ACCESS_DENIED` / `REMOTE_NOT_FOUND` / `PUSH_PROTECTED` / `PUSH_FORBIDDEN`, locally customized upstream updates `UPSTREAM_LOCAL_MODIFIED`, multi-target conflict `PROJECT_TARGET_CONFLICT`, or missing required env variables)
  - `3` — secret scan blocked commit, harvest, adoption, or conflict resolution (`SECRET_DETECTED`)
  - `4` — sync workspace not initialized (run `agear init <remote-url>` first)
- Edit managed assets inside `$(agear path)` (or the physical paths reported by `-j` outputs) and operate via `agear` subcommands so target symlinks (`~/.agents/skills`, etc.), host registrations, and `v2-applied.json` stay consistent.
- Keep credential values out of chat, CLI positional arguments, and Git commits; read credentials in scripts via standard environment variables injected by `agear run`.

## Workflow 1 — Resolving Sync, Projection & Upstream Conflicts

Run this workflow when `agear sync -j`, `agear apply -j`, or `agear update -j` reports conflicts or skipped customizations (`exit 2`).

1. **Git merge & unmanaged projection conflicts (`CONFLICTS_FOUND`):**
   ```sh
   agear resolve -j
   ```
   Each entry in `conflicts[]` provides `id` (`git:<repo-rel>`, `skill:<id>`, `project:<proj>/<kind>/<id>`), `kind` (`git-merge`, `skill-unmanaged`, `project-unmanaged`), `subkind` (on `git-merge`: `content`, `both-added`, `deleted-locally`, `deleted-remotely`, `both-deleted`), `repoPath`, `localPaths`, `diff`, `hasMarkers`, and `stages` (`base`, `local`, `remote`, `working`; inspect one item via `agear resolve <id> -j`).
   - When `subkind` is `deleted-locally` or `deleted-remotely`, or intent between divergent copies is contradictory: summarize `local` vs `repo`/`remote` concisely and confirm with the user before picking `local` or `repo`:
     ```sh
     agear resolve <id> local -j
     agear resolve <id> repo -j
     ```
   - Compatible text edits (`git-merge` or single-`SKILL.md` divergence): synthesize a clean merged file (no conflict markers) and apply via stdin:
     ```sh
     agear resolve <id> - -j <<'EOF'
     <merged content>
     EOF
     ```
   - Divergent skill directories with auxiliary scripts/files outside `SKILL.md` (`DIRECTORY_MERGE_REQUIRED`): assemble the combined folder in a clean temporary directory `<merged-dir>` preserving executable bits on scripts and apply:
     ```sh
     agear resolve <id> <merged-dir> -j
     ```
   - Finish: check `remaining_count` until `0`, then run `agear sync -j` (if a Git merge is in progress) or `agear apply -j` (projection-only). Cancel a paused Git merge with `agear sync --abort -j`.

2. **Multi-copy local divergences (`adopt_conflicts` in `agear status --no-fetch -j` or `PROJECT_TARGET_CONFLICT` on `agear sync -j`):**
   - Compare the conflicting disk `paths` reported in JSON, merge both edits so all copies match cleanly, then run `agear sync -j`.

3. **Locally customized upstream skills (`UPSTREAM_LOCAL_MODIFIED` / `skippedModified[]` from `agear update -j`):**
   - For each entry (`id`, `url`, `ref`, `subpath`, `toCommit`, `repoPath`), fetch/clone `url` at `toCommit` (or `ref`) into a temp directory, diff and merge upstream changes into `repoPath` while preserving local edits and scripts.
   - Record the merged upstream commit as current without overwriting local files, then sync:
     ```sh
     agear upstream pin <id> <toCommit> -j
     agear sync -j
     ```
   - Use `agear update <id> --force -j` only when the user asks to discard local customizations and take upstream verbatim.

Note: Locally modified Windows fallback managed copies (`mode: 'copy'`) also appear as `skill-unmanaged` conflicts in `agear resolve -j` and follow the same workflow.

**Completion criterion:** `agear resolve -j` exits `0` (`conflicts: []`), no `skippedModified` remain, and `agear status --no-fetch -j` reports clean sync and projections.

## Workflow 2 — Refactoring Blocked Secrets (`exit 3`, `SECRET_DETECTED`)

Run this workflow whenever `agear sync -j`, `agear resolve`, or adoption fails with exit `3` (`SECRET_DETECTED`).

1. **Inspect findings safely:**
   - Read `details.findings[]` from `agear sync -j` (`file`, physical disk `path`, `line`, `rule`).
   - Open `path` directly at `line` to see whether the match is a real credential/sensitive file or an intentional dummy placeholder. Keep raw secret values out of chat messages, command arguments, and `allowSecrets`.

2. **Refactor real credentials or sensitive files (`.env`, `*.pem`, `*.key`, `credentials.json`):**
   - Update scripts to read `process.env.<ENV_KEY>` / `os.environ["<ENV_KEY>"]` instead of hardcoded secrets, and delete `.env` or key files copied into the skill folder.
   - Declare the variable name(s) in `agear` (note `--project <name>` for `projects/<name>/...` findings) and wrap any script invocation with `agear run --skill <skill-id> -- <cmd>`:
     ```sh
     agear env add <skill-id> [--project <name>] <ENV_KEY>
     ```
   - Give the user the exact terminal command to save the real value into `~/.config/agear/secrets.env` (mode `0600`, never committed), then re-run `agear sync -j`:
     ```sh
     agear env setup <skill-id>
     ```

3. **False positives only:** Only when the matched line is verified documentation or a harmless dummy fixture, add an inline `agear:allow-secret` comment or an entry in `$(agear path)/sync.json` under `"allowSecrets"`.

**Completion criterion:** `agear sync -j` exits `0` with zero real credentials in repository files, chat, or `allowSecrets`.

## Workflow 3 — Credentialed Skills & Env Diagnostics

Run when executing a skill script that requires API tokens or fails with missing environment variables.

1. Check profile readiness (`ok: true` returns `retry_prefix`; never returns secret values):
   ```sh
   agear env check --skill <skill-id> -j
   ```
   (List all profiles with `agear env list -j`, or check a named profile with `agear env check <profile> -j`.)
2. Branch on the JSON result:
   - **`ok: true` (`exit 0`)**: Execute with `agear run --skill <skill-id> -- <cmd> [args...]` (or `agear run -p <p1> -p <p2> -- <cmd>`). Diagnostics go to `stderr`, keeping child `stdout` pure.
   - **`ok: false`, `code: "ENV_MISSING"` (`exit 2`)**: Report `missingRequired` key names and instruct the user to run `agear env setup <profile>` (or `agear env set <KEY>`) in their interactive terminal for masked entry into `~/.config/agear/secrets.env` (mode `0600`).
   - **`code: "PROFILE_NOT_FOUND"`**: Run `agear env add <skill-id> KEY1 'KEY2?'` (or add `env: [KEY1, KEY2?]` to `SKILL.md` frontmatter), then ask the user to run `agear env setup <skill-id>` in their terminal.

**Completion criterion:** Script runs cleanly via `agear run`, or the user has the exact missing key names and `agear env setup <profile>` command.

## Workflow 4 — New Skills, Deletions & Projects

1. Place new skills in a managed dir (`agear config get skillTargets`, default `~/.agents/skills`) or a bound project skill dir (`<project>/.agents/skills/<id>/SKILL.md`), or declare a project with `agear project add <path> -j`.
2. Run `agear sync -j`. Inspect `adopted[]`, `adopt_conflicts[]`, and `locallyDeleted[]`:
   - On `exit 2` (`LOCAL_DELETIONS_DETECTED`), confirm with the user and run `agear sync --delete-removed -j` or `agear sync --restore-removed -j`.
   - Pass `--with-updates` to pull clean upstream skill updates in the same sync.
3. Keep a skill machine-local with `agear ignore <id>` or `agear ignore project/<name>/<id>` (`agear ignore --list`, `agear unignore <id>`).
4. Move skill(s) losslessly between global and a project (migrating `upstreams.json`, `env-profiles.json`, local projections, and `v2-applied.json`): `agear project move <project> <skill-id...> [--to-global] [--dry-run] [-f] [-j]`.

**Completion criterion:** `agear sync -j` exits `0` and `agear status --no-fetch -j` shows empty `will_adopt` and `locallyDeleted`.

## Share a repo with collaborators (optional, GitHub + `gh`)

Agear does not manage user accounts or repository permissions — your Git host is the sole permission boundary. Collaborators who should only consume skills can run:

- `agear init <url> --read-only` (clone directly in read-only sync mode)
- `agear config set syncMode read-only` (machine-local setting; never committed)
- `agear sync --pull-only` (one-shot fetch + apply without changing saved `syncMode`)

Only when the user explicitly asks you to manage GitHub collaborators — and **after** confirming both the target `<owner>/<repo>` and `<username>` — you may use `gh api`:

- Grant read or write access: `gh api -X PUT repos/<owner>/<repo>/collaborators/<username> -f permission=pull` (or `push`)
- Remove a collaborator: `gh api -X DELETE repos/<owner>/<repo>/collaborators/<username>`
- List pending invitations: `gh api repos/<owner>/<repo>/invitations`

Safety rules:
- Revoking access on GitHub does **not** delete copies already on a collaborator's machine.
- Treat `401`/`403`/`404` or failed fetches strictly as credentials, access, or URL errors — never as a revocation, and never delete local managed skills.
- For non-GitHub hosts (GitLab, Gitea, Bitbucket, self-hosted Git), manage permissions in that host's UI or API.

## Duplicate workspace skill warnings

When `agear status`, `agear doctor`, or `agear sync` reports `Duplicate workspace skill` warnings (or populates `duplicateWorkspaceSkills[]` in `-j` output, with `"identical"` or `"diverged"` raw-byte hashes), mention it briefly once to the user with three safe options:

1. Leave local files untouched.
2. Bind the workspace explicitly with `agear project add .`.
3. Rename or remove the local copy.

If the `-j` payload also includes `local_mtime` / `global_mtime`, show both modification dates and ask the user whether to keep the newer or older copy (or leave both untouched). Remind the user that when `global_mtime_source === "fs"`, filesystem `mtime` inside a freshly cloned repository may reflect checkout time rather than the last content edit.

Rules:
- Do **not** scan the filesystem proactively during ordinary conversation for duplicate skills.
- Never run `agear project add .`, rename, or delete local skill files without the user's explicit consent (do not treat `duplicateWorkspaceSkills` as an auto-action).

## Workflow 5 — MCP Config Templates (`mcp/*.json`, v1)

Manage canonical MCP server definitions under `<repo>/mcp/<id>.json` (`stdio` or `http`, one file per server) projected non-invasively into Claude Code (`~/.claude.json`), Cursor (`~/.cursor/mcp.json`), and OpenCode (`~/.config/opencode/opencode.json`).

- Inspect status, conflicts (`mcp-modified`), `.jsonc` skips, and missing env variable names (never values): `agear mcp list -j`
- Add a `stdio` server (wraps with absolute Node + `agear run -p mcp-<id> -- ...` so stdout stays pure for JSON-RPC) or an `http` server (rewrites `${VAR}` to `${VAR}` / `${env:VAR}` / `{env:VAR}`): `agear mcp add <id> --command <cmd> [--arg <a> ...] [--env VAR1,VAR2] -j` or `agear mcp add <id> --url <url> [--header 'Authorization=Bearer ${VAR}'] -j`
- Preview existing host MCP configs read-only with redacted secret fields and suggested `${VAR}` names: `agear mcp import --dry-run -j` (full write import is not available in v1)
- Remove safely (protects `mcp-modified` unless `--force`): `agear mcp remove <id> [--dry-run] [--force] -j`
- `agear mcp add` and `agear mcp remove` are blocked in `read-only` mode (`READ_ONLY_MODE`, exit `2`). Plaintext secrets in `mcp/*.json` or `--env KEY=VAL` are blocked with exit `3` (`SECRET_DETECTED`). Locally modified host entries are protected until `agear mcp apply --force` or `agear apply --force-mcp`.

## Workflow 5b — Local AI CLI Assist & Zero-Egress Secret Refactor (v0.3.0)

- Pick the local AI CLI used for conflict merge and secret refactor assists: `agear config set preferredCli <claude|codex|gemini|opencode|pi|auto>` (`auto` detects installed CLIs).
- In the TUI, `[a]` asks the local AI CLI to merge a conflicted file or refactor a blocked secret (`SECRET_DETECTED`, exit `3`). It confirms explicitly first, then the result must pass three deterministic checks: zero leftover conflict markers, valid `SKILL.md` frontmatter (skill files), zero secret findings.
- Secret refactor is zero-egress: Node replaces each detected secret with `<SECRET_PLACEHOLDER_N>` in local memory and sends only the redacted prompt so the CLI rewrites hardcoded literals into env-var references. Real values are saved only to the local `0600` `~/.config/agear/secrets.env` and `env-profiles.json` (never written back into the synced skill file); PEM private keys are intercepted for manual handling.

## Workflow 6 — Quick Command Reference

- **Inspect**: `agear status [--no-fetch] [-j]`, `agear diff [filter] [-j]`, `agear list [skills|extensions|projects] [query] [--issues] [-j]`, `agear search [skills|extensions|projects] <query> [-j]`, `agear doctor [--no-fetch] [-j]`, `agear path`
- **Add / Update / Pin**: `agear add <github-url|owner/repo|"npx skills add ..."|local-dir|agear> [--project <name>] [--name <id>] [-j]`, `agear update [--check|--sync|--force] [id...] [-j]`, `agear upstream [list|import-lock|pin <id> [commit]|remove <id>] [-j]`
- **MCP Templates**: `agear mcp [list|add|remove|apply|import --dry-run] [-j]`
- **Tools & Projects**: `agear config set tools claude,codex,opencode,cursor,omp`, `agear config set preferredCli <claude|codex|gemini|opencode|pi|auto>`, `agear project [list|add|bind|targets|import|move|rename|unbind|remove]`
- **Shell Completion**: `agear completion <bash|zsh|fish|powershell> [-j]`
- **Removal & Offboarding**: `agear remove skill/<id> extension/<host>/<id> project/<project>[/<id>] env/<profile> [--dry-run] [-j]` (alias: `agear rm`) / `agear remove [skill] <id...> --keep-local [--dry-run] [-j]` / `agear remove project <proj>/<id...> --keep-local [--dry-run] [-j]` / `agear eject [--restore-copies] [--dry-run] [-j]` (alias: `agear unlink`) / `agear env remove <profile> [--dry-run] [-j]`
- **External Sources & Consumer Mode**: `agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]` (no `agear init` required; defaults to read-only) / `agear leave <source-id|repo|project> [-j]` / `agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]`
- **Selective Subset Sharing**: `agear share` (interactive wizard on TTY) / `agear share create <name> <repo> [--project <proj>] [--skills <a,b>] [-b <branch>] [--create-repo] [--dry-run] [-j]` / `agear share push [name] [--skills <a,b>] [--all] [--dry-run] [--create-repo] [-j]` / `agear share pull <name> [skill...] [--dry-run] [-j]` / `agear share list [-j]` / `agear share remove <name> [-j]` (all secret-scanned with empty external allow-rules; exit `3` on secret hit)
