# personal-agent

Personal Antigravity plugins and agent customizations.

## Plugins

- [`plugins/codex-subagent`](./plugins/codex-subagent/README.md): Local OpenAI Codex collaborator plugin for Antigravity, communicating over `codex app-server --listen stdio://` via a zero-dependency Node.js MCP bridge with fail-closed recursion guards.

## Local Installation (Antigravity)

Symlink a plugin directory into `~/.gemini/config/plugins/` so edits in this repository take effect directly:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/codex-subagent" ~/.gemini/config/plugins/codex-subagent
```

> Keep `codex-subagent` strictly under `~/.gemini/config/plugins/` rather than syncing it into `~/.codex/` so native Codex sessions never discover or invoke it.
