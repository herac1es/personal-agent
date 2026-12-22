# spider-man-theme

Marvel's *Spider-Man* inspired **Light-mode** UI theme plugin for Antigravity, providing the **Spider-Man** preset with a sunlit Manhattan alabaster palette, iconic crimson & cobalt controls, 18-token comic-ink Prism syntax highlighting, an animated pure-vector web-swinging Home wallpaper, and a flank-framed sunlit Manhattan canyon & descending Spider-Man Chat wallpaper paired with silk-web HUD column rails.

> Antigravity UI theme plugin only — Claude Code and Codex do not load `themes/`.

## Themes Included

| Preset Label | Mode | Theme ID | Visual Direction |
| :--- | :--- | :--- | :--- |
| **Spider-Man** | Light | `spider-man-light` | Sunlit Manhattan morning: bright low-glare alabaster surfaces (`#f4f6fa` / `#ffffff`), Spider-Suit crimson primary controls (`#c4232e`), Midtown cobalt code & link accents (`#194d96` / `#1a56ab`), 18-token editorial comic-ink Prism syntax highlighting, pure-vector animated swinging Spider-Man Manhattan Home SVG, and a flank-framed Chat wallpaper (left sunlit Empire State / NYC water tower skyline, pure center reading column, right descending Spider-Man over the Chrysler spire) with silk-web HUD column rails. |

The theme satisfies WCAG AA contrast (`>= 4.5:1`) across body copy, primary buttons, links, inline code, status badges, and syntax tokens. All wallpapers and icons are pure vector SVG (resolution-independent sharpness on 4K/5K/Retina displays) and respect `@media (prefers-reduced-motion: reduce)`.

## Local Installation (Antigravity)

Symlink the plugin directory into `~/.gemini/config/plugins/`:

```bash
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/spider-man-theme" ~/.gemini/config/plugins/spider-man-theme
```

Then open **Customizations → Spider-Man Theme → Themes**, click **Apply** on **Spider-Man**, or switch anytime under **Settings → Appearance → Preset** (pairs naturally with `dark-knight-theme` for Light/Day vs. Dark/Night switching).

## Extending This Plugin

Antigravity loads up to **32** theme JSONC files from `themes/<id>.json` per plugin. To add variant presets (for example, a warm sunset *Queens Golden Hour* or comic halftone *Spider-Verse* variant):

1. Add a new `themes/<variant-id>.json` with a distinct non-reserved `label`.
2. Place any referenced wallpapers under `assets/` (`.svg <= 512 KiB`, `.webp`/`.png`/`.jpg <= 4 MiB`).
3. Changes reload automatically in Antigravity without rebuilding.
