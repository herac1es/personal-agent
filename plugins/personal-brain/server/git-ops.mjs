import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadRedactionConfig, scanForRedaction } from "./redaction.mjs";
import {
  BrainError,
  checkFilesForRedaction,
  checkStagedForRedaction,
  getStagedFiles,
  resolveSafeVaultPath,
} from "./vault.mjs";

const PROTECTED_BRANCH_NAMES = new Set(["main", "master"]);

function localDateString(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function runCommand(bin, args, cwd, { allowFail = false, errorCode = "GIT_COMMAND_FAILED" } = {}) {
  const finalArgs = bin === "git" ? ["-c", "core.quotepath=false", ...args] : args;
  try {
    const stdout = execFileSync(bin, finalArgs, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout, stderr: "" };
  } catch (err) {
    const stdout = typeof err.stdout === "string" ? err.stdout : "";
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    if (allowFail) {
      return { ok: false, stdout, stderr, status: err.status ?? 1, err };
    }
    const detail = (stderr || stdout || err.message || "").trim();
    throw new BrainError(
      `${bin} ${args[0] || ""} failed: ${detail}`,
      err.code === "ENOENT" ? `${bin.toUpperCase()}_NOT_FOUND` : errorCode,
      { command: [bin, ...args.slice(0, 3)].join(" "), stderr: stderr.trim() || undefined },
    );
  }
}

function ensureGitRepo(vaultConfig) {
  const cwd = vaultConfig.path;
  if (!fs.existsSync(path.join(cwd, ".git"))) {
    throw new BrainError(`Vault "${vaultConfig.name}" is not a Git repository.`, "NOT_A_GIT_REPO");
  }
  return cwd;
}

function assertSafeRefArg(value, label, errorCode = "INVALID_ARGUMENT") {
  if (!value || typeof value !== "string" || !value.trim()) {
    throw new BrainError(`${label} must be a non-empty string.`, errorCode);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new BrainError(`Invalid ${label}: "${value}".`, errorCode);
  }
  return trimmed;
}

function validateBranchName(cwd, branch) {
  const trimmed = assertSafeRefArg(branch, "branch", "INVALID_BRANCH_NAME");
  const check = runCommand("git", ["check-ref-format", "--branch", trimmed], cwd, {
    allowFail: true,
  });
  if (!check.ok) {
    throw new BrainError(`Invalid Git branch name: "${trimmed}".`, "INVALID_BRANCH_NAME");
  }
  return trimmed;
}

function getCurrentBranch(cwd) {
  const sym = runCommand("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, {
    allowFail: true,
  });
  if (sym.ok && sym.stdout.trim()) return sym.stdout.trim();
  const rev = runCommand("git", ["rev-parse", "--abbrev-ref", "HEAD"], cwd, { allowFail: true });
  return rev.ok ? rev.stdout.trim() : "HEAD";
}

function getHeadSha(cwd, { short = true } = {}) {
  const args = short ? ["rev-parse", "--short", "HEAD"] : ["rev-parse", "HEAD"];
  const res = runCommand("git", args, cwd, { allowFail: true });
  return res.ok ? res.stdout.trim() : null;
}

function detectDefaultBranch(cwd, remote = "origin") {
  const sym = runCommand(
    "git",
    ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`],
    cwd,
    { allowFail: true },
  );
  if (sym.ok && sym.stdout.trim()) {
    const ref = sym.stdout.trim();
    const prefix = `${remote}/`;
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
  }

  for (const candidate of ["main", "master"]) {
    const exists = runCommand(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`],
      cwd,
      { allowFail: true },
    );
    if (exists.ok) return candidate;
  }
  return "main";
}

function isProtectedBranch(branch, defaultBranch) {
  return branch === defaultBranch || PROTECTED_BRANCH_NAMES.has(branch);
}

function normalizeScopedPaths(vaultRoot, paths) {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    if (typeof p !== "string" || !p.trim()) continue;
    const { relPath } = resolveSafeVaultPath(vaultRoot, p.trim());
    if (!relPath || relPath === ".") {
      throw new BrainError(
        `Invalid path "${p}": pass specific relative file or directory paths.`,
        "INVALID_PATH",
      );
    }
    if (!seen.has(relPath)) {
      seen.add(relPath);
      out.push(relPath);
    }
  }
  return out;
}

function parsePorcelainStatus(stdout) {
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  let branchLine = "";
  const staged = [];
  const modified = [];
  const deleted = [];
  const untracked = [];
  const conflicted = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      branchLine = line.slice(3).trim();
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    let filePath = line.slice(3).trim();
    const renameIdx = filePath.indexOf(" -> ");
    if (renameIdx !== -1) {
      filePath = filePath.slice(renameIdx + 4);
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      try {
        filePath = JSON.parse(filePath);
      } catch {
        filePath = filePath.slice(1, -1);
      }
    }

    if (x === "?" && y === "?") {
      untracked.push(filePath);
      continue;
    }
    if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) {
      conflicted.push(filePath);
      continue;
    }
    if (x !== " " && x !== "?") {
      staged.push(filePath);
    }
    if (y === "D" || x === "D") {
      deleted.push(filePath);
    } else if (y !== " ") {
      modified.push(filePath);
    }
  }

  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const trackingMatch = branchLine.match(/^[^.]+\.\.\.([^\s\[]+)(?:\s+\[(.+)\])?/);
  if (trackingMatch) {
    upstream = trackingMatch[1];
    const counts = trackingMatch[2] || "";
    const aheadMatch = counts.match(/ahead (\d+)/);
    const behindMatch = counts.match(/behind (\d+)/);
    if (aheadMatch) ahead = Number(aheadMatch[1]);
    if (behindMatch) behind = Number(behindMatch[1]);
  }

  return { upstream, ahead, behind, staged, modified, deleted, untracked, conflicted };
}

function resolvePushSourceRef(cwd, currentBranch, targetBranch) {
  if (targetBranch === currentBranch) {
    return { sourceRef: "HEAD", localBranch: currentBranch, isExistingLocalBranch: true };
  }
  const hasLocalTarget = runCommand(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`],
    cwd,
    { allowFail: true },
  );
  if (hasLocalTarget.ok) {
    return {
      sourceRef: `refs/heads/${targetBranch}`,
      localBranch: targetBranch,
      isExistingLocalBranch: true,
    };
  }
  return { sourceRef: "HEAD", localBranch: currentBranch, isExistingLocalBranch: false };
}

function checkOutgoingCommitsRedaction(vaultConfig, remote, baseBranch, sourceRef = "HEAD") {
  const cwd = vaultConfig.path;
  const cfg = loadRedactionConfig(cwd, vaultConfig.kind);
  if (!cfg?.enabled) {
    return { ok: true, checked_commits: 0, checked_blobs: 0, findings: [] };
  }

  // Only exclude commits verified to exist on the remote tracking base branch.
  // On a fresh remote without refs/remotes/<remote>/<base>, scan all reachable commits.
  let revRange = sourceRef;
  const remoteBaseRef = `refs/remotes/${remote}/${baseBranch}`;
  if (
    runCommand("git", ["rev-parse", "--verify", "--quiet", remoteBaseRef], cwd, { allowFail: true })
      .ok
  ) {
    revRange = `${remoteBaseRef}..${sourceRef}`;
  }

  const revList = runCommand("git", ["rev-list", revRange], cwd, {
    errorCode: "REDACTION_SCAN_FAILED",
  });
  const commits = revList.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const scannedBlobs = new Set();
  const findings = [];

  for (const commitSha of commits) {
    const msgRes = runCommand("git", ["log", "-1", "--format=%B", commitSha], cwd, {
      errorCode: "REDACTION_SCAN_FAILED",
    });
    const msgScan = scanForRedaction(msgRes.stdout, cfg);
    if (!msgScan.ok) {
      findings.push({
        commit: commitSha.slice(0, 7),
        rel_path: "<commit-message>",
        blob: null,
        violations: msgScan.violations,
      });
    }

    // Pass -m so merge-commit conflict resolutions are also enumerated against each parent.
    const treeDiff = runCommand(
      "git",
      ["diff-tree", "--no-commit-id", "-m", "-r", "--raw", "--root", "--no-renames", commitSha],
      cwd,
      { errorCode: "REDACTION_SCAN_FAILED" },
    );

    for (const line of treeDiff.stdout.split(/\r?\n/)) {
      if (!line.startsWith(":")) continue;
      const tabIdx = line.indexOf("\t");
      if (tabIdx === -1) continue;
      const metaParts = line.slice(1, tabIdx).trim().split(/\s+/);
      const newOid = metaParts[3];
      const status = metaParts[4];
      const relPath = line.slice(tabIdx + 1).trim();

      if (!relPath || status === "D" || !newOid || /^0+$/.test(newOid)) continue;
      if (relPath.startsWith(".brain-index/") || relPath.startsWith(".brain/")) continue;
      if (scannedBlobs.has(newOid)) continue;
      scannedBlobs.add(newOid);

      let buf;
      try {
        buf = execFileSync("git", ["cat-file", "blob", newOid], {
          cwd,
          maxBuffer: 20 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        throw new BrainError(
          `Failed to scan outgoing blob "${relPath}" (${newOid.slice(0, 7)}) in commit ${commitSha.slice(0, 7)}: ${err.message}`,
          "REDACTION_SCAN_FAILED",
        );
      }
      if (buf.subarray(0, 4096).includes(0)) continue;

      const scan = scanForRedaction(buf.toString("utf8"), cfg);
      if (!scan.ok) {
        findings.push({
          commit: commitSha.slice(0, 7),
          rel_path: relPath,
          blob: newOid.slice(0, 7),
          violations: scan.violations,
        });
      }
    }
  }

  return {
    ok: findings.length === 0,
    checked_commits: commits.length,
    checked_blobs: scannedBlobs.size,
    findings,
  };
}

function countCommitsAheadOfBase(cwd, remote, baseBranch, sourceRef = "HEAD") {
  const candidates = [`refs/remotes/${remote}/${baseBranch}`, `refs/heads/${baseBranch}`];
  for (const ref of candidates) {
    const exists = runCommand("git", ["rev-parse", "--verify", "--quiet", ref], cwd, {
      allowFail: true,
    });
    if (exists.ok) {
      const countRes = runCommand("git", ["rev-list", "--count", `${ref}..${sourceRef}`], cwd, {
        allowFail: true,
      });
      if (countRes.ok) return Number(countRes.stdout.trim()) || 0;
    }
  }
  return null;
}

export function gitStatusVault(vaultConfig, { remote = "origin" } = {}) {
  const cwd = ensureGitRepo(vaultConfig);
  const safeRemote = assertSafeRefArg(remote, "remote");
  const statusRes = runCommand("git", ["status", "--porcelain=v1", "-b", "-uall"], cwd);
  const parsed = parsePorcelainStatus(statusRes.stdout);
  const branch = getCurrentBranch(cwd);
  const defaultBranch = detectDefaultBranch(cwd, safeRemote);
  const headSha = getHeadSha(cwd, { short: true });
  const remoteUrlRes = runCommand("git", ["remote", "get-url", safeRemote], cwd, {
    allowFail: true,
  });

  const clean =
    parsed.staged.length === 0 &&
    parsed.modified.length === 0 &&
    parsed.deleted.length === 0 &&
    parsed.untracked.length === 0 &&
    parsed.conflicted.length === 0;

  return {
    vault: vaultConfig.name,
    branch,
    default_branch: defaultBranch,
    is_protected_branch: isProtectedBranch(branch, defaultBranch),
    head_sha: headSha,
    remote: remoteUrlRes.ok ? safeRemote : null,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    clean,
    staged: parsed.staged,
    modified: parsed.modified,
    deleted: parsed.deleted,
    untracked: parsed.untracked,
    conflicted: parsed.conflicted,
  };
}

export function gitDiffVault(
  vaultConfig,
  { paths = null, ref = null, staged = false, maxLines = 200 } = {},
) {
  const cwd = ensureGitRepo(vaultConfig);
  const clampedMax = Math.min(1000, Math.max(1, Number(maxLines) || 200));
  const scoped = normalizeScopedPaths(cwd, paths);
  const pathSuffix = scoped.length > 0 ? ["--", ...scoped] : [];

  let statOut = "";
  let diffOut = "";
  let untracked = [];

  if (ref) {
    const safeRef = assertSafeRefArg(ref, "ref");
    if (safeRef.includes("..")) {
      statOut = runCommand("git", ["diff", "--stat", safeRef, ...pathSuffix], cwd).stdout.trim();
      diffOut = runCommand("git", ["diff", safeRef, ...pathSuffix], cwd).stdout;
    } else {
      statOut = runCommand(
        "git",
        ["show", "--stat", "--format=medium", safeRef, ...pathSuffix],
        cwd,
      ).stdout.trim();
      diffOut = runCommand(
        "git",
        ["show", "--format=", "--patch", safeRef, ...pathSuffix],
        cwd,
      ).stdout;
    }
  } else {
    const baseArgs = staged ? ["diff", "--cached"] : ["diff"];
    statOut = runCommand("git", [...baseArgs, "--stat", ...pathSuffix], cwd).stdout.trim();
    diffOut = runCommand("git", [...baseArgs, ...pathSuffix], cwd).stdout;

    if (!staged) {
      const untrackedRes = runCommand(
        "git",
        ["ls-files", "--others", "--exclude-standard", ...pathSuffix],
        cwd,
        { allowFail: true },
      );
      if (untrackedRes.ok) {
        untracked = untrackedRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
  }

  const allLines = diffOut ? diffOut.replace(/\r\n/g, "\n").split("\n") : [];
  const truncated = allLines.length > clampedMax;
  const trimmedDiff = truncated ? allLines.slice(0, clampedMax).join("\n") : diffOut.trimEnd();

  return {
    vault: vaultConfig.name,
    ref: ref || null,
    staged: Boolean(staged),
    paths: scoped,
    stat: statOut,
    untracked_files: untracked,
    diff: trimmedDiff,
    total_lines: allLines.length,
    truncated,
  };
}

export function gitLogVault(vaultConfig, { path: relPath = null, limit = 10 } = {}) {
  const cwd = ensureGitRepo(vaultConfig);
  const clampedLimit = Math.min(50, Math.max(1, Number(limit) || 10));
  const pathSuffix = relPath ? ["--", resolveSafeVaultPath(cwd, relPath).relPath] : [];

  const res = runCommand(
    "git",
    [
      "log",
      "-n",
      String(clampedLimit),
      "--name-only",
      "--pretty=format:__COMMIT__\x1f%H\x1f%h\x1f%aI\x1f%an\x1f%s",
      ...pathSuffix,
    ],
    cwd,
    { allowFail: true },
  );

  if (!res.ok) {
    if (/does not have any commits yet/i.test(res.stderr)) {
      return { vault: vaultConfig.name, path: relPath || null, commits: [] };
    }
    throw new BrainError(`git log failed: ${res.stderr.trim()}`, "GIT_COMMAND_FAILED");
  }

  const commits = [];
  let current = null;
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("__COMMIT__\x1f")) {
      const [, sha, shortSha, date, author, subject] = line.split("\x1f");
      current = { sha, short_sha: shortSha, date, author, subject, files: [] };
      commits.push(current);
    } else if (current) {
      current.files.push(line);
    }
  }

  return {
    vault: vaultConfig.name,
    path: relPath || null,
    commits,
  };
}

export function gitBranchVault(vaultConfig, { branch, base = null, create = true } = {}) {
  const cwd = ensureGitRepo(vaultConfig);
  const target = validateBranchName(cwd, branch);
  const previousBranch = getCurrentBranch(cwd);

  if (previousBranch === target) {
    return {
      vault: vaultConfig.name,
      previous_branch: previousBranch,
      branch: target,
      created: false,
      switched: false,
      head_sha: getHeadSha(cwd),
    };
  }

  const exists = runCommand(
    "git",
    ["show-ref", "--verify", "--quiet", `refs/heads/${target}`],
    cwd,
    { allowFail: true },
  );

  if (exists.ok) {
    runCommand("git", ["checkout", target], cwd);
    return {
      vault: vaultConfig.name,
      previous_branch: previousBranch,
      branch: target,
      created: false,
      switched: true,
      head_sha: getHeadSha(cwd),
    };
  }

  if (create === false) {
    throw new BrainError(`Branch "${target}" does not exist locally.`, "BRANCH_NOT_FOUND");
  }

  if (base) {
    const safeBase = assertSafeRefArg(base, "base");
    runCommand("git", ["rev-parse", "--verify", "--quiet", safeBase], cwd);
    runCommand("git", ["checkout", "-b", target, safeBase], cwd);
  } else {
    runCommand("git", ["checkout", "-b", target], cwd);
  }

  return {
    vault: vaultConfig.name,
    previous_branch: previousBranch,
    branch: target,
    created: true,
    switched: true,
    head_sha: getHeadSha(cwd),
  };
}

export function gitCommitVault(vaultConfig, optionsOrMessage = null) {
  const cwd = ensureGitRepo(vaultConfig);
  const opts =
    typeof optionsOrMessage === "string"
      ? { message: optionsOrMessage }
      : optionsOrMessage && typeof optionsOrMessage === "object"
        ? optionsOrMessage
        : {};

  const { message = null, paths = null, branch = null } = opts;
  const hasExplicitPaths = paths !== null && paths !== undefined;
  if (hasExplicitPaths && !Array.isArray(paths)) {
    throw new BrainError("paths must be an array of vault-relative paths.", "INVALID_PATH");
  }
  const scoped = hasExplicitPaths ? normalizeScopedPaths(cwd, paths) : [];
  if (hasExplicitPaths && scoped.length === 0) {
    throw new BrainError(
      "paths was explicitly provided but resolved to no valid paths; omit paths for a full commit or pass non-empty relative paths.",
      "INVALID_PATH",
    );
  }

  let switchedBranch = false;
  if (branch) {
    const branchRes = gitBranchVault(vaultConfig, { branch, create: true });
    switchedBranch = branchRes.switched;
  }

  const currentBranch = getCurrentBranch(cwd);

  if (scoped.length > 0) {
    const scopedRaw = runCommand(
      "git",
      ["status", "--porcelain=v1", "-uall", "--", ...scoped],
      cwd,
    ).stdout;

    if (!scopedRaw.trim()) {
      return {
        vault: vaultConfig.name,
        branch: currentBranch,
        branch_switched: switchedBranch,
        committed: false,
        message: "No changes matching specified paths.",
      };
    }

    // Collect actual file paths matched under scoped paths (preserve leading status column space!)
    const changedPaths = [];
    for (const line of scopedRaw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let fp = line.slice(3).trim();
      const arrow = fp.indexOf(" -> ");
      if (arrow !== -1) fp = fp.slice(arrow + 4);
      if (fp.startsWith('"') && fp.endsWith('"')) {
        try {
          fp = JSON.parse(fp);
        } catch {
          fp = fp.slice(1, -1);
        }
      }
      changedPaths.push(fp);
    }

    const commitMsg =
      message || `chore(brain): update ${changedPaths.length} file(s) on ${localDateString()}`;
    const redaction = checkFilesForRedaction(vaultConfig, changedPaths);
    const msgScan = scanForRedaction(commitMsg, loadRedactionConfig(cwd, vaultConfig.kind));
    const findings = [
      ...redaction.findings,
      ...(msgScan.ok ? [] : [{ rel_path: "<commit-message>", violations: msgScan.violations }]),
    ];
    if (findings.length > 0) {
      throw new BrainError(
        `Redaction gate blocked git commit (${findings.length} item(s) failed).`,
        "REDACTION_BLOCKED",
        { findings },
      );
    }

    // Stage specified paths, then commit ONLY those paths so unrelated staged files are preserved
    runCommand("git", ["add", "-A", "--", ...scoped], cwd);
    runCommand("git", ["commit", "--only", "-m", commitMsg, "--", ...scoped], cwd);
    const sha = getHeadSha(cwd);

    return {
      vault: vaultConfig.name,
      branch: currentBranch,
      branch_switched: switchedBranch,
      committed: true,
      commit_sha: sha,
      commit_message: commitMsg,
      files_changed: changedPaths,
    };
  }

  const statusOut = runCommand("git", ["status", "--porcelain"], cwd).stdout.trim();
  if (!statusOut) {
    return {
      vault: vaultConfig.name,
      branch: currentBranch,
      branch_switched: switchedBranch,
      committed: false,
      message: "Working tree clean; nothing to commit.",
    };
  }

  runCommand("git", ["add", "-A"], cwd);
  const staged = getStagedFiles(cwd);
  const commitMsg =
    message || `chore(brain): update ${staged.length} file(s) on ${localDateString()}`;
  const redaction = checkStagedForRedaction(vaultConfig);
  const msgScan = scanForRedaction(commitMsg, loadRedactionConfig(cwd, vaultConfig.kind));
  const findings = [
    ...redaction.findings,
    ...(msgScan.ok ? [] : [{ rel_path: "<commit-message>", violations: msgScan.violations }]),
  ];
  if (findings.length > 0) {
    runCommand("git", ["reset", "HEAD"], cwd, { allowFail: true });
    throw new BrainError(
      `Redaction gate blocked git commit (${findings.length} item(s) failed).`,
      "REDACTION_BLOCKED",
      { findings },
    );
  }

  runCommand("git", ["commit", "-m", commitMsg], cwd);
  const sha = getHeadSha(cwd);

  return {
    vault: vaultConfig.name,
    branch: currentBranch,
    branch_switched: switchedBranch,
    committed: true,
    commit_sha: sha,
    commit_message: commitMsg,
    files_changed: staged,
  };
}

export function gitRevertVault(vaultConfig, { commitSha } = {}) {
  const cwd = ensureGitRepo(vaultConfig);
  const safeSha = assertSafeRefArg(commitSha, "commit_sha");
  const resolvedSha = runCommand("git", ["rev-parse", "--verify", `${safeSha}^{commit}`], cwd)
    .stdout.trim();

  const dirtyTracked = runCommand("git", ["status", "--porcelain", "--untracked-files=no"], cwd)
    .stdout.trim();
  if (dirtyTracked) {
    throw new BrainError(
      "Working tree has uncommitted changes to tracked files; commit or resolve them before reverting.",
      "DIRTY_WORKING_TREE",
    );
  }

  const revRes = runCommand("git", ["revert", "--no-edit", resolvedSha], cwd, { allowFail: true });
  if (!revRes.ok) {
    runCommand("git", ["revert", "--abort"], cwd, { allowFail: true });
    throw new BrainError(
      `Git revert conflicted and was cleanly aborted: ${revRes.stderr.trim()}`,
      "GIT_REVERT_CONFLICT",
    );
  }

  const newSha = getHeadSha(cwd);
  const filesOut = runCommand("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"], cwd)
    .stdout.trim();
  const filesChanged = filesOut ? filesOut.split(/\r?\n/).filter(Boolean) : [];

  return {
    vault: vaultConfig.name,
    branch: getCurrentBranch(cwd),
    reverted_commit: resolvedSha.slice(0, 7),
    revert_commit_sha: newSha,
    files_changed: filesChanged,
  };
}

export function gitPushVault(
  vaultConfig,
  { remote = "origin", branch = null, setUpstream = true } = {},
) {
  const cwd = ensureGitRepo(vaultConfig);
  const safeRemote = assertSafeRefArg(remote, "remote");
  runCommand("git", ["remote", "get-url", safeRemote], cwd);

  const defaultBranch = detectDefaultBranch(cwd, safeRemote);
  const currentBranch = getCurrentBranch(cwd);
  const targetBranch = branch ? validateBranchName(cwd, branch) : currentBranch;

  if (isProtectedBranch(targetBranch, defaultBranch)) {
    throw new BrainError(
      `Direct push to protected default branch "${targetBranch}" is blocked. Switch to or specify a topic branch (e.g. branch: "brain/...") and open a PR.`,
      "PROTECTED_BRANCH_PUSH_BLOCKED",
      { default_branch: defaultBranch, current_branch: currentBranch },
    );
  }

  const { sourceRef, localBranch } = resolvePushSourceRef(cwd, currentBranch, targetBranch);
  const headShaRes = runCommand("git", ["rev-parse", "--short", sourceRef], cwd, {
    allowFail: true,
  });
  const headSha = headShaRes.ok ? headShaRes.stdout.trim() : null;
  if (!headSha) {
    throw new BrainError("Cannot push an empty repository with no commits.", "NO_COMMITS");
  }

  // Fail-closed redaction check across every outgoing commit blob before pushing bytes to remote
  const redaction = checkOutgoingCommitsRedaction(vaultConfig, safeRemote, defaultBranch, sourceRef);
  if (!redaction.ok) {
    throw new BrainError(
      `Redaction gate blocked git push (${redaction.findings.length} commit blob(s) failed).`,
      "REDACTION_BLOCKED",
      { findings: redaction.findings },
    );
  }

  // Always use an explicit destination refspec so remote.<name>.push rules cannot remap to main
  const pushRefspec =
    targetBranch === currentBranch
      ? `refs/heads/${currentBranch}:refs/heads/${targetBranch}`
      : `${sourceRef}:refs/heads/${targetBranch}`;
  const pushArgs =
    targetBranch === currentBranch && setUpstream
      ? ["push", "-u", safeRemote, pushRefspec]
      : ["push", safeRemote, pushRefspec];
  runCommand("git", pushArgs, cwd);

  return {
    vault: vaultConfig.name,
    remote: safeRemote,
    local_branch: localBranch,
    remote_branch: targetBranch,
    head_sha: headSha,
    pushed: true,
  };
}

export function gitCreatePrVault(
  vaultConfig,
  {
    title,
    body = "",
    base = null,
    branch = null,
    remote = "origin",
    draft = false,
    push = true,
  } = {},
) {
  const cwd = ensureGitRepo(vaultConfig);
  if (!title || typeof title !== "string" || !title.trim()) {
    throw new BrainError("PR title must be a non-empty string.", "INVALID_ARGUMENT");
  }

  const safeRemote = assertSafeRefArg(remote, "remote");
  const defaultBranch = detectDefaultBranch(cwd, safeRemote);
  const baseBranch = base ? validateBranchName(cwd, base) : defaultBranch;
  const currentBranch = getCurrentBranch(cwd);
  const headBranch = branch ? validateBranchName(cwd, branch) : currentBranch;

  if (headBranch === baseBranch || isProtectedBranch(headBranch, defaultBranch)) {
    throw new BrainError(
      `Cannot open PR from protected/base branch "${headBranch}" into "${baseBranch}". Create or pass a topic branch (e.g. branch: "brain/...").`,
      "PROTECTED_BRANCH_PUSH_BLOCKED",
      { base_branch: baseBranch, current_branch: currentBranch },
    );
  }

  const { sourceRef } = resolvePushSourceRef(cwd, currentBranch, headBranch);
  const aheadCount = countCommitsAheadOfBase(cwd, safeRemote, baseBranch, sourceRef);
  if (aheadCount === 0) {
    throw new BrainError(
      `Branch "${headBranch}" has no commits ahead of "${baseBranch}". Commit your changes first.`,
      "NO_COMMITS_FOR_PR",
    );
  }

  const prRedactionCfg = loadRedactionConfig(cwd, vaultConfig.kind);
  const prFindings = [];
  const titleScan = scanForRedaction(title, prRedactionCfg);
  if (!titleScan.ok) {
    prFindings.push({ rel_path: "<pr-title>", violations: titleScan.violations });
  }
  if (typeof body === "string" && body) {
    const bodyScan = scanForRedaction(body, prRedactionCfg);
    if (!bodyScan.ok) {
      prFindings.push({ rel_path: "<pr-body>", violations: bodyScan.violations });
    }
  }
  if (prFindings.length > 0) {
    throw new BrainError(
      `Redaction gate blocked PR creation (${prFindings.length} field(s) failed).`,
      "REDACTION_BLOCKED",
      { findings: prFindings },
    );
  }

  // Verify gh CLI is installed before pushing/creating PR
  runCommand("gh", ["--version"], cwd, { errorCode: "GH_CLI_NOT_FOUND" });

  let pushResult = null;
  if (push !== false) {
    pushResult = gitPushVault(vaultConfig, {
      remote: safeRemote,
      branch: headBranch,
      setUpstream: headBranch === currentBranch,
    });
  } else {
    const redaction = checkOutgoingCommitsRedaction(vaultConfig, safeRemote, baseBranch, sourceRef);
    if (!redaction.ok) {
      throw new BrainError(
        `Redaction gate blocked PR creation (${redaction.findings.length} commit blob(s) failed).`,
        "REDACTION_BLOCKED",
        { findings: redaction.findings },
      );
    }
  }

  // Idempotency: return existing open PR for this head/base if already created
  const listRes = runCommand(
    "gh",
    [
      "pr",
      "list",
      "--head",
      headBranch,
      "--base",
      baseBranch,
      "--state",
      "open",
      "--json",
      "number,url,title,isDraft",
    ],
    cwd,
    { allowFail: true },
  );

  if (listRes.ok && listRes.stdout.trim()) {
    try {
      const existingPrs = JSON.parse(listRes.stdout);
      if (Array.isArray(existingPrs) && existingPrs.length > 0) {
        const existing = existingPrs[0];
        return {
          vault: vaultConfig.name,
          created: false,
          already_exists: true,
          branch: headBranch,
          base: baseBranch,
          pr_number: existing.number,
          pr_url: existing.url,
          title: existing.title,
          draft: Boolean(existing.isDraft),
          pushed: Boolean(pushResult?.pushed),
        };
      }
    } catch {
      // Ignore parse error and proceed to create PR
    }
  }

  const createArgs = [
    "pr",
    "create",
    "--base",
    baseBranch,
    "--head",
    headBranch,
    "--title",
    title.trim(),
    "--body",
    typeof body === "string" ? body : "",
  ];
  if (draft) createArgs.push("--draft");

  const createRes = runCommand("gh", createArgs, cwd, { errorCode: "GH_PR_CREATE_FAILED" });
  const prUrl = createRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();

  let prNumber = null;
  const numMatch = prUrl?.match(/\/pull\/(\d+)/);
  if (numMatch) prNumber = Number(numMatch[1]);

  return {
    vault: vaultConfig.name,
    created: true,
    already_exists: false,
    branch: headBranch,
    base: baseBranch,
    pr_number: prNumber,
    pr_url: prUrl || null,
    title: title.trim(),
    draft: Boolean(draft),
    pushed: Boolean(pushResult?.pushed),
  };
}

export function gitSyncVault(
  vaultConfig,
  { remote = "origin", base = null, cleanupMerged = false } = {},
) {
  const cwd = ensureGitRepo(vaultConfig);
  const safeRemote = assertSafeRefArg(remote, "remote");
  const dirty = runCommand("git", ["status", "--porcelain"], cwd).stdout.trim();
  if (dirty) {
    throw new BrainError(
      "Working tree is not clean. Commit or clean changes before syncing with remote.",
      "DIRTY_WORKING_TREE",
    );
  }

  runCommand("git", ["fetch", safeRemote, "--prune"], cwd);
  const defaultBranch = detectDefaultBranch(cwd, safeRemote);
  const baseBranch = base ? validateBranchName(cwd, base) : defaultBranch;
  const previousBranch = getCurrentBranch(cwd);

  if (previousBranch !== baseBranch) {
    runCommand("git", ["checkout", baseBranch], cwd);
  }

  const ffRes = runCommand("git", ["merge", "--ff-only", `${safeRemote}/${baseBranch}`], cwd, {
    allowFail: true,
  });
  if (!ffRes.ok) {
    throw new BrainError(
      `Fast-forward sync from "${safeRemote}/${baseBranch}" failed (local "${baseBranch}" has diverged): ${ffRes.stderr.trim()}`,
      "GIT_SYNC_DIVERGED",
    );
  }

  let deletedBranch = null;
  if (
    cleanupMerged &&
    previousBranch !== baseBranch &&
    !isProtectedBranch(previousBranch, defaultBranch)
  ) {
    const mergedCheck = runCommand(
      "git",
      ["merge-base", "--is-ancestor", previousBranch, "HEAD"],
      cwd,
      { allowFail: true },
    );
    if (mergedCheck.ok) {
      const del = runCommand("git", ["branch", "-d", previousBranch], cwd, { allowFail: true });
      if (del.ok) deletedBranch = previousBranch;
    }
  }

  return {
    vault: vaultConfig.name,
    remote: safeRemote,
    previous_branch: previousBranch,
    branch: baseBranch,
    head_sha: getHeadSha(cwd),
    synced: true,
    deleted_branch: deletedBranch,
  };
}
