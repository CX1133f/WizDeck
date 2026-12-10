# WizDeck

**Feed it raw material — get a finished deck. Edit anything. Export is native PowerPoint.**

WizDeck is a front-end + back-end presentation engine:

- **Back end** (`server/`) holds model keys, summarizes material into an outline, writes the
  outline into a deck, and exports the deck to a **native** `.pptx`. The core is a set of
  framework-free pure modules — run it standalone or mount it into an existing back end.
- **Front end** (`slides/`) is the editor / presenter / speaker view, compiled into a plain
  static site hosted by the back end. Generated results land directly in the editor:
  table pages are real tables, chart pages are real charts.
- **Delivery format** remains a self-contained `.wizdeck.html`: double-click to open,
  works offline, sendable as an attachment. The file holds a plaintext JSON document —
  any assistant that can read and write files can edit it directly.

> 中文文档见 [README.md](README.md)。

---

## Product definition

**WizDeck is two halves:**

- **A PPT generator built around ppt-master** — material comes in, the model writes each
  page's layout, the engine swaps data pages for real tables / real charts, and the compiler
  produces a **native** `.pptx`.
- **An editor built around Bento** — open it and you get a canvas you can drag, edit and
  present from; export is native PowerPoint, not screenshots.

The two halves live together on **one document, one canvas, one workbench**: generation is
not "another thing on another page" — the generated deck lands right on the canvas you are
editing.

### Four zones

| Zone | Contents |
|---|---|
| **Top bar** | Logo, project name, undo/redo, editing tools, autosave, save & help |
| **Left AI panel** | One flow: material → outline (editable) → finished-deck brief |
| **Center** | Page thumbnails, the PPT canvas, page switching, present & zoom |
| **Right panel** | Page properties, layer manager, theme & palette, fonts, background |

### Creative flow

1. **New project** — enter a topic, upload Word / PDF / TXT / PPT material, or paste text.
2. **AI analysis & outline** — extract content, generate structure, titles and per-page content.
3. **Confirm the outline** — edit titles, edit content, add / delete / reorder pages.
4. **Generate & edit online** — the deck is written as a native `.pptx` first, then read back
   into the same workbench canvas.
5. **Present & export** — fullscreen presenting, project saving, and export to PowerPoint,
   PDF, single-file web page, or images.

---

## Quick start

```bash
# 1. install dependencies (once)
npm run install:app

# 2. build the web app + the single-file shell
npm run build
#   → slides/dist-web/                  front end (hosted by the back end)
#   → slides/dist-single/…wizdeck.html  single-file shell (export format)

# 3. start the server
npm start
#   → http://127.0.0.1:4177/
```

Open the page and click **Configure model**: enter base URL, model name and API key. Keys are
stored only in the server's `data/ai-settings.json`; the page keeps no copy. Environment
variables remain the deployment-side default:

```bash
export WIZDECK_AI_BASE_URL=https://api.openai.com/v1
export WIZDECK_AI_API_KEY=sk-...
export WIZDECK_AI_MODEL=gpt-4o-mini
```

For front-end development run `npm run dev` in a second terminal (Vite proxies `/api`
to the back end). For back-end development use `npm run dev:server` — the guard restarts
only after in-flight requests drain (planning runs can take minutes).

---

## How generation works

```
material ─▶ ① planning (ppt-master Strategist) ─▶ (human edits outline) ─▶ ② model writes each page ─▶ native .pptx ─▶ read back
              contract / narrative mode / roster      contract SVG + data slots     real tables/charts    editable deck
```

- **Stage 1** produces the upstream-syntax `design_spec.md` + `spec_lock.md`, validated by
  ppt-master's own schema and `project_manager.py validate`.
- **Stage 2** draws pages concurrently (default 3 at a time, `WIZDECK_DESIGN_CONCURRENCY`),
  each page receiving the same whole-deck anchors for consistency.
- **Thinking is off by default in both stages** (measured 3.9× / 27× faster, and pages stop
  being lost to timeouts); a fast-path failure automatically escalates to a "think deeper"
  retry. Per-request override: `thinking: "on" | "off" | "auto"`.
- **The per-page model can be a different vendor**: `WIZDECK_AI_DESIGN_MODEL` (name),
  `WIZDECK_AI_DESIGN_BASE_URL` (endpoint) and `WIZDECK_AI_DESIGN_API_KEY` (key) — each empty
  falls back to the main model's value. The web "Model settings" dialog exposes the same
  three fields; "Test connection" verifies both links separately.
- **Division of labor: the model decides layout, the engine guarantees nativeness.** Colors
  and font sizes are assigned by the host; data pages become real `<a:tbl>` / chart parts
  with embedded editable workbooks.
- **14 ppt-master style workspaces** participate from the outline stage onward; images
  (AI or web), icons (real filenames from the upstream libraries) and narration
  (mp3 + srt injected into the PPTX) all flow through the upstream chain.

## PPTX round-trip

1. `.pptx` → `POST /api/v1/imports/pptx` → editable document
2. edit on the canvas (tables, charts, shapes, text, **formulas** are editable elements)
3. document → `POST /api/v1/exports/pptx` → a new `.pptx`
   (native equations: `POST /api/v1/exports/pptx-native`, needs Python + python-pptx)

Command line:

```bash
node convert/cli.mjs deck.pptx --shell slides/dist-single/WizDeck.wizdeck.html -o deck.wizdeck.html
node convert/cli.mjs deck.wizdeck.html --to pptx -o deck.pptx
```

## Layout of the repository

```
server/        back end: zero-dependency HTTP + framework-free core (see server/README.md)
  core/        generation, summarization, planning (Strategist), PPTX read/write,
               high-fidelity compilation, deck store (pure modules)
  api/         HTTP adapter: validation and response shape only
  http/        routing, body parsing, responses, static hosting
  py/          the two Python entry points into ppt-master
slides/        front end (editor / presenter / speaker view / morph)
kernel/        shared runtime (save / autosave / CRDT / animation / charts / sanitizer / ZIP)
convert/       PPTX converter (read + write), zero-dependency TypeScript, shared by all
vendor/        vendored ppt-master (Python compiler, MIT)
scripts/       build scripts + 28 self-contained acceptance suites
docs/          upstream documentation archives
legacy/        retired previous-generation DOM editor (kept for reference)
```

## Configuration

The server contacts no external service unless you configure a model. Update channel,
language-pack channel, sync relay and site base are **build-time configuration, all off
by default**. Key environment variables (full table in [server/README.md](server/README.md)):

| Variable | Purpose |
|---|---|
| `WIZDECK_AI_BASE_URL` / `_API_KEY` / `_MODEL` | model upstream (OpenAI-compatible) |
| `WIZDECK_AI_DESIGN_MODEL` / `_DESIGN_BASE_URL` / `_DESIGN_API_KEY` | optional per-page model, possibly from another vendor |
| `WIZDECK_DESIGN_CONCURRENCY` | how many pages stage 2 draws at once (default 3) |
| `WIZDECK_AI_THINKING_OUTLINE` / `_THINKING_DESIGN` | `off` (default) / `on` / `auto` per stage |
| `WIZDECK_PYTHON` | interpreter for high-fidelity export (optional) |
| `WIZDECK_API_TOKEN` | require a Bearer token (server listens on localhost only by default) |
| `WIZDECK_DATA_DIR` | deck store directory (default `<repo>/data`) |

`GET /settings/ai` returns `keySet` only — **never a key**. Secrets live server-side.

## Testing

```bash
npm test        # all 28 suites (each starts its own server and fixtures)
```

Coverage includes: API contracts, single-file boot, brand tokens (116 value-by-value
assertions against the host design system), PPTX round-trip, formula import (OMML is not
silently downgraded to pictures), high-fidelity export, two-stage generation, real-click
UI flows, the ppt-master mainline, Strategist planning, concurrency, thinking switches,
workbench layout and text-edit gestures.

## Upstream & license

This project consists of three parts, **all MIT** — WizDeck follows the licenses of both
reference projects:

- **Bento** (MIT, © 2026 The Bento authors) — the base of `slides/`, `kernel/`,
  `convert/`, `scripts/`. Upstream copyright headers are preserved verbatim in every file.
- **ppt-master** (MIT, © 2025-2026 Hugo He) — the vendored Python compiler in `vendor/`.
- **WizDeck** (MIT) — our changes: branding, configurable endpoints, PPTX table/chart
  import, Windows build fixes, the front-end/back-end architecture and two-stage generation.

Full terms in `LICENSE`; third-party notices in `THIRD_PARTY_NOTICES.md`; a per-area map of
what changed upstream in `NOTICE-WIZDECK.md`.
