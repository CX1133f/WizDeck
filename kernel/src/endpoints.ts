// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// Copyright (c) 2026 WizDeck authors. MIT.
//
// WHERE THIS BUILD'S EXTERNAL SERVICES LIVE — and where they don't.
//
// A self-hosted WizDeck has no business asking somebody else's server for
// anything. The upstream app points at WizDeck for three things: the
// release manifest (self-update), the language-pack channel, and the
// collaboration relay; plus sync.example.com for the relay itself. Blindly
// rebranding those hostnames would produce a shell that asks a domain we do
// not control for our release manifest — the worst possible failure for a
// signed-update channel, because the answer would be *another publisher's*
// manifest, and the only thing standing between us and it is the signing key.
//
// So the endpoints are BUILD-TIME configuration, and the DEFAULT is OFF.
//
//   manifestUrl  '' → no release channel: "check for updates" reports the
//                   running version as current. The host application owns
//                   versioning; a deck embedded in a site must never pull a
//                   shell out from under the site.
//   packChannel  '' → no language-pack downloads (the built-in 8 catalogs
//                   still ship inside the file).
//   schemaUrl    '' → the generated schema carries no remote guide link.
//   syncHost     '' → the collaboration relay is unavailable; the share
//                   action refuses with a message instead of opening a
//                   socket to a room that cannot exist.
//   siteBase     '' → no public site to link to.
//
// Set them at build time (vite define, read from the environment):
//
//   WIZDECK_MANIFEST_URL=https://updates.example.com/wizdeck/manifest.json \
//   WIZDECK_SYNC_HOST=wss://sync.example.com \
//   npm run build:single
//
// An empty string is the only value that means "off" — a URL is used as
// given, and nothing here validates it. That is deliberate: the endpoints
// are the deployer's business, and the manifest's own signature check is
// what actually decides whether a release is ours.

export interface Endpoints {
  /** Release manifest (signed JSON). '' = no update channel. */
  manifestUrl: string
  /** Language-pack channel base. '' = packs ship in the file only. */
  packChannel: string
  /** Public schema URL used in the generated schema's description. '' = none. */
  schemaUrl: string
  /** Collaboration relay origin (wss://…). '' = relay unavailable. */
  syncHost: string
  /** Public site base for help links. '' = no links. */
  siteBase: string
}

const OFF: Endpoints = {
  manifestUrl: '',
  packChannel: '',
  schemaUrl: '',
  syncHost: '',
  siteBase: '',
}

/** Injected by vite's `define`. Undefined under plain node (test rigs). */
declare const __WIZDECK_ENDPOINTS__: string | undefined

function readEndpoints(): Endpoints {
  if (typeof __WIZDECK_ENDPOINTS__ === 'undefined' || !__WIZDECK_ENDPOINTS__) return OFF
  try {
    const raw = JSON.parse(__WIZDECK_ENDPOINTS__) as Partial<Record<keyof Endpoints, unknown>>
    const pick = (k: keyof Endpoints): string =>
      typeof raw[k] === 'string' ? (raw[k] as string) : ''
    return {
      manifestUrl: pick('manifestUrl'),
      packChannel: pick('packChannel'),
      schemaUrl: pick('schemaUrl'),
      syncHost: pick('syncHost'),
      siteBase: pick('siteBase'),
    }
  } catch {
    /* a malformed define must not take the app down — fall back to OFF */
    return OFF
  }
}

export const ENDPOINTS: Endpoints = readEndpoints()

/** Is a release channel configured at all? */
export const hasReleaseChannel = (): boolean => ENDPOINTS.manifestUrl !== ''

/** Is a collaboration relay configured? */
export const hasSyncRelay = (): boolean => ENDPOINTS.syncHost !== ''
