// What a connector hands the conformance kit (#51 design §5): the connector, a view of its POS
// (the calls it made, and a state digest where the POS has one), faults the kit can switch on, a
// waiter driver for the write checks, and the connector package's waiter-action declaration.
// POS-neutral: a connector's harness may replay recordings over MSW or drive a simulated engine.

import type { ServiceConnector, ServiceReader } from '../connector'
import type { PosRef } from '../pos-ref'
import type { CurrentPrices, CurrentPricesRequest, PosBill, TableBills } from '../schemas'
import type { ServiceTimings } from '../timings'
import type { WaiterActionDeclaration } from '../waiter-actions'

/** One call the connector made to its POS, as the harness saw it on the wire. */
export interface PosCall {
  /** The POS's name for the call (a method or a path). */
  readonly name: string
  /** Whether the call can change the POS: anything not on the connector's read allowlist. */
  readonly write: boolean
}

/** The harness's view of the POS. */
export interface ConformancePos {
  /** Back to the starting state: faults off, calls forgotten. */
  reset(): void | Promise<void>
  /** Every POS call since the last reset, in order. */
  calls(): readonly PosCall[]
  /** A digest of the POS's whole state, where the harness holds one (the simulated POS). */
  digest?(): string | Promise<string>
}

/** Faults the kit switches on; `reset` switches them off. */
export interface ConformanceFaults {
  /** Every POS call from now on hangs and never answers. */
  stall(): void
  /**
   * From the `n`th read call after this one on (1-based), every read fails with an error answer;
   * the reads before it answer. The kit runs it for each read a whole reading takes, so a reading
   * that drops a failed page and returns the rest as complete is caught (rule 6). Later reads
   * fail too, so a connector that retries a failed page is not mistaken for one that drops it.
   */
  failReadsFrom(n: number): void
  /** The POS refuses the login's credentials, where the harness can say so. */
  refuseLogin?(): void
}

/** The faults the write checks need beyond the read checks. */
export interface WriteFaults extends ConformanceFaults {
  /** Every write from now on hangs and never answers; reads still answer. */
  stallWrites(): void
  /**
   * The next write lands, then hangs and never answers; later calls answer. Where the harness
   * has it, a retried close with a tip is checked (D115).
   */
  stallNextWrite?(): void
}

/** A table to read and what its reading must be, or why the harness has none. */
export type TableScenario =
  | { readonly ref: PosRef; readonly expected: TableBills }
  | { readonly none: string }

/** What the read checks and the waiter-action guard need. */
export interface ReadHarness {
  /** The connector's name in test titles. */
  readonly name: string
  readonly connector: ServiceReader
  readonly pos: ConformancePos
  readonly faults: ConformanceFaults
  readonly table: TableScenario
  /** Items for the availability read, where `itemAvailability` is declared. */
  readonly items?: readonly PosRef[]
  /** Items and options with a known price, where `currentPrices` is declared. */
  readonly prices?: {
    readonly asked: CurrentPricesRequest
    /** What the POS holds for them, in any order. */
    readonly expected: CurrentPrices
  }
  /** The connector package's write module, as `import * as write from '…'`. */
  readonly writeModule: Readonly<Record<string, unknown>>
  /** Its declaration: each export of the write module and the waiter actions it performs. */
  readonly waiterActions: WaiterActionDeclaration
  /** The clock handed to the connector. Default: the real clock. */
  readonly now?: () => Date
}

/**
 * A change staff make to an open bill that leaves its total alone, so comparing totals is not
 * enough. Each one shows in another part of the bill as read (`billAsRead`):
 *
 *   - `free_line`: a line added at 0.00 (one line more);
 *   - `swapped_line`: one line taken off, another put on for the same amount (a line's id);
 *   - `same_line`: the first line's quantity changes, its id and its amount stay (a quantity);
 *   - `payment`: staff take a payment for less than half of what is due, so the bill stays open
 *     (what is paid); on a bill with no lines, a payment of any amount above 0.
 *
 * What the kit does not set up, because not every front end can make it on request: a line's
 * amount or the bill's total changed alone, a charge of the bill's own, a line waiting for staff,
 * and a bill held by another device. A connector that declares `closeRefusesChangedBill` or
 * `closeEmptyBill` tests those itself, in its own package.
 */
export type BillChange = 'free_line' | 'swapped_line' | 'same_line' | 'payment'

/** A change set to land just before one of the connector's writes. */
export interface ArmedChange {
  /**
   * True once the change is on the bill. False where that write never came, or the bill was closed
   * by then: staff then had nothing to change, and the close is held to an unchanged bill's.
   */
  landed(): boolean
}

/** A waiter at the POS's front end, setting up what each write check needs. */
export interface WaiterDriver {
  /** A table with no open POS bill. */
  emptyTable(): Promise<PosRef>
  /** An item that can be sold now. */
  sellableItem(): Promise<PosRef>
  /** Opens a POS bill with one line, as staff or through Restro's own login, at `openedAt`. */
  openBill(
    table: PosRef,
    options: { readonly openedAt: Date; readonly byRestro: boolean },
  ): Promise<PosRef>
  /** A payment table, where the POS isolates by moving lines to a table (`moveLinesToTable`); else null. */
  paymentTable(): Promise<PosRef | null>
  /**
   * Staff take the payment of an open bill and close it, now. A harness whose connector declares
   * `closeEmptyBill` but takes no payment itself (`closeWithPaymentType`) must have it: the check of
   * a bill already closed fails without it.
   */
  closeBill?(bill: PosRef): Promise<void>
  /** Closes the bill right before the connector's next write lands, where the harness can. */
  closeBillBeforeNextWrite?(bill: PosRef): void
  /**
   * Staff change the bill right before the connector's `nth` write from now (1-based) lands. The
   * checks land it before each write of a close in turn, so an earlier write cannot use the change
   * up and leave the last one unchecked. A harness whose connector declares
   * `closeRefusesChangedBill` or `closeEmptyBill` must have it: those checks fail without it.
   */
  changeBillBeforeWrite?(bill: PosRef, change: BillChange, nth: number): ArmedChange
  /**
   * The changes this POS's front end cannot make, each with the reason. The suite then lists that
   * check as not run, with the reason, and the connector's own package tests the case where the POS
   * has it. `free_line` and `swapped_line` are every waiter's work, so neither can be left out.
   */
  readonly cannotMake?: Readonly<Partial<Record<'same_line' | 'payment', string>>>
  /**
   * A closed POS bill as the till shows it: its lines and its total, null where it is not closed.
   * The tip check needs it where `recordTipOnClose` is declared (D127); the interface reads no
   * closed bill, so the waiter looks.
   */
  closedBill?(bill: PosRef): Promise<PosBill | null>
  /**
   * The card payments a closed POS bill's receipt lists, as the till shows them: each one's amount
   * and the reference it carries, null where the bill is not closed. The several-payments check
   * needs it where `closeWithSeveralPayments` is declared (D160 §3, #541), and the check that an
   * empty bill closes with no payment fails without it where `closeEmptyBill` is (D221).
   */
  closedPayments?(
    bill: PosRef,
  ): Promise<readonly { readonly amountMinor: number; readonly ref: string | null }[] | null>
}

/** What the write checks need beyond the read checks. */
export interface WriteHarness extends ReadHarness {
  readonly connector: ServiceConnector
  readonly faults: WriteFaults
  readonly waiter: WaiterDriver
}

/**
 * The kit's own timings: small, so a stalled call ends quickly. They are handed to the connector
 * in its context, which proves it takes its timings from the platform, not from a constant.
 */
export const KIT_TIMINGS: ServiceTimings = Object.freeze({
  probeBudgetMs: 200,
  readTimeoutMs: 300,
  writeTimeoutMs: 300,
  readBackWindowMs: 1_000,
})

/** How much later than its timing a stalled call may answer before the kit calls it hung. */
export const KIT_MARGIN_MS = 1_500
