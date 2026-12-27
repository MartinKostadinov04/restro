import type { SongGuestRequest } from '@restro/shell'
import { describe, expect, it } from 'vitest'

import {
  FREE_PLAYED_READS,
  followReads,
  MONEY_READS,
  readsFor,
  STATE_POLL_MS,
  spendRead,
  wantsRead,
} from './keep-reading'

const NO_LIMIT = Number.POSITIVE_INFINITY

function request(over: Partial<SongGuestRequest> = {}): SongGuestRequest {
  return {
    id: 'sq_0000000000000000000001',
    kind: 'song',
    title: 'Song',
    artist: 'Artist',
    isFree: false,
    ownFree: false,
    status: 'waiting',
    place: 1,
    attachedToId: null,
    ahead: null,
    moneyState: 'held',
    moneyWasHeld: true,
    reason: null,
    amountMinor: 500,
    currency: 'EUR',
    canWithdraw: false,
    withdrawn: false,
    report: null,
    canReport: false,
    ...over,
  }
}

const played = (over: Partial<SongGuestRequest> = {}) => request({ status: 'played', ...over })
const FREE = { isFree: true, ownFree: true, moneyState: null, moneyWasHeld: false }
const report = (state: 'open' | 'reviewing' | 'closed') =>
  ({ state, reason: 'not_played', reply: null }) as never

describe('readsFor', () => {
  it('has no limit while the request is live', () => {
    expect(readsFor(request({ moneyState: 'awaiting_guest' }))).toBe(NO_LIMIT)
    expect(readsFor(request())).toBe(NO_LIMIT)
    expect(readsFor(request({ status: 'with_dj' }))).toBe(NO_LIMIT)
    expect(readsFor(request(FREE))).toBe(NO_LIMIT)
  })

  it('is limited for a request whose stop is recorded, so a later truth still arrives (#1290)', () => {
    expect(readsFor(request({ stopped: 'uncharged_held' }))).toBe(MONEY_READS)
    expect(readsFor(request({ stopped: 'checking' }))).toBe(NO_LIMIT)
  })

  it('waits out the undo of a free song marked played', () => {
    expect(readsFor(played(FREE))).toBe(FREE_PLAYED_READS)
  })

  it('goes by their own ask where a later guest paid for the song', () => {
    expect(readsFor(played({ ...FREE, isFree: false }))).toBe(FREE_PLAYED_READS)
  })

  it('waits for the payment of a played song to end', () => {
    for (const moneyState of ['held', 'cancelling', 'a_state_of_tomorrow', null]) {
      expect(readsFor(played({ moneyState })), String(moneyState)).toBe(MONEY_READS)
    }
  })

  it('stops once the payment of a played song has ended', () => {
    for (const moneyState of ['captured', 'released', 'not_charged', 'outcome_unknown']) {
      expect(readsFor(played({ moneyState })), moneyState).toBe(0)
    }
  })

  it('stops on a request that ended without a play', () => {
    expect(readsFor(request({ status: 'released', moneyState: 'released' }))).toBe(0)
    expect(readsFor(request({ status: 'not_played', ...FREE }))).toBe(0)
    expect(readsFor(request({ withdrawn: true, moneyState: 'released' }))).toBe(0)
  })

  it('waits while the release is in progress', () => {
    expect(readsFor(request({ status: 'swept', moneyState: 'held' }))).toBe(MONEY_READS)
    expect(readsFor(request({ withdrawn: true, moneyState: 'cancelling' }))).toBe(MONEY_READS)
  })

  it('waits while a report on an ended request has no answer', () => {
    const over = { status: 'not_played', moneyState: 'released' }
    expect(readsFor(request({ ...over, report: report('open') }))).toBe(MONEY_READS)
    expect(readsFor(request({ ...over, report: report('reviewing') }))).toBe(MONEY_READS)
    expect(readsFor(request({ ...over, report: report('closed') }))).toBe(0)
  })
})

describe('the two limits', () => {
  // The web app's pages may not import the service's constants (dependency-cruiser), so they are
  // restated: MARK_UNDO_MS (core/service/songs/rows.ts), PAYMENT_STUCK_MS (alert-rules.ts).
  const MARK_UNDO_MS = 60_000
  const PAYMENT_STUCK_MS = 10 * 60_000

  it('outlast the undo and the time until a payment counts as stuck', () => {
    expect(FREE_PLAYED_READS * STATE_POLL_MS).toBeGreaterThan(MARK_UNDO_MS)
    expect(MONEY_READS * STATE_POLL_MS).toBeGreaterThan(PAYMENT_STUCK_MS)
  })
})

describe('the ledger', () => {
  const spend = (times: number, rows: SongGuestRequest[]) => {
    let ledger = followReads(new Map(), rows)
    for (let i = 0; i < times; i += 1) ledger = followReads(spendRead(ledger), rows)
    return ledger
  }

  it('runs out after the reads a request deserves', () => {
    expect(wantsRead(spend(FREE_PLAYED_READS - 1, [played(FREE)]))).toBe(true)
    expect(wantsRead(spend(FREE_PLAYED_READS, [played(FREE)]))).toBe(false)
  })

  it('starts the wait again when a row changes, and for a second play', () => {
    const undone = followReads(spend(FREE_PLAYED_READS, [played(FREE)]), [request(FREE)])
    expect(wantsRead(undone)).toBe(true)
    const again = followReads(spendRead(undone), [played(FREE)])
    expect(again.get(played().id)?.spent).toBe(0)
  })

  it('drops a request that left the list', () => {
    expect(followReads(spend(1, [request()]), []).size).toBe(0)
  })
})
