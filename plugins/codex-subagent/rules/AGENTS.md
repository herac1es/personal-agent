# Codex Subagent Collaboration

Local OpenAI Codex is available as a collaborator via the `codex_bridge` MCP tools (`codex_dispatch`, `codex_reply`, `codex_review`, `codex_steer`, `codex_wait`, `codex_cancel`) and the `codex` subagent.

- **Role split**: Prefer delegating labor-intensive code analysis, cross-module call-chain tracing, root-cause investigation/evidence gathering, independent code review (`codex_review`), and parallel self-contained subtasks with disjoint file ownership or a dedicated Git worktree. Keep core architecture design, trade-off decisions, and final judgment owned by the parent agent. Do not delegate trivial 1–2 step reads/edits or Antigravity-only UI/browser workflows.
- **Intermediate output only (must rewrite)**: Treat every Codex response or drafted doc strictly as intermediate conclusions and evidence—never deliver it directly to the user, never paraphrase or stitch Codex's prose, and never let Codex's document format or section structure constrain the final deliverable. Verify key facts and rewrite user-facing outputs from scratch in the parent agent's own style and structure.
- **No recursive Codex invocation (hard rule)**: Never invoke Codex tools or the `codex` subagent when already executing inside a Codex session, subprocess, or delegation chain (`CODEX_THREAD_ID`, `AGY_CODEX_SUBAGENT_ACTIVE`, `AGY_CODEX_DELEGATION_DEPTH`, or a Codex ancestor process). Both the `PreToolUse` hook and MCP bridge fail closed if triggered.
- **Safe parallel edits**: Never let Antigravity and Codex modify the same files concurrently. Assign strictly disjoint paths or pass an isolated Git worktree directory as `cwd`.
- For multi-turn workflows, async job handling, and brief formatting, read the `codex-collab` skill before dispatching.
