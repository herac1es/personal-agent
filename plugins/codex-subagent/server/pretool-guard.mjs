#!/usr/bin/env node
import { detectCodexExecution } from "./guard.mjs";

const CODEX_TOOL_RE = /(codex_bridge|codex_(dispatch|reply|review|steer|wait|cancel))/i;

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function isCodexSubagentInvocation(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return false;
  const name = String(toolCall.name || "");
  if (CODEX_TOOL_RE.test(name)) {
    return true;
  }
  if (name === "invoke_subagent") {
    const typeName = String(toolCall.args?.TypeName || toolCall.args?.typeName || "")
      .trim()
      .toLowerCase();
    return typeName === "codex" || typeName === "codex-subagent";
  }
  // Claude Code: plugin agents are namespaced as "<plugin>:<agent>".
  if (name === "Agent" || name === "Task") {
    const typeName = String(toolCall.args?.subagent_type || "").trim().toLowerCase();
    return typeName === "codex" || typeName === "codex-subagent:codex";
  }
  return false;
}

// Antigravity payload: { toolCall: { name, args } }; replies { decision }.
// Claude Code payload: { hook_event_name, tool_name, tool_input }; replies via hookSpecificOutput.
function makeResponder(payload) {
  const isClaudeCode = typeof payload.tool_name === "string" || typeof payload.hook_event_name === "string";
  return {
    toolCall: isClaudeCode
      ? { name: payload.tool_name, args: payload.tool_input }
      : payload.toolCall || {},
    allow() {
      // Claude Code: stay silent so the normal permission flow still applies.
      if (!isClaudeCode) process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    },
    deny(reason) {
      const obj = isClaudeCode
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          }
        : { decision: "deny", reason };
      process.stdout.write(JSON.stringify(obj) + "\n");
    },
  };
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    // Fail closed if hook payload is unreadable.
    process.stdout.write(
      JSON.stringify({
        decision: "deny",
        reason: `codex-subagent PreToolUse guard failed to parse hook payload: ${err.message}`,
      }) + "\n"
    );
    return;
  }

  const res = makeResponder(payload);
  if (!isCodexSubagentInvocation(res.toolCall)) {
    res.allow();
    return;
  }

  try {
    const check = detectCodexExecution();
    if (check.blocked) {
      res.deny(
        `Blocked Codex delegation: current execution is already inside Codex (${check.reasons.join("; ")}). Recursive invocation is prohibited.`
      );
      return;
    }
    res.allow();
  } catch (err) {
    // Fail closed on unexpected guard failure for Codex invocations.
    res.deny(`Blocked Codex delegation: guard check failed closed (${err.message}).`);
  }
}

main();
