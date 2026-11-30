// @vitest-environment jsdom

// The table bill (brief SH-06 test 4): the face draws the host's `state.bill` and nothing else.

import { type ServiceState, stringsFor } from '@restro/shell'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { distinctSentOrders, keyed } from './bill'
import {
  billLine,
  billOf,
  billSentOrder,
  drawFace,
  eur,
  fakeHost,
  itemNamed,
  orderingView,
  orderLine,
  orderOf,
  payingOf,
  resetPage,
  tableBillOf,
  tableLine,
  text,
} from './test-kit'

vi.setConfig({ testTimeout: 15_000 })

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.body.style.overflow = ''
})

const view = orderingView()
const A = '11111111-1111-4111-8111-111111111111'

const staff = billSentOrder('s1', 'staff', [
  billLine('w1', 'Still water', 1, 450, 'served'),
  billLine('w2', 'House wine', 2, 1400, 'preparing'),
])
const guest = billSentOrder(
  'g1',
  'guest',
  [billLine('g1-1', 'Hummus', 1, 700, 'received')],
  A,
  '20:15',
)

const openBill = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
  return screen.getByRole('dialog', { name: 'Your table’s bill' })
}

describe('distinctSentOrders', () => {
  it('keeps every sent order of the host, in its order', () => {
    const bill = billOf([staff, guest], 2550)
    expect(distinctSentOrders(bill).map((sentOrder) => sentOrder.id)).toEqual(['s1', 'g1'])
    expect(distinctSentOrders(null)).toEqual([])
  })

  it('draws a guest sent order once when the state echoes it, matched by actionId', () => {
    const echo = billSentOrder(
      'g1-echo',
      'guest',
      [billLine('e1', 'Hummus', 1, 700, 'preparing')],
      A,
    )
    expect(
      distinctSentOrders(billOf([staff, guest, echo], 2550)).map((sentOrder) => sentOrder.id),
    ).toEqual(['s1', 'g1'])
  })

  it('draws a sent order whose id repeats once, and never merges staff sent orders (they have no actionId)', () => {
    const second = billSentOrder('s2', 'staff', [billLine('x', 'Bread', 1, 380)])
    expect(
      distinctSentOrders(billOf([staff, staff, second, { ...second, id: 's3' }], 0)).map(
        (sentOrder) => sentOrder.id,
      ),
    ).toEqual(['s1', 's2', 's3'])
  })

  it('numbers a repeated option text so each has its own key', () => {
    expect(keyed([text('Ice'), text('Ice'), text('Lemon')]).map((entry) => entry.key)).toEqual([
      'Ice#1',
      'Ice#2',
      'Lemon#1',
    ])
  })
})

describe('the bill sheet', () => {
  it("shows the host's sent orders, with who made them, a status for each line, and the host's total", () => {
    // The total is the host's own and is deliberately not the sum of the lines.
    drawFace(fakeHost({ bill: billOf([staff, guest], 9999) }))
    const sheet = openBill()
    const sentOrders = [...sheet.querySelectorAll('.ro-sent-order')]
    expect(sentOrders).toHaveLength(2)
    expect(sentOrders[0]?.textContent).toContain('Order 1 · 19:42')
    expect(sentOrders[0]?.textContent).toContain('From the waiter')
    expect(sentOrders[1]?.textContent).toContain('Order 2 · 20:15')
    expect(sentOrders[1]?.textContent).toContain('From the app')
    expect(sentOrders[0]?.getAttribute('data-source')).toBe('staff')
    expect(sentOrders[1]?.getAttribute('data-source')).toBe('guest')
    expect(within(sheet).getByText('Served')).toBeTruthy()
    expect(within(sheet).getByText('Preparing')).toBeTruthy()
    expect(within(sheet).getByText('Received')).toBeTruthy()
    expect(within(sheet).getByText('2×')).toBeTruthy()
    expect(sheet.querySelector('.ro-sum.is-big')?.textContent).toContain('€99.99')
    // The bill button in the header says the same.
    fireEvent.keyDown(window, { key: 'Escape' })
  })

  it("shows the bill button with the host's total only once the bill has a sent order", () => {
    const host = fakeHost()
    const page = drawFace(host)
    expect(screen.getByRole('button', { name: 'Your table’s bill' }).textContent).toBe('Bill')
    page.update({ bill: billOf([staff], 1850) })
    expect(screen.getByRole('button', { name: 'Your table’s bill' }).textContent).toBe(
      'Bill · €18.50',
    )
    page.update({ bill: billOf([], 0) })
    expect(screen.getByRole('button', { name: 'Your table’s bill' }).textContent).toBe('Bill')
  })

  it('draws a guest sent order once even when the state lists it twice', () => {
    const echo = billSentOrder(
      'g1-echo',
      'guest',
      [billLine('e1', 'Hummus', 1, 700, 'preparing')],
      A,
      '20:16',
    )
    drawFace(fakeHost({ bill: billOf([staff, guest, echo], 2550) }))
    const sheet = openBill()
    expect(sheet.querySelectorAll('.ro-sent-order[data-source="guest"]')).toHaveLength(1)
    expect(within(sheet).getAllByText('Hummus')).toHaveLength(1)
  })

  it('never adds a sent order of its own: a bill that is empty stays empty after the host accepted an order', async () => {
    const host = fakeHost({ order: orderOf([orderLine(itemNamed(orderingView(), 'Hummus'))]) })
    drawFace(host)
    fireEvent.click(screen.getByRole('button', { name: /View bag/ }))
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: /^Send 1 item/ }),
    )
    await waitFor(() => expect(host.of('order.send')).toHaveLength(1))
    await act(async () => host.of('order.send')[0]?.answer())
    // The face opens nothing and draws no sent order: the bill is the host's.
    expect(screen.queryByRole('dialog', { name: 'Your table’s bill' })).toBeNull()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const sheet = await screen.findByRole('dialog', { name: 'Your table’s bill' })
    expect(within(sheet).getByText('Nothing has been ordered yet.')).toBeTruthy()
    expect(sheet.querySelector('.ro-sent-order')).toBeNull()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })

  it("shows a sent order when the host's state gets it, and updates a line when the host changes its status", () => {
    const host = fakeHost({ bill: billOf([staff], 1850) })
    const page = drawFace(host)
    const sheet = openBill()
    expect(sheet.querySelectorAll('.ro-sent-order')).toHaveLength(1)
    page.update({ bill: billOf([staff, guest], 2550) })
    expect(sheet.querySelectorAll('.ro-sent-order')).toHaveLength(2)
    expect(within(sheet).getByText('Received')).toBeTruthy()
    page.update({
      bill: billOf(
        [
          staff,
          billSentOrder('g1', 'guest', [billLine('g1-1', 'Hummus', 1, 700, 'served')], A, '20:15'),
        ],
        2550,
      ),
    })
    expect(within(sheet).queryByText('Received')).toBeNull()
    expect(within(sheet).getAllByText('Served').length).toBe(2)
  })

  it('strikes through a cancelled line and keeps it on the bill with its status', () => {
    const cancelled = billSentOrder('s1', 'staff', [billLine('c1', 'Soup', 1, 600, 'cancelled')])
    drawFace(fakeHost({ bill: billOf([cancelled], 0) }))
    const sheet = openBill()
    expect(within(sheet).getByText('Cancelled')).toBeTruthy()
    expect(sheet.querySelector('li[data-status="cancelled"]')).not.toBeNull()
  })

  it('offers "Pay" with the host\'s total while the table owes, and not when it owes nothing', () => {
    const host = fakeHost({ bill: billOf([staff], 1850) })
    const page = drawFace(host)
    const sheet = openBill()
    const pay = within(sheet).getByRole('button', { name: /^Pay/ })
    expect(pay.textContent).toContain('€18.50')
    page.update({ bill: billOf([staff], 0) })
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })

  it('offers "Pay" only when the venue has pay on', () => {
    const noPay = { ...view, features: { ...view.features, pay: false } }
    drawFace(fakeHost({ bill: billOf([staff], 1850) }), noPay)
    const sheet = openBill()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })

  it('has no Pay and says "Ask your waiter to pay." while paying is off at the venue (#346, D127)', () => {
    const host = fakeHost({ bill: billOf([staff], 1850), paying: payingOf({ state: 'off' }) })
    drawFace(host)
    // Not the pay entry in the header either: neither leads to a Pay screen.
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull()
    const sheet = openBill()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
    expect(within(sheet).getByText('Ask your waiter to pay.')).toBeTruthy()
  })

  it('keeps Pay where paying is on, and says nothing about the waiter', () => {
    drawFace(fakeHost({ bill: billOf([staff], 1850), paying: payingOf({ state: 'on' }) }))
    const sheet = openBill()
    expect(within(sheet).getByRole('button', { name: /^Pay/ })).toBeTruthy()
    expect(within(sheet).queryByText('Ask your waiter to pay.')).toBeNull()
  })

  it('says nothing about paying at a venue with Pay switched off', () => {
    const noPay = { ...view, features: { ...view.features, pay: false } }
    drawFace(fakeHost({ bill: billOf([staff], 1850), paying: payingOf({ state: 'off' }) }), noPay)
    expect(within(openBill()).queryByText('Ask your waiter to pay.')).toBeNull()
  })

  it('draws the bill in Bulgarian, with the words of the language', () => {
    drawFace(fakeHost({ bill: billOf([staff, guest], 2550) }), orderingView('bg_BG'))
    fireEvent.click(screen.getByRole('button', { name: 'Сметката на масата' }))
    const sheet = screen.getByRole('dialog', { name: 'Сметката на масата' })
    expect(sheet.textContent).toContain('От сервитьора')
    expect(sheet.textContent).toContain('От приложението')
    expect(sheet.textContent).toContain('Сервирана')
    expect(sheet.textContent).toContain('Общо за масата')
  })

  it("keeps the host's lines in their language when the text is a fallback", () => {
    const sentOrder = billSentOrder('s1', 'staff', [
      { ...billLine('f1', 'Soupe', 1, 500), name: text('Soupe', 'fr_FR') },
    ])
    drawFace(fakeHost({ bill: billOf([sentOrder], 500) }))
    const sheet = openBill()
    expect(within(sheet).getByText('Soupe').getAttribute('lang')).toBe('fr-FR')
  })

  it('shows the option texts of a line', () => {
    const line = { ...billLine('o1', 'Bowl', 1, 1250), options: [text('Large'), text('Avocado')] }
    drawFace(fakeHost({ bill: billOf([billSentOrder('s1', 'staff', [line])], 1250) }))
    expect(openBill().textContent).toContain('Large · Avocado')
    expect(eur(1250).text).toBe('€12.50')
  })
})

describe("the table's bill as the POS reads it (state.tableBill, D127)", () => {
  const w = stringsFor('en_US').services
  const own = (changes: Partial<ServiceState> = {}) =>
    fakeHost({ tableBill: tableBillOf(), paying: payingOf(), ...changes })

  it('draws the POS’s own lines and amounts, how old the reading is, and what is left to pay', () => {
    drawFace(own())
    const sheet = openBill()
    const lines = [...sheet.querySelectorAll('[data-slot="bill.lines"] li')].map(
      (line) => line.textContent,
    )
    expect(lines).toEqual(['House wine · €12.50', 'Mojito · €10.00'])
    expect(sheet.querySelector('[data-slot="bill.updated"]')?.textContent).toBe(w.paying.updated(4))
    expect(sheet.querySelector('[data-slot="bill.owed"]')?.textContent).toBe(
      `${w.paying.leftToPay}€22.50`,
    )
    expect(within(sheet).queryByText(w.emptyTab)).toBeNull()
  })

  it('says the reading is not up to date when the host’s last reading failed', () => {
    drawFace(own({ tableBill: tableBillOf(undefined, { complete: false, readAgoSeconds: 40 }) }))
    expect(openBill().querySelector('[data-slot="bill.updated"]')?.textContent).toBe(
      w.paying.stale(40),
    )
  })

  it('counts the reading’s age on by the second, and starts again from the host’s next age (lane 3 S7)', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    try {
      const page = drawFace(own())
      const updated = () => document.querySelector('[data-slot="bill.updated"]')?.textContent
      openBill()
      expect(updated()).toBe(w.paying.updated(4))
      act(() => vi.advanceTimersByTime(3_000))
      expect(updated()).toBe(w.paying.updated(7))
      page.update({ tableBill: tableBillOf(undefined, { readAgoSeconds: 1 }) })
      expect(updated()).toBe(w.paying.updated(1))
      act(() => vi.advanceTimersByTime(2_000))
      expect(updated()).toBe(w.paying.updated(3))
    } finally {
      vi.useRealTimers()
    }
  })

  it('greys a line in a payment that is not final with "Being paid"', () => {
    drawFace(
      own({
        tableBill: tableBillOf([
          tableLine(1, 'House wine', 1250, { beingPaid: true }),
          tableLine(2, 'Mojito', 1000),
        ]),
      }),
    )
    const [wine, mojito] = [...openBill().querySelectorAll('[data-slot="bill.lines"] li')]
    expect(wine?.getAttribute('data-being-paid')).toBe('')
    expect(wine?.textContent).toContain(w.paying.beingPaid)
    expect(mojito?.hasAttribute('data-being-paid')).toBe(false)
  })

  it('offers Pay with the amount left, and shows the same amount on the bill button in the bar', () => {
    drawFace(own())
    expect(screen.getByRole('button', { name: 'Your table’s bill' }).textContent).toContain(
      '€22.50',
    )
    const sheet = openBill()
    expect(within(sheet).getByRole('button', { name: /^Pay/ }).textContent).toContain('€22.50')
  })

  it('says the bill is empty when the POS has no line and nothing was paid in the app', () => {
    drawFace(own({ tableBill: tableBillOf([]) }))
    const sheet = openBill()
    expect(within(sheet).getByText(w.paying.emptyBill)).toBeTruthy()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })

  it('says the refund is being sent, then refunded, then to see the bar; nothing for a line with none', () => {
    for (const [refund, words] of [
      ['sending', w.paying.paidRefundSending],
      ['refunded', w.paying.paidRefunded],
      ['failed', w.paying.paidRefundFailed],
    ] as const) {
      drawFace(
        own({
          tableBill: tableBillOf([], {
            owedMinor: 0,
            paidLines: [
              { name: { en_US: 'Jägermeister' }, quantity: '2', amountMinor: 1200, refund },
              { name: { en_US: 'House wine' }, quantity: '1', amountMinor: 1250 },
            ],
          }),
        }),
      )
      const lines = openBill().querySelectorAll('[data-paid-in-app]')
      expect(lines[0]?.textContent).toContain(words)
      expect(lines[1]?.textContent).not.toContain('Not served')
      cleanup()
    }
  })

  it('keeps the lines paid in the app on the bill, greyed, and offers no Pay once everything is paid', () => {
    drawFace(
      own({
        tableBill: tableBillOf([], {
          owedMinor: 0,
          paidLines: [{ name: { en_US: 'House wine' }, quantity: '1', amountMinor: 1250 }],
        }),
      }),
    )
    const sheet = openBill()
    expect(sheet.querySelector('[data-paid-in-app]')?.textContent).toContain('House wine')
    expect(within(sheet).queryByText(w.paying.emptyBill)).toBeNull()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })
})

describe("a waiter's discount on the POS's bill (#293, DA-8)", () => {
  const w = stringsFor('en_US').services
  // The POS sends its own signed amount, so a discount line is negative and a free line is 0. It
  // used to throw in render and the whole menu was replaced by the load-failure notice.
  const discounted = () =>
    fakeHost({
      tableBill: tableBillOf(
        [
          tableLine(1, 'House wine', 1250),
          tableLine(2, 'Discount', -400),
          tableLine(3, 'Tap water', 0, { quantity: '0.5' }),
        ],
        { totalMinor: 850, owedMinor: 850 },
      ),
      paying: payingOf(),
    })

  it('draws the discount as its own minus line, with the decimal quantity and the free line', () => {
    drawFace(discounted())
    const sheet = openBill()
    const lines = [...sheet.querySelectorAll('[data-slot="bill.lines"] li')]
    expect(lines.map((line) => line.textContent)).toEqual([
      'House wine · €12.50',
      'Discount · -€4.00',
      'Tap water ×0.5 · €0.00',
    ])
    // The minus line is marked, so a Style can set it apart from a line that was ordered.
    expect(lines.map((line) => line.hasAttribute('data-discount'))).toEqual([false, true, false])
    expect(sheet.querySelector('[data-slot="bill.owed"]')?.textContent).toBe(
      `${w.paying.leftToPay}€8.50`,
    )
  })

  it('opens Pay with the discount ticked and nothing throws', () => {
    drawFace(discounted())
    const bill = openBill()
    fireEvent.click(within(bill).getByRole('button', { name: /^Pay/ }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    expect(
      [...sheet.querySelectorAll('.ro-lines li')].map((line) => line.textContent?.trim()),
    ).toEqual(['House wine · €12.50', 'Discount · -€4.00', 'Tap water ×0.5 · €0.00'])
    // Opened from the bill's Pay, the whole bill is already ticked (lane 3 S14).
    expect(sheet.querySelector('[data-slot="pay.start"]')?.textContent).toContain('€8.50')
  })

  it('offers no Pay for a ticked set the discount takes to zero or less: ask the waiter', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(
          [tableLine(1, 'House wine', 1000), tableLine(2, 'Discount', -1000)],
          { totalMinor: 0, owedMinor: 0 },
        ),
        paying: payingOf(),
      }),
    )
    const sheet = openBill()
    // Nothing is left to pay, so the bill offers no Pay at all; the pay sheet, reached from the
    // card in the bar, greys Pay with the line that says to ask the waiter.
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
    const pay = screen.getByRole('dialog', { name: 'Pay' })
    fireEvent.click(pay.querySelector('[data-slot="pay.whole"]') as Element)
    expect((pay.querySelector('[data-slot="pay.start"]') as HTMLButtonElement).disabled).toBe(true)
    expect(pay.querySelector('[data-slot="pay.blocked"]')?.textContent).toBe(w.paying.nothingOwed)
  })
})

describe("a linked group's bill, by table (#319, D160 §1)", () => {
  const w = stringsFor('en_US').services
  const wine = tableLine(1, 'House wine', 1250)
  const mojito = tableLine(2, 'Mojito', 1000)
  const beer = tableLine(3, 'Beer', 500)
  const groupOf = (
    second: { complete: boolean } = { complete: true },
  ): Pick<ServiceState, 'tableBill' | 'tableGroup'> => {
    const own = tableBillOf([wine, mojito])
    const other = tableBillOf([beer])
    return {
      tableBill: own,
      tableGroup: {
        complete: second.complete,
        totalMinor: 2750,
        paidMinor: 0,
        owedMinor: 2750,
        tables: [
          {
            label: '4',
            own: false,
            complete: second.complete,
            totalMinor: 500,
            paidMinor: 0,
            owedMinor: 500,
            parts: other.parts,
            paidLines: [],
          },
          {
            label: '7',
            own: true,
            complete: true,
            totalMinor: 2250,
            paidMinor: 0,
            owedMinor: 2250,
            parts: own.parts,
            paidLines: [],
          },
        ],
      },
    }
  }

  it('draws every member table under its own heading, marks this one, and gives one total', () => {
    drawFace(fakeHost({ ...groupOf(), paying: payingOf() }))
    const sheet = openBill()
    expect(sheet.querySelector('[data-slot="bill.group"] h4')?.textContent).toBe(
      w.paying.groupTitle,
    )
    const tables = [...sheet.querySelectorAll('[data-slot="bill.group.table"]')]
    expect(tables.map((table) => table.querySelector('header')?.textContent)).toEqual([
      'Table 4',
      `Table 7${w.paying.yourTable}`,
    ])
    expect(tables[0]?.hasAttribute('data-own')).toBe(false)
    expect(tables[1]?.getAttribute('data-own')).toBe('')
    expect([...(tables[0]?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([
      'Beer · €5.00',
    ])
    expect(sheet.querySelector('[data-slot="bill.group.owed"]')?.textContent).toBe(
      `${w.paying.groupLeftToPay}€27.50`,
    )
    expect(sheet.querySelector('[data-slot="bill.group.not_final"]')).toBeNull()
    expect(sheet.querySelector('[data-slot="bill.owed"]')).toBeNull()
  })

  it('keeps Pay on this table’s own bill where each table pays its own', () => {
    drawFace(fakeHost({ ...groupOf(), paying: payingOf() }))
    const sheet = openBill()
    expect(within(sheet).getByRole('button', { name: /^Pay/ }).textContent).toContain('€22.50')
  })

  it('reads the group’s total on Pay where one payment covers every member table (#542)', () => {
    const { tableBill, tableGroup } = groupOf()
    drawFace(
      fakeHost({
        tableBill,
        tableGroup: tableGroup && { ...tableGroup, paysAcross: true },
        paying: payingOf(),
      }),
    )
    const sheet = openBill()
    expect(within(sheet).getByRole('button', { name: /^Pay/ }).textContent).toContain('€27.50')
  })

  it('marks a table that did not read as updating, keeps its last lines, and says the total is not final', () => {
    drawFace(fakeHost({ ...groupOf({ complete: false }), paying: payingOf() }))
    const sheet = openBill()
    const [other, mine] = [...sheet.querySelectorAll('[data-slot="bill.group.table"]')]
    expect(other?.getAttribute('data-updating')).toBe('')
    expect(other?.querySelector('[data-slot="bill.group.updating"]')?.textContent).toBe(
      w.paying.tableUpdating,
    )
    expect(other?.querySelectorAll('li')).toHaveLength(1)
    expect(mine?.hasAttribute('data-updating')).toBe(false)
    expect(sheet.querySelector('[data-slot="bill.group.not_final"]')?.textContent).toBe(
      w.paying.groupNotFinal,
    )
  })

  it('draws the group’s bill when this table’s own bill is not read yet', () => {
    const { tableGroup } = groupOf({ complete: false })
    const unread = tableGroup && {
      ...tableGroup,
      tables: tableGroup.tables.map((member) =>
        member.own
          ? { ...member, complete: false, totalMinor: 0, owedMinor: 0, parts: [] }
          : member,
      ),
    }
    drawFace(fakeHost({ tableBill: null, tableGroup: unread, paying: payingOf() }))
    const sheet = openBill()
    const [other, mine] = [...sheet.querySelectorAll('[data-slot="bill.group.table"]')]
    expect([...(other?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([
      'Beer · €5.00',
    ])
    expect(mine?.getAttribute('data-updating')).toBe('')
    expect(sheet.querySelector('[data-slot="bill.group.not_final"]')).not.toBeNull()
    expect(sheet.querySelector('[data-slot="bill.owed"]')).toBeNull()
  })

  it('draws the table’s own bill alone where it is in no group', () => {
    drawFace(fakeHost({ tableBill: tableBillOf(), paying: payingOf() }))
    const sheet = openBill()
    expect(sheet.querySelector('[data-slot="bill.group"]')).toBeNull()
    expect(sheet.querySelector('[data-slot="bill.owed"]')).not.toBeNull()
  })
})
