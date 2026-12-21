#!/usr/bin/env bash
set -euo pipefail

# Unified one-click bootstrap for personal-brain (Zero-to-One creation OR existing Vault recovery).
# Safe to re-run idempotently: never overwrites existing Markdown notes or custom .brain/ configs.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
AGENT_DIR="$(cd "$PLUGIN_DIR/../.." && pwd)"
VAULT_DIR="${PERSONAL_BRAIN_ROOT:-$(dirname "$AGENT_DIR")/personal-brain}"
VAULT_NAME="main"
VAULT_KIND="main"
AGENT_REPO_URL="${PERSONAL_AGENT_REPO:-}"
CONFIG_FILE="${PERSONAL_BRAIN_CONFIG:-}"
HOSTS="auto"
DO_GIT_INIT=1
DO_TEST=0

usage() {
  cat <<'EOF'
Usage: ./plugins/personal-brain/scripts/bootstrap.sh [options]

Bootstrap a brand-new or existing personal-brain Vault, install the plugin into
local Agent hosts (Antigravity / Claude Code / Codex), and verify status.

Options:
  --vault-dir <dir>     Target personal-brain Vault directory
                        (default: $PERSONAL_BRAIN_ROOT or sibling ../personal-brain)
  --vault-name <name>   Vault name in config (default: main)
  --vault-kind <kind>   Vault kind: main | sealed (default: main)
  --agent-dir <dir>     Override local personal-agent repo path (default: auto-detected)
  --agent-repo <url>    Git URL recorded into newly scaffolded Vault templates
  --config <file>       Custom personal-brain config JSON path
                        (default: ~/.config/personal-brain/config.json)
  --hosts <list>        Hosts to install plugin into:
                        auto (default: install for every detected host)
                        all  (antigravity,claude,codex)
                        none (skip host plugin installation)
                        or comma-separated subset, e.g. antigravity,codex
  --no-git-init         Do not automatically run git init if the target Vault is not a Git repo
  --test                Also run personal-brain unit/MCP tests after setup
  -h, --help            Show this help message
EOF
}

require_arg() {
  if [[ -z "${2:-}" ]]; then
    echo "[bootstrap] ERROR: Option $1 requires a value." >&2
    usage >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --*=*) set -- "${1%%=*}" "${1#*=}" ${2+"${@:2}"} ;;
  esac
  case "$1" in
    --vault-dir)
      require_arg "$1" "${2:-}"
      VAULT_DIR="$2"
      shift 2
      ;;
    --vault-name)
      require_arg "$1" "${2:-}"
      VAULT_NAME="$2"
      shift 2
      ;;
    --vault-kind)
      require_arg "$1" "${2:-}"
      VAULT_KIND="$2"
      shift 2
      ;;
    --agent-dir)
      require_arg "$1" "${2:-}"
      AGENT_DIR="$2"
      shift 2
      ;;
    --agent-repo)
      require_arg "$1" "${2:-}"
      AGENT_REPO_URL="$2"
      shift 2
      ;;
    --config)
      require_arg "$1" "${2:-}"
      CONFIG_FILE="$2"
      shift 2
      ;;
    --hosts)
      require_arg "$1" "${2:-}"
      HOSTS="$2"
      shift 2
      ;;
    --no-git-init)
      DO_GIT_INIT=0
      shift
      ;;
    --test)
      DO_TEST=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[bootstrap] Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "$VAULT_KIND" != "main" && "$VAULT_KIND" != "sealed" ]]; then
  echo "[bootstrap] ERROR: Invalid --vault-kind \"$VAULT_KIND\". Allowed: main, sealed." >&2
  exit 1
fi

validate_hosts() {
  if [[ "$HOSTS" == "auto" || "$HOSTS" == "all" || "$HOSTS" == "none" ]]; then
    return 0
  fi
  local IFS=","
  local token
  for token in $HOSTS; do
    case "$token" in
      antigravity|claude|codex) ;;
      *)
        echo "[bootstrap] ERROR: Invalid --hosts token \"$token\". Allowed: auto, all, none, or comma-separated subset of antigravity,claude,codex." >&2
        exit 1
        ;;
    esac
  done
}
validate_hosts

log() {
  printf '[bootstrap] %s\n' "$*"
}

warn() {
  printf '[bootstrap] WARN: %s\n' "$*" >&2
}

# 1. Verify prerequisites (Node >= 22.13 with built-in node:sqlite + git)
if ! command -v git >/dev/null 2>&1; then
  echo "[bootstrap] ERROR: git is required." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[bootstrap] ERROR: Node.js >= 22.13 (with built-in node:sqlite) is required (found none)." >&2
  exit 1
fi

if ! node --no-warnings=ExperimentalWarning -e "import('node:sqlite').then(() => process.exit(0), () => process.exit(1))" >/dev/null 2>&1; then
  echo "[bootstrap] ERROR: Node.js >= 22.13 with built-in node:sqlite is required (found $(node -v))." >&2
  exit 1
fi
log "Runtime OK: node $(node -v), git $(git --version | awk '{print $3}')"

# Expand leading ~ and resolve AGENT_DIR, then locate CLI script
if [[ "$AGENT_DIR" == "~" ]]; then
  AGENT_DIR="$HOME"
elif [[ "$AGENT_DIR" == "~/"* ]]; then
  AGENT_DIR="$HOME/${AGENT_DIR#~/}"
fi
AGENT_DIR="$(cd "$AGENT_DIR" && pwd)"
PLUGIN_DIR="$AGENT_DIR/plugins/personal-brain"
CLI_SCRIPT="$PLUGIN_DIR/server/cli.mjs"

if [[ ! -f "$CLI_SCRIPT" ]]; then
  echo "[bootstrap] ERROR: personal-brain plugin CLI not found at $CLI_SCRIPT" >&2
  exit 1
fi

# Expand leading ~ in VAULT_DIR
if [[ "$VAULT_DIR" == "~" ]]; then
  VAULT_DIR="$HOME"
elif [[ "$VAULT_DIR" == "~/"* ]]; then
  VAULT_DIR="$HOME/${VAULT_DIR#~/}"
fi

# Guard against accidentally registering a temporary Git linked worktree as global vault
if [[ -f "$VAULT_DIR/.git" ]]; then
  GIT_COMMON_RAW="$(cd "$VAULT_DIR" && git rev-parse --git-common-dir 2>/dev/null || true)"
  PRIMARY_VAULT=""
  if [[ -n "$GIT_COMMON_RAW" ]]; then
    PRIMARY_VAULT="$(cd "$VAULT_DIR" && cd "$GIT_COMMON_RAW/.." && pwd)"
  fi
  echo "[bootstrap] ERROR: Refusing to register a linked Git worktree ($VAULT_DIR) as the global vault." >&2
  if [[ -n "$PRIMARY_VAULT" ]]; then
    echo "[bootstrap] Run bootstrap from the primary vault checkout instead: $PRIMARY_VAULT" >&2
  fi
  exit 1
fi

mkdir -p "$VAULT_DIR"
VAULT_DIR="$(cd "$VAULT_DIR" && pwd)"

# 2. Initialize vault scaffold, Git repo (if needed), pre-commit hook, config, and SQLite index
log "Configuring vault ($VAULT_DIR), pre-commit hook, and SQLite CJK index..."
INIT_ARGS=(
  "$CLI_SCRIPT"
  init
  --path "$VAULT_DIR"
  --name "$VAULT_NAME"
  --kind "$VAULT_KIND"
  --set-config
)
if [[ -n "$AGENT_REPO_URL" ]]; then
  INIT_ARGS+=(--agent-repo "$AGENT_REPO_URL")
fi
if [[ "$DO_GIT_INIT" -eq 0 ]]; then
  INIT_ARGS+=(--no-git-init)
fi
if [[ -n "$CONFIG_FILE" ]]; then
  INIT_ARGS+=(--config "$CONFIG_FILE")
fi
node --no-warnings=ExperimentalWarning "${INIT_ARGS[@]}" >/dev/null

# 3. Install plugin into target agent hosts
should_install_host() {
  local target="$1"
  if [[ "$HOSTS" == "none" ]]; then
    return 1
  fi
  if [[ "$HOSTS" == "all" ]]; then
    return 0
  fi
  if [[ "$HOSTS" == "auto" ]]; then
    case "$target" in
      antigravity) [[ -d "$HOME/.gemini" ]] && return 0 || return 1 ;;
      claude)      command -v claude >/dev/null 2>&1 && return 0 || return 1 ;;
      codex)       command -v codex >/dev/null 2>&1 && return 0 || return 1 ;;
    esac
  fi
  [[ ",$HOSTS," == *",$target,"* ]]
}

INSTALLED_HOSTS=()

if should_install_host "antigravity"; then
  log "Installing Antigravity plugin symlink..."
  mkdir -p "$HOME/.gemini/config/plugins"
  ln -sfn "$PLUGIN_DIR" "$HOME/.gemini/config/plugins/personal-brain"
  INSTALLED_HOSTS+=("antigravity")
fi

if should_install_host "claude"; then
  if command -v claude >/dev/null 2>&1; then
    log "Installing Claude Code marketplace and personal-brain plugin..."
    claude plugin marketplace add "$AGENT_DIR" >/dev/null 2>&1 || \
      claude plugin marketplace update personal-agent >/dev/null 2>&1 || true
    claude plugin install personal-brain@personal-agent --scope user >/dev/null
    INSTALLED_HOSTS+=("claude-code")
  else
    warn "claude CLI not found; skipped Claude Code installation"
  fi
fi

if should_install_host "codex"; then
  if command -v codex >/dev/null 2>&1; then
    log "Installing Codex marketplace and personal-brain plugin..."
    codex plugin marketplace add "$AGENT_DIR" --json >/dev/null 2>&1 || true
    codex plugin add personal-brain@personal-agent --json >/dev/null
    INSTALLED_HOSTS+=("codex")
  else
    warn "codex CLI not found; skipped Codex installation"
  fi
fi

# 4. Optional engine test suite
if [[ "$DO_TEST" -eq 1 ]]; then
  log "Running personal-brain test suite..."
  node --no-warnings=ExperimentalWarning --test "$PLUGIN_DIR/tests/personal-brain.test.mjs"
fi

# 5. Verify live vault status (target the exact vault and config just written)
DISPLAY_CONFIG="${CONFIG_FILE:-$HOME/.config/personal-brain/config.json}"
log "Verifying live vault status..."
node --no-warnings=ExperimentalWarning "$CLI_SCRIPT" status \
  --vault "$VAULT_NAME" \
  --config "$DISPLAY_CONFIG"

log "Bootstrap complete."
log "  Vault path:       $VAULT_DIR"
log "  Plugin repo:      $AGENT_DIR"
log "  Global config:    $DISPLAY_CONFIG"
if [[ "${#INSTALLED_HOSTS[@]}" -gt 0 ]]; then
  log "  Installed hosts:  ${INSTALLED_HOSTS[*]}"
else
  log "  Installed hosts:  none (run with --hosts antigravity,claude,codex or use print-mcp-config)"
fi
log "Restart or open a new session in Antigravity / Claude Code / Codex to activate the personal_brain MCP tools."
