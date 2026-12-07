import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  assertNotInsideCodex,
  buildOutboundConfigArgs,
  buildOutboundGuardEnv,
  HOST_ORIGIN,
} from "./guard.mjs";

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCodexBin(explicit) {
  if (explicit) return explicit;
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "codex");
    if (isExecutable(candidate)) return candidate;
  }

  const home = os.homedir();
  const fallbacks = [
    path.join(home, ".npm-global", "bin", "codex"),
    path.join(home, ".local", "bin", "codex"),
    "/usr/local/bin/codex",
  ];
  for (const candidate of fallbacks) {
    if (isExecutable(candidate)) return candidate;
  }
  return "codex";
}

const DEFAULT_MAX_CONCURRENT_TURNS = 2;
const DEFAULT_HARD_TIMEOUT_SEC = 1800;
const MAX_WAIT_SEC = 300;
const MAX_STORED_JOBS = 100;
const MAX_COMMAND_HISTORY = 20;
const MAX_DIFF_CHARS = 12000;
const RPC_TIMEOUT_MS = 30000;

const SUBAGENT_BASE_INSTRUCTIONS = [
  `You are executing as a local Codex subagent delegated by ${HOST_ORIGIN}.`,
  "HARD RULE: You are already running inside Codex. Never invoke `codex` CLI, `codex-subagent`, or spawn another Codex session via `agy` or any wrapper.",
  "Work strictly within the requested scope and working directory. Report concrete file paths, commands run, and verification outcomes concisely.",
  "If a required decision, missing credential, or approval blocks progress, stop and clearly state the exact blocker for the parent agent.",
].join("\n");

function resolveRequiredCwd(rawCwd) {
  const s = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!s) {
    throw new Error("`cwd` is required and must be an absolute project directory path.");
  }
  if (!path.isAbsolute(s)) {
    throw new Error(`\`cwd\` must be an absolute path (got "${s}").`);
  }
  return path.resolve(s);
}

function resolveOptionalCwd(rawCwd) {
  const s = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!s) return undefined;
  if (!path.isAbsolute(s)) {
    throw new Error(`\`cwd\` must be an absolute path (got "${s}").`);
  }
  return path.resolve(s);
}

function parsePositiveInt(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clampWaitSeconds(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, MAX_WAIT_SEC);
}

function sandboxModeToTurnPolicy(sandbox) {
  if (!sandbox) return undefined;
  switch (sandbox) {
    case "read-only":
      return { type: "readOnly" };
    case "workspace-write":
      return { type: "workspaceWrite" };
    case "danger-full-access":
      return { type: "dangerFullAccess" };
    default:
      throw new Error(
        `Invalid sandbox "${sandbox}". Expected "read-only", "workspace-write", or "danger-full-access".`
      );
  }
}

function mergeDeveloperInstructions(custom) {
  const trimmed = typeof custom === "string" ? custom.trim() : "";
  if (!trimmed) return SUBAGENT_BASE_INSTRUCTIONS;
  return `${SUBAGENT_BASE_INSTRUCTIONS}\n\nAdditional task instructions:\n${trimmed}`;
}

function extractTextFromTurnItems(items) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const reviews = [];
  const finalAnswers = [];
  const messages = [];

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "exitedReviewMode" && typeof item.review === "string" && item.review.trim()) {
      reviews.push(item.review.trim());
    } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
      if (item.phase === "final_answer") {
        finalAnswers.push(item.text.trim());
      }
      messages.push(item.text.trim());
    }
  }

  if (reviews.length > 0) return reviews.join("\n\n");
  if (finalAnswers.length > 0) return finalAnswers[finalAnswers.length - 1];
  if (messages.length > 0) return messages[messages.length - 1];
  return "";
}

export class CodexAppServerClient {
  constructor(options = {}) {
    this.codexBin = resolveCodexBin(options.codexBin);
    this.maxConcurrentTurns = parsePositiveInt(
      options.maxConcurrentTurns ?? process.env.CODEX_MAX_CONCURRENT_TURNS,
      DEFAULT_MAX_CONCURRENT_TURNS
    );
    this.hardTimeoutSec = parsePositiveInt(
      options.hardTimeoutSec ?? process.env.CODEX_MAX_TURN_TIMEOUT_SECONDS,
      DEFAULT_HARD_TIMEOUT_SEC
    );

    this.proc = null;
    this.initPromise = null;
    this.nextRpcId = 1;
    this.pendingRpc = new Map(); // id -> { resolve, reject, timer, method }
    this.stderrTail = [];

    this.loadedThreads = new Set();
    this.threadCwds = new Map(); // threadId -> absolute cwd
    this.jobs = new Map(); // jobId -> job
    this.activeJobByThread = new Map(); // threadId -> job
    this.jobByTurnKey = new Map(); // `${threadId}:${turnId}` -> job
  }

  logStderr(msg) {
    process.stderr.write(`[codex-subagent] ${msg}\n`);
  }

  activeJobsCount() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running") count++;
    }
    return count;
  }

  pruneOldJobs() {
    if (this.jobs.size <= MAX_STORED_JOBS) return;
    for (const [id, job] of this.jobs.entries()) {
      if (this.jobs.size <= MAX_STORED_JOBS) break;
      if (job.status !== "running") {
        this.jobs.delete(id);
        if (job.turnId) {
          this.jobByTurnKey.delete(`${job.threadId}:${job.turnId}`);
        }
      }
    }
  }

  async ensureConnected() {
    assertNotInsideCodex();
    if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = this._startAndInitialize().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  async _startAndInitialize() {
    const args = [
      "app-server",
      "--listen",
      "stdio://",
      ...buildOutboundConfigArgs(process.env),
    ];
    const env = buildOutboundGuardEnv(process.env);
    this.stderrTail = [];
    this.loadedThreads.clear();

    const child = spawn(this.codexBin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.proc = child;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        this.logStderr(`Malformed JSON from codex app-server: ${err.message}`);
        return;
      }
      this._handleIncomingMessage(msg);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      for (const line of chunk.split("\n")) {
        const s = line.trim();
        if (!s) continue;
        this.stderrTail.push(s);
        if (this.stderrTail.length > 40) this.stderrTail.shift();
      }
    });

    child.on("error", (err) => {
      this._handleProcessClosed(`codex app-server spawn error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${code}`;
      this._handleProcessClosed(`codex app-server ${detail}`);
    });

    const initResult = await this._sendRequest("initialize", {
      clientInfo: {
        name: "agy-codex-subagent",
        title: `${HOST_ORIGIN} Codex Subagent`,
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });

    this._sendNotification("initialized");
    return initResult;
  }

  _handleProcessClosed(reason) {
    const tail = this.stderrTail.slice(-8).join(" | ");
    const fullReason = tail ? `${reason} (stderr: ${tail})` : reason;

    for (const [id, pending] of this.pendingRpc.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${pending.method} failed: ${fullReason}`));
      this.pendingRpc.delete(id);
    }

    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        job.errors.push(fullReason);
        this._finalizeJob(job, "failed");
      }
    }

    this.proc = null;
    this.initPromise = null;
    this.loadedThreads.clear();
    this.activeJobByThread.clear();
  }

  _writeRaw(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  _sendNotification(method, params) {
    const msg = params === undefined ? { method } : { method, params };
    this._writeRaw(msg);
  }

  _sendRequest(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`RPC timeout (${timeoutMs}ms) waiting for ${method}`));
      }, timeoutMs);

      this.pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this._writeRaw({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  _sendServerRequestReply(id, result) {
    try {
      this._writeRaw({ id, result });
    } catch (err) {
      this.logStderr(`Failed to reply to server request ${id}: ${err.message}`);
    }
  }

  _sendServerRequestError(id, code, message) {
    try {
      this._writeRaw({ id, error: { code, message } });
    } catch (err) {
      this.logStderr(`Failed to send error for server request ${id}: ${err.message}`);
    }
  }

  _handleIncomingMessage(msg) {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    if (hasId && !hasMethod) {
      const pending = this.pendingRpc.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpc.delete(msg.id);
      if (msg.error) {
        pending.reject(
          new Error(
            `${pending.method} RPC error (${msg.error.code}): ${msg.error.message}`
          )
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (hasId && hasMethod) {
      this._handleServerRequest(msg);
      return;
    }

    if (hasMethod) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _findJobForEvent(threadId, turnId) {
    if (threadId && turnId) {
      const byTurn = this.jobByTurnKey.get(`${threadId}:${turnId}`);
      if (byTurn) return byTurn;
    }
    if (threadId) {
      const active = this.activeJobByThread.get(threadId);
      if (active) {
        if (turnId && !active.turnId) {
          active.turnId = turnId;
          this.jobByTurnKey.set(`${threadId}:${turnId}`, active);
        }
        return active;
      }
    }
    return null;
  }

  _handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const threadId = params.threadId || params.conversationId;
    const turnId = params.turnId;
    const job = this._findJobForEvent(threadId, turnId);

    if (job) {
      job.blockedEvents.push({
        method,
        at: new Date().toISOString(),
        detail: params.reason || params.command || params.tool || undefined,
      });
    }

    switch (method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this._sendServerRequestReply(id, { decision: "decline" });
        break;
      case "item/permissions/requestApproval":
        this._sendServerRequestReply(id, { permissions: {} });
        break;
      case "applyPatchApproval":
      case "execCommandApproval":
        this._sendServerRequestReply(id, { decision: "abort" });
        break;
      case "item/tool/requestUserInput":
        this._sendServerRequestReply(id, { answers: {} });
        break;
      case "mcpServer/elicitation/request":
        this._sendServerRequestReply(id, { action: "decline" });
        break;
      case "item/tool/call":
        this._sendServerRequestReply(id, {
          success: false,
          contentItems: [
            {
              type: "inputText",
              text: "Dynamic tool call is not supported by codex-subagent bridge.",
            },
          ],
        });
        break;
      default:
        this._sendServerRequestError(
          id,
          -32601,
          `Unattended codex-subagent cannot handle server request: ${method}`
        );
        break;
    }
  }

  _handleNotification(method, params) {
    const threadId = params.threadId;
    const turnId = params.turnId || params.turn?.id;
    const job = this._findJobForEvent(threadId, turnId);
    if (!job) return;

    job.updatedAt = Date.now();

    switch (method) {
      case "turn/started":
        if (params.turn?.id) {
          job.turnId = params.turn.id;
          this.jobByTurnKey.set(`${job.threadId}:${job.turnId}`, job);
        }
        job.lastEvent = "turn/started";
        break;

      case "item/agentMessage/delta":
        if (params.itemId && typeof params.delta === "string") {
          const prev = job.deltasByItemId.get(params.itemId) || "";
          job.deltasByItemId.set(params.itemId, prev + params.delta);
          job.lastEvent = "agentMessage/delta";
        }
        break;

      case "item/started":
        if (params.item?.type) {
          job.lastEvent = `item/started:${params.item.type}`;
        }
        break;

      case "item/completed": {
        const item = params.item;
        if (!item || typeof item !== "object") break;
        job.lastEvent = `item/completed:${item.type}`;

        if (item.type === "agentMessage" && typeof item.text === "string") {
          job.agentMessages.push({
            id: item.id,
            phase: item.phase || null,
            text: item.text,
          });
        } else if (item.type === "exitedReviewMode" && typeof item.review === "string") {
          job.reviewTexts.push(item.review);
        } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
          for (const ch of item.changes) {
            if (ch?.path) job.changedFiles.add(ch.path);
          }
        } else if (item.type === "commandExecution") {
          job.commands.push({
            command: item.command,
            exitCode: item.exitCode ?? null,
            status: item.status,
            durationMs: item.durationMs ?? null,
          });
          if (job.commands.length > MAX_COMMAND_HISTORY) {
            job.commands.shift();
          }
        }
        break;
      }

      case "turn/diff/updated":
        if (typeof params.diff === "string") {
          job.latestDiff = params.diff;
        }
        break;

      case "thread/tokenUsage/updated":
        if (params.tokenUsage) {
          job.tokenUsage = params.tokenUsage;
        }
        break;

      case "error":
        if (params.willRetry === false && params.error) {
          const msg = params.error.message || JSON.stringify(params.error);
          job.errors.push(msg);
        }
        break;

      case "turn/completed": {
        const turn = params.turn || {};
        if (turn.error) {
          job.errors.push(turn.error.message || JSON.stringify(turn.error));
        }
        if (Array.isArray(turn.items) && turn.items.length > 0) {
          job.completedTurnItems = turn.items;
        }
        if (typeof turn.durationMs === "number") {
          job.durationMs = turn.durationMs;
        }
        const status =
          turn.status === "completed" ||
          turn.status === "interrupted" ||
          turn.status === "failed"
            ? turn.status
            : "completed";
        this._finalizeJob(job, status);
        break;
      }

      default:
        break;
    }
  }

  _createJob({ threadId, cwd, mode }) {
    const jobId = `codex_job_${randomUUID().slice(0, 12)}`;
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const job = {
      jobId,
      mode,
      threadId,
      turnId: null,
      cwd,
      status: "running",
      startedAt: Date.now(),
      updatedAt: Date.now(),
      completedAt: null,
      durationMs: null,
      lastEvent: "starting",
      deltasByItemId: new Map(),
      agentMessages: [],
      reviewTexts: [],
      completedTurnItems: null,
      changedFiles: new Set(),
      latestDiff: "",
      commands: [],
      tokenUsage: null,
      blockedEvents: [],
      errors: [],
      donePromise,
      resolveDone,
      hardTimer: null,
    };

    job.hardTimer = setTimeout(() => {
      if (job.status !== "running") return;
      job.errors.push(
        `Turn exceeded hard timeout (${this.hardTimeoutSec}s); sending turn/interrupt.`
      );
      if (job.turnId) {
        this._sendRequest("turn/interrupt", {
          threadId: job.threadId,
          turnId: job.turnId,
        }).catch(() => {});
      }
      this._finalizeJob(job, "interrupted");
    }, this.hardTimeoutSec * 1000);

    this.jobs.set(jobId, job);
    this.activeJobByThread.set(threadId, job);
    this.pruneOldJobs();
    return job;
  }

  _finalizeJob(job, status) {
    if (job.status !== "running") return;
    job.status = status;
    job.completedAt = Date.now();
    if (job.durationMs === null) {
      job.durationMs = job.completedAt - job.startedAt;
    }
    if (job.hardTimer) {
      clearTimeout(job.hardTimer);
      job.hardTimer = null;
    }
    if (this.activeJobByThread.get(job.threadId) === job) {
      this.activeJobByThread.delete(job.threadId);
    }
    job.resolveDone(job);
  }

  _extractFinalMessage(job) {
    if (job.reviewTexts.length > 0) {
      return job.reviewTexts.join("\n\n").trim();
    }
    const finalAnswers = job.agentMessages.filter(
      (m) => m.phase === "final_answer" && m.text.trim()
    );
    if (finalAnswers.length > 0) {
      return finalAnswers[finalAnswers.length - 1].text.trim();
    }
    const nonEmptyMsgs = job.agentMessages.filter((m) => m.text.trim());
    if (nonEmptyMsgs.length > 0) {
      return nonEmptyMsgs[nonEmptyMsgs.length - 1].text.trim();
    }
    const fromTurnItems = extractTextFromTurnItems(job.completedTurnItems);
    if (fromTurnItems) return fromTurnItems;

    const deltaText = Array.from(job.deltasByItemId.values()).join("").trim();
    return deltaText;
  }

  _formatJobSnapshot(job, includeDiff = false) {
    const finalMessage = this._extractFinalMessage(job);
    const out = {
      status: job.status,
      job_id: job.jobId,
      thread_id: job.threadId,
      turn_id: job.turnId,
      mode: job.mode,
      cwd: job.cwd,
      elapsed_ms: (job.completedAt ?? Date.now()) - job.startedAt,
      last_event: job.lastEvent,
    };

    if (job.status === "running") {
      out.progress_summary = {
        commands_executed: job.commands.length,
        recent_commands: job.commands.slice(-5),
        changed_files: Array.from(job.changedFiles),
        partial_message_preview: finalMessage.slice(-1000),
      };
    } else {
      out.final_message = finalMessage;
      out.changed_files = Array.from(job.changedFiles);
      out.commands_executed = job.commands.length;
      if (job.commands.length > 0) {
        out.recent_commands = job.commands.slice(-8);
      }
      if (includeDiff && job.latestDiff) {
        out.diff =
          job.latestDiff.length > MAX_DIFF_CHARS
            ? job.latestDiff.slice(0, MAX_DIFF_CHARS) + "\n... [diff truncated]"
            : job.latestDiff;
      } else if (job.latestDiff) {
        out.diff_bytes = Buffer.byteLength(job.latestDiff, "utf8");
      }
    }

    if (job.tokenUsage) {
      out.token_usage = job.tokenUsage;
    }
    if (job.blockedEvents.length > 0) {
      out.blocked_events = job.blockedEvents;
    }
    if (job.errors.length > 0) {
      out.errors = job.errors;
    }
    return out;
  }

  async _waitForJob(job, waitSeconds) {
    if (job.status !== "running" || waitSeconds <= 0) {
      return this._formatJobSnapshot(job, false);
    }

    let timer;
    await Promise.race([
      job.donePromise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, waitSeconds * 1000);
      }),
    ]);
    clearTimeout(timer);
    return this._formatJobSnapshot(job, false);
  }

  _assertCapacity() {
    const active = this.activeJobsCount();
    if (active >= this.maxConcurrentTurns) {
      throw new Error(
        `Concurrent Codex turn limit reached (${active}/${this.maxConcurrentTurns}). Wait for or cancel an active job before dispatching another.`
      );
    }
  }

  async dispatch(args) {
    assertNotInsideCodex();
    this._assertCapacity();

    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) throw new Error("`prompt` is required and must be non-empty.");
    const cwd = resolveRequiredCwd(args.cwd);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, 120);

    await this.ensureConnected();

    const threadParams = {
      cwd,
      ephemeral: args.ephemeral ?? true,
      developerInstructions: mergeDeveloperInstructions(args.developer_instructions),
    };
    // Inherit Codex global config unless caller explicitly overrides sandbox / approvalPolicy / model.
    if (args.sandbox) threadParams.sandbox = args.sandbox;
    if (args.approval_policy) threadParams.approvalPolicy = args.approval_policy;
    if (args.model) threadParams.model = args.model;

    const threadResp = await this._sendRequest("thread/start", threadParams);
    const threadId = threadResp?.thread?.id;
    if (!threadId) {
      throw new Error(`thread/start returned no thread.id: ${JSON.stringify(threadResp)}`);
    }
    this.loadedThreads.add(threadId);
    this.threadCwds.set(threadId, threadResp?.cwd || cwd);

    const job = this._createJob({ threadId, cwd, mode: "dispatch" });

    const turnParams = {
      threadId,
      cwd,
      input: [{ type: "text", text: prompt }],
    };
    if (args.model) turnParams.model = args.model;
    if (args.effort) turnParams.effort = args.effort;
    if (args.output_schema) turnParams.outputSchema = args.output_schema;
    if (args.approval_policy) turnParams.approvalPolicy = args.approval_policy;
    if (args.sandbox) turnParams.sandboxPolicy = sandboxModeToTurnPolicy(args.sandbox);

    try {
      const turnResp = await this._sendRequest("turn/start", turnParams);
      if (turnResp?.turn?.id) {
        job.turnId = turnResp.turn.id;
        this.jobByTurnKey.set(`${threadId}:${job.turnId}`, job);
      }
    } catch (err) {
      job.errors.push(err.message);
      this._finalizeJob(job, "failed");
      throw err;
    }

    return this._waitForJob(job, waitSeconds);
  }

  async reply(args) {
    assertNotInsideCodex();
    this._assertCapacity();

    const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!threadId) throw new Error("`thread_id` is required.");
    if (!prompt) throw new Error("`prompt` is required and must be non-empty.");
    if (this.activeJobByThread.has(threadId)) {
      const running = this.activeJobByThread.get(threadId);
      throw new Error(
        `Thread ${threadId} already has a running job (${running.jobId}). Use codex_steer, codex_wait, or codex_cancel.`
      );
    }

    const cwd = resolveOptionalCwd(args.cwd);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, 120);

    await this.ensureConnected();

    if (!this.loadedThreads.has(threadId)) {
      const resumeParams = { threadId };
      if (cwd) resumeParams.cwd = cwd;
      if (args.sandbox) resumeParams.sandbox = args.sandbox;
      if (args.approval_policy) resumeParams.approvalPolicy = args.approval_policy;
      if (args.model) resumeParams.model = args.model;
      const resumeResp = await this._sendRequest("thread/resume", resumeParams);
      this.loadedThreads.add(threadId);
      if (resumeResp?.cwd || cwd) {
        this.threadCwds.set(threadId, resumeResp?.cwd || cwd);
      }
    }

    const effectiveCwd = cwd || this.threadCwds.get(threadId) || null;
    const job = this._createJob({
      threadId,
      cwd: effectiveCwd,
      mode: "reply",
    });

    const turnParams = {
      threadId,
      input: [{ type: "text", text: prompt }],
    };
    if (cwd) turnParams.cwd = cwd;
    if (args.model) turnParams.model = args.model;
    if (args.effort) turnParams.effort = args.effort;
    if (args.output_schema) turnParams.outputSchema = args.output_schema;
    if (args.approval_policy) turnParams.approvalPolicy = args.approval_policy;
    if (args.sandbox) turnParams.sandboxPolicy = sandboxModeToTurnPolicy(args.sandbox);

    try {
      const turnResp = await this._sendRequest("turn/start", turnParams);
      if (turnResp?.turn?.id) {
        job.turnId = turnResp.turn.id;
        this.jobByTurnKey.set(`${threadId}:${job.turnId}`, job);
      }
    } catch (err) {
      job.errors.push(err.message);
      this._finalizeJob(job, "failed");
      throw err;
    }

    return this._waitForJob(job, waitSeconds);
  }

  async review(args) {
    assertNotInsideCodex();
    this._assertCapacity();

    const cwd = resolveRequiredCwd(args.cwd);
    const targetType = String(args.target_type || "uncommittedChanges");
    let target;
    switch (targetType) {
      case "uncommittedChanges":
        target = { type: "uncommittedChanges" };
        break;
      case "baseBranch":
        if (!args.branch || !String(args.branch).trim()) {
          throw new Error("`branch` is required when target_type is `baseBranch`.");
        }
        target = { type: "baseBranch", branch: String(args.branch).trim() };
        break;
      case "commit":
        if (!args.sha || !String(args.sha).trim()) {
          throw new Error("`sha` is required when target_type is `commit`.");
        }
        target = {
          type: "commit",
          sha: String(args.sha).trim(),
          ...(args.title ? { title: String(args.title) } : {}),
        };
        break;
      case "custom":
        if (!args.instructions || !String(args.instructions).trim()) {
          throw new Error("`instructions` is required when target_type is `custom`.");
        }
        target = { type: "custom", instructions: String(args.instructions).trim() };
        break;
      default:
        throw new Error(
          `Invalid target_type "${targetType}". Expected uncommittedChanges, baseBranch, commit, or custom.`
        );
    }

    const waitSeconds = clampWaitSeconds(args.wait_seconds, 120);
    await this.ensureConnected();

    let threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
    if (!threadId) {
      const threadParams = {
        cwd,
        ephemeral: args.ephemeral ?? true,
        developerInstructions: mergeDeveloperInstructions(args.developer_instructions),
      };
      if (args.sandbox) threadParams.sandbox = args.sandbox;
      if (args.approval_policy) threadParams.approvalPolicy = args.approval_policy;
      if (args.model) threadParams.model = args.model;

      const threadResp = await this._sendRequest("thread/start", threadParams);
      threadId = threadResp?.thread?.id;
      if (!threadId) {
        throw new Error(`thread/start returned no thread.id: ${JSON.stringify(threadResp)}`);
      }
      this.loadedThreads.add(threadId);
      this.threadCwds.set(threadId, threadResp?.cwd || cwd);
    } else if (!this.loadedThreads.has(threadId)) {
      const resumeResp = await this._sendRequest("thread/resume", { threadId, cwd });
      this.loadedThreads.add(threadId);
      this.threadCwds.set(threadId, resumeResp?.cwd || cwd);
    }

    if (this.activeJobByThread.has(threadId)) {
      const running = this.activeJobByThread.get(threadId);
      throw new Error(`Thread ${threadId} already has a running job (${running.jobId}).`);
    }

    const job = this._createJob({ threadId, cwd, mode: "review" });

    try {
      const revResp = await this._sendRequest("review/start", {
        threadId,
        target,
        delivery: "inline",
      });
      if (revResp?.turn?.id) {
        job.turnId = revResp.turn.id;
        this.jobByTurnKey.set(`${threadId}:${job.turnId}`, job);
      }
    } catch (err) {
      job.errors.push(err.message);
      this._finalizeJob(job, "failed");
      throw err;
    }

    return this._waitForJob(job, waitSeconds);
  }

  async steer(args) {
    assertNotInsideCodex();
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!message) throw new Error("`message` is required and must be non-empty.");

    let job = null;
    if (args.job_id) {
      job = this.jobs.get(String(args.job_id));
      if (!job) throw new Error(`Unknown job_id: ${args.job_id}`);
    }

    const threadId = job?.threadId || String(args.thread_id || "").trim();
    const turnId = job?.turnId || String(args.turn_id || "").trim();
    if (!threadId || !turnId) {
      throw new Error("Provide either `job_id` or both `thread_id` and `turn_id`.");
    }
    if (job && job.status !== "running") {
      throw new Error(`Job ${job.jobId} is no longer running (status=${job.status}).`);
    }

    await this.ensureConnected();
    const res = await this._sendRequest("turn/steer", {
      threadId,
      expectedTurnId: turnId,
      input: [{ type: "text", text: message }],
    });
    return {
      accepted: true,
      thread_id: threadId,
      turn_id: res?.turnId || turnId,
      ...(job ? { job_id: job.jobId, last_event: job.lastEvent } : {}),
    };
  }

  async wait(args) {
    assertNotInsideCodex();
    const jobId = String(args.job_id || "").trim();
    if (!jobId) throw new Error("`job_id` is required.");
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Unknown job_id: ${jobId}`);

    const waitSeconds = clampWaitSeconds(args.wait_seconds, 60);
    await this._waitForJob(job, waitSeconds);
    return this._formatJobSnapshot(job, Boolean(args.include_diff));
  }

  async cancel(args) {
    assertNotInsideCodex();
    let job = null;
    if (args.job_id) {
      job = this.jobs.get(String(args.job_id));
      if (!job) throw new Error(`Unknown job_id: ${args.job_id}`);
    }

    const threadId = job?.threadId || String(args.thread_id || "").trim();
    const turnId = job?.turnId || String(args.turn_id || "").trim();
    if (!threadId || !turnId) {
      throw new Error("Provide either `job_id` or both `thread_id` and `turn_id`.");
    }

    if (job && job.status !== "running") {
      return {
        interrupted: false,
        note: `Job ${job.jobId} already finished with status=${job.status}`,
        ...this._formatJobSnapshot(job, false),
      };
    }

    await this.ensureConnected();
    try {
      await this._sendRequest("turn/interrupt", { threadId, turnId });
    } catch (err) {
      // review/start can replace the outer submission turn id with an inner active turn id.
      const match = String(err.message || "").match(/but found\s+([0-9a-fA-F-]{8,})/);
      if (match && match[1] !== turnId) {
        const activeTurnId = match[1];
        if (job) {
          job.turnId = activeTurnId;
          this.jobByTurnKey.set(`${threadId}:${activeTurnId}`, job);
        }
        await this._sendRequest("turn/interrupt", { threadId, turnId: activeTurnId });
      } else {
        throw err;
      }
    }

    if (job) {
      // Wait briefly for turn/completed(interrupted) so partial output is settled.
      await this._waitForJob(job, 5);
      if (job.status === "running") {
        this._finalizeJob(job, "interrupted");
      }
      return {
        interrupted: true,
        ...this._formatJobSnapshot(job, false),
      };
    }
    return { interrupted: true, thread_id: threadId, turn_id: turnId };
  }

  shutdown() {
    for (const job of this.jobs.values()) {
      if (job.hardTimer) {
        clearTimeout(job.hardTimer);
        job.hardTimer = null;
      }
    }
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end();
      } catch {}
      try {
        this.proc.kill("SIGTERM");
      } catch {}
    }
    this.proc = null;
    this.initPromise = null;
  }
}
