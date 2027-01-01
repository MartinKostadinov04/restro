// A venue's translations of the headings of options its POS sends (#1447): the reader the Studio
// and the publisher use, and the one writer. What a heading is, and where a translation shows, is
// in ../option-headings.ts.
//
// Like the tags and the attributes, a side table and not part of the menu document. The writer:
// - takes the tenant's document lock, so a sync never changes the words while they are looked up;
// - asks what renaming such a group by hand asks: `menu.item_options` for the venue's main
//   language and `menu.item_translate` for another, before it reads a heading;
// - writes only for words a group of a menu in use has from the POS now;
// - never deletes the row: a translation taken away leaves the label without that language.

import { type DbPool, menus, optionHeadings, type ReadTx, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, asc, eq, isNull } from 'drizzle-orm'

import type { Authority, Can } from '../access'
import { mergeDocumentParts } from '../document/merge'
import { canonicalJson } from '../hash'
import { idSchema } from '../ids'
import { venueLanguages } from '../languages'
import type { Locale, LocalizedText } from '../locales'
import {
  HeadingTextsSchema,
  HeadingWordsSchema,
  type OptionHeading,
  posHeadings,
} from '../option-headings'
import type { ChangeTrace } from './change-trace'
import { readMenuDocument } from './load-document'
import { lockTenantDocument } from './lock'
import { placeOf, requireAt } from './place-check'
import { readUnplacedItems } from './unplaced'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why a heading was not translated. Nothing is written when one is returned. */
export type HeadingWriteError =
  /** Words, a language or a text that is not shaped right. */
  | 'invalid_input'
  /** The tenant has no such venue. */
  | 'unknown_venue'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /** No group of the venue's menus has this heading from the POS (now). */
  | 'unknown_heading'
  /** A text in a language that is not on the venue's list. */
  | 'language_not_enabled'

export type HeadingWriteResult =
  | { readonly ok: true; readonly heading: OptionHeading }
  | { readonly ok: false; readonly error: HeadingWriteError; readonly reason: string }

const failure = (
  error: HeadingWriteError,
  reason: string,
): Extract<HeadingWriteResult, { ok: false }> => ({ ok: false, error, reason })

/** A venue's translated headings, inside a transaction of the caller's. */
export async function readOptionHeadings(tx: ReadTx, venueId: string): Promise<OptionHeading[]> {
  const rows = await tx
    .select({ words: optionHeadings.words, label: optionHeadings.label })
    .from(optionHeadings)
    .where(eq(optionHeadings.venueId, venueId))
    .orderBy(asc(optionHeadings.words))
  return rows.map(({ words, label }) => ({ words, label: label as LocalizedText }))
}

/** The translated headings of the proof's venue. */
export async function listOptionHeadings(
  pool: DbPool,
  can: Can<'menu.see'>,
): Promise<OptionHeading[]> {
  const { tenantId, venueId } = placeOf(can, 'menu.see')
  return withTenant(pool, tenantId, (tx) => readOptionHeadings(tx, venueId))
}

/** True if a group in one of the venue's menus in use has these words from the POS. */
async function isHeadingOf(tx: ReadTx, venueId: string, words: string): Promise<boolean> {
  const inUse = await tx
    .select({ id: menus.id })
    .from(menus)
    .where(and(eq(menus.venueId, venueId), isNull(menus.deletedAt)))
  for (const { id } of inUse) {
    // With the items that sit in no section yet, as the Studio lists them.
    const doc = mergeDocumentParts(await readMenuDocument(tx, id), await readUnplacedItems(tx, id))
    const headings = posHeadings(doc).values()
    if ([...headings].some((heading) => heading.words === words)) return true
  }
  return false
}

/** What `translateHeading` takes. */
export interface TranslateHeadingInput {
  readonly venueId: string
  /** The heading as the POS writes it. */
  readonly words: string
  /** The languages that change, each with its text; an empty one takes the translation away. */
  readonly texts: unknown
}

/**
 * Translates one heading of the POS in the languages named, for every item that has it. Saying
 * what it already says changes nothing.
 */
export async function translateHeading(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: TranslateHeadingInput,
  trace?: ChangeTrace,
): Promise<HeadingWriteResult> {
  const { venueId } = input
  if (!idSchema('vn').safeParse(venueId).success) {
    return failure('invalid_input', 'venueId must be a vn_ id')
  }
  const words = HeadingWordsSchema.safeParse(input.words)
  if (!words.success) return failure('invalid_input', 'words are not a heading')
  const texts = HeadingTextsSchema.safeParse(input.texts)
  if (!texts.success) return failure('invalid_input', 'texts are not a text per language')
  const { tenantId } = authority
  return withTenantWrite(pool, tenantId, async (tx) => {
    await lockTenantDocument(tx, tenantId)
    const locked = await lockLiveVenue(tx, venueId)
    if (locked.refused !== null) {
      return failure(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'unknown_venue',
        venueRefusalText(venueId, locked.refused),
      )
    }
    const { main, listed } = venueLanguages(locked.venue)
    const named = Object.keys(texts.data) as Locale[]
    if (named.includes(main)) await requireAt(tx, authority, 'menu.item_options', venueId)
    if (named.some((locale) => locale !== main)) {
      await requireAt(tx, authority, 'menu.item_translate', venueId)
    }
    const unlisted = named.find((locale) => !listed.includes(locale))
    if (unlisted !== undefined) {
      return failure('language_not_enabled', `the venue has no language ${unlisted}`)
    }
    if (!(await isHeadingOf(tx, venueId, words.data))) {
      return failure('unknown_heading', 'no group of the venue has this heading from the POS')
    }
    const key = and(eq(optionHeadings.venueId, venueId), eq(optionHeadings.words, words.data))
    const [stored] = await tx
      .select({ label: optionHeadings.label })
      .from(optionHeadings)
      .where(key)
    const before = (stored?.label ?? {}) as LocalizedText
    const label = Object.fromEntries(
      Object.entries({ ...before, ...texts.data }).filter(([, text]) => text !== ''),
    ) as LocalizedText
    const heading = { words: words.data, label }
    if (canonicalJson(label) === canonicalJson(before)) return { ok: true, heading } as const
    const value = label as Record<string, string>
    await tx
      .insert(optionHeadings)
      .values({ tenantId, venueId, words: words.data, label: value })
      .onConflictDoUpdate({
        target: [optionHeadings.venueId, optionHeadings.words],
        set: { label: value },
      })
    await trace?.(tx, { venueId, what: 'menus' })
    return { ok: true, heading } as const
  })
}
