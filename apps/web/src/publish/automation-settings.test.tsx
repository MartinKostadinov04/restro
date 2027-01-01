// @vitest-environment jsdom
// Settings › Publish = the Automation settings (D82, D96): the sync mode with its schedule in the
// venue's time zone, publish after a sync, inherited values, saving (Save waits for a change,
// "Unsaved", the leave-page warning, the toast for the answer), and who may change them.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AutomationView } from '@/server/publish/view'
import { renderWithIntl } from '@/test-utils'
import { AutomationSettings } from './automation-settings'
import { VENUE_ID } from './test-view'

const actions = vi.hoisted(() => ({ saveAutomationAction: vi.fn() }))
vi.mock('@/server/publish/actions', () => actions)
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast: toasts }))

const STAYS = { duration: Number.POSITIVE_INFINITY, closeButton: true }

beforeEach(() => {
  actions.saveAutomationAction.mockReset()
  actions.saveAutomationAction.mockResolvedValue({ ok: true, queued: true })
  toasts.success.mockReset()
  toasts.error.mockReset()
})

const own: AutomationView = {
  source: 'TillOne',
  timeZone: 'Europe/Sofia',
  sync: { mode: 'auto', incremental_minutes: 5, full_pull_time: '12:00' },
  syncInherited: false,
  beforeOpening: null,
  afterSync: 'auto',
  afterSyncInherited: false,
}

const render = (view: AutomationView = own, canManage = true, locale?: 'bg') =>
  renderWithIntl(
    <AutomationSettings venueId={VENUE_ID} canManage={canManage} view={view} />,
    locale === undefined ? {} : { locale },
  )

const save = () => screen.getByTestId('automation-save') as HTMLButtonElement
const radio = (id: string) => screen.getByTestId(id) as HTMLInputElement

describe('the Automation settings', () => {
  it('shows the sync mode with its schedule in the venue’s time zone, and the rule after a sync, naming the POS', () => {
    render()
    expect(screen.getByText('Sync from TillOne')).toBeTruthy()
    expect(radio('automation-sync-auto').checked).toBe(true)
    expect((screen.getByTestId('automation-time') as HTMLInputElement).value).toBe('12:00')
    expect(screen.getByTestId('automation-zone').textContent).toBe('Europe/Sofia')
    expect(screen.getByTestId('automation-interval').textContent).toContain('5 minutes')
    expect(radio('automation-after-auto').checked).toBe(true)
    // D96: no "new items from the till" rule any more.
    expect(screen.queryByText(/New items/)).toBeNull()
    expect(screen.queryByTestId('automation-inherited')).toBeNull()
  })

  it('sends the mode, the schedule and the rule, and a click on Save straight after typing counts', async () => {
    const user = userEvent.setup()
    render()
    expect(save().disabled).toBe(true)
    await user.clear(screen.getByTestId('automation-time'))
    await user.type(screen.getByTestId('automation-time'), '06:30')
    await user.click(radio('automation-after-manual'))
    await user.type(screen.getByTestId('automation-time'), '{Backspace}{Backspace}45')
    // The click leaves the field, which commits "06:45" on the way in (#428).
    await user.click(save())
    expect(actions.saveAutomationAction).toHaveBeenCalledWith({
      venueId: VENUE_ID,
      sync: { mode: 'auto', incremental_minutes: 5, full_pull_time: '06:45' },
      afterSync: 'manual',
    })
    await waitFor(() =>
      expect(toasts.success).toHaveBeenCalledWith(
        'Saved. The settings apply from the next sync of this venue.',
      ),
    )
    // Saved: nothing left to save, nothing to warn about.
    await waitFor(() => expect(save().disabled).toBe(true))
    expect(screen.queryByTestId('unsaved')).toBeNull()
  })

  it('shows "Unsaved" and warns before leaving only while there are edits', async () => {
    const user = userEvent.setup()
    render()
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(leave()).toBe(false)
    await user.click(radio('automation-after-manual'))
    expect(screen.getByTestId('unsaved').textContent).toBe('Unsaved')
    expect(save().disabled).toBe(false)
    expect(leave()).toBe(true)
    // Put back as it was: nothing to save any more.
    await user.click(radio('automation-after-auto'))
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(save().disabled).toBe(true)
    expect(leave()).toBe(false)
  })

  it('has no warning for a role that may only read', () => {
    render(own, false)
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('refuses a time that is not a time and takes the focus to it', async () => {
    const user = userEvent.setup()
    render()
    const field = screen.getByTestId('automation-time')
    // A time that is half typed is not an edit; with another edit made, Save is pressable.
    await user.click(radio('automation-after-manual'))
    await user.clear(field)
    await user.type(field, '99:99')
    await user.click(save())
    expect(actions.saveAutomationAction).not.toHaveBeenCalled()
    // Said in the toast that stays (the time field's own mark is the shared field's).
    expect(toasts.error).toHaveBeenCalledWith('Enter a time as HH:MM, for example 12:00.', STAYS)
    expect(document.activeElement).toBe(field)
  })

  it('manual mode hides the schedule and keeps it for later', async () => {
    const user = userEvent.setup()
    render()
    await user.click(radio('automation-sync-manual'))
    expect(screen.queryByTestId('automation-time')).toBeNull()
    await user.click(save())
    expect(actions.saveAutomationAction).toHaveBeenCalledWith({
      venueId: VENUE_ID,
      sync: { mode: 'manual', incremental_minutes: 5, full_pull_time: '12:00' },
      afterSync: 'auto',
    })
  })

  it('says when the values are still the connection’s, and saving them makes them the venue’s', async () => {
    const user = userEvent.setup()
    render({ ...own, syncInherited: true })
    expect(screen.getByTestId('automation-inherited').textContent).toContain(
      'Saving makes these settings this venue’s own.',
    )
    // Nothing is edited, yet it can be saved as it is: that makes the values the venue's own.
    expect(screen.queryByTestId('unsaved')).toBeNull()
    expect(save().disabled).toBe(false)
    await user.click(save())
    expect(actions.saveAutomationAction).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(save().disabled).toBe(true))
    expect(screen.queryByTestId('automation-inherited')).toBeNull()
  })

  it('says why a save did not work', async () => {
    const user = userEvent.setup()
    actions.saveAutomationAction.mockResolvedValue({ ok: false, error: 'not_allowed' })
    render({ ...own, afterSyncInherited: true })
    await user.click(save())
    await waitFor(() =>
      expect(toasts.error).toHaveBeenCalledWith(
        "Your role doesn't include this. Ask someone whose role does.",
        STAYS,
      ),
    )
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows what is set but no Save to anyone who may not change it', () => {
    render(own, false)
    expect(screen.queryByTestId('automation-save')).toBeNull()
    expect(radio('automation-sync-auto').disabled).toBe(true)
  })

  it('says in one line, before the greyed choices, that the role does not include changing them (S27)', () => {
    render(own, false)
    const line = screen.getByTestId('automation-readonly')
    expect(line.textContent).toBe(
      "Your role doesn't include changing this. Ask someone whose role does.",
    )
    // Read first: it comes before the first choice it explains.
    expect(
      line.compareDocumentPosition(radio('automation-sync-auto')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('has no read-only line for an owner or admin', () => {
    render(own, true)
    expect(screen.queryByTestId('automation-readonly')).toBeNull()
  })

  it('says the read-only line in Bulgarian', () => {
    render(own, false, 'bg')
    expect(screen.getByTestId('automation-readonly').textContent).toBe(
      'Ролята ви не включва промени тук. Обърнете се към човек, чиято роля го позволява.',
    )
  })

  it('speaks Bulgarian', () => {
    render(own, true, 'bg')
    expect(screen.getByText('Синхронизиране от TillOne')).toBeTruthy()
    expect(screen.getByText('Публикувай автоматично')).toBeTruthy()
  })
})

describe('the daily read when nobody set a time (D222)', () => {
  const unset: AutomationView = {
    ...own,
    sync: { mode: 'auto', incremental_minutes: 5 },
    beforeOpening: '08:00',
  }
  const time = () => screen.getByTestId('automation-time') as HTMLInputElement
  const sent = () => actions.saveAutomationAction.mock.lastCall?.[0].sync

  it('says before opening with the time it works out to, in English and Bulgarian', () => {
    const { unmount } = render(unset)
    expect(screen.getByTestId('automation-before').textContent).toBe(
      'No time set: starts at 08:00, before the next opening.',
    )
    expect(time().value).toBe('')
    unmount()
    render(unset, true, 'bg')
    expect(screen.getByTestId('automation-before').textContent).toBe(
      'Няма зададен час: започва в 08:00, преди следващото отваряне.',
    )
  })

  it('shows a set time, 12:00 too, with the hint that clearing it works, in both languages', () => {
    const { unmount } = render({ ...own, beforeOpening: '08:00' })
    expect(time().value).toBe('12:00')
    expect(screen.queryByTestId('automation-before')).toBeNull()
    expect(screen.getByTestId('automation-clear-hint').textContent).toBe(
      'Clear the time and the full read starts before opening.',
    )
    unmount()
    render({ ...own, beforeOpening: '08:00' }, true, 'bg')
    expect(screen.getByTestId('automation-clear-hint').textContent).toBe(
      'Изчистете часа и пълното четене ще започва преди отваряне.',
    )
  })

  it.each([
    ['no opening hours, or a POS not read on a schedule', { ...own, beforeOpening: null }, true],
    ['a person who may not change the settings', { ...own, beforeOpening: '08:00' }, false],
  ])('gives no hint to clear: %s', (_what, view, canManage) => {
    render(view, canManage)
    expect(screen.queryByTestId('automation-clear-hint')).toBeNull()
    expect(screen.queryByTestId('automation-before')).toBeNull()
  })

  it('saving something else sets no time', async () => {
    const user = userEvent.setup()
    render(unset)
    await user.click(radio('automation-after-manual'))
    await user.click(save())
    await waitFor(() => expect(toasts.success).toHaveBeenCalled())
    expect(sent()).toStrictEqual({ mode: 'auto', incremental_minutes: 5 })
    expect(screen.getByTestId('automation-before')).toBeTruthy()
  })

  it('a venue with no opening hours shows 12:00 and does not set it by saving', async () => {
    const user = userEvent.setup()
    render({ ...unset, beforeOpening: null })
    expect(time().value).toBe('12:00')
    await user.click(radio('automation-after-manual'))
    await user.click(save())
    expect(sent()).toStrictEqual({ mode: 'auto', incremental_minutes: 5 })
  })

  it('a person’s 12:00 is set, also when the field already showed 12:00', async () => {
    const user = userEvent.setup()
    render({ ...unset, beforeOpening: null })
    await user.clear(time())
    await user.type(time(), '12:00')
    await user.click(save())
    expect(sent()).toStrictEqual({ mode: 'auto', incremental_minutes: 5, full_pull_time: '12:00' })
  })

  it('a typed time is saved and “before opening” goes', async () => {
    const user = userEvent.setup()
    render(unset)
    await user.type(time(), '06:30')
    await user.click(save())
    expect(sent()).toStrictEqual({ mode: 'auto', incremental_minutes: 5, full_pull_time: '06:30' })
    await waitFor(() => expect(screen.queryByTestId('automation-before')).toBeNull())
  })

  it('clearing a set time goes back to “before opening” and saves no time', async () => {
    const user = userEvent.setup()
    render({ ...own, beforeOpening: '08:00' })
    await user.clear(time())
    await user.tab()
    // One line at a time: the cleared field takes the hint away.
    expect(screen.queryByTestId('automation-clear-hint')).toBeNull()
    expect(screen.getByTestId('automation-before')).toBeTruthy()
    await user.click(save())
    expect(toasts.error).not.toHaveBeenCalled()
    expect(sent()).toStrictEqual({ mode: 'auto', incremental_minutes: 5 })
    await waitFor(() =>
      expect(screen.getByTestId('automation-before').textContent).toBe(
        'No time set: starts at 08:00, before the next opening.',
      ),
    )
  })

  it('a half-typed time is refused, never read as cleared', async () => {
    const user = userEvent.setup()
    render({ ...own, beforeOpening: '08:00' })
    await user.clear(time())
    await user.type(time(), '99:')
    await user.click(save())
    expect(toasts.error).toHaveBeenCalledWith('Enter a time as HH:MM, for example 12:00.', STAYS)
    expect(actions.saveAutomationAction).not.toHaveBeenCalled()
  })

  it('without opening hours a set time cannot be cleared', async () => {
    const user = userEvent.setup()
    render(own)
    await user.clear(time())
    await user.click(save())
    expect(toasts.error).toHaveBeenCalledWith('Enter a time as HH:MM, for example 12:00.', STAYS)
    expect(actions.saveAutomationAction).not.toHaveBeenCalled()
  })
})
