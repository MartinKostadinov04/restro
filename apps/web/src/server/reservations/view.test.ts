// What Venue › Reservations draws (#326), without a database: every state D138 names is listed, a
// row carries the hour in the venue's own zone and never a telephone number, the sheet's own view
// carries one, a cancellation the club made is marked as the club's, and what the actor holds
// decides which controls the screen draws at all.
import type {
  ReservationAccess,
  ReservationCounts,
  ReservationDetail,
  ReservationNightRead,
  ReservationRow,
  ReservationStatus,
} from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import { RV_STATUSES } from '@/reservations/statuses'

import { rvDetailView, rvFrameOf, rvNightView, rvRowView } from './view'

const SOFIA = 'Europe/Sofia'
const PAYING_OFF = { on: false, currency: 'BGN' } as const
const PAYING_ON = { on: true, currency: 'BGN' } as const

const venue = {
  id: 'vn_demo',
  name: 'Demo',
  timezone: SOFIA,
  dayEndsAt: '07:00',
  currency: 'BGN',
}

const accessWith = (keys: ReservationAccess['keys']): ReservationAccess => ({
  venue,
  keys,
  device: false,
  today: '2026-11-09',
  editPastNights: false,
  phoneRequired: true,
})

const row = (over: Partial<ReservationRow> = {}): ReservationRow => ({
  id: 'rv_one',
  kind: 'booking',
  status: 'reserved',
  // 23:30 in Sofia (UTC+2 in November), so a zone read as UTC would show 21:30.
  startsAt: new Date('2026-11-09T21:30:00Z'),
  endsAt: new Date('2026-11-10T00:00:00Z'),
  partySize: 4,
  name: 'Ivanova',
  phone: '+359888123456',
  guestId: null,
  note: 'Birthday',
  reason: null,
  spots: ['Table 7'],
  askedFor: null,
  seatedAt: null,
  endedAt: null,
  late: false,
  cancelledByVenue: false,
  updatedAt: new Date('2026-11-09T18:00:00Z'),
  prepayment: 'none',
  paymentLook: null,
  ...over,
})

const counts = (over: Partial<ReservationCounts> = {}): ReservationCounts => ({
  all: 1,
  late: 0,
  prepayment: 0,
  byStatus: Object.fromEntries(RV_STATUSES.map((state) => [state, 0])) as Record<
    ReservationStatus,
    number
  >,
  ...over,
})

const night = (over: Partial<ReservationNightRead> = {}): ReservationNightRead => ({
  day: '2026-11-09',
  today: '2026-11-09',
  passed: false,
  closed: false,
  writable: null,
  settingsMissing: false,
  rows: [row()],
  waiting: [],
  deleted: [],
  counts: counts(),
  hasMore: false,
  days: ['2026-11-09'],
  ...over,
})

describe('the states the screen knows', () => {
  it('lists all nine of them (D138, #578), in the order a night runs in', () => {
    expect([...RV_STATUSES]).toEqual([
      'requested',
      'reserved',
      'waiting',
      'seated',
      'finished',
      'no_show',
      'not_seated',
      'cancelled',
      'declined',
    ])
  })
})

describe('a row', () => {
  it('shows the hour in the venue’s own zone, not the server’s', () => {
    expect(rvRowView(row(), SOFIA).time).toBe('23:30')
    expect(rvRowView(row(), SOFIA).until).toBe('02:00')
    expect(rvRowView(row(), 'UTC').time).toBe('21:30')
  })

  it('carries no telephone number: only the sheet asks for one (D140)', () => {
    expect(Object.keys(rvRowView(row(), SOFIA))).not.toContain('phone')
    expect(JSON.stringify(rvRowView(row(), SOFIA))).not.toContain('359888')
  })

  it('marks a cancellation the club made, so nobody reads it as the guest’s (#329)', () => {
    const undone = row({ status: 'cancelled', cancelledByVenue: true })
    expect(rvRowView(undone, SOFIA).byVenue).toBe(true)
    expect(rvRowView(row({ status: 'cancelled' }), SOFIA).byVenue).toBe(false)
  })

  it('keeps an hour it has none for empty rather than inventing one', () => {
    const view = rvRowView(row({ endsAt: null, seatedAt: null, endedAt: null }), SOFIA)
    expect(view.until).toBeNull()
    expect(view.seatedAt).toBeNull()
    expect(view.endedAt).toBeNull()
  })
})

describe('a night', () => {
  it('keeps core’s order and says whether the night shown is tonight', () => {
    const early = row({ id: 'rv_a', startsAt: new Date('2026-11-09T19:00:00Z') })
    const later = row({ id: 'rv_b', startsAt: new Date('2026-11-09T21:00:00Z') })
    const view = rvNightView(night({ rows: [early, later] }), SOFIA)
    expect(view.rows.map((one) => one.id)).toEqual(['rv_a', 'rv_b'])
    expect(view.today).toBe(true)
    expect(rvNightView(night({ day: '2026-11-08', passed: true }), SOFIA).today).toBe(false)
  })

  it('passes on why a night may not be written to, and the missing turn time (D135)', () => {
    const passed = rvNightView(night({ passed: true, writable: 'night_passed' }), SOFIA)
    expect(passed.refusal).toBe('night_passed')
    expect(rvNightView(night({ settingsMissing: true }), SOFIA).settingsMissing).toBe(true)
    expect(rvNightView(night(), SOFIA).refusal).toBeNull()
  })
})

describe('one reservation’s sheet', () => {
  const detail = (over: Partial<ReservationDetail> = {}): ReservationDetail => ({
    row: row(),
    serviceDate: '2026-11-09',
    madeBy: { kind: 'person', name: 'Mila' },
    email: 'guest@example.test',
    spotIds: [],
    version: '2026-11-09T16:00:00.000Z',
    mine: false,
    payRule: { rule: null, beaten: [] },
    endedByNightEnd: false,
    prepayment: null,
    prepaymentLate: null,
    money: null,
    prepaymentOffers: {
      link: true,
      cash: false,
      confirmLink: true,
      record: false,
      amountMinor: 2000,
      closeUnresolved: false,
    },
    history: [
      {
        seq: 1,
        at: new Date('2026-11-09T16:00:00Z'),
        kind: 'reservation.created',
        fromState: null,
        toState: 'reserved',
        reason: null,
        who: { kind: 'person', name: 'Mila' },
        via: null,
        mine: false,
        providerKind: null,
      },
      {
        seq: 2,
        at: new Date('2026-11-09T21:40:00Z'),
        kind: 'reservation.status',
        fromState: 'reserved',
        toState: 'seated',
        reason: null,
        who: { kind: 'person', name: 'Mila' },
        via: 'tablet',
        mine: true,
        providerKind: null,
      },
    ],
    ...over,
  })

  it('says why a prepayment ended or got stuck, by its own entry (#1290)', () => {
    const [first] = detail().history
    const history = (over: object) =>
      rvDetailView(
        detail({
          history: [
            {
              ...first,
              kind: 'reservation.prepayment',
              toState: 'released',
              providerKind: 'stripe',
              ...over,
            },
          ] as unknown as ReservationDetail['history'],
        }),
        SOFIA,
        PAYING_OFF,
      ).history[0]
    const because = { reason: 'access_removed', pausedBy: null, by: null }
    expect(history({ because })).toMatchObject({
      provider: 'Stripe',
      because: { key: 'pw_access_removed', who: 'provider', provider: 'Stripe' },
    })
    const declined = { ...because, reason: 'declined' }
    expect(history({ because: declined })).toMatchObject({
      because: { key: 'pw_booking_declined' },
    })
    // A card let go for nothing that is sure, and one never charged: no line.
    for (const reason of ['changed', null]) {
      expect(history({ because: { ...because, reason } })).not.toHaveProperty('because')
    }
    // A hold that ended, however it did; nothing where the card was charged or nobody knows.
    for (const reason of ['expired', 'hold_expired']) {
      const ended = { ...because, reason }
      expect(history({ because: ended })).toMatchObject({ because: { key: 'pr_expired' } })
      for (const toState of ['captured', 'outcome_unknown']) {
        expect(history({ toState, because: ended })).not.toHaveProperty('because')
        const told = { kind: 'payment.team_told', toState, because: ended }
        expect(history(told)).not.toHaveProperty('because')
      }
    }
    // Nor any other reason that a charge makes untrue; a lost access stays true.
    for (const reason of ['hold_refused', 'capture_refused', 'not_held', 'access_removed']) {
      for (const toState of ['captured', 'outcome_unknown']) {
        const told = { kind: 'payment.team_told', toState, because: { ...because, reason } }
        const key = reason === 'access_removed' ? 'pw_access_removed' : undefined
        expect(history(told)?.because?.key, `${toState} ${reason}`).toBe(key)
      }
    }
    expect(history({ toState: 'not_charged', because: declined })).not.toHaveProperty('because')
    expect(
      history({ kind: 'payment.not_ended', toState: 'held', reason: 'account_unrecorded' }),
    ).toMatchObject({ provider: 'Stripe', notEnded: 'pn_account_unrecorded' })
    // A booking has no bill to close: a reason that is not its own is no line, never a raw code.
    expect(
      history({ kind: 'payment.not_ended', toState: 'held', reason: 'close_attempted' }),
    ).not.toHaveProperty('notEnded')
    expect(history({ kind: 'reservation.changed', because })).not.toHaveProperty('because')
  })

  it('has the telephone number and the email, for its two buttons alone', () => {
    const view = rvDetailView(detail(), SOFIA, PAYING_OFF)
    expect(view.phone).toBe('+359888123456')
    expect(view.email).toBe('guest@example.test')
    expect(view.row.name).toBe('Ivanova')
  })

  it('keeps the Log’s order and its hours, and never a contact detail in a line (D140)', () => {
    const view = rvDetailView(detail(), SOFIA, PAYING_OFF)
    expect(view.history.map((line) => [line.seq, line.time])).toEqual([
      [1, '18:00'],
      [2, '23:40'],
    ])
    expect(JSON.stringify(view.history)).not.toContain('359888')
    expect(JSON.stringify(view.history)).not.toContain('guest@example.test')
  })

  it('carries which lines the reader wrote, so their own write is never news to them', () => {
    expect(rvDetailView(detail(), SOFIA, PAYING_OFF).history.map((line) => line.mine)).toEqual([
      false,
      true,
    ])
  })

  it('says nothing about who took it where the Log does not know', () => {
    expect(rvDetailView(detail({ madeBy: null }), SOFIA, PAYING_OFF).made).toBeNull()
  })

  it('offers the payment link only where the venue can take a card (#583)', () => {
    expect(rvDetailView(detail(), SOFIA, PAYING_ON).prepaymentOffers).toEqual({
      link: true,
      cash: false,
      confirmLink: true,
      record: false,
      amountMinor: 2000,
      currency: 'BGN',
      closeUnresolved: false,
    })
    const off = rvDetailView(detail(), SOFIA, PAYING_OFF).prepaymentOffers
    expect([off.link, off.confirmLink]).toEqual([false, false])
  })

  it('carries a row’s prepayment and the night’s Pending count (#583)', () => {
    expect(rvRowView(row({ prepayment: 'lapsed' }), SOFIA).prepayment).toBe('lapsed')
    expect(rvNightView(night({ counts: counts({ prepayment: 2 }) }), SOFIA).counts.prepayment).toBe(
      2,
    )
  })
})

describe('what the actor holds', () => {
  const NOTHING = {
    bookingsSee: false,
    guestsSee: false,
    take: false,
    edit: false,
    cancel: false,
    online: false,
    arrive: false,
    noShow: false,
    tables: false,
    waiting: false,
    deleteAny: false,
    putBack: false,
    block: false,
    pastNight: false,
    endNight: false,
    guestsEdit: false,
    erase: false,
    notesEdit: false,
    payRule: false,
    record: false,
    link: false,
    cash: false,
    plan: false,
  }

  it('draws a control only for the permission behind it (#324, D212)', () => {
    expect(rvFrameOf(accessWith([]), 'vn_demo').can).toEqual(NOTHING)
    const one = [
      ['bookings.take', 'take'],
      ['bookings.edit', 'edit'],
      ['bookings.cancel', 'cancel'],
      ['bookings.online', 'online'],
      ['bookings.arrive', 'arrive'],
      ['bookings.no_show', 'noShow'],
      ['bookings.tables', 'tables'],
      ['bookings.waiting', 'waiting'],
      ['bookings.delete_any', 'deleteAny'],
      ['bookings.put_back', 'putBack'],
      ['bookings.block', 'block'],
      ['bookings.past_night', 'pastNight'],
      ['bookings.end_night', 'endNight'],
      ['bookings.see', 'bookingsSee'],
      ['guests.see', 'guestsSee'],
      ['guests.edit', 'guestsEdit'],
      ['guests.erase', 'erase'],
      ['guests.notes_edit', 'notesEdit'],
      ['booking_money.rule', 'payRule'],
      ['booking_money.record', 'record'],
      ['booking_money.link', 'link'],
      ['booking_money.cash', 'cash'],
      // Drawing the plan is a setting (#397): the own sign-in leads there.
      ['booking_settings.plan', 'plan'],
    ] as const
    for (const [key, flag] of one) {
      expect(rvFrameOf(accessWith([key]), 'vn_demo').can, key).toEqual({ ...NOTHING, [flag]: true })
    }
  })

  it('draws the work of the night on a shared device, and says only what is held of the rest', () => {
    const device = rvFrameOf({ ...accessWith(['booking_settings.plan']), device: true }, 'vn_demo')
    expect(device.can).toMatchObject({
      take: true,
      edit: true,
      cancel: true,
      record: false,
      pastNight: false,
      endNight: false,
      erase: false,
      notesEdit: false,
      plan: false,
    })
  })

  it('carries the venue’s clock and the owner’s switch, not the server’s', () => {
    const frame = rvFrameOf({ ...accessWith([]), editPastNights: true, device: true }, 'vn_demo')
    expect(frame).toMatchObject({
      venueId: 'vn_demo',
      timezone: SOFIA,
      today: '2026-11-09',
      dayEndsAt: '07:00',
      device: true,
      editPastNights: true,
    })
  })
})
