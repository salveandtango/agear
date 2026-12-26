# Contributing to Agear

Thanks for helping improve Agear. This project is small on purpose: a zero-dependency Node.js CLI with a strict JSON contract for agents. Focused changes with tests are the easiest to review and merge.

## Development setup

- **Node.js >= 20** and **Git**. CI tests Node 20, 22, and 24 on Ubuntu and macOS; Node 22 LTS is a good default for local work.
- There is no `.nvmrc`, no committed lockfile, and no runtime or dev dependencies, so there is nothing to install and `npm ci` is not used here. Run the test suite directly:

```sh
git clone https://github.com/salveandtango/agear.git
cd agear
npm test
```

CI also runs `npm pack --dry-run` to verify the published file list, so run that before opening a PR that touches packaging or metadata:

```sh
npm pack --dry-run
```

Tests use the built-in `node:test` runner and should isolate `HOME`, `XDG_CONFIG_HOME`, and `XDG_STATE_HOME` with temporary directories; do not write tests that depend on your real `~/.config/agear` or `~/.local/state/agear`.

## Pull requests

- Keep PRs small and focused on one change. Do not mix refactors, docs rewrites, and behavior changes unless they are inseparable.
- Describe the motivation, what changed, and how you tested it. Mention any user-visible CLI output, exit code, or JSON field changes.
- Add a regression test for every bug fix. Tests live in `tests/*.test.mjs`.
- Run `npm test` locally before pushing. All matrix jobs (Ubuntu/macOS × Node 20/22/24) must pass.
- Update `README.md` and `README.zh-CN.md` together when commands, flags, paths, or exit codes change.

## Project conventions

- **Zero external runtime dependencies.** Agear ships with no `dependencies` or `devDependencies`; keep it that way unless there is a strong, discussed reason.
- **Never commit real secrets or personal paths.** Use placeholder values and temporary directories in tests. Secrets belong only in `~/.config/agear/secrets.env` (not in Git); scans block plaintext tokens, `.env` files, private keys, and credential files.
- **Keep the CLI contract stable.** `-j / --json` payloads use `schema_version: 1`, and exit codes are semantic: `0` success, `1` error, `2` action required, `3` secret blocked, `4` not initialized. Do not change them silently.
- **Keep docs and commands in sync.** Every command, flag, path, and exit code in the README and docs must match `agear --help` and actual CLI behavior. Verify new flags against the command's help output.
- **Tests and CI.** Follow the existing test style in `tests/*.test.mjs` (built-in `node:assert/strict` and `node:test`), and keep tests hermetic by isolating `HOME`, `XDG_CONFIG_HOME`, and `XDG_STATE_HOME`.

## Issues and security reports

- Bugs and feature requests: open a GitHub issue with the Agear version (`agear --version`), Node.js version, operating system, reproduction steps, and relevant output with secrets removed.
- Security vulnerabilities: do **not** open a public issue. Follow [SECURITY.md](SECURITY.md) and report privately through GitHub Security Advisories.
