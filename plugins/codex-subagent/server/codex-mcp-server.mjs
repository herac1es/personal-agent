#!/usr/bin/env node
import { createInterface } from "node:readline";
import { CodexAppServerClient } from "./codex-client.mjs";
import { assertNotInsideCodex } from "./guard.mjs";

const SERVER_INFO = {
  name: "codex-subagent",
  version: "0.1.0",
};

const TOOLS = [
  {
    name: "codex_dispatch",
    description:
      "Start a new local Codex subagent thread and run a delegated task via `codex app-server`. Inherits global ~/.codex/config.toml sandbox/approval policy by default, defaults to ephemeral=true, and returns either the completed result or a running job handle if wait_seconds elapses. Hard-blocked when already executing inside Codex.",
    inputSchema: {
      type: "object",
      required: ["prompt", "cwd"],
      properties: {
        prompt: {
          type: "string",
          description: "Self-contained task brief, acceptance criteria, and constraints for Codex.",
        },
        cwd: {
          type: "string",
          description: "Absolute working directory for Codex (use a separate Git worktree if editing in parallel with the parent agent).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Optional sandbox override. Omit to inherit ~/.codex/config.toml global policy.",
        },
        approval_policy: {
          type: "string",
          enum: ["never", "on-request", "untrusted"],
          description: "Optional approval policy override. Omit to inherit ~/.codex/config.toml global policy.",
        },
        model: {
          type: "string",
          description: "Optional model override. Omit to use Codex default model.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning effort override (e.g. low, medium, high, xhigh).",
        },
        ephemeral: {
          type: "boolean",
          default: true,
          description: "Whether the thread is ephemeral (not saved to Codex session history). Defaults to true.",
        },
        developer_instructions: {
          type: "string",
          description: "Optional extra developer instructions appended after the mandatory anti-recursion subagent header.",
        },
        output_schema: {
          type: "object",
          description: "Optional JSON Schema constraining Codex's final response shape.",
        },
        wait_seconds: {
          type: "number",
          default: 120,
          description: "Seconds to wait synchronously before returning a running job_id handle (0 = immediate async, max 300).",
        },
      },
    },
  },
  {
    name: "codex_reply",
    description:
      "Continue an existing Codex subagent thread with a follow-up prompt (auto-resumes thread if needed).",
    inputSchema: {
      type: "object",
      required: ["thread_id", "prompt"],
      properties: {
        thread_id: {
          type: "string",
          description: "Thread ID returned by a previous codex_dispatch or codex_review call.",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions or questions for this Codex thread.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory override.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Optional sandbox override for this turn.",
        },
        approval_policy: {
          type: "string",
          enum: ["never", "on-request", "untrusted"],
          description: "Optional approval policy override for this turn.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          description: "Optional reasoning effort override.",
        },
        output_schema: {
          type: "object",
          description: "Optional JSON Schema for this turn's final response.",
        },
        wait_seconds: {
          type: "number",
          default: 120,
          description: "Seconds to wait before returning a running job_id handle (0 = immediate async, max 300).",
        },
      },
    },
  },
  {
    name: "codex_review",
    description:
      "Run Codex's native structured code review (`review/start`) on uncommitted changes, a base branch diff, a commit SHA, or custom review instructions.",
    inputSchema: {
      type: "object",
      required: ["cwd", "target_type"],
      properties: {
        cwd: {
          type: "string",
          description: "Absolute Git repository path to review.",
        },
        target_type: {
          type: "string",
          enum: ["uncommittedChanges", "baseBranch", "commit", "custom"],
          description: "Which changes Codex should review.",
        },
        branch: {
          type: "string",
          description: "Base branch name (required when target_type is `baseBranch`).",
        },
        sha: {
          type: "string",
          description: "Commit SHA (required when target_type is `commit`).",
        },
        title: {
          type: "string",
          description: "Optional commit label when target_type is `commit`.",
        },
        instructions: {
          type: "string",
          description: "Custom review instructions (required when target_type is `custom`).",
        },
        thread_id: {
          type: "string",
          description: "Optional existing thread_id to run the review inline on; omit to start a fresh ephemeral thread.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description: "Optional sandbox override. Omit to inherit global Codex config.",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        ephemeral: {
          type: "boolean",
          default: true,
          description: "Whether a newly created review thread is ephemeral (defaults to true).",
        },
        wait_seconds: {
          type: "number",
          default: 120,
          description: "Seconds to wait before returning a running job_id handle (0 = immediate async, max 300).",
        },
      },
    },
  },
  {
    name: "codex_steer",
    description:
      "Inject a mid-turn steering message into an active Codex turn without restarting the thread.",
    inputSchema: {
      type: "object",
      required: ["message"],
      properties: {
        job_id: {
          type: "string",
          description: "Running job_id returned by codex_dispatch/codex_reply/codex_review.",
        },
        thread_id: {
          type: "string",
          description: "Thread ID (optional if job_id is provided).",
        },
        turn_id: {
          type: "string",
          description: "Active turn ID (optional if job_id is provided).",
        },
        message: {
          type: "string",
          description: "Steering guidance or course-correction message.",
        },
      },
    },
  },
  {
    name: "codex_wait",
    description:
      "Check status or wait up to wait_seconds for an asynchronous Codex job to finish, optionally returning the unified diff.",
    inputSchema: {
      type: "object",
      required: ["job_id"],
      properties: {
        job_id: {
          type: "string",
          description: "Job ID returned by a prior Codex call.",
        },
        wait_seconds: {
          type: "number",
          default: 60,
          description: "Seconds to wait before returning latest status (0 = immediate poll, max 300).",
        },
        include_diff: {
          type: "boolean",
          default: false,
          description: "Include truncated unified diff when the turn has completed.",
        },
      },
    },
  },
  {
    name: "codex_cancel",
    description:
      "Gracefully interrupt an active Codex turn via `turn/interrupt` and return partial output.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Running job_id to interrupt.",
        },
        thread_id: {
          type: "string",
          description: "Thread ID (optional if job_id is provided).",
        },
        turn_id: {
          type: "string",
          description: "Active turn ID (optional if job_id is provided).",
        },
      },
    },
  },
];

const client = new CodexAppServerClient();

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

async function handleToolCall(name, args = {}) {
  // Always run the recursion guard before touching Codex.
  assertNotInsideCodex();

  switch (name) {
    case "codex_dispatch":
      return client.dispatch(args);
    case "codex_reply":
      return client.reply(args);
    case "codex_review":
      return client.review(args);
    case "codex_steer":
      return client.steer(args);
    case "codex_wait":
      return client.wait(args);
    case "codex_cancel":
      return client.cancel(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = msg.method;

  if (!method) return;

  if (!hasId) {
    // Notifications (e.g. notifications/initialized, notifications/cancelled) require no reply.
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const requestedVersion = msg.params?.protocolVersion || "2025-03-26";
        sendResult(msg.id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      }
      case "ping":
        sendResult(msg.id, {});
        break;
      case "tools/list":
        sendResult(msg.id, { tools: TOOLS });
        break;
      case "tools/call": {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments || {};
        try {
          const data = await handleToolCall(toolName, toolArgs);
          sendResult(msg.id, {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            isError: false,
          });
        } catch (err) {
          const payload = {
            error: err.message,
            code: err.code || "CODEX_TOOL_ERROR",
            ...(err.reasons ? { reasons: err.reasons } : {}),
          };
          sendResult(msg.id, {
            content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
            isError: true,
          });
        }
        break;
      }
      default:
        sendError(msg.id, -32601, `Method not found: ${method}`);
        break;
    }
  } catch (err) {
    sendError(msg.id, -32603, err.message || "Internal error");
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[codex-subagent] Invalid JSON-RPC on stdin: ${err.message}\n`);
    return;
  }
  handleRpcMessage(parsed);
});

function cleanupAndExit() {
  client.shutdown();
  process.exit(0);
}

rl.on("close", cleanupAndExit);
process.on("SIGINT", cleanupAndExit);
process.on("SIGTERM", cleanupAndExit);
