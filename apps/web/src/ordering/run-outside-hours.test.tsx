// @vitest-environment jsdom
// Opening a table outside opening hours (#1338): only the server knows the hour, so its
// `outside_hours` answer opens the question. A yes sends the same write again, confirmed, with the
// PIN already typed; a no sends nothing.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { TonightResult } from '@/server/tonight/tables'
import { renderWithIntl } from '@/test-utils'

import { RunProvider, type RunSpec, useTonightRun } from './run'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

function Button({ spec }: { spec: RunSpec }) {
  const { run } = useTonightRun()
  return (
    <button type="button" onClick={() => run(spec)}>
      go
    </button>
  )
}

const refused = (details: Record<string, unknown>): TonightResult => ({
  ok: false,
  error: 'outside_hours',
  details,
})

/** Refuses until the write says it was confirmed, as the server does. */
const asksFirst = (details: Record<string, unknown>) =>
  vi.fn(
    async (_pin?: string, confirmed?: true): Promise<TonightResult> =>
      confirmed === true ? { ok: true, details: { undo: 'un_1' } } : refused(details),
  )

async function tap(over: Partial<RunSpec> & Pick<RunSpec, 'act'>, asks = false) {
  renderWithIntl(
    <RunProvider asks={asks}>
      <Button spec={{ id: 'open:tb_7', done: 'Table 7 is open', table: 'Table 7', ...over }} />
    </RunProvider>,
  )
  await userEvent.click(screen.getByRole('button', { name: 'go' }))
}
const question = () => screen.findByTestId('tonight-outside-hours')

beforeEach(() => {
  toast.mockClear()
  toast.error.mockClear()
})

describe('the question before one table opens', () => {
  it.each([
    [{ reason: 'later', opensAt: '22:00' }, 'The venue opens at 22:00.'],
    [{ reason: 'closed' }, 'The venue is closed now.'],
    [{ reason: 'none' }, 'No opening hours are set.'],
  ])('says why, and opens it on a yes (%j)', async (details, why) => {
    const act = asksFirst(details)
    await tap({ act })
    const dialog = await question()
    expect(dialog.textContent).toContain('Open Table 7 outside opening hours?')
    expect(dialog.textContent).toContain(`${why} Guests at this table can order straight away.`)
    expect(toast.error).not.toHaveBeenCalled()
    expect(within(dialog).getByRole('button', { name: 'Leave it closed' })).toBeTruthy()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Open it anyway' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast.mock.calls[0]?.[0]).toBe('Table 7 is open')
    expect(act.mock.calls).toEqual([[undefined], [undefined, true]])
    expect(screen.queryByTestId('tonight-outside-hours')).toBeNull()
  })

  it('changes nothing on a no', async () => {
    const act = asksFirst({ reason: 'closed' })
    await tap({ act })
    await userEvent.click(within(await question()).getByRole('button', { name: 'Leave it closed' }))
    await waitFor(() => expect(screen.queryByTestId('tonight-outside-hours')).toBeNull())
    expect(act).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('shows today’s failure when the confirmed write fails', async () => {
    const act = vi.fn(
      async (_pin?: string, confirmed?: true): Promise<TonightResult> =>
        confirmed === true ? { ok: false, error: 'failed' } : refused({ reason: 'closed' }),
    )
    await tap({ act })
    await userEvent.click(within(await question()).getByRole('button', { name: 'Open it anyway' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(screen.queryByTestId('tonight-outside-hours')).toBeNull()
  })
})

describe('the question before Open all', () => {
  it.each([
    [1, 'Open 1 table outside opening hours?', 'Guests at this table can', 'Open it anyway'],
    [12, 'Open 12 tables outside opening hours?', 'Guests at these tables can', 'Open them anyway'],
  ])('says how many it would open (%i)', async (count, title, guests, yes) => {
    const act = asksFirst({ reason: 'none', count })
    await tap({ act, table: undefined } as unknown as RunSpec)
    const dialog = await question()
    expect(dialog.textContent).toContain(title)
    expect(dialog.textContent).toContain(guests)
    await userEvent.click(within(dialog).getByRole('button', { name: yes }))
    await waitFor(() => expect(act).toHaveBeenCalledTimes(2))
  })

  const pin = { level: 'own' as const, title: 'Open all', body: 'Every table opens.' }

  it('asks for the PIN once on a shared device', async () => {
    const act = asksFirst({ reason: 'none', count: 3 })
    await tap({ act, pin }, true)
    expect(await screen.findByTestId('pin-sheet')).toBeTruthy()
    await userEvent.keyboard('4321')
    const dialog = await question()
    expect(screen.queryByTestId('pin-sheet')).toBeNull()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Open them anyway' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(act.mock.calls).toEqual([['4321'], ['4321', true]])
    expect(screen.queryByTestId('pin-sheet')).toBeNull()
  })

  it('keeps the yes when the device’s session ran out and the PIN is needed after all', async () => {
    const act = vi.fn(async (entered?: string, confirmed?: true): Promise<TonightResult> => {
      if (confirmed === undefined) return refused({ reason: 'none', count: 3 })
      return entered === undefined
        ? { ok: false, error: 'pin_required' }
        : { ok: true, details: {} }
    })
    await tap({ act, pin })
    await userEvent.click(
      within(await question()).getByRole('button', { name: 'Open them anyway' }),
    )
    expect(await screen.findByTestId('pin-sheet')).toBeTruthy()
    await userEvent.keyboard('4321')
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(act.mock.calls).toEqual([[undefined], [undefined, true], ['4321', true]])
    expect(screen.queryByTestId('tonight-outside-hours')).toBeNull()
  })
})

describe('Undo of a close', () => {
  it('goes through the same question, and sends the same token with the yes', async () => {
    const undo = vi.fn(
      async (_done: unknown, _token: unknown, _pin?: string, confirmed?: true) =>
        (confirmed === true
          ? { ok: true, details: {} }
          : refused({ reason: 'closed' })) as TonightResult,
    )
    await tap({
      act: async () => ({ ok: true, details: { undo: { eventId: 'ev_1' } } }) as TonightResult,
      undo,
    })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const action = toast.mock.calls[0]?.[1] as { action: { onClick: () => void } }
    action.action.onClick()
    await userEvent.click(within(await question()).getByRole('button', { name: 'Open it anyway' }))
    await waitFor(() => expect(undo).toHaveBeenCalledTimes(2))
    expect(undo.mock.calls[1]?.[1]).toEqual(undo.mock.calls[0]?.[1])
    expect(undo.mock.calls[1]?.[3]).toBe(true)
    expect(toast.error).not.toHaveBeenCalled()
  })
})
