import crypto from "node:crypto";

export const VALID_STATUSES = new Set(["active", "draft", "superseded", "archived"]);

export const DEFAULT_SCHEMA = {
  types: [
    "Concept",
    "Entity",
    "Person",
    "Project",
    "Decision",
    "Reading",
    "Playbook",
    "Profile",
    "Journal",
    "Session",
    "Raw",
    "Note",
  ],
  statuses: ["active", "draft", "superseded", "archived"],
  sensitivities: ["public", "core", "private", "sealed"],
  defaultStaleDays: 180,
};

export function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function parseScalar(raw) {
  const val = raw.trim();
  if (val === "" || val === "null" || val === "~") return null;
  if (val === "true") return true;
  if (val === "false") return false;
  if (val === "[]") return [];
  if (val === "{}") return {};

  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    if (val.startsWith('"')) {
      try {
        return JSON.parse(val);
      } catch {
        return val.slice(1, -1);
      }
    }
    return val.slice(1, -1).replace(/''/g, "'");
  }

  // Inline flow array: [a, b, { k: v }]
  if (val.startsWith("[") && val.endsWith("]")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner).map((item) => parseScalar(item));
  }

  // Inline flow mapping: { id: foo, domain: "tech", tags: [a, b] }
  if (val.startsWith("{") && val.endsWith("}")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return {};
    const obj = {};
    for (const item of splitFlowItems(inner)) {
      const kv = splitKeyValue(item);
      if (!kv) {
        throw new Error(`Invalid inline YAML mapping entry: ${item}`);
      }
      const key = parseScalar(kv.key);
      obj[String(key)] = parseScalar(kv.rest);
    }
    return obj;
  }

  if (/^-?\d+(\.\d+)?$/.test(val)) {
    return Number(val);
  }

  return val;
}

function splitFlowItems(str) {
  const items = [];
  let cur = "";
  let quote = null;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      cur += ch;
      if (ch === quote && str[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "{") {
      braceDepth++;
      cur += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      cur += ch;
    } else if (ch === "[") {
      bracketDepth++;
      cur += ch;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
      items.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== "") items.push(cur.trim());
  return items;
}

function stripInlineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

function splitKeyValue(trimmed) {
  let quote = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote && trimmed[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ":" && (i + 1 === trimmed.length || /\s/.test(trimmed[i + 1]))) {
      const key = trimmed.slice(0, i).trim();
      const rest = trimmed.slice(i + 1).trim();
      return { key, rest };
    }
  }
  return null;
}

function parseYamlBlock(lines, startIndex, baseIndent) {
  let i = startIndex;

  while (i < lines.length && lines[i].trimmed === "") i++;
  if (i >= lines.length || lines[i].indent < baseIndent) {
    return { value: null, nextIndex: i };
  }

  if (lines[i].trimmed.startsWith("- ") || lines[i].trimmed === "-") {
    const arr = [];
    while (i < lines.length) {
      if (lines[i].trimmed === "") {
        i++;
        continue;
      }
      if (lines[i].indent < baseIndent) break;
      if (lines[i].indent !== baseIndent) break;
      if (!lines[i].trimmed.startsWith("- ") && lines[i].trimmed !== "-") break;

      const itemIndent = lines[i].indent;
      const afterDash = lines[i].trimmed.slice(1).trim();
      i++;

      if (afterDash === "") {
        const nested = parseYamlBlock(lines, i, itemIndent + 2);
        arr.push(nested.value);
        i = nested.nextIndex;
        continue;
      }

      const kv = splitKeyValue(afterDash);
      if (kv) {
        const obj = {};
        if (kv.rest === "") {
          const nested = parseYamlBlock(lines, i, itemIndent + 2);
          obj[kv.key] = nested.value;
          i = nested.nextIndex;
        } else {
          obj[kv.key] = parseScalar(kv.rest);
        }

        // Read sibling keys belonging to this object item
        while (i < lines.length) {
          if (lines[i].trimmed === "") {
            i++;
            continue;
          }
          if (lines[i].indent <= itemIndent) break;
          if (lines[i].trimmed.startsWith("- ")) break;
          const siblingIndent = lines[i].indent;
          const siblingKv = splitKeyValue(lines[i].trimmed);
          if (!siblingKv) break;
          i++;
          if (siblingKv.rest === "") {
            const nested = parseYamlBlock(lines, i, siblingIndent + 2);
            obj[siblingKv.key] = nested.value;
            i = nested.nextIndex;
          } else {
            obj[siblingKv.key] = parseScalar(siblingKv.rest);
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseScalar(afterDash));
      }
    }
    return { value: arr, nextIndex: i };
  }

  const obj = {};
  while (i < lines.length) {
    if (lines[i].trimmed === "") {
      i++;
      continue;
    }
    if (lines[i].indent < baseIndent) break;
    if (lines[i].indent !== baseIndent) break;

    const kv = splitKeyValue(lines[i].trimmed);
    if (!kv) {
      i++;
      continue;
    }
    i++;

    if (kv.rest === "") {
      // Find next non-empty line to determine child indentation
      let peek = i;
      while (peek < lines.length && lines[peek].trimmed === "") peek++;
      if (peek < lines.length && lines[peek].indent > baseIndent) {
        const nested = parseYamlBlock(lines, peek, lines[peek].indent);
        obj[kv.key] = nested.value;
        i = nested.nextIndex;
      } else {
        obj[kv.key] = null;
        i = peek;
      }
    } else {
      obj[kv.key] = parseScalar(kv.rest);
    }
  }
  return { value: obj, nextIndex: i };
}

export function parseYaml(yamlText) {
  const prepared = yamlText.split(/\r?\n/).map((raw) => {
    const cleaned = stripInlineComment(raw);
    const trimmed = cleaned.trim();
    const indent = cleaned.length - cleaned.trimStart().length;
    return { raw, trimmed, indent };
  });

  const { value } = parseYamlBlock(prepared, 0, 0);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function formatScalar(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (
    str === "" ||
    /^[\s]|[\s]$/.test(str) ||
    /^(true|false|null|~|-?\d+(\.\d+)?)$/i.test(str) ||
    /[:#[\]{}&*!|>'"%@`?]/.test(str) ||
    str.includes("\n")
  ) {
    return JSON.stringify(str);
  }
  return str;
}

function serializeYamlNode(obj, indent = 0) {
  const pad = " ".repeat(indent);
  const lines = [];

  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${pad}${key}: []`);
      } else {
        lines.push(`${pad}${key}:`);
        for (const item of val) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const entries = Object.entries(item).filter(([, v]) => v !== undefined);
            if (entries.length === 0) {
              lines.push(`${pad}  - {}`);
            } else {
              entries.forEach(([k, v], idx) => {
                const prefix = idx === 0 ? `${pad}  - ` : `${pad}    `;
                if (v && typeof v === "object") {
                  lines.push(`${prefix}${k}:`);
                  lines.push(
                    ...(Array.isArray(v)
                      ? v.map((sub) => `${pad}      - ${formatScalar(sub)}`)
                      : serializeYamlNode(v, indent + 6)),
                  );
                } else {
                  lines.push(`${prefix}${k}: ${formatScalar(v)}`);
                }
              });
            }
          } else {
            lines.push(`${pad}  - ${formatScalar(item)}`);
          }
        }
      }
    } else if (val && typeof val === "object") {
      const keys = Object.keys(val).filter((k) => val[k] !== undefined);
      if (keys.length === 0) {
        lines.push(`${pad}${key}: {}`);
      } else {
        lines.push(`${pad}${key}:`);
        lines.push(...serializeYamlNode(val, indent + 2));
      }
    } else {
      lines.push(`${pad}${key}: ${formatScalar(val)}`);
    }
  }

  return lines;
}

export function serializeYaml(obj) {
  return serializeYamlNode(obj, 0).join("\n");
}

/**
 * Parse a Markdown document into { hasFrontmatter, frontmatter, body, bodyStartLine }.
 * bodyStartLine is 1-based line number of the first line of body in the original file.
 */
export function parseMarkdownDocument(rawText) {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  if (lines[0] !== "---") {
    return {
      hasFrontmatter: false,
      frontmatter: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return {
      hasFrontmatter: false,
      frontmatter: {},
      body: normalized,
      bodyStartLine: 1,
    };
  }

  const yamlText = lines.slice(1, endIdx).join("\n");
  const frontmatter = parseYaml(yamlText);
  const bodyLines = lines.slice(endIdx + 1);
  // Drop a single blank separator line for clean body while tracking exact line offset
  let bodyStartLine = endIdx + 2;
  if (bodyLines.length > 0 && bodyLines[0] === "") {
    bodyLines.shift();
    bodyStartLine += 1;
  }

  return {
    hasFrontmatter: true,
    frontmatter,
    body: bodyLines.join("\n"),
    bodyStartLine,
  };
}

export function renderMarkdownDocument(frontmatter, body) {
  const ordered = orderOkfFrontmatter(frontmatter);
  const yaml = serializeYaml(ordered);
  const cleanBody = (body || "").replace(/^\n+/, "").trimEnd();
  return `---\n${yaml}\n---\n\n${cleanBody}\n`;
}

function orderOkfFrontmatter(fm) {
  const preferredOrder = [
    "type",
    "title",
    "description",
    "resource",
    "tags",
    "status",
    "superseded_by",
    "stale_after",
    "sources",
    "generated",
    "verified",
    "x-brain",
  ];
  const out = {};
  for (const key of preferredOrder) {
    if (fm[key] !== undefined) out[key] = fm[key];
  }
  for (const [key, val] of Object.entries(fm)) {
    if (!(key in out) && val !== undefined) out[key] = val;
  }
  return out;
}

/**
 * Validate OKF v0.3 frontmatter contract for structured wiki/playbook documents.
 */
export function validateOkfFrontmatter(frontmatter, schema = DEFAULT_SCHEMA) {
  const errors = [];
  if (!frontmatter || typeof frontmatter !== "object") {
    return { ok: false, errors: ["Frontmatter must be a non-empty object."] };
  }
  if (!frontmatter.type || typeof frontmatter.type !== "string") {
    errors.push('OKF v0.3 requires a non-empty string "type" field.');
  } else if (schema?.types?.length && !schema.types.includes(frontmatter.type)) {
    errors.push(
      `Unknown OKF type "${frontmatter.type}". Allowed types: ${schema.types.join(", ")}.`,
    );
  }
  if (!frontmatter.title || typeof frontmatter.title !== "string") {
    errors.push('Frontmatter requires a non-empty string "title" field.');
  }
  if (frontmatter.status !== undefined && !VALID_STATUSES.has(frontmatter.status)) {
    errors.push(
      `Invalid status "${frontmatter.status}". Allowed: active, draft, superseded, archived.`,
    );
  }
  if (frontmatter.status === "superseded" && !frontmatter.superseded_by) {
    errors.push('Documents with status "superseded" should specify "superseded_by".');
  }
  if (frontmatter.tags !== undefined && !Array.isArray(frontmatter.tags)) {
    errors.push('"tags" must be an array of strings.');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Split body into Compiled Truth / Timeline / Other sections (GBrain dual-section model).
 */
export function parseDualSections(body, bodyStartLine = 1) {
  const lines = (body || "").split("\n");
  const sections = [];
  let current = {
    kind: "preamble",
    heading: "",
    startLine: bodyStartLine,
    lines: [],
  };

  let inCodeBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      inCodeBlock = !inCodeBlock;
      current.lines.push(line);
      continue;
    }

    const h2 = !inCodeBlock ? line.match(/^##\s+(.+?)\s*$/) : null;
    if (h2) {
      if (current.lines.length > 0 || current.heading) {
        sections.push({
          ...current,
          endLine: bodyStartLine + i - 1,
          text: current.lines.join("\n").trim(),
        });
      }
      const title = h2[1].trim();
      const lower = title.toLowerCase();
      let kind = "body";
      if (lower === "compiled truth" || lower === "当前结论" || lower === "核心认知") {
        kind = "compiled_truth";
      } else if (lower === "timeline" || lower === "时间线" || lower === "演进记录") {
        kind = "timeline";
      }
      current = {
        kind,
        heading: title,
        startLine: bodyStartLine + i,
        lines: [line],
      };
    } else {
      current.lines.push(line);
    }
  }

  if (current.lines.length > 0 || current.heading) {
    sections.push({
      ...current,
      endLine: bodyStartLine + lines.length - 1,
      text: current.lines.join("\n").trim(),
    });
  }

  const compiledSection = sections.find((s) => s.kind === "compiled_truth") || null;
  const timelineSection = sections.find((s) => s.kind === "timeline") || null;

  return { sections, compiledSection, timelineSection };
}

/**
 * Merge a Compiled Truth update with an append-only Timeline entry without losing prior history.
 */
export function buildDualSectionBody({
  existingBody = "",
  compiledTruth,
  timelineEntry = null,
  entryDate = null,
}) {
  const dateStr = entryDate || new Date().toISOString().slice(0, 10);
  const { sections, timelineSection } = parseDualSections(existingBody, 1);

  const existingTimelineLines = timelineSection
    ? timelineSection.lines.slice(1).join("\n").trim()
    : "";

  const extraSections = sections.filter(
    (s) => s.kind !== "compiled_truth" && s.kind !== "timeline" && s.text.length > 0,
  );

  const parts = [];
  for (const s of extraSections) {
    if (s.kind === "preamble") parts.push(s.text);
  }

  parts.push(`## Compiled Truth\n\n${(compiledTruth || "").trim()}`);

  for (const s of extraSections) {
    if (s.kind !== "preamble") parts.push(s.text);
  }

  const timelineParts = [];
  if (timelineEntry && timelineEntry.trim()) {
    const clean = timelineEntry.trim();
    const formatted = clean.startsWith("- ")
      ? clean
      : `- **${dateStr}**：${clean}`;
    timelineParts.push(formatted);
  }
  if (existingTimelineLines) {
    timelineParts.push(existingTimelineLines);
  }

  if (timelineParts.length > 0) {
    parts.push(`## Timeline\n\n${timelineParts.join("\n")}`);
  } else {
    parts.push(`## Timeline\n\n- **${dateStr}**：初始化条目。`);
  }

  return parts.join("\n\n") + "\n";
}

/**
 * Extract [[wikilinks]] outside fenced code blocks and inline code spans.
 */
export function extractWikilinks(markdownText) {
  const links = new Set();
  const lines = (markdownText || "").split(/\r?\n/);
  let inCodeBlock = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const withoutInlineCode = line.replace(/`[^`]*`/g, "");
    for (const match of withoutInlineCode.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)) {
      const target = match[1].trim();
      if (target) links.add(target);
    }
  }

  return Array.from(links);
}

/**
 * Chunk Markdown body by heading hierarchy while preserving exact 1-based line ranges.
 */
export function chunkMarkdownBody(body, bodyStartLine = 1, maxChunkLines = 45) {
  const lines = (body || "").split("\n");
  const chunks = [];
  const headingStack = [];
  let inCodeBlock = false;

  let curStart = bodyStartLine;
  let curLines = [];
  let curSectionKind = "body";

  const flush = (endLine) => {
    const raw = curLines.join("\n").trim();
    if (!raw) return;
    const headingPath = headingStack.map((h) => h.text).join(" > ") || "Document";
    chunks.push({
      sectionKind: curSectionKind,
      headingPath,
      startLine: curStart,
      endLine,
      rawText: raw,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const absLine = bodyStartLine + i;

    if (/^```/.test(line.trim())) {
      inCodeBlock = !inCodeBlock;
      curLines.push(line);
      continue;
    }

    const headingMatch = !inCodeBlock ? line.match(/^(#{1,4})\s+(.+?)\s*$/) : null;
    if (headingMatch) {
      flush(absLine - 1);
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });

      const topH2 = headingStack.find((h) => h.level === 2)?.text.toLowerCase() || "";
      if (topH2 === "compiled truth" || topH2 === "当前结论" || topH2 === "核心认知") {
        curSectionKind = "compiled_truth";
      } else if (topH2 === "timeline" || topH2 === "时间线" || topH2 === "演进记录") {
        curSectionKind = "timeline";
      } else {
        curSectionKind = "body";
      }

      curStart = absLine;
      curLines = [line];
      continue;
    }

    curLines.push(line);
    if (!inCodeBlock && curLines.length >= maxChunkLines && line.trim() === "") {
      flush(absLine);
      curStart = absLine + 1;
      curLines = [];
    }
  }

  flush(bodyStartLine + Math.max(lines.length - 1, 0));

  if (chunks.length === 0 && (body || "").trim()) {
    chunks.push({
      sectionKind: "body",
      headingPath: "Document",
      startLine: bodyStartLine,
      endLine: bodyStartLine + Math.max(lines.length - 1, 0),
      rawText: body.trim(),
    });
  }

  return chunks;
}
