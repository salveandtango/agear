# Security Policy

Agear is a local CLI. It has no hosted cloud service, no background daemon, and no account system. Your skills, configurations, and credentials stay on your machine and in the Git remote you configure.

## Supported versions

Security fixes are provided for the latest published release only.

| Version | Supported |
| --- | --- |
| Latest `0.1.x` release | Yes |
| Older releases | No |

The current release is listed on [npm](https://www.npmjs.com/package/@salveandtango/agear) and in the [GitHub releases](https://github.com/salveandtango/agear/releases).

## Reporting a vulnerability

Please report security issues privately through GitHub Security Advisories: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/salveandtango/agear/security/advisories/new)).

Do not open a public issue with exploit details, tokens, `.env` contents, or other real secrets. Include the affected version, reproduction steps, expected impact, and any logs with secrets removed.

The maintainer aims to acknowledge a report within a few days, keep you updated while investigating, and coordinate disclosure with you once a fix is available. Please allow a reasonable window before publishing details.

## Security model and boundaries

- **No hosted backend.** Agear does not run a cloud service or background daemon and does not upload your skills or repository to a third party. It reads and writes local files and talks to the Git remote you configure. When installed from npm and run in an interactive terminal, it may check npm for a newer CLI version; set `AGEAR_NO_UPDATE_CHECK=1` to disable that check.
- **Secrets stay local.** Real credential values live in `~/.config/agear/secrets.env` with mode `0600` and are never committed to Git. Declare variable names in a skill or with `agear env add`, store values through `agear env setup` / `agear env set`, and run the skill via `agear run --skill <skill-id> -- <cmd>` (or `agear run -p <profile> -- <cmd>`). Agear injects only the declared variables into that child process.
- **Secret scanning before Git.** Before committing or pushing, `agear sync` scans changed files, including newly adopted skills, bound-project edits, and upstream updates. Adoption and conflict resolution scan before writing as well. Plaintext tokens, `.env` files, private keys, and credential files are blocked with `SECRET_DETECTED` and exit code `3`. The scan is pattern-based and best-effort: it is a safety net, not a guarantee.
- **False-positive allowlists.** Verified documentation examples or harmless test fixtures can be exempted with an inline `agear:allow-secret` comment on the matched line, or an entry under `allowSecrets` in `$(agear path)/sync.json` (`{ "file": "<path>", "rule": "<rule>" }`). Allowlists suppress detection for the matched line or file/rule pair, so review them carefully and never use them for real credentials.
- **Not a privilege sandbox.** Per-profile and per-skill injection reduces accidental exposure in logs, crash dumps, and unrelated child processes, but it does not isolate privileges. An agent or process that already has shell access on your machine can read `~/.config/agear/secrets.env`, your sync repository, and anything else your user account can access. Agear cannot stop a compromised or malicious agent from using credentials you make available to it.
- **Git and GitHub access.** Agear relies on your local `git` and `gh` tooling. Credentials for your Git remote are handled by that tooling and are not stored by Agear.

## Out of scope

- Vulnerabilities in third-party AI agents, Git hosts, or skill sources you choose to sync.
- Secrets leaked outside Agear's scan and commit flow, such as commits created directly with plain `git` or data pushed to other tools.
- Attacks that require your user account or local shell access to already be compromised.
