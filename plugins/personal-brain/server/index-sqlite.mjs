import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  chunkMarkdownBody,
  extractWikilinks,
  parseMarkdownDocument,
  sha256,
} from "./okf.mjs";
import { buildFtsQueries, extractQueryTerms, segmentForIndex } from "./tokenizer.mjs";

const IGNORED_DIRS = new Set([".git", ".brain", ".brain-index", "node_modules", ".obsidian"]);
const IGNORED_ROOT_FILES = new Set(["README.md", "AGENTS.md", "CLAUDE.md"]);

function normalizePathPosix(p) {
  return p.split(path.sep).join("/");
}

function collectMarkdownFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  const isRoot = currentDir === rootDir;
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(rootDir, full, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      if (isRoot && IGNORED_ROOT_FILES.has(entry.name)) continue;
      out.push(normalizePathPosix(path.relative(rootDir, full)));
    }
  }
  return out;
}

function inferTypeAndDomain(relPath, frontmatter) {
  const parts = relPath.split("/");
  const top = parts[0] || "";
  const xBrain = frontmatter?.["x-brain"] || {};

  let domain = xBrain.domain || frontmatter?.domain || "";
  if (!domain) {
    if (top === "wiki" && parts.length >= 3) {
      domain = parts.slice(1, -1).join("/");
    } else if (top === "episodic" && parts.length >= 3) {
      domain = `episodic/${parts[1]}`;
    } else {
      domain = top || "root";
    }
  }

  let type = frontmatter?.type;
  if (!type) {
    if (top === "profile") type = "Profile";
    else if (top === "playbooks") type = "Playbook";
    else if (top === "raw") type = "Raw";
    else if (relPath.startsWith("episodic/journal/")) type = "Journal";
    else if (relPath.startsWith("episodic/sessions/")) type = "Session";
    else if (relPath.startsWith("episodic/decisions/")) type = "Decision";
    else type = "Note";
  }

  const stem = path.basename(relPath, ".md");
  const title = frontmatter?.title || stem;
  const description = frontmatter?.description || "";
  const status = frontmatter?.status || (top === "quarantine" ? "draft" : "active");
  const sensitivity = xBrain.sensitivity || "core";
  const tags = Array.isArray(frontmatter?.tags) ? frontmatter.tags.map(String) : [];

  // Infer valid_from date from frontmatter or YYYY-MM-DD filename prefix
  let validFrom = xBrain.valid_from || frontmatter?.valid_from || null;
  if (!validFrom) {
    const dateMatch = stem.match(/^(\d{4}-\d{2}-\d{2})/);
    if (dateMatch) validFrom = dateMatch[1];
  }
  const validTo = xBrain.valid_to || frontmatter?.valid_to || null;
  const staleAfter = frontmatter?.stale_after ? String(frontmatter.stale_after) : null;

  return {
    type: String(type),
    title: String(title),
    description: String(description),
    domain: String(domain),
    sensitivity: String(sensitivity),
    status: String(status),
    tags,
    validFrom: validFrom ? String(validFrom) : null,
    validTo: validTo ? String(validTo) : null,
    staleAfter,
  };
}

function extractEdgesForDoc(frontmatter, body) {
  const edges = [];
  const seen = new Set();
  const push = (dstRef, edgeKind) => {
    const clean = String(dstRef || "").trim();
    if (!clean) return;
    const key = `${clean}\0${edgeKind}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ dstRef: clean, edgeKind });
  };

  for (const link of extractWikilinks(body)) {
    push(link, "wikilink");
  }

  const xBrain = frontmatter?.["x-brain"];
  if (Array.isArray(xBrain?.relations)) {
    for (const rel of xBrain.relations) {
      if (!rel?.target) continue;
      const stripped = String(rel.target).replace(/^\[\[|\]\]$/g, "").trim();
      push(stripped, rel.kind || "related");
    }
  }

  if (frontmatter?.superseded_by) {
    push(String(frontmatter.superseded_by).replace(/^\[\[|\]\]$/g, ""), "supersedes");
  }

  if (Array.isArray(frontmatter?.sources)) {
    for (const src of frontmatter.sources) {
      if (typeof src === "string") push(src, "cites");
      else if (src?.path) push(src.path, "cites");
    }
  }

  return edges;
}

function makeSnippet(rawText, queryTerms, maxChars = 240) {
  const clean = rawText.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;

  const lower = clean.toLowerCase();
  let bestPos = -1;
  for (const term of queryTerms) {
    const pos = lower.indexOf(term.toLowerCase());
    if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
      bestPos = pos;
    }
  }

  if (bestPos === -1) {
    return clean.slice(0, maxChars) + "...";
  }

  const start = Math.max(0, bestPos - 40);
  const end = Math.min(clean.length, start + maxChars);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

export class SqliteVaultIndex {
  constructor(vaultConfig) {
    this.vault = vaultConfig;
    this.db = null;
  }

  open() {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.vault.indexPath), { recursive: true });
    this.db = new DatabaseSync(this.vault.indexPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.ensureSchema();
    return this.db;
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  ensureSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        doc_id        TEXT PRIMARY KEY,
        vault         TEXT NOT NULL,
        rel_path      TEXT NOT NULL UNIQUE,
        type          TEXT NOT NULL,
        title         TEXT NOT NULL,
        description   TEXT NOT NULL DEFAULT '',
        domain        TEXT NOT NULL DEFAULT '',
        sensitivity   TEXT NOT NULL DEFAULT 'core',
        status        TEXT NOT NULL DEFAULT 'active',
        tags_json     TEXT NOT NULL DEFAULT '[]',
        valid_from    TEXT,
        valid_to      TEXT,
        stale_after   TEXT,
        content_hash  TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunks (
        chunk_id       INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id         TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
        section_kind   TEXT NOT NULL,
        heading_path   TEXT NOT NULL,
        start_line     INTEGER NOT NULL,
        end_line       INTEGER NOT NULL,
        raw_text       TEXT NOT NULL,
        segmented_text TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        title,
        heading_path,
        segmented_text,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS edges (
        src_doc_id  TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
        dst_ref     TEXT NOT NULL,
        dst_doc_id  TEXT,
        edge_kind   TEXT NOT NULL,
        PRIMARY KEY (src_doc_id, dst_ref, edge_kind)
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);
      CREATE INDEX IF NOT EXISTS idx_edges_dst_doc_id ON edges(dst_doc_id);
      CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
      CREATE INDEX IF NOT EXISTS idx_documents_domain ON documents(domain);
    `);
  }

  /**
   * Synchronize index with Markdown files on disk.
   * When forceFull=true, drops and rebuilds every row from Markdown SSOT.
   */
  sync({ forceFull = false } = {}) {
    const db = this.open();
    const filesOnDisk = collectMarkdownFiles(this.vault.path);
    const diskSet = new Set(filesOnDisk);

    const existingRows = db.prepare("SELECT doc_id, rel_path, content_hash FROM documents").all();
    const existingByPath = new Map(existingRows.map((r) => [r.rel_path, r]));

    let indexed = 0;
    let skipped = 0;
    let removed = 0;

    db.exec("BEGIN");
    try {
      if (forceFull) {
        db.exec("DELETE FROM edges; DELETE FROM chunks_fts; DELETE FROM chunks; DELETE FROM documents;");
        existingByPath.clear();
      } else {
        for (const row of existingRows) {
          if (!diskSet.has(row.rel_path)) {
            this.deleteDocumentInternal(row.doc_id);
            removed++;
          }
        }
      }

      for (const relPath of filesOnDisk) {
        const absPath = path.join(this.vault.path, relPath);
        const rawText = fs.readFileSync(absPath, "utf8");
        const hash = sha256(rawText);
        const prev = existingByPath.get(relPath);

        if (!forceFull && prev && prev.content_hash === hash) {
          skipped++;
          continue;
        }

        if (prev) {
          this.deleteDocumentInternal(prev.doc_id);
        }

        const stat = fs.statSync(absPath);
        this.insertDocumentInternal(relPath, rawText, hash, stat.mtime.toISOString());
        indexed++;
      }

      if (indexed > 0 || removed > 0 || forceFull) {
        this.resolveEdgesInternal();
      }

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return {
      vault: this.vault.name,
      total_files: filesOnDisk.length,
      indexed,
      skipped,
      removed,
    };
  }

  /**
   * Incrementally re-index one specific Markdown file after a write.
   */
  indexSingleFile(relPath) {
    const db = this.open();
    const normalized = normalizePathPosix(relPath);
    const absPath = path.join(this.vault.path, normalized);

    db.exec("BEGIN");
    try {
      const prev = db
        .prepare("SELECT doc_id FROM documents WHERE rel_path = ?")
        .get(normalized);
      if (prev) {
        this.deleteDocumentInternal(prev.doc_id);
      }

      if (fs.existsSync(absPath)) {
        const rawText = fs.readFileSync(absPath, "utf8");
        const hash = sha256(rawText);
        const stat = fs.statSync(absPath);
        this.insertDocumentInternal(normalized, rawText, hash, stat.mtime.toISOString());
      }

      this.resolveEdgesInternal();
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  deleteDocumentInternal(docId) {
    const chunkRows = this.db
      .prepare("SELECT chunk_id FROM chunks WHERE doc_id = ?")
      .all(docId);
    const delFts = this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
    for (const c of chunkRows) {
      delFts.run(c.chunk_id);
    }
    this.db.prepare("DELETE FROM documents WHERE doc_id = ?").run(docId);
  }

  insertDocumentInternal(relPath, rawText, contentHash, updatedAt) {
    const parsed = parseMarkdownDocument(rawText);
    const meta = inferTypeAndDomain(relPath, parsed.frontmatter);
    const xBrain = parsed.frontmatter?.["x-brain"] || {};
    const docId = xBrain.id
      ? `${this.vault.name}:${String(xBrain.id)}`
      : `${this.vault.name}:${relPath}`;

    // If a duplicate explicit x-brain.id exists in the same vault, fall back to path-based ID
    const collision = this.db.prepare("SELECT doc_id FROM documents WHERE doc_id = ?").get(docId);
    const finalDocId = collision ? `${this.vault.name}:${relPath}` : docId;

    this.db
      .prepare(
        `INSERT INTO documents (
          doc_id, vault, rel_path, type, title, description, domain, sensitivity,
          status, tags_json, valid_from, valid_to, stale_after, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        finalDocId,
        this.vault.name,
        relPath,
        meta.type,
        meta.title,
        meta.description,
        meta.domain,
        meta.sensitivity,
        meta.status,
        JSON.stringify(meta.tags),
        meta.validFrom,
        meta.validTo,
        meta.staleAfter,
        contentHash,
        updatedAt,
      );

    const chunks = chunkMarkdownBody(parsed.body, parsed.bodyStartLine);
    const insertChunk = this.db.prepare(
      `INSERT INTO chunks (doc_id, section_kind, heading_path, start_line, end_line, raw_text, segmented_text)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertFts = this.db.prepare(
      `INSERT INTO chunks_fts (rowid, title, heading_path, segmented_text)
       VALUES (?, ?, ?, ?)`,
    );

    const segTitle = segmentForIndex(
      [meta.title, meta.description, ...meta.tags].filter(Boolean).join(" "),
    );

    for (const ch of chunks) {
      const segHeading = segmentForIndex(ch.headingPath);
      const segText = segmentForIndex(ch.rawText);
      const res = insertChunk.run(
        finalDocId,
        ch.sectionKind,
        ch.headingPath,
        ch.startLine,
        ch.endLine,
        ch.rawText,
        segText,
      );
      insertFts.run(res.lastInsertRowid, segTitle, segHeading, segText);
    }

    const edges = extractEdgesForDoc(parsed.frontmatter, parsed.body);
    const insertEdge = this.db.prepare(
      `INSERT OR IGNORE INTO edges (src_doc_id, dst_ref, dst_doc_id, edge_kind)
       VALUES (?, ?, NULL, ?)`,
    );
    for (const edge of edges) {
      insertEdge.run(finalDocId, edge.dstRef, edge.edgeKind);
    }
  }

  resolveEdgesInternal() {
    const docs = this.db.prepare("SELECT doc_id, rel_path, title FROM documents").all();
    const byId = new Map();
    const byRelPath = new Map();
    const byTitleLower = new Map();
    const byStemLower = new Map();

    for (const d of docs) {
      byId.set(d.doc_id, d.doc_id);
      const shortId = d.doc_id.includes(":") ? d.doc_id.slice(d.doc_id.indexOf(":") + 1) : d.doc_id;
      byId.set(shortId, d.doc_id);
      byRelPath.set(d.rel_path, d.doc_id);
      byRelPath.set(d.rel_path.replace(/\.md$/, ""), d.doc_id);
      byTitleLower.set(d.title.toLowerCase(), d.doc_id);
      const stem = path.basename(d.rel_path, ".md").toLowerCase();
      if (!byStemLower.has(stem)) byStemLower.set(stem, d.doc_id);
    }

    const srcRelById = new Map(docs.map((d) => [d.doc_id, d.rel_path]));
    const edges = this.db.prepare("SELECT rowid, src_doc_id, dst_ref FROM edges").all();
    const updateEdge = this.db.prepare("UPDATE edges SET dst_doc_id = ? WHERE rowid = ?");

    for (const edge of edges) {
      const ref = edge.dst_ref.trim();
      let resolved =
        byId.get(ref) ||
        byRelPath.get(ref) ||
        byRelPath.get(ref.replace(/^\.\//, "")) ||
        byTitleLower.get(ref.toLowerCase()) ||
        byStemLower.get(ref.replace(/\.md$/, "").toLowerCase()) ||
        null;

      if (!resolved && (ref.startsWith("./") || ref.startsWith("../") || ref.includes("/"))) {
        const srcRel = srcRelById.get(edge.src_doc_id);
        if (srcRel) {
          const joined = normalizePathPosix(path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), ref)));
          resolved = byRelPath.get(joined) || byRelPath.get(joined.replace(/\.md$/, "")) || null;
        }
      }

      updateEdge.run(resolved, edge.rowid);
    }
  }

  search({
    query,
    domains = null,
    types = null,
    statuses = ["active"],
    timeFrom = null,
    timeTo = null,
    limit = 10,
  }) {
    const db = this.open();
    const { terms, strictQuery, relaxedQuery } = buildFtsQueries(query);
    if (!relaxedQuery) return [];

    const whereClauses = [];
    const filterParams = [];

    if (Array.isArray(statuses) && statuses.length > 0 && !statuses.includes("*")) {
      whereClauses.push(`d.status IN (${statuses.map(() => "?").join(",")})`);
      filterParams.push(...statuses);
    }
    if (Array.isArray(types) && types.length > 0) {
      whereClauses.push(`d.type IN (${types.map(() => "?").join(",")})`);
      filterParams.push(...types);
    }
    if (Array.isArray(domains) && domains.length > 0) {
      const domConds = domains.map(() => `(d.domain = ? OR d.domain LIKE ?)`);
      whereClauses.push(`(${domConds.join(" OR ")})`);
      for (const dom of domains) {
        filterParams.push(dom, `${dom}/%`);
      }
    }
    if (timeFrom) {
      whereClauses.push(`COALESCE(d.valid_from, substr(d.updated_at, 1, 10)) >= ?`);
      filterParams.push(timeFrom);
    }
    if (timeTo) {
      whereClauses.push(`COALESCE(d.valid_from, substr(d.updated_at, 1, 10)) <= ?`);
      filterParams.push(timeTo);
    }

    const extraWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(" AND ")}` : "";
    const candidateLimit = Math.max(limit * 4, 30);

    const runFts = (ftsExpr) =>
      db
        .prepare(
          `SELECT
             c.chunk_id,
             c.doc_id,
             c.section_kind,
             c.heading_path,
             c.start_line,
             c.end_line,
             c.raw_text,
             d.vault,
             d.rel_path,
             d.type,
             d.title,
             d.description,
             d.domain,
             d.sensitivity,
             d.status,
             d.tags_json,
             d.valid_from,
             d.updated_at,
             bm25(chunks_fts, 4.0, 2.0, 1.0) AS rank_score
           FROM chunks_fts
           JOIN chunks c ON chunks_fts.rowid = c.chunk_id
           JOIN documents d ON c.doc_id = d.doc_id
           WHERE chunks_fts MATCH ?
           ${extraWhere}
           ORDER BY rank_score ASC
           LIMIT ?`,
        )
        .all(ftsExpr, ...filterParams, candidateLimit);

    let rows = [];
    const strictHitIds = new Set();
    if (strictQuery) {
      rows = runFts(strictQuery);
      for (const r of rows) strictHitIds.add(r.chunk_id);
    }

    if (rows.length < limit) {
      const relaxedRows = runFts(relaxedQuery);
      const seenChunk = new Set(rows.map((r) => r.chunk_id));
      for (const r of relaxedRows) {
        if (!seenChunk.has(r.chunk_id)) {
          rows.push(r);
          seenChunk.add(r.chunk_id);
        }
      }
    }

    const qLower = query.trim().toLowerCase();
    // Deduplicate to best matching chunk per document while keeping rich match signals
    const bestByDoc = new Map();

    for (const r of rows) {
      // bm25() returns negative values where more negative = better match
      let score = -Number(r.rank_score || 0);
      const signals = ["bm25"];

      if (strictHitIds.has(r.chunk_id)) {
        score += 3.0;
        signals.push("all_terms");
      }
      if (r.title.toLowerCase() === qLower) {
        score += 12.0;
        signals.push("exact_title");
      } else if (r.title.toLowerCase().includes(qLower)) {
        score += 6.0;
        signals.push("title_match");
      }
      if (r.raw_text.toLowerCase().includes(qLower)) {
        score += 4.0;
        signals.push("exact_phrase");
      }
      if (r.section_kind === "compiled_truth") {
        score += 1.5;
        signals.push("compiled_truth");
      }

      const existing = bestByDoc.get(r.doc_id);
      if (!existing || score > existing.score) {
        bestByDoc.set(r.doc_id, {
          doc_id: r.doc_id,
          vault: r.vault,
          rel_path: r.rel_path,
          abs_path: path.join(this.vault.path, r.rel_path),
          type: r.type,
          title: r.title,
          description: r.description,
          domain: r.domain,
          sensitivity: r.sensitivity,
          status: r.status,
          tags: JSON.parse(r.tags_json || "[]"),
          valid_from: r.valid_from,
          section_kind: r.section_kind,
          heading_path: r.heading_path,
          start_line: r.start_line,
          end_line: r.end_line,
          snippet: makeSnippet(r.raw_text, terms),
          match_signals: signals,
          score: Number(score.toFixed(4)),
        });
      }
    }

    return Array.from(bestByDoc.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  getDocumentMeta(docIdOrPath) {
    const db = this.open();
    const cleaned = docIdOrPath.replace(/^\.\//, "");
    return (
      db
        .prepare(
          `SELECT * FROM documents
           WHERE doc_id = ?
              OR doc_id = ?
              OR rel_path = ?
              OR lower(title) = lower(?)
           LIMIT 1`,
        )
        .get(cleaned, `${this.vault.name}:${cleaned}`, cleaned, cleaned) || null
    );
  }

  graphNeighbors(docIdOrPath, { depth = 1, direction = "both" } = {}) {
    const db = this.open();
    const root = this.getDocumentMeta(docIdOrPath);
    if (!root) return null;

    const maxDepth = Math.min(Math.max(Number(depth) || 1, 1), 2);
    const visited = new Set([root.doc_id]);
    let frontier = [root.doc_id];
    const edgesOut = [];
    const nodeMeta = new Map([[root.doc_id, root]]);

    const fetchNode = db.prepare(
      "SELECT doc_id, vault, rel_path, type, title, description, domain, status FROM documents WHERE doc_id = ?",
    );
    const outStmt = db.prepare(
      "SELECT src_doc_id, dst_ref, dst_doc_id, edge_kind FROM edges WHERE src_doc_id = ?",
    );
    const inStmt = db.prepare(
      "SELECT src_doc_id, dst_ref, dst_doc_id, edge_kind FROM edges WHERE dst_doc_id = ?",
    );

    for (let d = 1; d <= maxDepth; d++) {
      const nextFrontier = [];
      for (const curId of frontier) {
        if (direction === "out" || direction === "both") {
          for (const e of outStmt.all(curId)) {
            edgesOut.push({ ...e, hop: d, direction: "out" });
            if (e.dst_doc_id && !visited.has(e.dst_doc_id)) {
              visited.add(e.dst_doc_id);
              nextFrontier.push(e.dst_doc_id);
              const meta = fetchNode.get(e.dst_doc_id);
              if (meta) nodeMeta.set(meta.doc_id, meta);
            }
          }
        }
        if (direction === "in" || direction === "both") {
          for (const e of inStmt.all(curId)) {
            edgesOut.push({ ...e, hop: d, direction: "in" });
            if (e.src_doc_id && !visited.has(e.src_doc_id)) {
              visited.add(e.src_doc_id);
              nextFrontier.push(e.src_doc_id);
              const meta = fetchNode.get(e.src_doc_id);
              if (meta) nodeMeta.set(meta.doc_id, meta);
            }
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.length === 0) break;
    }

    return {
      root: {
        doc_id: root.doc_id,
        vault: root.vault,
        rel_path: root.rel_path,
        abs_path: path.join(this.vault.path, root.rel_path),
        title: root.title,
        type: root.type,
        status: root.status,
      },
      neighbors: Array.from(nodeMeta.values())
        .filter((n) => n.doc_id !== root.doc_id)
        .map((n) => ({
          doc_id: n.doc_id,
          vault: n.vault,
          rel_path: n.rel_path,
          abs_path: path.join(this.vault.path, n.rel_path),
          type: n.type,
          title: n.title,
          description: n.description,
          domain: n.domain,
          status: n.status,
        })),
      edges: edgesOut,
    };
  }

  getStats() {
    const db = this.open();
    const totalDocs = db.prepare("SELECT COUNT(*) AS cnt FROM documents").get().cnt;
    const totalChunks = db.prepare("SELECT COUNT(*) AS cnt FROM chunks").get().cnt;
    const totalEdges = db.prepare("SELECT COUNT(*) AS cnt FROM edges").get().cnt;
    const brokenEdges = db
      .prepare("SELECT COUNT(*) AS cnt FROM edges WHERE dst_doc_id IS NULL")
      .get().cnt;
    const quarantineDocs = db
      .prepare("SELECT COUNT(*) AS cnt FROM documents WHERE rel_path LIKE 'quarantine/%'")
      .get().cnt;

    const byStatus = db
      .prepare("SELECT status, COUNT(*) AS cnt FROM documents GROUP BY status")
      .all();

    return {
      vault: this.vault.name,
      total_documents: totalDocs,
      total_chunks: totalChunks,
      total_edges: totalEdges,
      broken_links: brokenEdges,
      quarantine_count: quarantineDocs,
      by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.cnt])),
    };
  }

  getLintFindings(nowIso = new Date().toISOString()) {
    const db = this.open();

    const brokenLinks = db
      .prepare(
        `SELECT e.src_doc_id, d.rel_path AS src_rel_path, e.dst_ref, e.edge_kind
         FROM edges e
         JOIN documents d ON e.src_doc_id = d.doc_id
         WHERE e.dst_doc_id IS NULL`,
      )
      .all();

    const nowMs = Date.parse(nowIso);
    const staleCandidates = db
      .prepare(
        `SELECT doc_id, rel_path, title, stale_after
         FROM documents
         WHERE status = 'active' AND stale_after IS NOT NULL`,
      )
      .all();
    const staleDocs = staleCandidates.filter((row) => {
      const ts = Date.parse(row.stale_after);
      if (Number.isNaN(ts) || Number.isNaN(nowMs)) {
        return row.stale_after < nowIso;
      }
      return ts < nowMs;
    });

    const duplicateTitles = db
      .prepare(
        `SELECT lower(title) AS norm_title, COUNT(*) AS cnt, GROUP_CONCAT(rel_path, ', ') AS paths
         FROM documents
         WHERE status = 'active'
         GROUP BY lower(title)
         HAVING cnt > 1`,
      )
      .all();

    const orphanWikiDocs = db
      .prepare(
        `SELECT d.doc_id, d.rel_path, d.title
         FROM documents d
         WHERE d.rel_path LIKE 'wiki/%'
           AND d.status = 'active'
           AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.src_doc_id = d.doc_id)
           AND NOT EXISTS (SELECT 1 FROM edges e WHERE e.dst_doc_id = d.doc_id)`,
      )
      .all();

    const quarantineItems = db
      .prepare(
        `SELECT doc_id, rel_path, title, updated_at
         FROM documents
         WHERE rel_path LIKE 'quarantine/%'
         ORDER BY updated_at DESC`,
      )
      .all();

    return {
      broken_links: brokenLinks,
      stale_documents: staleDocs,
      duplicate_titles: duplicateTitles,
      orphan_wiki_documents: orphanWikiDocs,
      quarantine_items: quarantineItems,
    };
  }
}
