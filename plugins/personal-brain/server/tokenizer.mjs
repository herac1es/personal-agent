const zhSegmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });

const HAN_RUN_RE = /\p{Script=Han}+/gu;
const ASCII_TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_./:-]*/g;

function emitCjkTokens(run, out) {
  const chars = Array.from(run);
  if (chars.length === 0) return;

  if (chars.length === 1) {
    out.push(chars[0]);
    return;
  }

  // Dictionary word segments from V8 ICU Segmenter
  for (const seg of zhSegmenter.segment(run)) {
    if (seg.isWordLike && seg.segment.length >= 2) {
      out.push(seg.segment);
    }
  }

  // Sliding bigrams guarantee recall for Chinese compounds & domain nouns
  // (e.g. "房贷月供评估" -> "房贷 贷月 月供 供评 评估") with zero native deps.
  for (let i = 0; i < chars.length - 1; i++) {
    out.push(chars[i] + chars[i + 1]);
  }
}

function emitAsciiTokens(token, out) {
  const lower = token.toLowerCase();
  out.push(lower);

  // Also index sub-parts split by punctuation so "git-crypt" matches both "git-crypt" and "crypt",
  // and "p99_latency" matches "p99" and "latency".
  const parts = lower.split(/[_\-./:]+/).filter((p) => p.length > 0);
  if (parts.length > 1) {
    for (const part of parts) {
      out.push(part);
    }
  }
}

/**
 * Convert raw text (Chinese, English, mixed code/identifiers) into a space-delimited
 * token stream suitable for SQLite FTS5 BM25 indexing.
 */
export function segmentForIndex(text) {
  if (!text || typeof text !== "string") return "";

  const tokens = [];

  for (const match of text.matchAll(ASCII_TOKEN_RE)) {
    emitAsciiTokens(match[0], tokens);
  }

  for (const match of text.matchAll(HAN_RUN_RE)) {
    emitCjkTokens(match[0], tokens);
  }

  return tokens.join(" ");
}

/**
 * Extract normalized query terms for search.
 * Preserves Chinese bigrams + segmented words + ASCII tokens (deduplicated).
 */
export function extractQueryTerms(query) {
  if (!query || typeof query !== "string") return [];

  const seen = new Set();
  const terms = [];
  const add = (t) => {
    if (!t || seen.has(t)) return;
    seen.add(t);
    terms.push(t);
  };

  for (const match of query.matchAll(ASCII_TOKEN_RE)) {
    const lower = match[0].toLowerCase();
    add(lower);
    const parts = lower.split(/[_\-./:]+/).filter((p) => p.length > 0);
    if (parts.length > 1) {
      for (const p of parts) add(p);
    }
  }

  for (const match of query.matchAll(HAN_RUN_RE)) {
    const run = match[0];
    const chars = Array.from(run);
    if (chars.length === 1) {
      add(chars[0]);
      continue;
    }
    for (const seg of zhSegmenter.segment(run)) {
      if (seg.isWordLike && seg.segment.length >= 2) {
        add(seg.segment);
      }
    }
    for (let i = 0; i < chars.length - 1; i++) {
      add(chars[i] + chars[i + 1]);
    }
  }

  return terms;
}

function escapeFtsTerm(term) {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * Build primary (strict AND when concise) and fallback (relaxed OR) FTS5 MATCH queries.
 */
export function buildFtsQueries(rawQuery) {
  const terms = extractQueryTerms(rawQuery);
  if (terms.length === 0) {
    return { terms: [], strictQuery: null, relaxedQuery: null };
  }

  const escaped = terms.map(escapeFtsTerm);
  const relaxedQuery = escaped.join(" OR ");
  // Attempt strict AND when query has <= 8 terms so 4-6 char Chinese compound phrases
  // receive the all_terms boost when matched verbatim, while long questions use relaxed OR + BM25.
  const strictQuery = escaped.length <= 8 ? escaped.join(" AND ") : null;

  return { terms, strictQuery, relaxedQuery };
}
