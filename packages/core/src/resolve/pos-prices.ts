// The newest prices Restro has read from the POS (D222, #1478), for the items and options a guest
// can see: by their ids, not through the menu's draft, which may no longer hold an item the
// published menu still shows. The rows are judged as the resolver judges them (`locked`: on a
// POS item the POS's own row alone, the venue's before the master one). Pure: no I/O.

import type { Scope } from '../change-set'
import type { MenuDocument } from '../document/types'
import type { NodeId } from '../ids'
import { MoneySchema } from '../money'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { indexRows, pickLayers } from './layers'

/** The two fields a POS prices: an item's price, and an option's change of it. */
export const POS_PRICE_FIELDS = ['price', 'price_delta'] as const

const DEFINITIONS = Object.values(VENUE_MENU_TEMPLATE.nodeTypes)
  .flatMap((type) => type?.fields ?? [])
  .filter((field) => (POS_PRICE_FIELDS as readonly string[]).includes(field.key))

/**
 * The price of every node in `linked` (the ones with a source link, so the POS's own), in minor
 * units; null where the POS holds none. A node that is not the POS's is never here: its stored
 * price may be a draft, and a guest only ever meets the published one.
 */
export function newestPosPrices(
  values: MenuDocument['values'],
  linked: Iterable<NodeId>,
  venueScope: Scope,
): ReadonlyMap<NodeId, number | null> {
  const rows = indexRows(values, venueScope, () => false)
  const prices = new Map<NodeId, number | null>()
  for (const id of linked) {
    let minor: number | null = null
    for (const definition of DEFINITIONS) {
      const slots = rows.get(id)?.get(definition.key)
      const own = pickLayers(definition, slots, (layer) => layer === 'till', false)
      const money = MoneySchema.safeParse(own.values.get('till')?.value)
      if (money.success) minor = money.data.amount_minor
    }
    prices.set(id, minor)
  }
  return prices
}
