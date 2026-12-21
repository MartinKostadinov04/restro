// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createTranslator } from 'next-intl'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  linkTableAction,
  removeGoneTablesAction,
  setTableTagAction,
} from '@/server/tables/tag-actions'
import type { TableRowView, TablesView } from '@/server/tables/view'
import { MESSAGES, renderWithIntl as renderClosed } from '@/test-utils'
import { renderOpen } from './open-folds'

import { changeCandidates, groupByBar } from './table-manager'
import { TablesPanel } from './tables-panel'
import { hall, row, VENUE_ID, view } from './test-view'

// The Table manager at a POS venue (#961; D194, D195): a list grouped by bar, with each table's
// tag, the New badge, Tick all, Change, and the line for the tables gone from the POS.
vi.mock('@/server/tables/actions', () => ({
  createAllCodesAction: vi.fn(),
  issueCodeAction: vi.fn(),
  renameTableAction: vi.fn(),
  turnOffCodeAction: vi.fn(),
  createAreaAction: vi.fn(),
  renameAreaAction: vi.fn(),
  setAreaHiddenAction: vi.fn(),
  moveAreaAction: vi.fn(),
  deleteAreaAction: vi.fn(),
  createTableAction: vi.fn(),
  setTableNumberAction: vi.fn(),
  setTableHiddenAction: vi.fn(),
  moveTableAction: vi.fn(),
  deleteTableAction: vi.fn(),
  setMenuRouteAction: vi.fn(),
  revealCodesAction: vi.fn().mockResolvedValue({ ok: true, codes: [] }),
}))
vi.mock('@/server/tables/tag-actions', () => ({
  setTableTagAction: vi.fn(),
  linkTableAction: vi.fn(),
  removeGoneTablesAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const ROOF = { id: 'br_0000000000000000000001', name: 'Roof bar' }
const GARDEN = { id: 'br_0000000000000000000002', name: 'Garden bar' }
const id = (n: number) => `tb_${String(n).padStart(22, '0')}`
const G5 = id(1)
const U10 = id(2)
const U5B = id(3)
const U5A = id(4)
const P1 = id(5)
const U2 = id(6)
const G7 = id(7)
const NOBAR = id(8)
const OK = { ok: true, queued: true } as const
const SIGN_IN = 'owner@club.test'

const table = (tableId: string, number: string, over: Partial<TableRowView> = {}): TableRowView =>
  row({
    id: tableId,
    number,
    shownAs: number,
    tag: 'not_assigned',
    bar: ROOF,
    menu: null,
    ...over,
  })

/** Two bars, listed in the order the POS gave them (not sorted): the sort is the screen's. */
function managerView(over: Partial<TablesView> = {}, gone: string[] = []): TablesView {
  const rows = [
    table(U10, '10'),
    table(G5, '5', { tag: 'guest', hasCode: true }),
    table(U5B, '5б'),
    table(U5A, '5а', { isNew: true }),
    table(P1, 'P1', { tag: 'payment', isPaymentTable: true, isPublic: false }),
    table(U2, '2', { bar: GARDEN }),
    table(G7, '7', { tag: 'guest', bar: GARDEN }),
    table(NOBAR, 'X', { bar: null }),
  ]
  return {
    ...view({ canManage: true }),
    halls: [hall({ id: 'ar_0000000000000000000001', name: 'Main hall', tables: rows })],
    tags: { canTag: true, email: SIGN_IN, goneIds: gone },
    total: rows.length,
    guestTotal: 2,
    coded: 1,
    ...over,
  }
}

const barOf = (key: string) => {
  const found = screen
    .getAllByTestId('bar-section')
    .find((element) => element.getAttribute('data-bar') === key)
  if (!found) throw new Error(`no bar ${key}`)
  return found
}
const rowOf = (tableId: string) => {
  const found = screen
    .getAllByTestId('pos-row')
    .find((element) => element.getAttribute('data-table-id') === tableId)
  if (!found) throw new Error(`no row ${tableId}`)
  return found
}
const cardOf = (tableId: string) => {
  const found = screen
    .getAllByTestId('table-card')
    .find((element) => element.getAttribute('data-table-id') === tableId)
  if (!found) throw new Error(`no card ${tableId}`)
  return found
}
const names = (scope: HTMLElement) =>
  within(scope)
    .getAllByTestId('pos-row-name')
    .map((element) => element.textContent)

beforeEach(() => {
  for (const action of [setTableTagAction, linkTableAction, removeGoneTablesAction]) {
    vi.mocked(action).mockReset()
    vi.mocked(action).mockResolvedValue(OK)
  }
  for (const method of [toast.success, toast.error, toast.warning, toast.message]) {
    vi.mocked(method).mockReset()
  }
})

/** Draws the screen and opens the folded tables and the Not assigned groups, as taps would. */
function renderGroups(
  ui: Parameters<typeof renderOpen>[0],
  options?: Parameters<typeof renderOpen>[1],
) {
  const result = renderOpen(ui, options)
  for (const group of screen.queryAllByTestId('group-not-assigned')) {
    const trigger = within(group).getByTestId('group-trigger')
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
  }
  return result
}

describe('the list: bars, areas, order', () => {
  it('groups the tables by bar, named bars in order and the tables with no bar last', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    expect(screen.getAllByTestId('bar-name').map((e) => e.textContent)).toEqual([
      'Garden bar',
      'Roof bar',
      'No bar',
    ])
    // The other bar's tables are in its own section (its Not assigned group is closed: it has a Guest table).
    expect(within(barOf(GARDEN.id)).getByText('Not assigned tables (1)')).toBeTruthy()
    expect(within(barOf(ROOF.id)).getByText('Not assigned tables (3)')).toBeTruthy()
  })

  it('sorts a bar’s tables naturally: 5, 5а and 5б sit together and 10 comes after 9', () => {
    const rows = ['10', '5б', '9', '5', '5а', '1'].map((number, index) =>
      table(id(100 + index), number),
    )
    const [bar] = groupByBar([hall({ id: 'ar_1', name: 'Hall', tables: rows })])
    expect(bar?.entries.map((entry) => entry.row.number)).toEqual(['1', '5', '5а', '5б', '9', '10'])
  })

  it('lists a bar’s tables by area, in the areas’ order, then naturally', () => {
    const terrace = hall({ id: 'ar_2', name: 'Terrace', tables: [table(id(1), '1')] })
    const main = hall({ id: 'ar_1', name: 'Main', tables: [table(id(2), '20'), table(id(3), '3')] })
    const [bar] = groupByBar([main, terrace])
    expect(bar?.entries.map((entry) => entry.row.number)).toEqual(['3', '20', '1'])
  })

  it('puts the Guest tables first, with the Not assigned and Payment tables in groups with their counts', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    const roof = barOf(ROOF.id)
    const guest = within(roof).getByTestId('guest-group')
    const unassigned = within(roof).getByTestId('group-not-assigned')
    expect(
      guest.compareDocumentPosition(unassigned) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(within(guest).getByText('Guest tables (1)')).toBeTruthy()
    expect(within(unassigned).getByTestId('group-trigger').textContent).toBe(
      'Not assigned tables (3)',
    )
    expect(
      within(within(roof).getByTestId('group-payment')).getByTestId('group-trigger').textContent,
    ).toBe('Payment tables (1)')
    expect(names(roof)).toEqual(['5а', '5б', '10'])
  })

  it('says a bar has no Guest table yet, and lists its Not assigned tables once opened', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    const noBar = barOf('')
    expect(within(noBar).getByTestId('no-guest-here').textContent).toBe(
      'No Guest table here yet. Tag one below.',
    )
    expect(within(noBar).getByTestId('pos-row')).toBeTruthy()
  })

  it('names the POS and the tags in the header, and counts only Guest tables', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    expect(screen.getByTestId('tables-summary').textContent).toBe('2 tables, 1 with a code')
    expect(screen.getByText(/Tag each table barsy lists/)).toBeTruthy()
    expect(screen.queryByTestId('create-all')).toBeNull()
    expect(screen.queryByTestId('area-index')).toBeNull()
  })
})

describe('each row state', () => {
  it('Not assigned: the table, the area, no code, the three-way control with none of the others set', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    const line = rowOf(U10)
    expect(within(line).getByTestId('pos-row-name').textContent).toBe('10')
    expect(within(line).getByTestId('code-status').textContent).toBe('No code')
    expect(within(line).getByTestId('tag-not_assigned').getAttribute('aria-pressed')).toBe('true')
    expect(within(line).getByTestId('tag-guest').getAttribute('aria-pressed')).toBe('false')
    expect(within(line).getByTestId('tag-payment').getAttribute('aria-pressed')).toBe('false')
    expect(within(line).queryByTestId('new-badge')).toBeNull()
    expect(within(line).getByRole('group', { name: 'Tag for Table 10' })).toBeTruthy()
  })

  it('New: a badge on a table read for the first time, and only there', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    expect(within(rowOf(U5A)).getByTestId('new-badge').textContent).toBe('New')
    expect(screen.getAllByTestId('new-badge')).toHaveLength(1)
  })

  it('Guest: the card with its code and no badge, the tag control and Change', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    const card = cardOf(G5)
    expect(within(card).queryByTestId('code-status')).toBeNull()
    expect(within(card).getByTestId('tag-guest').getAttribute('aria-pressed')).toBe('true')
    expect(within(card).getByTestId('change-table').textContent).toBe('Change')
  })

  it('Payment: a compact row with no code and no menu, in its own group', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(
      within(within(barOf(ROOF.id)).getByTestId('group-payment')).getByTestId('group-trigger'),
    )
    const line = rowOf(P1)
    expect(within(line).getByTestId('tag-payment').getAttribute('aria-pressed')).toBe('true')
    expect(within(line).getByTestId('code-status').textContent).toBe('No code')
    expect(within(line).queryByTestId('route-picker')).toBeNull()
  })

  it('reads as text, with no control, for a person who may not tag', () => {
    const base = managerView()
    renderGroups(
      <TablesPanel view={{ ...base, tags: base.tags && { ...base.tags, canTag: false } }} />,
    )
    expect(screen.queryByTestId('tag-control')).toBeNull()
    expect(screen.queryByTestId('tick-all')).toBeNull()
    expect(screen.queryByTestId('change-table')).toBeNull()
    expect(within(rowOf(U10)).getByTestId('tag-badge').textContent).toBe('Not assigned')
  })

  it('reads in Bulgarian', () => {
    renderGroups(<TablesPanel view={managerView()} />, { locale: 'bg' })
    const line = rowOf(U5A)
    expect(within(line).getByTestId('new-badge').textContent).toBe('Нова')
    expect(within(line).getByTestId('tag-not_assigned').textContent).toBe('Неразпределена')
    expect(within(line).getByTestId('tag-guest').textContent).toBe('За гости')
    expect(within(line).getByTestId('tag-payment').textContent).toBe('За плащане')
    expect(within(barOf(ROOF.id)).getByTestId('guest-group').textContent).toContain(
      'Маси за гости (1)',
    )
  })
})

describe('tagging', () => {
  it('tags a Not assigned table Guest in one tap, and says so', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U5B)).getByTestId('tag-guest'))
    await waitFor(() =>
      expect(setTableTagAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: U5B,
        tag: 'guest',
      }),
    )
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Table 5б is tagged Guest.', expect.anything()),
    )
  })

  it('tags a Not assigned table Payment with no question: it has no code to lose', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U10)).getByTestId('tag-payment'))
    await waitFor(() =>
      expect(setTableTagAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: U10,
        tag: 'payment',
      }),
    )
    expect(screen.queryByTestId('confirm-leave-guest')).toBeNull()
  })

  it('asks before taking a Guest table out of Guest: the printed code stops working', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(cardOf(G5)).getByTestId('tag-not_assigned'))
    const dialog = screen.getByTestId('confirm-leave-guest')
    expect(within(dialog).getByText('The printed code on Table 5 will stop working.')).toBeTruthy()
    expect(setTableTagAction).not.toHaveBeenCalled()
    // Cancel leaves it as it was.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(setTableTagAction).not.toHaveBeenCalled()
    await user.click(within(cardOf(G5)).getByTestId('tag-payment'))
    await user.click(
      within(screen.getByTestId('confirm-leave-guest')).getByRole('button', {
        name: 'Take it out of Guest',
      }),
    )
    await waitFor(() =>
      expect(setTableTagAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: G5,
        tag: 'payment',
      }),
    )
  })

  it('says why a Guest table open for phones was not changed', async () => {
    vi.mocked(setTableTagAction).mockResolvedValue({ ok: false, error: 'table_open' })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(cardOf(G5)).getByTestId('tag-not_assigned'))
    await user.click(
      within(screen.getByTestId('confirm-leave-guest')).getByRole('button', {
        name: 'Take it out of Guest',
      }),
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Table 5 is open for phones. Close it first.',
        expect.anything(),
      ),
    )
  })

  it('says why a Payment table a payment holds was not changed', async () => {
    vi.mocked(setTableTagAction).mockResolvedValue({ ok: false, error: 'payment_table_busy' })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(
      within(within(barOf(ROOF.id)).getByTestId('group-payment')).getByTestId('group-trigger'),
    )
    await user.click(within(rowOf(P1)).getByTestId('tag-not_assigned'))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A payment is going through table P1 right now. Try again in a few minutes.',
        expect.anything(),
      ),
    )
  })
})

describe('Tick all', () => {
  it('ticks every Not assigned table of one bar, and no other', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(barOf(ROOF.id)).getByTestId('tick-all'))
    expect(within(barOf(ROOF.id)).getByTestId('ticked-bar').textContent).toContain(
      '3 tables ticked',
    )
    expect(within(barOf(GARDEN.id)).queryByTestId('ticked-bar')).toBeNull()
    for (const box of within(barOf(ROOF.id)).getAllByTestId('tick-row')) {
      expect(box.getAttribute('aria-checked')).toBe('true')
    }
  })

  it('tags the ticked tables, one after the other, and says how many', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(barOf(ROOF.id)).getByTestId('tick-all'))
    await user.click(within(barOf(ROOF.id)).getByTestId('tag-ticked-guest'))
    await waitFor(() => expect(setTableTagAction).toHaveBeenCalledTimes(3))
    expect(vi.mocked(setTableTagAction).mock.calls.map(([call]) => call)).toEqual(
      [U5A, U5B, U10].map((tableId) => ({ venueId: VENUE_ID, tableId, tag: 'guest' })),
    )
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('3 tables are tagged Guest.', expect.anything()),
    )
    // The ticks are cleared.
    expect(within(barOf(ROOF.id)).queryByTestId('ticked-bar')).toBeNull()
  })

  it('names the ticked bar for a screen reader: the count, then the lead-in to the buttons', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(barOf(ROOF.id)).getByTestId('tick-all'))
    expect(
      within(barOf(ROOF.id)).getByRole('group', {
        name: '3 tables ticked Tag the ticked tables as',
      }),
    ).toBeTruthy()
  })

  it('ticks one table, and clears the ticks again', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U10)).getByTestId('tick-row'))
    expect(within(barOf(ROOF.id)).getByTestId('ticked-bar').textContent).toContain('1 table ticked')
    await user.click(within(barOf(ROOF.id)).getByTestId('untick'))
    expect(within(barOf(ROOF.id)).queryByTestId('ticked-bar')).toBeNull()
  })

  it('stops at the first refusal and says it', async () => {
    vi.mocked(setTableTagAction).mockResolvedValueOnce(OK).mockResolvedValueOnce({
      ok: false,
      error: 'permission_denied',
    })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(barOf(ROOF.id)).getByTestId('tick-all'))
    await user.click(within(barOf(ROOF.id)).getByTestId('tag-ticked-payment'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(setTableTagAction).toHaveBeenCalledTimes(2)
  })
})

describe('the New badge', () => {
  it('goes at the first button pressed on the row, whichever button, and is sent once', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    // The row's tick box is a button of the row.
    await user.click(within(rowOf(U5A)).getByTestId('tick-row'))
    await waitFor(() =>
      expect(setTableTagAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: U5A,
        tag: 'not_assigned',
      }),
    )
    await user.click(within(rowOf(U5A)).getByTestId('tick-row'))
    expect(setTableTagAction).toHaveBeenCalledTimes(1)
    // Clearing it is silent.
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('goes when the tag already set is pressed again', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U5A)).getByTestId('tag-not_assigned'))
    await waitFor(() =>
      expect(setTableTagAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: U5A,
        tag: 'not_assigned',
      }),
    )
  })

  it('is not cleared a second time, with the old tag, when another tag is chosen on that row', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U5A)).getByTestId('tag-guest'))
    await waitFor(() => expect(setTableTagAction).toHaveBeenCalledTimes(1))
    expect(setTableTagAction).toHaveBeenCalledWith({
      venueId: VENUE_ID,
      tableId: U5A,
      tag: 'guest',
    })
  })

  it('sends nothing for a row that is not New', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U10)).getByTestId('tick-row'))
    await user.click(within(rowOf(U10)).getByTestId('tag-not_assigned'))
    expect(setTableTagAction).not.toHaveBeenCalled()
  })
})

describe('Change', () => {
  it('lists the Not assigned tables of the same bar first, then the others; never Guest, Payment or gone', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(cardOf(G5)).getByTestId('change-table'))
    const dialog = screen.getByTestId('change-dialog')
    const same = within(within(dialog).getByTestId('change-same-bar'))
    expect(same.getByText('Not assigned tables of Roof bar')).toBeTruthy()
    expect(same.getAllByTestId('change-option').map((o) => o.firstChild?.textContent)).toEqual([
      '5а',
      '5б',
      '10',
    ])
    const others = within(within(dialog).getByTestId('change-other-bars'))
    expect(others.getAllByTestId('change-option').map((o) => o.firstChild?.textContent)).toEqual([
      '2',
      'X',
    ])
    // The Guest table 7 and the Payment table P1 are not offered.
    expect(within(dialog).queryByText('7')).toBeNull()
    expect(within(dialog).queryByText('P1')).toBeNull()
    expect(within(dialog).getByText('Table 5: choose another barsy table')).toBeTruthy()
  })

  it('links the Guest table to the chosen one, and says its code stays', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(cardOf(G5)).getByTestId('change-table'))
    await user.click(within(screen.getByTestId('change-dialog')).getByText('5б'))
    await waitFor(() =>
      expect(linkTableAction).toHaveBeenCalledWith({
        venueId: VENUE_ID,
        tableId: G5,
        toTableId: U5B,
      }),
    )
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Table 5 now stands for Table 5б. Its table code is the same.',
        expect.anything(),
      ),
    )
    expect(screen.queryByTestId('change-dialog')).toBeNull()
  })

  it.each([
    ['table_tagged', 'Table 5 is tagged already. Choose a Not assigned table.'],
    ['table_vanished', 'That table is gone from barsy. Choose another one.'],
    ['not_guest', 'Only a Guest table can change its barsy table.'],
    ['table_open', 'Table 5 is open for phones. Close it first.'],
  ])('says the refusal %s in words', async (error, words) => {
    vi.mocked(linkTableAction).mockResolvedValue({ ok: false, error })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(cardOf(G5)).getByTestId('change-table'))
    await user.click(within(screen.getByTestId('change-dialog')).getByText('5б'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(words, expect.anything()))
  })

  it('has nothing to choose when no Not assigned table is left', () => {
    const rows = [table(G5, '5', { tag: 'guest' }), table(G7, '7', { tag: 'guest' })]
    const candidates = changeCandidates(rows[0] as TableRowView, [
      ...rows.map((r) => ({ row: r, hall: hall({ id: 'ar_1', name: 'H' }), hallIndex: 0 })),
    ])
    expect(candidates).toEqual({ sameBar: [], otherBars: [] })
  })
})

describe('the tables gone from the POS', () => {
  const GONE = [id(51), id(52), id(53)]

  it('says how many are gone, never lists them, and offers Remove now', () => {
    renderGroups(<TablesPanel view={managerView({}, GONE)} />)
    const line = screen.getByTestId('gone-line')
    expect(line.textContent).toContain(
      '3 tables are gone from barsy. Restro keeps them for at least 7 days in case they come back.',
    )
    expect(within(line).getByRole('button', { name: 'Remove now: the 3 tables gone from barsy' }))
    for (const gone of GONE) {
      expect(document.querySelector(`[data-table-id="${gone}"]`)).toBeNull()
    }
  })

  it('says it in the singular for one', () => {
    renderGroups(<TablesPanel view={managerView({}, [id(51)])} />)
    expect(screen.getByTestId('gone-line').textContent).toContain(
      '1 table is gone from barsy. Restro keeps it for at least 7 days in case it comes back.',
    )
  })

  it('has no line while no table is gone', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    expect(screen.queryByTestId('gone-line')).toBeNull()
  })

  it('asks first, then sends the ids the screen counted and no others', async () => {
    vi.mocked(removeGoneTablesAction).mockResolvedValue({ ...OK, archived: 3, left: 0 })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView({}, GONE)} />)
    await user.click(screen.getByTestId('remove-gone'))
    const dialog = screen.getByTestId('confirm-remove-gone')
    expect(
      within(dialog).getByText('Any printed codes on these tables will stop working.'),
    ).toBeTruthy()
    expect(removeGoneTablesAction).not.toHaveBeenCalled()
    await user.click(within(dialog).getByRole('button', { name: 'Remove now' }))
    await waitFor(() =>
      expect(removeGoneTablesAction).toHaveBeenCalledWith({ venueId: VENUE_ID, tableIds: GONE }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 tables removed.'))
  })

  it('says only that the tables left out stay, when none was removed', async () => {
    vi.mocked(removeGoneTablesAction).mockResolvedValue({ ...OK, archived: 0, left: 3 })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView({}, GONE)} />)
    await user.click(screen.getByTestId('remove-gone'))
    await user.click(
      within(screen.getByTestId('confirm-remove-gone')).getByRole('button', { name: 'Remove now' }),
    )
    await waitFor(() => expect(toast.message).toHaveBeenCalled())
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('says the tables left out stay until they are free', async () => {
    vi.mocked(removeGoneTablesAction).mockResolvedValue({ ...OK, archived: 1, left: 2 })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView({}, GONE)} />)
    await user.click(screen.getByTestId('remove-gone'))
    await user.click(
      within(screen.getByTestId('confirm-remove-gone')).getByRole('button', { name: 'Remove now' }),
    )
    await waitFor(() =>
      expect(toast.message).toHaveBeenCalledWith(
        '2 tables are open for phones or a payment is still using them, so they are removed once that ends.',
      ),
    )
  })

  it('leaves Remove now to a person who may tag, and still says the tables are gone', () => {
    const base = managerView({}, GONE)
    renderGroups(
      <TablesPanel view={{ ...base, tags: base.tags && { ...base.tags, canTag: false } }} />,
    )
    expect(screen.getByTestId('gone-line')).toBeTruthy()
    expect(screen.queryByTestId('remove-gone')).toBeNull()
  })

  it('reads in Bulgarian', () => {
    renderGroups(<TablesPanel view={managerView({}, GONE)} />, { locale: 'bg' })
    expect(screen.getByTestId('gone-line').textContent).toContain('3 маси изчезнаха от barsy.')
  })
})

describe('the areas', () => {
  it('keeps each area’s own settings below the list, with no table cards of their own', () => {
    renderGroups(<TablesPanel view={managerView()} />)
    const areas = screen.getByTestId('areas-section')
    expect(within(areas).getByText('Areas')).toBeTruthy()
    expect(within(areas).getAllByTestId('hall')).toHaveLength(1)
    expect(within(areas).queryByTestId('table-card')).toBeNull()
  })
})

describe('nothing opens by itself (#1172)', () => {
  it('starts with the Guest cards and every group folded, also where a bar has no Guest table', () => {
    renderClosed(<TablesPanel view={managerView()} />)
    expect(screen.queryAllByTestId('table-card')).toHaveLength(0)
    expect(screen.queryAllByTestId('pos-row')).toHaveLength(0)
    for (const toggle of screen.getAllByTestId('fold-toggle')) {
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
    }
    for (const trigger of screen.getAllByTestId('group-trigger')) {
      expect(trigger.getAttribute('aria-expanded')).toBe('false')
    }
  })

  it('marks a closed group that holds a New table, and drops the mark once it is open', async () => {
    const user = userEvent.setup({ delay: null })
    renderClosed(<TablesPanel view={managerView()} />)
    const trigger = within(within(barOf(ROOF.id)).getByTestId('group-not-assigned')).getByTestId(
      'group-trigger',
    )
    expect(within(trigger).getByTestId('group-new-badge').textContent).toBe('New')
    await user.click(trigger)
    expect(within(trigger).queryByTestId('group-new-badge')).toBeNull()
    expect(screen.getAllByTestId('new-badge')).toHaveLength(1)
  })

  it('marks no group that holds no New table', () => {
    renderClosed(<TablesPanel view={managerView()} />)
    const garden = within(barOf(GARDEN.id)).getByTestId('group-not-assigned')
    expect(within(garden).queryByTestId('group-new-badge')).toBeNull()
  })
})

describe('where a table went, when its area is folded (#1172)', () => {
  const say = (locale: 'bg' | 'en') =>
    createTranslator({ locale, messages: MESSAGES[locale], namespace: 'tables.manager' })
  /** Two areas: Main hall holds the Guest table and two Not assigned ones, Terrace has no Guest table. */
  const twoAreas = () => {
    const base = managerView()
    const rows = base.halls[0]?.tables ?? []
    const byId = (...ids: string[]) => rows.filter((r) => ids.includes(r.id))
    return {
      ...base,
      halls: [
        hall({ id: 'ar_0000000000000000000001', name: 'Main hall', tables: byId(U10, G5) }),
        hall({ id: 'ar_0000000000000000000002', name: 'Terrace', tables: byId(U5A, U5B) }),
        hall({
          id: 'ar_0000000000000000000003',
          name: 'Rest',
          tables: rows.filter((r) => ![U10, G5, U5A, U5B].includes(r.id)),
        }),
      ],
    }
  }
  /** Opens the Not assigned groups only: the Guest cards stay folded, as on first sight. */
  const openNotAssigned = () => {
    for (const group of screen.queryAllByTestId('group-not-assigned')) {
      fireEvent.click(within(group).getByTestId('group-trigger'))
    }
  }
  /** What the screen said when it succeeded: one toast per tap. */
  const said = () => vi.mocked(toast.success).mock.calls.map(([text]) => text)

  it.each(['en', 'bg'] as const)('names the table and its closed area, in %s', async (locale) => {
    const user = userEvent.setup({ delay: null })
    renderClosed(<TablesPanel view={managerView()} />, { locale })
    openNotAssigned()
    await user.click(within(rowOf(U5B)).getByTestId('tag-guest'))
    await waitFor(() =>
      expect(said()).toEqual([
        say(locale)('nowIn', {
          table: say(locale)('tableName', { name: '5б' }),
          area: 'Main hall',
        }),
      ]),
    )
  })

  it('keeps the tagged sentence when the area is open: its card is in sight', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    const guestArea = within(barOf(ROOF.id)).getByTestId('guest-group')
    expect(within(guestArea).getByTestId('fold-toggle').getAttribute('aria-expanded')).toBe('true')
    await user.click(within(rowOf(U5B)).getByTestId('tag-guest'))
    await waitFor(() => expect(setTableTagAction).toHaveBeenCalled())
    await waitFor(() => expect(said()).toEqual(['Table 5б is tagged Guest.']))
  })

  it('says nothing when the tag is refused', async () => {
    vi.mocked(setTableTagAction).mockResolvedValue({ ok: false, error: 'table_open' })
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={twoAreas()} />)
    await user.click(within(rowOf(U5B)).getByTestId('tag-guest'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(said()).toEqual([])
  })

  it.each(['en', 'bg'] as const)(
    'counts several tables that go to one closed area, in %s',
    async (locale) => {
      const user = userEvent.setup({ delay: null })
      renderGroups(<TablesPanel view={twoAreas()} />, { locale })
      await user.click(within(rowOf(U5A)).getByTestId('tick-row'))
      await user.click(within(rowOf(U5B)).getByTestId('tick-row'))
      await user.click(screen.getByTestId('tag-ticked-guest'))
      await waitFor(() =>
        expect(said()).toEqual([say(locale)('nowInMany', { count: 2, area: 'Terrace' })]),
      )
    },
  )

  it.each(['en', 'bg'] as const)(
    'counts tables that go to several areas, naming none, in %s',
    async (locale) => {
      const user = userEvent.setup({ delay: null })
      renderGroups(<TablesPanel view={twoAreas()} />, { locale })
      await user.click(within(rowOf(U10)).getByTestId('tick-row'))
      await user.click(within(rowOf(U5B)).getByTestId('tick-row'))
      await user.click(screen.getByTestId('tag-ticked-guest'))
      await waitFor(() => expect(said()).toEqual([say(locale)('nowInTheirAreas', { count: 2 })]))
    },
  )

  it('keeps the tagged sentence for a batch whose areas are all open', async () => {
    const user = userEvent.setup({ delay: null })
    renderGroups(<TablesPanel view={managerView()} />)
    await user.click(within(rowOf(U5A)).getByTestId('tick-row'))
    await user.click(within(rowOf(U5B)).getByTestId('tick-row'))
    await user.click(screen.getByTestId('tag-ticked-guest'))
    await waitFor(() => expect(said()).toEqual(['2 tables are tagged Guest.']))
  })
})
