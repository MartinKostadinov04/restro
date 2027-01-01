// The payment answers of Tonight's server actions (#115), without a database: the command that is
// sent, that the worker is queued after an accepted answer and not after a refusal (or a queue that
// fails), and that Done is only the service path's to refuse for a payment question. Everything
// outside the action (the session, the venue, the command path, the queue) is a fake.
import { afterEach, describe, expect, it, vi } from 'vitest'

const runTableCommand = vi.hoisted(() => vi.fn())
const queuePaymentStep = vi.hoisted(() => vi.fn())
/** What stands in the way of the actions made through the wrapper; nothing unless a test says so. */
const inTheWay = vi.hoisted(() => ({ why: [] as string[], asked: [] as unknown[] }))
const identifyAtSharedDevice = vi.hoisted(() => vi.fn())
const personAtSharedDevice = vi.hoisted(() =>
  vi.fn(
    async (): Promise<{ deviceId: string; staffMemberId: string; name: string } | null> => null,
  ),
)
/** The account's place on Restro's team; nobody is on it unless a test says so. */
const team = vi.hoisted(() => ({ on: false }))
const getVenue = vi.hoisted(() =>
  vi.fn(async (_tenant: string, id: string): Promise<{ id: string } | null> => ({ id })),
)

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@restro/core/service', async (original) => ({
  ...(await original<object>()),
  readStanding: async (_pool: unknown, who: { actor: unknown }) => ({
    access: {
      check: (key: string, where: { venueId: string }) => {
        inTheWay.asked.push({ key, venueId: where.venueId, actor: who.actor })
        return inTheWay.why.length === 0 ? { key, ...where } : null
      },
    },
    whyNot: () => inTheWay.why,
  }),
}))
vi.mock('../db', () => ({ getPool: () => ({}) }))
vi.mock('../jobs', () => ({ enqueueJob: vi.fn(), enqueueJobIn: vi.fn() }))
vi.mock('../log', () => ({ logError: vi.fn() }))
vi.mock('../session', () => ({
  requireTenant: async () => ({
    organization: { id: 'tn_0123456789ABCDEFGHIJKL' },
    user: { id: 'us_1' },
    sessionId: 'sess-1',
    signedInAt: new Date('2026-10-29T20:00:00Z'),
  }),
}))
vi.mock('../staff/service', () => ({ identifyAtSharedDevice, personAtSharedDevice }))
vi.mock('../staff/acting', () => ({
  isRestroTeam: async () => team.on,
  signedInActor: async (signIn: { userId: string; sessionId: string }) => ({
    kind: team.on ? 'operator' : 'user',
    userId: signIn.userId,
    sessionId: signIn.sessionId,
  }),
}))
// How the team's changes are written down is team-record.test.ts's.
vi.mock('../restro-record', () => ({ personRecord: async () => ({}) }))
vi.mock('../venues', () => ({ getVenue }))
vi.mock('../guest-api', () => ({ queuePaymentStep }))
vi.mock('./load', () => ({ loadTableSheet: vi.fn() }))
vi.mock('./tables', () => ({ runTableCommand, markPaymentTable: vi.fn(), endNight: vi.fn() }))

import {
  answerPaymentAction,
  answerRefundAction,
  answerRefundUndoAction,
  closeAllTablesAction,
  closeTableAction,
  doneAlertAction,
  liftOrderingAction,
  liftRestroPauseAction,
  noReceiptAction,
  noReceiptUndoAction,
  notServedAction,
  openAllTablesAction,
  openTableAction,
  pauseOrderingAction,
  receiptBroughtAction,
  receiptUnbroughtAction,
  stornoDoneAction,
  stornoUndoAction,
  subscribePushAction,
  switchRefundsOnAction,
  undoOpenAllAction,
  undoPauseAction,
  undoWaiterCallAction,
} from './actions'

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const PAYMENT = 'py_0123456789ABCDEFGHIJKL'
const ALERT = 'al_0123456789ABCDEFGHIJKL'

afterEach(() => {
  inTheWay.why = []
  inTheWay.asked = []
  team.on = false
  runTableCommand.mockReset()
  queuePaymentStep.mockReset()
  // The device remembers nobody unless a test says so (D141 12.11, #324).
  personAtSharedDevice.mockReset()
  personAtSharedDevice.mockResolvedValue(null)
})

describe('answering a payment question', () => {
  const input = {
    venueId: VENUE,
    paymentId: PAYMENT,
    answering: 'close',
    answer: 'receipt_printed',
  }

  it('sends the answer, then queues the worker for the payment', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: {
        paymentId: PAYMENT,
        state: 'unconfirmed',
        changed: true,
        answer: 'receipt_printed',
      },
    })
    const result = await answerPaymentAction(input)
    expect(result.ok).toBe(true)
    expect(runTableCommand.mock.calls[0]?.[1]).toEqual({
      type: 'payment.answer',
      paymentId: PAYMENT,
      answering: 'close',
      answer: 'receipt_printed',
    })
    expect(queuePaymentStep).toHaveBeenCalledWith(
      { tenantId: 'tn_0123456789ABCDEFGHIJKL', venueId: VENUE, paymentId: PAYMENT },
      'prepare',
    )
  })

  it('queues the worker for a pay-first sent order the manager says is on the till', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: { paymentId: PAYMENT, state: 'entered', changed: true, answer: 'on_till' },
    })
    await answerPaymentAction({ ...input, answer: 'on_till' })
    expect(queuePaymentStep).toHaveBeenCalledTimes(1)
  })

  it('takes "Paid twice" (D221)', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: { paymentId: PAYMENT, state: 'unconfirmed', changed: true, answer: 'paid_twice' },
    })
    expect((await answerPaymentAction({ ...input, answer: 'paid_twice' })).ok).toBe(true)
    expect(runTableCommand.mock.calls[0]?.[1]).toMatchObject({ answer: 'paid_twice' })
  })

  it('queues nothing when someone answered first', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: false,
      error: 'payment_answered',
      details: { answer: 'no_receipt' },
    })
    const result = await answerPaymentAction(input)
    expect(result).toMatchObject({ ok: false, error: 'payment_answered' })
    expect(queuePaymentStep).not.toHaveBeenCalled()
  })

  it('keeps the answer when the queue is down: the recovery tick picks it up', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: {
        paymentId: PAYMENT,
        state: 'unconfirmed',
        changed: true,
        answer: 'receipt_printed',
      },
    })
    queuePaymentStep.mockRejectedValueOnce(new Error('the queue is down'))
    expect((await answerPaymentAction(input)).ok).toBe(true)
  })

  it('refuses an answer that is none of them, before any command', async () => {
    expect(await answerPaymentAction({ ...input, answer: 'maybe' })).toEqual({
      ok: false,
      error: 'invalid',
    })
    expect(runTableCommand).not.toHaveBeenCalled()
  })
})

describe('acknowledging an alert (Moved back, Seen, Sorted)', () => {
  it('sends alert.done for the alert', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: { state: 'done', changed: true, kind: 'payment_stranded' },
    })
    const result = await doneAlertAction({ venueId: VENUE, alertId: ALERT })
    expect(result.ok).toBe(true)
    expect(runTableCommand.mock.calls[0]?.[1]).toEqual({ type: 'alert.done', alertId: ALERT })
    expect(queuePaymentStep).not.toHaveBeenCalled()
  })

  it('sends no command for a venue the organisation cannot see', async () => {
    inTheWay.why = ['venue_missing']
    expect(await doneAlertAction({ venueId: VENUE, alertId: ALERT })).toEqual({
      ok: false,
      error: 'venue_missing',
    })
    expect(runTableCommand).not.toHaveBeenCalled()
    expect(queuePaymentStep).not.toHaveBeenCalled()
  })

  it("passes on the service path's refusal of Done on a payment question", async () => {
    runTableCommand.mockResolvedValueOnce({ ok: false, error: 'alert_needs_answer' })
    expect(await doneAlertAction({ venueId: VENUE, alertId: ALERT })).toEqual({
      ok: false,
      error: 'alert_needs_answer',
    })
  })
})

describe('marking a paper receipt Brought (#200)', () => {
  it('sends receipt.brought with no PIN, and passes on what the service path answered', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: true,
      details: { paymentId: PAYMENT, brought: true, changed: true },
    })
    expect(await receiptBroughtAction({ venueId: VENUE, paymentId: PAYMENT })).toEqual({
      ok: true,
      details: { paymentId: PAYMENT, brought: true, changed: true },
    })
    expect(runTableCommand.mock.calls[0]?.[1]).toEqual({
      type: 'receipt.brought',
      paymentId: PAYMENT,
    })
    expect(queuePaymentStep).not.toHaveBeenCalled()
  })

  it('sends receipt.unbrought for Undo, and passes on a refusal', async () => {
    runTableCommand.mockResolvedValueOnce({ ok: false, error: 'no_receipt_to_bring' })
    expect(await receiptUnbroughtAction({ venueId: VENUE, paymentId: PAYMENT })).toEqual({
      ok: false,
      error: 'no_receipt_to_bring',
    })
    expect(runTableCommand.mock.calls[0]?.[1]).toEqual({
      type: 'receipt.unbrought',
      paymentId: PAYMENT,
    })
  })

  it('refuses a PIN, a payment id of another kind, or an extra field, before any command', async () => {
    for (const input of [
      { venueId: VENUE, paymentId: PAYMENT, pin: '1234' },
      { venueId: VENUE, paymentId: ALERT },
      { venueId: VENUE },
    ]) {
      expect(await receiptBroughtAction(input)).toEqual({ ok: false, error: 'invalid' })
    }
    expect(runTableCommand).not.toHaveBeenCalled()
  })
})

describe('Not served on a paid line (#451)', () => {
  it('sends a whole or a decimal quantity on to the refund', async () => {
    for (const quantity of ['1', '0.5']) {
      runTableCommand.mockResolvedValueOnce({ ok: true, details: {} })
      expect(
        await notServedAction({ venueId: VENUE, paymentId: PAYMENT, position: 1, quantity }),
      ).toEqual({ ok: true, details: {} })
    }
    expect(runTableCommand.mock.calls.map((call) => call[1])).toEqual([
      { type: 'payment.refund_line', paymentId: PAYMENT, position: 1, quantity: '1' },
      { type: 'payment.refund_line', paymentId: PAYMENT, position: 1, quantity: '0.5' },
    ])
  })

  it('tells the person when the money may already have gone back, and asks only once (#1290)', async () => {
    // What the command answers while a refund's result isn't known (`refund-answers.test.ts`).
    runTableCommand.mockResolvedValueOnce({ ok: false, error: 'refund_already' })
    expect(await notServedAction({ venueId: VENUE, paymentId: PAYMENT, position: 1 })).toEqual({
      ok: false,
      error: 'refund_already',
    })
    expect(runTableCommand).toHaveBeenCalledTimes(1)
  })

  it('refuses a quantity that is not a decimal number, before any command', async () => {
    for (const quantity of ['d', '1x5', '.5', '1.']) {
      expect(
        await notServedAction({ venueId: VENUE, paymentId: PAYMENT, position: 1, quantity }),
      ).toEqual({ ok: false, error: 'invalid' })
    }
    expect(runTableCommand).not.toHaveBeenCalled()
  })
})

describe('the undo token of a staff Undo (#219)', () => {
  const TABLE = 'tb_0123456789ABCDEFGHIJKL'
  const PAUSE = 'pa_0123456789ABCDEFGHIJKL'
  const BAR = 'br_0123456789ABCDEFGHIJKL'
  const CALL = 'wc_0123456789ABCDEFGHIJKL'
  const ok = { ok: true, details: {} }

  it('refuses an Undo of a pause or of Handled without its token, and a lift with one', async () => {
    runTableCommand.mockResolvedValue(ok)
    const invalid = { ok: false, error: 'invalid' }
    expect(await undoPauseAction({ venueId: VENUE, pauseId: PAUSE })).toEqual(invalid)
    expect(await undoWaiterCallAction({ venueId: VENUE, waiterCallId: CALL })).toEqual(invalid)
    expect(
      await liftOrderingAction({ venueId: VENUE, pauseId: PAUSE, undo: { entry: 1 } }),
    ).toEqual(invalid)
    expect(runTableCommand).not.toHaveBeenCalled()
  })

  it('lifts a Restro pause as the Restro team, never as the person at the venue (D120)', async () => {
    team.on = true
    runTableCommand.mockResolvedValue(ok)
    await liftRestroPauseAction({ venueId: VENUE, pauseId: PAUSE })
    const [scope, command] = runTableCommand.mock.calls[0] as [{ actor: unknown }, unknown]
    expect(command).toEqual({ type: 'ordering.lift', pauseId: PAUSE })
    expect(scope.actor).toEqual({ kind: 'operator', userId: 'us_1', sessionId: 'sess-1' })
    // A PIN is no way in: only the session's own grant, which the command path checks.
    expect(await liftRestroPauseAction({ venueId: VENUE, pauseId: PAUSE, pin: '1234' })).toEqual({
      ok: false,
      error: 'invalid',
    })
  })

  it('switches refunds from Restro back on as the Restro team only (#503)', async () => {
    team.on = true
    runTableCommand.mockResolvedValue(ok)
    await switchRefundsOnAction({ venueId: VENUE })
    const [scope, command] = runTableCommand.mock.calls[0] as [{ actor: unknown }, unknown]
    expect(command).toEqual({ type: 'payment_account.refund_route_on' })
    expect(scope.actor).toEqual({ kind: 'operator', userId: 'us_1', sessionId: 'sess-1' })
    expect(personAtSharedDevice).not.toHaveBeenCalled()
    // A PIN is no way in, and core refuses anyone who is not the Restro team.
    expect(await switchRefundsOnAction({ venueId: VENUE, pin: '1234' })).toEqual({
      ok: false,
      error: 'invalid',
    })
  })

  it('names whom the PIN named, and nobody on a person’s own session', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { changed: true } })
    identifyAtSharedDevice.mockResolvedValue({
      ok: true,
      staffMemberId: 'st_1',
      name: 'Ivana',
      deviceId: 'dv_1',
    })
    expect(await liftOrderingAction({ venueId: VENUE, pauseId: PAUSE, pin: '1234' })).toEqual({
      ok: true,
      details: { changed: true, who: 'Ivana' },
    })
    expect(await liftOrderingAction({ venueId: VENUE, pauseId: PAUSE })).toEqual({
      ok: true,
      details: { changed: true },
    })
  })

  it('sends the token on with each inverse command, and none when there is none', async () => {
    const undo = { entry: 4821 }
    runTableCommand.mockResolvedValue(ok)
    await closeTableAction({ venueId: VENUE, tableId: TABLE, undo })
    await openTableAction({ venueId: VENUE, tableId: TABLE, undo })
    await pauseOrderingAction({ venueId: VENUE, barId: BAR, undo })
    await undoPauseAction({ venueId: VENUE, pauseId: PAUSE, undo })
    await undoWaiterCallAction({ venueId: VENUE, waiterCallId: CALL, undo })
    await receiptUnbroughtAction({ venueId: VENUE, paymentId: PAYMENT, undo })
    await openTableAction({ venueId: VENUE, tableId: TABLE })
    expect(runTableCommand.mock.calls.map((call) => call[1])).toEqual([
      { type: 'table.close', tableId: TABLE, undo },
      { type: 'table.open', tableId: TABLE, undo },
      { type: 'ordering.pause', barId: BAR, undo },
      { type: 'ordering.undo_pause', pauseId: PAUSE, undo },
      { type: 'waiter_call.undone', waiterCallId: CALL, undo },
      { type: 'receipt.unbrought', paymentId: PAYMENT, undo },
      { type: 'table.open', tableId: TABLE },
    ])
  })

  it('undoes Open all with one command that carries only its token', async () => {
    const undo = { entry: 77 }
    runTableCommand.mockResolvedValueOnce({ ok: true, details: { closed: 4, skipped: 0 } })
    expect(await undoOpenAllAction({ venueId: VENUE, undo })).toEqual({
      ok: true,
      details: { closed: 4, skipped: 0 },
    })
    expect(runTableCommand).toHaveBeenCalledTimes(1)
    expect(runTableCommand.mock.calls[0]?.[1]).toEqual({ type: 'tables.undo_open_all', undo })
  })

  it('passes on the refusal of an Open all a guest has used, with the tables it names', async () => {
    runTableCommand.mockResolvedValueOnce({
      ok: false,
      error: 'undo_stale',
      details: { count: 1, tables: TABLE },
    })
    expect(await undoOpenAllAction({ venueId: VENUE, undo: { entry: 77 } })).toEqual({
      ok: false,
      error: 'undo_stale',
      details: { count: 1, tables: TABLE },
    })
  })

  it("refuses Open all's Undo without a token, or with a list of tables, before any command", async () => {
    for (const input of [
      { venueId: VENUE },
      { venueId: VENUE, undo: { entry: 77 }, tableIds: [TABLE] },
    ]) {
      expect(await undoOpenAllAction(input)).toEqual({ ok: false, error: 'invalid' })
    }
    expect(runTableCommand).not.toHaveBeenCalled()
  })

  it('passes on the two refusals as they are', async () => {
    for (const error of ['undo_expired', 'undo_stale']) {
      runTableCommand.mockResolvedValueOnce({ ok: false, error })
      expect(
        await closeTableAction({ venueId: VENUE, tableId: TABLE, undo: { entry: 1 } }),
      ).toEqual({ ok: false, error })
    }
  })

  it('refuses a token that is not a Log entry number before any command', async () => {
    for (const undo of [{ entry: 0 }, { entry: 1.5 }, { entry: '4' }, { entry: 1, at: 'x' }]) {
      expect(await closeTableAction({ venueId: VENUE, tableId: TABLE, undo })).toEqual({
        ok: false,
        error: 'invalid',
      })
    }
    expect(runTableCommand).not.toHaveBeenCalled()
  })
})

describe('"Storno done" (#222)', () => {
  const REFUND = 'rf_0123456789ABCDEFGHIJKL'

  it('sends the answer of the refund, and the Undo with its token', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { refundId: REFUND, changed: true } })
    await stornoDoneAction({ venueId: VENUE, refundId: REFUND })
    await stornoUndoAction({ venueId: VENUE, refundId: REFUND, undo: { entry: 4821 } })
    expect(runTableCommand.mock.calls.map((call) => call[1])).toEqual([
      { type: 'payment.storno_done', refundId: REFUND },
      { type: 'payment.storno_undo', refundId: REFUND, undo: { entry: 4821 } },
    ])
    // An Undo without the token it was answered with is refused before any command.
    expect(await stornoUndoAction({ venueId: VENUE, refundId: REFUND })).toEqual({
      ok: false,
      error: 'invalid',
    })
    expect(runTableCommand).toHaveBeenCalledTimes(2)
    expect(queuePaymentStep).not.toHaveBeenCalled()
  })

  it('passes a second answer on as refused', async () => {
    runTableCommand.mockResolvedValueOnce({ ok: false, error: 'storno_answered' })
    expect(await stornoDoneAction({ venueId: VENUE, refundId: REFUND })).toEqual({
      ok: false,
      error: 'storno_answered',
    })
  })

  it('refuses an id of another kind or an extra field before any command', async () => {
    for (const input of [
      { venueId: VENUE, refundId: PAYMENT },
      { venueId: VENUE },
      { venueId: VENUE, refundId: REFUND, amountMinor: 100 },
      { venueId: VENUE, refundId: REFUND, pin: '12' },
    ]) {
      expect(await stornoDoneAction(input)).toEqual({ ok: false, error: 'invalid' })
    }
    expect(runTableCommand).not.toHaveBeenCalled()
  })
})

describe('answers about a refund (#1290)', () => {
  const REFUND = 'rf_0123456789ABCDEFGHIJKL'
  const STAFF = 'sf_0123456789ABCDEFGHIJKL'
  const undo = { entry: 4821 }
  const on = { venueId: VENUE, refundId: REFUND }
  const sent = () => runTableCommand.mock.calls.map((call) => call[1])

  it('sends each answer, each Undo with its token, and never a refund', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { refundId: REFUND } })
    await answerRefundAction({ ...on, answer: 'refunded' })
    await answerRefundAction({ ...on, answer: 'not_refunded' })
    await answerRefundUndoAction({ ...on, undo })
    await noReceiptAction(on)
    await noReceiptUndoAction({ ...on, undo })
    expect(sent()).toEqual([
      { type: 'payment.refund_answer', refundId: REFUND, answer: 'refunded' },
      { type: 'payment.refund_answer', refundId: REFUND, answer: 'not_refunded' },
      { type: 'payment.refund_answer_undo', refundId: REFUND, undo },
      { type: 'payment.no_receipt', refundId: REFUND },
      { type: 'payment.no_receipt_undo', refundId: REFUND, undo },
    ])
    // Nothing goes to the provider: neither the payment worker nor the refund job is queued.
    expect(queuePaymentStep).not.toHaveBeenCalled()
    const actor = { kind: 'user', userId: 'us_1', sessionId: 'sess-1' }
    expect(inTheWay.asked).toEqual(
      sent().map(() => ({ key: 'payments.answer', venueId: VENUE, actor })),
    )
  })

  it('refuses a wrong id, no answer, an answer nobody knows or a missing token', async () => {
    const refused = { ok: false, error: 'invalid' }
    expect(await answerRefundAction(on)).toEqual(refused)
    for (const wrong of [
      { ...on, answer: 'maybe' },
      { ...on, refundId: PAYMENT, answer: 'refunded' },
      { ...on, answer: 'refunded', amountMinor: 100 },
      { ...on, answer: 'refunded', pin: '12' },
    ]) {
      expect(await answerRefundAction(wrong)).toEqual(refused)
    }
    expect(await answerRefundUndoAction(on)).toEqual(refused)
    expect(await noReceiptAction({ ...on, refundId: PAYMENT })).toEqual(refused)
    expect(await noReceiptUndoAction(on)).toEqual(refused)
    expect(runTableCommand).not.toHaveBeenCalled()
  })

  it('tells the second person what the first one recorded', async () => {
    const answered = { ok: false, error: 'refund_answered', details: { answer: 'refunded' } }
    runTableCommand.mockResolvedValueOnce(answered)
    expect(await answerRefundAction({ ...on, answer: 'not_refunded' })).toEqual(answered)
  })

  it.each([
    [['not_allowed'], 'permission_denied'],
    [['not_allowed', 'pin_required'], 'pin_required'],
    [['venue_missing', 'not_allowed'], 'venue_missing'],
    [['actor_unknown'], 'actor_unknown'],
  ])('sends nothing when %j stands in the way', async (why, error) => {
    inTheWay.why = why
    const refused = { ok: false, error }
    expect(await answerRefundAction({ ...on, answer: 'refunded' })).toEqual(refused)
    expect(await answerRefundUndoAction({ ...on, undo })).toEqual(refused)
    expect(await noReceiptAction(on)).toEqual(refused)
    expect(await noReceiptUndoAction({ ...on, undo })).toEqual(refused)
    expect(runTableCommand).not.toHaveBeenCalled()
  })

  it('takes the person a PIN names, and passes on what is wrong with the PIN', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { refundId: REFUND } })
    const input = { ...on, answer: 'refunded', pin: '1234' }
    identifyAtSharedDevice.mockResolvedValueOnce({ ok: true, staffMemberId: STAFF, name: 'Mira' })
    // The shared tablet's line says who it was recorded as.
    expect(await answerRefundAction(input)).toEqual({
      ok: true,
      details: { refundId: REFUND, who: 'Mira' },
    })
    const actor = { kind: 'staff', staffMemberId: STAFF, sessionId: 'sess-1' }
    expect(inTheWay.asked).toEqual([{ key: 'payments.answer', venueId: VENUE, actor }])
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({ actor })

    identifyAtSharedDevice.mockResolvedValueOnce({ ok: false, code: 'pin_wrong' })
    expect(await answerRefundAction(input)).toEqual({ ok: false, error: 'pin_wrong' })
    identifyAtSharedDevice.mockResolvedValueOnce({
      ok: false,
      code: 'device_waiting',
      retryAfterSeconds: 40,
    })
    expect(await answerRefundAction(input)).toEqual({
      ok: false,
      error: 'device_waiting',
      retryAfterSeconds: 40,
    })
    expect(runTableCommand).toHaveBeenCalledTimes(1)
  })

  it('names the person a shared tablet remembers, and nobody on a person’s own session', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { refundId: REFUND } })
    expect(await noReceiptAction(on)).toEqual({ ok: true, details: { refundId: REFUND } })
    personAtSharedDevice.mockResolvedValue({
      deviceId: 'dv_1',
      staffMemberId: STAFF,
      name: 'Maria',
    })
    expect(await noReceiptAction(on)).toEqual({
      ok: true,
      details: { refundId: REFUND, who: 'Maria' },
    })
    // A refusal carries no name.
    runTableCommand.mockResolvedValue({ ok: false, error: 'refund_answered' })
    expect(await noReceiptAction(on)).toEqual({ ok: false, error: 'refund_answered' })
  })
})

describe('a venue the organisation cannot see (the `venue_missing` guard, RR-42)', () => {
  // Another organisation's venue and a made-up id are both `venue_missing` to the one check every
  // action asks first: none reaches the service path.
  const TABLE = 'tb_0123456789ABCDEFGHIJKL'
  const BAR = 'br_0123456789ABCDEFGHIJKL'
  const actions: [string, () => Promise<unknown>][] = [
    ['open a table', () => openTableAction({ venueId: VENUE, tableId: TABLE })],
    ['close a table', () => closeTableAction({ venueId: VENUE, tableId: TABLE })],
    ['open all tables', () => openAllTablesAction({ venueId: VENUE })],
    ['close all tables', () => closeAllTablesAction({ venueId: VENUE })],
    ['pause ordering', () => pauseOrderingAction({ venueId: VENUE, barId: BAR })],
    [
      'answer a payment question',
      () =>
        answerPaymentAction({
          venueId: VENUE,
          paymentId: PAYMENT,
          answering: 'close',
          answer: 'receipt_printed',
        }),
    ],
    ['mark a receipt Brought', () => receiptBroughtAction({ venueId: VENUE, paymentId: PAYMENT })],
  ]

  it.each(actions)(
    'refuses to %s, asking for the venue in the signed-in organisation',
    async (_, run) => {
      inTheWay.why = ['venue_missing']
      expect(await run()).toEqual({ ok: false, error: 'venue_missing' })
      // Everything it asks, it asks at that venue, as the person signed in.
      expect(inTheWay.asked.length).toBeGreaterThan(0)
      for (const one of inTheWay.asked) {
        expect(one).toMatchObject({ venueId: VENUE, actor: { userId: 'us_1' } })
      }
      expect(runTableCommand).not.toHaveBeenCalled()
      expect(queuePaymentStep).not.toHaveBeenCalled()
    },
  )
})

describe('the person a shared device remembers (D141 12.11, #324)', () => {
  const TABLE = 'tb_0123456789ABCDEFGHIJKL'
  const PAUSE = 'pa_0123456789ABCDEFGHIJKL'
  const maria = { deviceId: 'dv_1', staffMemberId: 'sm_1', name: 'Maria' }

  it('acts as the person still on the device, and names them in the answer', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { changed: true } })
    personAtSharedDevice.mockResolvedValue(maria)
    expect(await closeTableAction({ venueId: VENUE, tableId: TABLE })).toEqual({
      ok: true,
      details: { changed: true, who: 'Maria' },
    })
    // Her own short session acts: the write carries her, not the tablet's account, so a run of
    // work is typed once and the Log names a person.
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({
      actor: { kind: 'staff', staffMemberId: 'sm_1', sessionId: 'sess-1' },
    })
  })

  it('asks for a PIN when the person on the device may not do it', async () => {
    // A manager's PIN lifts a pause the person at the door may not lift: the sheet opens rather
    // than the tablet telling somebody who never asked that they may not.
    runTableCommand.mockResolvedValue({ ok: false, error: 'permission_denied' })
    personAtSharedDevice.mockResolvedValue(maria)
    expect(await liftOrderingAction({ venueId: VENUE, pauseId: PAUSE })).toEqual({
      ok: false,
      error: 'pin_required',
    })
    // A PIN typed for this very action keeps its own refusal: that person asked, and may not.
    identifyAtSharedDevice.mockResolvedValue({
      ok: true,
      staffMemberId: 'sm_2',
      name: 'Ivana',
      deviceId: 'dv_1',
    })
    expect(await liftOrderingAction({ venueId: VENUE, pauseId: PAUSE, pin: '1234' })).toEqual({
      ok: false,
      error: 'permission_denied',
    })
  })

  it('leaves the account acting where no device remembers anybody', async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: { changed: true } })
    expect(await closeTableAction({ venueId: VENUE, tableId: TABLE })).toEqual({
      ok: true,
      details: { changed: true },
    })
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({
      actor: { kind: 'user', userId: 'us_1', sessionId: 'sess-1' },
    })
  })

  it('does any other work of the night as the Restro team too (D211)', async () => {
    team.on = true
    runTableCommand.mockResolvedValue({ ok: true, details: { changed: true } })
    await closeTableAction({ venueId: VENUE, tableId: TABLE })
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({
      actor: { kind: 'operator', userId: 'us_1', sessionId: 'sess-1' },
    })
  })

  it('never asks the device about the Restro team own pause (D120)', async () => {
    team.on = true
    runTableCommand.mockResolvedValue({ ok: true, details: { changed: true } })
    personAtSharedDevice.mockResolvedValue(maria)
    await liftRestroPauseAction({ venueId: VENUE, pauseId: PAUSE })
    expect(personAtSharedDevice).not.toHaveBeenCalled()
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({ actor: { kind: 'operator' } })
  })

  it("registers the tablet's push address as its account, not the person it remembers (C1)", async () => {
    runTableCommand.mockResolvedValue({ ok: true, details: {} })
    personAtSharedDevice.mockResolvedValue(maria)
    const push = {
      venueId: VENUE,
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      p256dh: `B${'p'.repeat(86)}`,
      auth: 'a'.repeat(22),
    }
    expect(await subscribePushAction(push)).toEqual({ ok: true, details: {} })
    expect(personAtSharedDevice).not.toHaveBeenCalled()
    expect(runTableCommand.mock.calls[0]?.[0]).toMatchObject({
      actor: { kind: 'user', userId: 'us_1', sessionId: 'sess-1' },
    })
    expect(runTableCommand.mock.calls[0]?.[1]).toMatchObject({ type: 'push.subscribe' })
  })
})
