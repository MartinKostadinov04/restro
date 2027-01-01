// The Log entry of a "sold out tonight" mark made during service (D147, #437). The mark itself is
// a menu change and goes through apply() (`apply/sold-out.ts`, rule 1); this command is the one
// that says who may make it and writes the night's line, so the club can read at 03:00 who marked
// the Jaegermeister gone and when.
//
// Whoever reviews sent orders may mark (`sold_out`, a Staff permission since D147): at 01:00 that
// is the bartender holding the empty bottle, not a manager.
//
// It is NOT a quick answer on a shared device, unlike the answers to an Unconfirmed order. Every
// other quick answer writes service data; this one writes the menu, and RR-83 (D122 Section 7)
// holds the tablet back from a menu change until somebody types their PIN. The PIN is also what
// makes the entry worth reading: the night’s line then names the bartender, not the tablet, which
// is what D147’s 01:00 scene asks of it.
//
// The same command writes the Studio's line (#516): an owner or admin marking items from the
// composer or the item sheet comes `via: 'studio'`, so the night's Log says where the mark was
// made, and the menu change still goes through apply() after it.
//
// One tap is one entry, however many items it marks (#516): a bulk mark in the Studio reads as one
// line naming its items, the way Tonight's one-item tap reads. The entry names our own item ids and
// nothing else: no POS id (rule 3), no free text, and not the item's name, which the Log resolves
// when it is read so a renamed item reads by its current name (#514). One item is `itemId`, as
// Tonight has always written it; several are `items` (their count) and `item1`…`itemN`, because an
// entry's details are flat facts (`log.ts`). Taking a mark off is the same command with
// `soldOut: false` and lands as its own entry, so an item marked and put back twice reads as four
// lines, in order.

import { z } from 'zod'

import { MAX_SOLD_OUT_ITEMS } from '../apply/sold-out'
import { idSchema } from '../ids'
import { defineCommand, type ServiceTx } from './definition'
import { accepted, type ServiceResult } from './results'

const MarkSchema = z.strictObject({
  type: z.literal('sold_out.mark'),
  /** Our own item ids, as the screen knows them; the same bound apply() takes. */
  itemIds: z.array(idSchema('nd')).min(1).max(MAX_SOLD_OUT_ITEMS),
  /** True for a mark, false for an item put back on sale. */
  soldOut: z.boolean(),
})

/** The `sold_out.mark` command, as its schema parses it. */
export type SoldOutMark = z.output<typeof MarkSchema>

/**
 * The entry's details for the items of one tap: `itemId` for one, else `items` and `item1`…`itemN`
 * in order. `itemIdsOfLogEntry` reads both back.
 */
export function soldOutEntryDetails(itemIds: readonly string[]): Record<string, string | number> {
  if (itemIds.length === 1) return { itemId: itemIds[0] as string }
  const details: Record<string, string | number> = { items: itemIds.length }
  itemIds.forEach((itemId, index) => {
    details[`item${index + 1}`] = itemId
  })
  return details
}

/** The item ids a sold-out entry (or an item's alert) names, in order; empty when it names none. */
export function itemIdsOfLogEntry(details: Readonly<Record<string, unknown>>): string[] {
  const one = details.itemId
  if (typeof one === 'string') return [one]
  const count = details.items
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return []
  const ids: string[] = []
  for (let index = 1; index <= Math.min(count, MAX_SOLD_OUT_ITEMS); index += 1) {
    const id = details[`item${index}`]
    if (typeof id === 'string') ids.push(id)
  }
  return ids
}

/** Writes the tap's one Log entry: the night's record of who marked what, and where. */
async function recordSoldOutMark(stx: ServiceTx, command: SoldOutMark): Promise<ServiceResult> {
  // In the order of the tap (the Studio's selection), each item once: the Log shows the first
  // names of a bulk mark, so they are the ones the person picked first.
  const itemIds = [...new Set(command.itemIds)]
  await stx.log({
    kind: command.soldOut ? 'sold_out.marked' : 'sold_out.cleared',
    details: soldOutEntryDetails(itemIds),
  })
  return accepted(null, { details: { items: itemIds.length, soldOut: command.soldOut } })
}

/** `sold_out.mark` (D147, #437, #516): the Log entry of a mark made in Tonight or the Studio. */
export function soldOutMark() {
  return defineCommand({
    schema: MarkSchema,
    origins: ['staff'],
    permission: 'sold_out',
    asks: 'menu.item_sold_out',
    // Repeating it says the same thing again: the mark is a state, not a count.
    idempotency: 'by_nature',
    handle: recordSoldOutMark,
  })
}
