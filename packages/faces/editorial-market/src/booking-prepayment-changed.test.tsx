// @vitest-environment jsdom
// A booking's prepayment that changed before the request was sent (D222 point 6): both amounts
// where the send button was, the same button to send at the new one, and Back to the form with
// everything typed still in it.
import {
  type BookingBinding,
  type BookingPrepaymentChange,
  type BookingView,
  stringsFor,
} from '@restro/shell'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketBooking } from './booking'
import { richView } from './test-views'

afterEach(cleanup)

const LANGUAGES = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
] as const

describe.each(LANGUAGES)('a changed prepayment, in %s', (_name, locale) => {
  const words = stringsFor(locale).booking
  const booking: BookingView = {
    locale,
    venueName: 'Club Night',
    on: true,
    nights: [{ date: '2026-11-26', label: 'Thu, 26 Nov', open: true }],
    guestMay: 'night',
    areas: [],
    plans: [],
    prepayment: null,
  }
  const bindingOf = (over: Partial<BookingBinding> = {}): BookingBinding => ({
    stage: 'form',
    refusal: null,
    night: null,
    checkNight: vi.fn(),
    send: vi.fn(),
    prepaymentChange: null,
    stepBack: vi.fn(),
    ...over,
  })
  const page = (binding: BookingBinding) => (
    <EditorialMarketBooking view={richView()} booking={booking} binding={binding} />
  )
  const question = () => screen.getByRole('alertdialog', { name: words.prepaymentChanged.title })
  const fill = () => {
    fireEvent.change(screen.getByLabelText(words.partySize), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText(words.name), { target: { value: 'Ivan' } })
    fireEvent.change(screen.getByLabelText(words.phone), { target: { value: '+359 88 123 4567' } })
    fireEvent.change(screen.getByLabelText(words.email), { target: { value: 'ivan@example.com' } })
  }

  it.each<[string, BookingPrepaymentChange, string, string]>([
    ['up', { was: '20 €', now: '30 €' }, '20 €', '30 €'],
    ['down', { was: '30 €', now: '20 €' }, '30 €', '20 €'],
    ['from none', { was: null, now: '20 €' }, words.prepaymentChanged.none, '20 €'],
    ['to none', { was: '20 €', now: null }, '20 €', words.prepaymentChanged.none],
  ])('shows both amounts (%s)', (_way, prepaymentChange, was, now) => {
    render(page(bindingOf({ prepaymentChange })))
    expect(question().textContent).toContain(words.prepaymentChanged.line(was, now))
    expect(question().querySelector('.rm-sr')?.textContent).toBe(
      words.prepaymentChanged.read(was, now),
    )
  })

  it('keeps what was typed, and sends it again with the same button', () => {
    const binding = bindingOf()
    const { rerender } = render(page(binding))
    fill()
    fireEvent.click(screen.getByRole('button', { name: words.send }))
    const prepaymentChange = { was: '20 €', now: '30 €' }
    rerender(page({ ...binding, prepaymentChange }))
    expect(document.activeElement).toBe(question())
    expect(screen.getAllByRole('button', { name: words.send })).toHaveLength(1)
    fireEvent.click(within(question()).getByRole('button', { name: words.send }))
    expect(binding.send).toHaveBeenCalledTimes(2)
    const [first, second] = vi.mocked(binding.send).mock.calls
    expect(second).toEqual(first)
    expect(second?.[0]).toMatchObject({ partySize: 4, name: 'Ivan', email: 'ivan@example.com' })
  })

  it('goes back without sending, the form as it was and the focus on its button', () => {
    const binding = bindingOf()
    const { rerender } = render(page(binding))
    fill()
    rerender(page({ ...binding, prepaymentChange: { was: '20 €', now: '30 €' } }))
    fireEvent.click(within(question()).getByRole('button', { name: words.prepaymentChanged.back }))
    expect(binding.stepBack).toHaveBeenCalledOnce()
    expect(binding.send).not.toHaveBeenCalled()
    rerender(page(binding))
    expect((screen.getByLabelText(words.name) as HTMLInputElement).value).toBe('Ivan')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: words.send }))
  })
})
