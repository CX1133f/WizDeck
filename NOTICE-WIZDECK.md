# NOTICE-WIZDECK

This file records what **WizDeck** changed in the upstream code it carries, so
the provenance of every line is answerable. The upstream copyright notices are
**preserved verbatim** in every source file (MIT requires it); this file is
the map of the differences, not a substitute for them.

## Upstream: Bento (MIT, © 2026 The Bento authors)

Carried in: `slides/` · `kernel/` · `convert/` · `scripts/`

Upstream project: <https://github.com/nyblnet/bento>

### What changed

| Area | Change | Why |
|---|---|---|
| **Brand** | `bento/slides` → `wizdeck/slides`; `bento-doc` → `wizdeck-doc`; `application/bento+json` → `application/wizdeck+json`; `.bento.html` → `.wizdeck.html`; `Bento_Slides.bento.html` → `WizDeck.wizdeck.html`; package `bento-slides` → `wizdeck-slides` | The product is called WizDeck. Applied by `scripts/rebrand-wizdeck.mjs`, which is idempotent and **protects the upstream copyright line** (a blind replace would have rewritten upstream's attribution as ours). |
| **Global API** | `window.bento` → `window.wizdeck`, with `window.bento` kept as an alias to the **same object** | Agent scripts written against the old name keep working; the alternative is every script breaking on day one. |
| **Endpoints** | New `kernel/src/endpoints.ts`; the update manifest, pack channel, schema URL, sync relay and site base became **build-time configuration, all off by default** | Upstream hard-codes `bento.page`. Rebranding only the hostname would make WizDeck ask a domain we do not control for a **signed** release manifest — the signing key would be the only thing standing between us and it. Infrastructure is the deployer's business. |
| **Relay guard** | `mintCollab()` returns `null` instead of throwing when no relay is configured; `startSharing` / `rotateKeys` refuse with a sentence | Credentials are minted in the background at document creation, so a throw there surfaced as an unhandled rejection on **every boot**. The refusal belongs to the action the user asked for. |
| **CSP** | `hostPolicy()` builds `connect-src` from the configured endpoints only (empty → `connect-src 'none'`) | A CSP that allowed a relay we do not use is a hole with no upside. |
| **PPTX import** | New `convert/src/table.ts` and `convert/src/chart.ts`: an `a:tbl` becomes a real table element, a `c:chart` becomes a real chart element | Upstream dropped both with an honest "not yet" placeholder. A deck is often *about* a table or a chart, and the whole point of the import is that the data becomes **editable**. Merged cells are flattened (the table format has one cell per column) and reported. |
| **PPTX import (formulas)** | New `convert/src/omml.ts`: an Office Math tree (`m:oMath`) becomes LaTeX, and the `mc:Choice` that carries an equation beats its `mc:Fallback` picture | An equation stored the PowerPoint way is an `mc:AlternateContent` whose Choice holds the editable equation and whose Fallback holds a picture of it. Resolving mc the safe way (always Fallback) turns every equation into a picture, silently. Only a Choice that actually carries a formula wins; every other AlternateContent keeps its Fallback. The LaTeX lands in the text element and is typeset by slides' own maths engine, so the formula is editable in the deck. |
| **High-fidelity export** | New `slides/src/svgexport.ts`: the model → ppt-master **contract SVG** (flat primitives + semantic table/chart/formula groups with JSON payloads); new `window.wizdeck.exportSvgs()`; new "Export high-fidelity PowerPoint…" menu entry | Upstream's zero-dependency writer cannot emit a native equation, and says so in its report. This is the second road: the deck is measured in the browser (where the words actually fell), written as contract SVG, and compiled by ppt-master — native equations, custGeom paths, editable tables. |
| **Build** | `scripts/build-shell.mjs`; `slides/package.json` scripts; esbuild's JS API instead of spawning `node_modules/.bin/esbuild` | Upstream's `npm run build:single` used `SINGLEFILE=1 vite` and `mv` — POSIX-only. On Windows the build failed with `'SINGLEFILE' is not recognized`, and `spawnSync` of the bare `esbuild` shim failed with `ENOENT`. |

### What did NOT change

* The document model, the renderer, the animation engine, the CRDT, the
  sanitizer, the save/autosave machinery — all upstream code, unmodified.
* `docs/upstream-bento/` — the upstream documentation, **not rewritten**. It is
  the source of "why it is like this".

## Upstream: PPT Master (MIT, © 2025-2026 Hugo He)

Carried in: `vendor/ppt-master-main/`

Upstream project: <https://github.com/hugohe3/ppt-master>

**Unmodified** (v6.8.0, upstream tag `v6.8.0` / `5e8856b`).

It is not just the compiler behind two endpoints: the server now drives
**upstream's own commands and reads upstream's own files** across the whole
generation chain.

| Host code | Upstream it drives or reads |
|---|---|
| `server/core/pm-project.mjs` | `project_manager.py init / scaffold-spec / scaffold-lock / validate / page-context`, `svg_quality_checker.py --stage page / --stage final`, `total_md_split.py`, `finalize_svg.py`, `icon_sync.py`, `svg_to_pptx.py`, `image_gen.py --manifest`, `image_search.py`, `notes_to_audio.py` |
| `server/core/executor-role.mjs` | `references/executor-base.md`, `shared-standards-core.md`, `semantic-svg.md`, `modes/<mode>.md`, `visual-styles/<id>.md`, `executor-table.md`, `executor-chart.md` — read verbatim into the per-page prompt |
| `server/core/styles.mjs` | `templates/styles/*/templates/design_spec.md` + `styles_index.json` (14 style workspaces) |
| `server/core/brands.mjs` | `templates/brands/*/templates/design_spec.md` + `brands_index.json` (21 brand workspaces) |
| `server/core/images.mjs` | `design_spec.md §VIII` / `spec_lock.md §images` syntax, `image_prompts.json` manifest, `image_sources.json` attribution |
| `server/core/narration.mjs` | `notes_to_audio.py` contract, `ppt-master.narration.v1` manifest, `--recorded-narration` export |
| `server/core/spec-schema.mjs` | `templates/schemas/design_spec.schema.json`, `spec_lock.schema.json` |
| `server/core/icon-catalog.mjs` | `templates/icons/*` |
| `server/py/compile_svg.py`, `server/py/decompile_pptx.py` | `svg_to_pptx.pptx_package.builder`, `pptx_to_svg` |

What the host adds on top is the **orchestration**: it turns upstream's
"agent runs the Skill" flow into a service pipeline (material → plan →
per-page contract SVG → upstream compile → editable document), keeps the
authoritative content in the human-editable outline, and owns the visual
anchors (palette, type scale, brand identity) that upstream expects a
Strategist to have already decided.

## WizDeck's own work

Copyright (c) 2026 WizDeck authors, MIT.

Everything listed in the table above, plus:

* `server/` — the back end, which replaced the local bridge in 1.1 **without
  changing what the converter does**. It is layered so it can be embedded:
  `server/core/` is framework-free (no HTTP imports at all), `server/api/` is the
  HTTP adapter, `server/http/` is a zero-dependency router/body/respond/static
  layer. `createApp()` returns a plain `(req, res)` handler, so an Express or
  Connect host mounts it as-is, and a host that wants no HTTP at all imports
  `server/core/*` directly. See `server/README.md`.
* `server/core/build-deck.mjs` — the generation vocabulary and deck builder,
  moved from `bridge/lib/generate.mjs` unchanged in behaviour: layout vocabulary,
  data-page frames scaled to the deck size, and the composition thresholds that
  demote a table/chart/stats page that cannot carry its content.
* `server/core/summarize.mjs` + `server/core/pipeline.mjs` — the two-stage
  generation (material → summary + editable outline → deck). New in 1.1.
  *(1.2.1: the host's own "summary + ten-page outline" stage was retired — the
  first stage is now ppt-master's Strategist, and `pipeline.outline()` was
  removed with it. `summarize.mjs` stays for the table/chart parsers.)*
* `server/core/ai.mjs` — the OpenAI-compatible client, the endpoint allow-list
  (https, plus loopback http), error classification, and key scrubbing, moved
  from the bridge and given an injectable-provider seam so a host can supply its
  own model gateway instead.
* `server/core/pptx.mjs` — bundles the TypeScript converter with esbuild so Node
  can load it (its import graph uses extensionless relative imports, which the
  bundler resolves and Node's ESM loader does not).
* `server/core/store.mjs` — the deck repository interface plus the file-backed
  and in-memory implementations. A host swaps in its own database by
  implementing five methods.
* `slides/src/api.ts` — the front end's side of the API (same-origin, no key, no
  bridge URL to discover).
* `slides/src/serverdoc.ts` — which server deck this document is, and the
  debounced write-back. Kept OUT of the document: a deck id inside a
  `.wizdeck.html` would be a lie as soon as the file is copied elsewhere.
* `slides/src/editor/aicreate.ts` — the AI-creation panel (material → outline →
  deck) that lives in the workbench's left rail.
* `scripts/lib/server.mjs` · `scripts/lib/fake-ai.mjs` · `scripts/lib/cdp.mjs` —
  the rigs' lifecycle: start a real server on an ephemeral port with a temp data
  directory, start a fake model upstream, drive headless Chrome over CDP. Each
  rig owns its dependencies; none assumes something is already running.
* `scripts/test-server-api.mjs` · `scripts/test-server-pptx.mjs` ·
  `scripts/test-shell-boot.mjs` · `scripts/test-formula-import.mjs` ·
  `scripts/test-hifidelity-export.mjs` · `scripts/test-generate.mjs` ·
  `scripts/test-generate-ui.mjs` — the acceptance rigs for this project's own
  claims.
* `scripts/lib/fixture-pptx.mjs` — a minimal .pptx with a real Office Math
  equation, built from scratch, so the formula claim is proved against a file
  this project made rather than against somebody else's.

### Palette alignment with TeacherWiz (1.1)

The chrome's colour tokens, the font stack and the default table style were
retuned to **TeacherWiz's own design tokens** (`TeacherWiz/frontend/src/styles/
tokens.css`), because a deck generated here is shown inside that product: two
brand blues one step apart is visible on the same screen.

Touched upstream files:

| File | Change |
|---|---|
| `slides/src/styles.css` | token block carries the whole TeacherWiz scale (`--brand-050/100/300`, `--warm-050/-deep`, `--success`, `--danger`, `--aurora`, `--glass`); `--ink-2` moved to the host's `--text-2`; the app font stack is the host's `--font-sans` |
| `slides/src/brand.ts` | `BRAND` gains `accent050/accent100/accent300`, so the light-blue ramp has one source |
| `slides/src/model.ts` | `FONT_STACK` is the host's Chinese-first stack; `DEFAULT_TABLE_STYLE` is the host's table look (`--brand-050` header, `--brand-700` text) instead of a dark slate header |
| `slides/src/styles.css` (start screen) | the dark studio panel became the host's glass-on-aurora language; every colour is now a token, so the dark theme flips automatically |
| `server/core/build-deck.mjs` | the three generation presets are the host's palette (`brand` / `aurora` / `night`) instead of the previous ink/dusk/paper set |

`scripts/test-brand.mjs` pins the values: it re-states the host's tokens as
expectations and fails if either side drifts (116 checks, including the
contrast of every foreground on every preset's ground).

### Removed in 1.1

`bridge/` (serve.mjs + lib) and `slides/src/pptxbridge.ts` are gone. Their
capabilities did not disappear — every endpoint moved to `server/api/`, the
generation logic to `server/core/`, and the front end's client to
`slides/src/api.ts`. Anything still pointing at `/compile-svg`, `/pptx-import`
or `/generate` on port 4177 is now served by the back end under `/api/v1/`.
