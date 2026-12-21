import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_SCHEMA,
  buildDualSectionBody,
  parseDualSections,
  parseMarkdownDocument,
  renderMarkdownDocument,
  sha256,
  validateOkfFrontmatter,
} from "./okf.mjs";
import {
  DEFAULT_REDACTION_CONFIG,
  loadRedactionConfig,
  scanForRedaction,
} from "./redaction.mjs";

export class BrainError extends Error {
  constructor(message, code = "BRAIN_ERROR", details = null) {
    super(message);
    this.name = "BrainError";
    this.code = code;
    if (details) this.details = details;
  }
}

export function resolveSafeVaultPath(vaultRoot, relPath) {
  if (!relPath || typeof relPath !== "string") {
    throw new BrainError("rel_path must be a non-empty string.", "INVALID_PATH");
  }
  const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(vaultRoot, cleanRel);
  const rootWithSep = vaultRoot.endsWith(path.sep) ? vaultRoot : vaultRoot + path.sep;
  if (resolved !== vaultRoot && !resolved.startsWith(rootWithSep)) {
    throw new BrainError(`Path escapes vault root: ${relPath}`, "PATH_TRAVERSAL_BLOCKED");
  }
  return {
    absPath: resolved,
    relPath: path.relative(vaultRoot, resolved).split(path.sep).join("/"),
  };
}

export function loadVaultSchema(vaultRoot) {
  const schemaPath = path.join(vaultRoot, ".brain", "schema.json");
  if (!fs.existsSync(schemaPath)) return DEFAULT_SCHEMA;
  return {
    ...DEFAULT_SCHEMA,
    ...JSON.parse(fs.readFileSync(schemaPath, "utf8")),
  };
}

export function slugify(input) {
  const clean = String(input || "entry")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "entry";
}

function localDateString(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function localTimestampString(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const hh = String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, "0");
  const mi = String(Math.abs(offsetMin) % 60).padStart(2, "0");
  const base = `${localDateString(date)}T${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
  return `${base}${sign}${hh}:${mi}`;
}

export function initVault(vaultRoot, { vaultKind = "main", cliScriptPath = null } = {}) {
  const root = path.resolve(vaultRoot);
  const dirs = [
    ".brain",
    ".brain-index",
    "profile",
    "wiki/tech",
    "wiki/career",
    "wiki/projects",
    "wiki/readings",
    "wiki/life",
    "wiki/people",
    "episodic/journal",
    "episodic/sessions",
    "episodic/decisions",
    "playbooks",
    "quarantine",
    "raw/assets",
  ];

  for (const dir of dirs) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }

  const createdFiles = [];
  const writeIfMissing = (relPath, content) => {
    const abs = path.join(root, relPath);
    if (fs.existsSync(abs)) return;
    fs.writeFileSync(abs, content, "utf8");
    createdFiles.push(relPath);
  };

  writeIfMissing(
    ".gitignore",
    [
      "# Derived local index (100% rebuildable from Markdown SSOT)",
      ".brain-index/",
      "# Optional machine-local redaction overrides (kept out of Git)",
      ".brain/redaction.local.json",
      ".DS_Store",
      "*.tmp",
      "",
    ].join("\n"),
  );

  writeIfMissing(".brain/schema.json", JSON.stringify(DEFAULT_SCHEMA, null, 2) + "\n");

  writeIfMissing(
    ".brain/redaction.json",
    JSON.stringify(
      {
        ...DEFAULT_REDACTION_CONFIG,
        enabled: vaultKind !== "sealed",
        blocked_domains: [],
        blocked_keywords: [],
        custom_regexes: [],
        allowlist_patterns: [],
      },
      null,
      2,
    ) + "\n",
  );

  const today = localDateString();

  writeIfMissing(
    "README.md",
    [
      "# Personal Brain Vault",
      "",
      "Private Markdown (OKF v0.3) + Git knowledge repository managed by `personal-brain`.",
      "",
      "- `profile/`: Hot-loaded identity, preferences, and current focus (kept concise, <= 200 lines total).",
      "- `wiki/`: Compiled knowledge pages using OKF v0.3 frontmatter and `Compiled Truth` + `Timeline` sections.",
      "- `episodic/`: Append-only daily sessions, personal journal, and major decision records.",
      "- `playbooks/`: Reusable SOPs and procedures distilled from repeated experience.",
      "- `quarantine/`: Unverified captures awaiting review or Dream Cycle consolidation.",
      "- `raw/`: Read-only source clippings, reports, and attachments.",
      "",
    ].join("\n"),
  );

  writeIfMissing(
    "profile/identity.md",
    renderMarkdownDocument(
      {
        type: "Profile",
        title: "个人画像与长期原则",
        description: "核心身份、长期目标与底线原则（常驻热加载）",
        tags: ["profile", "identity"],
        status: "active",
        "x-brain": { id: "profile-identity", domain: "profile", valid_from: today },
      },
      [
        "## 核心定位",
        "",
        "- （在此补充你的长期角色定位、关注领域与人生阶段目标）",
        "",
        "## 核心原则",
        "",
        "- 保持知识库中所有工作经验严格脱敏，不包含公司内部链接、机密代号或密钥。",
        "- 特殊高敏资料（证件原件、账户明细、医疗原件等）不存主仓明文，按需存放在独立加密隐私 Vault。",
      ].join("\n"),
    ),
  );

  writeIfMissing(
    "profile/preferences.md",
    renderMarkdownDocument(
      {
        type: "Profile",
        title: "协作与个人偏好",
        description: "与 AI 协作、技术决策与日常习惯的长期偏好",
        tags: ["profile", "preferences"],
        status: "active",
        "x-brain": { id: "profile-preferences", domain: "profile", valid_from: today },
      },
      [
        "## 沟通与输出偏好",
        "",
        "- 先给结论与关键依据，再展开细节；避免空泛黑话和模板套话。",
        "- 方案选型优先长期可维护、数据主权可控、低云端依赖。",
      ].join("\n"),
    ),
  );

  writeIfMissing(
    "profile/active-focus.md",
    renderMarkdownDocument(
      {
        type: "Profile",
        title: "当前阶段重点",
        description: "本季度/本月的核心目标与进行中事项（Dream Cycle 定期刷新）",
        tags: ["profile", "focus"],
        status: "active",
        "x-brain": { id: "profile-active-focus", domain: "profile", valid_from: today },
      },
      [
        `## 当前重点（更新于 ${today}）`,
        "",
        "- 持续建设 Personal Brain 个人知识库，沉淀脱敏工作方法论、技术积累与生活记录。",
      ].join("\n"),
    ),
  );

  // Add .gitkeep to empty leaf dirs so Git preserves the scaffold cleanly
  for (const leaf of [
    "wiki/tech",
    "wiki/career",
    "wiki/projects",
    "wiki/readings",
    "wiki/life",
    "wiki/people",
    "episodic/journal",
    "episodic/sessions",
    "episodic/decisions",
    "playbooks",
    "quarantine",
    "raw/assets",
  ]) {
    writeIfMissing(`${leaf}/.gitkeep`, "");
  }

  let hookInstalled = false;
  if (cliScriptPath && fs.existsSync(path.join(root, ".git"))) {
    installPreCommitHook(root, cliScriptPath);
    hookInstalled = true;
  }

  return {
    vault_path: root,
    created_files: createdFiles,
    pre_commit_hook_installed: hookInstalled,
  };
}

export function installPreCommitHook(vaultRoot, cliScriptPath) {
  const hooksDir = path.join(vaultRoot, ".git", "hooks");
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }
  const hookPath = path.join(hooksDir, "pre-commit");
  const escapedCli = cliScriptPath.replace(/"/g, '\\"');
  const script = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    `CLI_PATH="\${PERSONAL_BRAIN_CLI:-${escapedCli}}"`,
    'if [ -f "$CLI_PATH" ]; then',
    '  node --no-warnings=ExperimentalWarning "$CLI_PATH" redaction-check --staged --quiet --vault "$(git rev-parse --show-toplevel)"',
    "else",
    '  echo "[personal-brain] Warning: redaction CLI not found at $CLI_PATH (skipping pre-commit check)" >&2',
    "fi",
    "",
  ].join("\n");

  fs.writeFileSync(hookPath, script, { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
  return hookPath;
}

export function readProfileBootstrap(vaultConfig, maxLines = 200) {
  const profileDir = path.join(vaultConfig.path, "profile");
  if (!fs.existsSync(profileDir)) {
    return { files: [], total_lines: 0, truncated: false };
  }

  const fileNames = fs
    .readdirSync(profileDir)
    .filter((f) => f.endsWith(".md"))
    .sort();

  const files = [];
  let usedLines = 0;
  let truncated = false;

  for (const name of fileNames) {
    const absPath = path.join(profileDir, name);
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseMarkdownDocument(raw);
    const bodyLines = parsed.body.split(/\r?\n/);

    const remaining = maxLines - usedLines;
    if (remaining <= 0) {
      truncated = true;
      break;
    }

    const slice = bodyLines.slice(0, remaining);
    if (bodyLines.length > remaining) truncated = true;
    usedLines += slice.length;

    files.push({
      vault: vaultConfig.name,
      rel_path: `profile/${name}`,
      abs_path: absPath,
      title: parsed.frontmatter?.title || name.replace(/\.md$/, ""),
      line_count: bodyLines.length,
      content: slice.join("\n").trim(),
    });
  }

  return { files, total_lines: usedLines, truncated };
}

export function readVaultDocument(
  vaultConfig,
  relPath,
  { section = "full", startLine = null, endLine = null } = {},
) {
  const { absPath, relPath: safeRel } = resolveSafeVaultPath(vaultConfig.path, relPath);
  if (!fs.existsSync(absPath)) {
    throw new BrainError(`Document not found: ${vaultConfig.name}:${safeRel}`, "NOT_FOUND");
  }

  const rawText = fs.readFileSync(absPath, "utf8");
  const contentHash = sha256(rawText);
  const parsed = parseMarkdownDocument(rawText);
  const allLines = rawText.replace(/\r\n/g, "\n").split("\n");

  let content;
  let returnedStart = 1;
  let returnedEnd = allLines.length;

  if (startLine !== null || endLine !== null) {
    const s = Math.max(1, Number(startLine) || 1);
    const e = Math.min(allLines.length, Number(endLine) || allLines.length);
    content = allLines.slice(s - 1, e).join("\n");
    returnedStart = s;
    returnedEnd = e;
  } else if (section === "compiled_truth" || section === "timeline") {
    const { compiledSection, timelineSection } = parseDualSections(
      parsed.body,
      parsed.bodyStartLine,
    );
    const target = section === "compiled_truth" ? compiledSection : timelineSection;
    if (target) {
      content = target.text;
      returnedStart = target.startLine;
      returnedEnd = target.endLine;
    } else {
      content = parsed.body.trim();
      returnedStart = parsed.bodyStartLine;
      returnedEnd = allLines.length;
    }
  } else {
    content = rawText;
  }

  return {
    vault: vaultConfig.name,
    rel_path: safeRel,
    abs_path: absPath,
    content_hash: contentHash,
    total_lines: allLines.length,
    section,
    start_line: returnedStart,
    end_line: returnedEnd,
    frontmatter: parsed.frontmatter,
    content,
  };
}

export function captureToVault(
  vaultConfig,
  {
    kind = "session",
    content,
    title = null,
    tags = [],
    sourceRef = null,
    date = null,
    idempotencyKey = null,
  },
) {
  if (!content || typeof content !== "string" || !content.trim()) {
    throw new BrainError("capture content must be a non-empty string.", "INVALID_ARGUMENT");
  }

  const allowedKinds = new Set(["session", "journal", "decision", "quarantine"]);
  if (!allowedKinds.has(kind)) {
    throw new BrainError(
      `Invalid capture kind "${kind}". Expected one of: session, journal, decision, quarantine.`,
      "INVALID_ARGUMENT",
    );
  }

  const now = new Date();
  const dateStr = date || localDateString(now);
  const yearStr = dateStr.slice(0, 4);
  const timestamp = localTimestampString(now);

  // Enforce Redaction Gate across every persisted field before touching disk
  const redactionCfg = loadRedactionConfig(vaultConfig.path, vaultConfig.kind);
  const redactionInput = [
    title || "",
    content,
    sourceRef || "",
    ...(Array.isArray(tags) ? tags : []),
    idempotencyKey || "",
  ].join("\n");
  const redactionCheck = scanForRedaction(redactionInput, redactionCfg);
  if (!redactionCheck.ok) {
    throw new BrainError(
      `Redaction gate blocked write (${redactionCheck.violations.length} violation(s)). Desensitize before retrying.`,
      "REDACTION_BLOCKED",
      { violations: redactionCheck.violations },
    );
  }

  if (kind === "session" || kind === "journal") {
    const relPath = `episodic/${kind === "session" ? "sessions" : "journal"}/${yearStr}/${dateStr}.md`;
    const { absPath } = resolveSafeVaultPath(vaultConfig.path, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    if (fs.existsSync(absPath)) {
      const existing = fs.readFileSync(absPath, "utf8");
      if (idempotencyKey && existing.includes(`<!-- capture-id: ${idempotencyKey} -->`)) {
        return {
          vault: vaultConfig.name,
          rel_path: relPath,
          abs_path: absPath,
          deduplicated: true,
          content_hash: sha256(existing),
        };
      }

      const entryHeading = title
        ? `## ${timestamp.slice(11, 16)} — ${title}`
        : `## ${timestamp.slice(11, 16)}`;
      const metaLine = [
        tags.length > 0 ? `Tags: ${tags.map((t) => `#${t}`).join(" ")}` : null,
        sourceRef ? `Source: ${sourceRef}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      const marker = idempotencyKey ? `<!-- capture-id: ${idempotencyKey} -->\n` : "";
      const block = [
        "",
        entryHeading,
        ...(metaLine ? [`> ${metaLine}`] : []),
        marker + content.trim(),
        "",
      ].join("\n");

      const updated = existing.trimEnd() + "\n" + block;
      fs.writeFileSync(absPath, updated, "utf8");
      return {
        vault: vaultConfig.name,
        rel_path: relPath,
        abs_path: absPath,
        deduplicated: false,
        content_hash: sha256(updated),
      };
    }

    const fm = {
      type: kind === "session" ? "Session" : "Journal",
      title: `${dateStr} ${kind === "session" ? "会话记录" : "个人日记"}`,
      description: `${dateStr} 追加式记录`,
      tags: Array.from(new Set([kind, ...tags])),
      status: "active",
      "x-brain": {
        domain: `episodic/${kind === "session" ? "sessions" : "journal"}`,
        valid_from: dateStr,
      },
    };
    const entryHeading = title
      ? `## ${timestamp.slice(11, 16)} — ${title}`
      : `## ${timestamp.slice(11, 16)}`;
    const metaLine = sourceRef ? `> Source: ${sourceRef}\n\n` : "";
    const marker = idempotencyKey ? `<!-- capture-id: ${idempotencyKey} -->\n` : "";
    const doc = renderMarkdownDocument(fm, `${entryHeading}\n\n${metaLine}${marker}${content.trim()}`);
    fs.writeFileSync(absPath, doc, "utf8");
    return {
      vault: vaultConfig.name,
      rel_path: relPath,
      abs_path: absPath,
      deduplicated: false,
      content_hash: sha256(doc),
    };
  }

  // decision or quarantine creates a dedicated file
  const slug = slugify(title || `${kind}-${dateStr}`);
  const folder = kind === "decision" ? "episodic/decisions" : "quarantine";
  const baseRel = `${folder}/${dateStr}-${slug}.md`;
  let relPath = baseRel;

  const { absPath: initialAbs } = resolveSafeVaultPath(vaultConfig.path, relPath);
  if (fs.existsSync(initialAbs)) {
    const existing = fs.readFileSync(initialAbs, "utf8");
    if (idempotencyKey && existing.includes(`<!-- capture-id: ${idempotencyKey} -->`)) {
      return {
        vault: vaultConfig.name,
        rel_path: relPath,
        abs_path: initialAbs,
        deduplicated: true,
        content_hash: sha256(existing),
      };
    }
    const suffix = sha256(content + timestamp).slice(0, 6);
    relPath = `${folder}/${dateStr}-${slug}-${suffix}.md`;
  }

  const { absPath } = resolveSafeVaultPath(vaultConfig.path, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  const fm = {
    type: kind === "decision" ? "Decision" : "Note",
    title: title || `${dateStr} ${slug}`,
    description: kind === "quarantine" ? "未核验候选记录（待 Dream Cycle 或人工确认）" : "决策记录",
    tags: Array.from(new Set([kind, ...tags])),
    status: kind === "quarantine" ? "draft" : "active",
    ...(sourceRef ? { sources: [{ path: sourceRef, credibility: "unverified" }] } : {}),
    "x-brain": {
      domain: folder,
      valid_from: dateStr,
      ...(kind === "quarantine" ? { unverified: true } : {}),
    },
  };

  const marker = idempotencyKey ? `<!-- capture-id: ${idempotencyKey} -->\n\n` : "";
  const body =
    kind === "decision"
      ? buildDualSectionBody({
          compiledTruth: `${marker}${content.trim()}`,
          timelineEntry: `创建决策记录。`,
          entryDate: dateStr,
        })
      : `${marker}${content.trim()}`;

  const doc = renderMarkdownDocument(fm, body);
  fs.writeFileSync(absPath, doc, "utf8");

  return {
    vault: vaultConfig.name,
    rel_path: relPath,
    abs_path: absPath,
    deduplicated: false,
    content_hash: sha256(doc),
  };
}

export function upsertWikiDocument(
  vaultConfig,
  {
    relPath,
    frontmatter,
    compiledTruth = null,
    timelineEntry = null,
    body = null,
    expectedHash = null,
  },
) {
  const { absPath, relPath: safeRel } = resolveSafeVaultPath(vaultConfig.path, relPath);
  if (!safeRel.endsWith(".md")) {
    throw new BrainError("Target rel_path must end with .md", "INVALID_PATH");
  }
  if (safeRel.startsWith("raw/")) {
    throw new BrainError(
      'Files under "raw/" are read-only evidence archives and cannot be overwritten via brain_upsert.',
      "RAW_IMMUTABLE",
    );
  }

  const exists = fs.existsSync(absPath);
  let existingRaw = "";
  let existingParsed = { frontmatter: {}, body: "" };

  if (exists) {
    existingRaw = fs.readFileSync(absPath, "utf8");
    const currentHash = sha256(existingRaw);
    if (!expectedHash) {
      throw new BrainError(
        `Document "${safeRel}" already exists. Read it first and pass expected_hash="${currentHash}" to prevent concurrent overwrites.`,
        "OPTIMISTIC_LOCK_REQUIRED",
        { current_hash: currentHash },
      );
    }
    if (expectedHash !== currentHash) {
      throw new BrainError(
        `Hash mismatch for "${safeRel}". File was modified concurrently; re-read before updating.`,
        "OPTIMISTIC_LOCK_CONFLICT",
        { expected_hash: expectedHash, current_hash: currentHash },
      );
    }
    existingParsed = parseMarkdownDocument(existingRaw);
  } else if (expectedHash) {
    throw new BrainError(
      `Document "${safeRel}" no longer exists (deleted concurrently); omit expected_hash to recreate it.`,
      "OPTIMISTIC_LOCK_CONFLICT",
      { expected_hash: expectedHash, current_hash: null },
    );
  }

  const mergedFm = {
    ...existingParsed.frontmatter,
    ...frontmatter,
    "x-brain": {
      ...(existingParsed.frontmatter?.["x-brain"] || {}),
      ...(frontmatter?.["x-brain"] || {}),
    },
  };
  if (Object.keys(mergedFm["x-brain"]).length === 0) {
    delete mergedFm["x-brain"];
  }
  if (!mergedFm.status) {
    mergedFm.status = safeRel.startsWith("quarantine/") ? "draft" : "active";
  }

  const schema = loadVaultSchema(vaultConfig.path);
  const validation = validateOkfFrontmatter(mergedFm, schema);
  if (!validation.ok) {
    throw new BrainError(
      `OKF v0.3 schema validation failed: ${validation.errors.join("; ")}`,
      "SCHEMA_VALIDATION_FAILED",
      { errors: validation.errors },
    );
  }

  let finalBody;
  if (compiledTruth !== null && compiledTruth !== undefined) {
    finalBody = buildDualSectionBody({
      existingBody: existingParsed.body,
      compiledTruth,
      timelineEntry,
      entryDate: localDateString(),
    });
  } else if (body !== null && body !== undefined) {
    finalBody = body;
  } else {
    throw new BrainError(
      "Either compiled_truth (recommended for wiki/playbooks) or body must be provided.",
      "INVALID_ARGUMENT",
    );
  }

  const rendered = renderMarkdownDocument(mergedFm, finalBody);

  // Enforce Redaction Gate before touching disk
  const redactionCfg = loadRedactionConfig(vaultConfig.path, vaultConfig.kind);
  const redactionCheck = scanForRedaction(rendered, redactionCfg);
  if (!redactionCheck.ok) {
    throw new BrainError(
      `Redaction gate blocked upsert (${redactionCheck.violations.length} violation(s)). Desensitize before retrying.`,
      "REDACTION_BLOCKED",
      { violations: redactionCheck.violations },
    );
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, rendered, "utf8");

  return {
    vault: vaultConfig.name,
    rel_path: safeRel,
    abs_path: absPath,
    created: !exists,
    content_hash: sha256(rendered),
  };
}

export function checkProfileLineBudget(vaultConfig, maxLines = 200) {
  const { total_lines: totalLines, files } = readProfileBootstrap(vaultConfig, 10000);
  return {
    ok: totalLines <= maxLines,
    total_lines: totalLines,
    max_lines: maxLines,
    files: files.map((f) => ({ rel_path: f.rel_path, line_count: f.line_count })),
  };
}

export function checkFilesForRedaction(vaultConfig, relPaths) {
  const cfg = loadRedactionConfig(vaultConfig.path, vaultConfig.kind);
  const findings = [];

  for (const rel of relPaths) {
    if (!rel || rel.startsWith(".brain-index/") || rel.startsWith(".brain/")) continue;
    const { absPath, relPath } = resolveSafeVaultPath(vaultConfig.path, rel);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) continue;
    // Skip binary files heuristically (check first 4KB for NUL byte)
    const buf = fs.readFileSync(absPath);
    if (buf.subarray(0, 4096).includes(0)) continue;

    const scan = scanForRedaction(buf.toString("utf8"), cfg);
    if (!scan.ok) {
      findings.push({
        rel_path: relPath,
        violations: scan.violations,
      });
    }
  }

  return {
    ok: findings.length === 0,
    checked_files: relPaths.length,
    findings,
  };
}

export function getStagedFiles(vaultRoot) {
  const out = execFileSync(
    "git",
    ["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
    { cwd: vaultRoot, encoding: "utf8" },
  );
  return out
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Scan the actual staged Git index blobs (`git show :<relPath>`), rather than
 * working-tree files, so cleaning a working file without re-staging cannot bypass pre-commit.
 */
export function checkStagedForRedaction(vaultConfig) {
  const cfg = loadRedactionConfig(vaultConfig.path, vaultConfig.kind);
  const staged = getStagedFiles(vaultConfig.path);
  if (!cfg?.enabled) {
    return { ok: true, checked_files: staged.length, findings: [] };
  }

  const findings = [];
  for (const rel of staged) {
    if (!rel || rel.startsWith(".brain-index/") || rel.startsWith(".brain/")) continue;
    let buf;
    try {
      buf = execFileSync("git", ["-c", "core.quotepath=false", "show", `:${rel}`], {
        cwd: vaultConfig.path,
        maxBuffer: 20 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      throw new BrainError(
        `Failed to read staged Git blob for "${rel}": ${err.message}`,
        "REDACTION_SCAN_FAILED",
      );
    }
    if (buf.subarray(0, 4096).includes(0)) continue;
    const scan = scanForRedaction(buf.toString("utf8"), cfg);
    if (!scan.ok) {
      findings.push({
        rel_path: rel,
        violations: scan.violations,
      });
    }
  }

  return {
    ok: findings.length === 0,
    checked_files: staged.length,
    findings,
  };
}
