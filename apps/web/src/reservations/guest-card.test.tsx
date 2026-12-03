// @vitest-environment jsdom
// A guest card's recent bookings name their spots as the night's list does (#786, the screen
// review's S1): a spot whose name is only a number reads «място 2», never a bare "2" beside the
// party size, which reads as a second count. A name that says what it is stays the venue's own.
import { cleanup, screen, within } from '@testing-library/react'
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
// The read is answered at once, without its retry.
vi.mock('@/service/read-attempt', () => ({
  READ_FAILED: { ok: false, error: 'failed' },
  readAttempt: (read: () => Promise<unknown>) => read(),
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

const open = (locale: 'en' | 'bg') =>
  renderWithIntl(
    <GuestCard
      frame={frame}
      guestId="gs_one"
      email="owner@example.test"
      run={vi.fn()}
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
