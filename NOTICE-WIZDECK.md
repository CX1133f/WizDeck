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

**Unmodified.** It is the high-fidelity compiler behind the bridge's
`/compile-svg` and `/decompile-pptx` endpoints.

## WizDeck's own work

Copyright (c) 2026 WizDeck authors, MIT.

Everything listed in the table above, plus:

* `bridge/serve.mjs` — the `/pptx-import` and `/pptx-export` endpoints, and the
  bridge's health report for the TypeScript converter.
* `bridge/lib/convert.mjs` — bundles the TypeScript converter with esbuild so
  Node can load it (its import graph uses extensionless relative imports, which
  the bundler resolves and Node's ESM loader does not).
* `slides/src/pptxbridge.ts` — the shell's side of the local bridge.
* `scripts/lib/bridge.mjs` — the bridge's lifecycle for the rigs: probe first,
  start it if it is not there, stop it afterwards. A test that assumes a
  running bridge fails with "cannot connect" and hides the real cause.
* `scripts/test-shell-boot.mjs` · `scripts/test-bridge-pptx.mjs` ·
  `scripts/test-formula-import.mjs` · `scripts/test-hifidelity-export.mjs` —
  the acceptance rigs for this project's own claims.
* `scripts/lib/fixture-pptx.mjs` — a minimal .pptx with a real Office Math
  equation, built from scratch, so the formula claim is proved against a file
  this project made rather than against somebody else's.
