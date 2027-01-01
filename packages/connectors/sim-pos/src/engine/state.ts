// The simulated POS's whole state: one serialisable object (#51 design §2.2), so a scenario can be
// saved, loaded and replayed. Money is integer minor units, quantities thousandths, times ISO
// text. Ids are text in varied shapes (numbers, text with spaces, uuids; design §7 risk 1).

export interface SimLogin {
  readonly id: string
  readonly password: string
  /** `api`: an outside app's user (Restro's); `waiter`: staff at the POS's front end. */
  readonly kind: 'api' | 'waiter'
  readonly name: string
  /** The bars whose tables it sees and acts on; empty: every bar. */
  readonly bars: readonly string[]
}

export interface SimBar {
  readonly id: string
  readonly name: string
}

export interface SimTable {
  readonly id: string
  /** The label staff and guests see ("7"). */
  readonly number: string
  readonly hall: string
  readonly bar: string
  /** A payment table: only Restro uses it, to take payments (D122 §2). */
  readonly payment: boolean
}

export interface SimArticle {
  readonly id: string
  readonly name: string
  /** What one costs now; the venue may change it at any time (`setPrice`). */
  priceMinor: number
  soldOut: boolean
  /** The tip article, usable only with `tipAsLine` (Q41). */
  readonly tip: boolean
  /**
   * The venue's part-payment department (ЧАСТИЧНИ ПЛАЩАНИЯ, Н-18 чл. 26а), set up by the venue in
   * its own POS: sold only in a sale with no table, with an amount of its own (`prepaymentSale`).
   */
  readonly partPayment?: boolean
}

/**
 * What an option adds to an item's price now (D222, #1482). Only the price read answers it: a row
 * is charged at its article's price alone, as it always was.
 */
export interface SimOption {
  readonly id: string
  priceMinor: number
}

export interface SimPaymentType {
  readonly id: string
  readonly name: string
  readonly kind: 'cash' | 'card'
}

export interface SimRow {
  readonly id: string
  readonly article: string
  readonly name: string
  /** Thousandths. */
  quantity: number
  readonly unitPriceMinor: number
  /** The row's own total. Never recomputed from quantity × price once split (rule 8). */
  amountMinor: number
  readonly note: string | null
  readonly options: readonly string[]
  readonly by: string
  readonly at: string
  readonly ref: string | null
  /** Waiting for approval at the bar (`approvalAtBar`, Q3, Q14): not on the bill yet. */
  pending: boolean
}

export interface SimPayment {
  readonly type: string
  readonly amountMinor: number
  /** The caller's reference for this payment, or null (Q20, S3). */
  readonly ref: string | null
  readonly by: string
  readonly at: string
}

export interface SimBill {
  readonly id: string
  /** The bill's table, or '' for a sale with no table (a prepayment's, `prepaymentSale`). */
  readonly table: string
  state: 'open' | 'closed'
  readonly openedAt: string
  readonly openedBy: string
  rows: SimRow[]
  /** A charge of the bill's own beside its rows (`billTotalDiffersFromLines`, Q37). */
  chargeMinor: number
  lockedBy: string | null
  payments: SimPayment[]
  receipt: {
    readonly number: string | null
    /** The address the electronic receipt was issued to (the POS's own record, not Restro's). */
    readonly email: string | null
    /** Whether the POS sent it itself, or returned its file to the caller. */
    readonly delivery: 'sent' | 'returned' | null
  } | null
  closedAt: string | null
  /** The service day it was opened in (`closeDay` starts the next). */
  readonly day: number
}

export interface SimTicketRow {
  readonly name: string
  readonly quantity: string
  readonly note: string | null
  readonly options: readonly string[]
}

/** One printed ticket at a bar. */
export interface SimTicket {
  readonly at: string
  readonly bar: string
  readonly table: string
  readonly bill: string
  readonly kind: 'order' | 'move' | 'sale'
  readonly by: string
  readonly rows: readonly SimTicketRow[]
}

export interface SimState {
  seq: number
  day: number
  training: boolean
  printerDown: boolean
  offline: string[]
  readonly logins: SimLogin[]
  readonly bars: SimBar[]
  readonly tables: SimTable[]
  readonly articles: SimArticle[]
  readonly options: SimOption[]
  readonly paymentTypes: SimPaymentType[]
  bills: SimBill[]
  tickets: SimTicket[]
  receiptSeq: number
  /** Answers of repeat-safe adds (`repeatSafeAdd`, Q15), by login and call reference. */
  repeats: Record<string, unknown>
}
