// What a connector declares its POS lets Restro do or read during service (D122 §3, D124 §2 and
// §3). A venue setting or a guest feature that depends on one appears only where it is declared,
// and the conformance kit runs each check only where its capability is declared, otherwise the
// declared fallback. Restro checks none of them at setup. Undeclared means "not claimed": the
// cautious answer, never "unknown, so assume yes".

import { z } from 'zod'

/**
 * The capabilities, each with the decision that lists it. The key is the code name; the comment
 * is D122 §3's wording.
 */
export const SERVICE_CAPABILITIES = [
  /** Approval at the bar (D116, D122 §3). */
  'approvalAtBar',
  /** Who entered a line: a reading tells Restro's own lines from staff lines (D115's read-back). */
  'whoEnteredLine',
  /** Move lines to another table (the payment table of a one-bill POS, D122 §8). */
  'moveLinesToTable',
  /** Move part of a line's quantity. */
  'movePartOfLineQuantity',
  /** Which bar a table belongs to (optional since D124 §1: never a made-up bar). */
  'tableBar',
  /** Several bills on one table. */
  'severalBillsPerTable',
  /**
   * First items open a bill: a sent order may open a POS bill on a table with none (D122 §4).
   * Declared, `addLines` that opens one returns its reference (pay-first, D127, #113).
   */
  'firstItemsOpenBill',
  /** Read closed bills (`readClosedBill`: D127's third proof of a close). */
  'readClosedBills',
  /** Notes and options reach the ticket. */
  'notesReachTicket',
  /** Receipt number on close. */
  'receiptNumberOnClose',
  /**
   * The close takes the guest's email and asks the POS to issue the sale as an electronic receipt
   * from the venue's fiscal device (D127, #186). The POS sends it itself, unless
   * `electronicReceiptFile` is also declared. Undeclared, a close with an email is refused
   * `not_supported` before any write, and no email field is offered. No real POS declares it
   * until its provider confirms it (Q84: #48, #804).
   */
  'electronicReceipt',
  /**
   * With `electronicReceipt`: the close does not send the receipt but returns the POS's own file,
   * which Restro sends unchanged through its email service (D127, #186). Never without
   * `electronicReceipt`.
   */
  'electronicReceiptFile',
  /** Training mode: the POS has one (the probe then reports the current mode, D124 §5). */
  'trainingMode',
  /** Close a bill with a chosen payment type. */
  'closeWithPaymentType',
  /**
   * Close one bill with several card payments: one close, one fiscal receipt listing each payment,
   * each carrying Restro's own reference, read back on the closed bill (D160 §3, #541). Undeclared,
   * a close with two or more payments is refused `not_supported` before any write.
   */
  'closeWithSeveralPayments',
  /** Open, pay and close a sale in one call (pay-first). */
  'openPayCloseInOneCall',
  /** Item availability right before an order (D122 §4, Stock): `readAvailability` exists. */
  'itemAvailability',
  /**
   * The current prices of a few items and options, asked right before an order goes in (D222
   * point 5, #1482): `readCurrentPrices` exists. Undeclared, the order goes in at the newest price
   * Restro has read, and the bill shows the POS's own. No real POS declares it until its official
   * documents state such a read, and that the price it gives is the one the POS would charge now.
   */
  'currentPrices',
  /** Restro's own reference on a line, read back (C21). */
  'ownLineReference',
  /** A repeated add creates nothing (C20). */
  'idempotentAdd',
  /** Add to a staff-opened bill (D124 §3); undeclared, a sent order joins only Restro's own. */
  'addToStaffOpenedBill',
  /** A reading gives each POS bill's opening time (D124 §2: else "never yesterday's bill" can't be checked). */
  'billOpeningTime',
  /**
   * A tip on close lands on the same POS bill and fiscal receipt, the connector's own way: a tip
   * field, or one tip line in tax group А with no VAT (D127, design §10). Undeclared, a close
   * with a tip above 0 is refused `not_supported` before any write, and no tip is offered.
   */
  'recordTipOnClose',
  /**
   * Issue a prepayment's receipt (D175, #585): when a booking's prepayment is taken, a sale of its
   * own, as a cashier rings up an advance: a separate bill (never a table's), one line of the
   * amount in the venue's part-payment department (Н-18 чл. 26а), the card payment, and the bill
   * closed with its receipt (`issuePrepaymentReceipt`). The venue sets the department up in its
   * POS; Restro never creates it. With `electronicReceipt` the guest's email goes with it.
   * Undeclared, the till to-do is the only path. No real POS declares it until its provider has
   * confirmed, in writing, a sale with no table (M1) and a device reachable at that hour (M3).
   */
  'prepaymentReceipt',
  /**
   * Take a booking's prepayment off the table's bill on the close (D181, #682): the close request
   * carries the advance (`advanceMinor`) and the POS puts it on the closed bill as one discount
   * line equal to the advance, the way a waiter applies a booking's advance at the close (Н-18
   * чл. 26а: the final receipt shows what was already paid). The closed bill read back shows it
   * (`ClosedBill.advanceMinor`). Undeclared, a close with an advance above 0 is refused
   * `not_supported` before any write, and the venue cannot turn the deduction on. No real POS
   * declares it until its provider has confirmed, in writing, that its API applies the discount (M4).
   */
  'advanceDiscountOnClose',
  /**
   * What happens to an emptied bill, first answer of three (D221, #1465): the POS closes a bill
   * itself once its last line has moved away, so Restro only checks that it is gone. Never declared
   * together with `closeEmptyBill`: they are two answers to one question. Neither declared is the
   * third answer, and what an unknown gives: the bill may stay open, Restro closes nothing, and
   * staff close it at the till. No real POS declares either until its official documents or its
   * provider say so.
   */
  'emptiedBillClosesItself',
  /**
   * What happens to an emptied bill, second answer (D221, #1465): it stays open, and an outside app
   * can close it with no payment and no receipt (`closeEmptyBill` exists exactly where this is
   * declared).
   */
  'closeEmptyBill',
  /**
   * The POS refuses a close whose bill changed since it was read (D221, #1465): the close carries
   * the bill as it was read (`billAsRead`), the POS compares it in the same step that closes, and a
   * bill that is no longer that one is refused `bill_changed` with nothing closed or recorded.
   * Declared only with `closeWithPaymentType`, the call it is about.
   * Undeclared, a close carrying `billAsRead` is refused `not_supported` before any write, so
   * Restro never takes an unchecked close for a checked one. A reading by the connector just before
   * the close is not this: a line can be added in between. No real POS declares it until its
   * official documents or its provider say so.
   */
  'closeRefusesChangedBill',
] as const

/** One service capability. */
export type ServiceCapability = (typeof SERVICE_CAPABILITIES)[number]

/** A connector's declaration: every capability, true or false. */
export type ServiceCapabilities = { readonly [C in ServiceCapability]: boolean }

/** Zod schema of a declaration: every key present, nothing else. */
export const ServiceCapabilitiesSchema = z.strictObject(
  Object.fromEntries(SERVICE_CAPABILITIES.map((name) => [name, z.boolean()])) as {
    [C in ServiceCapability]: z.ZodBoolean
  },
)

/** A declaration with nothing claimed, to spread the true ones over. */
export const NO_SERVICE_CAPABILITIES: ServiceCapabilities = Object.freeze(
  Object.fromEntries(SERVICE_CAPABILITIES.map((name) => [name, false])) as ServiceCapabilities,
)
