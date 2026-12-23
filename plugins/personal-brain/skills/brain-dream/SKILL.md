---
name: brain-dream
description: "Run a Dream Cycle maintenance pass on personal-brain: inspect lint findings, consolidate episodic session logs and quarantine candidates into structured wiki pages, normalize relative dates, detect contradictions, trim hot profile lines, and create a reviewable Git commit. Use when the user asks to organize, consolidate, lint, or run a dream cycle on their personal brain."
---

# Personal Brain Dream Cycle Runbook

The Dream Cycle prevents memory rot by periodically distilling raw captures (`episodic/`, `quarantine/`) into clean, structured `wiki/` and `playbooks/` pages, with every change auditable via Git diff.

## Step 1: Audit Current State

1. Call `brain_bootstrap` to inspect current `profile/*` content and line counts.
2. Call `brain_maintain(action: "lint")` to collect:
   - `broken_links`: unresolved `[[wikilinks]]` or `relations`
   - `stale_documents`: active docs past `stale_after`
   - `duplicate_titles`: overlapping concept pages
   - `orphan_wiki_documents`: wiki pages with zero incoming/outgoing links
   - `quarantine_items`: unverified captures awaiting promotion or dismissal
   - `profile_budget`: verify total lines stay `<= 200`

## Step 2: Review Recent Episodic & Quarantine Inputs

1. Search or list recent `episodic/sessions/` and `quarantine/` entries (`brain_search` with `status: ["active", "draft"]` and `domains: ["episodic/sessions", "quarantine"]`).
2. Read relevant entries with `brain_read`.
3. Separate findings into:
   - **Safe, factual consolidations**: clear tech lessons, confirmed preferences, new timeline evidence for existing wiki pages.
   - **High-impact conflicts or personal core-principle changes**: do **not** silently overwrite; summarize the conflict clearly and ask the user for confirmation.

## Step 3: Present Consolidation Plan Before Major Rewrites

When promoting multiple `quarantine/` items, merging duplicate wiki pages, retiring old pages (`status: "superseded"`), or trimming `profile/*`:
- Present a concise preview table of proposed changes (target path, action, summary of diff) and confirm with the user unless they explicitly asked for autonomous execution.

## Step 4: Apply Updates Safely via MCP

For every approved update:
1. Call `brain_read` first to obtain the latest `content_hash`.
2. Call `brain_upsert` with `expected_hash`:
   - Rewrite `compiled_truth` to reflect the latest unified state.
   - Add a dated `timeline_entry` citing the source episodic/quarantine path.
   - Convert any relative time references ("yesterday", "last month") into absolute ISO dates (`YYYY-MM-DD`).
   - Add `[[wikilinks]]` to connect orphan pages or fix broken link targets.
3. If recurring successful workflows appear across sessions, draft a reusable `playbooks/<slug>.md` (`type: "Playbook"`).
4. Refresh `profile/active-focus.md` if needed while keeping total `profile/*` lines `<= 200`.

## Step 5: Verify, Snapshot in Git & Optional PR

1. Re-run `brain_maintain(action: "lint")` and `brain_maintain(action: "git_status")` to verify link integrity, profile budget, and exact changed files.
2. Call `brain_maintain(action: "git_commit", paths: [...], branch: "brain/dream-YYYY-MM-DD", message: "chore(dream): consolidate YYYY-MM-DD ...")` so the user can review everything with `git_diff` / `git_log` or safely undo via `brain_maintain(action: "git_revert", commit_sha: "...")`.
3. If the user wants remote sync against a protected `main` branch, call `brain_maintain(action: "git_create_pr", title: "chore(dream): consolidate YYYY-MM-DD", body: "...")`.
4. Report concisely: what was consolidated, remaining lint items, commit/PR links, and any conflicts awaiting user input.
