# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **TUI v0.3.0 UX Overhaul** (#47):
  - Zero-write uninitialized First-Run Home reusing `doctor`'s local skill inventory, duplicate detection, and token estimation with explicit reassurance and two primary actions (read-only diagnostics and guided setup);
  - Compact 80×24 zero-scroll Home dashboard with contextual safety labels, conditional `Attention` entry routing conflicts directly to the interactive resolver, vertical Doctor sub-views, `Settings ›` sub-menu, and `?` shortcuts overlay;
  - Skills Browser displays scope and estimated tokens with `[a]` add, `[e]` edit `SKILL.md`, `[o]` open in default app + wait & re-check, `[m]` Global ↔ Project move, and `[s]` Share; added `MCP Server Templates` TUI screen;
  - Shared `src/tui/external-edit.mjs` with zero-config smart editor resolution (`$VISUAL`/`$EDITOR` → `code`/`cursor`/`zed --wait` → POSIX `nano`/`vim` / Windows `notepad.exe`), shell-free OS default-app open, and `SECRET_DETECTED` sync recovery loop.
- **Local AI CLI Conflict Assist & Zero-Egress Secret Refactoring** (#48):
  - Added two-tier local AI CLI detection & shell-free stdin invocation (`src/core/ai-cli.mjs`) supporting `claude`, `codex`, `gemini`, `opencode`, and `pi` with read-only flags, isolated empty temp `cwd`, ANSI/balanced-JSON parsing, Windows `.cmd` tree-kill timeout handling, `agear config set preferredCli <claude|codex|gemini|opencode|pi|auto>`, and Tab completion;
  - Added zero-egress secret placeholder refactoring (`src/core/ai-secret-refactor.mjs`) with outer-span compound masking, full-file literal sweep, PEM private key manual-only guard, pre-send egress check, deterministic post-response validation, explicit global-scope `env-profiles.json` isolation, and atomic rollback on failure;
  - Wired `[a]` AI assist into TUI and interactive CLI `agear sync` / `agear resolve` with explicit `y`/`n` consent, full-file `SKILL.md` frontmatter validation for hunks, non-`SKILL.md` projection divergence pre-check, diff preview (`[y]` Apply / `[e]` Tweak / `[n]` Discard), and atomic projection reconciliation.
- **Standalone External Project Repos & Consumer Mode** (#49):
  - Added `agear project detach <project> <repo-url> [--read-only] [--no-pointer] [-b <branch>] [--dry-run] [-j]` to migrate an embedded project to its own Git repo with a dual-machine `source.json` migration pointer and automatic `.git/info/exclude` management;
  - Added `agear join <repo-url> [--project [dir]] [--read-write] [-b <branch>] [-j]` (works without `agear init`, defaults to read-only consumer mode) and `agear leave <source-id|repo|project> [-j]` (preserves dirty local copies);
  - Enforced 4-layer read-only isolation (consumer ledger, no-harvest guards, `source.json` pointer safety, and unified `agear-source.json` manifest with `deprecated` tombstone handling);
  - Updated `src/commands/sync.mjs` (`externalSources` in `--pull-only` JSON) and `src/tui/projects.mjs` (`defaultValue` in Join prompt).
- **Selective Subset Copy-Share** (#50):
  - Added `agear share` (interactive TTY `TuiIO` wizard with `Esc` popping 1 step), `share create`, `share push` (`--all`, `--dry-run`, `--create-repo`), `share pull`, `share list`, and `share remove` (`--dry-run`) backed by atomic `shares.json` (`<personalRepo>/shares.json` in read-write mode, fallback `<configDir>/shares.json`);
  - Mandatory pre-push and pre-import secret scans (`scanMappedFilesForSecrets` with empty external path allow-rules, exit `3` `SECRET_DETECTED`, inline `agear:allow-secret` honored), covering unharvested dirty local project files even in `--dry-run`, plus `READ_ONLY_MODE` and bound-project dirty-draft protections on `share pull`;
  - Pure `git ls-remote` probe failing closed with `SHARE_REMOTE_UNREACHABLE` on SSH/network/403 errors, optional shell-free `gh repo create <owner/repo> --private` confirmation/flag when missing on GitHub, unified `agear-source.json` + auto-generated `README.md` (`@salveandtango/agear`), and `deprecated` tombstone lifecycle;
  - Integrated `[s] Share` into TUI `Skills` browser (footer `< 62` cols, cross-scope marking guard, remove confirmation) and dynamic `<share-name>` + comma-separated `--skills` Tab completion in `src/core/complete.mjs`.
- **Isolated 6-Scenario Sandbox Demo (`scripts/demo-v030-sandbox.mjs`, excluded from npm tarball)**:
  - Interactive scenarios for `first-run`, `dashboard`, `conflict`, `secret`, `detach-join`, and `share` (pure local bare Git repos, zero network, never touches real `~/.agear` or `~/FWDProject`).


## [0.2.1] - 2026-12-29

### Performance

- **CLI & TUI latency, Git subprocess dedup & cache optimization** (#46):
  - Fast-path `--version`/`-v` in `bin/agear.mjs` and on-demand dynamic `import()` for CLI commands & TUI modules in `src/cli.mjs`;
  - Gate upfront `git --version` spawn to Git-requiring cold paths with memoized `getGitVersion` (including Windows `Path` case handling);
  - Per-command `AsyncLocalStorage` `runWithGitCache` with safe full invalidation on Git mutations and fresh-scope isolation for TUI refreshes;
  - Shared `directoryHash` & discovery caching plus true overlapping async `fetch` in `doctor` and `status` (eliminating duplicate `ls-remote` + `fetch`);
  - Cached TUI skill browser & dashboard state across read-only navigation (14.3× faster TUI browser navigation, 40–56% faster `doctor`, 36–66% faster CLI commands).


## [0.2.0] - 2026-12-26

### Added

- **Canonical MCP config template sync (MVP v1)**: added per-server `<repo>/mcp/<id>.json` (`stdio` + `http`) non-invasively projected into Claude Code (`~/.claude.json`), Cursor (`~/.cursor/mcp.json`), and OpenCode (`~/.config/opencode/opencode.json`), with surgical JSON merge, `.agear.bak` backups, atomic writes, UTF-8 BOM support, JSONC comment skip protection, `mcp-modified` conflict guard, exit `3` secret scanning across env/headers/URLs/CLI args, GUI-safe absolute Node + `bin/agear.mjs run -p <profile>` wrapping preserving pure JSON-RPC `stdout`, host-specific `${VAR}`/`${env:VAR}`/`{env:VAR}` HTTP rewriting, read-only redacted `agear mcp import --dry-run`, `agear mcp list|add|remove|apply`, and `agear eject` protection for `ledger.mcp` (#40).
- **Bidirectional skill migration (`agear project move`)**: added `agear project move [<project>] [<id...>] [--to-global]` to move skills losslessly between global (`skills/<id>`) and bound projects (`projects/<name>/skills/<id>`), atomically migrating directories, `upstreams.json` keys, and exclusive/shared `env-profiles.json` entries with per-item rollback, `PARTIAL_MOVE` (exit `2`), secret-scanned `--to-global` pre-harvest, interactive TTY searchable multi-select picker, fuzzy `Did you mean` suggestions, per-subcommand flag validation, `project mv` rename compatibility hint, and standard `schema_version: 1` JSON output (#42).
- **Zero-write full-disk `doctor` inventory, metadata token budget & duplicate timestamps**: made uninitialized `npx @salveandtango/agear doctor` strictly zero-write (skipping update-check cache) while scanning all detected AI tool directories to report scattered skill counts, cross-tool duplicates, and estimated always-loaded global Skill frontmatter metadata tokens (`skillInventory`, `skillsTokenEstimate`, `top_heavy_skills`); added `local_mtime` / `global_mtime` / `global_mtime_source` (`git` vs `fs`) to `duplicateWorkspaceSkills` and non-blocking `shadowedGlobalSkills` hints across `doctor` and `status`; added automatic pre-harvest of bound project edits before write-mode `agear update` / `agear update --sync` and standard `skills-lock.json` / `.agents/.skill-lock.json` upstream inheritance for project imports and adoptions (#44).
- **Zero-dependency fast cross-platform shell Tab completion**: added `agear completion <bash|zsh|fish|powershell> [-j]` plus a `<40ms` zero-subprocess `bin/agear.mjs __complete` fast bypass dynamically completing commands, subcommand flags, bound project names, global and project skill IDs (including `project move <p> [--to-global]`), upstreams, MCP servers, env profiles, and config keys across macOS, Linux, and Windows PowerShell 5.1/7 (#45).

## [0.1.6] - 2026-12-26

### Added

- **Lossless offboarding**: added `agear remove [skill] <id> --keep-local` and `agear remove project <proj>/<id> --keep-local` (atomic link/junction-to-folder restoration, local `ignoredSkills` tracking, and preservation of local `secrets.env` credentials), plus `agear eject [--restore-copies]` (alias `agear unlink`) to safely detach a machine without deleting the Git sync repository (#37, #41).
- **Read-only sync & non-destructive remote errors**: added machine-local `syncMode=read-only` (`agear init <url> --read-only`, `agear config set syncMode read-only`, and one-shot `agear sync --pull-only`), explicit `status`/TUI read-only indicators, `READ_ONLY_LOCAL_CHANGES` / `READ_ONLY_MODE` write guards, and non-destructive classification for branch protection (`PUSH_PROTECTED`), push 403 (`PUSH_FORBIDDEN`), fetch 401/403/404 (`REMOTE_AUTH_FAILED` / `REMOTE_ACCESS_DENIED` / `REMOTE_NOT_FOUND`), and SSH/network errors without deleting local skills (#38, #41).
- **Unbound workspace duplicate skill warnings**: added read-only `duplicateWorkspaceSkills` detection (raw-byte SHA-256 `identical` vs `diverged`) across `status`, `doctor`, and `sync`, alongside GitHub `gh` collaborator management and duplicate-warning guidance in built-in `skills/agear/SKILL.md` (#38, #41).
- **12 supported AI tools**: added skill target presets for Cline (`~/.cline/skills`, `.cline/skills`), GitHub Copilot (`~/.copilot/skills`, `.github/skills`), Roo Code (`~/.roo/skills`, `.roo/skills`), and CodeBuddy (`~/.codebuddy/skills`, `.codebuddy/skills`) with physical-target deduplication (#39).

### Fixed

- **Cross-platform CI & Windows hardening**: added a real `windows-latest` CI runner and `docs-sync` gate, fixed Windows `self-update` `npm.cmd` shim execution, fixed `normalizeGitRemoteUrl` `owner/..` handling, normalized forward-slash `credential.helper` paths, enforced deterministic `core.autocrlf=false` in shallow clones, and hardened read-only TUI and conflict-resolver safety paths (#36, #41).

### Docs

- Polished GitHub storefront documentation in `README.md` and `README.zh-CN.md` (embedded hero TUI demo GIF and Stow/chezmoi comparison) and added `SECURITY.md` and `CONTRIBUTING.md` (#35).

## [0.1.5] - 2026-12-25

### Fixed

- Prevent orphan root commits on first `agear sync` by fetching and checking out `origin/<branch>` before adopting local skills, and automatically fall back to `--allow-unrelated-histories` when merging divergent local/remote histories (#33).
- Set `GCM_INTERACTIVE=never` alongside `GIT_TERMINAL_PROMPT=0` in Git child processes so unauthenticated private remotes fail fast instead of hanging 120s in Windows Git Credential Manager (#33).
- Resolve Windows `.exe`/`.cmd`/`.bat` shims via `PATHEXT` (case-insensitive, `Path`/`PATH`, `;` separator) in `resolveHostBinPath` and pass `shell: true` for `.cmd`/`.bat` shims in `execHostCli`, fixing `spawnSync codex ENOENT` on Windows (#33).
- Update `SECRET_DETECTED` `Ask AI` remediation guidance to check for verified documentation/fixture false positives (`agear:allow-secret`) before refactoring real secrets to `agear env add`, while preserving the no-echo security guardrail (#33).
- Exempt inline backticked `BEGIN PRIVATE KEY` documentation examples in `.md`/`.mdx` files when no real PEM key body is present, while continuing to block real and truncated PEM private keys; add subprocess regression test verifying `agear sync -j` exits with code `3` on `SECRET_DETECTED` (#33).

### Docs

- Polish English prose across `README.md` and refine the npm `package.json` description (#32).
## [0.1.4] - 2026-12-23

### Added

- Non-blocking startup version update check with 24-hour XDG state cache (`update-check.json`), detached background npm registry refresh, TUI header update indicator, and automatic skip for JSON/pipes/`run`/`path`/`self-update`/`CI`/`AGEAR_NO_UPDATE_CHECK=1`/local Git checkouts (#30).

### Fixed

- `agear add` P0 fixes: local directory/absolute path handling, `--branch` / `--branch=<ref>` support, symlink preservation/handling, inline `--flag=value` parsing, and path edge cases (#27).
- Reject unsupported `agear sync --dry-run` with explicit guidance (`UNSUPPORTED_OPTION`), enforce per-command option validation across CLI commands, and support `agear init -b <branch>` short flag (#29).

### Docs

- Polish Chinese prose in `README.zh-CN.md` (#28) and document `AGEAR_NO_UPDATE_CHECK=1` (#30).

## [0.1.3] - 2026-12-23

### Added

- Fresh `agear init` (`initialized` and `cloned-empty`) and `agear onboard` now auto-install the bundled `builtin:agear` companion skill (`skills/agear/SKILL.md` with canonical `upstreams.json` metadata committed cleanly and zero spurious rewrites on `agear update`), while leaving populated cloned remotes and existing workspaces untouched; added `--no-agear-skill` opt-out (`init` / `onboard` / `tui`) and `companion_skill_installed` in `init -j`, with guaranteed non-resurrection after `agear remove skill/agear` or `agear ignore agear` (#25).
- Added a non-blocking `agear status` Onboarding Radar notice (`missingCompanionSkill` in `status -j`) guiding existing repositories missing `skills/agear/SKILL.md` to run `agear add agear`, following the 4-color palette and narrow-terminal wrapping rules and suppressing itself once installed or ignored (#25).

### Changed

- Restored the `agear run` security boundary note across `README.md`, `README.zh-CN.md`, and `SUBCOMMAND_HELP.run` (`src/cli.mjs`), and added regression test coverage for POSIX `SIGTERM` forwarding in `agear run`, nested bound-project longest-prefix tie-breaking, and `self-update -j` `schema_version` (#24).

## [0.1.2] - 2026-12-22

### Changed

- Sped up `agear status` by ~2x (offline median ~576ms -> ~294ms) via a shared per-pass `directoryHash` cache, lightweight non-hashing discovery helpers, direct JS `PATH` lookups, single-call `git rev-list --left-right --count`, parallel remote/upstream checks, and deduplicated `gh auth status` checks per pass, paired with a `stderr`-only TTY loading spinner (#20).
- Upgraded `agear sync`, `agear apply`, and `agear update` progress indicators to a smooth 80ms timer-driven spinner with cooperative event-loop yielding (#20).
- Standardized CLI and TUI output onto a strict 4-color ANSI palette (`white`, `red`, `green`, `yellow`, with bold reserved for section headings), unified CLI/TUI symbols (`✓`, `!`, `×`, `•`, `→`, `│`) and vertical bullet lists, tighter dangling-skill matching with a redesigned missing-skill section, unbroken bound-project pending summaries, and clean narrow-terminal (68–80 col) wrapping with hanging indents and `│` callout box alignment (#20).

### Fixed

- Preserved 4-color ANSI styling in TUI `Sync Complete` and result viewers running inside Node.js `worker_threads` across all platforms by forwarding the main thread's resolved TTY color state into the worker (where `process.stdout.isTTY` is `undefined`), while keeping non-TTY, `NO_COLOR`, and `-j` output plain (#21).
- Supported `prototype` as a valid skill ID without false upstream blocks, surfaced broken upstream subpath errors in `agear sync` and TUI `Sync Complete` without spuriously rewriting or committing `upstreams.json` for unchanged `builtin:agear`, and fixed singular/plural badge labels (#21).
- Normalized Windows backslash path separators and rejected cross-drive and UNC paths in `isSafeChildRelativePath` / `isStrictAncestor` (`src/hosts/projects.mjs`) so sibling project directories are not misclassified during `agear project add`, and normalized backslash separators when matching global skill target presets (`knownProjectSkillTargets` / `effectiveProjectSkillTargetRels`) for Claude Code, OpenCode, and Cursor (#22).

## [0.1.1] - 2026-12-19

### Added

- Windows NTFS junction projection (`fs.symlink(..., 'junction')`) for skill directories and OMP agent-dir extensions (no Administrator rights or Developer Mode required), with automatic fallback to ledger-tracked managed copies (`mode: 'copy'`) on link-unavailable errors, local-edit conflict protection, automatic recovery back to junctions (`relink` / `relink-dir`) on subsequent `agear apply`, and managed-copy counts in `agear status` and `agear doctor`.
- Two-level nested interactive conflict resolver in TTY sessions (`agear sync`, no-arg `agear resolve`, and the TUI dashboard): conflict file list, hunk-by-hunk `Local` vs `Remote` comparison (`[1]` keep local, `[2]` use remote, `[3]` keep both with preview and same-key/JSON risk warnings, `[e]` `$VISUAL`/`$EDITOR` manual editing with real-time conflict-marker and secret checks), two-choice delete/modify handling, `Cancel`-defaulting abort confirmation, and single-step completion (`Commit merge & push`, `Commit merge (local only)`, or `Apply projections`), while preserving `-j`, non-TTY, and explicit `<id>` behavior unchanged.

### Fixed

- Deduplicated `agear init` (and `apply` / `status` / `doctor`) untracked local skill notices when the same skill name appears in multiple `skillTargets` (including Windows/aliased targets), while preserving adoption conflict detection; hardened Windows path normalization (UNC/extended-length prefixes) and atomic link/copy swap and removal.
- Recognized Windows drive (`C:\...`, `C:/...`), relative backslash, and UNC paths as explicit Git remote targets in `agear doctor` and Git target validation.
- Silenced inapplicable POSIX `mode 0666` / `chmod 600` warnings for `secrets.env` on Windows (`win32`) and reported saved Windows entries as `(local-only)`.
- Supported unquoted Windows `$EDITOR` paths containing spaces (including `PATHEXT` resolution) in the TUI conflict resolver, and clarified `[e]` hunk-only vs. full-file manual edit hints.
- Made `tests/windows-links.test.mjs` and `tests/tui-conflict-resolver.test.mjs` portable on non-admin Windows without Developer Mode.

## [0.1.0] - 2026-12-17

### Added

- Git-backed multi-machine sync workspace (`init`, `sync`, `apply`, `status`, `diff`, `path`, `doctor`, `self-update`) with zero external runtime dependencies (Node.js >= 20 and Git).
- Multi-tool skill and extension projection across Claude Code, Codex, Cursor, OpenCode, OMP, Pi, DSH-TUI, and OpenClaw, with automatic skill adoption, local deletion protection, and per-machine `agear ignore`.
- Bidirectional bound-project sync (`agear project`) and upstream skill tracking (`agear add`, `agear update`, `agear upstream`).
- Per-skill local-only credential management (`agear env`, `0600` `~/.config/agear/secrets.env`), scoped runtime injection (`agear run`), and pre-commit secret scanning (`agear:allow-secret`).
- Interactive TUI dashboard with 2-step guided onboarding (`agear onboard`) and single-confirmation sync diff preview.
- AI agent integration: bundled companion skill (`agear add agear`), unified `agear resolve`, versioned `-j`/`--json` output (`schema_version: 1`), and semantic exit codes (`0`–`4`).
