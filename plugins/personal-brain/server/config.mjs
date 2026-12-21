import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

export function getDefaultMainVaultPath() {
  const siblingPath = path.join(os.homedir(), "github.com", "personal-brain");
  if (fs.existsSync(siblingPath)) return siblingPath;
  const homePath = path.join(os.homedir(), "personal-brain");
  if (fs.existsSync(homePath)) return homePath;
  return siblingPath;
}

/**
 * Resolve multi-vault configuration.
 * Precedence:
 * 1. Explicit options.configPath / options.vaults
 * 2. PERSONAL_BRAIN_CONFIG env var
 * 3. ~/.config/personal-brain/config.json
 * 4. PERSONAL_BRAIN_ROOT env var (single main vault)
 * 5. Default sibling ~/github.com/personal-brain (or ~/personal-brain)
 */
export function loadBrainConfig(options = {}) {
  if (options.vaults && typeof options.vaults === "object") {
    return normalizeConfig({
      defaultVault: options.defaultVault || Object.keys(options.vaults)[0] || "main",
      vaults: options.vaults,
    });
  }

  const configPath = expandHome(
    options.configPath || process.env.PERSONAL_BRAIN_CONFIG || DEFAULT_CONFIG_PATH,
  );

  if (configPath && fs.existsSync(configPath)) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return normalizeConfig(raw, configPath);
  }

  const envRoot = process.env.PERSONAL_BRAIN_ROOT;
  const rootPath = path.resolve(expandHome(envRoot || getDefaultMainVaultPath()));

  return normalizeConfig({
    defaultVault: "main",
    vaults: {
      main: {
        path: rootPath,
        kind: "main",
        optional: false,
      },
    },
  });
}

function normalizeConfig(raw, sourcePath = null) {
  const vaults = {};
  const entries = Object.entries(raw?.vaults || {});
  if (entries.length === 0) {
    throw new Error("Brain configuration must declare at least one vault.");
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

  const defaultVault = raw?.defaultVault && vaults[raw.defaultVault]
    ? raw.defaultVault
    : Object.keys(vaults)[0];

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
