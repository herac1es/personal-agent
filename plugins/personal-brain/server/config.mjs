import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_CONFIG_PATH = path.join(
  os.homedir(),
  ".config",
  "personal-brain",
  "config.json",
);

export function expandHome(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return inputPath;
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function isVaultDir(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  const resolved = path.resolve(expandHome(dirPath));
  return (
    fs.existsSync(path.join(resolved, ".brain", "schema.json")) ||
    fs.existsSync(path.join(resolved, ".brain", "redaction.json"))
  );
}

/**
 * Walk upward from startDir looking for a directory containing `.brain/schema.json`
 * or `.brain/redaction.json`.
 */
export function findVaultFromCwd(startDir = process.cwd()) {
  if (!startDir || typeof startDir !== "string") return null;
  let current = path.resolve(expandHome(startDir));
  while (true) {
    if (isVaultDir(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Detect a vault dynamically from the runtime environment without hardcoding
 * machine-specific directories:
 * 1. Current working directory (or an ancestor containing `.brain/`)
 * 2. Sibling `personal-brain/` next to the plugin repo root (only if it is an initialized vault)
 */
export function detectVaultPath({ cwd = process.cwd(), checkSibling = true } = {}) {
  const fromCwd = findVaultFromCwd(cwd);
  if (fromCwd) return fromCwd;

  if (checkSibling) {
    // <workspace>/personal-agent/plugins/personal-brain/server -> <workspace>/personal-brain
    const siblingPath = path.resolve(__dirname, "..", "..", "..", "..", "personal-brain");
    if (isVaultDir(siblingPath)) return siblingPath;
  }

  return null;
}

function buildSingleVaultConfig(rootPath, sourcePath = null) {
  const resolved = path.resolve(expandHome(rootPath));
  return normalizeConfig(
    {
      defaultVault: "main",
      vaults: {
        main: {
          path: resolved,
          kind: "main",
          optional: false,
        },
      },
    },
    sourcePath,
  );
}

/**
 * Resolve multi-vault configuration dynamically.
 * Precedence:
 * 1. Explicit options.vaults (programmatic multi-vault map)
 * 2. Explicit options.vaultPath (e.g. CLI --vault-path <dir>)
 * 3. Explicit options.configPath or PERSONAL_BRAIN_CONFIG (when file exists)
 * 4. PERSONAL_BRAIN_ROOT env var (overrides default ~/.config/personal-brain/config.json)
 * 5. Default config file (~/.config/personal-brain/config.json)
 * 6. Dynamic auto-detection from cwd (or initialized sibling vault)
 * 7. Unconfigured empty vault map (allows MCP server startup without crashing)
 */
export function loadBrainConfig(options = {}) {
  if (options.vaults && typeof options.vaults === "object") {
    return normalizeConfig({
      defaultVault: options.defaultVault || Object.keys(options.vaults)[0] || "main",
      vaults: options.vaults,
    });
  }

  if (options.vaultPath) {
    return buildSingleVaultConfig(options.vaultPath);
  }

  const explicitConfig = options.configPath || process.env.PERSONAL_BRAIN_CONFIG || null;
  if (explicitConfig) {
    const resolvedCfg = path.resolve(expandHome(explicitConfig));
    if (fs.existsSync(resolvedCfg)) {
      const raw = JSON.parse(fs.readFileSync(resolvedCfg, "utf8"));
      return normalizeConfig(raw, resolvedCfg);
    }
    // If an explicit non-existent configPath was passed without PERSONAL_BRAIN_ROOT,
    // do not silently fall back to DEFAULT_CONFIG_PATH.
    if (process.env.PERSONAL_BRAIN_ROOT) {
      return buildSingleVaultConfig(process.env.PERSONAL_BRAIN_ROOT);
    }
    return { sourcePath: resolvedCfg, defaultVault: null, vaults: {} };
  }

  if (process.env.PERSONAL_BRAIN_ROOT) {
    return buildSingleVaultConfig(process.env.PERSONAL_BRAIN_ROOT);
  }

  const defaultCfg = path.resolve(expandHome(DEFAULT_CONFIG_PATH));
  if (fs.existsSync(defaultCfg)) {
    const raw = JSON.parse(fs.readFileSync(defaultCfg, "utf8"));
    return normalizeConfig(raw, defaultCfg);
  }

  const detected = detectVaultPath({
    cwd: options.cwd ?? process.cwd(),
    checkSibling: options.checkSibling !== false,
  });
  if (detected) {
    // Watch defaultCfg so creating ~/.config/personal-brain/config.json later triggers live reload
    return buildSingleVaultConfig(detected, defaultCfg);
  }

  return {
    sourcePath: defaultCfg,
    defaultVault: null,
    vaults: {},
  };
}

function normalizeConfig(raw, sourcePath = null) {
  const vaults = {};
  const entries = Object.entries(raw?.vaults || {});
  if (entries.length === 0) {
    return {
      sourcePath,
      defaultVault: null,
      vaults: {},
    };
  }

  for (const [name, entry] of entries) {
    const cfg = typeof entry === "string" ? { path: entry } : entry || {};
    if (!cfg.path) {
      throw new Error(`Vault "${name}" is missing a path.`);
    }
    const resolvedPath = path.resolve(expandHome(cfg.path));
    const kind = cfg.kind || (name === "sealed" ? "sealed" : "main");
    const optional = Boolean(cfg.optional ?? kind === "sealed");
    const mounted = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory();
    vaults[name] = {
      name,
      path: resolvedPath,
      kind,
      optional,
      mounted,
      indexPath: cfg.indexPath
        ? path.resolve(expandHome(cfg.indexPath))
        : path.join(resolvedPath, ".brain-index", "index.sqlite"),
    };
  }

  const defaultVault =
    raw?.defaultVault && vaults[raw.defaultVault]
      ? raw.defaultVault
      : Object.keys(vaults)[0] || null;

  return {
    sourcePath,
    defaultVault,
    vaults,
  };
}

export function saveBrainConfig(configData, configPath = DEFAULT_CONFIG_PATH) {
  const target = path.resolve(expandHome(configPath));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(configData, null, 2) + "\n", "utf8");
  return target;
}
