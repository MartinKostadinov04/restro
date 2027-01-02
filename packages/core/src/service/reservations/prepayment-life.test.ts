// The prepayment's life as staff read it (#583): pure, the clock handed in, the warning's point read
// from the provider's own deadline and never from a constant expiry.
import { describe, expect, it } from 'vitest'

import {
  confirmOffersLink,
  PREPAYMENT_WARN_BEFORE_MS,
  type PrepaymentFacts,
  paidInCashOffered,
  paymentLinkOffered,
  prepaymentLife,
  prepaymentWanted,
  prepaymentWarnAt,
  prepaymentWarnDue,
  recordMoneyOffered,
} from './prepayment-life'

const HOUR = 60 * 60_000
const NOW = new Date('2026-12-04T20:00:00.000Z')
const at = (hoursFromNow: number) => new Date(NOW.getTime() + hoursFromNow * HOUR)

const facts = (over: Partial<PrepaymentFacts> = {}): PrepaymentFacts => ({
  prepayState: 'none',
  prepayMethod: null,
  payment: null,
  lateCharge: null,
  ...over,
})
const held = (captureBefore: Date | null, over: Partial<PrepaymentFacts> = {}) =>
  facts({
    prepayState: 'held',
    payment: { state: 'held', reason: null, captureBefore },
    ...over,
  })

describe('prepaymentLife', () => {
  it('reads each stored state', () => {
    expect(prepaymentLife(facts(), NOW)).toBe('none')
    expect(prepaymentLife(facts({ prepayState: 'asked' }), NOW)).toBe('pending')
    expect(prepaymentLife(held(at(100)), NOW)).toBe('held')
    expect(prepaymentLife(facts({ prepayState: 'taken' }), NOW)).toBe('taken')
    expect(
      prepaymentLife(
        facts({
          prepayState: 'released',
          payment: { state: 'released', reason: 'declined', captureBefore: null },
        }),
        NOW,
      ),
    ).toBe('released')
  })

  it('reads a hold the provider let go at its deadline as lapsed', () => {
    expect(
      prepaymentLife(
        facts({
          prepayState: 'released',
          payment: { state: 'released', reason: 'expired', captureBefore: at(-1) },
        }),
        NOW,
      ),
    ).toBe('lapsed')
  })

  // The money may have been taken, or may still be: only the payment's ending says which (D214).
  it('reads a hold past its deadline as being checked until its payment has ended', () => {
    expect(prepaymentLife(held(at(-0.01)), NOW)).toBe('checking')
    expect(prepaymentLife(held(at(-24 * 30)), NOW)).toBe('checking')
    expect(prepaymentLife(held(at(0)), NOW)).toBe('checking')
    expect(prepaymentLife(held(at(0.01)), NOW)).toBe('held')
    // No deadline known: it is held until the provider says otherwise.
    expect(prepaymentLife(held(null), NOW)).toBe('held')
  })

  describe('once Restro lost access to the payment account (D213)', () => {
    const lost = (state: string, over: Partial<PrepaymentFacts> = {}, captureBefore = at(100)) =>
      facts({
        prepayState: 'held',
        payment: { state, reason: null, captureBefore },
        ...over,
      })

    it('reads a payment never charged as let go, before and after its deadline', () => {
      for (const before of [at(100), at(-1)]) {
        expect(prepaymentLife(lost('not_charged', {}, before), NOW)).toBe('released')
      }
      expect(prepaymentLife(lost('not_charged', { prepayState: 'released' }), NOW)).toBe('released')
      // Asked again after it: pending, as after a payment that was not taken.
      expect(prepaymentLife(lost('not_charged', { prepayState: 'asked' }), NOW)).toBe('pending')
    })

    it('reads an unknown outcome as unknown, whatever the booking still says', () => {
      for (const prepayState of ['asked', 'held', 'taken', 'released']) {
        for (const before of [at(100), at(-1)]) {
          expect(prepaymentLife(lost('outcome_unknown', { prepayState }, before), NOW)).toBe(
            'unknown',
          )
        }
      }
    })

    it('still reads money a person recorded as taken', () => {
      for (const state of ['not_charged', 'outcome_unknown']) {
        expect(prepaymentLife(lost(state, { prepayMethod: 'card' }), NOW)).toBe('taken')
      }
    })

    it('offers neither link nor cash for an unknown outcome, only recording by hand', () => {
      expect(prepaymentWanted('unknown')).toBe(false)
      for (const status of ['requested', 'reserved', 'seated']) {
        expect(paymentLinkOffered('unknown', status), status).toBe(false)
        expect(paidInCashOffered('unknown', status), status).toBe(false)
      }
    })

    it('warns of no deadline for either ending', () => {
      for (const state of ['not_charged', 'outcome_unknown']) {
        expect(
          prepaymentWarnDue(
            { ...lost(state, {}, at(10)), status: 'requested', warned: false },
            NOW,
          ),
        ).toBe(false)
      }
    })
  })

  describe('once a person closed it as unresolved (D214)', () => {
    const closed = (over: Partial<PrepaymentFacts> = {}) =>
      facts({
        prepayState: 'held',
        payment: { state: 'unconfirmed', reason: 'closed_unresolved', captureBefore: at(-200) },
        ...over,
      })

    it('reads as unknown, whatever the booking still says', () => {
      // `released` is what a booking closed before D214 was left with.
      for (const prepayState of ['asked', 'held', 'released']) {
        expect(prepaymentLife(closed({ prepayState }), NOW), prepayState).toBe('unknown')
      }
    })

    it('still reads money a person recorded as taken', () => {
      expect(prepaymentLife(closed({ prepayMethod: 'card' }), NOW)).toBe('taken')
    })
  })

  it('reads money on the record as taken, whatever the online prepayment did', () => {
    expect(prepaymentLife(facts({ prepayState: 'asked', prepayMethod: 'cash' }), NOW)).toBe('taken')
    expect(prepaymentLife(facts({ prepayMethod: 'cash' }), NOW)).toBe('taken')
  })
})

describe('the 48-hour warning', () => {
  it('stands 48 hours before the provider’s own deadline', () => {
    expect(PREPAYMENT_WARN_BEFORE_MS).toBe(48 * HOUR)
    expect(prepaymentWarnAt(at(100))?.toISOString()).toBe(at(52).toISOString())
    // Another provider's deadline moves the warning with it: nothing assumes seven days.
    expect(prepaymentWarnAt(at(30))?.toISOString()).toBe(at(-18).toISOString())
    expect(prepaymentWarnAt(null)).toBeNull()
  })

  const due = (captureBefore: Date | null, over: { status?: string; warned?: boolean } = {}) =>
    prepaymentWarnDue(
      { ...held(captureBefore), status: over.status ?? 'requested', warned: over.warned ?? false },
      NOW,
    )

  it('is due from the 48-hour mark until the deadline', () => {
    expect(due(at(48.01))).toBe(false)
    expect(due(at(48))).toBe(true)
    expect(due(at(1))).toBe(true)
    expect(due(at(0))).toBe(false)
    expect(due(null)).toBe(false)
  })

  it('is raised once per hold', () => {
    expect(due(at(10), { warned: true })).toBe(false)
  })

  it('is only for a request that waits for its answer', () => {
    expect(due(at(10), { status: 'reserved' })).toBe(false)
    expect(due(at(10), { status: 'declined' })).toBe(false)
  })

  it('needs the card held', () => {
    expect(
      prepaymentWarnDue(
        {
          ...facts({
            prepayState: 'asked',
            payment: { state: 'awaiting_guest', reason: null, captureBefore: at(10) },
          }),
          status: 'requested',
          warned: false,
        },
        NOW,
      ),
    ).toBe(false)
  })
})

describe('what staff are offered', () => {
  it('counts pending and lapsed as wanting the money', () => {
    expect(prepaymentWanted('pending')).toBe(true)
    expect(prepaymentWanted('lapsed')).toBe(true)
    for (const life of ['none', 'held', 'checking', 'taken', 'released', 'unknown'] as const) {
      expect(prepaymentWanted(life), life).toBe(false)
    }
  })

  it('offers the payment link to a booking ahead whose card is not held', () => {
    expect(paymentLinkOffered('none', 'reserved')).toBe(true)
    expect(paymentLinkOffered('pending', 'requested')).toBe(true)
    expect(paymentLinkOffered('lapsed', 'reserved')).toBe(true)
    expect(paymentLinkOffered('held', 'requested')).toBe(false)
    expect(paymentLinkOffered('taken', 'reserved')).toBe(false)
    expect(paymentLinkOffered('pending', 'seated')).toBe(false)
    expect(paymentLinkOffered('pending', 'cancelled')).toBe(false)
  })

  it('offers neither link nor cash while the payment is being checked (D214)', () => {
    for (const status of ['requested', 'reserved', 'waiting', 'seated']) {
      expect(paymentLinkOffered('checking', status), status).toBe(false)
      expect(paidInCashOffered('checking', status), status).toBe(false)
    }
    expect(confirmOffersLink('checking')).toBe(false)
  })

  it('offers Paid in cash where money was asked and is not in', () => {
    expect(paidInCashOffered('pending', 'requested')).toBe(true)
    expect(paidInCashOffered('lapsed', 'seated')).toBe(true)
    expect(paidInCashOffered('none', 'reserved')).toBe(false)
    expect(paidInCashOffered('held', 'requested')).toBe(false)
    expect(paidInCashOffered('taken', 'reserved')).toBe(false)
    expect(paidInCashOffered('pending', 'declined')).toBe(false)
  })

  it('offers Record money where the card holds nothing, and for money still wanted once closed (#669)', () => {
    // Nothing asked, money in, or let go: as before.
    for (const life of ['none', 'taken', 'released'] as const) {
      expect(recordMoneyOffered(life, 'reserved'), life).toBe(true)
    }
    // A card holding it is the provider's to settle, closed or not.
    expect(recordMoneyOffered('held', 'reserved')).toBe(false)
    expect(recordMoneyOffered('held', 'cancelled')).toBe(false)
    // Nor is one still being checked; one nobody knows the outcome of is recorded by hand (D214).
    for (const status of ['requested', 'reserved', 'finished', 'cancelled']) {
      expect(recordMoneyOffered('checking', status), status).toBe(false)
      expect(recordMoneyOffered('unknown', status), status).toBe(true)
    }
    // Money still wanted: "Paid in cash" while the party is to come, Record money once closed.
    for (const status of ['requested', 'reserved', 'waiting', 'seated']) {
      expect(recordMoneyOffered('pending', status), status).toBe(false)
      expect(recordMoneyOffered('lapsed', status), status).toBe(false)
      expect(paidInCashOffered('pending', status), status).toBe(true)
    }
    for (const status of ['finished', 'no_show', 'cancelled', 'not_seated', 'declined']) {
      expect(recordMoneyOffered('pending', status), status).toBe(true)
      expect(recordMoneyOffered('lapsed', status), status).toBe(true)
      expect(paidInCashOffered('pending', status), status).toBe(false)
    }
  })

  it('has Confirm offer the link again once the hold lapsed', () => {
    const lapsed = facts({
      prepayState: 'released',
      payment: { state: 'released', reason: 'expired', captureBefore: at(-2) },
    })
    expect(confirmOffersLink(prepaymentLife(lapsed, NOW))).toBe(true)
    // Past its deadline and not settled: the card may still be charged (D214).
    expect(confirmOffersLink(prepaymentLife(held(at(-2)), NOW))).toBe(false)
    expect(confirmOffersLink(prepaymentLife(held(at(2)), NOW))).toBe(false)
    expect(confirmOffersLink('pending')).toBe(false)
  })
})
