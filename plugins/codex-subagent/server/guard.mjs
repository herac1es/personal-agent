import { readFileSync } from "node:fs";
import path from "node:path";

export const GUARD_ENV_KEYS = Object.freeze({
  ACTIVE: "AGY_CODEX_SUBAGENT_ACTIVE",
  DEPTH: "AGY_CODEX_DELEGATION_DEPTH",
  ORIGIN: "AGY_CODEX_ORIGIN",
});

// Host that launched the bridge ("antigravity" or "claude-code"); set by each host's MCP config.
export const HOST_ORIGIN = (process.env.CODEX_SUBAGENT_HOST || "antigravity").trim() || "antigravity";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const MAX_ANCESTOR_HOPS = 64;

export class CodexRecursionError extends Error {
  constructor(reasons) {
    super(
      `Refusing to invoke Codex: current execution is already inside Codex (${reasons.join("; ")}).`
    );
    this.name = "CodexRecursionError";
    this.code = "CODEX_RECURSION_BLOCKED";
    this.reasons = reasons;
  }
}

function isTruthy(val) {
  return typeof val === "string" && TRUTHY_VALUES.has(val.trim().toLowerCase());
}

function isNonEmpty(val) {
  return typeof val === "string" && val.trim().length > 0;
}

export function parseDelegationDepth(env = process.env) {
  const raw = env[GUARD_ENV_KEYS.DEPTH];
  if (!isNonEmpty(raw)) return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Inspect Linux /proc to collect ancestor process metadata starting from parentPid.
 * Starting from parentPid avoids false positives on our own plugin scripts.
 */
export function readLinuxAncestors(startPid = process.ppid) {
  if (process.platform !== "linux") return [];
  const ancestors = [];
  const seen = new Set();
  let pid = startPid;

  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && Number.isInteger(pid) && pid > 1; hop++) {
    if (seen.has(pid)) break;
    seen.add(pid);

    let statusText = "";
    try {
      statusText = readFileSync(`/proc/${pid}/status`, "utf8");
    } catch {
      break;
    }

    let comm = "";
    let ppid = 0;
    for (const line of statusText.split("\n")) {
      if (line.startsWith("Name:")) {
        comm = line.slice(5).trim();
      } else if (line.startsWith("PPid:")) {
        ppid = Number.parseInt(line.slice(5).trim(), 10) || 0;
      }
    }

    let argv = [];
    try {
      const rawCmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      argv = rawCmd.split("\0").filter(Boolean);
    } catch {
      // Unreadable cmdline; fall back to comm only.
    }

    ancestors.push({ pid, comm, argv });
    pid = ppid;
  }

  return ancestors;
}

export function isCodexProcess(proc) {
  if (!proc) return false;
  const comm = (proc.comm || "").trim();
  const argv = Array.isArray(proc.argv) ? proc.argv : [];
  const arg0Base = argv[0] ? path.basename(argv[0]) : "";

  if (comm === "codex" || arg0Base === "codex") {
    return true;
  }

  // Handle npm wrapper: node .../node_modules/@openai/codex/bin/codex.js
  if (arg0Base === "node" || arg0Base === "nodejs" || comm === "node") {
    const scriptArg = argv.slice(1).find((a) => !a.startsWith("-"));
    if (scriptArg) {
      const normalized = scriptArg.replace(/\\/g, "/");
      const base = path.basename(normalized);
      if (
        normalized.endsWith("/@openai/codex/bin/codex.js") ||
        base === "codex.js" ||
        base === "codex"
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Determine whether the current execution is already running inside Codex
 * (either natively in Codex or downstream of a host -> Codex delegation).
 * Intentionally does NOT inspect Antigravity modelName.
 */
export function detectCodexExecution(options = {}) {
  const env = options.env ?? process.env;
  const reasons = [];

  if (isTruthy(env[GUARD_ENV_KEYS.ACTIVE])) {
    reasons.push(`env ${GUARD_ENV_KEYS.ACTIVE}=${env[GUARD_ENV_KEYS.ACTIVE]}`);
  }

  const depth = parseDelegationDepth(env);
  if (depth >= 1) {
    reasons.push(`env ${GUARD_ENV_KEYS.DEPTH}=${depth}`);
  }

  if (isNonEmpty(env.CODEX_THREAD_ID)) {
    reasons.push("env CODEX_THREAD_ID is set");
  }
  if (isNonEmpty(env.CODEX_SANDBOX)) {
    reasons.push(`env CODEX_SANDBOX=${env.CODEX_SANDBOX}`);
  }
  if (isTruthy(env.CODEX_CI)) {
    reasons.push(`env CODEX_CI=${env.CODEX_CI}`);
  }
  if (isNonEmpty(env.CODEX_EXEC_SERVER_URL)) {
    reasons.push("env CODEX_EXEC_SERVER_URL is set");
  }
  if (isTruthy(env.CODEX_MANAGED_BY_NPM)) {
    reasons.push("env CODEX_MANAGED_BY_NPM is set");
  }

  const ancestors =
    options.ancestors !== undefined
      ? options.ancestors
      : readLinuxAncestors(options.startPid ?? process.ppid);

  for (const proc of ancestors) {
    if (isCodexProcess(proc)) {
      const label = proc.argv?.[0] || proc.comm || "codex";
      reasons.push(`ancestor process pid=${proc.pid} (${label})`);
      break;
    }
  }

  return {
    blocked: reasons.length > 0,
    reasons,
    delegationDepth: depth,
  };
}

export function assertNotInsideCodex(options = {}) {
  const result = detectCodexExecution(options);
  if (result.blocked) {
    throw new CodexRecursionError(result.reasons);
  }
  return result;
}

export function buildOutboundGuardEnv(baseEnv = process.env) {
  const nextDepth = parseDelegationDepth(baseEnv) + 1;
  return {
    ...baseEnv,
    [GUARD_ENV_KEYS.ACTIVE]: "1",
    [GUARD_ENV_KEYS.DEPTH]: String(nextDepth),
    [GUARD_ENV_KEYS.ORIGIN]: HOST_ORIGIN,
  };
}

export function buildOutboundConfigArgs(baseEnv = process.env) {
  const nextDepth = parseDelegationDepth(baseEnv) + 1;
  return [
    "-c",
    `shell_environment_policy.set.${GUARD_ENV_KEYS.ACTIVE}="1"`,
    "-c",
    `shell_environment_policy.set.${GUARD_ENV_KEYS.DEPTH}="${nextDepth}"`,
    "-c",
    `shell_environment_policy.set.${GUARD_ENV_KEYS.ORIGIN}="${HOST_ORIGIN}"`,
  ];
}
