// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
//
// THE BRIDGE'S ENTRY INTO THE CONVERTER.
//
// The converter is TypeScript whose import graph uses extensionless relative
// imports ('./model', './untrusted') — that is fine for the bundler and wrong
// for Node's ESM loader, which needs the extension. Rather than rewrite that
// graph, the bridge bundles this entry with esbuild (the same move
// convert/cli.mjs makes) and imports the result.
//
// Two directions, and they are deliberately the WHOLE public surface here:
//   · convertPptx  — .pptx bytes  → the document model (an editable deck)
//   · bentoToPptx — a document    → .pptx bytes
//
// Both are the dependency-free TypeScript path: no Python, no external
// service. The optional high-fidelity path (the vendored ppt-master
// compiler) is a separate concern, reached through the bridge's existing
// SVG endpoints.

export { convertPptx } from './pptx.ts'
export { wizdeckToPptx, docToPptx } from './export.ts'
export { foldReport } from './report.ts'
/* The single-file splice, exposed so the server can write a `.wizdeck.html`
   export without re-implementing the block contract (and its escaping) in
   JavaScript. Same function the CLI's import path uses, so both directions
   agree on what a document block looks like. */
export { spliceIntoShell, extractDoc } from './deliver.ts'
/* Compact authoring documents (what the generator produces) must be expanded
   before they can be written to .pptx — the writer refuses them on purpose.
   `expandDoc` is the same expansion the app does on load, and it is pure, so a
   server can run it without a DOM. Heights are the layout's or provisional;
   the app re-measures when it opens the deck. */
export { expandDoc } from '../../slides/src/compact.ts'
export type { FidelityReport } from './report.ts'
export type { ExportResult } from './export.ts'
