// /legal/privacy: Restro’s privacy notice for guests (#812, T31). Public, no database, no published
// file: the text is in `src/legal/`. Bulgarian by default, English with `?lang=en` (as the guest
// pages). The sign-in gate in proxy.ts leaves this path alone.
import type { Metadata } from 'next'

import { legalDocument, legalLangOf } from '@/legal/documents'
import { LegalPage } from '@/legal/legal-page'

export async function generateMetadata({
  searchParams,
}: PageProps<'/legal/privacy'>): Promise<Metadata> {
  const lang = legalLangOf((await searchParams).lang)
  return { title: legalDocument('privacy', lang).title }
}

export default async function PrivacyPage({ searchParams }: PageProps<'/legal/privacy'>) {
  return <LegalPage id="privacy" lang={legalLangOf((await searchParams).lang)} />
}
