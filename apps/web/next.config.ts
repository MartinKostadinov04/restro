import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import type { NextConfig } from 'next'

import { fontHeaders } from './src/font-headers'
import { frameHeaders } from './src/frame-headers'
import { CARD_FORM_POLICY_KEY, guestContentSecurityPolicy, guestHeaders } from './src/guest/headers'

// Next.js reads .env files from this folder only, but the repo keeps one `.env.local` at its root
// (docs/guides/local-development.md, "Running it locally"). Load it too. Values already in the environment win, and so
// does a `.env.local` in this folder; nothing is committed (`.env*` is git-ignored).
const rootEnvFile = fileURLToPath(new URL('../../.env.local', import.meta.url))
if (existsSync(rootEnvFile)) process.loadEnvFile(rootEnvFile)

// next-intl without i18n routing: the admin's language is a cookie (src/i18n/request.ts).
// next-intl's `createNextIntlPlugin` would do exactly this alias for us, but it also loads
// `@swc/core` and `@parcel/watcher` (for its message extractor, which we do not use), and on
// some Windows machines `@swc/core`'s native binding refuses to load. So the one thing the
// plugin does for us, pointing `next-intl/config` at our request config, is done here.
const requestConfig = './src/i18n/request.ts'

/** The paths that carry a guest link's token (#579): the page and its endpoint. */
export const GUEST_LINK_PATHS = [/^\/book\/[^/?]+\/[^/?]+\/[^/?]/, /^\/api\/booking\/link\//]

/** The card form's policy (src/guest/headers.ts), made once when the image is built. */
const cardFormPolicy = guestContentSecurityPolicy()

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // No referrer from the guest's pages: the table code is in their address (src/guest/headers.ts).
  // No other site frames the admin (src/frame-headers.ts, DA-O8).
  // The development server prints each request's path; a guest's own booking link carries its
  // token in the path (#579), so those paths are never printed. (`next start` logs no requests.)
  logging: { incomingRequests: { ignore: GUEST_LINK_PATHS } },
  // Font files get a CORS header (#281): the card form's frame fetches the venue's font from here.
  // The booking page's one policy merges the card form's with its framing rule (#582): the proxy
  // reads the card form's from here, as it cannot read the connectors' folders where it runs.
  headers: async () => [...guestHeaders(), ...frameHeaders(cardFormPolicy), ...fontHeaders()],
  env: { [CARD_FORM_POLICY_KEY]: cardFormPolicy },
  // Workspace packages export TypeScript source (see docs/guides/local-development.md, "Workspace packages"),
  // so Next has to compile them. @restro/barsy is deliberately absent: the web app
  // never imports it (CLAUDE.md, import boundaries).
  transpilePackages: [
    '@restro/assets',
    '@restro/core',
    '@restro/db',
    '@restro/editorial-market',
    '@restro/shell',
  ],
  turbopack: {
    resolveAlias: { 'next-intl/config': requestConfig },
  },
  webpack(config) {
    config.resolve.alias['next-intl/config'] = path.resolve(
      fileURLToPath(new URL('.', import.meta.url)),
      requestConfig,
    )
    return config
  },
}

export default nextConfig
