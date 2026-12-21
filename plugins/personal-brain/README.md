# Personal Brain Plugin (`personal-brain`)

A 100% local, zero-cloud, zero-dependency Node.js (`>= 22.13`) knowledge base and memory engine for personal super-agents (Antigravity, local Codex, Claude Code, and CLI scripts).

## Core Architecture

- **Markdown (OKF v0.3) + Git as SSOT**: Your personal knowledge lives in a separate private Git repository (your own `personal-brain` vault anywhere on disk), never inside this plugin code repo. Every wiki page combines OKF v0.3 YAML frontmatter (`type`, `title`, `description`, `status`, `superseded_by`, `stale_after`, `sources`, `x-brain`) with GBrain's dual-section layout (`## Compiled Truth` + append-only `## Timeline`).
- **Disposable Local SQLite Index**: `.brain-index/index.sqlite` (`.gitignore`d) uses Node 22 built-in `node:sqlite` with FTS5, a hybrid CJK tokenizer (`Intl.Segmenter("zh-CN")` + sliding CJK bigrams + preserved ASCII/code sub-tokens), and deterministic link extraction (`[[wikilinks]]`, `x-brain.relations`, `superseded_by`, `sources`). Deleting `.brain-index/` and running `brain reindex --full` rebuilds 100% of the index from Markdown.
- **Agent-Native Progressive Reading**: `brain_search` returns compact L0/L1 hits (metadata, heading path, exact line numbers, snippet, `abs_path`, and `match_signals`), and `brain_read` fetches targeted L2 sections (`compiled_truth`, `timeline`, line range, or full file) plus `content_hash` for optimistic concurrency locking.
- **Fail-Closed Redaction Gate**: Every MCP write (`brain_capture`, `brain_upsert`), Git `pre-commit` hook (scanning actual staged index blobs), and outgoing `git_push` / `git_create_pr` (scanning outgoing commit blobs including merge resolutions) checks built-in secret/PII rules plus `.brain/redaction.json` and optional gitignored `.brain/redaction.local.json` overrides.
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

### 1. Install Plugin (Antigravity / Claude Code / Codex)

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

### 2. Host Layout

| Component | Antigravity | Claude Code | Codex |
| :--- | :--- | :--- | :--- |
| Manifest | `plugin.json` | `.claude-plugin/plugin.json` | `.codex-plugin/plugin.json` |
| MCP server | `mcp_config.json` | Inline `mcpServers` in `.claude-plugin/plugin.json` | `.codex-plugin/mcp.json` (`cwd: "."`) |
| Skills | `skills/brain-capture`, `skills/brain-dream` | Shared `skills/` | Shared `skills/` |
| Rules | `rules/AGENTS.md` | Optional: copy summary into `~/.claude/CLAUDE.md` | Optional: copy summary into `~/.codex/AGENTS.md` |

### 3. Initialize Your Private Vault

Pass the actual path where your vault lives (no directory path is hardcoded in the plugin):

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs init \
  --path /path/to/your/personal-brain \
  --name main \
  --set-config
```

This creates the directory scaffold, `.brain/schema.json`, `.brain/redaction.json`, starter `profile/*` templates, the Git `pre-commit` redaction hook, `~/.config/personal-brain/config.json` pointing to your actual vault path, and the initial SQLite index. Running `init --path <new-dir> --set-config` later updates the config and is picked up automatically on the next MCP call without restarting the server.

### 4. Manual MCP Snippet (Optional, for Other Hosts)

Run (optionally pinning `--vault-path` or `--config`):

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs print-mcp-config [--vault-path /path/to/your/personal-brain]
```

### 5. Optional Encrypted Privacy Vault (`sealed`)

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
