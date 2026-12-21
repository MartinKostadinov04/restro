// One server component for any of Restro’s legal documents (#812): a title, its version and date,
// a short contents list and the sections, in the language the address asks for. It reads no
// database and no published file, and the payment provider’s name comes from the web app’s
// connectors (`realProviderLabels`), never typed here. Calm and readable on a phone: the app’s
// own Tailwind and type only. The privacy notice opened from a venue’s screens may start with one
// line linking that venue’s own notice (#1136): the page that draws it hands over what the
// venue’s published files say (`venueNotice`), never what the address asked for. The venue’s
// public code is handed over too only when it led to that notice, so the switch to the other
// language keeps the line.
import { realProviderLabels } from '@/connectors/providers'
import type { VenueNotice } from '@/guest/load'
import { fillProvider, isDraft, legalChrome, legalDate, legalDocument } from './documents'
import type { LegalDocumentId, LegalLang } from './types'

export function LegalPage({
  id,
  lang,
  venueNotice = null,
  venue = null,
}: {
  readonly id: LegalDocumentId
  readonly lang: LegalLang
  /** The venue’s own notice, as its published files give it; null for none. */
  readonly venueNotice?: VenueNotice | null
  /** The venue’s public code, only when it led to `venueNotice`; the language switch carries it. */
  readonly venue?: string | null
}) {
  const document = legalDocument(id, lang)
  const chrome = legalChrome(lang)
  const providers = realProviderLabels()
  const say = (text: string) => fillProvider(text, lang, providers)
  const otherId: LegalDocumentId = id === 'privacy' ? 'terms' : 'privacy'
  const other = chrome.otherLanguage
  // The privacy notice keeps the venue it was opened for; the terms never name one.
  const query = (to: LegalLang, doc: LegalDocumentId) => {
    const params = new URLSearchParams()
    if (doc === 'privacy' && venueNotice !== null && venue !== null) params.set('venue', venue)
    if (to === 'en') params.set('lang', 'en')
    const search = params.toString()
    return search === '' ? '' : `?${search}`
  }

  return (
    <div lang={lang} className="mx-auto w-full max-w-2xl px-5 py-8 sm:py-12">
      <nav
        aria-label={chrome.otherDocument[id]}
        className="mb-8 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-sm"
      >
        <a
          href={`/legal/${otherId}${query(lang, otherId)}`}
          className="text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          {chrome.otherDocument[otherId]}
        </a>
        <a
          href={`/legal/${id}${query(other.lang, id)}`}
          lang={other.lang}
          hrefLang={other.lang}
          className="text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          {other.label}
        </a>
      </nav>
      <main>
        {venueNotice === null ? null : (
          <p data-legal="venue-notice" className="mb-6 text-base">
            {chrome.venueNotice}{' '}
            <a
              href={venueNotice.url}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-4 hover:text-foreground"
            >
              {venueNotice.name}
            </a>
          </p>
        )}
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{document.title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {chrome.versionLabel} {document.version} · {chrome.dateLabel}{' '}
          {legalDate(document.date, lang)}
        </p>
        {isDraft(document) ? (
          <p
            role="note"
            data-legal="draft"
            className="mt-4 rounded-md border border-border bg-muted px-3 py-2 text-sm"
          >
            {chrome.draftNotice}
          </p>
        ) : null}
        <p className="mt-6 text-base leading-relaxed">{say(document.intro)}</p>
        <nav aria-label={chrome.contents} className="mt-6">
          <h2 className="text-sm font-semibold">{chrome.contents}</h2>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm">
            {document.sections.map((section) => (
              <li key={section.id}>
                <a
                  href={`#${section.id}`}
                  className="underline underline-offset-4 hover:text-foreground"
                >
                  {section.heading}
                </a>
              </li>
            ))}
          </ol>
        </nav>
        {document.sections.map((section) => (
          <section
            key={section.id}
            id={section.id}
            aria-labelledby={`${section.id}-heading`}
            className="mt-10 scroll-mt-6"
          >
            <h2 id={`${section.id}-heading`} className="text-lg font-semibold">
              {section.heading}
            </h2>
            <div className="mt-3 space-y-3 text-base leading-relaxed">
              {section.blocks.map((block, index) =>
                block.kind === 'p' ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a block has no id; the list is fixed text
                  <p key={index}>{say(block.text)}</p>
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a block has no id; the list is fixed text
                  <ul key={index} className="list-disc space-y-2 pl-5">
                    {block.items.map((item) => (
                      <li key={item}>{say(item)}</li>
                    ))}
                  </ul>
                ),
              )}
            </div>
          </section>
        ))}
      </main>
    </div>
  )
}
