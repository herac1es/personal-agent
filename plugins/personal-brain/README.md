# Personal Brain Plugin (`personal-brain`)

A 100% local, zero-cloud, zero-dependency Node.js 22 knowledge base and memory engine for personal super-agents (Antigravity, local Codex, Claude Code, and CLI scripts).

## Core Architecture

- **Markdown (OKF v0.3) + Git as SSOT**: Your personal knowledge lives in a separate private Git repository (e.g. `https://github.com/herac1es/personal-brain.git`), never inside this plugin code repo. Every wiki page combines OKF v0.3 YAML frontmatter (`type`, `title`, `description`, `status`, `superseded_by`, `stale_after`, `sources`, `x-brain`) with GBrain's dual-section layout (`## Compiled Truth` + append-only `## Timeline`).
- **Disposable Local SQLite Index**: `.brain-index/index.sqlite` (`.gitignore`d) uses Node 22 built-in `node:sqlite` with FTS5, a hybrid CJK tokenizer (`Intl.Segmenter("zh-CN")` + sliding CJK bigrams + preserved ASCII/code sub-tokens), and deterministic link extraction (`[[wikilinks]]`, `x-brain.relations`, `superseded_by`, `sources`). Deleting `.brain-index/` and running `brain reindex --full` rebuilds 100% of the index from Markdown.
- **Agent-Native Progressive Reading**: `brain_search` returns compact L0/L1 hits (metadata, heading path, exact line numbers, snippet, `abs_path`, and `match_signals`), and `brain_read` fetches targeted L2 sections (`compiled_truth`, `timeline`, line range, or full file) plus `content_hash` for optimistic concurrency locking.
- **Fail-Closed Redaction Gate**: Every MCP write (`brain_capture`, `brain_upsert`) and Git `pre-commit` hook scans against built-in secret/PII rules plus `.brain/redaction.json` custom blocked domains and keywords.
- **Optional Encrypted Privacy Vault (`sealed`)**: Ultra-sensitive records (ID scans, banking details, medical originals) can live in a separate on-demand encrypted vault (`age` / `git-crypt` / `gocryptfs`). Even when mounted, `sealed` is excluded from default searches unless explicitly requested (`include_sealed: true`).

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

**Antigravity**:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn /home/malishen/github.com/personal-agent/plugins/personal-brain ~/.gemini/config/plugins/personal-brain
```

**Claude Code** (via `.claude-plugin/marketplace.json`):

```bash
claude plugin marketplace add /home/malishen/github.com/personal-agent
claude plugin install personal-brain@personal-agent --scope user
```

**Codex** (via `.agents/plugins/marketplace.json`):

```bash
codex plugin marketplace add /home/malishen/github.com/personal-agent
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

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs init \
  --path ~/github.com/personal-brain \
  --name main \
  --set-config
```

This creates the directory scaffold, `.brain/schema.json`, `.brain/redaction.json`, starter `profile/*` templates, the Git `pre-commit` redaction hook, `~/.config/personal-brain/config.json`, and the initial SQLite index.

### 4. Manual MCP Snippet (Optional, for Other Hosts)

Run:

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs print-mcp-config
```

### 5. Optional Encrypted Privacy Vault (`sealed`)

When you need to store ultra-sensitive documents outside the main vault, initialize a separate encrypted folder (e.g., inside a `gocryptfs` mount or `git-crypt`-protected repo):

```bash
node --no-warnings=ExperimentalWarning plugins/personal-brain/server/cli.mjs init \
  --path ~/personal-brain-sealed \
  --name sealed \
  --kind sealed \
  --set-config
```

`sealed` is marked `optional: true` in `~/.config/personal-brain/config.json`: unmounting it never breaks the main vault, and mounting it only exposes its contents when callers pass `include_sealed: true` or `vaults: ["sealed"]`.

## Configuration Overrides

- `PERSONAL_BRAIN_CONFIG`: Path to multi-vault JSON config (defaults to `~/.config/personal-brain/config.json`).
- `PERSONAL_BRAIN_ROOT`: Single-vault directory override when no config file exists.

## Running Tests

```bash
node --no-warnings=ExperimentalWarning --test plugins/personal-brain/tests/personal-brain.test.mjs
```
