import fs from "node:fs";
import path from "node:path";

export const DEFAULT_REDACTION_CONFIG = {
  enabled: true,
  blocked_domains: [],
  blocked_repos: [],
  blocked_people: [],
  blocked_keywords: [],
  custom_regexes: [],
  allowlist_patterns: [],
};

const BUILTIN_RULES = [
  {
    name: "private_key_block",
    regex: /-----BEGIN\s+(?:RSA|EC|OPENSSH|DSA|PGP)?\s*PRIVATE KEY-----/g,
    hint: "Remove private key material before storing in personal-brain.",
  },
  {
    name: "github_token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
    hint: "Remove GitHub personal access tokens.",
  },
  {
    name: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    hint: "Remove AWS access key IDs.",
  },
  {
    name: "openai_or_anthropic_key",
    regex: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{24,}\b/g,
    hint: "Remove LLM provider API keys.",
  },
  {
    name: "slack_token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    hint: "Remove Slack tokens.",
  },
  {
    name: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    hint: "Remove Google API keys.",
  },
  {
    name: "labeled_secret_assignment",
    regex:
      /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|private[_-]?token|client[_-]?secret|password|passwd)\b\s*[:=]\s*["']?(?!<|\$\{|YOUR_|REDACTED|EXAMPLE|placeholder|null|none)([A-Za-z0-9_./+=~-]{16,})["']?/gi,
    hint: "Replace hardcoded credential values with placeholders or store credentials in a password manager / sealed vault.",
  },
  {
    name: "cn_id_card",
    regex:
      /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])/g,
    validate: isValidCnIdCard,
    hint: "Remove Chinese resident ID numbers or move to the encrypted sealed vault.",
  },
  {
    name: "labeled_cn_phone",
    regex: /(?:手机|电话|tel|phone|mobile)\s*[:：=]?\s*(?:\+?86[-\s]?)?(1[3-9]\d{9})(?!\d)/gi,
    hint: "Mask personal phone numbers (e.g. 138****1234) or move to the encrypted sealed vault.",
  },
  {
    name: "labeled_bank_card",
    regex: /(?:银行卡|卡号|bank\s*card|card\s*no)\s*[:：=]?\s*([3-6]\d{15,18})(?!\d)/gi,
    hint: "Remove full bank card numbers or move to the encrypted sealed vault.",
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    hint: "Remove JWT tokens before storing in personal-brain.",
  },
  {
    name: "bearer_token",
    regex:
      /\bBearer\s+(?!<|\$\{|YOUR_|REDACTED|EXAMPLE|placeholder\b|token\b)[A-Za-z0-9._~+/=-]{20,}\b/gi,
    hint: "Remove Bearer authorization tokens before storing in personal-brain.",
  },
  {
    name: "url_embedded_credentials",
    regex: /\bhttps?:\/\/[^\s/@:]+:[^\s/@]+@[^\s/]+/gi,
    hint: "Strip credentials embedded in HTTP(S) URLs before storing in personal-brain.",
  },
];

function isValidCnIdCard(match) {
  if (!/^\d{17}[\dXx]$/.test(match)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"];
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(match[i]) * weights[i];
  }
  return codes[sum % 11] === match[17].toUpperCase();
}

function maskPreview(str) {
  if (str.length <= 8) return "***";
  return `${str.slice(0, 4)}***${str.slice(-3)}`;
}

export function loadRedactionConfig(vaultPath, vaultKind = "main") {
  const cfgPath = path.join(vaultPath, ".brain", "redaction.json");
  const localCfgPath = path.join(vaultPath, ".brain", "redaction.local.json");
  const base = {
    ...DEFAULT_REDACTION_CONFIG,
    enabled: vaultKind !== "sealed",
  };
  let merged = { ...base };

  if (fs.existsSync(cfgPath)) {
    const userCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    merged = {
      ...merged,
      ...userCfg,
      blocked_domains: Array.isArray(userCfg.blocked_domains) ? [...userCfg.blocked_domains] : [],
      blocked_repos: Array.isArray(userCfg.blocked_repos) ? [...userCfg.blocked_repos] : [],
      blocked_people: Array.isArray(userCfg.blocked_people) ? [...userCfg.blocked_people] : [],
      blocked_keywords: Array.isArray(userCfg.blocked_keywords)
        ? [...userCfg.blocked_keywords]
        : [],
      custom_regexes: Array.isArray(userCfg.custom_regexes) ? [...userCfg.custom_regexes] : [],
      allowlist_patterns: Array.isArray(userCfg.allowlist_patterns)
        ? [...userCfg.allowlist_patterns]
        : [],
    };
  }

  // Merge optional untracked local overrides (e.g. company-internal domains/repos/people/codenames kept out of Git)
  if (fs.existsSync(localCfgPath)) {
    const localCfg = JSON.parse(fs.readFileSync(localCfgPath, "utf8"));
    if (localCfg.enabled !== undefined) merged.enabled = Boolean(localCfg.enabled);
    if (Array.isArray(localCfg.blocked_domains)) {
      merged.blocked_domains = Array.from(
        new Set([...merged.blocked_domains, ...localCfg.blocked_domains]),
      );
    }
    if (Array.isArray(localCfg.blocked_repos)) {
      merged.blocked_repos = Array.from(
        new Set([...merged.blocked_repos, ...localCfg.blocked_repos]),
      );
    }
    if (Array.isArray(localCfg.blocked_people)) {
      merged.blocked_people = Array.from(
        new Set([...merged.blocked_people, ...localCfg.blocked_people]),
      );
    }
    if (Array.isArray(localCfg.blocked_keywords)) {
      merged.blocked_keywords = Array.from(
        new Set([...merged.blocked_keywords, ...localCfg.blocked_keywords]),
      );
    }
    if (Array.isArray(localCfg.custom_regexes)) {
      merged.custom_regexes = [...merged.custom_regexes, ...localCfg.custom_regexes];
    }
    if (Array.isArray(localCfg.allowlist_patterns)) {
      merged.allowlist_patterns = Array.from(
        new Set([...merged.allowlist_patterns, ...localCfg.allowlist_patterns]),
      );
    }
  }

  return merged;
}

function escapeRegex(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Scan text against built-in secret/PII detectors + vault custom redaction rules.
 * Fail-closed: any violation blocks write/commit until redacted.
 */
export function scanForRedaction(text, config = DEFAULT_REDACTION_CONFIG) {
  if (!config?.enabled || !text) {
    return { ok: true, violations: [] };
  }

  const allowRegexes = (config.allowlist_patterns || []).map((p) => new RegExp(p, "i"));
  const isAllowed = (matchedText) => allowRegexes.some((re) => re.test(matchedText));

  const rules = [...BUILTIN_RULES];

  for (const domain of config.blocked_domains || []) {
    if (!domain) continue;
    rules.push({
      name: `blocked_domain:${domain}`,
      regex: new RegExp(escapeRegex(domain), "gi"),
      hint: `Remove internal domain "${domain}" before writing to personal-brain.`,
    });
  }

  for (const repo of config.blocked_repos || []) {
    if (!repo) continue;
    rules.push({
      name: `blocked_repo:${repo}`,
      regex: new RegExp(escapeRegex(repo), "gi"),
      hint: `Remove or abstract internal repository reference "${repo}" before writing to personal-brain.`,
    });
  }

  for (const person of config.blocked_people || []) {
    if (!person) continue;
    const escaped = escapeRegex(person);
    const isAsciiToken = /^[A-Za-z0-9][A-Za-z0-9 ._-]*[A-Za-z0-9]$|^[A-Za-z0-9]$/.test(person);
    const pattern = isAsciiToken ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])` : escaped;
    rules.push({
      name: `blocked_person:${person}`,
      regex: new RegExp(pattern, "gi"),
      hint: `Remove or anonymize person name/handle "${person}" before writing to personal-brain.`,
    });
  }

  for (const keyword of config.blocked_keywords || []) {
    if (!keyword) continue;
    rules.push({
      name: `blocked_keyword:${keyword}`,
      regex: new RegExp(escapeRegex(keyword), "gi"),
      hint: `Desensitize internal keyword "${keyword}" before writing to personal-brain.`,
    });
  }

  for (const custom of config.custom_regexes || []) {
    if (!custom?.pattern) continue;
    const rawFlags = typeof custom.flags === "string" ? custom.flags : "gi";
    const safeFlags = rawFlags.includes("g") ? rawFlags : `${rawFlags}g`;
    rules.push({
      name: custom.name || "custom_redaction_rule",
      regex: new RegExp(custom.pattern, safeFlags),
      hint: custom.hint || "Content matched a custom redaction rule.",
    });
  }

  const violations = [];
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    for (const rule of rules) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        const matchedStr = match[0];
        if (matchedStr.length === 0) {
          rule.regex.lastIndex += 1;
          continue;
        }
        if (rule.validate && !rule.validate(matchedStr)) continue;
        if (isAllowed(matchedStr)) continue;

        violations.push({
          rule: rule.name,
          line: idx + 1,
          match_preview: maskPreview(matchedStr),
          hint: rule.hint,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
