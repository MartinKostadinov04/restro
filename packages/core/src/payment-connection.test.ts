// The four checks of D125 2.3 and the rule that paying turns on only when every one passes (#109):
// pure, no database. What the platform cannot read is the owner's tick and starts as "not done"; a
// stored value that does not parse reads as nothing done; any state but connected is off.
import { describe, expect, it } from 'vitest'

import type { LegalDetails } from './legal-details'
import {
  type AccountChecks,
  accessRemovedAt,
  NO_CHECKS,
  PAYING_CHECKS,
  type PaymentTableFacts,
  payingReadiness,
  readAccountChecks,
  readEarlierAccounts,
} from './payment-connection'

const TICK = { at: '2026-10-27T10:00:00Z', by: 'user:u1' }
const READY: AccountChecks = {
  ...NO_CHECKS,
  cardPayments: true,
  ticks: { cardTypeInTill: TICK, receiptEmailsOff: TICK, publicDetails: null },
}
const MARKED: PaymentTableFacts = { paymentTables: 2, queuesWithoutOne: 0 }
const NONE: PaymentTableFacts = { paymentTables: 0, queuesWithoutOne: 0 }
const LEGAL: LegalDetails = {
  name: 'Club EOOD',
  eik: '123456789',
  address: 'Sofia, 1 Vitosha Blvd',
  privacyUrl: 'https://club.example/privacy',
}

describe('payingReadiness', () => {
  it('is off for an account nobody ticked, listing every check in D125’s order', () => {
    const readiness = payingReadiness({
      state: 'connected',
      checks: NO_CHECKS,
      tables: NONE,
      legalDetails: null,
    })
    expect(readiness.on).toBe(false)
    expect(readiness.missing).toEqual([...PAYING_CHECKS, 'legalDetails'])
    expect(readiness.checks.map((c) => [c.check, c.source])).toEqual([
      ['cardPayments', 'provider'],
      ['cardTypeInTill', 'owner'],
      ['paymentTables', 'venue'],
      ['receiptEmailsOff', 'owner'],
    ])
  })

  it('is on only when the account is connected and all four pass', () => {
    expect(
      payingReadiness({ state: 'connected', checks: READY, tables: MARKED, legalDetails: LEGAL }),
    ).toMatchObject({
      on: true,
      missing: [],
    })
    for (const state of ['connecting', 'lost_access', 'disconnected', null] as const) {
      expect(
        payingReadiness({ state, checks: READY, tables: MARKED, legalDetails: LEGAL }).on,
      ).toBe(false)
    }
  })

  it('stays off while any legal detail is missing, and names it last (#198, D127 log 1.6)', () => {
    const off = payingReadiness({
      state: 'connected',
      checks: READY,
      tables: MARKED,
      legalDetails: null,
    })
    expect(off).toMatchObject({ on: false, missing: ['legalDetails'] })
    const all = payingReadiness({
      state: 'connected',
      checks: NO_CHECKS,
      tables: NONE,
      legalDetails: null,
    })
    expect(all.missing.at(-1)).toBe('legalDetails')
  })

  it('names the one check that is missing', () => {
    const without = (change: Partial<AccountChecks>, tables = MARKED) =>
      payingReadiness({
        state: 'connected',
        checks: { ...READY, ...change },
        tables,
        legalDetails: LEGAL,
      }).missing
    expect(without({ cardPayments: false })).toEqual(['cardPayments'])
    expect(
      without({ ticks: { cardTypeInTill: null, receiptEmailsOff: TICK, publicDetails: null } }),
    ).toEqual(['cardTypeInTill'])
    expect(
      without({ ticks: { cardTypeInTill: TICK, receiptEmailsOff: null, publicDetails: null } }),
    ).toEqual(['receiptEmailsOff'])
    expect(without({}, NONE)).toEqual(['paymentTables'])
  })

  it('wants a payment table in every queue that has tables', () => {
    const queues = payingReadiness({
      state: 'connected',
      checks: READY,
      tables: { paymentTables: 1, queuesWithoutOne: 1 },
      legalDetails: LEGAL,
    })
    expect(queues.missing).toEqual(['paymentTables'])
  })

  it('shows the provider’s words only while card payments are not allowed', () => {
    const waiting = { ...READY, cardPayments: false, missing: ['bank account'] }
    expect(
      payingReadiness({
        state: 'connected',
        checks: waiting,
        tables: MARKED,
        legalDetails: LEGAL,
      }).providerMissing,
    ).toEqual(['bank account'])
    expect(
      payingReadiness({
        state: 'connected',
        checks: { ...READY, missing: ['stale'] },
        tables: MARKED,
        legalDetails: LEGAL,
      }).providerMissing,
    ).toEqual([])
  })
})

describe('readAccountChecks', () => {
  it('reads nothing done from nothing, or from anything that does not parse', () => {
    expect(readAccountChecks({})).toEqual(NO_CHECKS)
    expect(readAccountChecks(null)).toEqual(NO_CHECKS)
    expect(readAccountChecks({ cardPayments: 'yes' })).toEqual(NO_CHECKS)
    // A tick without who or when is not a tick.
    expect(readAccountChecks({ ticks: { cardTypeInTill: { at: 'now' } } })).toEqual(NO_CHECKS)
  })

  it('keeps what was stored', () => {
    expect(
      readAccountChecks({
        cardPayments: true,
        missing: ['x'],
        lostReason: 'access_removed',
        ticks: { cardTypeInTill: TICK },
      }),
    ).toMatchObject({
      cardPayments: true,
      missing: ['x'],
      lostReason: 'access_removed',
      ticks: { cardTypeInTill: TICK, receiptEmailsOff: null },
    })
  })

  it('keeps a key it does not know, so a write puts it back as it was', () => {
    const read = readAccountChecks({
      cardPayments: true,
      someFutureKey: { nested: true },
      ticks: {
        cardTypeInTill: { ...TICK, someFutureKey: 1 },
        receiptEmailsOff: TICK,
        someFutureTick: TICK,
      },
    })
    expect(read).toEqual({
      ...NO_CHECKS,
      cardPayments: true,
      someFutureKey: { nested: true },
      ticks: {
        cardTypeInTill: { ...TICK, someFutureKey: 1 },
        receiptEmailsOff: TICK,
        publicDetails: null,
        someFutureTick: TICK,
      },
    })
  })

  it('resets only the value that is bad, not the ticks or the mark beside it', () => {
    const read = readAccountChecks({
      cardPayments: 'yes',
      missing: 'bank account',
      lostReason: 'access_removed',
      guestHost: 7,
      ticks: { cardTypeInTill: TICK, receiptEmailsOff: { at: 'now' } },
    })
    expect(read).toEqual({
      ...NO_CHECKS,
      lostReason: 'access_removed',
      ticks: { cardTypeInTill: TICK, receiptEmailsOff: null, publicDetails: null },
    })
    // A reason this version does not know reads as none, and the ticks stay.
    expect(
      readAccountChecks({ lostReason: 'something_new', ticks: { cardTypeInTill: TICK } }),
    ).toMatchObject({ lostReason: null, ticks: { cardTypeInTill: TICK, receiptEmailsOff: null } })
  })
})

describe('accessRemovedAt (D213)', () => {
  const at = (accountRef: string, providerKind = 'sim-pay') => ({ providerKind, accountRef })
  const row = (checks: unknown, accountRef: string | null = 'acct_b') => ({
    providerKind: 'sim-pay',
    accountRef,
    checks,
  })
  const EARLIER = {
    earlierAccounts: [
      { providerKind: 'sim-pay', accountRef: 'acct_a', removedAt: '2026-11-01T10:00:00.000Z' },
      { providerKind: 'sim-pay', accountRef: 'acct_left', removedAt: null },
    ],
  }

  it('is true only for the account the removal is about', () => {
    expect(accessRemovedAt(row({ lostReason: 'access_removed' }), at('acct_b'))).toBe(true)
    expect(accessRemovedAt(row({ lostReason: 'access_removed' }), at('acct_a'))).toBe(false)
    expect(accessRemovedAt(row(EARLIER), at('acct_a'))).toBe(true)
    expect(accessRemovedAt(row(EARLIER), at('acct_b'))).toBe(false)
    expect(accessRemovedAt(row(EARLIER, null), at('acct_a'))).toBe(true)
    // The same text at another provider is another account.
    expect(accessRemovedAt(row(EARLIER), at('acct_a', 'other-pay'))).toBe(false)
  })

  it('keeps the accounts it can read when one entry cannot be read', () => {
    for (const broken of [null, 'acct_x', { accountRef: 'acct_x' }, { ...EARLIER, removedAt: 7 }]) {
      const checks = { earlierAccounts: [broken, ...EARLIER.earlierAccounts] }
      const read = readAccountChecks(checks)
      expect(readEarlierAccounts(read)).toMatchObject({
        accounts: EARLIER.earlierAccounts,
        unreadable: true,
      })
      // Kept as it is, so whoever writes the checks writes it back (#1290).
      expect(read.earlierAccounts).toEqual(checks.earlierAccounts)
      expect(accessRemovedAt(row(checks), at('acct_a'))).toBe(true)
      expect(accessRemovedAt(row(checks), at('acct_left'))).toBe(false)
    }
    const noList = readAccountChecks({ cardPayments: true, earlierAccounts: 'not a list' })
    expect(noList).toMatchObject({ cardPayments: true, earlierAccounts: 'not a list' })
    expect(readEarlierAccounts(noList)).toEqual({ accounts: [], unreadable: true })
  })

  it('has no earlier account, and nothing unreadable, where none was ever stored', () => {
    for (const checks of [{ cardPayments: true }, { cardPayments: true, earlierAccounts: null }]) {
      const read = readAccountChecks(checks)
      expect(read).toMatchObject({ cardPayments: true, earlierAccounts: [] })
      expect(readEarlierAccounts(read)).toEqual({ accounts: [], unreadable: false })
    }
  })

  it('is false for a restricted account, one left behind with no removal, and an unknown one', () => {
    expect(accessRemovedAt(row({ lostReason: 'account_restricted' }), at('acct_b'))).toBe(false)
    expect(accessRemovedAt(row(EARLIER), at('acct_left'))).toBe(false)
    expect(accessRemovedAt(row(EARLIER), at('acct_never'))).toBe(false)
    expect(accessRemovedAt(null, at('acct_a'))).toBe(false)
    expect(accessRemovedAt(row('not checks at all'), at('acct_b'))).toBe(false)
  })
})
