// Where the guest screens that collect data or take a payment send a guest to read Restro’s own
// notice and terms (#812, T31): two public pages of the web app, Bulgarian by default and English
// with `?lang=en` (as the guest pages use `lang`). The paths carry nothing but the language: no
// venue, table, token or address. The venue’s own privacy notice is a different link
// (`legal.privacyUrl`, `location.privacyUrl`) and is never put into these.
import type { Locale } from '@restro/core'

/** The two documents. */
export type LegalNotice = 'privacy' | 'terms'

/** The path of a notice in the guest’s language: `/legal/privacy`, or `/legal/terms?lang=en`. */
export function legalNoticePath(notice: LegalNotice, locale: Locale): string {
  return `/legal/${notice}${locale === 'bg_BG' ? '' : '?lang=en'}`
}
