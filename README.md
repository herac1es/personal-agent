# personal-agent

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](./LICENSE)

Personal Antigravity / Claude Code / Codex plugins and agent customizations.

## Plugins

| Plugin | Antigravity | Claude Code | Codex | Description |
| :--- | :---: | :---: | :---: | :--- |
| [`plugins/codex-subagent`](./plugins/codex-subagent/README.md) | Yes | Yes | Blocked (anti-recursion) | Local OpenAI Codex collaborator plugin communicating over `codex app-server --listen stdio://` via a zero-dependency Node.js MCP bridge with fail-closed recursion guards. |
| [`plugins/personal-brain`](./plugins/personal-brain/README.md) | Yes | Yes | Yes | 100% local, zero-cloud personal super-agent knowledge base plugin (OKF v0.3 Markdown + Git SSOT, built-in Vault scaffold template & upgrader, disposable SQLite CJK FTS5 index, deterministic wikilink graph, fail-closed redaction gate, 7 MCP tools, and Dream Cycle skills). |
| [`plugins/dark-knight-theme`](./plugins/dark-knight-theme/README.md) | Yes | No (Antigravity UI only) | No (Antigravity UI only) | Christopher Nolan *Dark Knight Trilogy* inspired Dark-mode UI theme plugin with rain-washed Gotham nocturnal palette, Prism syntax highlighting, animated pure-vector Home wallpaper, and Bat-Bunker Chat HUD overlays. |
| [`plugins/spider-man-theme`](./plugins/spider-man-theme/README.md) | Yes | No (Antigravity UI only) | No (Antigravity UI only) | Marvel's *Spider-Man* inspired Light-mode UI theme plugin with sunlit Manhattan alabaster palette, crimson & cobalt controls, editorial comic-ink Prism syntax highlighting, animated pure-vector swinging Home wallpaper, and silk-web Chat HUD overlays. |

## Build Your Own Personal Brain (Zero-to-One)

Hand this repository directly to an Agent (Antigravity / Claude Code / Codex) and ask it to bootstrap a brand-new private knowledge Vault for you—no pre-existing vault repo is required:

```bash
# Scaffold a complete private Vault (OKF dirs, AGENTS.md, README.md, thin bootstrap.sh,
# starter profile/*, git init -b main, pre-commit redaction hook, SQLite index)
# and install the personal-brain plugin into detected local hosts:
./plugins/personal-brain/scripts/bootstrap.sh --vault-dir ~/personal-brain --test
```

Then restart or open a new Agent session so the `personal_brain` MCP tools activate, and let the Agent initialize your `profile/` via a brief 3–5 question onboarding conversation (optionally attaching your own private Git remote later). See [`plugins/personal-brain/README.md`](./plugins/personal-brain/README.md) for template upgrades (`cli.mjs upgrade`), sealed encrypted vaults, and multi-host details.

## Local Installation (Antigravity)

Symlink plugin directories into `~/.gemini/config/plugins/` so edits in this repository take effect directly:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/codex-subagent" ~/.gemini/config/plugins/codex-subagent
ln -sfn "$(pwd)/plugins/personal-brain" ~/.gemini/config/plugins/personal-brain
ln -sfn "$(pwd)/plugins/dark-knight-theme" ~/.gemini/config/plugins/dark-knight-theme
ln -sfn "$(pwd)/plugins/spider-man-theme" ~/.gemini/config/plugins/spider-man-theme
```

> Keep `codex-subagent` strictly out of `~/.codex/` so native Codex sessions never discover or invoke it.

## Local Installation (Claude Code)

This repository is a Claude Code plugin marketplace (`.claude-plugin/marketplace.json`):

```bash
claude plugin marketplace add "$(pwd)"
claude plugin install codex-subagent@personal-agent --scope user
claude plugin install personal-brain@personal-agent --scope user
```

After editing plugin files, run `claude plugin marketplace update personal-agent` and restart the session.

## Local Installation (Codex)

This repository is also a Codex plugin marketplace (`.agents/plugins/marketplace.json`, exposing `personal-brain` only; `codex-subagent` is intentionally excluded by recursion guards):

```bash
codex plugin marketplace add "$(pwd)"
codex plugin add personal-brain@personal-agent
```

After editing plugin files, re-install or upgrade the marketplace snapshot and restart the Codex session.

## License

This repository is licensed under the [MIT + NO CLAUDE License (`MITNC-1.0`)](./LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.0`), based on [the-shop/mitnc](https://github.com/the-shop/mitnc).
