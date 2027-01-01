// Which permission each kind of change to a menu asks (the permissions plan, §4): the one place
// that says so. `check.ts` works out where it is asked and hands it to the person's authority.
//
// Pure, and it answers from the old value and the new one, never from the name of the operation: a
// name and its translations are one write, and hide, delete and bring back are one operation.
// Anything it doesn't know answers `null`, which nobody holds: a new field or node type is refused
// until it has a line here, and `needs.test.ts` goes through every one there is.

import type { OrgKey, Purpose, VenueKey } from '../access'
import { isAttributeKey } from '../attributes'
import type { Layer } from '../change-set'
import { fillKindOf, isFilled } from '../fill-kinds'
import type { Locale } from '../locales'
import type { NodeStatus, NodeType } from '../node-types'

/** One thing a change set did. */
export type MenuChange =
  | { readonly kind: 'add'; readonly nodeType: NodeType }
  | {
      readonly kind: 'status'
      readonly nodeType: NodeType
      readonly before: NodeStatus
      readonly after: NodeStatus
    }
  /** An item put into a section, taken out of it or given another place in it. */
  | { readonly kind: 'place'; readonly isNew: boolean }
  /** A section, a choice or an option moved. */
  | { readonly kind: 'move'; readonly nodeType: NodeType }
  | {
      readonly kind: 'field'
      readonly nodeType: NodeType
      readonly fieldKey: string
      readonly layer: Layer
      readonly before: unknown
      readonly after: unknown
      /** True when the same change set made the node. */
      readonly isNew: boolean
    }
  | { readonly kind: 'design' }
  /** What ties a node to the till: only Restro's own jobs write it. */
  | { readonly kind: 'link' }

type Field = Extract<MenuChange, { kind: 'field' }>
type KeysOfField = (change: Field, main: Locale) => readonly VenueKey[]

const always =
  (...keys: readonly VenueKey[]): KeysOfField =>
  () =>
    keys

/** A text per language: its own permission in the venue's main language, translating in the rest. */
const text =
  (key: VenueKey): KeysOfField =>
  (change, main) => {
    const locales = changedLocales(change.before, change.after)
    // Not by language, so it may be any of them: apply keeps such a value, as a rejected one. A text
    // taken away asks by the languages it had.
    if (!isTexts(change.after) && (change.after !== null || locales.length === 0)) {
      return [key, 'menu.item_translate']
    }
    // The same words again: a translation confirmed, or a text kept after the till changed its own.
    if (locales.length === 0) return [change.layer === 'manual' ? 'menu.item_translate' : key]
    const keys: VenueKey[] = []
    if (locales.includes(main)) keys.push(key)
    if (locales.some((locale) => locale !== main)) keys.push('menu.item_translate')
    return keys
  }

/** Hidden is hiding; whether a phone may order it is a choice about ordering. */
const orderMode: KeysOfField = ({ before, after }) => {
  const modes = [before, after]
  const keys: VenueKey[] = []
  if (modes.includes('hidden')) keys.push('menu.item_hide')
  if (modes.includes('ask_waiter') || keys.length === 0) keys.push('menu.item_options')
  return keys
}

const FIELDS: Readonly<Partial<Record<NodeType, Readonly<Record<string, KeysOfField>>>>> = {
  menu: {
    title: text('menu.menu_edit'),
    intro: text('menu.menu_edit'),
    availability: always('menu.menu_edit'),
  },
  section: {
    title: text('menu.section_name'),
    description: always('menu.section_layout'),
    image: always('menu.section_layout'),
    hint_color: always('menu.section_layout'),
    hint_icon: always('menu.section_layout'),
    layout: always('menu.section_layout'),
  },
  item: {
    name: text('menu.item_name'),
    description: text('menu.item_text'),
    portion: always('menu.item_text'),
    abv: always('menu.item_text'),
    internal_note: always('menu.item_text'),
    price: always('menu.item_price'),
    image: always('menu.item_photo'),
    allergens: always('menu.item_diet'),
    dietary: always('menu.item_diet'),
    tags: always('menu.item_tags'),
    availability: always('menu.item_options'),
    order_mode: orderMode,
    payment_mode: always('menu.item_pay_rule'),
    for_sale: always('menu.item_sold_out'),
    visible: always('menu.item_hide'),
  },
  modifier_group: {
    name: text('menu.item_options'),
    min: always('menu.item_options'),
    max: always('menu.item_options'),
  },
  option: {
    name: text('menu.item_options'),
    price_delta: always('menu.item_price'),
  },
}

/** A value under one of the venue's own attributes asks what the item's description does (#1447). */
const ATTRIBUTE: KeysOfField = text('menu.item_text')

/** The words a new item or section comes with: adding it already says it may have them. */
const COMES_WITH: Readonly<Partial<Record<NodeType, string>>> = { item: 'name', section: 'title' }

const ADD: Readonly<Partial<Record<NodeType, VenueKey>>> = {
  section: 'menu.section_add',
  special: 'menu.section_add',
  item: 'menu.item_add',
  modifier_group: 'menu.item_options',
  option: 'menu.item_options',
}

const MOVE: Readonly<Partial<Record<NodeType, VenueKey>>> = {
  section: 'menu.section_move',
  special: 'menu.section_move',
  modifier_group: 'menu.item_options',
  option: 'menu.item_options',
}

/** Hiding and showing; and deleting and bringing back, which is any step to or from `archived`. */
const STATUS: Readonly<Record<NodeType, { readonly hide: VenueKey; readonly archive: VenueKey }>> =
  {
    menu: { hide: 'menu.menu_edit', archive: 'menu.menu_delete' },
    section: { hide: 'menu.section_hide', archive: 'menu.section_delete' },
    special: { hide: 'menu.section_hide', archive: 'menu.section_delete' },
    item: { hide: 'menu.item_hide', archive: 'menu.item_delete' },
    modifier_group: { hide: 'menu.item_options', archive: 'menu.item_options' },
    option: { hide: 'menu.item_options', archive: 'menu.item_options' },
  }

const only = (key: VenueKey | undefined): readonly VenueKey[] | null =>
  key === undefined ? null : [key]

/**
 * What a change made by hand asks at one venue, whose main language is `main`. An empty list is
 * covered by another change of the same set; `null` is a change nobody may make.
 */
function editNeeds(change: MenuChange, main: Locale): readonly VenueKey[] | null {
  switch (change.kind) {
    case 'add':
      return only(ownEntry(ADD, change.nodeType))
    case 'move':
      return only(ownEntry(MOVE, change.nodeType))
    case 'place':
      return change.isNew ? [] : ['menu.item_place']
    case 'status': {
      const keys = ownEntry(STATUS, change.nodeType)
      if (keys === undefined) return null
      const deletes = change.before === 'archived' || change.after === 'archived'
      return [deletes ? keys.archive : keys.hide]
    }
    case 'field': {
      const fields = ownEntry(FIELDS, change.nodeType)
      const keysOf =
        change.nodeType === 'item' && isAttributeKey(change.fieldKey)
          ? ATTRIBUTE
          : fields && ownEntry(fields, change.fieldKey)
      if (keysOf === undefined) return null
      const keys = keysOf(change, main)
      const comesWith = change.isNew && ownEntry(COMES_WITH, change.nodeType) === change.fieldKey
      return comesWith ? keys.filter((key) => key === 'menu.item_translate') : keys
    }
    case 'design':
      return ['design.edit']
    case 'link':
      return null
    default:
      return change satisfies never
  }
}

/**
 * What typing over one of an item's fields by hand asks, for a screen to know which boxes to open:
 * the same table `needsOf` reads. Without a language, what the venue's main one asks.
 */
export function itemFieldKeys(
  fieldKey: string,
  main: Locale,
  locale: Locale = main,
): readonly VenueKey[] {
  return editNeeds(typed('item', fieldKey, locale), main) ?? []
}

/** A field typed over in one language. */
const typed = (nodeType: NodeType, fieldKey: string, locale: Locale): MenuChange => ({
  kind: 'field',
  nodeType,
  fieldKey,
  layer: 'override',
  before: null,
  after: { [locale]: ' ' },
  isNew: false,
})

/**
 * The fields a column of a file fills in, by Restro's own key of it, and what each asks at a venue
 * whose main language is `main`: every one of its permissions. Empty for a column that only finds
 * its row, or that is none of ours.
 */
export function fillColumnNeeds(
  column: string,
  main: Locale,
): readonly { readonly field: string; readonly needs: readonly VenueKey[] }[] {
  const found = fillKindOf(column)
  if (found === undefined) return []
  const { kind, locale = main } = found
  return kind.fields.flatMap((field) => {
    const needs = fillNeeds(typed(kind.of, field, locale), main)
    return needs === null ? [] : [{ field, needs }]
  })
}

/** The permissions that use pictures: a picture belongs to no venue, so one at any venue is enough. */
export const PICTURE_KEYS = [
  'menu.item_photo',
  'menu.section_layout',
  'design.edit',
  // Filling in from a file writes pictures too, and uploads them through the same door.
  'menu.fill_from_file',
] as const

/** True for a field a copy leaves out: a venue's own vocabulary, its tags (D60) and attributes. */
export const isNotCopied = (fieldKey: string): boolean =>
  fieldKey === 'tags' || isAttributeKey(fieldKey)

/**
 * A file fills in only what the list of kinds has (`fill-kinds.ts`), and each value asks what it asks
 * by hand as well (D220). Undoing one asks the same.
 */
function fillNeeds(change: MenuChange, main: Locale): readonly VenueKey[] | null {
  const filled =
    change.kind === 'field' &&
    (change.layer === 'manual' || change.layer === 'override') &&
    !change.isNew &&
    isFilled(change.nodeType, change.fieldKey)
  const byHand = filled ? editNeeds(change, main) : null
  return byHand && ['menu.fill_from_file', ...byHand]
}

/** A copy writes only what it makes: new nodes, their own values and their first places. */
function copyNeeds(change: MenuChange): readonly VenueKey[] | null {
  const copied =
    (change.kind === 'add' && change.nodeType !== 'menu') ||
    (change.kind === 'place' && change.isNew) ||
    (change.kind === 'field' &&
      change.isNew &&
      change.layer === 'manual' &&
      !isNotCopied(change.fieldKey))
  return copied ? ['menu.menu_copy'] : null
}

/**
 * The permissions one change asks at one venue. All of them are needed; an empty list asks nothing
 * more, and `null` refuses the change whoever makes it.
 */
export function needsOf(
  purpose: Purpose,
  change: MenuChange,
  main: Locale,
): readonly VenueKey[] | null {
  switch (purpose) {
    case 'edit':
      return editNeeds(change, main)
    case 'fill':
    case 'fill_undo':
      return fillNeeds(change, main)
    case 'copy':
      return copyNeeds(change)
    // Restro's own jobs write no menu, and a sign-up neither.
    case 'sign_up':
    case 'floor':
    case 'upkeep':
    case 'purge':
    case 'publish':
    case 'telegram':
      return null
    default:
      return purpose satisfies never
  }
}

/**
 * What a change to one of the organisation's own Styles asks. They belong to no venue: a new one is
 * saving, and any change to one that is there, taking it away and putting it back included, reaches
 * every venue.
 */
export function styleNeeds(purpose: Purpose, isNew: boolean): OrgKey | null {
  if (purpose !== 'edit') return null
  return isNew ? 'styles.save' : 'styles.delete'
}

/** The permission that is enough at one of an item's venues: whoever may mark it at one may. */
export const ENOUGH_AT_ONE_VENUE: ReadonlySet<VenueKey> = new Set(['menu.item_sold_out'])

/** An own entry only: `constructor` is no field, though every object has one. */
function ownEntry<V>(table: Readonly<Partial<Record<string, V>>>, key: string): V | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

/** The languages in which two texts differ; a value that isn't a text differs in none it names. */
function changedLocales(before: unknown, after: unknown): string[] {
  const [old, next] = [textsOf(before), textsOf(after)]
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(
    (locale) => old[locale] !== next[locale],
  )
}

const isTexts = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textsOf = (value: unknown): Readonly<Record<string, unknown>> => (isTexts(value) ? value : {})
