// @vitest-environment jsdom
// Tonight's "Needs you" block when nothing waits (RR-O33): a venue with tables nobody has opened is
// told to open them, with the button; a venue with no tables at all is told where to add them, in
// its own line, with no button to a thing that cannot be done.
import { shippedRole } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { TableTile, TonightView } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { TonightPanel } from './tonight-panel'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const openAll = vi.hoisted(() => vi.fn())
const openTable = vi.hoisted(() => vi.fn())
const bookedLater = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))
vi.mock('@/server/tonight/actions', () => ({
  openAllTablesAction: openAll,
  openTableAction: openTable,
  tableBookedLaterAction: bookedLater,
  tableBillAction: vi.fn(async () => ({ ok: false, error: 'failed' })),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/tables', () => ({}))
vi.mock('@/server/tonight/payment-actions', () => ({}))
vi.mock('@/server/tonight/night-actions', () => ({}))

const viewOf = (over: Partial<TonightView>) =>
  ({
    venueId: 'vn_0123456789ABCDEFGHIJKL',
    source: 'Mistral',
    currency: 'EUR',
    provider: null,
    device: false,
    operator: false,
    can: canOf(shippedRole('manager').permissions),
    nightEnd: null,
    phoneOrders: null,
    canOrderCount: 0,
    outsideHours: false,
    banners: [],
    paying: null,
    rows: [],
    outOfStock: [],
    groups: [],
    paymentTables: [],
    openCount: 0,
    tableCount: 0,
    pausableBars: [],
    canPauseAll: false,
    now: '2026-11-06T20:00:00.000Z',
    timezone: 'Europe/Sofia',
    ...over,
  }) as unknown as TonightView

const draw = (over: Partial<TonightView>) =>
  renderWithIntl(<TonightPanel mark={null} view={viewOf(over)} />)

describe('Tonight with nothing waiting', () => {
  it('tells a venue with no tables where to add them, and offers no Open all', () => {
    draw({})
    expect(screen.getByText('There are no tables yet')).toBeTruthy()
    expect(screen.queryByText("Tables aren't open yet")).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open all' })).toBeNull()
  })
})

const tile = (id: string, label: string, over: Partial<TableTile> = {}): TableTile => ({
  id,
  label,
  numbered: false,
  state: 'closed',
  canOrder: false,
  hidden: false,
  since: null,
  sentOrders: 0,
  sittingId: null,
  payRule: null,
  parties: [],
  ...over,
})

describe('the payment tables', () => {
  it('draws a venue that has only payment tables: its own group, and a line that is not "no tables"', () => {
    draw({ paymentTables: [tile('tb_1', 'Bar till')] })
    const group = screen.getByRole('region', { name: 'Payment tables' })
    expect(within(group).getAllByTestId('table-tile')).toHaveLength(1)
    expect(screen.getByTestId('no-guest-tables').textContent).toMatch(/No tables for guests/)
    expect(screen.queryByText(/This venue has no tables yet/)).toBeNull()
    // Nothing for guests to open: no Open all.
    expect(screen.queryByRole('button', { name: 'Open all' })).toBeNull()
  })

  it('draws the group under the guest grid, tiles still tappable to open', () => {
    draw({
      groups: [{ barId: null, name: null, paused: false, tables: [tile('tb_2', 'Table 2')] }],
      paymentTables: [tile('tb_1', 'Bar till')],
      tableCount: 1,
    })
    expect(screen.queryByTestId('no-guest-tables')).toBeNull()
    const group = screen.getByRole('region', { name: 'Payment tables' })
    expect(within(group).getByRole('button', { name: 'Bar till, Closed' })).toBeTruthy()
    expect(screen.getAllByTestId('table-tile')).toHaveLength(2)
  })

  it('says nothing about payment tables when there are none', () => {
    draw({
      groups: [{ barId: null, name: null, paused: false, tables: [tile('tb_2', 'Table 2')] }],
      paymentTables: [],
      tableCount: 1,
    })
    expect(screen.queryByRole('region', { name: 'Payment tables' })).toBeNull()
  })
})

describe('who is seated at a table (walk P20, #419)', () => {
  const open = (parties: TableTile['parties']) =>
    draw({
      groups: [
        {
          barId: null,
          name: null,
          paused: false,
          tables: [tile('tb_1', 'Table 1', { state: 'open', since: '21:53', parties })],
        },
      ],
      tableCount: 1,
      openCount: 1,
    })

  it('puts the name alone on the tile, and a plain +1 for a second party', () => {
    open([
      { id: 'rv_1', name: 'Елена Димитрова', size: 6 },
      { id: 'rv_2', name: 'Иванова', size: 2 },
    ])
    const party = screen.getByTestId('tile-party')
    expect(party.textContent).toBe('Елена Димитрова+1')
    // No guests on the tile: the sheet has them.
    expect(party.textContent).not.toMatch(/6/)
    // The name is cut short by the tile, never wrapped over its other lines.
    expect(within(party).getByText('Елена Димитрова').className).toContain('truncate')
  })

  it('says nothing on the tile for a table with nobody seated, or a walk-in nobody named', () => {
    open([])
    expect(screen.queryByTestId('tile-party')).toBeNull()
  })

  it('says nothing on the tile for a walk-in nobody named', () => {
    open([{ id: 'rv_3', name: null, size: 4 }])
    expect(screen.queryByTestId('tile-party')).toBeNull()
  })

  it("puts the name and the guests on the table's sheet, one line a party", async () => {
    open([
      { id: 'rv_1', name: 'Елена Димитрова', size: 6 },
      { id: 'rv_4', name: null, size: 1 },
      { id: 'rv_5', name: 'Петров', size: null },
    ])
    await userEvent.click(screen.getByTestId('table-tile'))
    const lines = (await screen.findAllByTestId('sh-party')).map((line) => line.textContent)
    expect(lines).toEqual([
      'Елена Димитрова · 6 guests',
      'A party with no name · 1 guest',
      'Петров',
    ])
  })
})

describe('Open all', () => {
  beforeEach(() => {
    toast.mockClear()
    openAll.mockReset()
  })

  const closedVenue = () =>
    draw({
      groups: [{ barId: null, name: null, paused: false, tables: [tile('tb_2', 'Table 2')] }],
      paymentTables: [tile('tb_1', 'Bar till')],
      tableCount: 1,
    })

  it('reports what it opened and, only for payment tables, why some stayed closed', async () => {
    openAll.mockResolvedValue({
      ok: true,
      details: { opened: 1, alreadyOpen: 0, skipped: 3, skippedPayment: 2 },
    })
    closedVenue()
    await userEvent.click(screen.getAllByRole('button', { name: 'Open all' })[0] as HTMLElement)
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast.mock.calls[0]).toEqual([
      '1 table opened for phones',
      expect.objectContaining({ description: '2 payment tables do not open for phones' }),
    ])
  })

  it('names no reason for tables skipped that were not payment tables', async () => {
    openAll.mockResolvedValue({
      ok: true,
      details: { opened: 2, alreadyOpen: 0, skipped: 1, skippedPayment: 0 },
    })
    closedVenue()
    await userEvent.click(screen.getAllByRole('button', { name: 'Open all' })[0] as HTMLElement)
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const [text, options] = toast.mock.calls[0] as [string, { description?: string }]
    expect(text).toBe('2 tables opened for phones')
    expect(options.description).toBeUndefined()
  })

  it('leaves a hidden table out of the Open all count and button', () => {
    draw({
      groups: [
        {
          barId: null,
          name: null,
          paused: false,
          tables: [tile('tb_3', 'Table 3', { hidden: true })],
        },
      ],
      tableCount: 0,
    })
    expect(screen.queryByRole('button', { name: 'Open all' })).toBeNull()
  })
})

describe('a closed table (S16)', () => {
  beforeEach(() => {
    openTable.mockReset()
    bookedLater.mockReset()
  })

  const closedTable = (over: Partial<TonightView> = {}) =>
    draw({
      groups: [{ barId: null, name: null, paused: false, tables: [tile('tb_2', 'Table 2')] }],
      tableCount: 1,
      ...over,
    })

  it('opens its sheet on a tap, and opens for phones only from the sheet, with Undo', async () => {
    bookedLater.mockResolvedValue({ ok: true, booked: null })
    openTable.mockResolvedValue({ ok: true, details: {} })
    closedTable()
    await userEvent.click(screen.getByRole('button', { name: 'Table 2, Closed' }))
    const sheet = await screen.findByTestId('table-sheet')
    expect(openTable).not.toHaveBeenCalled()
    expect(within(sheet).getByText('Closed for phones')).toBeTruthy()
    await userEvent.click(within(sheet).getByRole('button', { name: 'Open for phones' }))
    await waitFor(() =>
      expect(openTable).toHaveBeenCalledWith({
        venueId: 'vn_0123456789ABCDEFGHIJKL',
        tableId: 'tb_2',
      }),
    )
  })

  it('asks first where somebody holds the table later, and opens it only on "Open it anyway"', async () => {
    bookedLater.mockResolvedValue({
      ok: true,
      booked: { block: false, name: 'Иванова', time: '23:30' },
    })
    openTable.mockResolvedValue({ ok: true, details: {} })
    closedTable()
    await userEvent.click(screen.getByRole('button', { name: 'Table 2, Closed' }))
    const sheet = await screen.findByTestId('table-sheet')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Open for phones' }))
    const question = await screen.findByTestId('tonight-booked')
    expect(question.textContent).toContain('Иванова is booked on this table at 23:30.')
    expect(bookedLater).toHaveBeenCalledWith({
      venueId: 'vn_0123456789ABCDEFGHIJKL',
      tableId: 'tb_2',
    })
    expect(openTable).not.toHaveBeenCalled()
    await userEvent.click(within(question).getByRole('button', { name: 'Open it anyway' }))
    await waitFor(() =>
      expect(openTable).toHaveBeenCalledWith({
        venueId: 'vn_0123456789ABCDEFGHIJKL',
        tableId: 'tb_2',
      }),
    )
  })

  it('offers no open once the night is closed', async () => {
    closedTable({ nightEnd: { at: '03:10', early: true } })
    await userEvent.click(screen.getByRole('button', { name: 'Table 2, Closed' }))
    const sheet = await screen.findByTestId('table-sheet')
    expect(
      (within(sheet).getByRole('button', { name: 'Open for phones' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    for (const button of screen.getAllByRole('button', { name: 'Open all', hidden: true })) {
      expect((button as HTMLButtonElement).disabled).toBe(true)
    }
  })
})

describe('before phone ordering starts (S4)', () => {
  it('says when on the Tables header', () => {
    draw({
      groups: [{ barId: null, name: null, paused: false, tables: [tile('tb_2', 'Table 2')] }],
      tableCount: 1,
      phoneOrders: { state: 'later', at: '22:00' },
    })
    expect(screen.getByTestId('orders-start').textContent).toBe('Phone orders start at 22:00')
  })

  it('says nothing once it has started', () => {
    draw({ phoneOrders: null })
    expect(screen.queryByTestId('orders-start')).toBeNull()
  })

  it('says there are none on a night phones cannot order', () => {
    draw({ phoneOrders: { state: 'none' } })
    expect(screen.getByTestId('orders-start').textContent).toBe('No phone orders tonight')
  })

  it('says how many tables can order all the same, never that phones cannot (#1338)', () => {
    draw({ phoneOrders: { state: 'none' }, canOrderCount: 2 })
    expect(screen.getByTestId('orders-start').textContent).toBe('Only 2 tables can order now.')
  })

  it('says it with the hour the others start', () => {
    draw({ phoneOrders: { state: 'later', at: '22:00' }, canOrderCount: 1 })
    expect(screen.getByTestId('orders-start').textContent).toBe(
      'Only 1 table can order now. Phone orders at the others start at 22:00.',
    )
  })
})

describe('outside opening hours (#1338)', () => {
  const night = (over: Partial<TonightView>, tables: TableTile[]) =>
    draw({
      groups: [{ barId: null, name: null, paused: false, tables }],
      tableCount: tables.length,
      phoneOrders: { state: 'none' },
      outsideHours: true,
      ...over,
    })

  it('still offers Open and Open all once the night has ended at closing time', async () => {
    night({ nightEnd: { at: '05:00', early: false } }, [tile('tb_2', 'Table 2')])
    for (const button of screen.getAllByRole('button', { name: 'Open all' })) {
      expect((button as HTMLButtonElement).disabled).toBe(false)
    }
    await userEvent.click(screen.getByRole('button', { name: 'Table 2, Closed' }))
    const sheet = await screen.findByTestId('table-sheet')
    expect(
      (within(sheet).getByRole('button', { name: 'Open for phones' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)
  })

  it('says nothing about starting on the sheet of a table that can order now', async () => {
    const open = { state: 'open' as const, since: '14:10', sittingId: 'st_1' }
    night({ canOrderCount: 1 }, [
      tile('tb_1', 'Table 1', { ...open, canOrder: true }),
      tile('tb_2', 'Table 2', open),
    ])
    await userEvent.click(screen.getByRole('button', { name: 'Table 2 is open for phones' }))
    expect((await screen.findByTestId('sh-orders-start')).textContent).toBe(
      'Only 1 table can order now.',
    )
    await userEvent.keyboard('{Escape}')
    await userEvent.click(await screen.findByRole('button', { name: 'Table 1 is open for phones' }))
    await screen.findByTestId('table-sheet')
    expect(screen.queryByTestId('sh-orders-start')).toBeNull()
  })
})

describe('a table paused by the cap (S10)', () => {
  const paused = (cap?: { totalMinor: number; capMinor: number }) =>
    draw({
      groups: [
        {
          barId: null,
          name: null,
          paused: false,
          tables: [tile('tb_32', 'Table 32', { state: 'paused' })],
        },
      ],
      tableCount: 1,
      openCount: 1,
      rows: [
        {
          id: 'pa_1',
          kind: 'paused',
          tableId: 'tb_32',
          table: 'Table 32',
          numbered: false,
          at: '2026-11-06T19:55:00.000Z',
          ...(cap === undefined ? {} : { cap }),
        },
      ],
    })

  it('names the order and the limit', () => {
    paused({ totalMinor: 52_500, capMinor: 30_000 })
    const row = screen.getByTestId('action-row')
    expect(row.textContent).toContain('An order of €525.00 is over the €300.00 limit.')
  })

  it('says the rule where the amount is not known', () => {
    paused()
    expect(screen.getByTestId('action-row').textContent).toContain('The order limit was reached.')
  })
})

describe('the end of the night (S13)', () => {
  it('says the night is closed once: the open bills row, not a banner as well', () => {
    draw({
      nightEnd: { at: '03:10', early: true },
      rows: [
        {
          id: 'ne_1',
          kind: 'night_end',
          tableId: '',
          table: '',
          numbered: false,
          at: '2026-11-07T01:10:00.000Z',
          nightEnd: { openBills: 3, at: '03:10' },
        },
      ],
    })
    expect(screen.queryByTestId('night-ended')).toBeNull()
    expect(screen.getByTestId('action-row').textContent).toContain('3 bills are still open.')
  })

  it('shows the banner when no bill was left open', () => {
    draw({ nightEnd: { at: '03:10', early: false } })
    expect(screen.getByTestId('night-ended').textContent).toBe('This night is closed.')
  })
})

describe('a card hold that ends within 48 hours (#583)', () => {
  const warned = (endsAt: { date: string; time: string } | null) =>
    draw({
      rows: [
        {
          id: 'prepay_warn:rv_1',
          kind: 'prepay_warn',
          tableId: '',
          table: '',
          numbered: false,
          at: '2026-11-05T20:00:00.000Z',
          prepayWarn: { reservationId: 'rv_1', name: 'Maria', serviceDate: '2026-11-07', endsAt },
        },
      ],
    })

  it("names the hold's own deadline, never a fixed 48 hours", () => {
    warned({ date: '2026-11-07', time: '22:00' })
    const row = screen.getByTestId('action-row').textContent ?? ''
    expect(row).toContain('The card hold for Maria ends')
    expect(row).toContain('at 22:00')
    expect(row).not.toContain('48 hours')
  })

  it('says only that it ends soon where the deadline is unknown', () => {
    warned(null)
    expect(screen.getByTestId('action-row').textContent).toContain(
      'The card hold for Maria ends soon',
    )
  })
})

describe('a refund whose result nobody knows (#1290, D214)', () => {
  it('announces what to check, and never says that it failed', () => {
    const row = {
      id: 'refund_unknown:rf_2',
      kind: 'refund_unknown' as const,
      tableId: 'tb_7',
      table: '7',
      numbered: true,
      at: '2026-11-06T19:55:00.000Z',
      refundUnknown: {
        refundId: 'rf_2',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        booking: null,
        amountMinor: 700,
        chargeMinor: 700,
        serviceDate: '2026-11-05',
        provider: 'Stripe',
      },
    }
    const shown = draw({})
    shown.rerender(<TonightPanel mark={null} view={viewOf({ rows: [row] })} />)
    const announced = screen.getByTestId('announcement').textContent ?? ''
    expect(announced).toMatch(
      /It isn't known if the refund of .*7.00.* went through. Check it in the account at Stripe that was used then/,
    )
    expect(announced).not.toMatch(/didn't go through/)
  })
})

describe('a card’s whole refund that did not go through (D202, #1068)', () => {
  it('announces the row with the words that ask for the refund by hand, never a storno', () => {
    const row = {
      id: 'refund_failed:rf_2',
      kind: 'refund_failed' as const,
      tableId: 'tb_7',
      table: '7',
      numbered: true,
      at: '2026-11-06T19:55:00.000Z',
      refundFailed: {
        refundId: 'rf_2',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        amountMinor: 700,
        wholeCard: true,
        stornoMade: false,
        twoStornosMinor: null,
        stillOwed: false,
        booking: null,
        serviceDate: '2026-11-05',
        provider: 'Stripe',
        recorded: null,
      },
    }
    const shown = draw({ provider: 'Stripe' } as Partial<TonightView>)
    shown.rerender(
      <TonightPanel
        mark={null}
        view={viewOf({ provider: 'Stripe', rows: [row] } as Partial<TonightView>)}
      />,
    )
    const announced = screen.getByTestId('announcement').textContent ?? ''
    expect(announced).toMatch(
      /A refund of .*7.00.* didn't go through at Stripe. Refund it by hand in Stripe's dashboard./,
    )
    expect(announced).not.toMatch(/storno/i)
  })
})

describe('a refund that a person recorded as not made (#1290)', () => {
  it('is announced with the row’s own words and provider, never a storno', () => {
    const row = {
      id: 'refund_failed:rf_3',
      kind: 'refund_failed' as const,
      tableId: 'tb_7',
      table: '7',
      numbered: true,
      at: '2026-11-06T19:55:00.000Z',
      refundFailed: {
        refundId: 'rf_3',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        amountMinor: 700,
        wholeCard: false,
        stornoMade: false,
        twoStornosMinor: null,
        stillOwed: false,
        booking: null,
        serviceDate: '2026-11-05',
        provider: 'Stripe',
        recorded: null,
      },
    }
    const shown = draw({})
    shown.rerender(<TonightPanel mark={null} view={viewOf({ rows: [row] })} />)
    const announced = screen.getByTestId('announcement').textContent ?? ''
    expect(announced).toMatch(/A refund of .*7.00.* didn't go through at Stripe\./)
    expect(announced).not.toMatch(/storno/i)
  })
})
