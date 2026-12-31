// The connector's write module: every call that can change the simulated POS, and nothing else
// (D110, rule 7). Each export is declared with the waiter actions it performs in
// `../waiter-actions.ts`; the conformance kit fails on an export that isn't. There is no call
// for items, prices, settings or users, and none is to be added.

import { type Sent, type SimClient, segment } from '../client'

export interface RowOut {
  readonly article: string
  readonly quantity: string
  readonly note?: string | null
  readonly options?: readonly string[]
  readonly ref?: string
  /**
   * Only on a row of the tip article, as part of a close (D127), or of the part-payment article,
   * as a prepayment's sale (D175): never a price (rule 5).
   */
  readonly amount?: string
}

/**
 * A round onto a table's bill, or onto a new one (`bill: 'new'`): add a round, open a bill. The
 * tip row of a close goes through it too, as a waiter keys the tip in at the till (D110).
 */
export function postRows(
  client: SimClient,
  table: string,
  body: { readonly bill: string; readonly rows: readonly RowOut[]; readonly ref?: string },
  signal: AbortSignal,
): Promise<Sent> {
  return client.post(`/api/tables/${segment(table)}/rows`, body, signal)
}

/** Rows (or part of a row's quantity) moved to another table's bill, or split off: move a bill. */
export function moveRows(
  client: SimClient,
  bill: string,
  body: {
    readonly rows: readonly { readonly row: string; readonly quantity?: string }[]
    readonly to: { readonly table: string; readonly bill?: string }
  },
  signal: AbortSignal,
): Promise<Sent> {
  return client.post(`/api/bills/${segment(bill)}/move`, body, signal)
}

/** A bill closed with its payment: take a payment. */
export function closeBill(
  client: SimClient,
  bill: string,
  body: {
    readonly payments: readonly { readonly type?: string; readonly amount: string }[]
    readonly receiptEmail?: string
    /** A booking's advance taken off the bill (D181): the part-payment article and the amount. */
    readonly advance?: { readonly article: string; readonly amount: string }
    /** The bill as it was read (D221): the POS closes that bill, or refuses. */
    readonly asRead?: {
      readonly total: string
      readonly paid: string
      readonly rows: readonly {
        readonly id: string
        readonly quantity: string
        readonly amount: string
      }[]
    }
    /** The tip's row, in the same step as a close that carries `asRead` (D127, D221). */
    readonly tip?: { readonly article: string; readonly amount: string; readonly ref?: string }
  },
  signal: AbortSignal,
): Promise<Sent> {
  return client.post(`/api/bills/${segment(bill)}/close`, body, signal)
}

/** A bill with nothing on it closed, with no payment and no receipt (D221): clear it off. */
export function closeEmptyBill(
  client: SimClient,
  bill: string,
  body: { readonly table: string },
  signal: AbortSignal,
): Promise<Sent> {
  return client.post(`/api/bills/${segment(bill)}/close-empty`, body, signal)
}

/**
 * A sale with no table, a booking's prepayment (D175): one row of the part-payment article with
 * the amount, the card payment, and the bill closed with its receipt, as a cashier rings up an
 * advance at the till: open a bill, add a round, take a payment, a receipt.
 */
export function postSale(
  client: SimClient,
  body: {
    readonly rows: readonly RowOut[]
    readonly payments: readonly { readonly type?: string; readonly amount: string }[]
    readonly receiptEmail?: string
  },
  signal: AbortSignal,
): Promise<Sent> {
  return client.post('/api/sales', body, signal)
}
