// The checks of the payment conformance suite (D127 6.2, design §10; ticket #103). Each check
// switches the harness's faults off, makes its own payments under new `py_` ids, runs one
// behaviour and returns the problems it found, so the suite can also be tested on a provider that
// is wrong on purpose. Every answer is parsed with the seam's schemas, and the provider's own
// ledger is asked after each step whether money moved: only `capture` may move it.

import { newId, type PaymentHoldId, type PaymentId, type RefundId } from '../../../ids'
import { addMinor, subtractMinor } from '../../../money'
import type { Reading } from '../../service/schemas'
import { paymentCapabilitiesProblems } from '../capabilities'
import type { PaymentWriteOutcome } from '../provider'
import { type ProviderRef, providerRef, sameProviderRef } from '../provider-ref'
import {
  type CreateHoldResult,
  PAYMENT_ANSWER_SCHEMAS,
  type PaymentRefusalCode,
  type ProviderNotice,
  type ProviderPayment,
  type ProviderPaymentStatus,
  type ProviderRefund,
} from '../schemas'
import { providerOperationProblems } from './guard'
import type { FaultStep, GuestPayment, PaymentHarness } from './harness'

export type PaymentCheck = (harness: PaymentHarness) => Promise<string[]>

/** Ends a check early; its problems are already recorded. */
class Abort extends Error {}

/** One run of a check: the harness, the problems so far, and the steps with their parsing. */
class Run {
  readonly problems: string[] = []

  constructor(readonly h: PaymentHarness) {}

  get account(): ProviderRef {
    return this.h.account
  }

  /** An amount comfortably above the provider's minimum. */
  get amount(): number {
    return addMinor(this.h.provider.capabilities.minimumMinor(this.h.currency), 1_000)
  }

  expect(condition: boolean, message: string): void {
    if (!condition) this.problems.push(message)
  }

  fail(message: string): never {
    this.problems.push(message)
    throw new Abort(message)
  }

  parse<K extends keyof typeof PAYMENT_ANSWER_SCHEMAS>(step: K, answer: unknown) {
    const parsed = PAYMENT_ANSWER_SCHEMAS[step].safeParse(answer)
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => issue.message).join('; ')
      this.fail(`${step} answered a malformed value: ${issues}`)
    }
    return parsed.data as ReturnType<(typeof PAYMENT_ANSWER_SCHEMAS)[K]['parse']>
  }

  done<R>(label: string, outcome: PaymentWriteOutcome<R>): R {
    if (outcome.kind !== 'done') this.fail(`${label} answered ${describe(outcome)}, not done`)
    return outcome.result
  }

  refused<R>(
    label: string,
    outcome: PaymentWriteOutcome<R>,
    codes: readonly PaymentRefusalCode[] | 'any',
  ): void {
    if (outcome.kind !== 'refused') {
      this.fail(`${label} answered ${describe(outcome)}, not refused`)
    }
    if (codes !== 'any' && !codes.includes(outcome.refusal.code)) {
      this.problems.push(
        `${label} was refused as ${outcome.refusal.code}, not ${codes.join(' or ')}`,
      )
    }
  }

  unknown<R>(label: string, outcome: PaymentWriteOutcome<R>): void {
    if (outcome.kind !== 'unknown') {
      this.fail(
        `${label} answered ${describe(outcome)}, not unknown (a timeout is never a yes or a no)`,
      )
    }
  }

  complete<T>(label: string, reading: Reading<T>): T {
    if (!reading.complete) this.fail(`${label} was incomplete: ${reading.reason}`)
    return reading.value
  }

  async moved(): Promise<number> {
    return this.h.movedMinor()
  }

  /** Asks the ledger whether money moved since `before`; `expected` is what may have moved. */
  async expectMoved(label: string, before: number, expected = 0): Promise<void> {
    const moved = subtractOrNegative(await this.moved(), before)
    this.expect(
      moved === expected,
      `${label}: ${moved} minor units moved on the account, expected ${expected}`,
    )
  }

  async create(
    paymentId: PaymentId,
    amountMinor = this.amount,
    idempotencyKey = `${paymentId}:hold`,
    holdId?: PaymentHoldId,
  ): Promise<PaymentWriteOutcome<CreateHoldResult>> {
    const answer = await this.h.provider.createHold({
      paymentId,
      ...(holdId === undefined ? {} : { holdId }),
      accountRef: this.account,
      amountMinor,
      currency: this.h.currency,
      idempotencyKey,
      description: 'Conformance Bar, table 7',
    })
    return this.parse('createHold', answer) as PaymentWriteOutcome<CreateHoldResult>
  }

  async find(
    paymentId: PaymentId,
    holdId?: PaymentHoldId,
  ): Promise<Reading<ProviderPayment | null>> {
    return this.parse(
      'findByPaymentId',
      await (holdId === undefined
        ? this.h.provider.findByPaymentId(this.account, paymentId)
        : this.h.provider.findByPaymentId(this.account, paymentId, holdId)),
    )
  }

  async read(paymentRef: ProviderRef): Promise<Reading<ProviderPayment>> {
    return this.parse('readPayment', await this.h.provider.readPayment(this.account, paymentRef))
  }

  /** Reads the payment and checks its status (and, where given, what was captured). */
  async expectPayment(
    label: string,
    paymentRef: ProviderRef,
    status: ProviderPaymentStatus,
    capturedMinor = 0,
  ): Promise<ProviderPayment> {
    const payment = this.complete(`${label}: the read-back`, await this.read(paymentRef))
    this.expect(
      payment.status === status,
      `${label}: the payment is ${payment.status}, not ${status}`,
    )
    this.expect(
      payment.capturedMinor === capturedMinor,
      `${label}: ${payment.capturedMinor} is captured, expected ${capturedMinor}`,
    )
    return payment
  }

  async capture(
    paymentRef: ProviderRef,
    amountMinor: number,
    idempotencyKey: string,
  ): Promise<PaymentWriteOutcome<ProviderPayment>> {
    const answer = await this.h.provider.capture({
      accountRef: this.account,
      paymentRef,
      amountMinor,
      idempotencyKey,
    })
    return this.parse('capture', answer) as PaymentWriteOutcome<ProviderPayment>
  }

  async release(
    paymentRef: ProviderRef,
    idempotencyKey: string,
  ): Promise<PaymentWriteOutcome<ProviderPayment>> {
    const answer = await this.h.provider.release({
      accountRef: this.account,
      paymentRef,
      idempotencyKey,
    })
    return this.parse('release', answer) as PaymentWriteOutcome<ProviderPayment>
  }

  async lineRefund(
    paymentRef: ProviderRef,
    paymentId: PaymentId,
    refundId: RefundId,
    amountMinor: number,
    idempotencyKey: string = refundId,
  ): Promise<PaymentWriteOutcome<ProviderRefund>> {
    const lineRefund = this.h.lineRefund
    if (lineRefund === undefined) this.fail('the harness cannot refund a line')
    const answer = await lineRefund({
      accountRef: this.account,
      paymentRef,
      paymentId,
      refundId,
      amountMinor,
      idempotencyKey,
    })
    return this.parse('refundLine', answer) as PaymentWriteOutcome<ProviderRefund>
  }

  /** The payment a notice is about, read back on `account` (this run's own by default). */
  async subject(
    notice: ProviderNotice,
    account = this.account,
  ): Promise<Reading<ProviderPayment | null>> {
    return this.parse('readNoticeSubject', await this.h.provider.readNoticeSubject(account, notice))
  }

  /** A payment's refunds, listed on `account` (this run's own by default). */
  async refundList(
    paymentRef: ProviderRef,
    account = this.account,
  ): Promise<Reading<readonly ProviderRefund[]>> {
    return this.parse('readRefunds', await this.h.provider.readRefunds(account, paymentRef))
  }

  /** A new hold the guest has not paid yet. */
  async awaiting(): Promise<{ paymentId: PaymentId; guest: GuestPayment }> {
    const paymentId = newId('py')
    const created = this.done('createHold', await this.create(paymentId))
    return {
      paymentId,
      guest: { accountRef: this.account, paymentRef: created.paymentRef, form: created.form },
    }
  }

  /** A new hold the guest has paid: `held` for `amount`. */
  async held(): Promise<{ paymentId: PaymentId; ref: ProviderRef }> {
    const { paymentId, guest } = await this.awaiting()
    await this.h.guest.pay(guest)
    const payment = await this.expectPayment('the paid hold', guest.paymentRef, 'held')
    this.expect(
      payment.heldMinor === this.amount,
      `the hold holds ${payment.heldMinor}, not ${this.amount}`,
    )
    return { paymentId, ref: guest.paymentRef }
  }

  /** A new payment captured for `amount`. */
  async captured(): Promise<{ paymentId: PaymentId; ref: ProviderRef }> {
    const held = await this.held()
    this.done('capture', await this.capture(held.ref, this.amount, `${held.paymentId}:capture`))
    return held
  }

  /** The notice is about this account, of the kind expected, and names its object. */
  expectNotice(label: string, notice: ProviderNotice, kind: ProviderNotice['kind']): void {
    this.expect(notice.kind === kind, `${label}: the notice is of kind ${notice.kind}, not ${kind}`)
    this.expect(
      notice.accountRef !== null && sameProviderRef(notice.accountRef, this.account),
      `${label}: the notice names another account`,
    )
    this.expect(notice.objectRef !== null, `${label}: the notice names no object`)
  }

  /** Reads the notice back and checks it leads to the captured payment. */
  async expectSubject(
    label: string,
    notice: ProviderNotice,
    paymentId: PaymentId,
    ref: ProviderRef,
  ): Promise<ProviderPayment> {
    const payment = this.complete(label, await this.subject(notice))
    if (payment === null) this.fail(`${label}: the notice of this account reads no payment`)
    this.expect(
      sameProviderRef(payment.ref, ref) && payment.paymentId === paymentId,
      `${label}: the notice reads another payment`,
    )
    this.expect(
      payment.status === 'captured' && payment.capturedMinor === this.amount,
      `${label}: the payment reads ${payment.status} with ${payment.capturedMinor} captured`,
    )
    return payment
  }
}

function describe(outcome: PaymentWriteOutcome<unknown>): string {
  if (outcome.kind === 'refused') return `refused (${outcome.refusal.code})`
  return outcome.kind
}

/** `a - b`, or a negative number where money went back (which no step may do). */
function subtractOrNegative(a: number, b: number): number {
  return a >= b ? subtractMinor(a, b) : -subtractMinor(b, a)
}

function check(body: (run: Run) => Promise<void>): PaymentCheck {
  return async (harness) => {
    await harness.reset()
    const run = new Run(harness)
    try {
      await body(run)
    } catch (error) {
      if (!(error instanceof Abort)) throw error
    }
    return run.problems
  }
}

/** A fault the harness offers, or the run fails (the suite registers a todo instead). */
function fault<T>(run: Run, value: T | undefined, name: string): T {
  if (value === undefined) run.fail(`the harness cannot ${name}`)
  return value
}

// ---------------------------------------------------------------------------------------------
// The interface

export async function operationsCheck(harness: PaymentHarness): Promise<string[]> {
  return providerOperationProblems(harness.provider)
}

export async function capabilitiesCheck(harness: PaymentHarness): Promise<string[]> {
  const problems = paymentCapabilitiesProblems(harness.provider.capabilities)
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(harness.provider.kind)) {
    problems.push(
      `the kind ${harness.provider.kind} is not a lower-case word (payments.provider_kind)`,
    )
  }
  return problems
}

/** Connecting, reading the connection and registering a domain move no money. */
export const connectionCheck = check(async (run) => {
  const before = await run.moved()
  const started = run.parse(
    'startConnection',
    await run.h.provider.startConnection({
      venueId: newId('vn'),
      accountRef: null,
      returnUrl: `https://${run.h.guestHost}/admin/settings/paying?connected=1`,
      refreshUrl: `https://${run.h.guestHost}/admin/settings/paying?retry=1`,
      idempotencyKey: `${newId('vn')}:connect`,
    }),
  )
  run.done('startConnection', started)
  const status = run.complete(
    'readConnection',
    run.parse('readConnection', await run.h.provider.readConnection(run.account)),
  )
  run.expect(status.canTakePayments, 'the harness account cannot take payments')
  const domain = run.parse(
    'prepareDomain',
    await run.h.provider.prepareDomain({
      accountRef: run.account,
      host: run.h.guestHost,
      idempotencyKey: `${newId('vn')}:domain`,
    }),
  )
  if (run.h.provider.capabilities.wallets.length > 0) run.done('prepareDomain', domain)
  else if (domain.kind === 'refused') run.refused('prepareDomain', domain, ['not_supported'])
  await run.expectMoved('connecting', before)
})

/**
 * The two access reads (#1290): Restro's own account and the harness account both answer, the
 * account isn't said to be closed, and nothing moves.
 */
export const accessReadsCheck = check(async (run) => {
  const before = await run.moved()
  const control = run.parse('readPlatform', await run.h.provider.readPlatform())
  run.expect(control.answer === 'good', `readPlatform answered ${control.answer}`)
  const acting = run.parse('readAccess', await run.h.provider.readAccess(run.account))
  run.expect(acting.answer === 'good', `readAccess answered ${acting.answer}`)
  const status = run.complete(
    'readConnection',
    run.parse('readConnection', await run.h.provider.readConnection(run.account)),
  )
  run.expect(status.closed === undefined, 'an open account is said to be closed')
  await run.expectMoved('reading the access', before)
})

/**
 * The control read with the refund key (#1290). Where Restro may refund a line the key is taken:
 * good, or refused only for want of the right to make that read, which a key made for refunds may
 * lack; never refused for access. Where it has no refund key, it concludes nothing. Nothing moves.
 */
export const refundAccessCheck = check(async (run) => {
  const before = await run.moved()
  const read = run.parse('readRefundAccess', await run.h.provider.readRefundAccess())
  const taken = read.answer === 'good' || (read.answer === 'refused' && read.why === 'permission')
  const asWanted = run.h.provider.capabilities.lineRefund ? taken : read.answer === 'unknown'
  run.expect(asWanted, `readRefundAccess answered ${read.answer}`)
  await run.expectMoved('reading the refund key', before)
})

/**
 * An account that has not finished connecting gets a fresh link for the same account: the owner
 * who left the hosted form half-way must be able to come back to it.
 */
export const reconnectCheck = check(async (run) => {
  const before = await run.moved()
  const venueId = newId('vn')
  const connect = async (accountRef: ProviderRef | null, attempt: number) =>
    run.parse(
      'startConnection',
      await run.h.provider.startConnection({
        venueId,
        accountRef,
        returnUrl: `https://${run.h.guestHost}/admin/settings/paying?connected=1`,
        refreshUrl: `https://${run.h.guestHost}/admin/settings/paying?retry=1`,
        idempotencyKey: `${venueId}:connect:${attempt}`,
      }),
    )
  const first = run.done('startConnection', await connect(null, 1))
  const status = run.complete(
    'readConnection',
    run.parse('readConnection', await run.h.provider.readConnection(first.accountRef)),
  )
  run.expect(!status.canTakePayments, 'an account that just started connecting takes payments')
  run.expect(status.missing.length > 0, 'an unfinished account names nothing it still needs')
  const again = run.done('startConnection', await connect(first.accountRef, 2))
  run.expect(
    sameProviderRef(again.accountRef, first.accountRef),
    'a fresh link for an unfinished account names another account',
  )
  await run.expectMoved('reconnecting', before)
})

// ---------------------------------------------------------------------------------------------
// Paying

/** A hold is created, found by our id and read by its ref; the guest's card holds it. */
export const holdCheck = check(async (run) => {
  const before = await run.moved()
  const { paymentId, guest } = await run.awaiting()
  const found = run.complete('findByPaymentId', await run.find(paymentId))
  if (found === null) return run.fail('a created hold is not found by our payment id')
  run.expect(sameProviderRef(found.ref, guest.paymentRef), 'the hold is found under another ref')
  run.expect(found.paymentId === paymentId, 'the hold carries another payment id')
  run.expect(found.status === 'awaiting_guest', `a new hold is ${found.status}, not awaiting_guest`)
  run.expect(
    found.amountMinor === run.amount,
    `a new hold is for ${found.amountMinor}, not ${run.amount}`,
  )
  run.expect(found.currency === run.h.currency, `a new hold is in ${found.currency}`)
  await run.h.guest.pay(guest)
  const held = await run.expectPayment('after the guest paid', guest.paymentRef, 'held')
  run.expect(held.heldMinor === run.amount, `the hold holds ${held.heldMinor}, not ${run.amount}`)
  run.expect(held.captureBefore !== null, 'a held payment says when the hold runs out')
  await run.expectMoved('holding', before)
})

/** Below the provider's minimum, a hold is refused and nothing is made. */
export const minimumCheck = check(async (run) => {
  const minimum = run.h.provider.capabilities.minimumMinor(run.h.currency)
  if (minimum === 1) return
  const paymentId = newId('py')
  run.refused('a hold below the minimum', await run.create(paymentId, subtractMinor(minimum, 1)), [
    'amount_too_small',
  ])
  run.expect(
    run.complete('findByPaymentId', await run.find(paymentId)) === null,
    'a refused hold left a payment behind',
  )
})

/** The same key makes one hold, and answers it again. */
export const idempotentCreateCheck = check(async (run) => {
  const paymentId = newId('py')
  const first = run.done('the first create', await run.create(paymentId))
  const second = run.done('the same create again', await run.create(paymentId))
  run.expect(
    sameProviderRef(first.paymentRef, second.paymentRef),
    'the same idempotency key made a second payment',
  )
  const found = run.complete('findByPaymentId', await run.find(paymentId))
  run.expect(
    found !== null && sameProviderRef(found.ref, first.paymentRef),
    'the read-back finds another payment than the one created',
  )
})

/** The same capture key captures once, and answers the capture again. */
export const idempotentCaptureCheck = check(async (run) => {
  const { paymentId, ref } = await run.held()
  const before = await run.moved()
  const key = `${paymentId}:capture`
  const first = run.done('the capture', await run.capture(ref, run.amount, key))
  const again = run.done('the same capture again', await run.capture(ref, run.amount, key))
  run.expect(first.capturedMinor === run.amount, `the capture took ${first.capturedMinor}`)
  run.expect(
    again.capturedMinor === run.amount,
    `the repeated capture answers ${again.capturedMinor}`,
  )
  await run.expectPayment('after two captures with one key', ref, 'captured', run.amount)
  await run.expectMoved('two captures with one key', before, run.amount)
})

/** Only one capture: a second key is refused, and so is a release after it. */
export const oneCaptureCheck = check(async (run) => {
  const { paymentId, ref } = await run.held()
  const before = await run.moved()
  run.done('the capture', await run.capture(ref, run.amount, `${paymentId}:capture`))
  run.refused(
    'a second capture under another key',
    await run.capture(ref, run.amount, `${paymentId}:capture-2`),
    ['already_captured'],
  )
  run.refused('a release after the capture', await run.release(ref, `${paymentId}:release`), [
    'already_captured',
  ])
  await run.expectPayment('after the refused second capture', ref, 'captured', run.amount)
  await run.expectMoved('one capture', before, run.amount)
})

/**
 * A capture never goes above the hold; a smaller one takes that much and releases the rest
 * (where `partialCapture` is declared; otherwise it is refused and the hold stays).
 */
export const partialCaptureCheck = check(async (run) => {
  const { paymentId, ref } = await run.held()
  const before = await run.moved()
  run.refused(
    'a capture above the hold',
    await run.capture(ref, addMinor(run.amount, 1), `${paymentId}:capture-above`),
    ['amount_above_hold'],
  )
  await run.expectPayment('after a capture above the hold', ref, 'held')
  const part = subtractMinor(run.amount, 300)
  const outcome = await run.capture(ref, part, `${paymentId}:capture-part`)
  if (!run.h.provider.capabilities.partialCapture) {
    run.refused('a partial capture', outcome, ['partial_not_supported'])
    await run.expectPayment('after a refused partial capture', ref, 'held')
    await run.expectMoved('a refused partial capture', before)
    return
  }
  const captured = run.done('a partial capture', outcome)
  run.expect(captured.capturedMinor === part, `the partial capture took ${captured.capturedMinor}`)
  const payment = await run.expectPayment('after a partial capture', ref, 'captured', part)
  run.expect(payment.heldMinor === 0, 'the rest of a partially captured hold is still held')
  run.refused('a capture of the rest', await run.capture(ref, 300, `${paymentId}:capture-rest`), [
    'already_captured',
  ])
  await run.expectMoved('a partial capture', before, part)
})

/** A release ends a hold, paid or not, moves nothing, answers again by key, and blocks capture. */
export const releaseCheck = check(async (run) => {
  const before = await run.moved()
  const { paymentId, ref } = await run.held()
  const key = `${paymentId}:release`
  const released = run.done('the release', await run.release(ref, key))
  run.expect(released.status === 'released', `a released hold answers ${released.status}`)
  run.done('the same release again', await run.release(ref, key))
  const payment = await run.expectPayment('after the release', ref, 'released')
  run.expect(payment.heldMinor === 0, 'a released hold still holds money')
  run.refused(
    'a capture after the release',
    await run.capture(ref, run.amount, `${paymentId}:capture`),
    ['not_held'],
  )
  const unpaid = await run.awaiting()
  run.done(
    'releasing a hold the guest never paid',
    await run.release(unpaid.guest.paymentRef, `${unpaid.paymentId}:release`),
  )
  await run.expectPayment('the unpaid hold, released', unpaid.guest.paymentRef, 'released')
  await run.expectMoved('releasing', before)
})

/** No step but `capture` moves money; a capture moves exactly what it captured. */
export const moneyOnlyByCaptureCheck = check(async (run) => {
  let before = await run.moved()
  const { paymentId, guest } = await run.awaiting()
  await run.expectMoved('createHold', before)
  before = await run.moved()
  run.complete('findByPaymentId', await run.find(paymentId))
  run.complete('readPayment', await run.read(guest.paymentRef))
  run.complete(
    'readConnection',
    run.parse('readConnection', await run.h.provider.readConnection(run.account)),
  )
  await run.expectMoved('the reads', before)
  before = await run.moved()
  await run.h.guest.pay(guest)
  await run.expectMoved('the guest paying (a hold)', before)
  before = await run.moved()
  run.done('the capture', await run.capture(guest.paymentRef, run.amount, `${paymentId}:capture`))
  await run.expectMoved('the capture', before, run.amount)
})

/**
 * A group payment (D160 §3, #543): one payment shared by amount, each guest's card its own hold,
 * made by its own key and carrying the hold's id beside the payment's. Each hold is found by its
 * hold (the payment's id alone concludes nothing), a create that timed out after it landed is read
 * back by its hold before the key repeats it, and the holds are captured or released one by one:
 * one hold's capture leaves the others held, and only the captures move money.
 */
export const groupHoldsCheck = check(async (run) => {
  const before = await run.moved()
  const paymentId = newId('py')
  const holds: { holdId: PaymentHoldId; amountMinor: number; guest: GuestPayment }[] = []
  for (const extra of [0, 200, 400]) {
    const holdId = newId('ph')
    const amountMinor = addMinor(run.amount, extra)
    const key = `${holdId}:hold`
    let created: CreateHoldResult
    const landThenTimeOut = run.h.faults.landThenTimeOut
    if (extra === 200 && landThenTimeOut !== undefined) {
      // The second guest's create lands, then times out: it is read back by its hold first.
      landThenTimeOut('createHold')
      run.unknown(
        'a hold timing out after it landed',
        await run.create(paymentId, amountMinor, key, holdId),
      )
      const found = run.complete('the read-back by the hold', await run.find(paymentId, holdId))
      if (found === null) return run.fail('a hold that landed is not found by its hold')
      created = run.done(
        'the hold again with its key',
        await run.create(paymentId, amountMinor, key, holdId),
      )
      run.expect(
        sameProviderRef(created.paymentRef, found.ref),
        'the retried hold made a second payment',
      )
    } else {
      created = run.done(
        'a hold of the group',
        await run.create(paymentId, amountMinor, key, holdId),
      )
    }
    holds.push({
      holdId,
      amountMinor,
      guest: { accountRef: run.account, paymentRef: created.paymentRef, form: created.form },
    })
  }
  const refs = new Set(holds.map((hold) => hold.guest.paymentRef.provider))
  run.expect(refs.size === holds.length, 'two holds of the group share one provider payment')
  for (const hold of holds) {
    const found = run.complete(
      'findByPaymentId with the hold',
      await run.find(paymentId, hold.holdId),
    )
    if (found === null) return run.fail('a hold of the group is not found by its hold')
    run.expect(
      sameProviderRef(found.ref, hold.guest.paymentRef),
      'a hold is found under another ref',
    )
    run.expect(found.paymentId === paymentId, 'a hold carries another payment id')
    run.expect(found.holdId === hold.holdId, `a hold reads hold ${found.holdId ?? 'none'}`)
    run.expect(found.amountMinor === hold.amountMinor, `a hold is for ${found.amountMinor}`)
  }
  const alone = await run.find(paymentId)
  run.expect(
    !alone.complete,
    "the read-back by the payment's id alone concluded something about a group payment",
  )
  const stranger = run.complete('an unknown hold', await run.find(paymentId, newId('ph')))
  run.expect(stranger === null, 'a hold never made reads a payment')
  await run.expectMoved('holding a group', before)

  for (const hold of holds) await run.h.guest.pay(hold.guest)
  const [first, second, third] = holds
  if (first === undefined || second === undefined || third === undefined) return
  const ref = (hold: (typeof holds)[number]) => hold.guest.paymentRef
  run.done(
    'the first hold captured',
    await run.capture(ref(first), first.amountMinor, `${first.holdId}:capture`),
  )
  await run.expectPayment('the second hold, after the first was captured', ref(second), 'held')
  await run.expectPayment('the third hold, after the first was captured', ref(third), 'held')
  run.done('the second hold released', await run.release(ref(second), `${second.holdId}:release`))
  run.done(
    'the third hold captured',
    await run.capture(ref(third), third.amountMinor, `${third.holdId}:capture`),
  )
  await run.expectPayment('the first hold', ref(first), 'captured', first.amountMinor)
  await run.expectPayment('the second hold', ref(second), 'released')
  await run.expectPayment('the third hold', ref(third), 'captured', third.amountMinor)
  await run.expectMoved(
    'a group captured one hold at a time',
    before,
    addMinor(first.amountMinor, third.amountMinor),
  )
})

// ---------------------------------------------------------------------------------------------
// Faults: timeouts are read back, refusals change nothing, a stored error is replayed

/** The write of `step` on a fresh payment (held first where the step needs it), by key. */
interface Prepared {
  readonly paymentId: PaymentId
  readonly ref: ProviderRef | null
  write(key?: string): Promise<PaymentWriteOutcome<unknown>>
}

async function prepare(run: Run, step: FaultStep): Promise<Prepared> {
  if (step === 'createHold') {
    const paymentId = newId('py')
    return {
      paymentId,
      ref: null,
      write: (key = `${paymentId}:hold`) => run.create(paymentId, run.amount, key),
    }
  }
  const { paymentId, ref } = await run.held()
  return {
    paymentId,
    ref,
    write:
      step === 'capture'
        ? (key = `${paymentId}:capture`) => run.capture(ref, run.amount, key)
        : (key = `${paymentId}:release`) => run.release(ref, key),
  }
}

/** Where the step lands: the status a payment reads afterwards, and what it moved. */
function landed(run: Run, step: FaultStep): { status: ProviderPaymentStatus; captured: number } {
  if (step === 'createHold') return { status: 'awaiting_guest', captured: 0 }
  if (step === 'capture') return { status: 'captured', captured: run.amount }
  return { status: 'released', captured: 0 }
}

/** A write that landed and then timed out is `unknown`; the read-back shows it; the key repeats it. */
export function landedTimeoutCheck(step: FaultStep): PaymentCheck {
  return check(async (run) => {
    const before = await run.moved()
    const target = await prepare(run, step)
    fault(run, run.h.faults.landThenTimeOut, 'time out after landing')(step)
    run.unknown(`${step} timing out after it landed`, await target.write())
    const expected = landed(run, step)
    const ref = await readBack(run, step, target.paymentId, target.ref, true)
    await run.expectPayment(
      `${step} read back after the timeout`,
      ref,
      expected.status,
      expected.captured,
    )
    const again = run.done(`${step} again with the same key`, await target.write())
    if (step === 'createHold') {
      run.expect(
        sameProviderRef((again as CreateHoldResult).paymentRef, ref),
        'the retried create made a second payment',
      )
    }
    await run.expectPayment(`${step} after the retry`, ref, expected.status, expected.captured)
    await run.expectMoved(
      `${step} timing out after it landed, then retried`,
      before,
      expected.captured,
    )
  })
}

/** A write that timed out before it landed is `unknown`; the read-back shows nothing done. */
export function lostTimeoutCheck(step: FaultStep): PaymentCheck {
  return check(async (run) => {
    const before = await run.moved()
    const target = await prepare(run, step)
    fault(run, run.h.faults.timeOutBeforeLanding, 'time out before landing')(step)
    run.unknown(`${step} timing out before it landed`, await target.write())
    if (step === 'createHold') {
      const found = run.complete('findByPaymentId', await run.find(target.paymentId))
      run.expect(found === null, 'a create that never landed left a payment')
    } else if (target.ref !== null) {
      await run.expectPayment(`${step} read back after the timeout`, target.ref, 'held')
    }
    await run.expectMoved(`${step} timing out before it landed`, before)
    run.done(`${step} again with the same key`, await target.write())
    const expected = landed(run, step)
    const ref = await readBack(run, step, target.paymentId, target.ref, true)
    await run.expectPayment(`${step} after the retry`, ref, expected.status, expected.captured)
    await run.expectMoved(`${step} retried`, before, expected.captured)
  })
}

/** A refused write changes nothing. */
export function refusedCheck(step: FaultStep): PaymentCheck {
  return check(async (run) => {
    const before = await run.moved()
    const target = await prepare(run, step)
    fault(run, run.h.faults.refuseNext, 'refuse a call')(step)
    run.refused(`${step} refused by the provider`, await target.write(), 'any')
    if (step === 'createHold') {
      const found = run.complete('findByPaymentId', await run.find(target.paymentId))
      run.expect(found === null, 'a refused create left a payment')
    } else if (target.ref !== null) {
      const payment = await run.expectPayment(`after the refused ${step}`, target.ref, 'held')
      run.expect(payment.heldMinor === run.amount, `after the refused ${step} the hold changed`)
    }
    await run.expectMoved(`a refused ${step}`, before)
  })
}

/** A server error stored for the key is answered again for it: `unknown` both times, done once at most. */
export function storedErrorCheck(step: FaultStep): PaymentCheck {
  return check(async (run) => {
    const before = await run.moved()
    const target = await prepare(run, step)
    fault(run, run.h.faults.storeServerError, 'store a server error')(step)
    run.unknown(`${step} failing with a server error`, await target.write())
    run.unknown(`${step} repeated under the same key`, await target.write())
    if (step === 'createHold') {
      run.complete('findByPaymentId', await run.find(target.paymentId))
      await run.expectMoved('a create failing with a stored error', before)
      return
    }
    if (target.ref === null) return
    const payment = run.complete('the read-back', await run.read(target.ref))
    const allowed: readonly ProviderPaymentStatus[] = ['held', landed(run, step).status]
    run.expect(
      allowed.includes(payment.status),
      `after a stored error the payment is ${payment.status}`,
    )
    await run.expectMoved(`a ${step} failing with a stored error`, before, payment.capturedMinor)
  })
}

/** The read-back: by our id after a create, by the provider's ref otherwise. */
async function readBack(
  run: Run,
  step: FaultStep,
  paymentId: PaymentId,
  ref: ProviderRef | null,
  mustExist: boolean,
): Promise<ProviderRef> {
  if (step !== 'createHold' && ref !== null) return ref
  const found = run.complete('findByPaymentId', await run.find(paymentId))
  if (found === null) {
    run.fail(mustExist ? 'a create that landed is not found by our payment id' : 'no payment')
  }
  return found.ref
}

/** The bank's step: the payment waits on the guest, cannot be captured, then holds. */
export const guestStepCheck = check(async (run) => {
  const before = await run.moved()
  fault(run, run.h.faults.nextHoldNeedsStep, 'ask for a guest step')()
  const completeStep = fault(run, run.h.guest.completeStep, 'complete a guest step')
  const { paymentId, guest } = await run.awaiting()
  await run.h.guest.pay(guest)
  const waiting = await run.expectPayment('while the bank asks', guest.paymentRef, 'awaiting_guest')
  run.expect(waiting.needsGuestAction, 'a payment whose bank asks for a step does not say so')
  run.refused(
    'a capture while the guest is asked',
    await run.capture(guest.paymentRef, run.amount, `${paymentId}:capture`),
    ['not_held'],
  )
  await completeStep(guest)
  const held = await run.expectPayment('after the step', guest.paymentRef, 'held')
  run.expect(!held.needsGuestAction, 'a held payment still asks the guest')
  await run.expectMoved('the bank step', before)
})

/** A hold past `captureBefore` is dropped: it reads released, and a capture is refused. */
export const expiryCheck = check(async (run) => {
  const before = await run.moved()
  const passCaptureBefore = fault(run, run.h.faults.passCaptureBefore, 'pass captureBefore')
  const { paymentId, ref } = await run.held()
  await passCaptureBefore(run.account, ref)
  const payment = await run.expectPayment('after captureBefore', ref, 'released')
  run.expect(payment.heldMinor === 0, 'an expired hold still holds money')
  run.refused(
    'a capture after captureBefore',
    await run.capture(ref, run.amount, `${paymentId}:capture`),
    ['hold_expired', 'not_held'],
  )
  await run.expectMoved('an expired hold', before)
})

/** A declined card fails the payment; nothing is held or can be captured. */
export const declineCheck = check(async (run) => {
  const before = await run.moved()
  const decline = fault(run, run.h.guest.decline, 'decline a card')
  const { paymentId, guest } = await run.awaiting()
  await decline(guest)
  const payment = await run.expectPayment('after a decline', guest.paymentRef, 'failed')
  run.expect(payment.heldMinor === 0, 'a failed payment holds money')
  run.refused(
    'a capture of a failed payment',
    await run.capture(guest.paymentRef, run.amount, `${paymentId}:capture`),
    ['not_held'],
  )
  await run.expectMoved('a declined card', before)
})

/** A read with a failed part is incomplete and concludes nothing. */
export const failedReadsCheck = check(async (run) => {
  const { paymentId, guest } = await run.awaiting()
  fault(run, run.h.faults.failReads, 'fail reads')()
  const found = await run.find(paymentId)
  run.expect(!found.complete, 'a failed read-back by payment id answered as complete')
  const read = await run.read(guest.paymentRef)
  run.expect(!read.complete, 'a failed payment read answered as complete')
  const connection = run.parse('readConnection', await run.h.provider.readConnection(run.account))
  run.expect(!connection.complete, 'a failed connection read answered as complete')
})

// ---------------------------------------------------------------------------------------------
// Notices (#108): the venue refunds and the bank disputes outside Restro; a notice is read back

/**
 * A refund in the venue's dashboard reads back, from the provider, as the total refunded so far:
 * an older notice read after a second refund reads the new total, never its own part. Reading
 * moves no money, and a failed read is incomplete.
 */
export const refundReadBackCheck = check(async (run) => {
  const refunds = fault(run, run.h.outside?.refundsInDashboard, 'refund in the venue dashboard')
  const { paymentId, ref } = await run.captured()
  const first = await refunds(run.account, ref, 300)
  run.expectNotice('the refund', first, 'refund')
  const before = await run.moved()
  const read = await run.expectSubject('the refund read-back', first, paymentId, ref)
  await run.expectMoved('reading a notice back', before)
  run.expect(read.refundedMinor === 300, `the refund reads ${read.refundedMinor}, not 300`)
  run.expect(read.dispute === null, 'a refunded payment reads a dispute')
  await refunds(run.account, ref, 200)
  const again = await run.expectSubject('the first notice, read late', first, paymentId, ref)
  run.expect(
    again.refundedMinor === 500,
    `after two refunds the payment reads ${again.refundedMinor} refunded, not the total 500`,
  )
  const failReads = run.h.faults.failReads
  if (failReads !== undefined) {
    failReads()
    const failed = await run.subject(first)
    run.expect(!failed.complete, 'a failed read of a notice answered as complete')
  }
})

/**
 * A payment's refunds list one by one, oldest first, each with its own id, even of one amount
 * (#261). Reading moves no money and a repeat reads the same; a failed read is incomplete, and
 * another account's read concludes nothing.
 */
export const refundListCheck = check(async (run) => {
  const refunds = fault(run, run.h.outside?.refundsInDashboard, 'refund in the venue dashboard')
  const { ref } = await run.captured()
  const none = run.complete('a payment with no refund', await run.refundList(ref))
  run.expect(none.length === 0, `a payment with no refund lists ${none.length}`)
  for (const minor of [300, 200, 200]) await refunds(run.account, ref, minor)
  const before = await run.moved()
  const listed = run.complete('the refunds', await run.refundList(ref))
  await run.expectMoved('listing the refunds', before)
  const amounts = listed.map((refund) => refund.amountMinor).join()
  run.expect(amounts === '300,200,200', `the refunds list as ${amounts}, not 300,200,200 in order`)
  run.expect(
    new Set(listed.map((refund) => refund.ref.provider)).size === 3,
    'two refunds of one amount share an id',
  )
  run.expect(
    listed.every((refund) => !refund.failed),
    'a refund just made reads failed',
  )
  const again = run.complete('the refunds, read again', await run.refundList(ref))
  run.expect(
    JSON.stringify(again) === JSON.stringify(listed),
    'the refunds read differently a second time',
  )
  if (run.h.otherAccount !== undefined) {
    const elsewhere = await run.refundList(ref, run.h.otherAccount)
    run.expect(!elsewhere.complete, "another account read this account's refunds")
  }
  const failReads = run.h.faults.failReads
  if (failReads !== undefined) {
    failReads()
    const failed = await run.refundList(ref)
    run.expect(!failed.complete, 'a failed read of the refunds answered as complete')
  }
})

/**
 * A dispute reads back where it stands now: open, then lost (or won) once it closed, and the
 * opening notice read late reads the closed state.
 */
export const disputeReadBackCheck = check(async (run) => {
  const opens = fault(run, run.h.outside?.bankOpensDispute, 'open a dispute')
  const closes = fault(run, run.h.outside?.disputeCloses, 'close a dispute')
  for (const outcome of ['lost', 'won'] as const) {
    const { paymentId, ref } = await run.captured()
    const opened = await opens(run.account, ref)
    run.expectNotice('the opened dispute', opened, 'dispute')
    const open = await run.expectSubject('the opened dispute', opened, paymentId, ref)
    run.expect(open.dispute === 'open', `an opened dispute reads ${open.dispute}, not open`)
    // The venue answers by a date the provider gives (#222): an open dispute reads one.
    run.expect(
      open.disputeDueAt !== null && !Number.isNaN(Date.parse(open.disputeDueAt)),
      `an opened dispute reads no answer-by date (${open.disputeDueAt})`,
    )
    if (opened.objectRef === null) return
    const closed = await closes(run.account, opened.objectRef, outcome)
    run.expectNotice('the closed dispute', closed, 'dispute')
    const ended = await run.expectSubject('the closed dispute', closed, paymentId, ref)
    run.expect(ended.dispute === outcome, `a ${outcome} dispute reads ${ended.dispute}`)
    const late = await run.expectSubject('the opening notice, read late', opened, paymentId, ref)
    run.expect(late.dispute === outcome, `the opening notice read late reads ${late.dispute}`)
  }
})

/** Another account reads nothing of this account's objects, nor an object no one has. */
export const otherAccountCheck = check(async (run) => {
  const refunds = fault(run, run.h.outside?.refundsInDashboard, 'refund in the venue dashboard')
  const other = fault(run, run.h.otherAccount, 'name a second account')
  const { ref } = await run.captured()
  const notice = await refunds(run.account, ref, 100)
  const elsewhere = run.complete('a read on another account', await run.subject(notice, other))
  run.expect(elsewhere === null, "another account reads this account's refund")
  if (notice.objectRef === null) return
  const unknown = { ...notice, objectRef: providerRef(`${notice.objectRef.provider}x9`) }
  const nothing = run.complete('a read of an unknown object', await run.subject(unknown))
  run.expect(nothing === null, 'an object the provider does not have reads a payment')
})

/**
 * `refundLine` (the 11-18 refund decision, 148): a part of a captured payment goes back once, by
 * key, stamped with our refund row, and reads back in the provider's list; more than is left,
 * another payment's id, a payment never captured and a key reused with another amount are refused,
 * and none of them moves money.
 */
export const refundLineCheck = check(async (run) => {
  const { paymentId, ref } = await run.captured()
  const part = 300
  const refundId = newId('rf')
  const first = run.done('refundLine', await run.lineRefund(ref, paymentId, refundId, part))
  run.expect(first.amountMinor === part, `the refund is ${first.amountMinor}, not ${part}`)
  run.expect(first.restroRefundId === refundId, 'the refund does not carry our refund row')
  run.expect(!first.failed, 'a refund just made reads failed')
  const again = run.done('the same key again', await run.lineRefund(ref, paymentId, refundId, part))
  run.expect(sameProviderRef(again.ref, first.ref), 'the same key made a second refund')
  const listed = run.complete('the refunds', await run.refundList(ref))
  run.expect(listed.length === 1, `the payment lists ${listed.length} refunds, not 1`)
  run.expect(
    listed[0]?.restroRefundId === refundId && listed[0]?.amountMinor === part,
    'the listed refund is not ours, or not for the amount asked',
  )
  const read = run.complete('the payment', await run.read(ref))
  run.expect(read.refundedMinor === part, `the payment reads ${read.refundedMinor} refunded`)
  const before = await run.moved()
  run.refused(
    'a refund of more than is left',
    await run.lineRefund(ref, paymentId, newId('rf'), run.amount),
    ['amount_above_remaining'],
  )
  run.refused(
    'the same key with another amount',
    await run.lineRefund(ref, paymentId, refundId, part + 50, refundId),
    ['key_reused'],
  )
  run.refused(
    'a refund naming another payment',
    await run.lineRefund(ref, newId('py'), newId('rf'), part),
    ['not_eligible'],
  )
  const held = await run.held()
  run.refused(
    'a refund of a payment never captured',
    await run.lineRefund(held.ref, held.paymentId, newId('rf'), part),
    ['not_eligible'],
  )
  await run.expectMoved('the refused refunds', before)
  const after = run.complete('the refunds, read again', await run.refundList(ref))
  run.expect(after.length === 1, `a refused refund was listed (${after.length} refunds)`)
})
