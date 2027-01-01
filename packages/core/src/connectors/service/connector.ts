// The POS-neutral service connector (spec #64, Implementation Decisions 1). The integration
// layer owns it; connector packages implement it. The platform only says "put these lines on
// this table's bill" and each connector does it the safest way its POS allows (D115); the saga,
// the queue per bar, the locks, the deadlines and the Log stay in the platform (D122 §8).
//
// Every POS id crosses inside a `PosRef` (rule 3); every write is a waiter's action (rule 7,
// D110; `SERVICE_WRITE_STEPS`); a timeout is `unknown` and a partial reading is incomplete.

import type { ServiceCapabilities } from './capabilities'
import type { PosRef } from './pos-ref'
import type {
  AddLinesRequest,
  AddLinesResult,
  Availability,
  ClosedBill,
  CloseEmptyBillRequest,
  CurrentPrices,
  CurrentPricesRequest,
  EmptyResult,
  Floor,
  IsolatedBill,
  IsolatedHandle,
  IsolateLinesRequest,
  IsolateLinesResult,
  IssuePrepaymentReceiptRequest,
  IssuePrepaymentReceiptResult,
  PayAndCloseRequest,
  PayAndCloseResult,
  ProbeResult,
  Reading,
  TableBills,
  UndoIsolateRequest,
  WriteOutcome,
} from './schemas'
import type { ServiceTimings } from './timings'

/**
 * The calls a second a connector with no figure of its own gets (`callsPerSecond`). Unknown for
 * every real POS: none has stated a limit yet. This is the cautious value the test POS's `cautious`
 * profile holds to, not a fact about any POS.
 */
export const CAUTIOUS_CALLS_PER_SECOND = 5

/** What the platform hands a connector on every call. */
export interface ServiceContext {
  /** The platform's clock (injected, so tests and the simulator share one). */
  now(): Date
  /** The seam's timings, from platform configuration (`SERVICE_TIMINGS`). */
  readonly timings: ServiceTimings
  /**
   * Waits for room in the login's per-second budget, shared by every call of the worker. A
   * connector asks once per call on the wire, right before it leaves, since one seam call may be
   * several. False when `signal` ended first: that call never left.
   */
  pace?(signal: AbortSignal): Promise<boolean>
}

/** The reading side: everything the platform asks without changing the POS. */
export interface ServiceReader {
  /** The connector kind (`integrations.kind`). */
  readonly kind: string
  /** What the POS lets Restro do and read (D122 §3), read at wiring time. */
  readonly capabilities: ServiceCapabilities
  /**
   * The calls a second one POS login may make, where the POS states a limit; left out, the worker
   * keeps to `CAUTIOUS_CALLS_PER_SECOND`.
   */
  readonly callsPerSecond?: number
  /** A cheap POS read through the same path as an order. Never writes (rule 7, D120). */
  probe(ctx: ServiceContext): Promise<ProbeResult>
  /** Tables, payment tables and, where the POS knows them, bars. */
  readFloor(ctx: ServiceContext): Promise<Reading<Floor>>
  /** The table's open POS bills with their lines, oldest first. */
  readTable(ctx: ServiceContext, table: PosRef): Promise<Reading<TableBills>>
  /** Item availability right before an order; present only where `itemAvailability` is declared. */
  readAvailability?(ctx: ServiceContext, items: readonly PosRef[]): Promise<Reading<Availability>>
  /**
   * What the POS charges now for these items and options (D222 point 5, #1482); present only where
   * `currentPrices` is declared. A complete answer prices every one asked, once; one that can't is
   * incomplete (rule 6). Used for that check alone, never written to the menu (rule 1).
   */
  readCurrentPrices?(
    ctx: ServiceContext,
    asked: CurrentPricesRequest,
  ): Promise<Reading<CurrentPrices>>
  /**
   * The bill on this table if it is closed, else null; present only where `readClosedBills` is
   * declared. Never a guess: a bill that can't be found is null, and null proves nothing.
   */
  readClosedBill?(ctx: ServiceContext, bill: IsolatedHandle): Promise<Reading<ClosedBill | null>>
}

/** The whole interface: the reads and the waiter-action writes. */
export interface ServiceConnector extends ServiceReader {
  /**
   * Add a sent order to the table's bill: the bill `chooseTargetBill` picks, or a new one where
   * allowed. A new one is named in the result where `firstItemsOpenBill` is declared (pay-first).
   */
  addLines(ctx: ServiceContext, request: AddLinesRequest): Promise<WriteOutcome<AddLinesResult>>
  /** Part 2: isolate the picked lines for paying (D122 §8 step 3). */
  isolateLines(
    ctx: ServiceContext,
    request: IsolateLinesRequest,
  ): Promise<WriteOutcome<IsolateLinesResult>>
  /**
   * Part 2: read the isolated bill back (the last check before close and capture), or the guests'
   * own bill on their own table, named by the same handle (D221).
   */
  readIsolated(ctx: ServiceContext, isolated: IsolatedHandle): Promise<Reading<IsolatedBill>>
  /**
   * Part 2: close the isolated bill, or the guests' own bill on their own table when the whole of
   * it is paid (D221), with its payment, the tip on the same bill and receipt where
   * `recordTipOnClose` is declared (D127); undeclared, a tip above 0 is refused before any write.
   * Adding the tip is part of taking the payment, as a waiter does at the till (D110). A second
   * close is refused. With a `receiptEmail` it asks the POS for the sale as an electronic receipt
   * (`electronicReceipt`, D127): the POS sends it, or, with `electronicReceiptFile`, the result
   * carries the POS's file for Restro to send. The result says which came of it
   * (`electronicReceipt`: `sent`, `file` or `not_issued`). Undeclared, an email is refused
   * `not_supported` before any write. The email goes nowhere but into that one call.
   *
   * With `payments` (D160 §3, #541) it closes once with one card payment each, every payment
   * carrying its reference, and one receipt: all of them or none. Two or more are refused
   * `not_supported` before any write where `closeWithSeveralPayments` is undeclared, and payments
   * that don't add up to the close (`closePaymentsProblem`) are refused `amount_mismatch`.
   *
   * With `billAsRead` (D221, #1465), where `closeRefusesChangedBill` is declared, the POS closes
   * only the bill that was read: one whose lines (by id), a line's quantity or amount, total or
   * paid sum differs is refused `bill_changed`, with nothing closed and nothing recorded. A change
   * of only the table, or of a line's item, options or note, is not noticed. Undeclared, it is
   * refused `not_supported` before any write.
   *
   * An item still waiting at the bar (`approvalAtBar`) is not on the bill yet: no reading shows it,
   * so `billAsRead` cannot name it and `bill_changed` is not promised for it. The caller keeps
   * clear of it instead: Restro closes a guests' own bill only while no order of the table is
   * waiting, on its way or unconfirmed (D221). What a POS does when such an item waits at the close
   * is a fact about that POS, read from its documentation and never assumed here.
   */
  payAndClose(
    ctx: ServiceContext,
    request: PayAndCloseRequest,
  ): Promise<WriteOutcome<PayAndCloseResult>>
  /** Part 2: put the isolated lines back on the real table. */
  undoIsolate(ctx: ServiceContext, request: UndoIsolateRequest): Promise<WriteOutcome<EmptyResult>>
  /**
   * Close one bill with nothing on it, present only where `closeEmptyBill` is declared (D221,
   * #1465): as a waiter clears an empty bill off a table. It takes no payment and prints no receipt.
   *
   * A bill already closed is `done`, however it was closed, so a second call with the same
   * reference is harmless, and it never touches a newer bill on that table. A bill the POS does not
   * have is refused `bill_changed`. A connector that cannot tell the two apart, because its POS
   * shows it open bills only, answers both with that refusal: it never says `done` for a bill it
   * cannot confirm existed. This is our rule, and says nothing of any one POS. After the refusal
   * the caller reads the table again and decides.
   *
   * A bill with a line (one at 0.00 too), a charge of its own, a payment or a line waiting for
   * staff is refused `bill_not_empty`; one that is not on `table` is refused `bill_changed`. A
   * refusal closes and changes nothing, neither that bill nor any other. A timeout is `unknown`:
   * read the table again.
   *
   * The conformance kit sets up a line, a line at 0.00 and a payment. A charge of the bill's own, a
   * line waiting for staff and a bill another device holds it cannot set up on every POS: each
   * connector tests those itself (`BillChange` in the kit's harness).
   */
  closeEmptyBill?(
    ctx: ServiceContext,
    request: CloseEmptyBillRequest,
  ): Promise<WriteOutcome<EmptyResult>>
  /**
   * A prepayment's receipt (D175), present only where `prepaymentReceipt` is declared: a sale of
   * its own, as a cashier rings up an advance at the counter (open a bill, add the one line, take
   * the payment, ask for the receipt; never a table's bill, never an item, price or setting). It
   * is made once: a timeout is `unknown` and is never tried again, since a second sale is a
   * second receipt. With a `receiptEmail` (where `electronicReceipt` is declared) the receipt is
   * electronic, as a close's (`electronicReceipt`: `sent`, `file` or `not_issued`).
   */
  issuePrepaymentReceipt?(
    ctx: ServiceContext,
    request: IssuePrepaymentReceiptRequest,
  ): Promise<WriteOutcome<IssuePrepaymentReceiptResult>>
}
