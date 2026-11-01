import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

/**
 * Where this build's external services live. ALL OFF by default.
 *
 * A self-hosted WizDeck must not reach out to somebody else's release
 * channel or collaboration relay. The upstream app hard-codes WizDeck for
 * both; rebranding the hostname would only produce a shell that asks a domain
 * we do not control for a SIGNED manifest — the only thing that would keep
 * that from being accepted is the signing key, which is exactly the kind of
 * thing to configure rather than assume. See kernel/src/endpoints.ts.
 *
 * Each variable is a URL; empty means "off". The build does not validate
 * them — the deployer owns these.
 */
const endpoints = {
  manifestUrl: process.env.WIZDECK_MANIFEST_URL || '',
  packChannel: process.env.WIZDECK_PACK_CHANNEL || '',
  schemaUrl: process.env.WIZDECK_SCHEMA_URL || '',
  syncHost: process.env.WIZDECK_SYNC_HOST || '',
  siteBase: process.env.WIZDECK_SITE_BASE || '',
}

// base './' so builds open from file:// or any static host.
// SINGLEFILE=1 → everything (JS, CSS, assets) inlined into one HTML file:
// that file IS the WizDeck document format.
export default defineConfig({
  base: './',
  // The app version baked into every shipped shell — what update checks
  // compare against the release manifest. Single source: package.json.
  // __WIZDECK_TEST_SEAL__: the sealed TEST document's key handoff (kernel save.ts
  // capturePristine). false, and so dead-code-eliminated, unless WIZDECK_TEST_SEAL=1
  // (npm run build:sealtest, which writes dist-sealtest/, never dist-single/).
  // shell-gate.mjs refuses any release shell that still carries it.
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __WIZDECK_TEST_SEAL__: JSON.stringify(process.env.WIZDECK_TEST_SEAL === '1'),
    __WIZDECK_ENDPOINTS__: JSON.stringify(JSON.stringify(endpoints)),
  },
  plugins: [...(process.env.SINGLEFILE ? [viteSingleFile()] : [])],
  // Dev-only: allow serving ../kernel (shared TS-source kernel) — without a
  // workspace root, vite's fs allow-list stops at the app dir. Build output
  // is unaffected (rollup has no such restriction).
  server: { fs: { allow: ['..'] } },
  build: {
    // Keep asset inlining aggressive; a WizDeck file must have zero external requests.
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 4096,
  },
})
