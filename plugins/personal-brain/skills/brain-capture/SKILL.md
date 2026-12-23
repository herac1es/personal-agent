---
name: brain-capture
description: "Ingest articles, conversations, desensitized work takeaways, reading notes, or personal life records into the personal-brain vault via MCP tools while enforcing desensitization, OKF v0.3 frontmatter, and Compiled Truth + Timeline hygiene. Use when the user asks to save, record, archive, or distill knowledge into their personal brain."
---

# Personal Brain Capture & Ingestion Runbook

Use this workflow whenever recording new knowledge, life events, decisions, or desensitized engineering/work lessons into `personal-brain`.

## Step 1: Desensitization Pre-Check (Before Any Tool Call)

If the source comes from work (codebases, Feishu/Lark docs, chats, incident reviews):
1. Strip all internal hostnames/URLs, internal PSM/service identifiers, proprietary codenames, exact user counts/revenue metrics, colleague real names, tokens, and credentials.
2. Abstract lessons into reusable engineering/architectural/management principles.
3. Always strip universal security credentials (private keys, API keys, tokens, passwords, bank/card secrets, and resident ID numbers). For normal personal life, health, or medical materials, **retain complete factual data details** (dates, clinics/hospitals, reference ranges, lab panels, non-company metadata) in Markdown rather than over-redacting; only route ultra-sensitive raw credentials or user-designated private files to an encrypted `sealed` vault when mounted.

## Step 2: Route to the Right Layer

| Content type | Target MCP call | Destination |
| :--- | :--- | :--- |
| Daily conversation takeaways, quick notes, debugging lessons | `brain_capture(kind: "session")` | `episodic/sessions/YYYY/YYYY-MM-DD.md` |
| Personal diary, reflection, life moments | `brain_capture(kind: "journal")` | `episodic/journal/YYYY/YYYY-MM-DD.md` |
| Major technical or life decision with rationale & trade-offs | `brain_capture(kind: "decision")` | `episodic/decisions/YYYY-MM-DD-slug.md` |
| Unverified web clip or rough auto-extracted candidate | `brain_capture(kind: "quarantine")` | `quarantine/YYYY-MM-DD-slug.md` |
| Stable concept, entity, reading summary, career principle, or SOP | `brain_upsert` | `wiki/<domain>/<slug>.md` or `playbooks/<slug>.md` |

## Step 3: Search Before Upserting (Avoid Duplicates)

Before creating a new `wiki/` or `playbooks/` page:
1. Run `brain_search` with 1–2 concise queries to see if a page on this topic already exists.
2. If a matching page exists:
   - Call `brain_read(doc_id, section: "full")` to get its current content and `content_hash`.
   - Call `brain_upsert` with `expected_hash`, updated `compiled_truth`, and a concise dated `timeline_entry` describing what changed and why.
   - If the new view completely replaces an old strategy rather than refining it, consider creating a new page and marking the old page `status: "superseded"` with `superseded_by`.
3. If creating a brand-new page:
   - Provide valid OKF v0.3 frontmatter: `type`, `title`, `description` (concise L0 summary <= 1 sentence), `tags`, `status: "active"`, and `x-brain: { id, domain, valid_from }`.
   - Use `[[wikilinks]]` to connect existing related concepts (check titles via `brain_search` to avoid broken links).
   - Use absolute ISO dates (`YYYY-MM-DD`), never vague relative words like "yesterday" or "last week".

## Step 4: Handle Redaction Blocks Cleanly

If `brain_capture` or `brain_upsert` fails with `REDACTION_BLOCKED`:
- Inspect the returned `details.violations` (rule name + line number).
- Fix/redact the offending lines and retry. Never ask the user to disable `.brain/redaction.json` to bypass a real secret or internal domain.

## Step 5: Scoped Git Commit & Optional Remote PR

Avoid piling multiple unrelated edits into one dirty working tree:
1. After a structured `profile/`, `wiki/`, or `playbooks/` update (or an explicit standalone capture), call `brain_maintain(action: "git_commit", paths: [...], branch?: "brain/<slug>", message: "...")` so only the files touched by this task are committed together.
2. Optionally, when syncing to a remote repository (recommended with protected `main`), call `brain_maintain(action: "git_create_pr", branch: "brain/<slug>", title: "...", body: "...")` (which runs the outgoing Redaction Gate, pushes the topic branch, and opens an idempotent GitHub PR). Never attempt to push directly to `main`.
3. After a PR is merged on the remote, call `brain_maintain(action: "git_sync", cleanup_merged: true)` on a clean working tree to fast-forward `main` and reindex.
