// Where the guest screens that collect data or take a payment send a guest to read Restro’s own
// notice and terms (#812, T31): two public pages of the web app, Bulgarian by default and English
// with `?lang=en` (as the guest pages use `lang`). The privacy notice’s path may also carry the
// venue’s public code (`?venue=<code>`, #1136), so that page can link the venue’s own notice on its
// top line; that is all the paths ever carry: no table, token, `vn_` id or address. The page reads
// the venue’s notice from the venue’s published files, never from the path. The screens also link
// the venue’s own notice directly (`legal.privacyUrl`, `location.privacyUrl`); that address is
// never put into these paths.
import { isPublicId, type Locale } from '@restro/core'

/** The two documents. */
export type LegalNotice = 'privacy' | 'terms'

/**
 * The path of a notice in the guest’s language: `/legal/privacy`, or `/legal/terms?lang=en`. With
 * a venue’s public code, the privacy notice’s path names it (`/legal/privacy?venue=<code>`); the
 * terms never do, and anything that is not a public code is left out.
 */
export function legalNoticePath(
  notice: LegalNotice,
  locale: Locale,
  venue?: string | null,
): string {
  const query = new URLSearchParams()
  if (notice === 'privacy' && isPublicId(venue)) query.set('venue', venue)
  if (locale !== 'bg_BG') query.set('lang', 'en')
  const search = query.toString()
  return `/legal/${notice}${search === '' ? '' : `?${search}`}`
}

/**
 * The venue’s side of the legal links on the song and booking pages (#1136), as the host read it
 * from the venue’s published files: its public code, which Restro’s privacy notice link names, and
 * its own notice’s `https://` address, or null where it gave none (then no link is drawn).
 */
export interface VenueLegal {
  readonly venue: string
  readonly privacyUrl: string | null
}
