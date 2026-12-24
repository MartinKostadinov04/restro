// A booking's prepayment's receipt (#585; D175): the worker's half of
// `core/service/reservations/prepayment-receipt.ts`. Every capture recorded (`recordCaptured`:
// Confirm, the check job, a provider notice through the check job) owes the payment's prepare
// job, and the prepare job of a `captured` prepayment runs this step once:
//
//   the venue's POS declares `prepaymentReceipt`  ask it for the receipt as a sale of its own
//                                                 (`issuePrepaymentReceipt`), once (a second sale
//                                                 is a second receipt), recorded as the POS write
//                                                 `issueReceipt` before and after
//   it issued one, with its number                `prepayment.receipt` issued, with how it reached
//                                                 the guest (printed, the POS sent it, Restro sent
//                                                 the POS's file unchanged, or not sent)
//   anything else                                 `prepayment.receipt` due: the till to-do in
//                                                 Tonight › Needs you, raised now
//   no turn, a failed write of its own, past       `prepayment.receipt` due, `not_reached`: the
//   `PREPAYMENT_RECEIPT_REACH_MS` since capture    retries are over, the till owes it (before the
//                                                 limit such a run throws and is tried again; the
//                                                 payment recovery queues one still pending)
//
// The guest's address is read from his record when the receipt is issued (`ask`), carried to the
// one call and the one send, and never recorded: the `receiptEmail` step keeps a code, the Log
// entry a method. This module must not import `./payments.ts` (it lends the POS and the sender
// through the kit).

import type {
  IssuePrepaymentReceiptRequest,
  IssuePrepaymentReceiptResult,
  ReceiptFile,
  ServiceCapabilities,
  WriteOutcome,
} from '@restro/core'
import {
  type PAYMENT_STEP_NAMES,
  type PREPAYMENT_RECEIPT_DUE_REASONS,
  type PREPAYMENT_RECEIPT_METHODS,
  PREPAYMENT_RECEIPT_REACH_MS,
  type PrepaymentReceiptAsk,
  prepaymentReceiptState,
  ReceiptNumberSchema,
} from '@restro/core/service'

import type { Logger } from '../logger'

type StepName = (typeof PAYMENT_STEP_NAMES)[number]
type StepOutcome = 'attempting' | 'done' | 'refused' | 'unknown'
type DueReason = (typeof PREPAYMENT_RECEIPT_DUE_REASONS)[number]
type Method = (typeof PREPAYMENT_RECEIPT_METHODS)[number]

/** The venue's POS that issues a prepayment's receipt, its turn held for this step. */
export interface ReceiptPos {
  readonly capabilities: Pick<ServiceCapabilities, 'electronicReceipt' | 'electronicReceiptFile'>
  /** The sale, recorded `issueReceipt` before and after (the payment jobs' `writePos`). */
  issue(request: IssuePrepaymentReceiptRequest): Promise<WriteOutcome<IssuePrepaymentReceiptResult>>
}

/** What the payment jobs lend the receipt step (`./payments.ts`). */
export interface PrepaymentReceiptKit {
  /** The guest's wish for the receipt by email and his address now (`prepaymentReceiptAsk`). */
  ask(payment: {
    readonly id: string
    readonly reservationId: string
  }): Promise<PrepaymentReceiptAsk>
  /**
   * Runs `use` with the first of the venue's POS instances whose connector declares
   * `prepaymentReceipt` and whose connection is not paused, its turn held; with null where none.
   */
  withPos<T>(use: (pos: ReceiptPos | null) => Promise<T>): Promise<T>
  /** Restro's sender can send a file the POS returns (RECEIPT_FROM_ADDRESS is set). */
  readonly canSendFile: boolean
  /** Sends the POS's file unchanged, from the venue's name; false once it cannot go. */
  sendFile(email: string, file: ReceiptFile): Promise<boolean>
}

/** The step's view of the prepayment kit: commands, steps and the receipt's own lendings. */
export interface ReceiptStepKit {
  readonly log: Logger
  readonly now: () => Date
  readonly receipt: PrepaymentReceiptKit
  apply(command: Record<string, unknown> & { readonly type: string }): Promise<unknown>
  recordStep(
    step: StepName,
    idempotencyKey: string,
  ): (outcome: StepOutcome, answer?: string | null) => Promise<unknown>
  latestStep(
    step: StepName,
  ): Promise<{ readonly outcome: string; readonly answer: string | null } | null>
}

/** The captured prepayment, as stored. */
export interface ReceiptPayment {
  readonly id: string
  readonly reservationId: string
  readonly capturedMinor: number | null
  /** When the money was taken: the receipt is due from then. */
  readonly settledAt: Date | null
  readonly receiptNumber: string | null
  readonly receiptToBringAt: Date | null
  readonly receiptBroughtAt: Date | null
}

/** The sale's own reference, the same on every run (a second sale is never asked for). */
export function receiptSaleRef(paymentId: string): string {
  return `${paymentId}-receipt-sale`
}

/**
 * The receipt of a captured prepayment, once: issued by the POS, or due at the till. A run that
 * concluded nothing (no turn at the POS, a step it could not record, a failed read) throws and is
 * tried again, until `PREPAYMENT_RECEIPT_REACH_MS` after the capture: from then such a run hands
 * the receipt to the till (`not_reached`), so it never stays pending with nothing in Needs you.
 */
export async function prepaymentReceiptStep(
  kit: ReceiptStepKit,
  payment: ReceiptPayment,
): Promise<void> {
  if (prepaymentReceiptState(payment) !== 'pending') return
  try {
    await issueOrHandOver(kit, payment)
  } catch (error) {
    const since = payment.settledAt === null ? 0 : kit.now().getTime() - payment.settledAt.getTime()
    if (since < PREPAYMENT_RECEIPT_REACH_MS) throw error
    // Past the limit. A sale asked for (any `issueReceipt` row) is never handed over as unasked:
    // the next run words it `refused` or `unknown` from that row.
    if ((await kit.latestStep('issueReceipt')) !== null) throw error
    kit.log.warn(
      { paymentId: payment.id, error: error instanceof Error ? error.name : 'error' },
      "the POS was not reached for the prepayment's receipt in time: the till owes it",
    )
    await kit.apply({
      type: 'prepayment.receipt',
      paymentId: payment.id,
      outcome: 'due',
      reason: 'not_reached',
    })
  }
}

async function issueOrHandOver(kit: ReceiptStepKit, payment: ReceiptPayment): Promise<void> {
  const due = (reason: DueReason) =>
    kit.apply({ type: 'prepayment.receipt', paymentId: payment.id, outcome: 'due', reason })
  // A sale asked for before is never asked again: refused, the till owes it; anything else may
  // have issued a receipt whose number never came back, and staff type it from the till.
  const earlier = await kit.latestStep('issueReceipt')
  if (earlier !== null) {
    await due(earlier.outcome === 'refused' ? 'refused' : 'unknown')
    return
  }
  const amountMinor = payment.capturedMinor
  if (amountMinor === null || amountMinor <= 0) {
    await due('not_offered')
    return
  }
  const ask = await kit.receipt.ask(payment)
  if (ask.wantsEmail && ask.email === null) {
    // He asked for it by email and his record has no address now: the till gives him paper.
    await due('no_email')
    return
  }
  await kit.receipt.withPos(async (pos) => {
    if (pos === null) {
      await due('not_offered')
      return
    }
    // The email goes into the sale where the POS can issue an electronic receipt and it can reach
    // the guest: the POS sends it, or it returns the file and Restro's sender has it to send.
    const email =
      ask.wantsEmail &&
      ask.email !== null &&
      pos.capabilities.electronicReceipt &&
      (!pos.capabilities.electronicReceiptFile || kit.receipt.canSendFile)
        ? ask.email
        : null
    const outcome = await pos.issue({
      amountMinor,
      paymentType: null,
      ...(email === null ? {} : { receiptEmail: email }),
      ref: receiptSaleRef(payment.id),
    })
    if (outcome.kind === 'refused') {
      await due('refused')
      return
    }
    if (outcome.kind === 'unknown') {
      await due('unknown')
      return
    }
    if (outcome.result.receiptNumber === null) {
      await due('no_receipt')
      return
    }
    const number = ReceiptNumberSchema.safeParse(outcome.result.receiptNumber)
    if (!number.success) {
      // A number Restro cannot store: the receipt exists, and staff type it as the till shows it.
      kit.log.warn(
        { paymentId: payment.id },
        "the POS's prepayment receipt number is not one Restro keeps",
      )
      await due('unknown')
      return
    }
    const method: Method =
      email === null
        ? ask.wantsEmail
          ? 'not_sent'
          : 'printed'
        : await handOff(kit, payment.id, email, outcome.result)
    await kit.apply({
      type: 'prepayment.receipt',
      paymentId: payment.id,
      outcome: 'issued',
      receiptNumber: number.data,
      method,
    })
  })
}

/**
 * What became of the electronic receipt, recorded as the `receiptEmail` step (a code, never the
 * address) as a table payment's close records it: the POS sent it, Restro sent the POS's file
 * unchanged, or none went out. Never throws: the receipt is issued whatever became of the email.
 */
async function handOff(
  kit: ReceiptStepKit,
  paymentId: string,
  email: string,
  result: IssuePrepaymentReceiptResult,
): Promise<Method> {
  const step = kit.recordStep('receiptEmail', `${paymentId}-receipt`)
  let method: Method = 'not_sent'
  if (result.electronicReceipt === 'sent') method = 'pos_sent'
  else if (result.electronicReceipt === 'file' && result.receiptFile !== undefined) {
    if (await kit.receipt.sendFile(email, result.receiptFile)) method = 'file_sent'
  }
  try {
    if (method === 'not_sent') {
      await step('refused', result.electronicReceipt === 'file' ? 'send_failed' : 'not_issued')
    } else {
      await step('done', method)
    }
  } catch (error) {
    kit.log.warn(
      { paymentId, error: error instanceof Error ? error.name : 'error' },
      'the prepayment receipt email step failed',
    )
  }
  return method
}
