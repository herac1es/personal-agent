---
name: codex-collab
description: Orchestrate collaboration with local OpenAI Codex as a subagent via the codex_bridge MCP tools (codex_dispatch, codex_reply, codex_review, codex_steer, codex_wait, codex_cancel). Use when delegating independent coding, testing, root-cause analysis, or second-opinion code review tasks to local Codex.
---

# Codex Subagent Collaboration Guide

This plugin connects the host agent (Antigravity or Claude Code) to a managed local `codex app-server --listen stdio://` process via the `codex_bridge` MCP server.

## Hard Recursion Guard

Never call any Codex tool or launch the `codex` subagent if the current execution is already running inside Codex (`CODEX_THREAD_ID`, `CODEX_SANDBOX`, `AGY_CODEX_SUBAGENT_ACTIVE=1`, `AGY_CODEX_DELEGATION_DEPTH>=1`, or a `codex` ancestor process). Both `hooks.json` (`PreToolUse`) and `codex-mcp-server.mjs` enforce this fail-closed and return `CODEX_RECURSION_BLOCKED`.

## Choosing the Right Entry Point

| Scenario | Recommended entry point |
| :--- | :--- |
| Second-opinion review of uncommitted diff, branch diff, or commit | Call `codex_review` directly (`target_type`: `uncommittedChanges`, `baseBranch`, `commit`, or `custom`). |
| Focused single-turn or quick follow-up task | Call `codex_dispatch` (and `codex_reply` with returned `thread_id`). |
| Long-running, multi-turn, or background parallel task | Invoke subagent `codex` (or call `codex_dispatch` with `wait_seconds: 0`, then track with `codex_wait` / `codex_steer` / `codex_cancel`). |

Do **not** delegate:
- Trivial 1–2 step file reads or tiny edits (delegation overhead exceeds direct execution).
- Tasks requiring host-native tools (built-in browser UI automation, artifacts, interactive questions to the user).
- Edits to files the parent agent is modifying at the same time (split file ownership or create a dedicated Git worktree first and pass it as `cwd`).

## Defaults & Overrides

- **Sandbox & approval policy**: Omitting `sandbox` and `approval_policy` inherits the user's global `~/.codex/config.toml` settings. For strictly read-only audits or reviews where no file writes should occur, you may explicitly pass `sandbox: "read-only"`.
- **Session persistence**: Defaults to `ephemeral: true` so delegated subagent threads do not clutter the user's normal `codex resume` history. Pass `ephemeral: false` only when the user explicitly wants to inspect or resume the thread later in Codex TUI.
- **Codex hooks**: User-configured `~/.codex/hooks.json` remains enabled as configured in `~/.codex/config.toml`.
- **Concurrency & timeout**: Up to 2 concurrent active turns by default (`CODEX_MAX_CONCURRENT_TURNS`) and 1800s hard turn timeout (`CODEX_MAX_TURN_TIMEOUT_SECONDS`).

## Writing a High-Signal Brief

Codex starts with a fresh thread and does **not** see the host conversation history. Every `codex_dispatch` prompt should include:
1. **Concrete goal** and expected output format (use `output_schema` when strict JSON is useful).
2. **Exact file paths / directories** in scope and explicit **out-of-scope boundaries**.
3. **Verification expectations** (which tests/checks Codex should run and report, or explicitly say read-only / no edits).
4. **Constraints** (coding conventions, version constraints, no unrelated refactors).

## Handling Long-Running Turns

1. `codex_dispatch`, `codex_reply`, and `codex_review` wait up to `wait_seconds` (default `120`, max `300`; `0` returns immediately).
2. If the turn is still running when `wait_seconds` elapses, the tool returns `status: "running"` along with `job_id`, `thread_id`, `turn_id`, and `progress_summary`.
3. While running:
   - Call `codex_wait(job_id, wait_seconds)` to wait for completion (set `include_diff: true` once completed if you want the aggregated unified diff).
   - Call `codex_steer(job_id, message)` to course-correct mid-turn without losing thread context.
   - Call `codex_cancel(job_id)` to send `turn/interrupt` cleanly.
4. Always review `changed_files`, `errors`, and `blocked_events` in the returned payload before reporting completion to the user.
