import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const VAULT_TEMPLATE_VERSION = 1;
export const DEFAULT_AGENT_REPO_URL = "https://github.com/herac1es/personal-agent.git";
export const VAULT_TEMPLATE_DIR = path.resolve(__dirname, "..", "templates", "vault");

const VAULT_GITKEEP_DIRS = [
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

const VAULT_DIRS = [
  ".brain",
  ".brain-index",
  "profile",
  "scripts",
  ...VAULT_GITKEEP_DIRS,
];

const MANAGED_TEMPLATE_FILES = [
  { template: "AGENTS.md.tmpl", target: "AGENTS.md" },
  { template: "README.md.tmpl", target: "README.md" },
  { template: "scripts/bootstrap.sh.tmpl", target: "scripts/bootstrap.sh", executable: true },
];

const SEED_TEMPLATE_FILES = [
  { template: "profile/identity.md.tmpl", target: "profile/identity.md" },
  { template: "profile/preferences.md.tmpl", target: "profile/preferences.md" },
  { template: "profile/active-focus.md.tmpl", target: "profile/active-focus.md" },
];

function normalizeAgentRepoUrl(url) {
  if (typeof url !== "string" || !url.trim()) return DEFAULT_AGENT_REPO_URL;
  const sanitized = url.trim().replace(/^(https?:\/\/)[^/?#]+@/, "$1");
  if (/^-|[\s"'`\\${}\0]/.test(sanitized)) {
    throw new BrainError(
      `Invalid agentRepoUrl "${url}": must not start with "-" or contain whitespace or shell metacharacters.`,
      "INVALID_ARGUMENT",
    );
  }
  return sanitized;
}

function detectPluginOriginRepoUrl() {
  const agentRoot = path.resolve(__dirname, "..", "..", "..");
  if (!fs.existsSync(path.join(agentRoot, ".git"))) return null;
  try {
    const raw = execFileSync("git", ["-C", agentRoot, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (/^(?:https?:\/\/|git@|ssh:\/\/)/.test(raw)) {
      return normalizeAgentRepoUrl(raw);
    }
  } catch {
    return null;
  }
  return null;
}

function extractVaultAgentRepoUrl(vaultRoot) {
  const bootstrapPath = path.join(vaultRoot, "scripts", "bootstrap.sh");
  if (!fs.existsSync(bootstrapPath)) return null;
  try {
    const content = fs.readFileSync(bootstrapPath, "utf8");
    const match =
      content.match(/DEFAULT_AGENT_REPO_URL="([^"]+)"/) ||
      content.match(/AGENT_REPO_URL="\$\{PERSONAL_AGENT_REPO:-([^}]+)\}"/);
    if (match && match[1] && !match[1].includes("{{")) {
      return normalizeAgentRepoUrl(match[1]);
    }
  } catch {
    return null;
  }
  return null;
}

function deriveAgentRepoWebUrl(repoUrl) {
  const url = normalizeAgentRepoUrl(repoUrl);
  const sshScp = url.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (sshScp) {
    return `https://${sshScp[1]}/${sshScp[2]}`;
  }
  const sshProto = url.match(/^ssh:\/\/(?:[^@]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?$/);
  if (sshProto) {
    return `https://${sshProto[1]}/${sshProto[2]}`;
  }
  if (/^https?:\/\//.test(url)) {
    return url.replace(/\.git$/, "");
  }
  return DEFAULT_AGENT_REPO_URL.replace(/\.git$/, "");
}

function renderVaultTemplate(relTemplatePath, vars = {}) {
  const abs = path.join(VAULT_TEMPLATE_DIR, relTemplatePath);
  const raw = fs.readFileSync(abs, "utf8");
  return raw.replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

function buildDefaultSchemaObject() {
  return {
    templateVersion: VAULT_TEMPLATE_VERSION,
    ...DEFAULT_SCHEMA,
  };
}

function mergeUniqueStrings(existingList, defaultList) {
  return Array.from(
    new Set([...(Array.isArray(existingList) ? existingList : []), ...defaultList].map(String)),
  );
}

function mergeVaultSchema(existing) {
  const src = existing && typeof existing === "object" ? existing : {};
  const existingVersion = Number(src.templateVersion) || 0;
  const merged = {
    templateVersion: Math.max(existingVersion, VAULT_TEMPLATE_VERSION),
    types: mergeUniqueStrings(src.types, DEFAULT_SCHEMA.types),
    statuses: mergeUniqueStrings(src.statuses, DEFAULT_SCHEMA.statuses),
    sensitivities: mergeUniqueStrings(src.sensitivities, DEFAULT_SCHEMA.sensitivities),
    defaultStaleDays:
      src.defaultStaleDays !== undefined ? src.defaultStaleDays : DEFAULT_SCHEMA.defaultStaleDays,
  };
  for (const [key, val] of Object.entries(src)) {
    if (!(key in merged)) merged[key] = val;
  }
  return merged;
}

function mergeGitignore(existingText, templateText) {
  const requiredLines = templateText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const normalized = existingText.replace(/\r\n/g, "\n");
  const existingSet = new Set(normalized.split("\n").map((line) => line.trim()));
  const missing = requiredLines.filter((line) => !existingSet.has(line));
  if (missing.length === 0) {
    return { content: existingText, changed: false };
  }
  const base = normalized.trimEnd();
  const content = (base ? `${base}\n` : "") + missing.join("\n") + "\n";
  return { content, changed: true };
}

function isPrimaryGitDir(vaultRoot) {
  const dotGit = path.join(vaultRoot, ".git");
  return fs.existsSync(dotGit) && fs.statSync(dotGit).isDirectory();
}

function ensureGitInitialized(vaultRoot, { defaultBranch = "main" } = {}) {
  const dotGit = path.join(vaultRoot, ".git");
  if (fs.existsSync(dotGit)) return false;
  try {
    execFileSync("git", ["init", "-b", defaultBranch, "-q"], {
      cwd: vaultRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    execFileSync("git", ["init", "-q"], {
      cwd: vaultRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync("git", ["symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`], {
      cwd: vaultRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return true;
}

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

export function initVault(
  vaultRoot,
  {
    vaultKind = "main",
    cliScriptPath = null,
    gitInit = false,
    agentRepoUrl = null,
  } = {},
) {
  const root = path.resolve(vaultRoot);
  const repoUrl = normalizeAgentRepoUrl(
    agentRepoUrl || detectPluginOriginRepoUrl() || DEFAULT_AGENT_REPO_URL,
  );

  for (const dir of VAULT_DIRS) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }

  const createdFiles = [];
  const writeIfMissing = (relPath, content, executable = false) => {
    const abs = path.join(root, relPath);
    if (fs.existsSync(abs)) return;
    fs.writeFileSync(abs, content, "utf8");
    if (executable) fs.chmodSync(abs, 0o755);
    createdFiles.push(relPath);
  };

  writeIfMissing(".gitignore", renderVaultTemplate("gitignore.tmpl"));
  writeIfMissing(".brain/schema.json", JSON.stringify(buildDefaultSchemaObject(), null, 2) + "\n");
  writeIfMissing(
    ".brain/redaction.json",
    JSON.stringify({ ...DEFAULT_REDACTION_CONFIG, enabled: vaultKind !== "sealed" }, null, 2) + "\n",
  );

  const templateVars = {
    TODAY: localDateString(),
    AGENT_REPO_URL: repoUrl,
    AGENT_REPO_WEB_URL: deriveAgentRepoWebUrl(repoUrl),
  };

  for (const entry of MANAGED_TEMPLATE_FILES) {
    writeIfMissing(
      entry.target,
      renderVaultTemplate(entry.template, templateVars),
      Boolean(entry.executable),
    );
  }

  for (const entry of SEED_TEMPLATE_FILES) {
    writeIfMissing(entry.target, renderVaultTemplate(entry.template, templateVars));
  }

  // Add .gitkeep only to empty leaf dirs so populated vaults stay clean on recovery
  for (const leaf of VAULT_GITKEEP_DIRS) {
    if (fs.readdirSync(path.join(root, leaf)).length === 0) {
      writeIfMissing(`${leaf}/.gitkeep`, "");
    }
  }

  let gitInitialized = false;
  if (gitInit) {
    gitInitialized = ensureGitInitialized(root);
  }

  let hookInstalled = false;
  if (cliScriptPath && isPrimaryGitDir(root)) {
    installPreCommitHook(root, cliScriptPath);
    hookInstalled = true;
  }

  return {
    vault_path: root,
    template_version: VAULT_TEMPLATE_VERSION,
    created_files: createdFiles,
    git_initialized: gitInitialized,
    pre_commit_hook_installed: hookInstalled,
  };
}

export function getVaultTemplateStatus(vaultRoot) {
  const root = path.resolve(vaultRoot);
  const schemaPath = path.join(root, ".brain", "schema.json");
  let currentVersion = 0;

  if (fs.existsSync(schemaPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
      if (Number.isInteger(raw?.templateVersion) && raw.templateVersion > 0) {
        currentVersion = raw.templateVersion;
      }
    } catch {
      currentVersion = 0;
    }
  }

  const expectedManaged = [
    ".gitignore",
    ".brain/schema.json",
    ".brain/redaction.json",
    ...MANAGED_TEMPLATE_FILES.map((entry) => entry.target),
  ];
  const missingManaged = expectedManaged.filter(
    (rel) => !fs.existsSync(path.join(root, rel)),
  );

  return {
    current_version: currentVersion,
    latest_version: VAULT_TEMPLATE_VERSION,
    outdated: currentVersion < VAULT_TEMPLATE_VERSION || missingManaged.length > 0,
    missing_managed_files: missingManaged,
  };
}

export function upgradeVault(
  vaultRoot,
  {
    vaultKind = "main",
    dryRun = false,
    cliScriptPath = null,
    agentRepoUrl = null,
  } = {},
) {
  const root = path.resolve(vaultRoot);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new BrainError(`Vault directory not found: ${root}`, "NOT_FOUND");
  }

  const repoUrl = normalizeAgentRepoUrl(
    agentRepoUrl ||
      extractVaultAgentRepoUrl(root) ||
      detectPluginOriginRepoUrl() ||
      DEFAULT_AGENT_REPO_URL,
  );
  const before = getVaultTemplateStatus(root);
  const createdDirs = [];
  const createdFiles = [];
  const updatedFiles = [];
  const unchangedFiles = [];

  for (const dir of VAULT_DIRS) {
    const absDir = path.join(root, dir);
    if (!fs.existsSync(absDir)) {
      createdDirs.push(dir);
      if (!dryRun) fs.mkdirSync(absDir, { recursive: true });
    }
  }

  // .gitignore (additive merge: never delete user rules)
  const gitignoreAbs = path.join(root, ".gitignore");
  const gitignoreTemplate = renderVaultTemplate("gitignore.tmpl");
  if (!fs.existsSync(gitignoreAbs)) {
    createdFiles.push(".gitignore");
    if (!dryRun) fs.writeFileSync(gitignoreAbs, gitignoreTemplate, "utf8");
  } else {
    const existing = fs.readFileSync(gitignoreAbs, "utf8");
    const merged = mergeGitignore(existing, gitignoreTemplate);
    if (merged.changed) {
      updatedFiles.push(".gitignore");
      if (!dryRun) fs.writeFileSync(gitignoreAbs, merged.content, "utf8");
    } else {
      unchangedFiles.push(".gitignore");
    }
  }

  // .brain/schema.json (non-destructive merge + bump templateVersion)
  const schemaAbs = path.join(root, ".brain", "schema.json");
  if (!fs.existsSync(schemaAbs)) {
    createdFiles.push(".brain/schema.json");
    if (!dryRun) {
      fs.writeFileSync(schemaAbs, JSON.stringify(buildDefaultSchemaObject(), null, 2) + "\n", "utf8");
    }
  } else {
    const existingRaw = fs.readFileSync(schemaAbs, "utf8");
    let existingJson;
    try {
      existingJson = JSON.parse(existingRaw);
    } catch (err) {
      throw new BrainError(
        `Invalid JSON in .brain/schema.json: ${err.message}`,
        "INVALID_SCHEMA_JSON",
      );
    }
    const mergedSchema = mergeVaultSchema(existingJson);
    const nextRaw = JSON.stringify(mergedSchema, null, 2) + "\n";
    if (nextRaw !== existingRaw) {
      updatedFiles.push(".brain/schema.json");
      if (!dryRun) fs.writeFileSync(schemaAbs, nextRaw, "utf8");
    } else {
      unchangedFiles.push(".brain/schema.json");
    }
  }

  // .brain/redaction.json (create only if missing; never overwrite user redaction rules)
  const redactionAbs = path.join(root, ".brain", "redaction.json");
  if (!fs.existsSync(redactionAbs)) {
    createdFiles.push(".brain/redaction.json");
    if (!dryRun) {
      fs.writeFileSync(
        redactionAbs,
        JSON.stringify({ ...DEFAULT_REDACTION_CONFIG, enabled: vaultKind !== "sealed" }, null, 2) +
          "\n",
        "utf8",
      );
    }
  } else {
    unchangedFiles.push(".brain/redaction.json");
  }

  // Managed architecture/governance files (AGENTS.md, README.md, scripts/bootstrap.sh)
  const templateVars = {
    AGENT_REPO_URL: repoUrl,
    AGENT_REPO_WEB_URL: deriveAgentRepoWebUrl(repoUrl),
  };
  for (const entry of MANAGED_TEMPLATE_FILES) {
    const abs = path.join(root, entry.target);
    const rendered = renderVaultTemplate(entry.template, templateVars);
    if (!fs.existsSync(abs)) {
      createdFiles.push(entry.target);
      if (!dryRun) {
        fs.writeFileSync(abs, rendered, "utf8");
        if (entry.executable) fs.chmodSync(abs, 0o755);
      }
    } else {
      const existing = fs.readFileSync(abs, "utf8");
      const needsExec = entry.executable && (fs.statSync(abs).mode & 0o111) === 0;
      if (existing !== rendered || needsExec) {
        updatedFiles.push(entry.target);
        if (!dryRun) {
          fs.writeFileSync(abs, rendered, "utf8");
          if (entry.executable) fs.chmodSync(abs, 0o755);
        }
      } else {
        unchangedFiles.push(entry.target);
      }
    }
  }

  // Add .gitkeep only to empty leaf dirs without touching populated dirs
  for (const leaf of VAULT_GITKEEP_DIRS) {
    const leafAbs = path.join(root, leaf);
    const isEmpty = !fs.existsSync(leafAbs) || fs.readdirSync(leafAbs).length === 0;
    if (isEmpty) {
      createdFiles.push(`${leaf}/.gitkeep`);
      if (!dryRun) {
        fs.writeFileSync(path.join(leafAbs, ".gitkeep"), "", "utf8");
      }
    }
  }

  let hookInstalled = false;
  if (!dryRun && cliScriptPath && isPrimaryGitDir(root)) {
    installPreCommitHook(root, cliScriptPath);
    hookInstalled = true;
  }

  return {
    vault_path: root,
    dry_run: Boolean(dryRun),
    previous_version: before.current_version,
    template_version: VAULT_TEMPLATE_VERSION,
    created_dirs: createdDirs,
    created_files: createdFiles,
    updated_files: updatedFiles,
    unchanged_files: unchangedFiles,
    preserved_user_areas: [
      "profile/",
      "wiki/",
      "episodic/",
      "playbooks/",
      "quarantine/",
      "raw/",
      ".brain/redaction.local.json",
    ],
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
    '  echo "[personal-brain] Error: redaction CLI not found at $CLI_PATH (blocking commit fail-closed; set PERSONAL_BRAIN_CLI or re-run bootstrap.sh)" >&2',
    "  exit 1",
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

function listVaultFilesForRedaction(vaultRoot) {
  if (fs.existsSync(path.join(vaultRoot, ".git"))) {
    try {
      const out = execFileSync(
        "git",
        ["-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: vaultRoot, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
      );
      return out
        .split("\0")
        .map((s) => s.trim())
        .filter((rel) => rel && !rel.startsWith(".brain-index/") && !rel.startsWith(".brain/"));
    } catch {
      // Fallback to directory walk if git ls-files is unavailable
    }
  }

  const out = [];
  const skipDirs = new Set([".git", ".brain", ".brain-index", "node_modules"]);
  const walk = (absDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(path.join(absDir, entry.name));
      } else if (entry.isFile()) {
        const rel = path.relative(vaultRoot, path.join(absDir, entry.name)).split(path.sep).join("/");
        out.push(rel);
      }
    }
  };
  walk(vaultRoot);
  return out.sort();
}

export function checkVaultForRedaction(vaultConfig) {
  const relPaths = listVaultFilesForRedaction(vaultConfig.path);
  return checkFilesForRedaction(vaultConfig, relPaths);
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
