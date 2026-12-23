---
name: brain-recall
description: "Recall and query the user's personal knowledge base (personal-brain) via progressive MCP reading before answering questions involving the user's background, preferences, past decisions, health or medical exam records, life history, reading notes, or desensitized engineering lessons. Use automatically whenever personal context or historical records may inform the answer, or when the user explicitly asks to search, look up, review, or cite their personal brain."
---

# Personal Brain Recall & Progressive Reading Runbook

Use this workflow whenever a request depends on the user's personal background, long-term preferences, health/life records, past decisions, reading notes, or stored engineering lessons—always recall from `personal-brain` before assuming or guessing.

## Step 1: Load Hot Profile (`brain_bootstrap`)

1. Start with `brain_bootstrap()` to load bounded `profile/*` context (`identity`, `preferences`, `active-focus`) and mounted vault status.
   - Skip `brain_bootstrap` only when you already loaded it in this conversation or already have the exact `doc_id` / `path` to read.
2. **Sealed vault boundary**: Never pass `include_sealed: true` or `vaults: ["sealed"]` unless the user explicitly asks to query an encrypted `sealed` vault.

## Step 2: Run Targeted L0/L1 Search (`brain_search`)

1. Run 1–2 focused queries with `brain_search` using both natural-language keywords and likely abbreviations/synonyms (for example, Chinese + English medical markers or technical terms such as `同型半胱氨酸 Hcy MTHFR`).
2. Narrow large result sets with optional filters when helpful:
   - `domains` (e.g., `["life", "tech", "career", "readings"]`)
   - `types` (e.g., `["Concept", "Decision", "Playbook", "Note"]`)
   - `time_from` / `time_to` (`YYYY-MM-DD`)
   - `status: ["active", "superseded"]` (or `["*"]`) when the user asks about historical evolution or superseded decisions.
3. Inspect the compact L0/L1 hits (`title`, `description`, heading path, exact line range, snippet, `abs_path`) before opening full documents.

## Step 3: Progressive L2 Read (`brain_read`)

1. Read only the relevant candidate documents—do not dump unrelated files into context.
2. Prefer `brain_read(doc_id, section: "compiled_truth")` first to get the current synthesized state cleanly.
3. Fetch `section: "timeline"`, `section: "full"`, or a targeted `start_line` / `end_line` range only when you need chronological records, exact historical figures, or verbatim details.

## Step 4: Follow Links & Cite Grounded Sources (`brain_graph`)

1. When cross-note relationships matter (e.g., linking an exam abnormality to a genetic panel, or a past decision to its supporting playbook/sources), call `brain_graph(doc_id, depth: 1, direction: "both")` (up to `depth: 2`) to discover connected notes deterministically at zero LLM cost, then `brain_read` any relevant neighbors.
2. In your final response:
   - Ground personal facts strictly in what was read; clearly separate stored vault records from general/external knowledge or inference.
   - Cite every referenced note using its `abs_path` as a clickable `file://` link (include `#Lstart-Lend` when referencing specific lines).

## Read-Only Boundary

`brain-recall` is strictly read-only. If the user also asks to record new information, update existing pages, or fix lint/consolidation issues discovered during recall, switch to the `brain-capture` or `brain-dream` skill and perform all writes strictly via MCP (`brain_capture`, `brain_upsert`, `brain_maintain`)—never edit vault Markdown directly with raw filesystem tools.
