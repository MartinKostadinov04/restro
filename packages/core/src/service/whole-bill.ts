// A whole bill paid at once stays on the guests' own table and is closed there (ticket #1465, D221).
// This is the one place that decides which route a payment takes, and that says whether the bill is
// still the one it decided about. Pure: no I/O, no POS named. `payment.whole_bill` asks it under the
// table's write turn, with a complete reading made in that turn.
//
// Every doubt answers "not the own table": the route over a payment table is always right, this one
// only where the whole bill is exactly what is being paid and nothing of Restro's can join it.
//
// The `wholeBill` step records the route: `done` with the bill's own id when the payment takes it,
// then `refused` when it leaves it, after the POS said the bill had changed between the money and
// the close. The latest row says where the payment is; `payment_table_id` stays empty meanwhile.

import { sumSignedMinor } from '../money'
import { sameQuantity } from './quantity'

/** The step that records a payment taking the guests' own bill, and leaving it. */
export const WHOLE_BILL_STEP = 'wholeBill'

/** One line of a bill, or of a payment: the POS's reference, the quantity and the POS's amount. */
export interface WholeBillLine {
  readonly pos: string
  readonly quantity: string
  readonly amountMinor: number
}

/** One open bill of the guests' table in a complete reading. */
export interface WholeBillReading {
  readonly pos: string
  readonly totalMinor: number
  readonly paidMinor: number
  /** The bill of a payment in flight, where the POS says so: never the guests' own. */
  readonly paymentInFlight: boolean
  readonly lines: readonly WholeBillLine[]
}

/** What decides the route, read under the table's turn. */
export interface WholeBillFacts {
  /** The POS refuses to close a bill that is not as it was read (`closeRefusesChangedBill`). */
  readonly supported: boolean
  /** The payment takes lines of a bill: a pay-first order is on no bill yet. */
  readonly onBill: boolean
  /** Several guests' cards pay it (a group payment). */
  readonly severalCards: boolean
  /** The POS takes several payments, one per card, in one close (`closeWithSeveralPayments`). */
  readonly severalPayments: boolean
  /** Every line of the payment is on the payment's own table: no linked table is in it. */
  readonly oneTable: boolean
  /** The table's open bills, or null where the reading is not complete (rule 6). */
  readonly bills: readonly WholeBillReading[] | null
  /** The payment's lines; `pos` is null for one the POS has no reference for. */
  readonly lines: readonly (Omit<WholeBillLine, 'pos'> & { readonly pos: string | null })[]
  /** Another payment still holds a line of this table: it is on its way, or nobody answered it yet. */
  readonly heldByOthers: boolean
  /** An order of this visit waits or is on its way. */
  readonly orderOpen: boolean
  /** An order of this visit is unconfirmed and nobody has dealt with it. */
  readonly orderUnconfirmed: boolean
}

export type WholeBillDecision =
  | { readonly own: true; readonly bill: string }
  | {
      readonly own: false
      readonly because:
        | 'not_supported'
        | 'not_on_bill'
        | 'several_cards'
        | 'linked_tables'
        | 'incomplete'
        | 'no_bill'
        | 'several_bills'
        | 'not_whole'
        | 'other_payment'
        | 'order_open'
    }

/** Whether the payment closes the guests' own bill on their own table, and which bill that is. */
export function decideWholeBill(facts: WholeBillFacts): WholeBillDecision {
  const no = (because: Exclude<WholeBillDecision, { own: true }>['because']) =>
    ({ own: false, because }) as const
  if (!facts.supported) return no('not_supported')
  if (!facts.onBill) return no('not_on_bill')
  if (facts.severalCards && !facts.severalPayments) return no('several_cards')
  if (!facts.oneTable) return no('linked_tables')
  if (facts.bills === null) return no('incomplete')
  const [bill, ...others] = facts.bills
  if (bill === undefined) return no('no_bill')
  if (others.length > 0) return no('several_bills')
  if (!isWhole(bill, facts.lines)) return no('not_whole')
  if (facts.heldByOthers) return no('other_payment')
  if (facts.orderOpen || facts.orderUnconfirmed) return no('order_open')
  return { own: true, bill: bill.pos }
}

/**
 * What a complete reading says of the bill the payment took: `same`, or `changed` or `gone`, which
 * both stop the payment before the money. Another bill beside it is someone else's and says nothing.
 */
export function wholeBillNow(
  bills: readonly WholeBillReading[],
  taken: string,
  lines: readonly (Omit<WholeBillLine, 'pos'> & { readonly pos: string | null })[],
): 'same' | 'changed' | 'gone' {
  const bill = bills.find((one) => one.pos === taken)
  if (bill === undefined) return 'gone'
  return isWhole(bill, lines) ? 'same' : 'changed'
}

/**
 * The bill is exactly these lines and nothing is paid on it: each line by the POS's reference, for
 * its full quantity and at the amount the guests were shown, and no charge outside the lines.
 */
function isWhole(
  bill: WholeBillReading,
  lines: readonly (Omit<WholeBillLine, 'pos'> & { readonly pos: string | null })[],
): boolean {
  if (bill.paymentInFlight || bill.paidMinor !== 0) return false
  if (lines.length === 0 || bill.lines.length !== lines.length) return false
  const wanted = new Map(lines.map((line) => [line.pos, line]))
  if (wanted.size !== lines.length) return false
  const same = bill.lines.every((line) => {
    const mine = wanted.get(line.pos)
    return (
      mine !== undefined &&
      mine.amountMinor === line.amountMinor &&
      sameQuantity(mine.quantity, line.quantity)
    )
  })
  if (!same || new Set(bill.lines.map((line) => line.pos)).size !== bill.lines.length) return false
  return sumSignedMinor(bill.lines.map((line) => line.amountMinor)) === bill.totalMinor
}

/** In the Log's details of `isolated`: nothing moved, the bill is still on the guests' own table. */
export const OWN_TABLE_DETAIL = 'ownTable'
/**
 * In the Log's details of `checked`, or of `isolated` where a card of several is still to be charged:
 * the payment left the guests' own table, and its lines wait for a payment table after all.
 */
export const LEFT_OWN_TABLE_DETAIL = 'leftOwnTable'

/**
 * A payment's step as people are told it: its state, except where the whole bill is closed on the
 * guests' own table (D221). `own_table` was never "moved to a payment table"; one that leaves the
 * table after the money waits for a payment table and then moves there, both while `checked` (or
 * `isolated`, where a card of several is still to be charged). `moved` is
 * `mayHaveMoved`: one that claimed a payment table and never used it only waited (#1510).
 */
export function shownPaymentStep(
  toState: string | null,
  details: Readonly<Record<string, unknown>>,
  moved: boolean,
): string | null {
  if (toState === 'isolated' && details[OWN_TABLE_DETAIL] === true) return 'own_table'
  if (toState !== 'checked' && toState !== 'isolated') return toState
  if (details[LEFT_OWN_TABLE_DETAIL] === true) return 'queued'
  if (typeof details.paymentTableId !== 'string') return toState
  return moved ? 'isolated' : 'queued'
}
