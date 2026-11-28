// The one cross-origin grant on our origin (#281): the font files `next/font` serves under
// `/_next/static/media/`. The provider's card form draws inside the provider's own frame, and a
// browser fetches a web font cross-origin only when the file answers with `Access-Control-Allow-Origin`,
// so the venue's font reaches the card form only with it. The files are the six public fonts of
// `fonts.ts` (open licences, no guest or venue data); no credentials, no methods beyond what a font
// GET needs, and no other media file under that folder. next.config.ts `headers()` reads this; it is
// apart from the config so a test can read it without loading it.

import type { HeaderRule } from './guest/headers'

/** The font files of `next/font` (`.woff2`) under its media folder; any other file there is left alone. */
export const FONT_FILE_SOURCE = '/_next/static/media/:file(.+\\.woff2)'

/** The font files' CORS rule. */
export function fontHeaders(): HeaderRule[] {
  return [
    { source: FONT_FILE_SOURCE, headers: [{ key: 'Access-Control-Allow-Origin', value: '*' }] },
  ]
}
