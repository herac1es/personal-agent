#!/usr/bin/env node
import { createInterface } from "node:readline";
import { BrainService } from "./brain-service.mjs";

const SERVER_INFO = {
  name: "personal-brain",
  version: "0.1.0",
};

const SERVER_INSTRUCTIONS = [
  "# Personal Brain Knowledge Base",
  "",
  "Use the personal_brain MCP tools and companion skills (brain-recall, brain-capture, brain-dream) for all vault operations:",
  "- Recall before assuming (brain-recall): Before answering questions touching the user's background, preferences, past decisions, health/life records, reading notes, or engineering lessons, call brain_bootstrap -> brain_search -> brain_read (prefer section='compiled_truth' first) -> brain_graph, and cite abs_path as clickable file:// links. Never pass include_sealed=true unless explicitly asked.",
  "- Write strictly via MCP (brain-capture): Never create or edit vault files with raw filesystem tools or shell redirects, and never overwrite raw/. Use brain_capture for routine episodic/quarantine notes and brain_upsert for structured wiki/playbooks/profile updates (call brain_read first for expected_hash).",
  "- Desensitization: Strip company-confidential data (company name, internal URLs/repos/codenames, colleague names, exact business metrics) and universal secrets (keys, tokens, passwords, bank/card credentials, ID numbers). Retain full factual details for normal personal health and life records.",
  "- Maintenance & Git (brain-dream): Run lint/reindex and scoped Git commits via brain_maintain (git_commit on topic branches; git_push/git_create_pr/git_sync for protected main).",
].join("\n");

const TOOLS = [
  {
    name: "brain_bootstrap",
    description:
      "PROACTIVE RECALL RULE: Call at the start of any task touching the user's background, preferences, past decisions, health/life records, reading notes, or engineering lessons—always recall before assuming (see brain-recall skill). Loads bounded hot profile (profile/*) plus vault status/stats. Follow with brain_search -> brain_read (prefer section='compiled_truth' before full timelines) -> brain_graph, and cite abs_path as clickable file:// links. Never pass include_sealed=true unless explicitly asked.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        vaults: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of vault names to bootstrap. Defaults to all mounted non-sealed vaults.",
        },
        max_lines: {
          type: "number",
          default: 200,
          description: "Maximum total profile lines to return per vault (default 200).",
        },
        include_sealed: {
          type: "boolean",
          default: false,
          description: "Set true only when explicitly working with the encrypted sealed vault.",
        },
      },
    },
  },
  {
    name: "brain_search",
    description:
      "CJK-friendly hybrid BM25 + exact-match search across the personal brain. Returns L0/L1 summaries (title, description, heading path, exact line range, snippet, abs_path, match_signals) rather than full files so the agent can progressively read only relevant documents via brain_read.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Search keywords or natural-language query (Chinese, English, or code identifiers).",
        },
        vaults: {
          type: "array",
          items: { type: "string" },
          description: "Optional vaults to search. Defaults to all mounted non-sealed vaults.",
        },
        include_sealed: {
          type: "boolean",
          default: false,
          description: "Explicitly include the encrypted sealed vault when mounted.",
        },
        domains: {
          type: "array",
          items: { type: "string" },
          description: "Optional domain prefix filter (e.g. ['tech', 'career', 'life/finance']).",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description: "Optional OKF document type filter (e.g. ['Concept', 'Decision', 'Playbook']).",
        },
        status: {
          type: "array",
          items: { type: "string" },
          default: ["active"],
          description: "Document status filter (defaults to ['active']; pass ['active','superseded'] or ['*'] for historical views).",
        },
        time_from: {
          type: "string",
          description: "Optional inclusive lower date bound (YYYY-MM-DD).",
        },
        time_to: {
          type: "string",
          description: "Optional inclusive upper date bound (YYYY-MM-DD).",
        },
        limit: {
          type: "number",
          default: 10,
          description: "Maximum number of document hits to return (default 10).",
        },
      },
    },
  },
  {
    name: "brain_read",
    description:
      "Progressive L2 reader for a specific vault document. Supports reading only Compiled Truth, only Timeline, a specific line range, or the full document, and returns content_hash (for optimistic locking on brain_upsert) plus abs_path for clickable citations.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        doc_id: {
          type: "string",
          description: "Document ID returned by brain_search or brain_graph (e.g. 'main:wiki/tech/foo.md').",
        },
        vault: {
          type: "string",
          description: "Vault name (defaults to defaultVault when reading by path).",
        },
        path: {
          type: "string",
          description: "Vault-relative path (e.g. 'wiki/tech/sqlite-fts5.md'). Optional if doc_id is provided.",
        },
        section: {
          type: "string",
          enum: ["full", "compiled_truth", "timeline"],
          default: "full",
          description: "Which section to read. Use 'compiled_truth' first for concise current state.",
        },
        start_line: {
          type: "number",
          description: "Optional 1-based start line for targeted range reads.",
        },
        end_line: {
          type: "number",
          description: "Optional 1-based inclusive end line for targeted range reads.",
        },
      },
    },
  },
  {
    name: "brain_graph",
    description:
      "Traverse deterministic document links ([[wikilinks]], x-brain.relations, superseded_by, sources) around a node up to 1–2 hops. Zero LLM cost.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["doc_id"],
      properties: {
        doc_id: {
          type: "string",
          description: "Root document ID, relative path, or exact title.",
        },
        vault: {
          type: "string",
          description: "Optional vault name override.",
        },
        depth: {
          type: "number",
          default: 1,
          description: "Traversal depth: 1 or 2 hops (default 1).",
        },
        direction: {
          type: "string",
          enum: ["in", "out", "both"],
          default: "both",
          description: "Follow incoming backlinks ('in'), outgoing links ('out'), or both.",
        },
      },
    },
  },
  {
    name: "brain_capture",
    description:
      "MCP-ONLY WRITE RULE: Never create or edit personal-brain vault files with raw filesystem tools or shell redirects (bypasses Redaction Gate, OKF schema, and SQLite index). Low-friction append for routine daily sessions, journals, decisions, or quarantine. Strip company-confidential data (company name, internal URLs/repos/codenames, colleague names, exact business metrics) and universal secrets (keys, tokens, passwords, bank/card credentials, ID numbers); retain full factual details for normal personal health/life records. Read brain-capture skill for multi-step ingestion.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        vault: {
          type: "string",
          description: "Target vault name (defaults to 'main').",
        },
        kind: {
          type: "string",
          enum: ["session", "journal", "decision", "quarantine"],
          default: "session",
          description: "Capture target bucket: daily session log, personal journal, ADR decision, or unverified quarantine.",
        },
        content: {
          type: "string",
          description: "Markdown content to record (must already be desensitized for work-originated notes).",
        },
        title: {
          type: "string",
          description: "Short heading/title for the entry.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional categorization tags.",
        },
        source_ref: {
          type: "string",
          description: "Optional provenance reference (e.g. relative raw/ path or sanitized external source).",
        },
        date: {
          type: "string",
          description: "Optional ISO date override (YYYY-MM-DD). Defaults to local today.",
        },
        idempotency_key: {
          type: "string",
          description: "Optional key to prevent duplicate writes on retries.",
        },
      },
    },
  },
  {
    name: "brain_upsert",
    description:
      "MCP-ONLY WRITE RULE: Never edit personal-brain vault files directly and never overwrite raw/. Create or update structured OKF v0.3 docs under wiki/, playbooks/, profile/, or quarantine/. Always call brain_read first to obtain expected_hash when updating existing docs. Enforces Redaction Gate (strip company-confidential data & universal secrets; keep full factual personal health/life details), OKF validation, append-only Timeline, and SQLite sync. Commit structured updates via brain_maintain(action='git_commit').",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      required: ["rel_path", "frontmatter"],
      properties: {
        vault: {
          type: "string",
          description: "Target vault name (defaults to 'main').",
        },
        rel_path: {
          type: "string",
          description: "Vault-relative Markdown path (e.g. 'wiki/tech/sqlite-cjk.md'). Cannot write under raw/.",
        },
        frontmatter: {
          type: "object",
          description: "OKF v0.3 frontmatter object (requires at least 'type' and 'title').",
        },
        compiled_truth: {
          type: "string",
          description: "Current synthesized truth for the top section. Preserves existing Timeline entries automatically.",
        },
        timeline_entry: {
          type: "string",
          description: "Dated chronological evidence line prepended to the append-only Timeline section.",
        },
        body: {
          type: "string",
          description: "Full raw Markdown body (alternative to compiled_truth for non-dual-section docs like profile/).",
        },
        expected_hash: {
          type: "string",
          description: "SHA-256 content_hash from brain_read. Required when updating an existing document.",
        },
      },
    },
  },
  {
    name: "brain_maintain",
    description:
      "Run deterministic vault maintenance and safe Git version control: health/index ('status', 'lint', 'reindex'), read-only Git inspection ('git_status', 'git_diff', 'git_log'), and protected-main-safe Git/PR versioning ('git_branch', 'git_commit' with optional scoped paths/branch, 'git_revert' with auto-reindex, 'git_push' blocking direct push to protected default branch, 'git_create_pr' via gh CLI, 'git_sync' fast-forward sync). Read brain-dream skill for periodic Dream Cycle consolidation.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "lint",
            "reindex",
            "git_status",
            "git_diff",
            "git_log",
            "git_branch",
            "git_commit",
            "git_revert",
            "git_push",
            "git_create_pr",
            "git_sync",
          ],
          description: "Maintenance or Git versioning action to run.",
        },
        vault: {
          type: "string",
          description: "Optional vault name (defaults to defaultVault for mutating Git actions, or all mounted non-sealed vaults for read-only actions).",
        },
        force: {
          type: "boolean",
          default: false,
          description: "When action='reindex', drop and rebuild the entire SQLite index from Markdown.",
        },
        message: {
          type: "string",
          description: "Git commit message when action='git_commit'.",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional vault-relative file/directory paths to scope 'git_commit' or 'git_diff'.",
        },
        path: {
          type: "string",
          description: "Optional vault-relative file/directory path to filter 'git_log'.",
        },
        ref: {
          type: "string",
          description: "Optional commit SHA or range (e.g. 'HEAD~1..HEAD') for 'git_diff'.",
        },
        staged: {
          type: "boolean",
          default: false,
          description: "When action='git_diff', inspect staged changes instead of working tree.",
        },
        max_lines: {
          type: "number",
          default: 200,
          description: "Maximum diff lines returned by 'git_diff' (1–1000).",
        },
        limit: {
          type: "number",
          default: 10,
          description: "Maximum commits returned by 'git_log' (1–50).",
        },
        branch: {
          type: "string",
          description: "Topic branch name for 'git_branch', 'git_commit' (auto-switch/create before commit), 'git_push', or 'git_create_pr'.",
        },
        base: {
          type: "string",
          description: "Base branch/ref for 'git_branch', 'git_create_pr', or 'git_sync' (defaults to detected default branch such as 'main').",
        },
        create: {
          type: "boolean",
          default: true,
          description: "When action='git_branch', create the branch if it does not exist locally.",
        },
        commit_sha: {
          type: "string",
          description: "Commit SHA to safely revert when action='git_revert'.",
        },
        remote: {
          type: "string",
          default: "origin",
          description: "Git remote name for 'git_status', 'git_push', 'git_create_pr', or 'git_sync'.",
        },
        set_upstream: {
          type: "boolean",
          default: true,
          description: "When action='git_push' on current topic branch, pass '-u' to set upstream tracking.",
        },
        title: {
          type: "string",
          description: "Pull request title when action='git_create_pr'.",
        },
        body: {
          type: "string",
          description: "Pull request Markdown body when action='git_create_pr'.",
        },
        draft: {
          type: "boolean",
          default: false,
          description: "Open pull request as draft when action='git_create_pr'.",
        },
        push: {
          type: "boolean",
          default: true,
          description: "When action='git_create_pr', push the topic branch before creating the PR.",
        },
        cleanup_merged: {
          type: "boolean",
          default: false,
          description: "When action='git_sync', delete the previous local topic branch if it is already merged into base.",
        },
      },
    },
  },
];

const service = new BrainService();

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
  switch (name) {
    case "brain_bootstrap":
      return service.bootstrap(args);
    case "brain_search":
      return service.search(args);
    case "brain_read":
      return service.read(args);
    case "brain_graph":
      return service.graph(args);
    case "brain_capture":
      return service.capture(args);
    case "brain_upsert":
      return service.upsert(args);
    case "brain_maintain":
      return service.maintain(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = msg.method;

  if (!method || !hasId) return;

  try {
    switch (method) {
      case "initialize": {
        const requestedVersion = msg.params?.protocolVersion || "2025-03-26";
        sendResult(msg.id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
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
            code: err.code || "BRAIN_TOOL_ERROR",
            ...(err.details ? { details: err.details } : {}),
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
    process.stderr.write(`[personal-brain] Invalid JSON-RPC on stdin: ${err.message}\n`);
    return;
  }
  handleRpcMessage(parsed);
});

function cleanupAndExit() {
  service.close();
  process.exit(0);
}

rl.on("close", cleanupAndExit);
process.on("SIGINT", cleanupAndExit);
process.on("SIGTERM", cleanupAndExit);
