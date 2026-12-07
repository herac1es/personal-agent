# Codex Subagent Plugin (`codex-subagent`)

Integrates local OpenAI Codex (`codex app-server --listen stdio://`) into Antigravity and Claude Code as a collaborative subagent and MCP toolset, with fail-closed recursion protection.

## Components

- **MCP Bridge (`mcp_config.json` -> `server/codex-mcp-server.mjs`)**: Zero-dependency Node.js stdio MCP server managing a lazy-started `codex app-server --listen stdio://` child process. Exposes `codex_dispatch`, `codex_reply`, `codex_review`, `codex_steer`, `codex_wait`, and `codex_cancel`.
- **Recursion Guard (`hooks.json` + `server/guard.mjs` + `server/pretool-guard.mjs`)**: Blocks execution if already running inside Codex (`CODEX_THREAD_ID`, `CODEX_SANDBOX`, `CODEX_CI`, `CODEX_EXEC_SERVER_URL`, `CODEX_MANAGED_BY_NPM`, `AGY_CODEX_SUBAGENT_ACTIVE`, `AGY_CODEX_DELEGATION_DEPTH`, or a `codex` ancestor process). Outbound Codex processes also propagate guard variables via `shell_environment_policy.set` and `developerInstructions`.
- **Subagent (`agents/codex.md`)**: Dedicated coordinator subagent for isolating long-running Codex collaboration from the main conversation context.
- **Rules & Skill (`rules/AGENTS.md`, `skills/codex-collab/SKILL.md`)**: Always-on delegation boundaries and on-demand collaboration runbook.

## Environment Overrides

- `CODEX_BIN`: Path to the `codex` executable (defaults to `codex` on `PATH`, with fallback to `~/.npm-global/bin/codex`).
- `CODEX_MAX_CONCURRENT_TURNS`: Max concurrent active turns (default `2`).
- `CODEX_MAX_TURN_TIMEOUT_SECONDS`: Hard per-turn timeout before sending `turn/interrupt` (default `1800`).

## Host Layout

| Component | Antigravity | Claude Code |
| :--- | :--- | :--- |
| Manifest | `plugin.json` | `.claude-plugin/plugin.json` (MCP server declared inline) |
| MCP bridge | `mcp_config.json` | `mcpServers` in manifest, env `CODEX_SUBAGENT_HOST=claude-code` |
| Recursion hook | `hooks.json` | `claude/hooks/hooks.json` (matches `codex_bridge` tools and `Agent` with `subagent_type: codex-subagent:codex`) |
| Subagent | `agents/codex.md` | `claude/agents/codex.md` |
| Skill | `skills/codex-collab` | `skills/codex-collab` (shared) |
| Rules | `rules/AGENTS.md` | Not loaded by plugins; put the equivalent in `CLAUDE.md` if needed |

`server/pretool-guard.mjs` accepts both hook payload formats. In Claude Code it prints nothing when allowing, so the normal permission prompts still apply.
