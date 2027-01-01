// What the POS charges right now, asked right before an order goes in (D222 point 5, #1482). The
// guest agreed to the newest price Restro has read; a venue that changed a price since would
// otherwise charge one the guest never saw. Where the connector declares `currentPrices`, the
// worker asks for the order's items and options and compares with the guest's price, the same way
// Send does (`priceChangesOf`).
// The answer is for this check only: nothing of it reaches the menu (rule 1).
// It never stops an order by itself. A read with no answer, a late one, one with a gap or in
// another shape says nothing about the prices, so the order goes on as on a POS that cannot be
// asked, and the log says so. For the same reason the connection's breaker does not hear this
// call: a POS slow at its prices would pause ordering, and so stop orders after all.

import {
  CurrentPricesSchema,
  type OrderLine,
  type PosRef,
  readingSchema,
  type ServiceConnector,
  type ServiceContext,
  sumSignedMinor,
} from '@restro/core'
import {
  PRICE_READ_LIMIT_MS,
  type PriceChange,
  priceChangesOf,
  type SeenPriceLine,
  wholeMs,
} from '@restro/core/service'

import type { Logger } from '../logger'
import type { Limiter } from '../sync/limiter'
import { bounded } from './connection'

/** One line of an order: the price its guest saw, and the line as the POS takes it. */
export interface PriceCheckLine extends SeenPriceLine {
  readonly pos: Pick<OrderLine, 'item' | 'options'>
}

/** Why a read said nothing about the prices: fixed codes, for the log. */
type NoAnswer = 'no_turn' | 'late' | 'incomplete' | 'wrong_shape' | 'failed'

/**
 * The lines whose price at the POS is not the one the guest saw, old and new; empty when every
 * price holds, when the connector has no such read, and when the read gave no full answer.
 */
export async function pricesChangedAtPos(input: {
  readonly connector: ServiceConnector
  readonly budget: Limiter
  readonly context: ServiceContext
  readonly lines: readonly PriceCheckLine[]
  /** The log, already naming the order. */
  readonly log: Logger
}): Promise<PriceChange[]> {
  const { connector, budget, lines, log } = input
  const read = connector.readCurrentPrices
  if (!connector.capabilities.currentPrices || read === undefined || lines.length === 0) return []

  // The connector keeps the short limit too, so a late call does not hold the POS's turn after it.
  const limitMs = Math.min(input.context.timings.readTimeoutMs, PRICE_READ_LIMIT_MS)
  const context: ServiceContext = {
    ...input.context,
    timings: { ...input.context.timings, readTimeoutMs: limitMs },
  }
  const asked = {
    items: distinct(lines.map((line) => line.pos.item)),
    options: distinct(lines.flatMap((line) => line.pos.options)),
  }
  const started = Date.now()
  const goOn = (why: NoAnswer): PriceChange[] => {
    log.warn(
      { why, ms: wholeMs(Date.now() - started) },
      'the current prices could not be read: the order goes on',
    )
    return []
  }

  let answer: Awaited<ReturnType<typeof bounded<unknown>>>
  try {
    answer = await bounded<unknown>(
      budget,
      limitMs,
      () => read.call(connector, context, asked),
      PRICE_READ_LIMIT_MS,
    )
  } catch {
    return goOn('failed')
  }
  if (answer.kind !== 'answered') return goOn(answer.kind)
  const reading = readingSchema(CurrentPricesSchema).safeParse(answer.value)
  if (!reading.success) return goOn('wrong_shape')
  if (!reading.data.complete) return goOn('incomplete')

  const items = new Map(reading.data.value.items.map((one) => [one.item.pos, one.priceMinor]))
  const options = new Map(reading.data.value.options.map((one) => [one.option.pos, one.priceMinor]))
  const unitOf = (line: PriceCheckLine): number | null => {
    const parts = [
      items.get(line.pos.item.pos),
      ...line.pos.options.map((option) => options.get(option.pos)),
    ]
    const known = parts.filter((part) => part !== undefined)
    if (known.length !== parts.length) return null
    const unit = sumSignedMinor(known)
    return unit < 0 ? null : unit
  }
  // One gap and the whole reading says nothing (rule 6): half a question would mislead.
  if (lines.some((line) => unitOf(line) === null)) return goOn('incomplete')
  return priceChangesOf(lines, unitOf)
}

/** Each POS reference once. */
function distinct(refs: readonly PosRef[]): PosRef[] {
  return [...new Map(refs.map((ref) => [ref.pos, ref])).values()]
}
