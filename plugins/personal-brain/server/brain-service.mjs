import fs from "node:fs";
import { loadBrainConfig } from "./config.mjs";
import {
  gitBranchVault,
  gitCommitVault,
  gitCreatePrVault,
  gitDiffVault,
  gitLogVault,
  gitPushVault,
  gitRevertVault,
  gitStatusVault,
  gitSyncVault,
} from "./git-ops.mjs";
import { SqliteVaultIndex } from "./index-sqlite.mjs";
import {
  BrainError,
  captureToVault,
  checkProfileLineBudget,
  getVaultTemplateStatus,
  readProfileBootstrap,
  readVaultDocument,
  upsertWikiDocument,
} from "./vault.mjs";

export class BrainService {
  constructor(options = {}) {
    this.options = options;
    this.indexes = new Map();
    this._configMtimeMs = null;
    this.config = loadBrainConfig(options);
    this._configMtimeMs = this._readConfigMtimeMs(this.config.sourcePath);
  }

  _readConfigMtimeMs(configPath) {
    if (!configPath) return null;
    try {
      return fs.statSync(configPath).mtimeMs;
    } catch {
      return null;
    }
  }

  ensureFreshConfig() {
    if (this.options.vaults || this.options.vaultPath) return;
    const currentMtime = this._readConfigMtimeMs(this.config.sourcePath);
    if (currentMtime === this._configMtimeMs) return;

    const prevVaults = this.config.vaults || {};
    this.config = loadBrainConfig(this.options);
    this._configMtimeMs = this._readConfigMtimeMs(this.config.sourcePath);

    // Close cached SQLite handles for vaults removed or relocated after config change
    for (const [name, idx] of this.indexes.entries()) {
      const next = this.config.vaults[name];
      const prev = prevVaults[name];
      if (!next || !prev || next.path !== prev.path || next.indexPath !== prev.indexPath) {
        idx.close();
        this.indexes.delete(name);
      }
    }
  }

  _refreshMountedState(vault) {
    const nowMounted = fs.existsSync(vault.path) && fs.statSync(vault.path).isDirectory();
    if (vault.mounted && !nowMounted && this.indexes.has(vault.name)) {
      this.indexes.get(vault.name).close();
      this.indexes.delete(vault.name);
    }
    vault.mounted = nowMounted;
    return nowMounted;
  }

  getVault(vaultName = null) {
    this.ensureFreshConfig();
    const configuredNames = Object.keys(this.config.vaults || {});
    if (configuredNames.length === 0) {
      throw new BrainError(
        "No personal-brain vault is configured. Run `cli.mjs init --path <vault-dir> --set-config`, pass `--vault-path <vault-dir>`, or set PERSONAL_BRAIN_ROOT.",
        "VAULT_NOT_CONFIGURED",
      );
    }
    const name = vaultName || this.config.defaultVault;
    const vault = this.config.vaults[name];
    if (!vault) {
      throw new BrainError(
        `Unknown vault "${name}". Configured vaults: ${configuredNames.join(", ")}.`,
        "UNKNOWN_VAULT",
      );
    }
    if (!this._refreshMountedState(vault)) {
      throw new BrainError(
        `Vault "${name}" is configured at ${vault.path} but currently not mounted/present.`,
        "VAULT_NOT_MOUNTED",
      );
    }
    return vault;
  }

  getTargetVaults({ vaults = null, includeSealed = false } = {}) {
    this.ensureFreshConfig();
    if (Array.isArray(vaults) && vaults.length > 0) {
      return vaults.map((name) => this.getVault(name));
    }

    const configured = Object.values(this.config.vaults || {});
    if (configured.length === 0) {
      throw new BrainError(
        "No personal-brain vault is configured. Run `cli.mjs init --path <vault-dir> --set-config`, pass `--vault-path <vault-dir>`, or set PERSONAL_BRAIN_ROOT.",
        "VAULT_NOT_CONFIGURED",
      );
    }

    return configured.filter((v) => {
      if (!this._refreshMountedState(v)) return false;
      if (v.kind === "sealed" && !includeSealed) return false;
      return true;
    });
  }

  getIndex(vaultName) {
    const vault = this.getVault(vaultName);
    let idx = this.indexes.get(vault.name);
    if (!idx) {
      idx = new SqliteVaultIndex(vault);
      this.indexes.set(vault.name, idx);
    }
    return idx;
  }

  close() {
    for (const idx of this.indexes.values()) {
      idx.close();
    }
    this.indexes.clear();
  }

  bootstrap({ vaults = null, max_lines = 200, include_sealed = false } = {}) {
    const targetVaults = this.getTargetVaults({ vaults, includeSealed: include_sealed });
    const profiles = [];
    const stats = [];

    for (const v of targetVaults) {
      const idx = this.getIndex(v.name);
      idx.sync({ forceFull: false });
      profiles.push({
        vault: v.name,
        ...readProfileBootstrap(v, max_lines),
      });
      stats.push(idx.getStats());
    }

    return {
      default_vault: this.config.defaultVault,
      configured_vaults: Object.values(this.config.vaults).map((v) => ({
        name: v.name,
        kind: v.kind,
        mounted: v.mounted,
        path: v.path,
      })),
      profiles,
      stats,
    };
  }

  search({
    query,
    vaults = null,
    include_sealed = false,
    domains = null,
    types = null,
    status = ["active"],
    time_from = null,
    time_to = null,
    limit = 10,
  } = {}) {
    if (!query || typeof query !== "string" || !query.trim()) {
      throw new BrainError("search query must be a non-empty string.", "INVALID_ARGUMENT");
    }

    const targetVaults = this.getTargetVaults({ vaults, includeSealed: include_sealed });
    const allHits = [];

    for (const v of targetVaults) {
      const idx = this.getIndex(v.name);
      idx.sync({ forceFull: false });
      const hits = idx.search({
        query,
        domains,
        types,
        statuses: status,
        timeFrom: time_from,
        timeTo: time_to,
        limit,
      });
      allHits.push(...hits);
    }

    allHits.sort((a, b) => b.score - a.score);
    const trimmed = allHits.slice(0, limit);

    return {
      query,
      total_returned: trimmed.length,
      searched_vaults: targetVaults.map((v) => v.name),
      results: trimmed,
    };
  }

  read({
    doc_id = null,
    vault = null,
    path: relPath = null,
    section = "full",
    start_line = null,
    end_line = null,
  } = {}) {
    let targetVaultName = vault;
    let targetRelPath = relPath;

    if (doc_id && !targetRelPath) {
      this.ensureFreshConfig();
      const colonIdx = doc_id.indexOf(":");
      let lookupVaults = [];
      if (colonIdx !== -1 && this.config.vaults[doc_id.slice(0, colonIdx)]) {
        lookupVaults = [this.getVault(doc_id.slice(0, colonIdx))];
      } else {
        lookupVaults = this.getTargetVaults({
          vaults: targetVaultName ? [targetVaultName] : null,
          includeSealed: false,
        });
      }

      for (const v of lookupVaults) {
        const idx = this.getIndex(v.name);
        idx.sync({ forceFull: false });
        const meta = idx.getDocumentMeta(doc_id);
        if (meta) {
          targetVaultName = v.name;
          targetRelPath = meta.rel_path;
          break;
        }
      }

      if (!targetRelPath) {
        throw new BrainError(`Document not found for doc_id "${doc_id}".`, "NOT_FOUND");
      }
    }

    if (!targetRelPath) {
      throw new BrainError("Provide either doc_id or path to read a document.", "INVALID_ARGUMENT");
    }

    const v = this.getVault(targetVaultName);
    return readVaultDocument(v, targetRelPath, {
      section,
      startLine: start_line,
      endLine: end_line,
    });
  }

  graph({ doc_id, vault = null, depth = 1, direction = "both" } = {}) {
    if (!doc_id || typeof doc_id !== "string") {
      throw new BrainError("doc_id is required for brain_graph.", "INVALID_ARGUMENT");
    }

    const colonIdx = doc_id.indexOf(":");
    const explicitVault =
      vault || (colonIdx !== -1 && this.config.vaults[doc_id.slice(0, colonIdx)] ? doc_id.slice(0, colonIdx) : null);

    const lookupVaults = explicitVault
      ? [this.getVault(explicitVault)]
      : this.getTargetVaults({ includeSealed: false });

    for (const v of lookupVaults) {
      const idx = this.getIndex(v.name);
      idx.sync({ forceFull: false });
      const res = idx.graphNeighbors(doc_id, { depth, direction });
      if (res) return res;
    }

    throw new BrainError(`Document not found in graph: "${doc_id}".`, "NOT_FOUND");
  }

  capture({
    vault = null,
    kind = "session",
    content,
    title = null,
    tags = [],
    source_ref = null,
    date = null,
    idempotency_key = null,
  } = {}) {
    const v = this.getVault(vault);
    const result = captureToVault(v, {
      kind,
      content,
      title,
      tags,
      sourceRef: source_ref,
      date,
      idempotencyKey: idempotency_key,
    });
    const idx = this.getIndex(v.name);
    idx.indexSingleFile(result.rel_path);
    return result;
  }

  upsert({
    vault = null,
    rel_path,
    frontmatter,
    compiled_truth = null,
    timeline_entry = null,
    body = null,
    expected_hash = null,
  } = {}) {
    const v = this.getVault(vault);
    const result = upsertWikiDocument(v, {
      relPath: rel_path,
      frontmatter,
      compiledTruth: compiled_truth,
      timelineEntry: timeline_entry,
      body,
      expectedHash: expected_hash,
    });
    const idx = this.getIndex(v.name);
    idx.indexSingleFile(result.rel_path);
    return result;
  }

  maintain({
    action = "status",
    vault = null,
    message = null,
    force = false,
    paths = null,
    path: relPath = null,
    ref = null,
    staged = false,
    max_lines = 200,
    limit = 10,
    branch = null,
    base = null,
    create = true,
    commit_sha = null,
    remote = "origin",
    set_upstream = true,
    title = null,
    body = "",
    draft = false,
    push = true,
    cleanup_merged = false,
  } = {}) {
    const targetVaults = vault
      ? [this.getVault(vault)]
      : this.getTargetVaults({ includeSealed: false });
    const singleVault = () => this.getVault(vault);

    switch (action) {
      case "status": {
        return {
          action: "status",
          vaults: targetVaults.map((v) => {
            const idx = this.getIndex(v.name);
            idx.sync({ forceFull: false });
            return {
              ...idx.getStats(),
              profile_budget: checkProfileLineBudget(v),
              template: getVaultTemplateStatus(v.path),
            };
          }),
        };
      }
      case "reindex": {
        return {
          action: "reindex",
          force_full: Boolean(force),
          vaults: targetVaults.map((v) => this.getIndex(v.name).sync({ forceFull: Boolean(force) })),
        };
      }
      case "lint": {
        return {
          action: "lint",
          vaults: targetVaults.map((v) => {
            const idx = this.getIndex(v.name);
            idx.sync({ forceFull: false });
            return {
              vault: v.name,
              profile_budget: checkProfileLineBudget(v),
              template: getVaultTemplateStatus(v.path),
              ...idx.getLintFindings(),
            };
          }),
        };
      }
      case "git_status": {
        return {
          action: "git_status",
          vaults: targetVaults.map((v) => gitStatusVault(v, { remote })),
        };
      }
      case "git_diff": {
        return {
          action: "git_diff",
          vaults: targetVaults.map((v) =>
            gitDiffVault(v, { paths, ref, staged, maxLines: max_lines }),
          ),
        };
      }
      case "git_log": {
        return {
          action: "git_log",
          vaults: targetVaults.map((v) => gitLogVault(v, { path: relPath, limit })),
        };
      }
      case "git_branch": {
        const v = singleVault();
        const res = gitBranchVault(v, { branch, base, create });
        if (res.switched) {
          res.index_sync = this.getIndex(v.name).sync({ forceFull: false });
        }
        return { action: "git_branch", vaults: [res] };
      }
      case "git_commit": {
        const v = singleVault();
        const res = gitCommitVault(v, { message, paths, branch });
        if (res.branch_switched) {
          res.index_sync = this.getIndex(v.name).sync({ forceFull: false });
        }
        return { action: "git_commit", vaults: [res] };
      }
      case "git_revert": {
        const v = singleVault();
        const res = gitRevertVault(v, { commitSha: commit_sha });
        res.index_sync = this.getIndex(v.name).sync({ forceFull: false });
        return { action: "git_revert", vaults: [res] };
      }
      case "git_push": {
        const v = singleVault();
        const res = gitPushVault(v, { remote, branch, setUpstream: set_upstream });
        return { action: "git_push", vaults: [res] };
      }
      case "git_create_pr": {
        const v = singleVault();
        const res = gitCreatePrVault(v, {
          title,
          body,
          base,
          branch,
          remote,
          draft,
          push,
        });
        return { action: "git_create_pr", vaults: [res] };
      }
      case "git_sync": {
        const v = singleVault();
        const res = gitSyncVault(v, { remote, base, cleanupMerged: cleanup_merged });
        res.index_sync = this.getIndex(v.name).sync({ forceFull: false });
        return { action: "git_sync", vaults: [res] };
      }
      default:
        throw new BrainError(
          `Unknown maintain action "${action}". Allowed: status, lint, reindex, git_status, git_diff, git_log, git_branch, git_commit, git_revert, git_push, git_create_pr, git_sync.`,
          "INVALID_ARGUMENT",
        );
    }
  }
}
