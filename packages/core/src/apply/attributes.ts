// A venue's attributes (#1447): the writers behind the list in the Studio's Tags view, and the
// readers the Studio, apply() and the publisher use.
//
// Like the tags (`tags.ts`), the list is a side table and not part of the menu document, so these
// writers do not go through apply(). An item's text under an attribute is a field value, and
// that goes only through apply().
//
// Rules the writers keep:
// - every writer takes the tenant's document lock, so two uploads that make the same attribute at
//   once make one, and apply() never checks a key against a list that is changing;
// - every writer then asks `menu.attributes_edit` at that venue, before it reads an attribute;
// - a key never changes and no attribute is removed here: the values stored under it stay.

import { type AttributeRow, attributes, type DbPool, withTenant } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import type { Authority, Can } from '../access'
import {
  type Attribute,
  AttributeKeySchema,
  checkAttributeLabel,
  findAttributeByName,
  newAttributeKey,
} from '../attributes'
import { canonicalJson } from '../hash'
import { idSchema } from '../ids'
import { type VenueLanguages, venueLanguages } from '../languages'
import { type Locale, LocaleSchema, type LocalizedText } from '../locales'
import { namesPrice } from '../price-words'
import { sortKeyBetween } from '../sort-keys'
import { readAttributes, toAttribute } from './attribute-rows'
import type { ChangeTrace } from './change-trace'
import { lockTenantDocument } from './lock'
import { placeOf, requireAt } from './place-check'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** Why an attribute writer refused. Nothing is written when one is returned. */
export type AttributeWriteError =
  /** A key, position or name that is not shaped right. */
  | 'invalid_input'
  /** The tenant has no such venue. */
  | 'unknown_venue'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /** The venue has no such attribute (or a position names one it does not have). */
  | 'unknown_attribute'
  /** The name has no text in the venue's main language. */
  | 'default_language_missing'
  /** The name has text in a language that is not on the venue's list. */
  | 'language_not_enabled'
  /** Another attribute of the venue has this name, in some language. */
  | 'name_taken'
  /** A new one's name says it is a price: guests would see a second one (D220). */
  | 'price_name'

/** What an attribute writer answers. */
export type AttributeWriteResult =
  | { readonly ok: true; readonly attribute: Attribute }
  | { readonly ok: false; readonly error: AttributeWriteError; readonly reason: string }

/** What `findOrCreateAttribute` answers: `made` is false when the venue had one by that name. */
export type AttributeMadeResult =
  | { readonly ok: true; readonly attribute: Attribute; readonly made: boolean }
  | Extract<AttributeWriteResult, { ok: false }>

/** A new name in the languages that change; an empty one takes the name in that language away. */
const ChangedNamesSchema = z.partialRecord(LocaleSchema, z.string().trim())

const PositionSchema = z.union([z.literal('end'), z.strictObject({ before: AttributeKeySchema })])

type Refusal = Extract<AttributeWriteResult, { ok: false }>
const failure = (error: AttributeWriteError, reason: string): Refusal => ({
  ok: false,
  error,
  reason,
})
const unknownAttribute = (key: string) =>
  failure('unknown_attribute', `the venue has no attribute ${key}`)

// --- reading ------------------------------------------------------------------------------------

/** The attributes of the proof's venue, in order. */
export async function listAttributes(pool: DbPool, can: Can<'menu.see'>): Promise<Attribute[]> {
  const { tenantId, venueId } = placeOf(can, 'menu.see')
  return withTenant(pool, tenantId, (tx) => readAttributes(tx, venueId))
}

// --- writing ------------------------------------------------------------------------------------

/** Runs one writer under the document lock, once `menu.attributes_edit` is held at the venue. */
async function inVenue<R>(
  pool: DbPool,
  authority: Authority<'edit'>,
  venueId: string,
  run: (tx: WriteTx, languages: VenueLanguages, listed: readonly Attribute[]) => Promise<R>,
): Promise<R | Refusal> {
  if (!idSchema('vn').safeParse(venueId).success) {
    return failure('invalid_input', 'venueId must be a vn_ id')
  }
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
    await requireAt(tx, authority, 'menu.attributes_edit', venueId)
    return run(tx, venueLanguages(locked.venue), await readAttributes(tx, venueId))
  })
}

function checkedLabel(
  label: unknown,
  languages: VenueLanguages,
): { readonly ok: true; readonly label: LocalizedText } | Refusal {
  const checked = checkAttributeLabel(label, languages)
  if (checked.ok) return checked
  return failure(checked.problem === 'invalid' ? 'invalid_input' : checked.problem, checked.reason)
}

/** What `findOrCreateAttribute` takes. */
export interface CreateAttributeInput {
  readonly venueId: string
  /** The name per language; at least the venue's main language. */
  readonly label: unknown
  readonly guestsSee: boolean
}

/**
 * The venue's attribute by this name, in any language, or a new one at the end of the list. One it
 * finds stays as it is: its name and who sees it are not touched, so the caller compares
 * `guestsSee` before it puts anything under it. Reading and making are one step under the document
 * lock, so the same upload sent twice at once makes one.
 */
export async function findOrCreateAttribute(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: CreateAttributeInput,
  trace?: ChangeTrace,
): Promise<AttributeMadeResult> {
  return inVenue(pool, authority, input.venueId, async (tx, languages, listed) => {
    const checked = checkedLabel(input.label, languages)
    if (!checked.ok) return checked
    if (Object.values(checked.label).some(namesPrice)) {
      return failure('price_name', 'a price is no attribute')
    }
    const found = findAttributeByName(listed, checked.label)
    if (found !== undefined) return { ok: true, attribute: found, made: false } as const
    const [row] = await tx
      .insert(attributes)
      .values({
        key: newAttributeKey(),
        tenantId: authority.tenantId,
        venueId: input.venueId,
        label: checked.label,
        guestsSee: input.guestsSee,
        sortKey: sortKeyBetween(listed.at(-1)?.sortKey ?? null, null),
      })
      .returning()
    if (row === undefined) throw new Error('the new attribute was not returned')
    await trace?.(tx, { venueId: input.venueId, what: 'menus' })
    return { ok: true, attribute: toAttribute(row), made: true } as const
  })
}

/** Writes one attribute's row, and the trace of it. */
async function store(
  tx: WriteTx,
  attribute: Attribute,
  values: Partial<Pick<AttributeRow, 'label' | 'guestsSee' | 'sortKey'>>,
  trace: ChangeTrace | undefined,
): Promise<AttributeWriteResult> {
  const [row] = await tx
    .update(attributes)
    .set(values)
    .where(and(eq(attributes.venueId, attribute.venueId), eq(attributes.key, attribute.key)))
    .returning()
  await trace?.(tx, { venueId: attribute.venueId, what: 'menus' })
  return row ? { ok: true, attribute: toAttribute(row) } : unknownAttribute(attribute.key)
}

/** What `updateAttribute` takes: names and/or who sees it. */
export interface UpdateAttributeInput {
  readonly venueId: string
  readonly key: string
  /** Only the languages that change; an empty text takes the name in its language away. */
  readonly label?: unknown
  readonly guestsSee?: boolean | undefined
}

/**
 * An attribute's name with the changed languages written over the stored ones, so two people who
 * name it in two languages at once both keep their words. A name in a language taken off the
 * venue's list stays, for when it is listed again.
 */
function renamed(
  attribute: Attribute,
  changes: unknown,
  languages: VenueLanguages,
  listed: readonly Attribute[],
): ReturnType<typeof checkedLabel> {
  const asked = ChangedNamesSchema.safeParse(changes)
  if (!asked.success) return failure('invalid_input', z.prettifyError(asked.error))
  const isListed = ([locale]: [string, unknown]) => languages.listed.includes(locale as Locale)
  const stored = Object.entries(attribute.label)
  const next = Object.entries({ ...Object.fromEntries(stored.filter(isListed)), ...asked.data })
  const checked = checkedLabel(Object.fromEntries(next.filter(([, name]) => name)), languages)
  if (!checked.ok) return checked
  // Only a name that is new here: one two attributes already share stops no other change.
  const fresh = Object.entries(checked.label).filter(
    ([locale, name]) => attribute.label[locale as Locale] !== name,
  )
  const others = listed.filter(({ key }) => key !== attribute.key)
  const taken = findAttributeByName(others, Object.fromEntries(fresh))
  if (taken !== undefined) {
    return failure('name_taken', `${taken.key} of this venue already has that name`)
  }
  const unlisted = stored.filter((entry) => !isListed(entry))
  return { ok: true, label: { ...Object.fromEntries(unlisted), ...checked.label } }
}

/**
 * Renames or translates an attribute, and/or says who sees it. Saying what it already is changes
 * nothing. The name of another attribute is refused: a file's column finds its attribute by name.
 */
export async function updateAttribute(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: UpdateAttributeInput,
  trace?: ChangeTrace,
): Promise<AttributeWriteResult> {
  return inVenue(pool, authority, input.venueId, async (tx, languages, listed) => {
    const attribute = listed.find(({ key }) => key === input.key)
    if (attribute === undefined) return unknownAttribute(input.key)
    let label: LocalizedText = attribute.label
    if (input.label !== undefined) {
      const next = renamed(attribute, input.label, languages, listed)
      if (!next.ok) return next
      label = next.label
    }
    const guestsSee = input.guestsSee ?? attribute.guestsSee
    const same =
      guestsSee === attribute.guestsSee && canonicalJson(label) === canonicalJson(attribute.label)
    if (same) return { ok: true, attribute }
    return store(tx, attribute, { label: label as Record<string, string>, guestsSee }, trace)
  })
}

/** Moves an attribute to another place in the venue's order: the end, or just before another. */
export async function moveAttribute(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: { readonly venueId: string; readonly key: string; readonly position: unknown },
  trace?: ChangeTrace,
): Promise<AttributeWriteResult> {
  const position = PositionSchema.safeParse(input.position)
  if (!position.success) return failure('invalid_input', 'position is not valid')
  return inVenue(pool, authority, input.venueId, async (tx, _languages, listed) => {
    const attribute = listed.find(({ key }) => key === input.key)
    if (attribute === undefined) return unknownAttribute(input.key)
    const before = position.data === 'end' ? null : position.data.before
    if (before === attribute.key) return { ok: true, attribute }
    const others = listed.filter(({ key }) => key !== attribute.key)
    const at = before === null ? others.length : others.findIndex(({ key }) => key === before)
    if (at < 0) return unknownAttribute(before ?? '')
    const sortKey = sortKeyBetween(others[at - 1]?.sortKey ?? null, others[at]?.sortKey ?? null)
    return store(tx, attribute, { sortKey }, trace)
  })
}
