// @vitest-environment jsdom
// "Delete venue" (CF-18, D76): the danger zone, the dialog that says in plain words what happens,
// the typed name that opens the button, and what happens with the server's answers.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { deleteVenueAction } from '@/server/venues-actions'
import { renderWithIntl } from '@/test-utils'

import { VenueDangerZone } from './venue-danger-zone'

vi.mock('@/server/venues-actions', () => ({ deleteVenueAction: vi.fn() }))
const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))
const router = vi.hoisted(() => ({ push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))

const VENUE_ID = 'vn_abcdefghijklmnopqrstuv'
const NAME = 'Neon Cellar'

function zone(locale?: 'bg', hasTill = true) {
  renderWithIntl(
    <VenueDangerZone venueId={VENUE_ID} venueName={NAME} hasTill={hasTill} />,
    locale ? { locale } : {},
  )
  return userEvent.setup({ delay: null })
}

const open = () => screen.getByTestId('delete-venue-open')
const typed = () => screen.getByTestId('delete-venue-confirm-input') as HTMLInputElement
const confirm = () => screen.getByTestId('delete-venue-confirm') as HTMLButtonElement

beforeEach(() => {
  vi.mocked(deleteVenueAction).mockReset()
  vi.mocked(deleteVenueAction).mockResolvedValue({ ok: true, filesQueued: true })
  toasts.success.mockReset()
  toasts.warning.mockReset()
  router.push.mockReset()
})

describe('the danger zone', () => {
  it('is a section with a Delete venue button, and no dialog until it is pressed', () => {
    zone()
    expect(screen.getByRole('heading', { name: 'Danger zone' })).toBeTruthy()
    expect(open().textContent).toBe('Delete venue…')
    expect(screen.queryByTestId('delete-venue-dialog')).toBeNull()
  })
})

describe('the delete dialog', () => {
  it('says what happens, in plain words, and names the venue', async () => {
    const user = zone()
    await user.click(open())
    expect(screen.getByRole('dialog', { name: `Delete ${NAME}?` })).toBeTruthy()
    const effects = screen.getByTestId('delete-venue-effects').textContent ?? ''
    expect(effects).toContain('disappears from the admin')
    expect(effects).toContain('guest page and its table QR codes stop working')
    expect(effects).toContain('not available')
    expect(effects).toContain('link to its venue in the POS is released')
    expect(effects).toContain('Nothing is erased')
    expect(effects).toContain('Settings › Deleted venues')
  })

  it('names the POS link it releases only for a venue that has one (N2)', async () => {
    const user = zone(undefined, true)
    await user.click(open())
    const items = screen.getByTestId('delete-venue-effects').querySelectorAll('li')
    expect(items).toHaveLength(4)
    expect(screen.getByTestId('delete-venue-effects').textContent).toContain(
      'link to its venue in the POS is released',
    )
  })

  it('leaves the POS link out for a hand-made venue (N2)', async () => {
    const user = zone(undefined, false)
    await user.click(open())
    const effects = screen.getByTestId('delete-venue-effects')
    expect(effects.querySelectorAll('li')).toHaveLength(3)
    expect(effects.textContent).not.toContain('in the POS is released')
    expect(effects.textContent).toContain('Nothing is erased')
  })

  it('keeps the button shut until the venue’s name is typed (spaces around it do not count)', async () => {
    const user = zone()
    await user.click(open())
    expect(confirm().disabled).toBe(true)
    await user.type(typed(), 'Neon')
    expect(confirm().disabled).toBe(true)
    await user.clear(typed())
    await user.type(typed(), 'neon cellar')
    expect(confirm().disabled).toBe(true)
    await user.clear(typed())
    await user.type(typed(), `  ${NAME}  `)
    expect(confirm().disabled).toBe(false)
    expect(deleteVenueAction).not.toHaveBeenCalled()
  })

  it('deletes with the typed name, goes to the venue list, and the toast links to the restore list', async () => {
    const user = zone()
    await user.click(open())
    await user.type(typed(), NAME)
    await user.click(confirm())

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/venues'))
    expect(deleteVenueAction).toHaveBeenCalledWith({ venueId: VENUE_ID, confirmName: NAME })
    expect(toasts.success).toHaveBeenCalledTimes(1)
    const [message, options] = toasts.success.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect(message).toBe(`${NAME} was deleted.`)
    expect(options.action.label).toBe('Deleted venues')
    router.push.mockReset()
    options.action.onClick()
    expect(router.push).toHaveBeenCalledWith('/settings/deleted-venues')
    // The dialog is closed.
    await waitFor(() => expect(screen.queryByTestId('delete-venue-dialog')).toBeNull())
  })

  it('says so when the guest page could not be switched off, but still goes to the list', async () => {
    vi.mocked(deleteVenueAction).mockResolvedValue({ ok: true, filesQueued: false })
    const user = zone()
    await user.click(open())
    await user.type(typed(), NAME)
    await user.click(confirm())
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/venues'))
    expect(toasts.success).not.toHaveBeenCalled()
    expect(toasts.warning.mock.calls[0]?.[0]).toContain('could not be switched off')
  })

  it.each([
    ['not_allowed', "Your role doesn't include this. Ask someone whose role does."],
    ['name_mismatch', 'The name does not match. Type it exactly as shown.'],
    ['venue_archived', 'This venue was deleted.'],
    ['invalid', 'This venue could not be found.'],
    ['failed', "Restro couldn't delete the venue. Nothing changed; try again."],
  ] as const)('shows the answer %s and stays open', async (error, text) => {
    vi.mocked(deleteVenueAction).mockResolvedValue({ ok: false, error })
    const user = zone()
    await user.click(open())
    await user.type(typed(), NAME)
    await user.click(confirm())
    expect((await screen.findByTestId('delete-venue-error')).textContent).toBe(text)
    expect(router.push).not.toHaveBeenCalled()
    expect(toasts.success).not.toHaveBeenCalled()
    expect(screen.getByTestId('delete-venue-dialog')).toBeTruthy()
  })

  const table = { what: 'table', label: '7', numbered: true, releasing: false }
  const named = { what: 'table', label: 'Terrace', numbered: false, releasing: false }
  it.each([
    ['en', table, 'Table 7'],
    ['en', named, 'Terrace'],
    ['en', { ...table, releasing: true }, 'Table 7, a card hold is still being released'],
    ['en', { ...named, releasing: true }, 'Terrace, a card hold is still being released'],
    ['en', { what: 'prepayment' }, 'a prepayment for a booking'],
    ['en', { what: 'song_request' }, 'a song request'],
    ['en', { what: 'refund' }, 'a refund'],
    ['bg', table, 'Маса 7'],
    ['bg', named, 'Terrace'],
    ['bg', { ...table, releasing: true }, 'Маса 7, задържана сума още се освобождава'],
    ['bg', { ...named, releasing: true }, 'Terrace, задържана сума още се освобождава'],
    ['bg', { what: 'prepayment' }, 'предплащане за резервация'],
    ['bg', { what: 'song_request' }, 'музикална заявка'],
    ['bg', { what: 'refund' }, 'връщане на сума'],
  ] as const)(
    'names the card money still open (%s, %o) and stays open (#1290)',
    async (locale, open_, what) => {
      vi.mocked(deleteVenueAction).mockResolvedValue({
        ok: false,
        error: 'card_payment_open',
        open: open_,
      } as never)
      const user = locale === 'bg' ? zone('bg') : zone()
      await user.click(open())
      await user.type(typed(), NAME)
      await user.click(confirm())
      expect((await screen.findByTestId('delete-venue-error')).textContent).toBe(
        locale === 'bg'
          ? `В това заведение има незавършено плащане с карта: ${what}. То трябва да приключи, преди заведението да може да бъде изтрито.`
          : `A card payment at this venue is still open: ${what}. It has to end before the venue can be deleted.`,
      )
      expect(router.push).not.toHaveBeenCalled()
      expect(screen.getByTestId('delete-venue-dialog')).toBeTruthy()
    },
  )

  it('shows "failed" when the call itself breaks', async () => {
    vi.mocked(deleteVenueAction).mockRejectedValue(new Error('network'))
    const user = zone()
    await user.click(open())
    await user.type(typed(), NAME)
    await user.click(confirm())
    expect((await screen.findByTestId('delete-venue-error')).textContent).toContain(
      'Nothing changed; try again',
    )
  })

  it('starts empty each time it is opened, and Keep venue closes it without a call (S20)', async () => {
    const user = zone()
    await user.click(open())
    await user.type(typed(), 'Neon')
    await user.click(screen.getByRole('button', { name: 'Keep venue' }))
    await waitFor(() => expect(screen.queryByTestId('delete-venue-dialog')).toBeNull())
    await user.click(open())
    expect(typed().value).toBe('')
    expect(deleteVenueAction).not.toHaveBeenCalled()
  })

  it('is in Bulgarian when the interface is', async () => {
    const user = zone('bg')
    expect(screen.getByRole('heading', { name: 'Опасна зона' })).toBeTruthy()
    await user.click(open())
    expect(screen.getByRole('dialog', { name: `Да изтрием ли ${NAME}?` })).toBeTruthy()
    expect(screen.getByTestId('delete-venue-effects').textContent).toContain(
      'Настройки › Изтрити заведения',
    )
    expect(confirm().textContent).toBe('Изтрий заведението')
    // The way out names what it keeps (copy rule 11, S20).
    expect(screen.getByRole('button', { name: 'Запази заведението' })).toBeTruthy()
  })
})
