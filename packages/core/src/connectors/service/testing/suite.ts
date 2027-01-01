// The connector conformance suite (#51 design §5; spec #64, Testing Decisions 2). It registers
// Vitest tests, so call it at the top level of a connector's `*.test.ts`:
//
//   - `serviceReadSuite(harness)`: the waiter-action guard, the probe (writes nothing) and the
//     read checks; every connector, including one that only reads its recordings so far;
//   - `serviceConnectorSuite(harness)`: all of the above plus the write checks, for a connector
//     that implements the whole interface (the simulated POS, #68), the checks on closing bills
//     among them (`checks-close.ts`, D221): an emptied bill, a changed bill, a guests' own table.
//
// A check whose capability is not declared checks the declared fallback instead; a check the
// harness cannot feed (no table scenario) is registered as a todo with the harness's reason, so a
// gap shows in the test report rather than passing silently.

import { describe, expect, it } from 'vitest'
import {
  changedBillCheck,
  changedBillUndeclaredCheck,
  closeBillWithLinesCheck,
  closeChecksNotRun,
  closeEmptyBillAgainCheck,
  closeEmptyBillCheck,
  closeEmptyBillClosedRefCheck,
  closeEmptyBillNoAnswerCheck,
  closeEmptyBillNoReceiptCheck,
  closeEmptyBillUnknownCheck,
  closeEmptyBillWrongTableCheck,
  emptiedBillCheck,
  ownTableCloseCheck,
  showsReceipts,
} from './checks-close'
import {
  availabilityCheck,
  type Check,
  capabilitiesCheck,
  currentPricesCheck,
  currentPricesFailedPartCheck,
  currentPricesTimeoutCheck,
  currentPricesUnknownItemCheck,
  floorCheck,
  floorFailedPartCheck,
  floorTimeoutCheck,
  probeAnswersWithoutWritingCheck,
  probeRefusedCheck,
  probeTimeoutCheck,
  tableCheck,
  tableFailedPartCheck,
} from './checks-read'
import {
  advanceOnCloseCheck,
  closedBillCheck,
  electronicReceiptCheck,
  emptyTableCheck,
  excludedBillCheck,
  groupIsolateCheck,
  isolationRoute,
  newBillReferenceCheck,
  oldestBillCheck,
  paymentRouteCheck,
  severalPaymentsCheck,
  staffBillCheck,
  tipOnCloseCheck,
  tipRetryCheck,
  writesAreDeclaredCheck,
  writeTimeoutCheck,
  yesterdaysBillCheck,
} from './checks-write'
import { waiterActionProblems } from './guard'
import type { ReadHarness, WriteHarness } from './harness'

const SLOW = 10_000

function check<H>(title: string, run: Check<H>, harness: H): void {
  it(
    title,
    async () => {
      expect(await run(harness)).toStrictEqual([])
    },
    SLOW,
  )
}

export function serviceReadSuite(harness: ReadHarness): void {
  describe(`${harness.name}: service connector conformance, reads`, () => {
    it('every exported write is a waiter action (D110), and nothing reaches the POS past the seam', () => {
      expect(
        waiterActionProblems(harness.connector, harness.writeModule, harness.waiterActions),
      ).toStrictEqual([])
    })
    check(
      'declares every capability, and offers availability exactly where declared',
      capabilitiesCheck,
      harness,
    )
    check(
      'the probe answers on a healthy POS and writes nothing',
      probeAnswersWithoutWritingCheck,
      harness,
    )
    check(
      'a stalled probe is unknown within its budget, never refused, and writes nothing',
      probeTimeoutCheck,
      harness,
    )
    if (harness.faults.refuseLogin === undefined) {
      it.todo(
        'a refused login probes as refused, scoped to the login (the harness cannot refuse a login)',
      )
    } else {
      check(
        'a refused login probes as refused, scoped to the login, and writes nothing',
        probeRefusedCheck,
        harness,
      )
    }
    check(
      'the floor reads complete, with no made-up bar and no POS id outside a PosRef',
      floorCheck,
      harness,
    )
    check('a floor read with a failed part is incomplete (rule 6)', floorFailedPartCheck, harness)
    check('a stalled floor read is incomplete within the read timeout', floorTimeoutCheck, harness)
    if ('none' in harness.table) {
      it.todo(`a table reads complete, grouped per POS bill: ${harness.table.none}`)
      it.todo(`a table read with a failed part is incomplete: ${harness.table.none}`)
    } else {
      check(
        'a table reads complete, grouped per POS bill, exactly as the POS holds it',
        tableCheck,
        harness,
      )
      check('a table read with a failed part is incomplete (rule 6)', tableFailedPartCheck, harness)
    }
    if (harness.connector.capabilities.itemAvailability) {
      check('availability answers every asked item and writes nothing', availabilityCheck, harness)
    }
    if (harness.connector.capabilities.currentPrices) {
      check(
        'current prices: each asked item and option once, at the POS’s own price, nothing written',
        currentPricesCheck,
        harness,
      )
      check(
        'a current-prices read with a failed part is incomplete (rule 6)',
        currentPricesFailedPartCheck,
        harness,
      )
      check(
        'current prices of an item the POS does not know are incomplete, never a guess',
        currentPricesUnknownItemCheck,
        harness,
      )
      check(
        'a stalled current-prices read is incomplete within the read timeout',
        currentPricesTimeoutCheck,
        harness,
      )
    }
  })
}

export function serviceConnectorSuite(harness: WriteHarness): void {
  serviceReadSuite(harness)
  describe(`${harness.name}: service connector conformance, writes`, () => {
    check(
      'a sent order on an empty table opens a bill where allowed, else needs_first_item',
      emptyTableCheck,
      harness,
    )
    if (harness.connector.capabilities.firstItemsOpenBill) {
      check(
        'a sent order on an empty payment table names the bill it opened, and a reading finds it (pay-first)',
        newBillReferenceCheck,
        harness,
      )
    }
    check('a sent order joins the oldest POS bill of tonight', oldestBillCheck, harness)
    check(
      'a sent order joins a staff-opened bill only where declared (D124 §3)',
      staffBillCheck,
      harness,
    )
    if (harness.connector.capabilities.billOpeningTime) {
      check(
        'a sent order never joins a POS bill from before the service day (D124 §2)',
        yesterdaysBillCheck,
        harness,
      )
    }
    check('a sent order never joins a POS bill under payment', excludedBillCheck, harness)
    if (harness.waiter.closeBillBeforeNextWrite === undefined) {
      it.todo(
        'a sent order onto a bill closed meanwhile is refused for that bill (the harness cannot close it)',
      )
    } else {
      check(
        'a sent order onto a bill closed meanwhile is refused for that bill',
        closedBillCheck,
        harness,
      )
    }
    check(
      'a sent order under stalled writes is unknown within the write timeout, never refused, written once',
      writeTimeoutCheck,
      harness,
    )
    check(
      'the read steps (table, floor, isolated bill) write nothing',
      writesAreDeclaredCheck,
      harness,
    )
    check(
      'the payment route, by capability: isolating moves exactly the pick, undo, close once',
      paymentRouteCheck,
      harness,
    )
    if (isolationRoute(harness.connector.capabilities) === 'payment_table') {
      check(
        "one payment over several tables: each table's picks join the payment's bill, and each line goes back to its own table",
        groupIsolateCheck,
        harness,
      )
    }
    check(
      "a whole bill is paid and closed on the guests' own table, and a second close is refused",
      ownTableCloseCheck,
      harness,
    )
    if (harness.connector.capabilities.closeRefusesChangedBill) {
      check(
        'a close with the bill as read is refused bill_changed once a line, its quantity or what is paid changed, nothing closed or recorded',
        changedBillCheck,
        harness,
      )
    } else {
      check(
        'a close with the bill as read is refused not_supported before any write (closeRefusesChangedBill undeclared)',
        changedBillUndeclaredCheck,
        harness,
      )
    }
    check(
      'an emptied bill does what is declared: closes by itself, or stays open and empty until closed',
      emptiedBillCheck,
      harness,
    )
    if (harness.connector.capabilities.closeEmptyBill) {
      check('an empty bill closes, with no payment', closeEmptyBillCheck, harness)
      if (showsReceipts(harness.connector.capabilities)) {
        check('an empty bill closes with no receipt', closeEmptyBillNoReceiptCheck, harness)
      }
      check(
        'closing a bill already closed is done, or refused bill_changed where the POS cannot tell',
        closeEmptyBillAgainCheck,
        harness,
      )
      check(
        "a closed bill's ref never closes the new bill on its table",
        closeEmptyBillClosedRefCheck,
        harness,
      )
      check(
        'a bill the POS does not have is refused bill_changed, never done, and no open bill moves',
        closeEmptyBillUnknownCheck,
        harness,
      )
      check(
        'a bill with a line, one at 0.00 included, or a payment is refused bill_not_empty and left as it was',
        closeBillWithLinesCheck,
        harness,
      )
      check(
        'an empty bill is not closed for another table than its own, nor any bill on that table',
        closeEmptyBillWrongTableCheck,
        harness,
      )
      check(
        'closing an empty bill with no answer is unknown, a reading tells the truth, and closing again is safe',
        closeEmptyBillNoAnswerCheck,
        harness,
      )
    }
    for (const name of closeChecksNotRun(harness)) it.todo(name)
    check(
      'a close with the guest email asks for an electronic receipt only where declared, and returns its file only where declared',
      electronicReceiptCheck,
      harness,
    )
    if (!harness.connector.capabilities.closeWithSeveralPayments) {
      check(
        'a close with two card payments is refused not_supported before any write (closeWithSeveralPayments undeclared)',
        severalPaymentsCheck,
        harness,
      )
    } else if (harness.waiter.closedPayments === undefined) {
      it.todo(
        "one bill closes with three card payments on one receipt (the harness cannot show a receipt's payments)",
      )
    } else {
      check(
        'one bill closes with three card payments on one receipt, all or nothing, each reference read back',
        severalPaymentsCheck,
        harness,
      )
    }
    if (!harness.connector.capabilities.advanceDiscountOnClose) {
      check(
        'a close with an advance is refused not_supported before any write (advanceDiscountOnClose undeclared)',
        advanceOnCloseCheck,
        harness,
      )
    } else if (harness.waiter.closedBill === undefined) {
      it.todo(
        'a close with an advance carries one discount line of the advance (the harness cannot show a closed bill)',
      )
    } else {
      check(
        'a close with an advance carries one discount line of exactly the advance, read back on the closed bill',
        advanceOnCloseCheck,
        harness,
      )
    }
    if (!harness.connector.capabilities.recordTipOnClose) {
      check(
        'a close with a tip is refused not_supported before any write (recordTipOnClose undeclared)',
        tipOnCloseCheck,
        harness,
      )
    } else if (harness.waiter.closedBill === undefined) {
      it.todo(
        'a tip on close lands on the same bill, its total lines plus tip (the harness cannot show a closed bill)',
      )
    } else {
      check(
        'a tip on close lands on the same bill as one line or field, its total lines plus tip',
        tipOnCloseCheck,
        harness,
      )
      if (harness.faults.stallNextWrite === undefined) {
        it.todo(
          'a retried close with a tip closes once, one tip (the harness cannot stall one write)',
        )
      } else {
        check(
          'a close with a tip retried after its write hung closes once, with one tip',
          tipRetryCheck,
          harness,
        )
      }
    }
  })
}
