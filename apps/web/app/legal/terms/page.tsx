// /legal/terms: Restro’s terms for guests (#812, T31). Public, no database, no published file: the
// text is in `src/legal/`. Bulgarian by default, English with `?lang=en`. The sign-in gate in
// proxy.ts leaves this path alone.
import type { Metadata } from 'next'

import { legalDocument, legalLangOf } from '@/legal/documents'
import { LegalPage } from '@/legal/legal-page'

export async function generateMetadata({
  searchParams,
}: PageProps<'/legal/terms'>): Promise<Metadata> {
  const lang = legalLangOf((await searchParams).lang)
  return { title: legalDocument('terms', lang).title }
}

export default async function TermsPage({ searchParams }: PageProps<'/legal/terms'>) {
  return <LegalPage id="terms" lang={legalLangOf((await searchParams).lang)} />
}
