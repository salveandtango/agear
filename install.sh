#!/bin/sh
# Unified one-line installer & upgrader for agear
# Usage (private repo via GitHub CLI):
#   gh api repos/progressive-2026/agent-sync/contents/install.sh -H "Accept: application/vnd.github.raw" | sh
#
# Optional env overrides:
#   AGEAR_CLI_REPO  GitHub owner/repo (default: progressive-2026/agent-sync)
#   AGEAR_CLI_DIR   Local checkout dir (default: ~/.local/share/agear-cli)

set -eu

REPO_SLUG="${AGEAR_CLI_REPO:-${AGENT_SYNC_CLI_REPO:-progressive-2026/agent-sync}}"
if [ -n "${AGEAR_CLI_DIR:-}" ]; then
  INSTALL_DIR="$AGEAR_CLI_DIR"
elif [ -n "${AGENT_SYNC_CLI_DIR:-}" ]; then
  INSTALL_DIR="$AGENT_SYNC_CLI_DIR"
elif [ -d "$HOME/.local/share/agear-cli/.git" ]; then
  INSTALL_DIR="$HOME/.local/share/agear-cli"
elif [ -d "$HOME/.local/share/agent-sync-cli/.git" ]; then
  INSTALL_DIR="$HOME/.local/share/agent-sync-cli"
else
  INSTALL_DIR="$HOME/.local/share/agear-cli"
fi

# Color setup (respects NO_COLOR / FORCE_COLOR / TTY)
USE_COLOR=0
if [ -n "${FORCE_COLOR:-}" ] && [ "${FORCE_COLOR}" != "0" ]; then
  USE_COLOR=1
elif [ -z "${NO_COLOR:-}" ] && [ -t 1 ] && [ "${TERM:-}" != "dumb" ]; then
  USE_COLOR=1
fi

if [ "$USE_COLOR" -eq 1 ]; then
  C_RESET="$(printf '\033[0m')"
  C_BOLD="$(printf '\033[1m')"
  C_DIM="$(printf '\033[2m')"
  C_CYAN="$(printf '\033[36m')"
  C_GREEN="$(printf '\033[32m')"
  C_YELLOW="$(printf '\033[33m')"
  C_RED="$(printf '\033[31m')"
else
  C_RESET="" C_BOLD="" C_DIM="" C_CYAN="" C_GREEN="" C_YELLOW="" C_RED=""
fi

ok()   { printf '%s✓%s %s\n' "$C_GREEN" "$C_RESET" "$1"; }
warn() { printf '%s!%s %s%s%s\n' "$C_YELLOW" "$C_RESET" "$C_YELLOW" "$1" "$C_RESET"; }
err()  { printf '%s✗%s %s%s%s\n' "$C_RED" "$C_RESET" "$C_BOLD$C_RED" "$1" "$C_RESET" >&2; }
info() { printf '%s›%s %s\n' "$C_CYAN" "$C_RESET" "$1"; }
cmd()  { printf '%s%s%s' "$C_BOLD$C_CYAN" "$1" "$C_RESET"; }

printf '\n%s%sagear installer%s %s— Git-backed sync for Agent Skills & Extensions%s\n\n' \
  "$C_BOLD" "$C_CYAN" "$C_RESET" "$C_DIM" "$C_RESET"

# 1. Check Node.js >= 24
if ! command -v node >/dev/null 2>&1; then
  err "Node.js 24+ is required, but 'node' was not found on PATH."
  printf '  %sInstall Node.js 24+ first (e.g. brew install node, or nvm install 24), then re-run.%s\n' "$C_DIM" "$C_RESET" >&2
  exit 1
fi

NODE_VER="$(node -p 'process.versions.node')"
NODE_MAJOR="$(printf '%s' "$NODE_VER" | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 24 ]; then
  err "Node.js 24+ is required (found v$NODE_VER)."
  printf '  %sUpgrade Node.js (e.g. brew upgrade node, or nvm install 24), then re-run.%s\n' "$C_DIM" "$C_RESET" >&2
  exit 1
fi
ok "Node.js v$NODE_VER"

# 2. Check git & npm
for bin in git npm; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    err "'$bin' is required on PATH."
    exit 1
  fi
done
ok "git & npm detected"

# 3. Clone or update source checkout
HAS_GH=0
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  HAS_GH=1
fi

mkdir -p "$(dirname "$INSTALL_DIR")"

if [ -d "$INSTALL_DIR/.git" ]; then
  info "Updating existing checkout in ${C_DIM}${INSTALL_DIR}${C_RESET}..."
  if [ "$HAS_GH" -eq 1 ]; then
    git -C "$INSTALL_DIR" -c credential.helper='!gh auth git-credential' pull --ff-only
  else
    git -C "$INSTALL_DIR" pull --ff-only
  fi
  ok "Updated source to latest main"
else
  rm -rf "$INSTALL_DIR"
  if [ "$HAS_GH" -eq 1 ]; then
    info "Cloning ${C_BOLD}${REPO_SLUG}${C_RESET} via GitHub CLI..."
    gh repo clone "$REPO_SLUG" "$INSTALL_DIR" -- --depth 1
  else
    info "Cloning ${C_BOLD}${REPO_SLUG}${C_RESET} via SSH..."
    if ! git clone --depth 1 "git@github.com:${REPO_SLUG}.git" "$INSTALL_DIR"; then
      err "Could not clone private repo ${REPO_SLUG}."
      printf '  %sAuthenticate first with:%s %s\n' "$C_DIM" "$C_RESET" "$(cmd 'gh auth login')" >&2
      printf '  %sOr add your SSH key to GitHub, then re-run this installer.%s\n' "$C_DIM" "$C_RESET" >&2
      exit 1
    fi
  fi
  ok "Cloned into ${C_DIM}${INSTALL_DIR}${C_RESET}"
fi

# 4. Install globally via npm
info "Installing global CLI..."
npm install -g "$INSTALL_DIR" >/dev/null
ok "Installed agear globally"

# 5. Verify PATH
if command -v agear >/dev/null 2>&1; then
  VER="$(agear --version 2>/dev/null || echo 'agear')"
  ok "Verified on PATH: ${C_BOLD}${VER}${C_RESET} ${C_DIM}($(command -v agear))${C_RESET}"
else
  NPM_BIN="$(npm prefix -g)/bin"
  warn "agear was installed to ${NPM_BIN}, which is not on your current PATH."
  printf '  %sAdd this to your shell profile (~/.zshrc or ~/.bashrc):%s\n' "$C_DIM" "$C_RESET"
  printf '  %s\n' "$(cmd "export PATH=\"${NPM_BIN}:\$PATH\"")"
fi

# 6. Clear onboarding guidance
printf '\n'
printf '%s│%s %s%sNext steps%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$C_CYAN" "$C_RESET"
printf '%s│%s %s1. Connect your skills sync repo:%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$C_RESET"
printf '%s│%s    %s\n' "$C_CYAN" "$C_RESET" "$(cmd 'agear init <your-skills-git-repo-url>')"
printf '%s│%s\n' "$C_CYAN" "$C_RESET"
printf '%s│%s %s2. Sync or organize your skills:%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$C_RESET"
printf '%s│%s    %s• New/other machine:%s  %s\n' "$C_CYAN" "$C_RESET" "$C_DIM" "$C_RESET" "$(cmd 'agear apply --adopt --migrate-legacy')"
printf '%s│%s    %s• First machine:%s      %s %s(or copy selected skills into ~/.local/state/agear/repo/skills/)%s\n' \
  "$C_CYAN" "$C_RESET" "$C_DIM" "$C_RESET" "$(cmd 'agear import skills --link')" "$C_DIM" "$C_RESET"
printf '%s│%s\n' "$C_CYAN" "$C_RESET"
printf '%s│%s %s3. Check status & local skills health anytime:%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$C_RESET"
printf '%s│%s    %s\n\n' "$C_CYAN" "$C_RESET" "$(cmd 'agear status')"
