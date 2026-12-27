// The one hint under a name (#1370), for the item panel and a section's names panel: what the
// name field means today, said in one sentence. Pure; the screen words it.
import type { Locale, LocalizedText } from '@restro/core'
import { fallbackChain, pickText } from '@restro/shell'

export interface NameFacts {
  /** What the field of this language holds now: our own name, or nothing. */
  readonly own: string
  /** The POS's name in this language; null where it writes none, or the venue is hand-made. */
  readonly till: string | null
  /** The POS has no guest name, so its name here is its own one (D75). */
  readonly nameFromTill: boolean
  /** The POS changed the name after ours was written, and no other name has been typed. */
  readonly changed: boolean
  /** What guests reading this language see; null when the name holds no text at all. */
  readonly guests: string | null
}

export type NameHint =
  | {
      readonly kind: 'changed' | 'emptyFromTill' | 'noGuestName' | 'tillName'
      readonly till: string
    }
  | { readonly kind: 'guestsSee'; readonly text: string }

/** The first that applies, or nothing to say. */
export function nameHint({ own, till, nameFromTill, changed, guests }: NameFacts): NameHint | null {
  const empty = own.trim() === ''
  if (till !== null) {
    if (changed) return { kind: 'changed', till }
    if (empty) return { kind: nameFromTill ? 'noGuestName' : 'emptyFromTill', till }
    return own === till ? null : { kind: 'tillName', till }
  }
  return empty && guests !== null ? { kind: 'guestsSee', text: guests } : null
}

/** The name guests reading `locale` see: ours over the POS's in each language, then R3. */
export function namedForGuests(
  locale: Locale,
  main: Locale,
  languages: readonly Locale[],
  own: LocalizedText,
  till: LocalizedText,
): string | null {
  const shown: LocalizedText = { ...till }
  for (const [language, text] of Object.entries(own) as [Locale, string][]) {
    if (text.trim() !== '') shown[language] = text
  }
  return pickText(shown, fallbackChain(locale, main, languages))?.text ?? null
}
