// The Tonight view builder (#85): the order of "Needs you" (plan §4), a table's tile (plan §5), the
// pause banners (plan §3, §12 B) and the out-of-stock notice (plan §12 A), from a reading of Tonight.
import { type ServiceClock, type ServiceHours, shippedRole, type VenueKey } from '@restro/core'
import type { PrepaymentReceiptTodo, Tonight } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import { canOf } from '@/service/tonight-asks'

import { buildTonightView, ROW_RANK } from './view'

const NOW = new Date('2026-10-27T21:30:00Z')
const BAR1 = 'br_000000000000000000001'
const BAR2 = 'br_000000000000000000002'
const VENUE = 'vn_0123456789ABCDEFGHIJKL'

/** Open every night from 20:00 to 06:00, so NOW (23:30 in Sofia) is inside the hours. */
const NIGHT = { opens: '20:00', lastOrders: '05:30', closes: '06:00' }
const EVERY_NIGHT: ServiceHours = {
  mon: NIGHT,
  tue: NIGHT,
  wed: NIGHT,
  thu: NIGHT,
  fri: NIGHT,
  sat: NIGHT,
  sun: NIGHT,
}
const clockOf = (hours: ServiceHours = EVERY_NIGHT, timeZone = 'Europe/Sofia'): ServiceClock => ({
  timeZone,
  dayEndsAt: '07:00',
  hours,
})

const table = (n: number, barId: string | null, open: boolean) => ({
  id: `tb_00000000000000000000${n}`,
  label: `Table ${n}`,
  numbered: false,
  barId,
  isPaymentTable: false,
  hidden: false,
  sitting: open
    ? {
        id: `st_0000000000000000000${n}`,
        openedAt: new Date('2026-10-27T20:00:00Z'),
        openedHow: 'one',
        openedOutsideHours: false,
      }
    : null,
  // An open table on the house's ordinary rule: everything on the bill, so its tile keeps no line.
  payRule: open ? ({ payFirst: false, level: 'venue' } as const) : null,
  parties: [] as readonly {
    reservationId: string
    name: string | null
    partySize: number | null
  }[],
})

/** What the Staff role Restro ships holds at a venue. */
const STAFF = shippedRole('staff').permissions as readonly VenueKey[]

function tonight(overrides: Partial<Tonight> = {}): Tonight {
  return {
    serviceDate: '2026-10-27',
    keys: STAFF,
    mayBecomeTablet: false,
    device: false,
    bars: [
      { id: BAR1, name: 'Main bar' },
      { id: BAR2, name: 'Second bar' },
    ],
    tables: [table(1, BAR1, true), table(2, BAR1, false), table(3, BAR2, true)],
    sentOrders: [],
    alerts: [],
    paying: null,
    payingSetup: null,
    payingProvider: null,
    landedLate: [],
    receipts: [],
    waiterCalls: [],
    pauses: [],
    log: null,
    ...overrides,
  }
}

const view = (
  t: Tonight,
  timezone = 'Europe/Sofia',
  over: { clock?: ServiceClock; now?: Date } = {},
) =>
  buildTonightView({
    tonight: t,
    venueId: VENUE,
    timezone,
    source: 'Mistral',
    currency: 'EUR',
    clock: over.clock ?? clockOf(EVERY_NIGHT, timezone),
    now: over.now ?? NOW,
  })

const pause = (over: Record<string, unknown>) => ({
  id: 'pa_00000000000000000001',
  scope: 'bar',
  cause: 'staff',
  restroStarted: false,
  startedAt: new Date('2026-10-27T20:10:00Z'),
  targetId: BAR1,
  startedBy: 'Maria',
  startedByRestroTeam: false,
  ...over,
})

describe('Needs you, in the order of what costs most to leave', () => {
  it('puts a sent order to check before an approval, a paused table and a call', () => {
    const t = tonight({
      alerts: [
        {
          id: 'al_1',
          kind: 'order_unconfirmed',
          subjectId: 'so_1',
          permission: 'calls.see' as const,
          raisedAt: new Date('2026-10-27T21:20:00Z'),
          serviceDate: '2026-10-27',
          details: {
            reference: 'K7F2',
            tableId: 'tb_000000000000000000001',
            items: [{ name: 'Mojito', options: ['no ice'], qty: 2 }],
            billBeforeMinor: 4600,
            sentAt: '2026-10-27T21:19:00Z',
          },
        },
      ],
      sentOrders: [
        {
          id: 'so_2',
          tableId: 'tb_000000000000000000003',
          kind: 'order',
          state: 'awaiting_approval',
          reason: null,
          reference: 'AAAA',
          totalMinor: 900,
          createdAt: new Date('2026-10-27T21:10:00Z'),
          settledAt: null,
        },
      ],
      waiterCalls: [
        {
          id: 'wc_1',
          tableId: 'tb_000000000000000000003',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:00:00Z'),
        },
      ],
      pauses: [
        pause({
          id: 'pa_2',
          scope: 'table',
          cause: 'guard_tripped',
          targetId: 'tb_000000000000000000003',
          startedBy: null,
        }),
      ],
    })
    const rows = view(t).rows
    expect(rows.map((row) => row.kind)).toEqual(['check', 'approval', 'paused', 'call'])
    expect(rows.map((row) => ROW_RANK[row.kind])).toEqual([1, 2, 3, 4])
    // The sent order to check carries what a waiter needs at the till, with the time in the
    // venue's zone (UTC+2 after the clocks change on 25 October).
    expect(rows[0]?.check).toMatchObject({
      reference: 'K7F2',
      billBeforeMinor: 4600,
      sentAt: '23:19',
      items: [{ name: 'Mojito', options: ['no ice'], qty: 2 }],
    })
  })

  it('puts a receipt to bring after the waiter calls and before a payment stopped (#200)', () => {
    const t = tonight({
      waiterCalls: [
        {
          id: 'wc_1',
          tableId: 'tb_000000000000000000003',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:00:00Z'),
        },
      ],
      receipts: [
        {
          paymentId: 'py_2',
          paymentNumber: 'KQ7MD',
          tableId: 'tb_000000000000000000001',
          name: null,
          number: '1',
          payer: { tableId: 'tb_000000000000000000001', name: null, number: '1' },
          receiptNumber: null,
          amountMinor: 3800,
          currency: 'EUR',
          raisedAt: new Date('2026-10-27T21:20:00Z'),
        },
        {
          paymentId: 'py_1',
          paymentNumber: 'AB3CD',
          tableId: 'tb_000000000000000000003',
          name: null,
          number: '3',
          payer: { tableId: 'tb_000000000000000000003', name: null, number: '3' },
          receiptNumber: 'R-000123',
          amountMinor: 1450,
          currency: 'EUR',
          raisedAt: new Date('2026-10-27T21:10:00Z'),
        },
      ],
    })
    const rows = view(t).rows
    expect(rows.map((row) => row.kind)).toEqual(['call', 'receipt', 'receipt'])
    expect(ROW_RANK.receipt).toBeGreaterThan(ROW_RANK.call)
    expect(ROW_RANK.receipt).toBeLessThan(ROW_RANK.stopped)
    // Oldest first, with the number the guest shows and the receipt number when the POS gave one;
    // a receipt row never turns a tile red.
    expect(rows.slice(1).map((row) => row.receipt)).toEqual([
      {
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        receiptNumber: 'R-000123',
        amountMinor: 1450,
        payer: { tableId: 'tb_000000000000000000003', table: 'Table 3', numbered: false },
        alsoPaid: [],
      },
      {
        paymentId: 'py_2',
        paymentNumber: 'KQ7MD',
        receiptNumber: null,
        amountMinor: 3800,
        payer: { tableId: 'tb_000000000000000000001', table: 'Table 1', numbered: false },
        alsoPaid: [],
      },
    ])
    expect(rows[1]).toMatchObject({ tableId: 'tb_000000000000000000003', table: 'Table 3' })
    expect(
      view(t)
        .groups.flatMap((g) => g.tables)
        .map((x) => x.state),
    ).not.toContain('payment')
    // Someone who may not mark it Brought is given none.
    expect(view(tonight({ receipts: null })).rows).toEqual([])
  })

  it('raises a receipt row for every table one payment covered, the paying table keeping the button (#545)', () => {
    const t1 = 'tb_000000000000000000001'
    const t3 = 'tb_000000000000000000003'
    const row = (tableId: string, label: string) => ({
      paymentId: 'py_9',
      paymentNumber: 'ZZ9ZZ',
      tableId,
      name: null,
      number: label,
      payer: { tableId: t1, name: null, number: '1' },
      receiptNumber: null,
      amountMinor: 5400,
      currency: 'EUR',
      raisedAt: new Date('2026-10-27T21:20:00Z'),
    })
    const rows = view(tonight({ receipts: [row(t1, '1'), row(t3, '3')] })).rows
    expect(rows.map((one) => one.tableId)).toEqual([t1, t3])
    // Each names its own table, and the one payment's id is the same on both.
    expect(rows.map((one) => one.table)).toEqual(['Table 1', 'Table 3'])
    expect(rows.map((one) => one.receipt?.paymentId)).toEqual(['py_9', 'py_9'])
    // The paying table's row says which other tables the payment covered; the other names the payer.
    expect(rows[0]?.receipt?.alsoPaid).toEqual([{ table: 'Table 3', numbered: false }])
    expect(rows[1]?.receipt?.alsoPaid).toEqual([])
    expect(rows[1]?.receipt?.payer).toEqual({ tableId: t1, table: 'Table 1', numbered: false })
    // Two rows, two ids: the screen keys and announces each.
    expect(new Set(rows.map((one) => one.id)).size).toBe(2)
  })

  it('shows a gathering share on every table it covers: the calm money state, what is held, the time left (#545)', () => {
    const t1 = 'tb_000000000000000000001'
    const t3 = 'tb_000000000000000000003'
    const share = {
      paymentId: 'py_5',
      paymentNumber: 'AB5CD',
      tableId: t1,
      tableIds: [t1, t3],
      sharedMinor: 10000,
      heldMinor: 6000,
      currency: 'EUR',
      endsAt: new Date(NOW.getTime() + 5 * 60_000 + 10_000),
    }
    const tiles = view(tonight({ shares: [share] })).groups.flatMap((g) => g.tables)
    const of = (id: string) => tiles.find((tile) => tile.id === id)
    // 5 min 10 s left reads "6 min": rounded up, never a share shown as over while it is not.
    expect(of(t1)).toMatchObject({
      state: 'sharing',
      share: { paymentId: 'py_5', sharedMinor: 10000, heldMinor: 6000, minutesLeft: 6 },
    })
    expect(of(t3)).toMatchObject({ state: 'sharing', share: { paymentId: 'py_5' } })
    // A table the share does not cover reads as before.
    expect(tiles.find((tile) => tile.share === undefined)).toBeDefined()
    // No card held yet: the time has not started.
    const none = view(tonight({ shares: [{ ...share, heldMinor: 0, endsAt: null }] }))
    expect(
      none.groups.flatMap((g) => g.tables).find((tile) => tile.id === t1)?.share,
    ).toMatchObject({ heldMinor: 0, minutesLeft: null })
    // Past the deadline, before the worker lets the holds go: 0, never clamped to "1 min" (#987 item 7).
    const past = view(tonight({ shares: [{ ...share, endsAt: new Date(NOW.getTime() - 30_000) }] }))
    expect(
      past.groups.flatMap((g) => g.tables).find((tile) => tile.id === t1)?.share,
    ).toMatchObject({ minutesLeft: 0 })
    // The share names nobody: nothing of a hold's owner is on the tile.
    expect(JSON.stringify(of(t1)?.share)).not.toMatch(/handle|hold_|ph_/)
  })

  it('shows a waiter call on a table being shared, never the red "Payment" (#987 item 4)', () => {
    const t1 = 'tb_000000000000000000001'
    const t3 = 'tb_000000000000000000003'
    const share = {
      paymentId: 'py_5',
      paymentNumber: 'AB5CD',
      tableId: t1,
      tableIds: [t1, t3],
      sharedMinor: 10000,
      heldMinor: 6000,
      currency: 'EUR',
      endsAt: new Date(NOW.getTime() + 5 * 60_000),
    }
    const tiles = view(
      tonight({
        shares: [share],
        waiterCalls: [
          {
            id: 'wc_1',
            tableId: t1,
            kinds: ['waiter'] as const,
            calledAt: new Date('2026-10-27T21:00:00Z'),
          },
        ],
        // The other table's bar is paused: its "Paused" wins over the sharing state too.
        pauses: [pause({ targetId: BAR2 })],
      }),
    ).groups.flatMap((g) => g.tables)
    const of = (id: string) => tiles.find((tile) => tile.id === id)
    expect(of(t1)?.state).toBe('call')
    expect(of(t3)?.state).toBe('paused')
    // The sheet still carries the sharing line on both.
    expect(of(t1)?.share?.paymentId).toBe('py_5')
    expect(of(t3)?.share?.paymentId).toBe('py_5')
    expect(tiles.some((tile) => tile.state === 'payment')).toBe(false)
  })

  it('puts the storno, the dispute and a refund that failed at rank 5, with what the storno needs (#222)', () => {
    const t = tonight({
      waiterCalls: [
        {
          id: 'wc_1',
          tableId: 'tb_000000000000000000003',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:00:00Z'),
        },
      ],
      refunds: {
        storno: [
          {
            refundId: 'rf_B',
            paymentId: 'py_1',
            paymentNumber: 'AB3CD',
            tableId: 'tb_000000000000000000001',
            name: null,
            number: '1',
            booking: null,
            amountMinor: 500,
            chargeMinor: 500,
            capturedMinor: 3800,
            tipMinor: 200,
            currency: 'EUR',
            serviceDate: '2026-10-26',
            receiptNumber: 'R-000123',
            receiptAt: new Date('2026-10-26T20:15:00Z'),
            fiscalMemoryNumber: 'FM-77881',
            seenAt: new Date('2026-10-27T21:10:00Z'),
            receiptUnknown: false,
            cards: [],
          },
        ],
        unknown: [],
        failed: [
          {
            refundId: 'rf_C',
            paymentId: 'py_1',
            paymentNumber: 'AB3CD',
            wholeCard: false,
            stornoMade: true,
            providerKind: 'stripe',
            tableId: 'tb_000000000000000000001',
            name: null,
            number: '1',
            booking: null,
            amountMinor: 700,
            chargeMinor: 700,
            capturedMinor: 3800,
            tipMinor: 200,
            currency: 'EUR',
            failedAt: new Date('2026-10-27T21:25:00Z'),
            serviceDate: '2026-10-26',
            recorded: null,
          },
        ],
        disputes: [
          {
            paymentId: 'py_9',
            paymentNumber: 'KQ7MD',
            tableId: 'tb_000000000000000000003',
            name: null,
            number: '3',
            booking: null,
            song: null,
            amountMinor: 4600,
            tipMinor: 0,
            currency: 'EUR',
            serviceDate: '2026-10-25',
            openedAt: new Date('2026-10-27T20:30:00Z'),
            dueAt: new Date('2026-11-04T09:00:00Z'),
          },
        ],
      },
    })
    const { rows } = view(t)
    expect(rows.map((row) => row.kind)).toEqual(['call', 'dispute', 'storno', 'refund_failed'])
    expect(ROW_RANK.storno).toBe(5)
    expect(ROW_RANK.dispute).toBe(5)
    expect(ROW_RANK.refund_failed).toBe(5)
    expect(ROW_RANK.storno).toBeLessThan(ROW_RANK.stopped)
    expect(rows[2]?.storno).toEqual({
      refundId: 'rf_B',
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      booking: null,
      amountMinor: 500,
      chargeMinor: 500,
      serviceDate: '2026-10-26',
      receiptNumber: 'R-000123',
      // The receipt's day and time in the venue's own zone.
      receiptTime: '2026-10-26 22:15',
      fiscalMemoryNumber: 'FM-77881',
      receiptUnknown: false,
    })
    expect(rows[1]?.dispute).toEqual({
      paymentId: 'py_9',
      paymentNumber: 'KQ7MD',
      booking: null,
      song: null,
      amountMinor: 4600,
      serviceDate: '2026-10-25',
      due: { date: '2026-11-04', time: '11:00' },
    })
    expect(rows[3]?.refundFailed).toEqual({
      refundId: 'rf_C',
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      amountMinor: 700,
      wholeCard: false,
      stornoMade: true,
      booking: null,
      serviceDate: '2026-10-26',
      provider: 'Stripe',
      recorded: null,
    })
    // None of them turns a tile red, and a waiter's own phone is given none.
    expect(
      view(t)
        .groups.flatMap((g) => g.tables)
        .map((x) => x.state),
    ).not.toContain('payment')
    expect(view(tonight({ refunds: null })).rows).toEqual([])
  })

  it('puts a refund nobody knows the end of beside them, with the provider it was charged at (#1290)', () => {
    const refund = {
      refundId: 'rf_U',
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      tableId: 'tb_000000000000000000001',
      name: null,
      number: '1',
      booking: null,
      amountMinor: 1200,
      chargeMinor: 1200,
      capturedMinor: 3800,
      tipMinor: 200,
      currency: 'EUR',
      serviceDate: '2026-10-26',
      seenAt: new Date('2026-10-27T21:10:00Z'),
      providerKind: 'stripe',
    }
    const { rows } = view(
      tonight({
        refunds: {
          storno: [],
          failed: [
            {
              refundId: 'rf_C',
              paymentId: 'py_1',
              paymentNumber: 'AB3CD',
              wholeCard: false,
              stornoMade: false,
              providerKind: 'stripe',
              tableId: 'tb_000000000000000000001',
              name: null,
              number: '1',
              booking: null,
              amountMinor: 700,
              chargeMinor: 700,
              capturedMinor: 3800,
              tipMinor: 200,
              currency: 'EUR',
              failedAt: new Date('2026-10-27T21:25:00Z'),
              serviceDate: '2026-10-26',
              // A person recorded that it wasn't refunded: who, and when in the venue's zone.
              recorded: {
                who: { kind: 'person', name: 'Mira' },
                at: new Date('2026-10-27T21:25:00Z'),
              },
            },
          ],
          disputes: [],
          unknown: [refund],
        },
      }),
    )
    expect(rows.map((row) => row.kind)).toEqual(['refund_unknown', 'refund_failed'])
    expect(ROW_RANK.refund_unknown).toBe(5)
    expect(rows[0]).toMatchObject({ tableId: refund.tableId, table: '1', numbered: true })
    expect(rows[0]?.refundUnknown).toEqual({
      refundId: 'rf_U',
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      booking: null,
      amountMinor: 1200,
      chargeMinor: 1200,
      serviceDate: '2026-10-26',
      provider: 'Stripe',
    })
    expect(rows[1]?.refundFailed?.stornoMade).toBe(false)
    expect(rows[1]?.refundFailed?.recorded).toMatchObject({
      by: { who: { kind: 'person', name: 'Mira' } },
      time: '23:25',
    })
  })

  it('orders calls of one rank oldest first', () => {
    const t = tonight({
      waiterCalls: [
        {
          id: 'wc_b',
          tableId: 'tb_000000000000000000003',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:10:00Z'),
        },
        {
          id: 'wc_a',
          tableId: 'tb_000000000000000000001',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:05:00Z'),
        },
      ],
    })
    expect(view(t).rows.map((row) => row.waiterCallId)).toEqual(['wc_a', 'wc_b'])
  })

  it('carries a call’s kinds on its row, and a new kind makes a new row id (#180)', () => {
    const call = (kinds: readonly ('ice' | 'water')[]) =>
      view(
        tonight({
          waiterCalls: [
            {
              id: 'wc_a',
              tableId: 'tb_000000000000000000001',
              kinds,
              calledAt: new Date('2026-10-27T21:05:00Z'),
            },
          ],
        }),
      ).rows[0]
    expect(call(['ice'])?.callKinds).toEqual(['ice'])
    expect(call(['ice', 'water'])?.callKinds).toEqual(['ice', 'water'])
    expect(call(['ice'])?.id).not.toBe(call(['ice', 'water'])?.id)
    expect(call(['ice', 'water'])?.waiterCallId).toBe('wc_a')
  })

  it('shows no call to someone who does not answer them', () => {
    expect(view(tonight({ waiterCalls: null })).rows).toEqual([])
  })
})

describe('a late landing Restro found (#135)', () => {
  it('shows its time on the Unconfirmed row and changes nothing else', () => {
    const base = {
      alerts: [
        {
          id: 'al_1',
          kind: 'order_unconfirmed',
          subjectId: 'so_1',
          permission: 'calls.see' as const,
          raisedAt: new Date('2026-10-27T21:20:00Z'),
          serviceDate: '2026-10-27',
          details: { reference: 'K7F2', sentOrderId: 'so_1', tableId: 'tb_000000000000000000001' },
        },
      ],
    }
    const without = view(tonight(base)).rows[0]?.check
    expect(without).toMatchObject({ sentOrderId: 'so_1', landedAt: null })
    const landed = view(
      tonight({
        ...base,
        landedLate: [{ sentOrderId: 'so_1', at: new Date('2026-10-27T21:25:00Z') }],
      }),
    ).rows
    expect(landed).toHaveLength(1)
    expect(landed[0]?.check?.landedAt).toBe('23:25')
  })
})

describe('the tiles', () => {
  it('shows closed, open and the words that need a person, the worst one winning', () => {
    const t = tonight({
      waiterCalls: [
        {
          id: 'wc_1',
          tableId: 'tb_000000000000000000001',
          kinds: ['waiter'] as const,
          calledAt: new Date('2026-10-27T21:00:00Z'),
        },
      ],
      pauses: [
        pause({
          id: 'pa_u',
          scope: 'table',
          cause: 'order_unconfirmed',
          targetId: 'tb_000000000000000000001',
          startedBy: null,
        }),
      ],
    })
    const states = Object.fromEntries(
      view(t)
        .groups.flatMap((g) => g.tables)
        .map((x) => [x.label, x.state]),
    )
    expect(states).toEqual({ 'Table 1': 'check', 'Table 2': 'closed', 'Table 3': 'open' })
  })

  it('counts open tables and groups them by bar, with a bar of none after the named ones', () => {
    const t = tonight({
      tables: [table(1, BAR1, true), table(2, null, true), table(3, BAR2, false)],
    })
    const v = view(t)
    expect(v.openCount).toBe(2)
    expect(v.tableCount).toBe(3)
    expect(v.groups.map((g) => [g.name, g.tables.length])).toEqual([
      ['Main bar', 1],
      ['Second bar', 1],
      [null, 1],
    ])
  })

  it('leaves payment tables out of the counts and the grid, and lists them on their own (walk P1)', () => {
    const t = tonight({
      tables: [
        table(1, BAR1, true),
        table(2, BAR1, false),
        { ...table(3, BAR1, false), isPaymentTable: true },
        { ...table(4, null, true), isPaymentTable: true },
      ],
    })
    const v = view(t)
    expect(v.openCount).toBe(1)
    expect(v.tableCount).toBe(2)
    expect(v.groups.flatMap((g) => g.tables.map((x) => x.label))).toEqual(['Table 1', 'Table 2'])
    expect(v.paymentTables.map((x) => [x.label, x.state])).toEqual([
      ['Table 3', 'closed'],
      ['Table 4', 'open'],
    ])
  })

  it('leaves hidden tables out of both counts, so Open all can reach "N of N"', () => {
    const t = tonight({
      tables: [
        table(1, BAR1, true),
        table(2, BAR1, true),
        { ...table(3, BAR1, false), hidden: true },
      ],
    })
    const v = view(t)
    expect(v.openCount).toBe(2)
    expect(v.tableCount).toBe(2)
    // It stays on the screen, marked, so a sitting it still holds can be closed.
    expect(v.groups.flatMap((g) => g.tables.map((x) => [x.label, x.hidden]))).toEqual([
      ['Table 1', false],
      ['Table 2', false],
      ['Table 3', true],
    ])
  })

  it('reads a table whose bar is gone as having none', () => {
    const t = tonight({ bars: [], tables: [table(1, BAR1, true)] })
    expect(view(t).groups.map((g) => g.name)).toEqual([null])
  })
})

describe('the pause banners', () => {
  it('shows one per staff pause, naming the bar, and marks that bar paused', () => {
    const v = view(tonight({ pauses: [pause({})] }))
    expect(v.banners).toEqual([
      {
        id: 'pa_00000000000000000001',
        kind: 'staff',
        barId: BAR1,
        barName: 'Main bar',
        who: 'Maria',
        restroTeam: false,
        at: '22:10',
        cause: null,
      },
    ])
    expect(v.groups.map((g) => [g.name, g.paused])).toEqual([
      ['Main bar', true],
      ['Second bar', false],
    ])
    // Its open table reads Paused; the other bar's stays as it was.
    const tiles = v.groups.flatMap((g) => g.tables)
    expect(tiles.map((x) => x.state)).toEqual(['paused', 'closed', 'open'])
    // Pause ordering stays offered for the bar that is not paused, and not for all bars.
    expect(v.pausableBars).toEqual([{ id: BAR2, name: 'Second bar' }])
  })

  it('marks a staff pause Restro’s team set, which names no person (D211)', () => {
    const v = view(tonight({ pauses: [pause({ startedBy: null, startedByRestroTeam: true })] }))
    expect(v.banners).toMatchObject([{ kind: 'staff', who: null, restroTeam: true }])
  })

  it('hides the bar banners an all-bars pause covers', () => {
    const v = view(
      tonight({
        pauses: [
          pause({ id: 'pa_v', scope: 'venue', targetId: VENUE }),
          pause({ id: 'pa_b', scope: 'bar', targetId: BAR2 }),
        ],
      }),
    )
    expect(v.banners.map((b) => b.id)).toEqual(['pa_v'])
    expect(v.canPauseAll).toBe(false)
    expect(v.pausableBars).toEqual([])
  })

  it("shows Restro's connection pause alone, with no one named and nothing to start", () => {
    const v = view(
      tonight({
        pauses: [
          pause({
            id: 'pa_r',
            scope: 'connection',
            cause: 'breaker',
            restroStarted: true,
            startedBy: null,
          }),
          pause({ id: 'pa_s', scope: 'venue', targetId: VENUE }),
        ],
      }),
    )
    expect(v.banners.map((b) => [b.id, b.kind])).toEqual([['pa_r', 'restro']])
    expect(v.canPauseAll).toBe(false)
  })
})

describe('the out-of-stock notice', () => {
  const stock = (n: number, name: string) => ({
    id: `al_stock${n}`,
    kind: 'item_out_of_stock',
    subjectId: `nd_${n}`,
    permission: 'calls.see' as const,
    raisedAt: new Date(`2026-10-27T21:0${n}:00Z`),
    serviceDate: '2026-10-27',
    details: { itemId: `nd_${n}`, name },
  })

  it('is one entry that lists the items in the order they ran out, not a row', () => {
    const v = view(tonight({ alerts: [stock(2, 'Negroni'), stock(1, 'Mojito')] }))
    expect(v.outOfStock).toEqual(['Mojito', 'Negroni'])
    expect(v.rows).toEqual([])
  })

  it('is empty when nothing ran out', () => {
    expect(view(tonight()).outOfStock).toEqual([])
  })
})

describe('what the actor may do', () => {
  it('follows the permissions and says whether it is a shared device', () => {
    const keys = ['calls.answer', 'payments.todo_see'] as const
    const v = view(tonight({ keys, device: true }))
    expect(v.device).toBe(true)
    expect(v.can).toEqual(canOf(keys))
    expect(Object.entries(v.can).flatMap(([name, yes]) => (yes ? [name] : []))).toEqual([
      'answerCall',
      'moneyTodo',
    ])
  })
})

describe('the till to-do of a prepayment’s receipt (#585)', () => {
  const todo = (over: Partial<PrepaymentReceiptTodo> = {}): PrepaymentReceiptTodo => ({
    paymentId: 'py_1',
    reservationId: 'rv_1',
    guestName: 'Елена Димитрова',
    partyLabel: null,
    amountMinor: 5000,
    currency: 'EUR',
    dueAt: new Date('2026-10-27T19:00:00Z'),
    raisedAt: new Date('2026-10-27T19:00:00Z'),
    reason: 'refused',
    saleMaybeMade: false,
    ...over,
  })

  it('is one row with no table: whose, how much and from when, on the venue’s clock', () => {
    const v = view(tonight({ prepaymentReceipts: [todo()] }))
    const rows = v.rows.filter((row) => row.kind === 'prepay_receipt')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      id: 'prepay_receipt:py_1',
      tableId: '',
      prepayReceipt: {
        paymentId: 'py_1',
        name: 'Елена Димитрова',
        amountMinor: 5000,
        currency: 'EUR',
        // 21:00 in Sofia, today: the time alone.
        due: '21:00',
        saleMaybeMade: false,
      },
    })
  })

  it('says where the POS may already hold the sale, so it is looked up and not rung up again', () => {
    const v = view(
      tonight({ prepaymentReceipts: [todo({ reason: 'unknown', saleMaybeMade: true })] }),
    )
    expect(v.rows[0]?.prepayReceipt?.saleMaybeMade).toBe(true)
  })

  it('names the party when the guest has no record, and dates a due time from another day', () => {
    const v = view(
      tonight({
        prepaymentReceipts: [
          todo({
            guestName: null,
            partyLabel: 'Маса за 6',
            dueAt: new Date('2026-10-25T10:00:00Z'),
          }),
        ],
      }),
    )
    // Sofia is back on winter time from 25 October: 10:00 UTC is noon there.
    expect(v.rows[0]?.prepayReceipt).toMatchObject({ name: 'Маса за 6', due: '2026-10-25 12:00' })
  })

  it('comes after a waiter’s call, as the night’s other to-dos do', () => {
    const v = view(
      tonight({
        prepaymentReceipts: [todo()],
        waiterCalls: [
          {
            id: 'wc_1',
            tableId: 'tb_1',
            calledAt: new Date('2026-10-27T21:00:00Z'),
            kinds: ['waiter'],
          },
        ],
      }),
    )
    expect(v.rows.map((row) => row.kind)).toEqual(['call', 'prepay_receipt'])
  })
})

describe('the night’s end (#332)', () => {
  it('says nothing while the night is going on', () => {
    const v = view(tonight({ keys: ['bookings.end_night'] }))
    expect(v.can.endNight).toBe(true)
    expect(v.nightEnd).toBeNull()
    expect(v.rows.filter((row) => row.kind === 'night_end')).toEqual([])
  })

  it('shows the closed night, and the bills it found open as one row with no table', () => {
    const v = view(
      tonight({
        nightEnd: { at: new Date('2026-10-27T23:00:00Z'), early: true, openBills: 3 },
        waiterCalls: [
          {
            id: 'wc_1',
            tableId: 'tb_1',
            calledAt: new Date('2026-10-27T21:00:00Z'),
            kinds: ['waiter'],
          },
        ],
      }),
    )
    // 01:00 in Sofia, the venue's own clock.
    expect(v.nightEnd).toEqual({ at: '01:00', early: true })
    const rows = v.rows.filter((row) => row.kind === 'night_end')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ tableId: '', nightEnd: { openBills: 3, at: '01:00' } })
    // A to-do: after the waiter's call (rank 4), at rank 5.
    expect(v.rows.map((row) => row.kind)).toEqual(['call', 'night_end'])
  })

  it('has no row when every bill was closed', () => {
    const v = view(
      tonight({ nightEnd: { at: new Date('2026-10-27T23:00:00Z'), early: false, openBills: 0 } }),
    )
    expect(v.nightEnd).toEqual({ at: '01:00', early: false })
    expect(v.rows).toEqual([])
  })
})

describe('money on a cancelled or deleted booking nobody answered for (#584)', () => {
  it('is one row per booking, with no table, after a waiter’s call', () => {
    const v = view(
      tonight({
        moneyToAnswer: [
          {
            reservationId: 'rv_1',
            partyLabel: 'Ivanova',
            serviceDate: '2026-10-27',
            amountMinor: 3000,
            currency: 'EUR',
            method: 'online',
            deleted: true,
            at: new Date('2026-10-27T22:00:00Z'),
          },
        ],
        waiterCalls: [
          {
            id: 'wc_1',
            tableId: 'tb_1',
            calledAt: new Date('2026-10-27T21:00:00Z'),
            kinds: ['waiter'],
          },
        ],
      }),
    )
    const rows = v.rows.filter((row) => row.kind === 'money_answer')
    expect(rows).toEqual([
      {
        id: 'money_answer:rv_1',
        kind: 'money_answer',
        tableId: '',
        table: '',
        numbered: false,
        at: '2026-10-27T22:00:00.000Z',
        moneyAnswer: {
          reservationId: 'rv_1',
          party: 'Ivanova',
          amountMinor: 3000,
          currency: 'EUR',
          method: 'online',
          deleted: true,
          serviceDate: '2026-10-27',
        },
      },
    ])
    expect(v.rows.map((row) => row.kind)).toEqual(['call', 'money_answer'])
  })

  it('has none where the read brought none', () => {
    expect(view(tonight({ moneyToAnswer: null })).rows).toEqual([])
  })
})

describe('a card hold that ends within 48 hours (#583)', () => {
  it('is one tableless to-do per booking, raised when its last 48 hours began, naming its end', () => {
    const captureBefore = new Date('2026-10-29T20:00:00Z')
    const v = view(
      tonight({
        prepaymentWarnings: [
          { reservationId: 'rv_1', name: 'Maria', serviceDate: '2026-10-29', captureBefore },
        ],
      }),
    )
    expect(v.rows).toHaveLength(1)
    expect(v.rows[0]).toMatchObject({
      kind: 'prepay_warn',
      tableId: '',
      at: '2026-10-27T20:00:00.000Z',
      prepayWarn: {
        reservationId: 'rv_1',
        name: 'Maria',
        serviceDate: '2026-10-29',
        // The provider's deadline, in the venue's zone (Sofia, summer time over by 10-29).
        endsAt: { date: '2026-10-29', time: '22:00' },
      },
    })
  })

  it('has no row without a warning', () => {
    expect(view(tonight({ prepaymentWarnings: [] })).rows).toEqual([])
    expect(view(tonight({})).rows).toEqual([])
  })
})

describe('Pause ordering while Restro has paused', () => {
  it('offers no pause at all', () => {
    const v = view(
      tonight({
        pauses: [
          pause({
            id: 'pa_r',
            scope: 'connection',
            cause: 'breaker',
            restroStarted: true,
            startedBy: null,
          }),
        ],
      }),
    )
    expect(v.canPauseAll).toBe(false)
    expect(v.pausableBars).toEqual([])
  })
})

describe('who is seated at a table (walk P20, #419)', () => {
  const seated = (
    parties: {
      name: string | null
      partySize: number | null
      prepaid?: { amountMinor: number; currency: string } | null
    }[],
  ) =>
    tonight({
      tables: [
        {
          ...table(1, BAR1, true),
          parties: parties.map((p, i) => ({ reservationId: `rv_${i}`, ...p })),
        },
        table(2, BAR1, false),
      ],
    })

  it("carries each seated party's name and guests on its table's tile", () => {
    const tile = view(
      seated([
        { name: 'Елена Димитрова', partySize: 6 },
        { name: null, partySize: 2 },
      ]),
    ).groups[0]?.tables[0]
    expect(tile?.parties).toEqual([
      { id: 'rv_0', name: 'Елена Димитрова', prepaid: null, size: 6 },
      { id: 'rv_1', name: null, prepaid: null, size: 2 },
    ])
    // Rule 3: nothing but our own id, the two public facts and a prepaid amount leaves for the browser.
    expect(Object.keys(tile?.parties[0] ?? {}).sort()).toEqual(['id', 'name', 'prepaid', 'size'])
  })

  it("carries a seated party's prepayment, to deduct at the POS (#585)", () => {
    const tile = view(
      seated([{ name: 'Елена', partySize: 4, prepaid: { amountMinor: 5000, currency: 'EUR' } }]),
    ).groups[0]?.tables[0]
    expect(tile?.parties[0]?.prepaid).toEqual({ amountMinor: 5000, currency: 'EUR' })
  })

  it('has no party at a table nobody is seated at, and none at a closed one', () => {
    const v = view(seated([]))
    expect(v.groups[0]?.tables.map((x) => x.parties)).toEqual([[], []])
    // A party the read still lists on a closed table is not drawn: a closed table has no one.
    const closed = tonight({
      tables: [
        {
          ...table(2, BAR1, false),
          parties: [{ reservationId: 'rv_1', name: 'Иванова', partySize: 4 }],
        },
      ],
    })
    expect(view(closed).groups[0]?.tables[0]?.parties).toEqual([])
  })
})

describe('the money rows of "Needs you" (#115)', () => {
  const TABLE = 'tb_000000000000000000001'
  const payAlert = (id: string, kind: string, over: Record<string, unknown> = {}) => ({
    id,
    kind,
    subjectId: `py_${id}`,
    permission:
      kind === 'payment_stranded' ? ('calls.see' as const) : ('payments.todo_see' as const),
    raisedAt: new Date('2026-10-27T21:00:00Z'),
    serviceDate: '2026-10-27',
    details: {
      paymentId: `py_${id}`,
      tableId: TABLE,
      amountMinor: 3800,
      captureBefore: '2026-11-02T20:00:00Z',
      ...over,
    },
  })

  it('puts payment questions first, by the hold that ends soonest, then a failed capture, then stuck items', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_stuck', 'payment_stranded'),
          payAlert('al_failed', 'payment_capture_failed'),
          payAlert('al_late', 'payment_unconfirmed', { captureBefore: '2026-11-03T20:00:00Z' }),
          payAlert('al_soon', 'payment_unconfirmed', { captureBefore: '2026-10-30T20:00:00Z' }),
          {
            id: 'al_check',
            kind: 'order_unconfirmed',
            subjectId: 'so_1',
            permission: 'calls.see' as const,
            raisedAt: new Date('2026-10-27T21:20:00Z'),
            serviceDate: '2026-10-27',
            details: { reference: 'K7F2', sentOrderId: 'so_1', tableId: TABLE },
          },
        ],
      }),
    )
    expect(v.rows.map((row) => row.id)).toEqual([
      'al_soon',
      'al_late',
      'al_failed',
      'al_stuck',
      'al_check',
    ])
    expect(v.rows.map((row) => row.kind)).toEqual(['pay', 'pay', 'failed', 'stuck', 'check'])
  })

  it('marks items left by a payment nobody knows the end of (D213), for its own words', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_stuck', 'payment_stranded'),
          payAlert('al_unknown', 'payment_stranded', { outcome: 'unknown' }),
        ],
      }),
    )
    expect(v.rows.map((row) => [row.id, row.money?.outcomeUnknown])).toEqual([
      ['al_stuck', undefined],
      ['al_unknown', true],
    ])
  })

  // A closed bill whose charge nobody knows, at an account Restro was removed from (#1290).
  it('marks a closed bill’s payment nobody knows the end of, never "the card wasn’t charged"', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_failed', 'payment_capture_failed'),
          payAlert('al_unknown', 'payment_capture_failed', { outcome: 'unknown' }),
        ],
      }),
    )
    expect(v.rows.map((row) => [row.id, row.money?.outcomeUnknown])).toEqual([
      ['al_failed', undefined],
      ['al_unknown', true],
    ])
  })

  it('names the provider the payment was made with, where the alert keeps it (#1290)', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_kept', 'payment_capture_failed', {
            outcome: 'unknown',
            providerKind: 'stripe',
          }),
          payAlert('al_none', 'payment_capture_failed', { outcome: 'unknown' }),
          payAlert('al_gone', 'payment_capture_failed', {
            outcome: 'unknown',
            providerKind: 'no-such-kind',
          }),
          // Its words name no provider.
          payAlert('al_failed', 'payment_capture_failed', { providerKind: 'stripe' }),
        ],
      }),
    )
    expect(
      Object.fromEntries(
        v.rows.map((row) => [row.id, (row.money as { provider?: string }).provider]),
      ),
    ).toEqual({
      al_kept: 'Stripe',
      al_none: undefined,
      al_gone: undefined,
      al_failed: undefined,
    })
  })

  it('carries why a payment was stopped before its close, and who refused the access (#1516)', () => {
    const of = (id: string, checkFailed: string, over: Record<string, unknown> = {}) => ({
      ...payAlert(id, 'payment_check_failed', over),
      checkFailed: checkFailed as 'charged',
    })
    const refused = { reason: 'access_refused', providerKind: 'stripe' }
    const v = view(
      tonight({
        alerts: [
          of('al_charged', 'charged', refused),
          of('al_none', 'not_charged'),
          of('al_refused', 'access_refused', refused),
          of('al_unnamed', 'access_refused', { reason: 'access_refused' }),
          of('al_removed', 'access_removed', { reason: 'access_removed' }),
        ],
      }),
    )
    expect(
      Object.fromEntries(
        v.rows.map(({ id, money }) => {
          return [id, [money?.checkFailed, money?.provider]]
        }),
      ),
    ).toEqual({
      al_charged: ['charged', undefined],
      al_none: ['not_charged', undefined],
      al_refused: ['access_refused', 'Stripe'],
      al_unnamed: ['access_refused', undefined],
      al_removed: ['access_removed', undefined],
    })
  })

  it('marks a failed capture whose bill is not closed, so the row never says it is', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_closed', 'payment_capture_failed'),
          payAlert('al_open', 'payment_capture_failed', { billClosed: false }),
        ],
      }),
    )
    const moneyOf = (id: string) => v.rows.find((row) => row.id === id)?.money
    expect(moneyOf('al_open')).toMatchObject({ billOpen: true })
    expect(moneyOf('al_closed')).not.toHaveProperty('billOpen', true)
  })

  it('carries what the table still owes of a group payment charged in part', () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_part', 'payment_unconfirmed', { question: 'paid', toCollectMinor: 4000 }),
          payAlert('al_whole', 'payment_unconfirmed', { question: 'paid' }),
        ],
      }),
    )
    const moneyOf = (id: string) => v.rows.find((row) => row.id === id)?.money
    expect(moneyOf('al_part')).toMatchObject({ toCollectMinor: 4000 })
    expect(moneyOf('al_whole')).not.toHaveProperty('toCollectMinor', expect.anything())
  })

  it("puts a payment stopped before closing after part 1's rows, for Later", () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_stopped', 'payment_check_failed'),
          {
            id: 'al_check',
            kind: 'order_unconfirmed',
            subjectId: 'so_1',
            permission: 'calls.see' as const,
            raisedAt: new Date('2026-10-27T21:20:00Z'),
            serviceDate: '2026-10-27',
            details: { reference: 'K7F2', sentOrderId: 'so_1', tableId: TABLE },
          },
        ],
      }),
    )
    expect(v.rows.map((row) => row.kind)).toEqual(['check', 'stopped'])
  })

  it("words a pay-first sent order as the till's question and a second question as items not back", () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_a', 'payment_unconfirmed', { question: 'till', reference: 'K8R' }),
          payAlert('al_b', 'payment_lines_not_back'),
          payAlert('al_c', 'payment_unconfirmed'),
        ],
      }),
    )
    const money = (id: string) => v.rows.find((row) => row.id === id)?.money
    expect(money('al_a')).toMatchObject({ question: 'till', reference: 'K8R', amountMinor: 3800 })
    expect(money('al_b')?.question).toBe('lines_not_back')
    expect(money('al_c')?.question).toBe('close')
  })

  // D202: the card was charged before the close; the close not confirmed asks its own question.
  it('words a payment taken before a close not confirmed as "Paid by card, bill not closed"', () => {
    const v = view(
      tonight({ alerts: [payAlert('al_p', 'payment_unconfirmed', { question: 'paid' })] }),
    )
    const money = v.rows.find((row) => row.id === 'al_p')?.money
    expect(money).toMatchObject({ variant: 'question', question: 'paid' })
  })

  it('asks nothing more about a bill answered "Paid twice" (D221)', () => {
    const details = { question: 'paid', ownTable: true }
    const v = view(
      tonight({
        alerts: [
          payAlert('al_own', 'payment_unconfirmed', details),
          payAlert('al_twice', 'payment_unconfirmed', { ...details, paidTwice: true }),
        ],
      }),
    )
    const money = (id: string) => v.rows.find((row) => row.id === id)?.money
    expect(money('al_own')).toMatchObject({ question: 'paid', ownTable: true })
    expect(money('al_own')).not.toHaveProperty('paidTwice')
    expect(money('al_twice')).toMatchObject({ question: null, paidTwice: true })
  })

  it("names the hold's end in the venue's zone and a question from an earlier night", () => {
    const v = view(
      tonight({
        alerts: [
          payAlert('al_a', 'payment_unconfirmed', { captureBefore: '2026-10-30T22:30:00Z' }),
        ],
      }),
    )
    expect(v.rows[0]?.money?.holdUntil).toEqual({ date: '2026-10-31', time: '00:30' })
    expect(v.rows[0]?.money?.earlier).toBeNull()
    const older = view(
      tonight({
        alerts: [{ ...payAlert('al_o', 'payment_unconfirmed'), serviceDate: '2026-10-25' }],
      }),
    )
    expect(older.rows[0]?.money?.earlier).toBe('2026-10-25')
  })

  it("names a booking's prepayment not taken by its party and night, never a table (#657)", () => {
    const booking = { reservationId: 'rv_1', name: 'Maria', serviceDate: '2026-11-07' }
    const v = view(
      tonight({
        alerts: [
          {
            ...payAlert('al_pp', 'payment_capture_failed', {
              tableId: null,
              reservationId: 'rv_1',
              amountMinor: 2000,
            }),
            booking,
          },
        ],
      }),
    )
    expect(v.rows[0]?.money?.booking).toEqual(booking)
    // A table's own failed capture carries no booking.
    const table = view(tonight({ alerts: [payAlert('al_f', 'payment_capture_failed')] }))
    expect(table.rows[0]?.money?.booking).toBeUndefined()
  })

  it("turns a table's tile red while a question waits, and only then", () => {
    const waiting = view(tonight({ alerts: [payAlert('al_a', 'payment_unconfirmed')] }))
    const tile = waiting.groups.flatMap((g) => g.tables).find((x) => x.id === TABLE)
    expect(tile?.state).toBe('payment')
    const acknowledged = view(tonight({ alerts: [payAlert('al_f', 'payment_capture_failed')] }))
    const other = acknowledged.groups.flatMap((g) => g.tables).find((x) => x.id === TABLE)
    expect(other?.state).toBe('open')
  })

  it('reads whether the role answers payments', () => {
    const v = view(
      tonight({
        keys: ['payments.todo_see', 'payments.answer'],
        alerts: [payAlert('al_a', 'payment_unconfirmed')],
      }),
    )
    expect(v.can).toMatchObject({ answerMoney: true, storno: false })
  })
})

describe('the paying banner (#115)', () => {
  it('shows for every role, with Reconnect only for who may connect payments', () => {
    const owner = view(tonight({ paying: 'lost', keys: [...STAFF, 'account.connect'] }))
    expect(owner.paying).toEqual({ state: 'lost', canReconnect: true })
    const waiter = view(tonight({ paying: 'lost', keys: STAFF }))
    expect(waiter.paying).toEqual({ state: 'lost', canReconnect: false })
    expect(view(tonight({ paying: 'paused' })).paying?.state).toBe('paused')
    expect(view(tonight({ paying: 'restricted' })).paying?.state).toBe('restricted')
    // #1290: the provider refuses Restro, the venue closed its account, or Restro's own key fails.
    expect(view(tonight({ paying: 'refused' })).paying?.state).toBe('refused')
    expect(view(tonight({ paying: 'closed' })).paying?.state).toBe('closed')
    expect(view(tonight({ paying: 'restro_key' })).paying?.state).toBe('restro_key')
  })

  it('names the open setup check, to the person who finishes the setup only (RR-O1)', () => {
    const owner = view(
      tonight({
        payingSetup: 'paymentTables',
        keys: [...STAFF, 'account.connect'],
      }),
    )
    expect(owner.paying).toEqual({ state: 'setup', canReconnect: true, missing: 'paymentTables' })
    expect(view(tonight({ payingSetup: 'paymentTables' })).paying).toBeNull()
    expect(view(tonight({ payingSetup: null })).paying).toBeNull()
    // A stopped connection is the stronger reason.
    const lost = view(
      tonight({
        paying: 'lost',
        payingSetup: 'paymentTables',
        keys: ['account.connect'],
      }),
    )
    expect(lost.paying?.state).toBe('lost')
  })

  it("is hidden while Restro's own connection pause shows", () => {
    const v = view(
      tonight({
        paying: 'paused',
        pauses: [
          pause({
            id: 'pa_r',
            scope: 'connection',
            cause: 'breaker',
            restroStarted: true,
            startedBy: null,
          }),
        ],
      }),
    )
    expect(v.paying).toBeNull()
    expect(v.banners).toHaveLength(1)
  })

  it('is absent while paying flows', () => {
    expect(view(tonight()).paying).toBeNull()
  })
})

describe('"Make this the bar tablet" (RR-O35)', () => {
  it('is offered to whoever core says may make their browser one, and to nobody else', () => {
    expect(view(tonight({ mayBecomeTablet: true })).barTablet).toBe(true)
    expect(view(tonight({ mayBecomeTablet: false })).barTablet).toBe(false)
  })

  it('is not offered on a shared device, nor to Restro’s admin team', () => {
    expect(view(tonight({ mayBecomeTablet: true, device: true })).barTablet).toBe(false)
    const operator = buildTonightView({
      tonight: tonight({ mayBecomeTablet: true }),
      venueId: VENUE,
      timezone: 'Europe/Sofia',
      source: 'The till',
      currency: 'EUR',
      clock: clockOf(),
      now: NOW,
      operator: true,
    })
    expect(operator.barTablet).toBe(false)
  })
})

describe('phone ordering by the hours, and a table opened outside them (#1338)', () => {
  const CLOSED: ServiceHours = {
    mon: null,
    tue: null,
    wed: null,
    thu: null,
    fri: null,
    sat: null,
    sun: null,
  }
  const marked = (n: number, barId: string | null = null, openedAt = '2026-10-27T21:00:00Z') => {
    const plain = table(n, barId, true)
    return {
      ...plain,
      sitting: {
        id: `st_0000000000000000000${n}`,
        openedAt: new Date(openedAt),
        openedHow: 'one',
        openedOutsideHours: true,
      },
    }
  }
  const tables = [marked(1), table(2, null, true), table(3, null, false)]
  const canOrder = (built: ReturnType<typeof view>) =>
    built.groups.flatMap((group) => group.tables).map((tile) => tile.canOrder)

  it('counts only the tables that can order at a venue with no opening hours', () => {
    const built = view(tonight({ tables }), undefined, { clock: clockOf(CLOSED) })
    expect(built.phoneOrders).toEqual({ state: 'none' })
    expect(built.outsideHours).toBe(true)
    expect(built.canOrderCount).toBe(1)
    expect(canOrder(built)).toEqual([true, false, false])
  })

  it('says when ordering starts for the others before tonight’s opening', () => {
    const built = view(tonight({ tables: [marked(1, null, '2026-10-27T15:00:00Z')] }), undefined, {
      now: new Date('2026-10-27T16:00:00Z'),
    })
    expect(built.phoneOrders).toEqual({ state: 'later', at: '20:00' })
    expect(built.outsideHours).toBe(true)
    expect(built.canOrderCount).toBe(1)
  })

  it('holds every open table to the hours while the venue is open, last orders included', () => {
    const during = view(tonight({ tables }))
    expect(during.phoneOrders).toBeNull()
    expect(during.outsideHours).toBe(false)
    expect(canOrder(during)).toEqual([true, true, false])
    // 05:45 in Sofia: after last orders, before closing.
    const late = view(tonight({ tables }), undefined, { now: new Date('2026-10-28T03:45:00Z') })
    expect(late.phoneOrders).toEqual({ state: 'none' })
    expect(late.outsideHours).toBe(false)
    expect(late.canOrderCount).toBe(0)
  })

  it('does not count a table a pause stops', () => {
    const count = (pauses: unknown[]) =>
      view(
        tonight({ tables: [marked(1), marked(2, BAR1)], pauses: pauses as Tonight['pauses'] }),
        undefined,
        { clock: clockOf(CLOSED) },
      ).canOrderCount
    expect(count([])).toBe(2)
    expect(count([pause({ scope: 'bar', targetId: BAR1 })])).toBe(1)
    expect(count([pause({ scope: 'table', cause: 'cap', targetId: tables[0]?.id })])).toBe(1)
  })
})
