// What becomes of a bill whose items were all paid from the phones (ticket #1465, D221). A payment
// takes a guest's items off the table's bill, so once the last one is done the bill stands empty and
// open in the POS. This is the one place that decides what Restro does with it. Pure: no I/O, no POS
// named; `reading.record` asks it once per complete reading, with what the database says at that
// moment, so a worker's restart loses nothing.
//
// - `nothing`: not Restro's to close. The table goes on as it always did.
// - `wait`: it is Restro's to close, but not now. The visit stays open and the next reading decides.
// - `close`: ask the POS to close it now. The visit stays open until a reading shows the bill gone.
// - `staff`: Restro can't close it, so a person is asked to, once for each time it was emptied. The
//   visit ends as it always did.
//
// Only a bill a payment took items from is ever looked at: one a waiter emptied, or opened for the
// next guests, was touched by no payment. An item whose money was not taken and which is not proven
// back on the bill stops everything here: its own alert tells staff, and closing the bill would hide it.
//
// A whole bill paid on the guests' own table (part 3 of the ticket) comes here too. There the payment
// closes the bill itself and no line leaves it, so it is a second way for a bill to be Restro's to
// close: its facts join `EmptiedBillFacts`, and the rows about payments and orders hold for it as they are.

import { ADD_TRIES } from './send-timings'

/** The step of a payment that is a try at closing the guests' emptied bill; its answer, on the `attempting` row, is that bill's own id. */
export const CLOSE_EMPTY_BILL_STEP = 'closeEmptyBill'
/** The step of a payment that is a try at closing the empty bill it left on its payment table. */
export const CLOSE_PAYMENT_BILL_STEP = 'closePaymentBill'

/**
 * How an emptied bill gets closed at this POS, as its connector declares it: the POS closes it by
 * itself, Restro asks for it, or only a person can. A POS that declares neither is `staff`.
 */
export const EMPTIED_BILL_CLOSES = ['itself', 'by_call', 'staff'] as const
export type EmptiedBillCloses = (typeof EMPTIED_BILL_CLOSES)[number]

/** The refusal of a POS that is busy: it looked at nothing. */
export const BUSY_ANSWER = 'busy'
/** Tries at the POS, or readings that still show a bill it should have closed, before staff are asked. */
export const EMPTIED_BILL_TRIES = ADD_TRIES
/**
 * Answers that make a call no try: it never left Restro, or the POS was busy and looked at nothing.
 * The bill is asked about again at the next reading (on a payment table, after the usual pause), a
 * busy POS up to `EMPTIED_BILL_BUSY` times.
 */
export const NO_TRY_ANSWERS: readonly string[] = ['no_turn', BUSY_ANSWER]
/**
 * How often the POS may say it is busy about one bill before staff are asked, as after the refused
 * tries: busy for that long is not a moment any more, and without an end the table's visit would
 * never end. The guests' bill is asked about once a reading, so this is some minutes.
 */
export const EMPTIED_BILL_BUSY = 10

/** The connector's two declared facts as the one word the decision needs. */
export function emptiedBillCloses(capabilities: {
  readonly emptiedBillClosesItself?: boolean | undefined
  readonly closeEmptyBill?: boolean | undefined
}): EmptiedBillCloses {
  if (capabilities.emptiedBillClosesItself === true) return 'itself'
  return capabilities.closeEmptyBill === true ? 'by_call' : 'staff'
}

/** Where a payment that takes items off a bill stands, as far as the bill is concerned. */
export type PaymentStanding =
  /** Not moved anything yet: the guest is still at their phone, or it waits for its turn. */
  | 'starting'
  /** On its way: its items may be on a payment table, its card may still be charged or let go. */
  | 'open'
  /** Final, and its money was taken. */
  | 'paid'
  /** Final without money, and its items were seen back on the bill (or never left it). */
  | 'returned'
  /** Final without money, and nothing shows its items back. */
  | 'stranded'

const STARTING = new Set(['requested', 'priced', 'awaiting_guest', 'held', 'queued'])
const OPEN = new Set(['isolated', 'entered', 'checked', 'closed', 'cancelling'])

export function paymentStanding(payment: {
  readonly state: string
  readonly capturedMinor: number | null
  readonly linesBackAt: Date | null
  readonly paymentTableId: string | null
}): PaymentStanding {
  if (STARTING.has(payment.state)) return 'starting'
  if (OPEN.has(payment.state)) return 'open'
  // Unconfirmed still holds its payment table until a person answers: its card may yet be charged.
  if (payment.state === 'unconfirmed' && payment.paymentTableId !== null) return 'open'
  if (payment.state === 'captured' || payment.capturedMinor !== null) return 'paid'
  if (payment.state === 'released' || payment.linesBackAt !== null) return 'returned'
  return 'stranded'
}

/** What decides about one bill of the table, read under the table's locks. */
export interface EmptiedBillFacts {
  /** The reading is complete: a partial one concludes nothing (rule 6). */
  readonly complete: boolean
  /** How many lines the bill has at this reading. */
  readonly lines: number
  /** Every payment that took lines from this very bill in this visit. Empty: Restro never touched it. */
  readonly takenBy: readonly PaymentStanding[]
  /** An order of this visit waits or is on its way. */
  readonly orderOpen: boolean
  /** An order of this visit is unconfirmed and nobody has dealt with it. */
  readonly orderUnconfirmed: boolean
  /** Staff were already asked to close this bill since it last held a line: never twice for that. */
  readonly asked: boolean
  /** Nothing of Restro's is writing to the table now (its slot). */
  readonly slotFree: boolean
  readonly closes: EmptiedBillCloses
  /** Tries so far at this bill, or, where the POS closes it by itself, readings that showed it open. */
  readonly tries: number
  /** How often the POS answered that it is busy since payments last emptied this bill. */
  readonly busy: number
}

export type EmptiedBillDecision =
  | {
      readonly do: 'nothing'
      readonly because:
        | 'incomplete'
        | 'has_lines'
        | 'no_payment'
        | 'lines_not_back'
        | 'not_paid'
        | 'staff_asked'
    }
  | {
      readonly do: 'wait'
      readonly because: 'payment_open' | 'order_open' | 'table_busy' | 'closes_itself'
    }
  | { readonly do: 'close' }
  | { readonly do: 'staff' }

/** What Restro does with one bill of the table at this reading. */
export function decideEmptiedBill(facts: EmptiedBillFacts): EmptiedBillDecision {
  if (!facts.complete) return { do: 'nothing', because: 'incomplete' }
  if (facts.lines > 0) return { do: 'nothing', because: 'has_lines' }
  const has = (standing: PaymentStanding) => facts.takenBy.includes(standing)
  if (facts.takenBy.length === 0) return { do: 'nothing', because: 'no_payment' }
  if (has('open')) return { do: 'wait', because: 'payment_open' }
  if (has('stranded')) return { do: 'nothing', because: 'lines_not_back' }
  if (!has('paid')) return { do: 'nothing', because: 'not_paid' }
  if (facts.asked) return { do: 'nothing', because: 'staff_asked' }
  if (has('starting')) return { do: 'wait', because: 'payment_open' }
  // An unconfirmed order may be on this bill after all, so Restro does not close it, nor count on the
  // POS to. Where only a person can, waiting wins nothing: they see the bill when they close it.
  if (facts.orderOpen || (facts.orderUnconfirmed && facts.closes !== 'staff')) {
    return { do: 'wait', because: 'order_open' }
  }
  if (!facts.slotFree) return { do: 'wait', because: 'table_busy' }
  if (facts.closes === 'staff') return { do: 'staff' }
  if (facts.tries >= EMPTIED_BILL_TRIES || facts.busy >= EMPTIED_BILL_BUSY) return { do: 'staff' }
  return facts.closes === 'by_call' ? { do: 'close' } : { do: 'wait', because: 'closes_itself' }
}

/** True when the decision keeps the visit open until a later reading. */
export function holdsVisit(decision: EmptiedBillDecision): boolean {
  return decision.do === 'wait' || decision.do === 'close'
}
