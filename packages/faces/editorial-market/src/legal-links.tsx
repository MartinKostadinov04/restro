// The two links to Restro's own privacy notice and terms (#812, T31), drawn at the foot of the song
// page and the booking page, where a guest gives a name, an email or a card. They are the host's own
// public pages, opened in another tab so a payment or a form in progress stays where it is. The
// paths carry only the language (`legalNoticePath`); the venue's notice is a different link.

import { type Locale, legalNoticePath, stringsFor } from '@restro/shell'

export function LegalLinks({ locale }: { readonly locale: Locale }) {
  const words = stringsFor(locale).legal
  return (
    <>
      <a
        href={legalNoticePath('privacy', locale)}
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
    </>
  )
}
