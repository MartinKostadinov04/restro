// The links to Restro's own privacy notice and terms (#812, T31), drawn at the foot of the song
// page and the booking page, where a guest gives a name, an email or a card, with the venue's own
// notice beside them whenever the venue has one (#1136). Restro's are the host's own public pages,
// opened in another tab so a payment or a form in progress stays where it is; the privacy notice's
// path names the venue by its public code (`legalNoticePath`), so that page can link the venue's
// notice too. The venue's notice is its own `https://` address, never put into Restro's paths.

import { type Locale, legalNoticePath, stringsFor, type VenueLegal } from '@restro/shell'

export function LegalLinks({
  locale,
  legal,
}: {
  readonly locale: Locale
  /** The venue's public code and notice, as the host read them; absent in a preview. */
  readonly legal?: VenueLegal | undefined
}) {
  const words = stringsFor(locale).legal
  const venuePrivacy = legal?.privacyUrl ?? null
  return (
    <>
      <a
        href={legalNoticePath('privacy', locale, legal?.venue)}
        target="_blank"
        rel="noopener noreferrer"
        data-slot="legal.privacy"
      >
        {words.privacy}
      </a>
      {' · '}
      <a
        href={legalNoticePath('terms', locale)}
        target="_blank"
        rel="noopener noreferrer"
        data-slot="legal.terms"
      >
        {words.terms}
      </a>
      {venuePrivacy === null ? null : (
        <>
          {' · '}
          <a
            href={venuePrivacy}
            target="_blank"
            rel="noopener noreferrer"
            data-slot="legal.venue-privacy"
          >
            {words.venuePrivacy}
          </a>
        </>
      )}
    </>
  )
}
