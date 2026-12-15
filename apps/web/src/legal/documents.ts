// Restro’s guest-facing legal documents (#812): which one a language and an id name, what a page
// puts around it, and the checks the open points rely on. The text is in `privacy.ts` and `terms.ts`.
import { PRIVACY_BG, PRIVACY_EN } from './privacy'
import { TERMS_BG, TERMS_EN } from './terms'
import {
  LEGAL_LANGS,
  type LegalChrome,
  type LegalDocument,
  type LegalDocumentId,
  type LegalLang,
} from './types'

const DOCUMENTS: { readonly [D in LegalDocumentId]: { readonly [L in LegalLang]: LegalDocument } } =
  {
    privacy: { bg: PRIVACY_BG, en: PRIVACY_EN },
    terms: { bg: TERMS_BG, en: TERMS_EN },
  }

/** The document in a language. */
export function legalDocument(id: LegalDocumentId, lang: LegalLang): LegalDocument {
  return DOCUMENTS[id][lang]
}

/** The language an address asks for: `?lang=en` is English, anything else Bulgarian (as the guest pages). */
export function legalLangOf(param: string | readonly string[] | undefined): LegalLang {
  const value = Array.isArray(param) ? param[0] : param
  return value === 'en' ? 'en' : 'bg'
}

/** The open points marked in a text: `[MARTIN: …]` a fact nobody gave, `[LAWYER: …]`, `[UNKNOWN: …]`. */
export const OPEN_POINT = /\[(MARTIN|LAWYER|UNKNOWN)\b[^\]]*\]/g

/** Every text a document holds, in reading order: its intro, headings, paragraphs and bullets. */
export function textsOf(document: LegalDocument): readonly string[] {
  return [
    document.title,
    document.intro,
    ...document.sections.flatMap((section) => [
      section.heading,
      ...section.blocks.flatMap((block) => (block.kind === 'p' ? [block.text] : block.items)),
    ]),
  ]
}

/** The open points one section carries, as written. */
export function openPointsOf(section: LegalDocument['sections'][number]): readonly string[] {
  return section.blocks
    .flatMap((block) => (block.kind === 'p' ? [block.text] : block.items))
    .flatMap((text) => text.match(OPEN_POINT) ?? [])
}

/** True while any section carries an open point: the page then says it is a draft. */
export function isDraft(document: LegalDocument): boolean {
  return document.sections.some((section) => section.open === true)
}

/** The provider’s name in a text. Without one the text says "the payment provider". */
export function fillProvider(text: string, lang: LegalLang, providers: readonly string[]): string {
  const generic = lang === 'bg' ? 'доставчикът на плащания' : 'the payment provider'
  return text.replaceAll('{provider}', providers.length === 0 ? generic : providers.join(' / '))
}

const CHROME: { readonly [L in LegalLang]: LegalChrome } = {
  bg: {
    versionLabel: 'Версия',
    dateLabel: 'Дата',
    draftNotice:
      'Проект. Местата в [скоби] са отворени въпроси, които още не са затворени, и тази страница още не е окончателна.',
    contents: 'Съдържание',
    otherLanguage: { label: 'English', lang: 'en' },
    otherDocument: { privacy: 'Политика за поверителност', terms: 'Общи условия' },
    venueNotice: 'Собствено уведомление на заведението:',
  },
  en: {
    versionLabel: 'Version',
    dateLabel: 'Date',
    draftNotice:
      'Draft. The places in [brackets] are open points not yet closed, and this page is not final.',
    contents: 'Contents',
    otherLanguage: { label: 'Български', lang: 'bg' },
    otherDocument: { privacy: 'Privacy notice', terms: 'Terms for guests' },
    venueNotice: 'This venue’s own notice:',
  },
}

export function legalChrome(lang: LegalLang): LegalChrome {
  return CHROME[lang]
}

/** `2026-12-11` as the language writes a date. */
export function legalDate(date: string, lang: LegalLang): string {
  const [year, month, day] = date.split('-')
  if (year === undefined || month === undefined || day === undefined) return date
  if (lang === 'bg') return `${day}.${month}.${year}`
  const months = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ]
  return `${Number(day)} ${months[Number(month) - 1] ?? month} ${year}`
}

export { LEGAL_LANGS }
