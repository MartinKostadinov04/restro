// @vitest-environment jsdom
// The sent-order sheet says which POS bill the order joined, as staff know it there (RR-56), and
// nothing until it has joined one; and it offers the sold-out tap on each of its lines (D147,
// #437), which only somebody who may mark sees. When the server answers without the order, it
// says that (#1254).
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { Frame, SentDetailView } from '@/server/tonight/night-view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { RunProvider } from './run'
import { SentOrderSheet } from './sent-sheet'
import { soldOutLineState } from './sold-out-line'

const sentOrderDetailAction = vi.hoisted(() => vi.fn())
const markSoldOutAction = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/night-actions', () => ({ sentOrderDetailAction }))
vi.mock('@/server/tonight/actions', () => ({ markSoldOutAction }))

const frame = {
  venueId: 'vn_0123456789ABCDEFGHIJKL',
  source: 'Mistral',
  currency: 'EUR',
  device: false,
  can: canOf(['menu.item_sold_out']),
} as unknown as Frame

const detail = (onBill: boolean): SentDetailView => ({
  row: {
    id: 'so_1',
    reference: 'K7Q',
    tableId: 'tb_1',
    table: '7',
    numbered: true,
    itemCount: 2,
    totalMinor: 1200,
    state: 'added',
    reason: null,
    time: '22:10',
    landedAt: null,
    answer: null,
  },
  lines: [],
  onBill,
  steps: [],
})

async function open(onBill: boolean) {
  sentOrderDetailAction.mockResolvedValue({ ok: true, detail: detail(onBill) })
  renderWithIntl(
    <RunProvider>
      <SentOrderSheet frame={frame} sentOrderId="so_1" onClose={vi.fn()} onChanged={vi.fn()} />
    </RunProvider>,
  )
  await screen.findByTestId('sent-sheet-body')
}

describe('the bill on the sent-order sheet', () => {
  it('names the bill by its table and the connection, never a POS reference', async () => {
    await open(true)
    expect(screen.getByTestId('sent-bill').textContent).toBe('On the bill of Table 7 in Mistral')
  })

  it('says nothing before the order has joined a bill', async () => {
    await open(false)
    expect(screen.queryByTestId('sent-bill')).toBeNull()
  })
})

describe('a sheet whose read never got an answer (RR-O32)', () => {
  it('says so and reads again on the button, instead of loading for ever', async () => {
    sentOrderDetailAction.mockRejectedValueOnce(new Error('no connection'))
    sentOrderDetailAction.mockResolvedValueOnce({ ok: true, detail: detail(true) })
    renderWithIntl(
      <RunProvider>
        <SentOrderSheet frame={frame} sentOrderId="so_1" onClose={vi.fn()} onChanged={vi.fn()} />
      </RunProvider>,
    )
    const line = await screen.findByTestId('read-failed')
    expect(line.textContent).toContain('Check the connection')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.getByTestId('sent-bill')).toBeTruthy())
  })
})

describe('a sheet the server answers and does not give (#1254)', () => {
  function expectNotGiven() {
    const sheet = screen.getByTestId('sent-sheet')
    const title = within(sheet).getByRole('heading', { name: "This can't be opened" })
    // The order number's font is for the number, not for words.
    expect(title.className).not.toContain('font-mono')
    expect(within(sheet).getByRole('alert').textContent).toBe(
      "It's no longer here, or this account has no access to it. Ask someone who can see it.",
    )
    expect(sheet.getAttribute('aria-busy')).toBe('false')
    // Trying again would not help: Close is the way out.
    expect(within(sheet).queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(within(sheet).queryByTestId('read-failed')).toBeNull()
    expect(within(sheet).queryByTestId('sent-sheet-body')).toBeNull()
  }

  it.each([
    ['the role may not open it', { ok: false }],
    ['it is not there', { ok: true, detail: null }],
  ])('says so, with Close and nothing to try again: %s', async (_why, given) => {
    sentOrderDetailAction.mockResolvedValue(given)
    const onClose = vi.fn()
    renderWithIntl(
      <RunProvider>
        <SentOrderSheet frame={frame} sentOrderId="so_1" onClose={onClose} onChanged={vi.fn()} />
      </RunProvider>,
    )
    // While the read is on its way the sheet is loading, and busy.
    expect(screen.getByRole('heading', { name: 'Loading…' })).toBeTruthy()
    expect(screen.getByTestId('sent-sheet').getAttribute('aria-busy')).toBe('true')
    await screen.findByRole('alert')
    expectNotGiven()
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[0] as HTMLElement)
    expect(onClose).toHaveBeenCalled()
  })

  it('says so too when the order it was showing is not given again after a tap', async () => {
    markSoldOutAction.mockResolvedValue({ ok: true, details: {} })
    await openWithLine(false)
    expect(screen.getByRole('heading', { name: 'Sent order K7Q' }).className).toContain('font-mono')
    sentOrderDetailAction.mockResolvedValue({ ok: false })
    await userEvent.click(screen.getByTestId('sold-out-mark'))
    await screen.findByRole('alert')
    expectNotGiven()
    // Nothing of the order stays behind the words, its place and time included.
    expect(screen.getByTestId('sent-sheet').textContent).not.toContain('Table 7')
  })
})

describe('a sheet whose read broke at the server (#1254)', () => {
  const broke = { ok: false, error: 'failed' }

  it('says it could not load, not that it is gone, and is busy only while it reads', async () => {
    sentOrderDetailAction.mockResolvedValueOnce(broke)
    renderWithIntl(
      <RunProvider>
        <SentOrderSheet frame={frame} sentOrderId="so_1" onClose={vi.fn()} onChanged={vi.fn()} />
      </RunProvider>,
    )
    const line = await screen.findByTestId('read-failed')
    const sheet = screen.getByTestId('sent-sheet')
    expect(line.textContent).toContain('Check the connection')
    expect(within(sheet).getByRole('heading', { name: "Couldn't load this" })).toBeTruthy()
    expect(screen.queryByText("This can't be opened")).toBeNull()
    expect(sheet.getAttribute('aria-busy')).toBe('false')

    let give: (answer: unknown) => void = () => {}
    sentOrderDetailAction.mockReturnValueOnce(new Promise((resolve) => (give = resolve)))
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(sheet.getAttribute('aria-busy')).toBe('true')
    give({ ok: true, detail: detail(true) })
    await screen.findByTestId('sent-sheet-body')
    expect(sheet.getAttribute('aria-busy')).toBe('false')
  })

  it('keeps the order it was showing', async () => {
    markSoldOutAction.mockResolvedValue({ ok: true, details: {} })
    await openWithLine(false)
    sentOrderDetailAction.mockClear()
    sentOrderDetailAction.mockResolvedValue(broke)
    await userEvent.click(screen.getByTestId('sold-out-mark'))
    await waitFor(() => expect(sentOrderDetailAction).toHaveBeenCalledTimes(1))
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'Sent order K7Q' })).toBeTruthy()
    expect(screen.getByTestId('sent-sheet-body')).toBeTruthy()
    expect(screen.queryByText("This can't be opened")).toBeNull()
  })
})

const ITEM = 'nd_0123456789ABCDEFGHIJKL'

/** The same sheet with one line on it, for a frame that may or may not mark. */
async function openWithLine(
  soldOut: boolean,
  can = { soldOut: true },
  offSale: 'till' | 'other' | null = null,
) {
  sentOrderDetailAction.mockResolvedValue({
    ok: true,
    detail: {
      ...detail(true),
      lines: [{ itemId: ITEM, qty: 2, name: 'Mojito', options: [], note: null, soldOut, offSale }],
    },
  })
  renderWithIntl(
    <RunProvider>
      <SentOrderSheet
        frame={{ ...frame, can } as unknown as Frame}
        sentOrderId="so_1"
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    </RunProvider>,
  )
  await screen.findByTestId('sent-sheet-body')
}

describe('the sold-out tap on a line of the sheet', () => {
  it('marks the item for the night, naming it in the toast', async () => {
    markSoldOutAction.mockResolvedValue({ ok: true, details: {} })
    await openWithLine(false)
    await userEvent.click(screen.getByTestId('sold-out-mark'))
    await waitFor(() =>
      expect(markSoldOutAction).toHaveBeenCalledWith({
        venueId: frame.venueId,
        itemId: ITEM,
        soldOut: true,
      }),
    )
  })

  it('offers to put a marked item back on sale, and says it is marked', async () => {
    markSoldOutAction.mockResolvedValue({ ok: true, details: {} })
    await openWithLine(true)
    expect(screen.getByTestId('sold-out-state').textContent).toBe('Sold out tonight')
    // #437: the money is not handled, and the screen says so instead of implying it is.
    expect(screen.getByTestId('sold-out-paid').textContent).toBe(
      'A line already paid for is still refunded by hand.',
    )
    await userEvent.click(screen.getByTestId('sold-out-back'))
    await waitFor(() =>
      expect(markSoldOutAction).toHaveBeenCalledWith({
        venueId: frame.venueId,
        itemId: ITEM,
        soldOut: false,
      }),
    )
  })

  it('shows no tap at all to somebody whose role may not mark', async () => {
    await openWithLine(false, { soldOut: false })
    expect(screen.queryByTestId('sold-out-mark')).toBeNull()
    expect(screen.getByText('2 × Mojito')).toBeTruthy()
  })

  it("asks the person's own PIN on a shared device, and writes nothing before it", async () => {
    // RR-83: the mark writes the menu, so the tablet gets nowhere without a PIN — and the PIN is
    // what makes the night's Log name the bartender rather than the device.
    markSoldOutAction.mockResolvedValue({ ok: true, details: {} })
    sentOrderDetailAction.mockResolvedValue({
      ok: true,
      detail: {
        ...detail(true),
        lines: [{ itemId: ITEM, qty: 2, name: 'Mojito', options: [], note: null, soldOut: false }],
      },
    })
    renderWithIntl(
      <RunProvider>
        <SentOrderSheet
          frame={{ ...frame, device: true, can: canOf(['menu.item_sold_out']) } as unknown as Frame}
          sentOrderId="so_1"
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />
      </RunProvider>,
    )
    await screen.findByTestId('sent-sheet-body')
    await userEvent.click(screen.getByTestId('sold-out-mark'))
    expect(await screen.findByTestId('pin-sheet')).toBeTruthy()
    expect(markSoldOutAction).not.toHaveBeenCalled()
    await userEvent.keyboard('1234')
    await waitFor(() =>
      expect(markSoldOutAction).toHaveBeenCalledWith({
        venueId: frame.venueId,
        itemId: ITEM,
        soldOut: true,
        pin: '1234',
      }),
    )
  })
})

describe('a line whose item the menu has off sale (rule 5)', () => {
  it('says so in words and offers no tap', async () => {
    await openWithLine(false, { soldOut: true }, 'till')
    expect(screen.getByTestId('sold-out-off').textContent).toBe('Not on sale in Mistral')
    expect(screen.queryByTestId('sold-out-mark')).toBeNull()
    expect(screen.queryByTestId('sold-out-back')).toBeNull()
  })

  it('shows the off-sale words and no "Back on sale" for an item both marked and off sale', async () => {
    await openWithLine(true, { soldOut: true }, 'till')
    expect(screen.getByTestId('sold-out-off').textContent).toBe('Not on sale in Mistral')
    expect(screen.queryByTestId('sold-out-back')).toBeNull()
    expect(screen.queryByTestId('sold-out-state')).toBeNull()
  })

  it('names no POS for another layer', async () => {
    await openWithLine(false, { soldOut: true }, 'other')
    expect(screen.getByTestId('sold-out-off').textContent).toBe('Not on sale')
  })
})

describe('soldOutLineState', () => {
  it('picks the state, the POS first', () => {
    expect(soldOutLineState(false, null)).toBe('on')
    expect(soldOutLineState(true, null)).toBe('sold')
    expect(soldOutLineState(false, 'till')).toBe('off_till')
    expect(soldOutLineState(true, 'till')).toBe('off_till')
    expect(soldOutLineState(true, 'other')).toBe('off_other')
  })
})
