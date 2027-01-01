// The simulated POS's switches and profiles (#51 design §2.4, decision log §1 row 1.4; spec #64,
// Implementation Decisions 2). Everything the facts of D122 §1 don't fix is a switch, and each
// switch starts on the cautious answer: the one that makes the platform's job harder, or, for a
// capability, "not declared". A switch claims nothing about any real POS.
//
// Each comment names the open POS question it stands for as "Q<n>": the numbered list of
// 2026-10-21 in docs/deliverables/ (the "…-questions.md" file of that day; C-numbers are the
// connector checks it cites). A new switch needs such a number, or it isn't added (risk 2).

import { NO_SERVICE_CAPABILITIES, type ServiceCapabilities } from '@restro/core'

export interface SimSwitches {
  /** Q10. `one` is the fact of D122 §1; `several` exists only to test D115's several-bill path. */
  readonly billsPerTable: 'one' | 'several'
  /** Q40, Q22. Off: a first round on a table with no bill is refused ("Ask your waiter…"). */
  readonly firstItemsOpenBill: boolean
  /**
   * Q40, Q3 (D124 §3). On: an outside app may add a round to a bill a waiter opened. The default
   * is on, not off: with `firstItemsOpenBill` off as well, off would leave a sent order nowhere
   * to land, and the design's "Ask your waiter to put your first item on" assumes Restro then
   * adds to that bill. Off tests D124 §3's fallback.
   */
  readonly addToStaffOpenedBill: boolean
  /** Q3, Q14. On: Restro's rows wait at the bar, unread, and the ticket prints on approval. */
  readonly approvalAtBar: boolean
  /** Q15. On: a row reads with the login that entered it and when. */
  readonly lineShowsWhoAndWhen: boolean
  /** Q15 (C21). On: a row carries the caller's reference and reads it back. */
  readonly lineCarriesCallerRef: boolean
  /** Q15 (C20). On: a repeated add with the same call reference creates nothing. */
  readonly repeatSafeAdd: boolean
  /** Q15 (C18). Off: a timed-out add may land only a prefix of its rows (the `landsPartly` fault). */
  readonly addIsAllOrNothing: boolean
  /** Q15, C52. How long after its call a late write lands (the `landsLate` fault). */
  readonly lateLandingMs: number
  /** Q11. On: rows move between tables (the payment route of a one-bill POS). */
  readonly moveLines: boolean
  /** Q11. On: part of a row's quantity moves; off, whole rows only. */
  readonly movePartialQuantity: boolean
  /** Q11. On: a move prints a ticket again, at the bar of the table the rows move to. */
  readonly moveReprintsTicket: boolean
  /** Q30. What a bill becomes when its last row moves off: closed, or open and empty. */
  readonly emptiedBill: 'closes' | 'staysOpen'
  /**
   * Q30, as D221 sharpens it (#1465). On, with `emptiedBill: 'closes'`: the POS says for certain
   * that it closes an emptied bill itself, so the connector declares it. Off: what an unknown gives,
   * whatever `emptiedBill` does. Q30 asks what becomes of the bill; no POS has answered it.
   */
  readonly saysEmptiedBillCloses: boolean
  /**
   * Q30, as D221 sharpens it (#1465). On, with `emptiedBill: 'staysOpen'`: an outside app closes a
   * bill with nothing on it, with no payment and no receipt. No listed question asks for the call
   * itself, and no POS has confirmed it.
   */
  readonly closeEmptyBill: boolean
  /** Q16. On: the floor reads the bars and which bar serves each table. */
  readonly readsTableBar: boolean
  /** Q19. On: each bar has its own login, which sees and acts on its bar's tables only. */
  readonly oneLoginPerBar: boolean
  /** Q31, Q13. On: a row may carry a note and options, and they print on the ticket. */
  readonly notesReachTicket: boolean
  /**
   * Q43, as D222 point 5 sharpens it (#1482). On: an outside app asks what named articles and
   * options cost now. Q43 asks whether prices change with the hour; no listed question asks for
   * the read itself, and no POS has confirmed it.
   */
  readonly readsCurrentPrices: boolean
  /** Q24. On: today's closed bills of a table can be read. */
  readonly readClosedBills: boolean
  /** Q4, Q26, Q36. On: an outside app closes a bill with a payment of a chosen type. */
  readonly closeWithPaymentType: boolean
  /**
   * Q4, as D221 sharpens it (#1465). On, with `closeWithPaymentType`: a close may carry the bill as
   * it was read (total, paid, rows), and the POS refuses it, recording nothing, if the bill is no
   * longer that one. No listed question asks for the check itself, and no POS has confirmed it.
   */
  readonly closeRefusesChangedBill: boolean
  /** Q4, Q12, Q13. On: one call opens, pays and closes a sale on a table. */
  readonly oneCallSale: boolean
  /** Q13. On: a one-call sale prints a ticket at the table's bar. */
  readonly ticketOnOneCallSale: boolean
  /** Q25, Q39. On: a close answers the receipt number. */
  readonly receiptNumberOnClose: boolean
  /** Q25. On: a close succeeds while the fiscal printer fails, with no receipt. */
  readonly closeSucceedsWithoutPrinter: boolean
  /** Q38. On: a close may ask for an electronic receipt to an email address; the POS sends it. */
  readonly electronicReceipt: boolean
  /** Q38. On, with `electronicReceipt`: the close answers the receipt as a file instead of sending it. */
  readonly electronicReceiptFile: boolean
  /** Q35. On: a close may carry a note. */
  readonly closeCarriesNote: boolean
  /**
   * Q20 (S1–S3 and S5 of the 11-24 split-by-amount research). On: one close may carry several
   * payments, each with the caller's reference, taken all or none and listed on one receipt; a
   * read of closed bills gives each payment and its reference. A documented POS API has this
   * shape (several payments on one close, each with a caller's reference read back: see the
   * connector declarations in this repository); whether a fiscal device prints them on one
   * receipt, all or none, is documented by none yet.
   */
  readonly severalPaymentsPerClose: boolean
  /** Q41. On: a tip may be added as a row of the tip article, with its amount. */
  readonly tipAsLine: boolean
  /**
   * Q84, as M1 and M3 of the 11-25 prepayment receipt research sharpen it (D175). On: a sale with
   * no table, a booking's prepayment in the venue's part-payment department, paid by card and
   * closed with its receipt, at any hour. No POS has confirmed it.
   */
  readonly prepaymentSale: boolean
  /**
   * Q84, as M4 of the 11-25 prepayment receipt research sharpens it (D181). On, with
   * `prepaymentSale`: a close may carry a booking's advance, and the POS puts it on the bill as one
   * row of the part-payment article at minus the advance before it takes the payment, so the
   * final receipt shows the advance already paid (Н-18 чл. 26а). No POS has confirmed it.
   */
  readonly prepaymentDiscountOnClose: boolean
  /** Q28. On: one call reads every open bill of the login's tables. */
  readonly readAllOpenBillsInOneCall: boolean
  /** Q28. Per login: calls in flight at once, and calls in any second. Beyond either: busy. */
  readonly rateLimit: { readonly concurrent: number; readonly perSecond: number }
  /** Q27. On: the POS has a training mode, and the probe reports the current mode. */
  readonly trainingMode: boolean
  /** Q27 (verification of 10-22, row 26). On: the POS starts in training mode. Needs `trainingMode`. */
  readonly startsInTrainingMode: boolean
  /**
   * Q37 (verification of 10-22, rows 17+31). On: a bill may carry a charge of its own beside its
   * rows, so its total is not the sum of its rows. Moving rows off such a bill is undefined.
   */
  readonly billTotalDiffersFromLines: boolean
  /** No question: a wire-format choice, not a POS claim. On: prices travel as JSON numbers (rule 8). */
  readonly pricesAsJsonFloats: boolean
}

/** Every switch at its cautious default. */
export const CAUTIOUS: SimSwitches = Object.freeze({
  billsPerTable: 'one',
  firstItemsOpenBill: false,
  addToStaffOpenedBill: true,
  approvalAtBar: false,
  lineShowsWhoAndWhen: false,
  lineCarriesCallerRef: false,
  repeatSafeAdd: false,
  addIsAllOrNothing: false,
  lateLandingMs: 120_000,
  moveLines: false,
  movePartialQuantity: false,
  moveReprintsTicket: true,
  emptiedBill: 'closes',
  saysEmptiedBillCloses: false,
  closeEmptyBill: false,
  readsTableBar: false,
  oneLoginPerBar: true,
  notesReachTicket: false,
  readsCurrentPrices: false,
  readClosedBills: false,
  closeWithPaymentType: false,
  closeRefusesChangedBill: false,
  oneCallSale: false,
  ticketOnOneCallSale: false,
  receiptNumberOnClose: false,
  closeSucceedsWithoutPrinter: true,
  electronicReceipt: false,
  electronicReceiptFile: false,
  closeCarriesNote: false,
  severalPaymentsPerClose: false,
  tipAsLine: false,
  prepaymentSale: false,
  prepaymentDiscountOnClose: false,
  readAllOpenBillsInOneCall: false,
  rateLimit: Object.freeze({ concurrent: 1, perSecond: 5 }),
  trainingMode: false,
  startsInTrainingMode: false,
  billTotalDiffersFromLines: true,
  pricesAsJsonFloats: true,
} satisfies SimSwitches)

export const PROFILE_NAMES = ['cautious', 'pilot'] as const
export type ProfileName = (typeof PROFILE_NAMES)[number]

/**
 * The named profiles. `pilot` is the least the payment route needs: moving rows (Q11) and closing
 * with a payment type (Q4, Q26). The pilot venue's facts make both likely; no API has confirmed
 * them. Tests of paying run on `pilot`; everything else runs on both.
 */
export const PROFILES: { readonly [P in ProfileName]: SimSwitches } = Object.freeze({
  cautious: CAUTIOUS,
  pilot: Object.freeze({ ...CAUTIOUS, moveLines: true, closeWithPaymentType: true }),
})

/** A profile with some switches changed; refuses combinations the switches don't define. */
export function switchesOf(
  base: ProfileName | SimSwitches,
  changes: Partial<SimSwitches> = {},
): SimSwitches {
  const switches: SimSwitches = {
    ...(typeof base === 'string' ? PROFILES[base] : base),
    ...changes,
  }
  if (switches.startsInTrainingMode && !switches.trainingMode) {
    throw new Error('startsInTrainingMode needs trainingMode: a POS without one cannot start in it')
  }
  if (switches.electronicReceiptFile && !switches.electronicReceipt) {
    throw new Error('electronicReceiptFile needs electronicReceipt: the file is the receipt')
  }
  if (switches.prepaymentDiscountOnClose && !switches.prepaymentSale) {
    throw new Error(
      'prepaymentDiscountOnClose needs prepaymentSale: the advance is one the POS sold',
    )
  }
  if (switches.saysEmptiedBillCloses && switches.emptiedBill !== 'closes') {
    throw new Error("saysEmptiedBillCloses needs emptiedBill 'closes': it says what the POS does")
  }
  if (switches.closeEmptyBill && switches.emptiedBill !== 'staysOpen') {
    throw new Error("closeEmptyBill needs emptiedBill 'staysOpen': a bill gone needs no closing")
  }
  if (switches.closeRefusesChangedBill && !switches.closeWithPaymentType) {
    throw new Error('closeRefusesChangedBill needs closeWithPaymentType: it is a check on a close')
  }
  if (switches.movePartialQuantity && !switches.moveLines && switches.billsPerTable === 'one') {
    throw new Error('movePartialQuantity needs a way to move rows (moveLines or several bills)')
  }
  const { concurrent, perSecond } = switches.rateLimit
  if (!Number.isSafeInteger(concurrent) || concurrent < 1) {
    throw new Error('rateLimit.concurrent must be a whole number of at least 1')
  }
  if (!Number.isSafeInteger(perSecond) || perSecond < 1) {
    throw new Error('rateLimit.perSecond must be a whole number of at least 1')
  }
  if (!Number.isSafeInteger(switches.lateLandingMs) || switches.lateLandingMs < 0) {
    throw new Error('lateLandingMs must be a whole number of milliseconds')
  }
  return Object.freeze(switches)
}

/** What the simulated POS declares from its switches (D122 §3). Undeclared is the cautious answer. */
export function capabilitiesOf(switches: SimSwitches): ServiceCapabilities {
  const several = switches.billsPerTable === 'several'
  return Object.freeze({
    ...NO_SERVICE_CAPABILITIES,
    approvalAtBar: switches.approvalAtBar,
    whoEnteredLine: switches.lineShowsWhoAndWhen,
    moveLinesToTable: switches.moveLines,
    movePartOfLineQuantity: switches.movePartialQuantity && (switches.moveLines || several),
    tableBar: switches.readsTableBar,
    severalBillsPerTable: several,
    firstItemsOpenBill: switches.firstItemsOpenBill,
    readClosedBills: switches.readClosedBills,
    currentPrices: switches.readsCurrentPrices,
    notesReachTicket: switches.notesReachTicket,
    receiptNumberOnClose: switches.receiptNumberOnClose,
    electronicReceipt: switches.electronicReceipt,
    electronicReceiptFile: switches.electronicReceipt && switches.electronicReceiptFile,
    trainingMode: switches.trainingMode,
    closeWithPaymentType: switches.closeWithPaymentType,
    // D221: what an emptied bill does here (`emptiedBill`) is declared only where the POS says so;
    // with neither switch on, neither is claimed, as on a POS nobody has asked yet.
    emptiedBillClosesItself: switches.saysEmptiedBillCloses,
    closeEmptyBill: switches.closeEmptyBill,
    closeRefusesChangedBill: switches.closeRefusesChangedBill,
    // Several payments are taken on a close with a payment type, and only there.
    closeWithSeveralPayments: switches.severalPaymentsPerClose && switches.closeWithPaymentType,
    openPayCloseInOneCall: switches.oneCallSale,
    ownLineReference: switches.lineCarriesCallerRef,
    idempotentAdd: switches.repeatSafeAdd,
    addToStaffOpenedBill: switches.addToStaffOpenedBill,
    // A tip row would wait at the bar with approval on, and closing over a waiting row is
    // undefined (Q14): not claimed then. The connector also needs the tip article to claim it.
    recordTipOnClose: switches.tipAsLine && !switches.approvalAtBar,
    // The sale answers its receipt number only with `receiptNumberOnClose`: a prepayment's
    // receipt needs the number. The connector also needs the part-payment article to claim it.
    prepaymentReceipt: switches.prepaymentSale && switches.receiptNumberOnClose,
    // The advance is taken off only a bill whose advance the POS sold itself (D181), and the last
    // check reads the closed bill back to see it: closed bills must be readable. A discount row
    // would wait at the bar with approval on, like a tip row (Q14): not claimed then. The
    // connector also needs the part-payment article to claim it.
    advanceDiscountOnClose:
      switches.prepaymentDiscountOnClose &&
      switches.prepaymentSale &&
      switches.receiptNumberOnClose &&
      switches.readClosedBills &&
      switches.closeWithPaymentType &&
      !switches.approvalAtBar,
    // No switch and no question for these two: not claimed (D124 §2 can't be checked here).
    itemAvailability: false,
    billOpeningTime: false,
  })
}
