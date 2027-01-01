// Attributes (#1447): what a venue says about its items beyond the fields every venue has
// ("Region", "Supplier"). The words here are the pure part, shared by the writers
// (apply/attributes.ts), the Studio, the publisher and the guest page; no I/O.
//
// An attribute is a field of the venue's own: `venueTemplate` adds one to the item fields for each,
// so the resolver, the snapshot and the item panel treat its value like any other text of ours.
// Its key is made at random and never changes. The name is in `label` only, so nothing that
// carries a key says what the attribute is called.

import { z } from 'zod'

import type { FieldDefinition } from './field-definition'
import type { VenueId } from './ids'
import type { VenueLanguages } from './languages'
import type { LocalizedText } from './locales'
import { checkTagLabel, MAX_TAG_NAME_LENGTH, type TagLabelCheck, tagLanguagesOf } from './tags'
import type { Template } from './template'
import { VENUE_MENU_TEMPLATE } from './templates/venue-menu'

/** An attribute's name is as short as a tag's: it stands beside its value. */
export const MAX_ATTRIBUTE_NAME_LENGTH = MAX_TAG_NAME_LENGTH

/** The longest value of an attribute, in one language. */
export const MAX_ATTRIBUTE_VALUE_LENGTH = 200

const KEY_PATTERN = /^attr_[0-9a-z]{24}$/
/** An attribute's key in a published file: its place in the venue's order, then its own part. */
const PUBLISHED_KEY_PATTERN = /^attr_([0-9]{4})_([0-9a-z]{24})$/

/** The field key an attribute's values are stored under. */
export type AttributeKey = `attr_${string}`

/** True for the key of some venue's attribute; which venue's, only its table says. */
export function isAttributeKey(key: unknown): key is AttributeKey {
  return typeof key === 'string' && KEY_PATTERN.test(key)
}

/** Zod schema accepting only an attribute's key. */
export const AttributeKeySchema = z.custom<AttributeKey>(isAttributeKey, {
  message: 'expected the key of an attribute',
})

/** A new key: 120 random bits, in the lower case a field key takes. */
export function newAttributeKey(): AttributeKey {
  let value = 0n
  for (const byte of crypto.getRandomValues(new Uint8Array(15)))
    value = (value << 8n) | BigInt(byte)
  return `attr_${value.toString(36).padStart(24, '0')}`
}

/** A venue's attribute, as the Studio and the publisher read it. */
export interface Attribute {
  readonly key: AttributeKey
  readonly venueId: VenueId
  readonly label: LocalizedText
  /** False: only staff see it, and neither its name nor a value is ever published. */
  readonly guestsSee: boolean
  /** Position among the venue's attributes: a fractional key, compared by byte order. */
  readonly sortKey: string
}

/** Checks an attribute's name against the venue's languages, by the same rule as a tag's name. */
export function checkAttributeLabel(
  label: unknown,
  languages: Pick<VenueLanguages, 'main' | 'listed'>,
): TagLabelCheck {
  return checkTagLabel(label, tagLanguagesOf(languages))
}

/** A name as it is compared: the case and the spacing don't make another attribute. */
const comparable = (name: string) => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * The attribute that has one of the given names, in any language: a file's column called "Region"
 * is the attribute a Bulgarian venue calls "Регион" in Bulgarian and "Region" in English. The first
 * in the venue's order when several have it.
 */
export function findAttributeByName<A extends Pick<Attribute, 'label'>>(
  attributes: readonly A[],
  names: LocalizedText | string,
): A | undefined {
  const asked = typeof names === 'string' ? [names] : Object.values(names)
  const wanted = new Set(asked.flatMap((name) => (name?.trim() ? [comparable(name)] : [])))
  return attributes.find((attribute) =>
    Object.values(attribute.label).some((name) => name && wanted.has(comparable(name))),
  )
}

/** The item field an attribute is: a text with languages that only the venue writes. */
export function attributeField(
  attribute: Pick<Attribute, 'key' | 'label' | 'guestsSee'>,
): FieldDefinition {
  return {
    key: attribute.key,
    type: 'localized_text',
    label: attribute.label,
    required: false,
    localizable: true,
    constraints: { max_length: MAX_ATTRIBUTE_VALUE_LENGTH },
    owner: 'builder',
    overridable: 'never',
    combinator: 'builder_first',
    visibility: attribute.guestsSee ? 'public' : 'internal',
    critical: false,
    stalePolicy: 'review',
  }
}

/**
 * The template of one venue: the fields every venue has and, after them, its own attributes in the
 * order given. A value under any other attribute's key is then a field the template lacks.
 */
export function venueTemplate(
  attributes: readonly Pick<Attribute, 'key' | 'label' | 'guestsSee'>[],
): Template {
  const item = VENUE_MENU_TEMPLATE.nodeTypes.item
  if (attributes.length === 0 || item === undefined) return VENUE_MENU_TEMPLATE
  return {
    ...VENUE_MENU_TEMPLATE,
    nodeTypes: {
      ...VENUE_MENU_TEMPLATE.nodeTypes,
      item: { ...item, fields: [...item.fields, ...attributes.map(attributeField)] },
    },
  }
}

/** The key an attribute has in a published file; the file's keys sort in the venue's order. */
export function publishedAttributeKey(key: AttributeKey, place: number): string {
  return `attr_${String(place).padStart(4, '0')}_${key.slice('attr_'.length)}`
}

/** True for a field of a published file that is a venue's attribute. */
export function isPublishedAttribute(key: string): boolean {
  return PUBLISHED_KEY_PATTERN.test(key)
}

/** A published field's key without its place, so that an attribute moved is still the same one. */
export function withoutPlace(key: string): string {
  const match = PUBLISHED_KEY_PATTERN.exec(key)
  return match === null ? key : `attr_${match[2]}`
}
