# dark-knight-theme

Christopher Nolan *Dark Knight Trilogy* inspired **Dark-mode** UI theme plugin for Antigravity, providing the **Dark Knight** preset with a cinema-grade nocturnal palette, Prism syntax highlighting, an animated pure-vector Home wallpaper, and subtle Bat-Bunker Chat HUD overlays.

> Antigravity UI theme plugin only — Claude Code and Codex do not load `themes/`.

## Themes Included

| Preset Label | Mode | Theme ID | Visual Direction |
| :--- | :--- | :--- | :--- |
| **Dark Knight** | Dark | `dark-knight-dark` | *The Dark Knight* 70mm IMAX night: rain-washed obsidian surfaces (`#0a0d12` / `#141a24`), matte utility-brass primary controls (`#d6a33c`), Applied Sciences sonar blue (`#79b8ec`) & ember-copper 18-token Prism syntax highlighting, 9-layer Mondo silkscreen pure-vector animated Home SVG (crouched Batman on roaring gothic gargoyle, Bat-Signal beam with beam-clipped sparkling rain, 3-plane skyline, subtle 70mm grain), and Applied Sciences sonar/HUD Chat overlays. |

The theme satisfies WCAG AA contrast (`>= 4.5:1`) across body copy, primary buttons, links, inline code, status badges, and syntax tokens. All wallpapers and icons are pure vector SVG (resolution-independent sharpness on 4K/5K/Retina displays) and respect `@media (prefers-reduced-motion: reduce)`.

## Local Installation (Antigravity)

Symlink the plugin directory into `~/.gemini/config/plugins/`:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/dark-knight-theme" ~/.gemini/config/plugins/dark-knight-theme
```

Then open **Customizations → Dark Knight Theme → Themes**, click **Apply** on **Dark Knight**, or switch anytime under **Settings → Appearance → Preset**.

## Extending This Plugin

Antigravity loads up to **32** theme JSONC files from `themes/<id>.json` per plugin. To add more trilogy variants (for example, a warm amber *Batman Begins* variant or a monochrome *Bunker Sonar* variant):

1. Add a new `themes/<variant-id>.json` with a distinct non-reserved `label`.
2. Place any referenced wallpapers under `assets/` (`.svg <= 512 KiB`, `.webp`/`.png`/`.jpg <= 4 MiB`; you can also swap in custom raster or SVG wallpapers anytime and Antigravity hot-reloads automatically).
3. Changes reload automatically in Antigravity without rebuilding.
