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
  return false;
}

function writeResponse(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    // Fail closed if hook payload is unreadable.
    writeResponse({
      decision: "deny",
      reason: `codex-subagent PreToolUse guard failed to parse hook payload: ${err.message}`,
    });
    return;
  }

  const toolCall = payload.toolCall || {};
  if (!isCodexSubagentInvocation(toolCall)) {
    writeResponse({ decision: "allow" });
    return;
  }

  try {
    const check = detectCodexExecution();
    if (check.blocked) {
      writeResponse({
        decision: "deny",
        reason: `Blocked Codex delegation: current execution is already inside Codex (${check.reasons.join("; ")}). Recursive invocation is prohibited.`,
      });
      return;
    }
    writeResponse({ decision: "allow" });
  } catch (err) {
    // Fail closed on unexpected guard failure for Codex invocations.
    writeResponse({
      decision: "deny",
      reason: `Blocked Codex delegation: guard check failed closed (${err.message}).`,
    });
  }
}

main();
