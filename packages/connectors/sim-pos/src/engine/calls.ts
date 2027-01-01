// The calls the simulated POS answers for an outside app: POS-shaped, not Restro-shaped (#51
// design §2.1). List tables and bars, read a table's bills and a bill's rows, add rows, move rows
// to a table, void a row, close a bill with a payment, and (where switched on) a one-call sale.
// The wire (`../wire`) maps HTTP onto these; amounts here are minor units, quantities text.

export interface RowIn {
  readonly article: string
  readonly quantity: string
  readonly note: string | null
  readonly options: readonly string[]
  /** The caller's reference on the row (`lineCarriesCallerRef`, Q15). */
  readonly ref: string | null
  /** An amount, only for the tip article (`tipAsLine`, Q41). Restro never sends a price (rule 5). */
  readonly amountMinor: number | null
}

export interface PaymentIn {
  /** A payment type id, or null for the login's default (Q26). */
  readonly type: string | null
  readonly amountMinor: number
  /** The caller's reference for this payment, read back on the closed bill (Q20, S3). */
  readonly ref?: string | null
}

/** A bill as the caller read it (`closeRefusesChangedBill`, Q4): the rows in any order. */
export interface BillReadIn {
  readonly total: number
  readonly paid: number
  readonly rows: readonly {
    readonly id: string
    readonly quantity: string
    readonly amount: number
  }[]
}

export type SimCall =
  | { readonly method: 'ping' }
  | { readonly method: 'listTables'; readonly page: number }
  | { readonly method: 'listBars'; readonly page: number }
  | {
      /** What the named articles and options cost now (`readsCurrentPrices`, Q43). */
      readonly method: 'listPrices'
      readonly articles: readonly string[]
      readonly options: readonly string[]
      readonly page: number
    }
  | {
      readonly method: 'listBills'
      readonly table: string
      readonly state: 'open' | 'closed'
      readonly page: number
    }
  | { readonly method: 'listOpenBills'; readonly page: number }
  | { readonly method: 'listRows'; readonly bill: string; readonly page: number }
  | {
      readonly method: 'addRows'
      readonly table: string
      /** The bill to add to, or `new` to open one. */
      readonly bill: string
      readonly rows: readonly RowIn[]
      /** The call's reference (`repeatSafeAdd`, Q15). */
      readonly ref: string | null
    }
  | {
      readonly method: 'moveRows'
      readonly bill: string
      readonly rows: readonly { readonly row: string; readonly quantity: string | null }[]
      /** The table to move to: onto its bill (opened if none), a named bill, or a `new` one. */
      readonly to: { readonly table: string; readonly bill: string | null }
    }
  | {
      readonly method: 'voidRow'
      readonly bill: string
      readonly row: string
      readonly quantity: string | null
    }
  | {
      readonly method: 'closeBill'
      readonly bill: string
      readonly payments: readonly PaymentIn[]
      readonly note: string | null
      readonly receiptEmail: string | null
      /**
       * A booking's advance taken off the bill on this close (`prepaymentDiscountOnClose`, M4,
       * D181): one row of the part-payment article at minus the amount. Absent or null for none.
       */
      readonly advance?: { readonly article: string; readonly amountMinor: number } | null
      /**
       * The bill as the caller read it, before the tip and the advance of this close
       * (`closeRefusesChangedBill`, Q4): a bill that is no longer that one is refused. Absent or
       * null: closed as it stands.
       */
      readonly asRead?: BillReadIn | null
      /**
       * A tip added as a row in the same step (`tipAsLine`, Q41), only on a close that carries
       * `asRead`: a tip row added by a call of its own would be a change of the bill itself.
       */
      readonly tip?: {
        readonly article: string
        readonly amountMinor: number
        readonly ref: string | null
      } | null
    }
  /** A bill with nothing on it, closed with no payment and no receipt (`closeEmptyBill`, Q30). */
  | { readonly method: 'closeEmptyBill'; readonly bill: string; readonly table: string }
  | {
      readonly method: 'sale'
      /** The table, or null for a sale with no table: a prepayment's (`prepaymentSale`, M1). */
      readonly table: string | null
      readonly rows: readonly RowIn[]
      readonly payments: readonly PaymentIn[]
      /** The guest's email for an electronic receipt (`electronicReceipt`, Q38). */
      readonly receiptEmail: string | null
    }

export type SimMethod = SimCall['method']

/** The calls that change nothing: the read allowlist. Every other call is a write. */
export const READ_METHODS: ReadonlySet<SimMethod> = new Set<SimMethod>([
  'ping',
  'listTables',
  'listBars',
  'listPrices',
  'listBills',
  'listOpenBills',
  'listRows',
])

export function isReadMethod(method: SimMethod): boolean {
  return READ_METHODS.has(method)
}

/** One page of a list: the page asked for, how many pages, how many items in all. */
export type Page<T> = {
  readonly page: number
  readonly pages: number
  readonly count: number
  readonly items: readonly T[]
}
