// What a screen is told the person may do (D212): the server sends the keys they hold at the venue,
// and the screen asks about each control's own key. Hiding is a convenience: the server refuses.
import type { Locale, VenueKey } from '@restro/core'

export type MenuKey = Extract<VenueKey, `menu.${string}`>

/** `can('key')` over the keys the server sent. */
export function canOf<K extends string>(held: readonly K[]): (key: K) => boolean {
  const set = new Set<string>(held)
  return (key) => set.has(key)
}

/**
 * Whether they may write a name in `locale`: by the name's own permission in the main language
 * (`languages[0]`), by translating in the rest, as core asks it of the change.
 */
export function mayName(
  can: (key: MenuKey) => boolean,
  key: 'menu.item_name' | 'menu.section_name',
  languages: readonly Locale[],
  locale: Locale,
): boolean {
  return can(locale === languages[0] ? key : 'menu.item_translate')
}

/** Whether they may rename in place: in the screen's own language where the menu has it. */
export function mayRename(
  can: (key: MenuKey) => boolean,
  key: 'menu.item_name' | 'menu.section_name',
  languages: readonly Locale[],
  screen: Locale,
): boolean {
  const edited = languages.includes(screen) ? screen : languages[0]
  return edited !== undefined && mayName(can, key, languages, edited)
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
