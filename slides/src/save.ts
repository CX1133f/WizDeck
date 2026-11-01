// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// Facade: self-save + wizdeck/enc encryption live in the shared kernel now
// (kernel/src/save.ts). This path stays alive so slides code keeps importing
// './save' unchanged — see docs/PLATFORM.md §9.
//
// It is also where slides shapes what it hands the kernel. The save entry
// point and serializers below are shadowed — a local export wins over
// `export *` — so every path that writes a .wizdeck.html from this app (⌘S
// write-back, the download fallback, the four export copies, and
// window.wizdeck.serialize())
// first drops the assets nothing refers to. The kernel never learns the slides
// document shape; it is handed a document with fewer bytes in it. See
// pruneUnusedAssets for why, and for the live document being untouched.
export * from '../../kernel/src/save.ts'

import {
  saveFile as kernelSaveFile,
  serializeAuto as kernelSerializeAuto,
  serializeFile as kernelSerializeFile,
} from '../../kernel/src/save.ts'
import type { WizDeckDoc } from './model'
import { pruneUnusedAssets } from './assets'
import { adoptBuiltinFonts } from './fonts'
import { stampSchema } from './schema'
import { isServerBacked, saveToServer } from './serverdoc'

function prepareForSave(doc: WizDeckDoc): WizDeckDoc {
  // …and the written JSON opens with its `$schema` pointer (schema.ts).
  return stampSchema(pruneUnusedAssets(adoptBuiltinFonts(doc)))
}

/** Encryption-aware serializer, with unreferenced assets pruned from the copy it writes. */
export function serializeAuto(doc: WizDeckDoc): Promise<string> {
  return kernelSerializeAuto(prepareForSave(doc))
}

/** Plain serializer (tooling, window.wizdeck.serialize), pruned the same way so
 *  a script sees the file a save would produce rather than a larger one. */
export function serializeFile(doc: WizDeckDoc): string {
  return kernelSerializeFile(prepareForSave(doc))
}

/**
 * Save. Two destinations, one command:
 *
 *   · a deck that came from the server (opened from the deck list, or just
 *     generated) is written BACK TO THE SERVER — ⌘S on a server-backed deck
 *     must not silently drop a file in Downloads while the server copy stays
 *     stale;
 *   · everything else keeps the kernel's behaviour: rewrite the open
 *     .wizdeck.html, or download a copy when the browser cannot write in place.
 *
 * "Save a copy…" (forcePicker) always means a file — that is what the item
 * says, and it is how you hand a deck to someone.
 *
 * If the server write fails, we fall through to the file path rather than
 * failing the save: the one thing ⌘S must never do is lose work.
 */
export async function saveFile(doc: WizDeckDoc, forcePicker = false) {
  if (!forcePicker && isServerBacked(doc) && (await saveToServer(doc, doc.title || ''))) {
    return 'saved' as const
  }
  return kernelSaveFile(prepareForSave(doc), forcePicker)
}
