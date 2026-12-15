// The shape of Restro’s guest-facing legal documents (#812, T31): one object per document per
// language, a list of sections, each a heading with paragraphs or bullet lists. One server
// component draws any of them (`legal-page.tsx`); the text lives beside this file (`privacy.ts`,
// `terms.ts`). Nothing here reads a database or a published file.

/** The two languages of the guest pages (`?lang=en`, Bulgarian by default). */
export const LEGAL_LANGS = ['bg', 'en'] as const
export type LegalLang = (typeof LEGAL_LANGS)[number]

/** The documents. */
export const LEGAL_DOCUMENTS = ['privacy', 'terms'] as const
export type LegalDocumentId = (typeof LEGAL_DOCUMENTS)[number]

/** A paragraph, or a bullet list. A string may carry `{provider}`, filled when the page is drawn. */
export type LegalBlock =
  | { readonly kind: 'p'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }

export interface LegalSection {
  /** The anchor, the same in both languages. */
  readonly id: string
  readonly heading: string
  readonly blocks: readonly LegalBlock[]
  /**
   * True while the section still carries an open point: a `[MARTIN: …]` fact nobody has given, a
   * `[LAWYER: …]` interpretation or an `[UNKNOWN: …]` period. A section with a marker must say so,
   * and a section that says so must carry one (`documents.test.ts`).
   */
  readonly open?: true
}

export interface LegalDocument {
  readonly id: LegalDocumentId
  readonly lang: LegalLang
  readonly title: string
  /** Shown at the top with the date. */
  readonly version: string
  /** `YYYY-MM-DD`. */
  readonly date: string
  /** One short paragraph before the first section. */
  readonly intro: string
  readonly sections: readonly LegalSection[]
}

/** What the page puts around the text, per language. */
export interface LegalChrome {
  readonly versionLabel: string
  readonly dateLabel: string
  readonly draftNotice: string
  readonly contents: string
  readonly otherLanguage: { readonly label: string; readonly lang: LegalLang }
  readonly otherDocument: { readonly privacy: string; readonly terms: string }
  /** The privacy page's top line before the link to a venue's own notice (#1136). */
  readonly venueNotice: string
}
