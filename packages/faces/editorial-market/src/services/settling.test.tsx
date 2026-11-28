// @vitest-environment jsdom

// After a confirmed payment the header and the bill agree (#586): the old total is not kept while
// the Paid screen is up. The plain case is one guest paying the whole bill, no share. And a second
// guest whose table is being paid right now is told so (#562). No local success (D72): nothing here
// closes the table or ends the sitting; only a later complete reading changes the total.

import { billTotal, stringsFor } from '@restro/shell'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  drawFace,
  fakeHost,
  payingOf,
  paymentOf,
  resetPage,
  tableBillOf,
  tableLine,
} from './test-kit'

vi.setConfig({ testTimeout: 15_000 })

const W = stringsFor('en_US').services
const BG = stringsFor('bg_BG').services

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

const PAID_AT = '2026-11-20T20:00:00.000Z'
const paidAtMs = Date.parse(PAID_AT)
const captured = paymentOf({ state: 'captured', paidAt: PAID_AT, form: null })
const headerText = () => document.querySelector('[data-slot="menu.bill"]')?.textContent

describe('the header after a confirmed payment (#586)', () => {
  it('says the total before any payment', () => {
    drawFace(fakeHost({ tableBill: tableBillOf(), paying: payingOf() }))
    expect(headerText()).toContain('€22.50')
  })

  it('reads settling, not the old total, until a complete reading newer than the payment is in', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs - 5_000 }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    expect(headerText()).toContain(W.paying.settling)
    expect(headerText()).not.toContain('€22.50')
  })

  it('says the same on the bill: the note in place of "Left to pay", and no Pay', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs - 5_000 }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const sheet = screen.getByRole('dialog', { name: 'Your table’s bill' })
    expect(sheet.querySelector('[data-slot="bill.settling"]')?.textContent).toBe(
      W.paying.settlingNote,
    )
    expect(sheet.querySelector('[data-slot="bill.owed"]')).toBeNull()
    expect(within(sheet).queryByRole('button', { name: /^Pay/ })).toBeNull()
  })

  it('goes back to what the reading says once a complete reading newer than the payment is in', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs + 1_000 }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    expect(headerText()).toContain('€22.50')
  })

  it('keeps settling while the newer reading is not complete', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs + 1_000, complete: false }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    expect(headerText()).toContain(W.paying.settling)
  })

  it('compares on the server’s clock: a phone clock running ahead does not bring the old total back', () => {
    // The phone thinks the reading came 10 s after the payment; the server says it was 5 s before.
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, {
          readAt: paidAtMs + 10_000,
          serverReadAt: paidAtMs - 5_000,
        }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    expect(headerText()).toContain(W.paying.settling)
  })

  it('keeps settling where the server gave no time for the reading (an older server)', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { readAt: paidAtMs + 10_000 }),
        paying: payingOf(),
        payment: captured,
      }),
    )
    expect(headerText()).toContain(W.paying.settling)
  })

  it('says the settling note on a linked group’s bill too, with no amount left to pay', () => {
    const own = tableBillOf(undefined, { serverReadAt: paidAtMs - 5_000 })
    drawFace(
      fakeHost({
        tableBill: own,
        tableGroup: {
          complete: true,
          paysAcross: true,
          totalMinor: 2250,
          paidMinor: 0,
          owedMinor: 2250,
          tables: [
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
        paying: payingOf(),
        payment: captured,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Your table’s bill' }))
    const sheet = screen.getByRole('dialog', { name: 'Your table’s bill' })
    expect(sheet.querySelector('[data-slot="bill.settling"]')?.textContent).toBe(
      W.paying.settlingNote,
    )
    expect(sheet.querySelector('[data-slot="bill.group.owed"]')).toBeNull()
    expect(within(sheet).queryByText(W.paying.leftToPay)).toBeNull()
  })

  it('keeps settling after the receipt is dismissed, from the paid time the phone kept', () => {
    const recent = { amountMinor: 2250, agoSeconds: 3, billPaidAt: paidAtMs }
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs - 5_000 }),
        paying: payingOf({ recent }),
      }),
    )
    expect(headerText()).toContain(W.paying.settling)
    cleanup()
    drawFace(
      fakeHost({
        tableBill: tableBillOf(undefined, { serverReadAt: paidAtMs + 1_000 }),
        paying: payingOf({ recent }),
      }),
    )
    expect(headerText()).toContain('€22.50')
  })

  it('is a plain function of the state: a payment still moving, or none, never settles', () => {
    const table = tableBillOf(undefined, { serverReadAt: paidAtMs - 5_000 })
    const kindOf = (tableBill: typeof table | null, payment: ReturnType<typeof paymentOf> | null) =>
      billTotal({ bill: null, tableBill, payment, paying: null }, 'en_US').kind
    expect(kindOf(table, paymentOf({ state: 'held' }))).toBe('text')
    expect(kindOf(table, null)).toBe('text')
    expect(kindOf(table, captured)).toBe('settling')
    // The table is gone from the reading (its sitting ended): nothing is owed, nothing settles.
    expect(kindOf(null, captured)).toBe('none')
  })
})

describe('a second guest while the bill is being paid (#562)', () => {
  it('says the bill is being paid right now, not "choose a line"', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf([
          tableLine(1, 'Wine', 900, { beingPaid: true }),
          tableLine(2, 'Gin', 700, { beingPaid: true }),
        ]),
        paying: payingOf(),
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    expect(within(sheet).getByText(W.paying.billBeingPaid)).toBeTruthy()
    expect(within(sheet).queryByText(W.paying.nothingPicked)).toBeNull()
  })

  it('has its Bulgarian words, apart from the choose-a-line hint', () => {
    expect(BG.paying.billBeingPaid).toContain('плаща')
    expect(BG.paying.billBeingPaid).not.toBe(BG.paying.nothingPicked)
  })

  it('still asks to choose a line where a line is free', () => {
    drawFace(
      fakeHost({
        tableBill: tableBillOf([
          tableLine(1, 'Wine', 900),
          tableLine(2, 'Gin', 700, { beingPaid: true }),
        ]),
        paying: payingOf(),
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }))
    const sheet = screen.getByRole('dialog', { name: 'Pay' })
    expect(within(sheet).getByText(W.paying.nothingPicked)).toBeTruthy()
  })
})
