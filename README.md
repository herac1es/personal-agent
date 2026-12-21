# personal-agent

Personal Antigravity / Claude Code plugins and agent customizations.

## Plugins

- [`plugins/codex-subagent`](./plugins/codex-subagent/README.md): Local OpenAI Codex collaborator plugin for Antigravity and Claude Code, communicating over `codex app-server --listen stdio://` via a zero-dependency Node.js MCP bridge with fail-closed recursion guards.
- [`plugins/personal-brain`](./plugins/personal-brain/README.md): 100% local, zero-cloud personal super-agent knowledge base plugin (OKF v0.3 Markdown + Git SSOT, disposable SQLite CJK FTS5 index, deterministic wikilink graph, fail-closed redaction gate, 7 MCP tools, and Dream Cycle skills).

## Local Installation (Antigravity)

Symlink plugin directories into `~/.gemini/config/plugins/` so edits in this repository take effect directly:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/codex-subagent" ~/.gemini/config/plugins/codex-subagent
ln -sfn "$(pwd)/plugins/personal-brain" ~/.gemini/config/plugins/personal-brain
```

> Keep `codex-subagent` strictly under `~/.gemini/config/plugins/` rather than syncing it into `~/.codex/` so native Codex sessions never discover or invoke it.

## Local Installation (Claude Code)

This repository is also a Claude Code plugin marketplace (`.claude-plugin/marketplace.json`):

```bash
claude plugin marketplace add "$(pwd)"
claude plugin install codex-subagent@personal-agent --scope user
```

After editing plugin files, run `claude plugin marketplace update personal-agent` and restart the session.
