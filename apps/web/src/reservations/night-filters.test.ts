// The filters over one night (#326): every state has a chip of its own so no row is unreachable,
// "late" is a filter beside the states and not a state of its own, and a chip's number is the
// night's own count, not the number of rows the screen happens to hold.

import { describe, expect, it } from 'vitest'
import type { RvCountsView, RvRowView, RvWaitingView } from '@/server/reservations/view'

import {
  chipShown,
  filterCount,
  filterRows,
  RESERVATION_FILTERS,
  waitingQueue,
} from './night-filters'
import { RV_STATUSES } from './statuses'

const row = (over: Partial<RvRowView> = {}): RvRowView => ({
  id: 'rv_one',
  kind: 'booking',
  status: 'reserved',
  time: '23:30',
  until: '02:00',
  name: 'Ivanova',
  partySize: 4,
  spots: ['Table 7'],
  askedFor: null,
  note: null,
  reason: null,
  late: false,
  byVenue: false,
  seatedAt: null,
  endedAt: null,
  prepayment: 'none',
  ...over,
})

const counts = (over: Partial<RvCountsView> = {}): RvCountsView => ({
  all: 0,
  late: 0,
  prepayment: 0,
  byStatus: Object.fromEntries(RV_STATUSES.map((state) => [state, 0])) as RvCountsView['byStatus'],
  ...over,
})

describe('the filters', () => {
  it('are "all", "late" and one for every state (D138’s eight, not the seven the ticket names)', () => {
    expect(RESERVATION_FILTERS.slice(0, 2)).toEqual(['all', 'late'])
    // "Prepayment pending" (#583) sits after "Requested", among the things to chase.
    expect(RESERVATION_FILTERS.filter((one) => one !== 'prepayment').slice(2)).toEqual([
      ...RV_STATUSES,
    ])
    expect(RESERVATION_FILTERS[3]).toBe('prepayment')
    expect(new Set(RESERVATION_FILTERS).size).toBe(RESERVATION_FILTERS.length)
  })
})

describe('the rows a filter leaves', () => {
  const rows = [
    row({ id: 'rv_a', status: 'reserved', late: true }),
    row({ id: 'rv_b', status: 'seated' }),
    row({ id: 'rv_c', status: 'cancelled', byVenue: true }),
    row({ id: 'rv_d', status: 'reserved' }),
  ]

  it('leaves them all under "all", in the order the night came in', () => {
    expect(filterRows(rows, 'all').map((one) => one.id)).toEqual(['rv_a', 'rv_b', 'rv_c', 'rv_d'])
  })

  it('leaves one state under its own filter', () => {
    expect(filterRows(rows, 'reserved').map((one) => one.id)).toEqual(['rv_a', 'rv_d'])
    expect(filterRows(rows, 'seated').map((one) => one.id)).toEqual(['rv_b'])
    expect(filterRows(rows, 'no_show')).toEqual([])
  })

  it('leaves the late ones whatever state they are in, and leaves them under their state too', () => {
    expect(filterRows(rows, 'late').map((one) => one.id)).toEqual(['rv_a'])
    expect(filterRows(rows, 'reserved').map((one) => one.id)).toContain('rv_a')
  })

  it('keeps a cancellation the club made under Cancelled with the rest (#326: no hiding it)', () => {
    expect(filterRows(rows, 'cancelled').map((one) => one.id)).toEqual(['rv_c'])
  })
})

describe('the number on a chip', () => {
  it('is the night’s own count, so a filtered list does not change it', () => {
    const night = counts({ all: 12, late: 2, byStatus: { ...counts().byStatus, seated: 5 } })
    expect(filterCount(night, 'all')).toBe(12)
    expect(filterCount(night, 'late')).toBe(2)
    expect(filterCount(night, 'seated')).toBe(5)
  })

  it('is 0 for a state the night holds nothing of, so its chip is not drawn', () => {
    expect(filterCount(counts({ all: 3 }), 'no_show')).toBe(0)
    expect(chipShown(counts({ all: 3 }), 'no_show')).toBe(false)
  })

  it('draws "Requested" even at 0, first after "Late", so no answer waiting is news too (#578)', () => {
    expect(RESERVATION_FILTERS[2]).toBe('requested')
    expect(chipShown(counts(), 'requested')).toBe(true)
    expect(chipShown(counts(), 'all')).toBe(true)
    expect(filterCount(counts(), 'requested')).toBe(0)
    const two = counts({ all: 2, byStatus: { ...counts().byStatus, requested: 2 } })
    expect(filterCount(two, 'requested')).toBe(2)
    expect(
      chipShown(counts({ all: 1, byStatus: { ...counts().byStatus, declined: 1 } }), 'declined'),
    ).toBe(true)
  })
})

const party = (over: Partial<RvWaitingView> = {}): RvWaitingView => ({
  reservationId: 'rv_one',
  name: 'Ivanova',
  phone: '+359881234567',
  partySize: 2,
  note: null,
  since: '23:10',
  waitedMinutes: 25,
  ...over,
})

describe('the queue under the "Waiting" filter (#330)', () => {
  const rows = [
    row({ id: 'rv_a', status: 'waiting', kind: 'walk_in', time: '23:10' }),
    row({ id: 'rv_b', status: 'reserved' }),
    row({ id: 'rv_c', status: 'waiting', kind: 'walk_in', time: '22:40' }),
  ]

  it('is in core’s order, not the hour’s: a party moved up the queue stays where she put it', () => {
    // `rv_c` was written down earlier, and the hostess moved `rv_a` to the front of the queue.
    const queue = waitingQueue(rows, [
      party({ reservationId: 'rv_a', waitedMinutes: 10 }),
      party({ reservationId: 'rv_c', waitedMinutes: 40 }),
    ])
    expect(queue.map((one) => one.row.id)).toEqual(['rv_a', 'rv_c'])
    expect(queue.map((one) => one.party.waitedMinutes)).toEqual([10, 40])
  })

  it('carries what the queue adds to a row: the wait and the number to ring', () => {
    const [first] = waitingQueue(rows, [party({ reservationId: 'rv_c', phone: '+359870000111' })])
    expect(first?.row.id).toBe('rv_c')
    expect(first?.party.phone).toBe('+359870000111')
  })

  it('leaves out a party the night’s rows do not carry, rather than drawing half a row', () => {
    expect(waitingQueue(rows, [party({ reservationId: 'rv_gone' })])).toEqual([])
  })

  it('is empty where nobody is waiting, which is the empty-state block’s case', () => {
    expect(waitingQueue(rows, [])).toEqual([])
  })
})

describe('the Prepayment pending chip (#583)', () => {
  it('leaves the bookings whose money is still wanted, a lapsed hold among them', () => {
    const rows = [
      row({ id: 'rv_pending', prepayment: 'pending' }),
      row({ id: 'rv_lapsed', prepayment: 'lapsed' }),
      row({ id: 'rv_held', prepayment: 'held' }),
      row({ id: 'rv_none' }),
    ]
    expect(filterRows(rows, 'prepayment').map((one) => one.id)).toEqual(['rv_pending', 'rv_lapsed'])
  })

  it("carries the night's own count, and is drawn only with a booking behind it", () => {
    expect(chipShown(counts(), 'prepayment')).toBe(false)
    expect(filterCount(counts({ prepayment: 3 }), 'prepayment')).toBe(3)
    expect(chipShown(counts({ prepayment: 3 }), 'prepayment')).toBe(true)
  })
})
