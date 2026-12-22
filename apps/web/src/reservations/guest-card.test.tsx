// @vitest-environment jsdom
// A guest card's recent bookings name their spots as the night's list does (#786, the screen
// review's S1): a spot whose name is only a number reads «място 2», never a bare "2" beside the
// party size, which reads as a second count. A name that says what it is stays the venue's own.
// And what the card says when its read breaks at the server (#1257).
import { act, cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { guestCardAction } from '@/server/reservations/actions'
import type { RvFrame, RvGuestCardView } from '@/server/reservations/view'
import { renderWithIntl } from '@/test-utils'

import { GuestCard } from './guest-card'

vi.mock('@/server/reservations/actions', () => ({
  guestCardAction: vi.fn(),
  eraseGuestAction: vi.fn(),
  privateNoteAction: vi.fn(),
  saveGuestAction: vi.fn(),
}))
vi.mock('@/service/use-settings-run', () => ({
  useSettingsRun: () => ({ run: vi.fn(), pending: false, dialog: null }),
}))

const frame: RvFrame = {
  venueId: 'vn_demo',
  timezone: 'Europe/Sofia',
  today: '2026-11-20',
  dayEndsAt: '07:00',
  device: false,
  editPastNights: false,
  phoneRequired: true,
  can: {
    tonight: true,
    manage: true,
    block: false,
    editPast: false,
    endNight: false,
    guests: false,
    payRule: false,
    plan: false,
  },
}

const card: RvGuestCardView = {
  id: 'gs_one',
  name: 'Ivanova',
  phone: '+359888123456',
  email: null,
  note: null,
  regular: false,
  archived: false,
  came: 1,
  missed: 0,
  bookings: [
    {
      id: 'rv_a',
      status: 'finished',
      day: '2026-11-19',
      time: '23:00',
      partySize: 6,
      spots: ['2'],
    },
    {
      id: 'rv_b',
      status: 'reserved',
      day: '2026-11-20',
      time: '22:30',
      partySize: 4,
      spots: ['Маса 7'],
    },
  ],
  mine: null,
}

const open = (locale: 'en' | 'bg', run = vi.fn()) =>
  renderWithIntl(
    <GuestCard
      frame={frame}
      guestId="gs_one"
      email="owner@example.test"
      run={run}
      busy={false}
      onBook={vi.fn()}
      onChanged={vi.fn()}
      onClose={vi.fn()}
    />,
    { locale },
  )

beforeEach(() => {
  vi.mocked(guestCardAction).mockResolvedValue({ ok: true, card } as never)
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a guest card’s recent bookings', () => {
  it('put the word for a spot before a name that is only a number, as the list does', async () => {
    open('bg')
    const list = await screen.findByTestId('rv-g-bookings')
    const [first, second] = within(list).getAllByRole('listitem')
    expect(first?.textContent).toContain('6 гости · място 2')
    expect(first?.textContent).not.toMatch(/гости · 2/)
    // The venue's own name is left as it wrote it.
    expect(second?.textContent).toContain('4 гости · Маса 7')
  })

  it('reads the same in English', async () => {
    open('en')
    const list = await screen.findByTestId('rv-g-bookings')
    expect(within(list).getAllByRole('listitem')[0]?.textContent).toContain('6 guests · spot 2')
  })
})

describe('a guest card whose read broke at the server (#1257)', () => {
  // A new object each time, as a server action's answer is once it has crossed to the browser.
  const broke = () => ({ ok: false, error: 'failed' }) as never

  it('says the card did not load, not that the guest is gone', async () => {
    vi.mocked(guestCardAction).mockResolvedValueOnce(broke())
    open('en')
    await screen.findByTestId('read-failed')
    const sheet = screen.getByTestId('rv-guest')
    expect(within(sheet).getByRole('heading', { name: "The card didn't load" })).toBeTruthy()
    expect(screen.queryByTestId('rv-g-gone')).toBeNull()
    expect(sheet.getAttribute('aria-busy')).toBe('false')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByTestId('rv-g-body')
  })

  it('keeps the card it was showing when the read after a save breaks', async () => {
    const run = vi.fn()
    open('en', run)
    await screen.findByTestId('rv-g-body')
    await userEvent.click(screen.getByTestId('rv-g-edit-open'))
    await userEvent.click(screen.getByTestId('rv-g-save'))
    vi.mocked(guestCardAction).mockResolvedValueOnce(broke())
    const spec = run.mock.calls[0]?.[0] as { onDone: () => void; after: () => void }
    await act(async () => {
      spec.onDone()
      spec.after()
    })
    expect(screen.getByTestId('rv-g-body')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Ivanova' })).toBeTruthy()
    expect(screen.queryByTestId('rv-g-gone')).toBeNull()
  })
})
