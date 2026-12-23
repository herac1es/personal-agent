# Personal Brain Plugin (`personal-brain`)

A 100% local, zero-cloud, zero-dependency Node.js (`>= 22.13`) knowledge base and memory engine for personal super-agents (Antigravity, local Codex, Claude Code, and CLI scripts).

## Core Architecture

- **Markdown (OKF v0.3) + Git as SSOT (Plugin as Architecture Blueprint)**: Your personal knowledge lives in a separate private Git repository (your own `personal-brain` vault anywhere on disk), never inside this plugin code repo. This plugin is the single source of truth for the Vault architecture (`templates/vault/`): `init` scaffolds a complete first-class Vault (including `AGENTS.md`, `README.md`, a thin `scripts/bootstrap.sh` launcher, OKF schema, starter `profile/*`, Git repo, and `pre-commit` hook), and `upgrade` syncs future architecture improvements into existing Vaults without touching personal notes. Every wiki page combines OKF v0.3 YAML frontmatter (`type`, `title`, `description`, `status`, `superseded_by`, `stale_after`, `sources`, `x-brain`) with GBrain's dual-section layout (`## Compiled Truth` + append-only `## Timeline`).
- **Disposable Local SQLite Index**: `.brain-index/index.sqlite` (`.gitignore`d) uses Node 22 built-in `node:sqlite` with FTS5, a hybrid CJK tokenizer (`Intl.Segmenter("zh-CN")` + sliding CJK bigrams + preserved ASCII/code sub-tokens), and deterministic link extraction (`[[wikilinks]]`, `x-brain.relations`, `superseded_by`, `sources`). Deleting `.brain-index/` and running `brain reindex --full` rebuilds 100% of the index from Markdown.
- **Agent-Native Progressive Reading**: `brain_search` returns compact L0/L1 hits (metadata, heading path, exact line numbers, snippet, `abs_path`, and `match_signals`), and `brain_read` fetches targeted L2 sections (`compiled_truth`, `timeline`, line range, or full file) plus `content_hash` for optimistic concurrency locking.
- **Fail-Closed Redaction Gate**: Every MCP write (`brain_capture`, `brain_upsert`), Git commit (both staged index blobs and commit messages, backed by a fail-closed `pre-commit` hook), and outgoing `git_push` / `git_create_pr` (commit blobs including merge resolutions, commit messages, and PR title/body) checks built-in secret/PII rules (including JWT, Bearer tokens, and URL credentials) plus `.brain/redaction.json` and optional gitignored `.brain/redaction.local.json` overrides (`blocked_domains`, `blocked_repos`, `blocked_people`, `blocked_keywords`, `custom_regexes`, and match-scoped `allowlist_patterns`).
- **Optional Encrypted Privacy Vault (`sealed`)**: Ultra-sensitive records (ID scans, banking details, medical originals) should live inside an encrypted filesystem volume (`gocryptfs`, APFS encrypted volume, or LUKS) so both Markdown files and `.brain-index/index.sqlite` stay encrypted at rest (do not rely on `git-crypt` alone, which leaves unlocked working-tree files and SQLite plaintext). Even when mounted, `sealed` is excluded from default searches and unqualified reads unless explicitly targeted (`include_sealed: true` or `vault: "sealed"`).

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `brain_bootstrap` | Load bounded hot `profile/*` summary (default <= 200 lines) + mounted vault status/stats |
| `brain_search` | CJK-friendly BM25 + exact-match L0/L1 search with domain/type/status/date filters |
| `brain_read` | Progressive L2 reader (`compiled_truth` / `timeline` / line range / `full`) returning `content_hash` and `abs_path` |
| `brain_graph` | 1–2 hop deterministic link traversal (`[[wikilinks]]`, `relations`, `supersedes`, `cites`) |
| `brain_capture` | Low-friction append to `episodic/` or `quarantine/` with Redaction Gate + idempotency key |
| `brain_upsert` | Structured OKF v0.3 create/update under `wiki/` or `playbooks/` with optimistic lock & Timeline preservation |
| `brain_maintain` | `status`, `lint`, `reindex`, plus safe Git/PR versioning (`git_status`, `git_diff`, `git_log`, `git_branch`, `git_commit` with scoped `paths`/`branch`, `git_revert`, `git_push`, `git_create_pr`, `git_sync`) |

## Quick Start

### Option A: One-Click Zero-to-One Bootstrap (Recommended for Agents & New Users)

If you only have this `personal-agent` repository and want to create your own private Personal Brain Vault from scratch (or link an existing Vault on a new machine), run the unified bootstrap script from the `personal-agent` root:

```bash
./plugins/personal-brain/scripts/bootstrap.sh --vault-dir ~/personal-brain --test
```

What this does idempotently:
1. Verifies `git` and `Node.js >= 22.13` (with built-in `node:sqlite`).
2. Scaffolds missing Vault directories and templates from `templates/vault/` (`AGENTS.md`, `README.md`, thin `scripts/bootstrap.sh`, `.gitignore`, `.brain/schema.json`, `.brain/redaction.json`, starter `profile/*.md`), runs `git init -b main` if not yet a Git repository, installs the `.git/hooks/pre-commit` redaction hook, writes `~/.config/personal-brain/config.json`, and builds the local SQLite CJK index.
3. Installs the `personal-brain` plugin into detected hosts (`antigravity`, `claude`, `codex`; customize via `--hosts`).
4. Optionally runs the unit/MCP test suite (`--test`) and verifies live `status`.

**Agent Zero-to-One Onboarding Flow**: When a user hands this repo to an Agent and says *"Set up my personal brain"*:
1. Confirm the desired Vault path (default: sibling `../personal-brain` or `~/personal-brain`).
2. Run `./plugins/personal-brain/scripts/bootstrap.sh --vault-dir <path> --test`.
3. Remind the user to restart/open a new session to activate the `personal_brain` MCP tools.
4. In the activated session, ask 3–5 concise questions (role/goals, collaboration preferences, current focus, optional work redaction domains for gitignored `.brain/redaction.local.json`), update `profile/*` via `brain_upsert`, and create the initial local Git commit via `brain_maintain(action: "git_commit")`. Adding a private Git remote (and optional branch protection on `main`) is completely optional and can be done anytime.

> Every Vault scaffolded by this plugin includes a lightweight `scripts/bootstrap.sh` launcher (zero host-specific logic) that clones/updates `personal-agent` and delegates to `plugins/personal-brain/scripts/bootstrap.sh`, so moving your Vault to a new machine is also a single `./scripts/bootstrap.sh` command.

### Option B: Manual Step-by-Step Setup

#### 1. Install Plugin (Antigravity / Claude Code / Codex)

Run from the root of your local `personal-agent` clone:

**Antigravity**:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/personal-brain" ~/.gemini/config/plugins/personal-brain
```

**Claude Code** (via `.claude-plugin/marketplace.json`):

```bash
claude plugin marketplace add "$(pwd)"
claude plugin install personal-brain@personal-agent --scope user
```

**Codex** (via `.agents/plugins/marketplace.json`):

```bash
codex plugin marketplace add "$(pwd)"
codex plugin add personal-brain@personal-agent
```

#### 2. Host Layout

| Component | Antigravity | Claude Code | Codex | Any Other MCP + Skills Harness |
| :--- | :--- | :--- | :--- | :--- |
| Manifest | `plugin.json` | `.claude-plugin/plugin.json` | `.codex-plugin/plugin.json` | Register `skills/` + MCP config (`cli.mjs print-mcp-config`) |
| MCP server | `mcp_config.json` | Inline `mcpServers` | `.codex-plugin/mcp.json` (`cwd: "."`) | `node server/brain-mcp-server.mjs` |
| Skills (unified entrypoints) | `brain-recall`, `brain-capture`, `brain-dream` | Shared `skills/` | Shared `skills/` | Shared `skills/` |
| Default behavior & safety | Standard Skills + self-describing MCP (`tools/list`, `readOnlyHint` annotations, `initialize.instructions`) — zero host-specific rule hooks | Same | Same | Same |

#### 3. Initialize Your Private Vault

Pass the actual path where your vault lives (no directory path is hardcoded in the plugin):

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs init \
  --path /path/to/your/personal-brain \
  --name main \
  --set-config
```

This renders the full Vault template (`templates/vault/`): directory scaffold, `.gitignore`, `.brain/schema.json` (with `templateVersion`), `.brain/redaction.json`, `AGENTS.md`, `README.md`, thin `scripts/bootstrap.sh`, starter `profile/*` templates, initializes Git (`main`, disable with `--no-git-init`), installs the Git `pre-commit` redaction hook, writes `~/.config/personal-brain/config.json`, and builds the initial SQLite index. Running `init --path <new-dir> --set-config` later updates the config and is picked up automatically on the next MCP call without restarting the server.

#### 4. Upgrade Existing Vault Templates (Architecture Evolution)

When the Vault architecture evolves in `personal-agent`, `status` and `lint` surface `template.outdated: true` (`current_version < latest_version` or missing managed files). Sync managed governance/scaffold files (`AGENTS.md`, `README.md`, `scripts/bootstrap.sh`, additive `.gitignore`, non-destructive `.brain/schema.json` merge) into any existing Vault without ever touching user data (`profile/`, `wiki/`, `episodic/`, `playbooks/`, `quarantine/`, `raw/`, `.brain/redaction.local.json`):

```bash
# Preview planned creates/updates first
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs upgrade --dry-run

# Apply template upgrades (review with `git diff` in your Vault before committing)
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs upgrade
```

#### 5. Manual MCP Snippet (Optional, for Other Hosts)

Run (optionally pinning `--vault-path` or `--config`):

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs print-mcp-config [--vault-path /path/to/your/personal-brain]
```

#### 6. Optional Encrypted Privacy Vault (`sealed`)

When you need to store ultra-sensitive documents outside the main vault, initialize a separate vault inside an encrypted filesystem volume (such as `gocryptfs`, an encrypted APFS disk image, or LUKS) so both Markdown notes and `.brain-index/index.sqlite` remain encrypted at rest:

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs init \
  --path /path/to/your/personal-brain-sealed \
  --name sealed \
  --kind sealed \
  --set-config
```

`sealed` is marked `optional: true` in `~/.config/personal-brain/config.json`: unmounting it never breaks the main vault, and mounting it only exposes its contents when callers pass `include_sealed: true` or `vaults: ["sealed"]`.

## Vault Path Resolution (No Hardcoded Paths)

Vault paths are resolved dynamically in the following order:

1. Explicit CLI `--vault-path <dir>` (or programmatic `options.vaultPath` / `options.vaults`)
2. Explicit `--config <file>` or `PERSONAL_BRAIN_CONFIG` environment variable
3. `PERSONAL_BRAIN_ROOT` environment variable (overrides the default config file)
4. Default config file (`~/.config/personal-brain/config.json`, written by `init --path <dir> --set-config`)
5. Auto-detection from `process.cwd()` (walks upward for `.brain/schema.json` or `.brain/redaction.json`) or an already-initialized sibling `../personal-brain` directory

If none is found, the MCP server still starts cleanly and returns `VAULT_NOT_CONFIGURED` until a vault path is specified.

## Running Tests

```bash
node --no-warnings=ExperimentalWarning --test plugins/personal-brain/tests/personal-brain.test.mjs
```
