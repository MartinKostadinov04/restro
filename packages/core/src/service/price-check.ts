// The price a guest agreed to against the newest price Restro has read (D222, #1478). The phone
// sends, for each line, the unit price it showed; Restro works the price out itself and only
// compares. Any difference, up or down, goes back to the guest before anything is written: what is
// charged is always Restro's own price, never the one the phone sent.
//
// One comparison for every place a guest agrees to an item's price (at Send against Restro's newest
// reading, and at the worker against what the POS says right before the order goes in: #1482), and
// one for every place they agree to a single amount (a song request, a greeting, a join, a booking's
// prepayment: #1480). Pure: no I/O.

import type { NodeId } from '../ids'
import { orderLineKey } from '../table-order'
import { type PriceChange, refused, type ServiceResult } from './results'
import { type SendMenu, unitPriceMinor } from './send-menu'
import { type SentOrderLine, sentOrderLinesOf } from './sent-lines'

/**
 * The lines of a sent order whose price the POS gave anew, so it ended Not sent (#1482): what the
 * guest is asked, old and new.
 */
export function newPricesOf(lines: readonly SentOrderLine[]): PriceChange[] {
  return priceChangesOf(
    lines.map((line) => ({ ...line, seenUnitMinor: line.unitMinor })),
    (line) => line.newUnitMinor ?? null,
  )
}

/**
 * The stored lines with the newly read price, where it is not the one the guest saw (#1482): the
 * guest is asked about old and new before they send again. A price read from Restro's own copy of the
 * menu (#1479) is marked so: it is never newer than that menu (`loadSendMenu`).
 */
export function markNewPrices(
  stored: unknown,
  changes: readonly PriceChange[],
  read: 'pos' | 'menu' = 'pos',
): SentOrderLine[] {
  const newPrice = new Map(
    changes.map((change) => [orderLineKey({ ...change, note: '' }), change.newMinor]),
  )
  return sentOrderLinesOf(stored).map((line) => {
    const newUnitMinor = newPrice.get(orderLineKey({ ...line, note: '' }))
    return newUnitMinor === undefined || newUnitMinor === line.unitMinor
      ? line
      : { ...line, newUnitMinor, ...(read === 'menu' ? { newUnitFrom: read } : {}) }
  })
}

/** One line with the unit price the guest saw: its item's price plus its options', in minor units. */
export interface SeenPriceLine {
  readonly itemId: string
  readonly optionIds: readonly string[]
  readonly seenUnitMinor: number
}

/**
 * Every line whose shown unit price is not the menu's own. A line the menu can't price is left to
 * the caller's own refusal (`priceSentLines`: `item_unavailable`).
 */
export function changedPrices(menu: SendMenu, lines: readonly SeenPriceLine[]): PriceChange[] {
  return priceChangesOf(lines, (line) => unitPriceMinor(menu, line))
}

/**
 * Every line whose shown unit price is not `newUnit`'s, in the lines' order; empty when the guest
 * saw every price right. An item with the same options is named once, however many lines of it
 * there are (two lines may differ only in their note). `null` says the new price is not known: such
 * a line is no change.
 */
export function priceChangesOf<Line extends SeenPriceLine>(
  lines: readonly Line[],
  newUnit: (line: Line) => number | null,
): PriceChange[] {
  const changes = new Map<string, PriceChange>()
  for (const line of lines) {
    const newMinor = newUnit(line)
    if (newMinor === null || newMinor === line.seenUnitMinor) continue
    const key = orderLineKey({ ...line, note: '' })
    if (changes.has(key)) continue
    changes.set(key, {
      itemId: line.itemId as NodeId,
      optionIds: line.optionIds as NodeId[],
      oldMinor: line.seenUnitMinor,
      newMinor,
    })
  }
  return [...changes.values()]
}

/**
 * The refusal of a send whose guest agreed to one amount, or null when they saw it right. An amount
 * of 0 is a thing the guest was shown as free, or a booking shown with no prepayment, so a change
 * between free and paid is a difference like any other. A page that sent no amount showed one that
 * nothing can be compared with: it is out of date. Called before the first row is written, with the
 * very amount the caller then charges, so no later read can slip between the two.
 */
export function seenAmountRefusal(
  seenMinor: number | undefined,
  nowMinor: number,
  currency: string,
): ServiceResult | null {
  if (seenMinor === undefined) return refused(null, 'page_outdated')
  if (seenMinor === nowMinor) return null
  return refused(null, 'price_changed', { oldMinor: seenMinor, newMinor: nowMinor, currency })
}
