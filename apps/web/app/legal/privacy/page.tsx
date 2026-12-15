// /legal/privacy: Restro’s privacy notice for guests (#812, T31). Public and no database: the text
// is in `src/legal/`. Bulgarian by default, English with `?lang=en` (as the guest pages). The
// sign-in gate in proxy.ts leaves this path alone. Opened from a venue’s screens it carries
// `?venue=<public code>` (#1136): the page then starts with a line linking that venue’s own notice,
// whose address and name come from the venue’s published files (`venueNoticeOf`), never from the
// query, which only picks the files. The code is drawn back only when it led to a notice, in the
// language switch's link, so the other language keeps the line.
import type { Metadata } from 'next'

import { legalDocument, legalLangOf } from '@/legal/documents'
import { LegalPage } from '@/legal/legal-page'
import { venueNoticeOf } from '@/server/legal-venue-notice'

export async function generateMetadata({
  searchParams,
}: PageProps<'/legal/privacy'>): Promise<Metadata> {
  const lang = legalLangOf((await searchParams).lang)
  return { title: legalDocument('privacy', lang).title }
}

export default async function PrivacyPage({ searchParams }: PageProps<'/legal/privacy'>) {
  const params = await searchParams
  const venueNotice = await venueNoticeOf(params.venue)
  return (
    <LegalPage
      id="privacy"
      lang={legalLangOf(params.lang)}
      venueNotice={venueNotice}
      venue={venueNotice !== null && typeof params.venue === 'string' ? params.venue : null}
    />
  )
}
