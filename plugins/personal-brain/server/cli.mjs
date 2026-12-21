#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrainService } from "./brain-service.mjs";
import {
  DEFAULT_CONFIG_PATH,
  expandHome,
  loadBrainConfig,
  saveBrainConfig,
} from "./config.mjs";
import {
  BrainError,
  DEFAULT_AGENT_REPO_URL,
  checkFilesForRedaction,
  checkStagedForRedaction,
  detectPluginOriginRepoUrl,
  initVault,
  upgradeVault,
} from "./vault.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const positional = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function splitCsv(val) {
  if (!val || typeof val !== "string") return null;
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function printHelp() {
  const help = `personal-brain CLI (100% local Markdown/OKF + SQLite FTS5)

Commands:
  init --path <dir> [--name <vault>] [--kind main|sealed] [--set-config] [--config <file>] [--no-git-init] [--agent-repo <url>]
      Initialize vault directories, OKF schema, redaction config, governance templates (AGENTS.md, README.md, scripts/bootstrap.sh), profile templates, Git repo, and pre-commit hook.

  upgrade [--vault <name>] [--vault-path <dir>] [--config <file>] [--dry-run] [--agent-repo <url>]
      Sync vault architecture/governance files (AGENTS.md, README.md, scripts/bootstrap.sh, .gitignore, .brain/schema.json) from plugin templates without touching personal notes.

Global options (supported on all vault commands):
  --vault-path <dir>    Target an explicit vault directory directly (overrides config file)
  --config <file>       Use a specific multi-vault config JSON file

  status [--vault <name>]
      Show vault document counts, broken link count, and profile line budget.

  reindex [--vault <name>] [--full]
      Incrementally sync (or --full rebuild) the disposable local SQLite index.

  search <query> [--vault <name>] [--domains a,b] [--types a,b] [--status active] [--limit 10] [--include-sealed]
      Run CJK-friendly hybrid BM25 search and return L0/L1 summaries.

  read <doc_id_or_path> [--vault <name>] [--section full|compiled_truth|timeline] [--start N] [--end N]
      Read L2 content and content_hash of a document.

  graph <doc_id> [--depth 1|2] [--direction in|out|both]
      Inspect deterministic wikilink/relation neighbors around a document.

  capture --content <text> [--kind session|journal|decision|quarantine] [--title <t>] [--tags a,b] [--vault <name>]
      Append a low-friction entry through the Redaction Gate.

  lint [--vault <name>]
      Report broken links, stale_after documents, duplicate titles, orphan wiki pages, and quarantine backlog.

  commit [--vault <name>] [--message <msg>] [--paths a,b] [--branch <name>]
      Stage specified paths (or all changes), run the Redaction Gate, and create a local Git commit.

  git-status [--vault <name>] [--remote origin]
      Show branch, ahead/behind, and dirty/untracked files.

  git-diff [--vault <name>] [--paths a,b] [--ref <ref>] [--staged] [--max-lines 200]
      Show bounded Git diff and untracked files.

  git-log [--vault <name>] [--path <rel_path>] [--limit 10]
      Show recent Git commits for the vault or a single file.

  git-branch <branch> [--vault <name>] [--base <ref>] [--no-create]
      Create or switch to a local Git branch and incrementally reindex.

  git-revert <commit_sha> [--vault <name>]
      Safely revert a commit (no force/reset) and incrementally reindex.

  git-push [--vault <name>] [--branch <name>] [--remote origin]
      Redaction-check outgoing commits and push a non-protected topic branch.

  git-pr --title <title> [--body <body>] [--branch <name>] [--base main] [--draft] [--no-push] [--vault <name>]
      Push topic branch (unless --no-push) and open an idempotent GitHub PR via gh CLI.

  git-sync [--vault <name>] [--base main] [--remote origin] [--cleanup-merged]
      Fetch remote, fast-forward base branch on a clean tree, and reindex.

  redaction-check [--staged | <rel_path...>] [--vault <dir_or_name>]
      Run deterministic redaction checks (used by Git pre-commit hook). Exits 1 on violation.

  print-mcp-config [--vault-path <dir>] [--config <file>]
      Print ready-to-use MCP configuration snippets for Codex and Claude Code.
`;
  process.stdout.write(help);
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "init") {
    const vaultName = typeof flags.name === "string" ? flags.name : "main";
    const vaultKind = flags.kind === "sealed" ? "sealed" : "main";
    const rawTarget =
      typeof flags.path === "string"
        ? flags.path
        : vaultKind === "main" && process.env.PERSONAL_BRAIN_ROOT
          ? process.env.PERSONAL_BRAIN_ROOT
          : null;
    if (!rawTarget) {
      throw new BrainError(
        "init requires --path <vault-dir> (or set PERSONAL_BRAIN_ROOT for main vault).",
        "INVALID_ARGUMENT",
      );
    }
    const targetPath = path.resolve(expandHome(rawTarget));
    const gitInit = !flags["no-git-init"];
    const agentRepoUrl =
      typeof flags["agent-repo"] === "string"
        ? flags["agent-repo"]
        : process.env.PERSONAL_AGENT_REPO || detectPluginOriginRepoUrl() || DEFAULT_AGENT_REPO_URL;

    const res = initVault(targetPath, {
      vaultKind,
      cliScriptPath: __filename,
      gitInit,
      agentRepoUrl,
    });

    if (flags["set-config"]) {
      const cfgPath = expandHome(
        typeof flags.config === "string"
          ? flags.config
          : process.env.PERSONAL_BRAIN_CONFIG || DEFAULT_CONFIG_PATH,
      );
      let existing = { defaultVault: "main", vaults: {} };
      if (fs.existsSync(cfgPath)) {
        existing = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      }
      existing.vaults = existing.vaults || {};
      existing.vaults[vaultName] = {
        path: targetPath,
        kind: vaultKind,
        optional: vaultKind === "sealed",
      };
      if (!existing.defaultVault || vaultName === "main") {
        existing.defaultVault = existing.vaults.main ? "main" : vaultName;
      }
      res.config_saved = saveBrainConfig(existing, cfgPath);
    }

    // Build initial SQLite index immediately
    const svc = new BrainService({
      defaultVault: vaultName,
      vaults: { [vaultName]: { path: targetPath, kind: vaultKind } },
    });
    try {
      res.index = svc.maintain({ action: "reindex", vault: vaultName, force: false });
    } finally {
      svc.close();
    }

    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return;
  }

  if (cmd === "upgrade") {
    const explicitVaultPath =
      typeof flags["vault-path"] === "string" ? expandHome(flags["vault-path"]) : null;
    const vaultNameArg = typeof flags.vault === "string" ? flags.vault : null;
    let targetPath;
    let vaultKind = flags.kind === "sealed" ? "sealed" : "main";

    if (explicitVaultPath) {
      targetPath = path.resolve(explicitVaultPath);
    } else {
      const cfg = loadBrainConfig({
        configPath: typeof flags.config === "string" ? flags.config : null,
      });
      const vName = vaultNameArg || cfg.defaultVault;
      const vCfg = vName ? cfg.vaults[vName] : null;
      if (!vCfg) {
        throw new BrainError(
          "No personal-brain vault is configured. Pass --vault-path <vault-dir> or configure a vault via `init --set-config`.",
          "VAULT_NOT_CONFIGURED",
        );
      }
      targetPath = vCfg.path;
      vaultKind = vCfg.kind || vaultKind;
    }

    const res = upgradeVault(targetPath, {
      vaultKind,
      dryRun: Boolean(flags["dry-run"]),
      cliScriptPath: __filename,
      agentRepoUrl:
        typeof flags["agent-repo"] === "string"
          ? flags["agent-repo"]
          : process.env.PERSONAL_AGENT_REPO || null,
      fallbackAgentRepoUrl: detectPluginOriginRepoUrl() || DEFAULT_AGENT_REPO_URL,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return;
  }

  if (cmd === "redaction-check") {
    const explicitVaultPath =
      typeof flags["vault-path"] === "string" ? expandHome(flags["vault-path"]) : null;
    const vaultArg = typeof flags.vault === "string" ? expandHome(flags.vault) : null;
    const directDir = explicitVaultPath || vaultArg;
    let vaultConfig;

    if (directDir && fs.existsSync(directDir) && fs.statSync(directDir).isDirectory()) {
      vaultConfig = {
        name: path.basename(directDir),
        path: path.resolve(directDir),
        kind: "main",
      };
    } else {
      const cfg = loadBrainConfig({
        configPath: typeof flags.config === "string" ? flags.config : null,
      });
      const vName = vaultArg || cfg.defaultVault;
      vaultConfig = vName ? cfg.vaults[vName] : null;
      if (!vaultConfig) {
        process.stderr.write(`Unknown or unconfigured vault: ${vName || "(none)"}\n`);
        process.exit(1);
      }
    }

    const result = flags.staged
      ? checkStagedForRedaction(vaultConfig)
      : checkFilesForRedaction(vaultConfig, positional.slice(1));
    if (!result.ok) {
      process.stderr.write(
        `[personal-brain] Redaction check FAILED (${result.findings.length} file(s)):\n` +
          JSON.stringify(result.findings, null, 2) +
          "\n",
      );
      process.exit(1);
    }
    if (!flags.quiet) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    }
    return;
  }

  if (cmd === "print-mcp-config") {
    const serverPath = path.join(__dirname, "brain-mcp-server.mjs");
    const envObj = {};
    if (typeof flags["vault-path"] === "string") {
      envObj.PERSONAL_BRAIN_ROOT = path.resolve(expandHome(flags["vault-path"]));
    }
    if (typeof flags.config === "string") {
      envObj.PERSONAL_BRAIN_CONFIG = path.resolve(expandHome(flags.config));
    }
    const hasEnv = Object.keys(envObj).length > 0;
    const tomlLines = [
      "[mcp_servers.personal_brain]",
      'command = "node"',
      `args = ["--no-warnings=ExperimentalWarning", "${serverPath}"]`,
    ];
    if (hasEnv) {
      tomlLines.push("", "[mcp_servers.personal_brain.env]");
      for (const [k, v] of Object.entries(envObj)) {
        tomlLines.push(`${k} = ${JSON.stringify(v)}`);
      }
    }
    const out = {
      codex_config_toml: tomlLines.join("\n"),
      claude_or_generic_mcp_json: {
        mcpServers: {
          personal_brain: {
            command: "node",
            args: ["--no-warnings=ExperimentalWarning", serverPath],
            ...(hasEnv ? { env: envObj } : {}),
          },
        },
      },
    };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return;
  }

  const service = new BrainService({
    vaultPath: typeof flags["vault-path"] === "string" ? flags["vault-path"] : null,
    configPath: typeof flags.config === "string" ? flags.config : null,
  });
  try {
    let result;
    switch (cmd) {
      case "bootstrap":
        result = service.bootstrap({
          vaults: splitCsv(flags.vault),
          max_lines: flags["max-lines"] ? Number(flags["max-lines"]) : 200,
          include_sealed: Boolean(flags["include-sealed"]),
        });
        break;
      case "status":
        result = service.maintain({
          action: "status",
          vault: typeof flags.vault === "string" ? flags.vault : null,
        });
        break;
      case "reindex":
        result = service.maintain({
          action: "reindex",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          force: Boolean(flags.full),
        });
        break;
      case "lint":
        result = service.maintain({
          action: "lint",
          vault: typeof flags.vault === "string" ? flags.vault : null,
        });
        break;
      case "commit":
        result = service.maintain({
          action: "git_commit",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          message: typeof flags.message === "string" ? flags.message : null,
          paths:
            flags.paths === undefined
              ? null
              : typeof flags.paths === "string"
                ? splitCsv(flags.paths) || []
                : [],
          branch: typeof flags.branch === "string" ? flags.branch : null,
        });
        break;
      case "git-status":
        result = service.maintain({
          action: "git_status",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          remote: typeof flags.remote === "string" ? flags.remote : "origin",
        });
        break;
      case "git-diff":
        result = service.maintain({
          action: "git_diff",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          paths: splitCsv(flags.paths),
          ref: typeof flags.ref === "string" ? flags.ref : null,
          staged: Boolean(flags.staged),
          max_lines: flags["max-lines"] ? Number(flags["max-lines"]) : 200,
        });
        break;
      case "git-log":
        result = service.maintain({
          action: "git_log",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          path: typeof flags.path === "string" ? flags.path : null,
          limit: flags.limit ? Number(flags.limit) : 10,
        });
        break;
      case "git-branch":
        result = service.maintain({
          action: "git_branch",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          branch: positional[1] || (typeof flags.branch === "string" ? flags.branch : null),
          base: typeof flags.base === "string" ? flags.base : null,
          create: !flags["no-create"],
        });
        break;
      case "git-revert":
        result = service.maintain({
          action: "git_revert",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          commit_sha: positional[1] || (typeof flags.sha === "string" ? flags.sha : null),
        });
        break;
      case "git-push":
        result = service.maintain({
          action: "git_push",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          remote: typeof flags.remote === "string" ? flags.remote : "origin",
          branch: typeof flags.branch === "string" ? flags.branch : null,
          set_upstream: !flags["no-upstream"],
        });
        break;
      case "git-pr":
        result = service.maintain({
          action: "git_create_pr",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          title: typeof flags.title === "string" ? flags.title : null,
          body: typeof flags.body === "string" ? flags.body : "",
          base: typeof flags.base === "string" ? flags.base : null,
          branch: typeof flags.branch === "string" ? flags.branch : null,
          remote: typeof flags.remote === "string" ? flags.remote : "origin",
          draft: Boolean(flags.draft),
          push: !flags["no-push"],
        });
        break;
      case "git-sync":
        result = service.maintain({
          action: "git_sync",
          vault: typeof flags.vault === "string" ? flags.vault : null,
          remote: typeof flags.remote === "string" ? flags.remote : "origin",
          base: typeof flags.base === "string" ? flags.base : null,
          cleanup_merged: Boolean(flags["cleanup-merged"]),
        });
        break;
      case "search": {
        const query = positional.slice(1).join(" ").trim();
        result = service.search({
          query,
          vaults: splitCsv(flags.vault),
          include_sealed: Boolean(flags["include-sealed"]),
          domains: splitCsv(flags.domains),
          types: splitCsv(flags.types),
          status: splitCsv(flags.status) || ["active"],
          time_from: typeof flags["time-from"] === "string" ? flags["time-from"] : null,
          time_to: typeof flags["time-to"] === "string" ? flags["time-to"] : null,
          limit: flags.limit ? Number(flags.limit) : 10,
        });
        break;
      }
      case "read": {
        const target = positional[1];
        const isPathLike = target && target.endsWith(".md") && !target.includes(":");
        result = service.read({
          doc_id: isPathLike ? null : target,
          path: isPathLike ? target : null,
          vault: typeof flags.vault === "string" ? flags.vault : null,
          section: typeof flags.section === "string" ? flags.section : "full",
          start_line: flags.start ? Number(flags.start) : null,
          end_line: flags.end ? Number(flags.end) : null,
        });
        break;
      }
      case "graph":
        result = service.graph({
          doc_id: positional[1],
          vault: typeof flags.vault === "string" ? flags.vault : null,
          depth: flags.depth ? Number(flags.depth) : 1,
          direction: typeof flags.direction === "string" ? flags.direction : "both",
        });
        break;
      case "capture":
        result = service.capture({
          vault: typeof flags.vault === "string" ? flags.vault : null,
          kind: typeof flags.kind === "string" ? flags.kind : "session",
          content: typeof flags.content === "string" ? flags.content : "",
          title: typeof flags.title === "string" ? flags.title : null,
          tags: splitCsv(flags.tags) || [],
          source_ref: typeof flags.source === "string" ? flags.source : null,
          date: typeof flags.date === "string" ? flags.date : null,
          idempotency_key: typeof flags.key === "string" ? flags.key : null,
        });
        break;
      default:
        throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } finally {
    service.close();
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`[personal-brain] Error (${err.code || "ERROR"}): ${err.message}\n`);
  if (err.details) {
    process.stderr.write(JSON.stringify(err.details, null, 2) + "\n");
  }
  process.exit(1);
}
