// The payment recovery's choices (#112), pure, on a clock: what one pass does about a payment from
// its state and how long nobody touched it. A payment the worker moves on is taken on again after a
// minute untouched and reported to Restro's team when it stays in the worker's own states for 10
// minutes; a payment at the card form is checked after a minute; one waiting for a payment table
// asks for one again; a hold past its capture deadline is read back while it waits for a table or a
// manager's answer; a refused release is read back
// later, never at once; a final payment and an answered one are left alone. The passes themselves
// run on Postgres in payments.test.ts and payment-route.test.ts.
import { PAYMENT_STUCK_MS } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import {
  FINAL_TABLE_READ_SECONDS,
  PAYMENT_STALE_MS,
  type RecoveryRow,
  recoveryActions,
} from '../src/jobs/payment-recovery'
import { hasNextStep } from '../src/jobs/payments'

const row = (partial: Partial<RecoveryRow>): RecoveryRow => ({
  kind: 'on_bill',
  state: 'priced',
  reason: null,
  paymentTableId: null,
  idleMs: 0,
  changedMs: 0,
  captureDue: false,
  releaseRefused: false,
  holdUnread: false,
  ...partial,
})

describe('a payment at an account the venue removed Restro from (D213)', () => {
  const removed = (partial: Partial<RecoveryRow>) =>
    recoveryActions(row({ accountRemoved: true, idleMs: PAYMENT_STALE_MS, ...partial }))

  it('is ended whatever it waits for: a table, a DJ, a deadline or a refused release', () => {
    expect(removed({ state: 'held' })).toContain('prepare')
    expect(removed({ kind: 'song_request', state: 'held' })).toEqual(['prepare'])
    expect(removed({ kind: 'prepayment', state: 'held' })).toEqual(['prepare'])
    expect(removed({ state: 'cancelling', releaseRefused: true })).toEqual(['prepare'])
    // The same payments wait where the account works.
    expect(recoveryActions(row({ kind: 'song_request', state: 'held', idleMs: 1e9 }))).toEqual([])
  })

  it('is left alone while a job may be at it, once its money was taken, and once it has ended', () => {
    const song = { kind: 'song_request', state: 'held' } as const
    expect(removed({ ...song, idleMs: PAYMENT_STALE_MS - 1 })).toEqual([])
    expect(removed({ ...song, capturedMinor: 500 })).toEqual([])
    expect(removed({ state: 'not_charged' })).toEqual([])
    expect(removed({ state: 'outcome_unknown' })).toEqual([])
  })
})

describe('one pass of the payment recovery', () => {
  it('takes a payment the worker moves on again after a minute untouched, not before', () => {
    for (const state of ['requested', 'priced', 'cancelling', 'isolated', 'checked', 'closed']) {
      expect(recoveryActions(row({ state, idleMs: PAYMENT_STALE_MS - 1 }))).toEqual([])
      expect(recoveryActions(row({ state, idleMs: PAYMENT_STALE_MS }))).toEqual(['prepare'])
    }
    // A payment waiting for a payment table asks for one again.
    for (const state of ['held', 'queued']) {
      expect(recoveryActions(row({ state, idleMs: PAYMENT_STALE_MS }))).toEqual(['prepare'])
    }
  })

  it("tells Restro's team about one still in the worker's own states 10 minutes after its last change", () => {
    const stale = { idleMs: PAYMENT_STALE_MS }
    for (const state of [
      'requested',
      'priced',
      'cancelling',
      'isolated',
      'checked',
      'closed',
      'entered',
    ]) {
      const paymentTableId = 'tb_payment'
      expect(
        recoveryActions(row({ state, paymentTableId, ...stale, changedMs: PAYMENT_STUCK_MS - 1 })),
      ).toEqual(['prepare'])
      expect(
        recoveryActions(row({ state, paymentTableId, ...stale, changedMs: PAYMENT_STUCK_MS })),
      ).toEqual(['prepare', 'stuck'])
    }
    // Waiting for a free payment table is not stuck, however long it takes.
    for (const state of ['held', 'queued']) {
      expect(recoveryActions(row({ state, ...stale, changedMs: 3_600_000 }))).toEqual(['prepare'])
    }
  })

  // A guest's open phone queues a run at every poll, and each run records its steps (#1290).
  it('counts the ten minutes from the last change of state, never from the last step', () => {
    const paymentTableId = 'tb_payment'
    const busy = { state: 'checked', paymentTableId, idleMs: 0 }
    expect(recoveryActions(row({ ...busy, changedMs: PAYMENT_STUCK_MS - 1 }))).toEqual([])
    expect(recoveryActions(row({ ...busy, changedMs: PAYMENT_STUCK_MS }))).toEqual(['stuck'])
    for (const state of ['held', 'queued']) {
      expect(recoveryActions(row({ state, idleMs: 0, changedMs: 3_600_000 }))).toEqual([])
    }
  })

  it('checks a payment at the card form after a minute nobody looked at it', () => {
    expect(recoveryActions(row({ state: 'awaiting_guest', idleMs: PAYMENT_STALE_MS - 1 }))).toEqual(
      [],
    )
    expect(recoveryActions(row({ state: 'awaiting_guest', idleMs: PAYMENT_STALE_MS }))).toEqual([
      'check',
    ])
  })

  it('reads a hold past its capture deadline back while it waits for a table or an answer', () => {
    for (const state of ['held', 'queued']) {
      expect(recoveryActions(row({ state, captureDue: true }))).toEqual(['check'])
      expect(recoveryActions(row({ state, idleMs: PAYMENT_STALE_MS, captureDue: true }))).toEqual([
        'check',
      ])
    }
    for (const reason of [
      'close_unknown',
      'close_refused',
      'lines_not_back',
      'enter_unknown',
      'entered_check_failed',
    ]) {
      expect(recoveryActions(row({ state: 'unconfirmed', reason, idleMs: 86_400_000 }))).toEqual([])
      expect(recoveryActions(row({ state: 'unconfirmed', reason, captureDue: true }))).toEqual([
        'check',
      ])
    }
  })

  // D202: the money is taken before the close. Nothing is held any more, so no deadline is read
  // back; the close still to send is taken on again like any step; asked, it waits for a person.
  it('reads no deadline back once the money is taken, and sends the close still due', () => {
    const taken = { capturedMinor: 2_200, captureDue: true }
    for (const reason of ['close_unknown', 'close_refused']) {
      expect(
        recoveryActions(row({ state: 'unconfirmed', reason, ...taken, idleMs: 86_400_000 })),
      ).toEqual([])
    }
    expect(recoveryActions(row({ state: 'checked', ...taken, idleMs: PAYMENT_STALE_MS }))).toEqual([
      'prepare',
    ])
    // Not taken yet: the hold is read back as before.
    for (const state of ['held', 'queued']) {
      expect(recoveryActions(row({ state, captureDue: true, capturedMinor: null }))).toEqual([
        'check',
      ])
    }
  })

  // D202 changes the bill's route only: a booking's prepayment and a song request's hold keep their
  // own routes (#582, #523), whatever state or amount taken they show.
  it('never routes a prepayment or a song payment through the bill route', () => {
    for (const kind of ['prepayment', 'song_request']) {
      for (const state of ['held', 'queued', 'isolated', 'checked', 'closed', 'unconfirmed']) {
        for (const capturedMinor of [null, 2_200]) {
          const payment = { kind, state, reason: null, paymentTableId: 'tb_x', capturedMinor }
          expect(hasNextStep(payment), `${kind} ${state}`).toBe(false)
        }
      }
    }
  })

  it('takes a pay-first sent order on again from its entry or its check (#113)', () => {
    const payFirst = { kind: 'pay_first', paymentTableId: 'tb_payment', idleMs: PAYMENT_STALE_MS }
    for (const state of ['queued', 'entered', 'checked', 'closed']) {
      expect(recoveryActions(row({ ...payFirst, state }))).toEqual(['prepare'])
    }
    // "No receipt" on a pay-first sent order cancels it at once: nothing is left at `unconfirmed`.
    expect(
      recoveryActions(row({ ...payFirst, state: 'unconfirmed', reason: 'no_receipt' })),
    ).toEqual([])
  })

  it('reads a refused release back later, never releasing it at once', () => {
    expect(
      recoveryActions(row({ state: 'cancelling', releaseRefused: true, changedMs: 3_600_000 })),
    ).toEqual(['read_back_later'])
  })

  it("tells the team past the bound of a group payment's refused release, which alerts nobody else (#1215)", () => {
    const refused = { state: 'cancelling', releaseRefused: true, shared: true }
    expect(recoveryActions(row({ ...refused, changedMs: PAYMENT_STUCK_MS - 1 }))).toEqual([
      'read_back_later',
    ])
    expect(recoveryActions(row({ ...refused, changedMs: PAYMENT_STUCK_MS }))).toEqual([
      'read_back_later',
      'stuck',
    ])
  })

  // Its money is due, or it is to be let go (#1233, #1261): `overdueMs` says since when.
  it("tells the team of a song request's overdue hold at the bound, and goes on trying", () => {
    const held = { kind: 'song_request', state: 'held', songStepDue: true }
    const stale = { ...held, idleMs: PAYMENT_STALE_MS }
    expect(recoveryActions(row({ ...stale, overdueMs: PAYMENT_STUCK_MS - 1 }))).toEqual(['prepare'])
    expect(recoveryActions(row({ ...stale, overdueMs: PAYMENT_STUCK_MS }))).toEqual([
      'prepare',
      'stuck',
    ])
    // Tried a moment ago: not queued again yet, and told all the same.
    expect(recoveryActions(row({ ...held, overdueMs: PAYMENT_STUCK_MS }))).toEqual(['stuck'])
    expect(
      recoveryActions(row({ ...stale, songReconcileDue: true, overdueMs: PAYMENT_STUCK_MS })),
    ).toEqual(['check', 'stuck'])
    expect(recoveryActions(row({ ...stale, overdueMs: null }))).toEqual(['prepare'])
  })

  it('reads a hold the last check could not read back later, the team told past the bound', () => {
    const unread = { state: 'cancelling', holdUnread: true }
    expect(recoveryActions(row({ ...unread, changedMs: PAYMENT_STUCK_MS - 1 }))).toEqual([
      'read_back_later',
    ])
    expect(recoveryActions(row({ ...unread, changedMs: PAYMENT_STUCK_MS }))).toEqual([
      'read_back_later',
      'stuck',
    ])
  })

  it('reads the payment table of a final payment later, never on every pass (#166)', () => {
    expect(FINAL_TABLE_READ_SECONDS).toBeGreaterThanOrEqual(5 * 60)
    expect(FINAL_TABLE_READ_SECONDS).toBeLessThanOrEqual(10 * 60)
    for (const state of [
      'captured',
      'released',
      'stranded',
      'capture_failed',
      // Restro lost access to the account (D213): only the POS table is read, never the provider.
      'not_charged',
      'outcome_unknown',
    ]) {
      const left = row({ state, paymentTableId: 'tb_payment', idleMs: PAYMENT_STALE_MS })
      expect(recoveryActions(left)).toEqual(['free_later'])
      // Not touched for a minute yet: nothing is queued.
      expect(recoveryActions({ ...left, idleMs: PAYMENT_STALE_MS - 1 })).toEqual([])
    }
  })

  it('gives the payment table back after "Paid twice", and not while staff are still asked (#1510)', () => {
    const held = { state: 'unconfirmed', paymentTableId: 'tb_payment', capturedMinor: 2_150 }
    const stale = { ...held, idleMs: PAYMENT_STALE_MS }
    expect(recoveryActions(row({ ...stale, reason: 'paid_twice' }))).toEqual(['free_later'])
    expect(recoveryActions(row({ ...held, reason: 'paid_twice' }))).toEqual([])
    expect(recoveryActions(row({ ...stale, reason: 'paid_twice', paymentTableId: null }))).toEqual(
      [],
    )
    for (const reason of ['close_refused', 'close_unknown']) {
      expect(recoveryActions(row({ ...stale, reason }))).not.toContain('free_later')
    }
  })

  it('looks again, minutes later, for lines left on a table that was freed since (#1290)', () => {
    const left = row({ state: 'not_charged', idleMs: PAYMENT_STALE_MS, linesAwaited: true })
    expect(recoveryActions(left)).toEqual(['free_later'])
    expect(recoveryActions({ ...left, idleMs: PAYMENT_STALE_MS - 1 })).toEqual([])
    expect(recoveryActions({ ...left, linesAwaited: false })).toEqual([])
    // Nobody knows whether this one was charged: nothing is looked for.
    expect(recoveryActions({ ...left, state: 'outcome_unknown' })).toEqual([])
  })

  it('leaves a payment alone whose account Restro lost access to, whatever it was for (D213)', () => {
    for (const state of ['not_charged', 'outcome_unknown']) {
      for (const kind of ['on_bill', 'pay_first', 'prepayment', 'song_request']) {
        const ended = row({
          kind,
          state,
          idleMs: 86_400_000,
          changedMs: 86_400_000,
          overdueMs: 86_400_000,
          captureDue: true,
          prepaymentAnswered: true,
        })
        expect(recoveryActions(ended), `${kind} ${state}`).toEqual([])
        expect(recoveryActions({ ...ended, shared: true }), `${kind} ${state}`).toEqual([])
      }
    }
  })

  it('leaves a final payment and an answered one alone', () => {
    for (const state of ['captured', 'released', 'stranded', 'capture_failed']) {
      expect(recoveryActions(row({ state, idleMs: 86_400_000, captureDue: true }))).toEqual([])
    }
    // Answered "Receipt printed" or "No receipt": the route goes on from the answer.
    for (const reason of ['receipt_printed', 'no_receipt']) {
      expect(
        recoveryActions(row({ state: 'unconfirmed', reason, idleMs: PAYMENT_STALE_MS })),
      ).toEqual(['prepare'])
    }
  })
})

describe("one pass over a booking's prepayment (#582, #661)", () => {
  const prepayment = (partial: Partial<RecoveryRow>) => row({ kind: 'prepayment', ...partial })

  it("tells Restro's team about one still cancelling 10 minutes after its last change", () => {
    const cancelling = { state: 'cancelling', idleMs: PAYMENT_STALE_MS }
    expect(recoveryActions(prepayment({ ...cancelling, changedMs: PAYMENT_STUCK_MS - 1 }))).toEqual(
      ['prepare'],
    )
    expect(recoveryActions(prepayment({ ...cancelling, changedMs: PAYMENT_STUCK_MS }))).toEqual([
      'prepare',
      'stuck',
    ])
    // A refused release is read back later, and the team told past the same bound.
    const refused = { state: 'cancelling', releaseRefused: true }
    expect(recoveryActions(prepayment({ ...refused, changedMs: PAYMENT_STUCK_MS - 1 }))).toEqual([
      'read_back_later',
    ])
    expect(recoveryActions(prepayment({ ...refused, changedMs: PAYMENT_STUCK_MS }))).toEqual([
      'read_back_later',
      'stuck',
    ])
  })

  it('prepares a held one again once an earlier one of its booking was charged after all (#1290)', () => {
    const held = { state: 'held', chargedBefore: true }
    expect(recoveryActions(prepayment({ ...held, idleMs: PAYMENT_STALE_MS - 1 }))).toEqual([])
    expect(recoveryActions(prepayment({ ...held, idleMs: PAYMENT_STALE_MS }))).toEqual(['prepare'])
    expect(
      recoveryActions(prepayment({ ...held, idleMs: PAYMENT_STALE_MS, captureDue: true })),
    ).toEqual(['check'])
  })

  it("tells Restro's team about a held one whose capture is overdue past the bound", () => {
    const held = { state: 'held', prepaymentAnswered: true, idleMs: PAYMENT_STALE_MS }
    expect(recoveryActions(prepayment({ ...held, overdueMs: null }))).toEqual(['prepare'])
    expect(recoveryActions(prepayment({ ...held, overdueMs: PAYMENT_STUCK_MS - 1 }))).toEqual([
      'prepare',
    ])
    expect(recoveryActions(prepayment({ ...held, overdueMs: PAYMENT_STUCK_MS }))).toEqual([
      'prepare',
      'stuck',
    ])
    // Past its hold's deadline it is read back, and the team told past the bound.
    expect(
      recoveryActions(prepayment({ ...held, captureDue: true, overdueMs: PAYMENT_STUCK_MS })),
    ).toEqual(['check', 'stuck'])
    // A request nobody answered yet, its deadline still ahead: nothing to do and nothing stuck.
    expect(
      recoveryActions(prepayment({ state: 'held', idleMs: 86_400_000, overdueMs: null })),
    ).toEqual([])
  })
})
