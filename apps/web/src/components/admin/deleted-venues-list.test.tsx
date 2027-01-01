// @vitest-environment jsdom
// The list of Settings > Deleted venues (CF-18, S3, D76, D83): each deleted venue with the day it
// was deleted and the day the bin erases it, in Sofia time, a Restore button and a Delete
// permanently button, and what happens with the server's answers.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { purgeVenueAction, restoreVenueAction } from '@/server/venues-actions'
import { renderWithIntl } from '@/test-utils'

import { DeletedVenuesList } from './deleted-venues-list'

vi.mock('@/server/venues-actions', () => ({
  restoreVenueAction: vi.fn(),
  purgeVenueAction: vi.fn(),
}))
const toasts = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))

const VENUES = [
  // 22:30 UTC on 10 October is 01:30 on 11 October in Sofia (UTC+3 in October 2026 summer time).
  { id: 'vn_aaaaaaaaaaaaaaaaaaaaaa', name: 'Neon Cellar', deletedAt: '2026-10-10T22:30:00.000Z' },
  { id: 'vn_bbbbbbbbbbbbbbbbbbbbbb', name: 'Roof Terrace', deletedAt: '2026-03-01T10:00:00.000Z' },
]

function list(locale?: 'bg') {
  renderWithIntl(<DeletedVenuesList venues={VENUES} />, locale ? { locale } : {})
  return userEvent.setup({ delay: null })
}

const items = () => screen.getAllByTestId('deleted-venue')

beforeEach(() => {
  vi.mocked(restoreVenueAction).mockReset()
  vi.mocked(restoreVenueAction).mockResolvedValue({
    ok: true,
    name: 'Neon Cellar',
    relinked: false,
  })
  vi.mocked(purgeVenueAction).mockReset()
  vi.mocked(purgeVenueAction).mockResolvedValue({ ok: true, name: 'Neon Cellar', queued: true })
  toasts.success.mockReset()
  toasts.warning.mockReset()
})

describe('the deleted venues', () => {
  it('lists each with its name, the day it was deleted in Sofia time, and a Restore button', () => {
    list()
    expect(items()).toHaveLength(2)
    const first = items()[0] as HTMLElement
    expect(within(first).getByTestId('deleted-venue-name').textContent).toBe('Neon Cellar')
    // The day after in Sofia: 1:30 in the night of the 11th, not the 10th.
    const date = within(first).getByTestId('deleted-venue-date').textContent ?? ''
    expect(date).toContain('Oct 11, 2026')
    expect(date).toContain('01:30')
    expect(within(first).getByTestId('restore-venue').textContent).toBe('Restore')
    expect(within(first).getByTestId('purge-venue-open').textContent).toBe('Delete permanently')
  })

  it('fills Restore, the one thing the list is for, and keeps Delete permanently outlined after it (S23)', () => {
    list()
    const first = items()[0] as HTMLElement
    const restore = within(first).getByTestId('restore-venue')
    const purge = within(first).getByTestId('purge-venue-open')
    expect(restore.getAttribute('data-variant')).toBe('default')
    expect(purge.getAttribute('data-variant')).toBe('outline')
    expect(restore.compareDocumentPosition(purge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('says when the bin erases each one: 30 days after the deletion, in Sofia time', () => {
    list()
    // 22:30 UTC on 10 October + 30 days = 22:30 UTC on 9 November, which is the 10th in Sofia
    // (winter time, UTC+2, from 25 October).
    expect(within(items()[0] as HTMLElement).getByTestId('deleted-venue-date').textContent).toBe(
      'Deleted on Oct 11, 2026, 01:30 · erased on Nov 10, 2026',
    )
    // 10:00 UTC on 1 March + 30 days is the 31st in Sofia (summer time from 29 March).
    expect(within(items()[1] as HTMLElement).getByTestId('deleted-venue-date').textContent).toBe(
      'Deleted on Mar 1, 2026, 12:00 · erased on Mar 31, 2026',
    )
  })

  it('restores one, tells what is left to do, and takes it off the list', async () => {
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('restore-venue'))
    await waitFor(() => expect(items()).toHaveLength(1))
    expect(restoreVenueAction).toHaveBeenCalledWith({ venueId: VENUES[0]?.id })
    expect(toasts.success).toHaveBeenCalledTimes(1)
    const message = toasts.success.mock.calls[0]?.[0] as string
    expect(message).toContain('Neon Cellar is back')
    expect(message).not.toContain('linked again')
    expect(message).toContain('Publish its menu')
    expect(within(items()[0] as HTMLElement).getByTestId('deleted-venue-name').textContent).toBe(
      'Roof Terrace',
    )
  })

  it('says the POS link is back when the restore linked it (adjustments V1)', async () => {
    vi.mocked(restoreVenueAction).mockResolvedValue({
      ok: true,
      name: 'Neon Cellar',
      relinked: true,
    })
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('restore-venue'))
    await waitFor(() => expect(toasts.success).toHaveBeenCalledTimes(1))
    expect(toasts.success.mock.calls[0]?.[0]).toContain('linked again to its venue in the POS')
  })

  it('names the venue that holds the till when the restore is refused for it', async () => {
    vi.mocked(restoreVenueAction).mockResolvedValue({
      ok: false,
      error: 'till_taken',
      holder: 'Roof Terrace',
    })
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('restore-venue'))
    expect((await screen.findByTestId('restore-error')).textContent).toBe(
      'Not restored: its venue in the POS is linked to “Roof Terrace” now.',
    )
    expect(items()).toHaveLength(2)
    expect(toasts.success).not.toHaveBeenCalled()
  })

  it.each([
    ['not_allowed', "Your role doesn't include this. Ask someone whose role does."],
    ['invalid', 'This venue could not be found.'],
    ['failed', "Restro couldn't restore the venue. Nothing changed; try again."],
  ] as const)('shows the answer %s and keeps the venue in the list', async (error, text) => {
    vi.mocked(restoreVenueAction).mockResolvedValue({ ok: false, error })
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('restore-venue'))
    expect((await screen.findByTestId('restore-error')).textContent).toBe(text)
    expect(items()).toHaveLength(2)
    expect(toasts.success).not.toHaveBeenCalled()
  })

  it('shows "failed" when the call itself breaks', async () => {
    vi.mocked(restoreVenueAction).mockRejectedValue(new Error('network'))
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('restore-venue'))
    expect((await screen.findByTestId('restore-error')).textContent).toContain(
      'Nothing changed; try again',
    )
  })

  it('opens the Delete permanently dialog for the venue, and erases it only after its name is typed', async () => {
    const user = list()
    await user.click(within(items()[1] as HTMLElement).getByTestId('purge-venue-open'))
    // The dialog is about the venue of that row, and names the day the bin would erase it.
    const dialog = screen.getByTestId('purge-venue-dialog')
    expect(within(dialog).getByText('Delete Roof Terrace permanently?')).toBeTruthy()
    expect(dialog.textContent).toContain('without waiting until Mar 31, 2026')
    expect((screen.getByTestId('purge-venue-confirm') as HTMLButtonElement).disabled).toBe(true)
    expect(purgeVenueAction).not.toHaveBeenCalled()

    await user.type(screen.getByTestId('purge-venue-confirm-input'), 'Roof Terrace')
    await user.click(screen.getByTestId('purge-venue-confirm'))

    // The row leaves the list at once; the other stays.
    await waitFor(() => expect(items()).toHaveLength(1))
    expect(purgeVenueAction).toHaveBeenCalledWith({
      venueId: VENUES[1]?.id,
      confirmName: 'Roof Terrace',
    })
    expect(within(items()[0] as HTMLElement).getByTestId('deleted-venue-name').textContent).toBe(
      'Neon Cellar',
    )
    expect(toasts.success).toHaveBeenCalledTimes(1)
    expect(restoreVenueAction).not.toHaveBeenCalled()
  })

  it('warns, and still takes the row off, when the erase could not be queued', async () => {
    vi.mocked(purgeVenueAction).mockResolvedValue({ ok: true, name: 'Neon Cellar', queued: false })
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('purge-venue-open'))
    await user.type(screen.getByTestId('purge-venue-confirm-input'), 'Neon Cellar')
    await user.click(screen.getByTestId('purge-venue-confirm'))
    await waitFor(() => expect(items()).toHaveLength(1))
    expect(toasts.warning).toHaveBeenCalledTimes(1)
    expect(String(toasts.warning.mock.calls[0]?.[0])).toContain('erased by itself on Nov 10, 2026')
    expect(toasts.success).not.toHaveBeenCalled()
  })

  it('keeps the row when the server refuses the erase', async () => {
    vi.mocked(purgeVenueAction).mockResolvedValue({ ok: false, error: 'name_mismatch' })
    const user = list()
    await user.click(within(items()[0] as HTMLElement).getByTestId('purge-venue-open'))
    await user.type(screen.getByTestId('purge-venue-confirm-input'), 'Neon Cellar')
    await user.click(screen.getByTestId('purge-venue-confirm'))
    expect((await screen.findByTestId('purge-venue-error')).textContent).toContain('does not match')
    expect(items()).toHaveLength(2)
  })

  it('shows a time before ten with two-digit hours in Bulgarian: 04:49, not 4:49', () => {
    // 01:49 UTC on 11 October is 04:49 in Sofia (UTC+3).
    renderWithIntl(
      <DeletedVenuesList
        venues={[
          {
            id: 'vn_cccccccccccccccccccccc',
            name: 'Late Bar',
            deletedAt: '2026-10-11T01:49:00.000Z',
          },
        ]}
      />,
      { locale: 'bg' },
    )
    const date = screen.getByTestId('deleted-venue-date').textContent ?? ''
    expect(date).toContain('04:49')
    expect(date).not.toMatch(/(^|D)4:49/)
  })

  it('shows the empty-state block, with its description and no button, when no venue is left', () => {
    renderWithIntl(<DeletedVenuesList venues={[]} />)
    const empty = screen.getByTestId('deleted-venues-empty')
    expect(empty.textContent).toContain('No deleted venues')
    expect(empty.textContent).toContain('A venue you delete appears here, and you can restore it.')
    expect(within(empty).queryByRole('button')).toBeNull()
  })

  it('is in Bulgarian when the interface is', () => {
    list('bg')
    const first = items()[0] as HTMLElement
    expect(within(first).getByTestId('restore-venue').textContent).toBe('Възстанови')
    expect(within(first).getByTestId('purge-venue-open').textContent).toBe('Изтрий завинаги')
    expect(within(first).getByTestId('deleted-venue-date').textContent).toContain('Изтрито на')
    expect(within(first).getByTestId('deleted-venue-date').textContent).toContain(
      'ще бъде изтрито окончателно на',
    )
  })
})
