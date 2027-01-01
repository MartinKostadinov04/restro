// What a screen is told the person may do (D212): the server sends the keys they hold at the venue,
// and the screen asks about each control's own key. Hiding is a convenience: the server refuses.
import type { VenueKey } from '@restro/core'

export type MenuKey = Extract<VenueKey, `menu.${string}`>

/** `can('key')` over the keys the server sent. */
export function canOf<K extends string>(held: readonly K[]): (key: K) => boolean {
  const set = new Set<string>(held)
  return (key) => set.has(key)
}

/** What changes something about one item in its panel. */
export const SHEET_KEYS = [
  'menu.item_text',
  'menu.item_diet',
  'menu.item_options',
  'menu.item_translate',
  'menu.item_photo',
  'menu.item_name',
  'menu.item_price',
  'menu.item_tags',
  'menu.item_pay_rule',
] as const satisfies readonly MenuKey[]

/** What changes something on the Studio's Structure; none of them, and the screen says so. */
export const STRUCTURE_KEYS = [
  'menu.item_text',
  'menu.item_diet',
  'menu.item_options',
  'menu.item_translate',
  'menu.item_photo',
  'menu.item_name',
  'menu.item_price',
  'menu.item_tags',
  'menu.item_hide',
  'menu.item_sold_out',
  'menu.item_place',
  'menu.item_add',
  'menu.item_delete',
  'menu.item_pay_rule',
  'menu.section_add',
  'menu.section_name',
  'menu.section_move',
  'menu.section_hide',
  'menu.section_layout',
  'menu.section_delete',
] as const satisfies readonly MenuKey[]
