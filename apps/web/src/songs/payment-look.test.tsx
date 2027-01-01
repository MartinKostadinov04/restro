// @vitest-environment jsdom
// The DJ's screen while card payments are stopped (#1290): the flag is the first thing on it and
// follows each refresh, and a request whose card payment needs a look carries the mark wherever it
// is drawn: in the set, in the queue and among the greetings.
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DjRequest, DjView } from '@/server/songs/load'
import { renderWithIntl } from '@/test-utils'

import { DjScreen } from './dj-screen'

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))
const actions = vi.hoisted(() => ({
  markPlayedAction: vi.fn(),
  markNotPlayedAction: vi.fn(),
  undoMarkAction: vi.fn(),
  setDoorAction: vi.fn(),
  songQueueAction: vi.fn(),
}))
vi.mock('@/server/songs/actions', () => actions)

const request = (id: string, over: Partial<DjRequest> = {}): DjRequest => ({
  id,
  withDj: false,
  kind: 'song',
  title: id,
  artist: 'An Artist',
  supporters: 1,
  isFree: false,
  guestName: null,
  greetingText: null,
  attachedTo: null,
  ...over,
})
const greeting = (id: string, over: Partial<DjRequest> = {}): DjRequest =>
  request(id, { kind: 'greeting', title: null, artist: null, greetingText: 'Hello', ...over })

const OPEN = { looks: [{ look: 'open', provider: 'Stripe' }] } as const
const VIEW: DjView = {
  requestsOn: true,
  mayDoor: true,
  mayPlay: true,
  mayRefuse: true,
  mayGreet: true,
  mayChangeSetting: false,
  requestsOpen: true,
  autoStopped: false,
  awaitingSetSize: 3,
  set: [request('sq_a'), request('sq_b')],
  greetings: [greeting('sq_g1'), greeting('sq_g2')],
  queue: [request('sq_q1'), request('sq_q2')],
  waiting: 7,
  played: 48,
  undoMs: 60_000,
}
const STOPPED: DjView = {
  ...VIEW,
  flag: { state: 'lost', provider: 'Stripe', source: 'Till', canReconnect: false },
}

beforeEach(() => {
  actions.markPlayedAction.mockResolvedValue({ ok: true, details: {} })
  actions.songQueueAction.mockResolvedValue({ ok: true, view: VIEW })
})

describe('the flag on the DJ’s screen', () => {
  it('is the first thing on it, once', () => {
    const { container } = renderWithIntl(<DjScreen venueId="vn_demo" initial={STOPPED} />)
    const flags = screen.getAllByTestId('pause-banner')
    expect(flags).toHaveLength(1)
    expect((container.textContent ?? '').startsWith(flags[0]?.textContent ?? '-')).toBe(true)
  })

  it('is not there while card payments work', () => {
    renderWithIntl(<DjScreen venueId="vn_demo" initial={VIEW} />)
    expect(screen.queryByTestId('pause-banner')).toBeNull()
  })

  it('comes to an open screen with its next refresh', async () => {
    actions.songQueueAction.mockResolvedValue({ ok: true, view: STOPPED })
    renderWithIntl(<DjScreen venueId="vn_demo" initial={VIEW} />)
    await userEvent.click(
      within(screen.getAllByTestId('set-card')[0] as HTMLElement).getByTestId('card-played'),
    )
    await waitFor(() => expect(screen.getByTestId('pause-banner')).toBeTruthy())
  })
})

describe('the mark on a request', () => {
  it.each([
    ['set-card', { set: [request('sq_a', OPEN), request('sq_b')] }],
    ['queue-row', { queue: [request('sq_q1', OPEN), request('sq_q2')] }],
    ['greeting-card', { greetings: [greeting('sq_g1', OPEN), greeting('sq_g2')] }],
  ] as const)('is on the %s that needs a look, with its line, and on no other', (card, over) => {
    renderWithIntl(<DjScreen venueId="vn_demo" initial={{ ...VIEW, ...over }} />)
    const [marked, plain] = screen.getAllByTestId(card) as [HTMLElement, HTMLElement]
    expect(within(marked).getByTestId('payment-look').textContent).toBe('Card payment needs a look')
    expect(within(marked).getByTestId('payment-look-line')).toBeTruthy()
    expect(within(plain).queryByTestId('payment-look')).toBeNull()
  })
})
