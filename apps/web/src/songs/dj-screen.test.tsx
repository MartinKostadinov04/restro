// @vitest-environment jsdom
// The DJ's screen (#526), drawn with the real messages: what each tap sends, how many taps it takes
// (the ticket's Screen plan, counted here as trusted clicks and by `e2e/songs.spec.ts` on a real
// build), and what a role that may not work the door is shown (nothing, never a disabled button).

import { songSourceView } from '@restro/shell'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { DjRequest, DjView } from '@/server/songs/load'
import { renderWithIntl } from '@/test-utils'

import { DjScreen } from './dj-screen'

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
)
vi.mock('sonner', () => ({ toast }))
const actions = vi.hoisted(() => ({
  markPlayedAction: vi.fn(),
  markNotPlayedAction: vi.fn(),
  undoMarkAction: vi.fn(),
  answerGreetingAction: vi.fn(),
  answerBackingGreetingAction: vi.fn(),
  setDoorAction: vi.fn(),
  songQueueAction: vi.fn(),
}))
vi.mock('@/server/songs/actions', () => actions)

const request = (id: string, title: string | null, over: Partial<DjRequest> = {}): DjRequest => ({
  id,
  backingId: null,
  withDj: false,
  backingGreetings: [],
  title,
  artist: title === null ? null : 'An Artist',
  supporters: 1,
  isFree: false,
  guestName: null,
  greetingText: null,
  ...over,
})

/**
 * A greeting a backer bought on a song the DJ already has (D200, #1028): its own item, named by its
 * own `sb_` id, standing on a song in the DJ's set.
 */
const backing = (id: string, title: string, over: Partial<DjRequest> = {}): DjRequest =>
  request(id, title, { backingId: id, withDj: true, ...over })

const VIEW: DjView = {
  requestsOn: true,
  mayDoor: true,
  requestsOpen: true,
  autoStopped: false,
  awaitingSetSize: 3,
  toAnswer: [
    request('sq_g1', 'Gift song', { greetingText: 'For Maria' }),
    request('sq_g2', null, { greetingText: 'Cheers' }),
  ],
  set: [
    request('sq_a', 'Alpha', { supporters: 3 }),
    request('sq_b', 'Bravo', { greetingText: 'Happy birthday' }),
  ],
  greetings: [request('sq_r', null, { greetingText: 'Hello window table' })],
  queue: [request('sq_q1', 'Queue one'), request('sq_q2', 'Queue two')],
  waiting: 7,
  played: 48,
  undoMs: 60_000,
}

const VENUE = 'vn_demo'

/** Counts the clicks a person makes: a tap is one trusted click. */
function countTaps() {
  const count = { taps: 0 }
  document.addEventListener('click', () => (count.taps += 1), true)
  return count
}

beforeEach(() => {
  vi.clearAllMocks()
  const ok = { ok: true, details: {} }
  actions.markPlayedAction.mockResolvedValue(ok)
  actions.markNotPlayedAction.mockResolvedValue(ok)
  actions.undoMarkAction.mockResolvedValue(ok)
  actions.answerGreetingAction.mockResolvedValue(ok)
  actions.answerBackingGreetingAction.mockResolvedValue(ok)
  actions.setDoorAction.mockResolvedValue(ok)
  actions.songQueueAction.mockResolvedValue({ ok: true, view: VIEW })
})

describe('the DJ’s screen', () => {
  it('puts the night’s arithmetic on the door’s own line and nowhere else', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    expect(screen.getByTestId('door-meta').textContent).toContain('7 waiting · 48 played tonight')
    expect(screen.getByRole('button', { name: 'Close requests' })).toBeTruthy()
    expect(screen.queryByTestId('closed-banner')).toBeNull()
  })

  it('shows the greetings waiting, the set, the greetings to read and the queue by place', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    expect(screen.getAllByTestId('to-answer-row')).toHaveLength(2)
    expect(screen.getAllByTestId('set-card')).toHaveLength(2)
    expect(screen.getByTestId('greeting-card').textContent).toContain('Hello window table')
    const first = screen.getAllByTestId('queue-row')[0] as HTMLElement
    expect(first.textContent).toContain('1')
    expect(first.textContent).toContain('Queue one')
    // A greeting's words are on the card before they are read.
    const bravo = screen.getAllByTestId('set-card')[1] as HTMLElement
    expect(within(bravo).getByTestId('greeting-text').textContent).toContain('Happy birthday')
    expect((screen.getAllByTestId('set-card')[0] as HTMLElement).textContent).toContain('3 guests')
  })

  it('marks a song played in one tap, and the toast offers the Undo for the whole minute', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const count = countTaps()
    await user.click(
      within(screen.getAllByTestId('set-card')[0] as HTMLElement).getByTestId('card-played'),
    )
    expect(count.taps).toBe(1)
    expect(actions.markPlayedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_a',
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [text, options] = toast.success.mock.calls[0] as [
      string,
      { duration: number; action: { label: string; onClick: () => void } },
    ]
    expect(text).toBe('Marked played: Alpha')
    expect(options.duration).toBe(60_000)
    expect(options.action.label).toBe('Undo')
    options.action.onClick()
    await waitFor(() =>
      expect(actions.undoMarkAction).toHaveBeenCalledWith({
        venueId: VENUE,
        songRequestId: 'sq_a',
      }),
    )
  })

  it('refuses a song with a reason in two taps, with no Undo (the money goes back at once)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const count = countTaps()
    await user.click(
      within(screen.getAllByTestId('set-card')[0] as HTMLElement).getByTestId('card-not-played'),
    )
    await user.click(await screen.findByTestId('reason-not_in_library'))
    expect(count.taps).toBe(2)
    expect(actions.markNotPlayedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_a',
      reason: 'not_in_library',
    })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(toast.success.mock.calls[0]?.[1]).not.toHaveProperty('action')
  })

  it('refuses a greeting and keeps the song in two taps, approves it in one', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const row = screen.getAllByTestId('to-answer-row')[0] as HTMLElement
    const count = countTaps()
    await user.click(within(row).getByTestId('greeting-refuse'))
    await user.click(await screen.findByTestId('greeting-refuse-confirm'))
    expect(count.taps).toBe(2)
    expect(actions.answerGreetingAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_g1',
      approve: false,
    })
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Greeting refused. The song stays in the queue.',
        expect.anything(),
      ),
    )

    count.taps = 0
    await user.click(within(row).getByTestId('greeting-approve'))
    expect(count.taps).toBe(1)
    expect(actions.answerGreetingAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_g1',
      approve: true,
    })
  })

  it('a refused free-standing greeting says the request is closed and its money released', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const row = screen.getAllByTestId('to-answer-row')[1] as HTMLElement
    await user.click(within(row).getByTestId('greeting-refuse'))
    await user.click(await screen.findByTestId('greeting-refuse-confirm'))
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Greeting refused. The request is closed and its money released.',
        expect.anything(),
      ),
    )
  })

  // A greeting a backer bought (D200, #1028): its own item, its own target, and a refusal that says
  // what is true of a song already in the set — never "stays in the queue", where it is not.
  it("answers a backer's greeting by its own id, and its refusal keeps the song in the set", async () => {
    const user = userEvent.setup()
    const theirs = backing('sb_one', 'Bravo', { greetingText: 'For Nadia', guestName: 'Jana' })
    const view = { ...VIEW, toAnswer: [...VIEW.toAnswer, theirs] }
    // The screen reads the night again after every write, so the read has to hold this item too:
    // otherwise the row would leave the screen between the two taps below.
    actions.songQueueAction.mockResolvedValue({ ok: true, view })
    renderWithIntl(<DjScreen venueId={VENUE} initial={view} />)
    const rows = screen.getAllByTestId('to-answer-row')
    expect(rows).toHaveLength(3)
    const row = rows[2] as HTMLElement
    // Its own item, with its own words and the name this guest chose (D171).
    expect(row.getAttribute('data-request-id')).toBe('sb_one')
    expect(within(row).getByTestId('greeting-text').textContent).toContain('For Nadia')
    expect(row.textContent).toContain('Greeting with Bravo')
    expect(row.textContent).toContain('From Jana')

    const count = countTaps()
    await user.click(within(row).getByTestId('greeting-refuse'))
    await user.click(await screen.findByTestId('greeting-refuse-confirm'))
    expect(count.taps).toBe(2)
    // The backing's own command, and never the request's: the two are never read for each other.
    expect(actions.answerBackingGreetingAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songBackingId: 'sb_one',
      approve: false,
    })
    expect(actions.answerGreetingAction).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        'Greeting refused. The song stays in your set.',
        expect.anything(),
      ),
    )

    await user.click(within(row).getByTestId('greeting-approve'))
    expect(actions.answerBackingGreetingAction).toHaveBeenLastCalledWith({
      venueId: VENUE,
      songBackingId: 'sb_one',
      approve: true,
    })
  })

  // Two greetings on one song read as two items under the same heading, so each item's buttons are
  // described by that item's own words: "Approve greeting" twice would tell them apart for nobody.
  it("tells two greetings on one song apart for a screen reader, by each item's own words", () => {
    const askers = request('sq_b', 'Bravo', { greetingText: 'Happy birthday' })
    const theirs = backing('sb_one', 'Bravo', { greetingText: 'For Nadia' })
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, toAnswer: [askers, theirs] }} />)
    const described = screen.getAllByTestId('to-answer-row').map((row) => {
      const approve = within(row).getByTestId('greeting-approve')
      const words = document.getElementById(approve.getAttribute('aria-describedby') ?? '')
      return words?.textContent
    })
    expect(described[0]).toContain('Happy birthday')
    expect(described[1]).toContain('For Nadia')
    expect(
      within(screen.getAllByTestId('to-answer-row')[1] as HTMLElement)
        .getByTestId('greeting-refuse')
        .getAttribute('aria-describedby'),
    ).toBe('sb_one:words')
  })

  // "Your set" lists each greeting on a song with its own line: the asker's, and every one a backer
  // bought that the DJ has approved (D200).
  it('lists every greeting on a song in the set with its own line', () => {
    const card = request('sq_b', 'Bravo', {
      greetingText: 'Happy birthday',
      withDj: true,
      backingGreetings: ['For Nadia', 'And from Kiril'],
    })
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, set: [card] }} />)
    const lines = within(screen.getByTestId('set-card'))
      .getAllByTestId('greeting-text')
      .map((line) => line.textContent)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('Happy birthday')
    expect(lines[1]).toContain('For Nadia')
    expect(lines[2]).toContain('And from Kiril')
  })

  it('marks played a request further down the queue in two taps', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const count = countTaps()
    await user.click(
      within(screen.getAllByTestId('queue-row')[1] as HTMLElement).getByTestId('queue-menu'),
    )
    await user.click(await screen.findByTestId('queue-mark-played'))
    expect(count.taps).toBe(2)
    expect(actions.markPlayedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_q2',
    })
  })

  it('closes the door in one tap, and the toast’s Undo opens it again', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const count = countTaps()
    await user.click(screen.getByRole('button', { name: 'Close requests' }))
    expect(count.taps).toBe(1)
    expect(actions.setDoorAction).toHaveBeenCalledWith({ venueId: VENUE, open: false })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = toast.success.mock.calls[0]?.[1] as { action: { onClick: () => void } }
    options.action.onClick()
    await waitFor(() =>
      expect(actions.setDoorAction).toHaveBeenLastCalledWith({ venueId: VENUE, open: true }),
    )
  })

  it('says why a write was refused and names the fix, in an error toast that stays', async () => {
    const user = userEvent.setup()
    actions.markPlayedAction.mockResolvedValue({ ok: false, error: 'request_settled' })
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    await user.click(
      within(screen.getAllByTestId('set-card')[0] as HTMLElement).getByTestId('card-played'),
    )
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This request is already done.',
        expect.objectContaining({ duration: Number.POSITIVE_INFINITY, closeButton: true }),
      ),
    )
  })

  it('shows one banner while requests are closed, and no button to a role without the pause', () => {
    renderWithIntl(
      <DjScreen venueId={VENUE} initial={{ ...VIEW, requestsOpen: false, mayDoor: false }} />,
    )
    expect(screen.getAllByTestId('closed-banner')).toHaveLength(1)
    expect(screen.queryByTestId('door-toggle')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open requests' })).toBeNull()
    // The numbers are still there to read.
    expect(screen.getByTestId('door-meta').textContent).toContain('7 waiting')
  })

  it('invites the next action when there is nothing yet', () => {
    renderWithIntl(
      <DjScreen
        venueId={VENUE}
        initial={{
          ...VIEW,
          requestsOpen: false,
          toAnswer: [],
          set: [],
          greetings: [],
          queue: [],
          waiting: 0,
          played: 0,
        }}
      />,
    )
    expect(screen.getByTestId('dj-empty').textContent).toContain('No requests yet')
    expect(screen.getByTestId('dj-empty').textContent).toContain('Open requests')
  })

  it('says how many more are waiting than the queue lists', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, waiting: 7 + 20 }} />)
    expect(screen.getByTestId('queue-more').textContent).toContain(
      '20 more requests are not shown.',
    )
  })

  it('is written in Bulgarian too, with no "round" and no "кръг" anywhere', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />, { locale: 'bg' })
    expect(screen.getByTestId('door-meta').textContent).toContain('7 чакат · 48 пуснати тази вечер')
    expect(screen.getByRole('button', { name: 'Спри заявките' })).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/кръг|round/i)
  })
})

describe('the DJ’s screen: the provider’s mark (D182 point 6)', () => {
  const MARK = 'song-source-mark'
  const SECTIONS = ['to-answer', 'set', 'greetings', 'queue']
  const mark = () => screen.getAllByTestId(MARK)

  it('shows the mark exactly once, linked out, with the shell’s own file for each scheme', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    expect(mark()).toHaveLength(1)
    const { mark: art, markHref } = songSourceView()
    const link = mark()[0] as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(markHref)
    expect(markHref.startsWith('https://')).toBe(true)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    // The shell maps the dark-coloured file to the light scheme on purpose: the file is chosen by
    // the shell's field, never by its name. The light image hides under `.dark`, the dark one shows.
    const [light, dark] = Array.from(link.querySelectorAll('img'))
    expect(light?.getAttribute('src')).toBe(art.src)
    expect(light?.className).toContain('dark:hidden')
    expect(dark?.getAttribute('src')).toBe(art.srcDark)
    expect(dark?.className).toContain('dark:block')
    expect(light?.getAttribute('alt')).toBe('developed with YouTube')
  })

  const NONE = { toAnswer: [], set: [], greetings: [], queue: [] }
  const tied = request('sq_t', 'Tied song', { greetingText: 'Hi' })
  const untied = request('sq_u', null, { greetingText: 'Cheers' })

  it.each([
    ['only the set', { set: [request('sq_a', 'Alpha')] }],
    ['only the queue', { queue: [request('sq_q', 'Queue one')] }],
    ['only a greeting with a song tied to it, waiting to be answered', { toAnswer: [tied] }],
    ['the set and the greetings with an empty queue', { set: VIEW.set, greetings: VIEW.greetings }],
  ] as const)('shows the mark on a night of %s', (_name, over) => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, ...NONE, ...over, waiting: 1 }} />)
    expect(mark()).toHaveLength(1)
  })

  it.each([
    ['only free-standing greetings', { greetings: [untied] }],
    ['only an untied greeting waiting to be answered', { toAnswer: [untied] }],
  ] as const)(
    'shows no mark on a night of %s: no title of the provider is on it',
    (_name, over) => {
      renderWithIntl(
        <DjScreen venueId={VENUE} initial={{ ...VIEW, ...NONE, ...over, waiting: 1 }} />,
      )
      expect(screen.queryAllByTestId(MARK)).toHaveLength(0)
      expect(document.querySelectorAll('img')).toHaveLength(0)
    },
  )

  it('puts the mark last, at the foot of the screen, below the DJ’s work (D107, D123)', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const screenEl = screen.getByTestId('dj-screen')
    const last = screenEl.lastElementChild
    expect(last).not.toBeNull()
    expect(last?.getAttribute('data-testid')).toBe('song-source-mark-block')
    // And nothing the DJ works comes after it: the queue is the last section above the mark.
    const queue = screen.getByTestId('queue')
    expect(queue.compareDocumentPosition(last as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('never puts the mark in a section, a row, a card or a list item', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    for (const id of SECTIONS) {
      expect(within(screen.getByTestId(id)).queryAllByTestId(MARK), id).toHaveLength(0)
      expect(screen.getByTestId(id).querySelector('img'), id).toBeNull()
    }
    for (const id of ['to-answer-row', 'set-card', 'greeting-card', 'queue-row']) {
      for (const row of screen.getAllByTestId(id)) expect(row.querySelector('img'), id).toBeNull()
    }
    for (const item of document.querySelectorAll('li')) {
      expect(item.querySelector('img')).toBeNull()
    }
    expect(document.querySelectorAll('img')).toHaveLength(2)
  })

  it('shows no mark in the empty state, where nothing from the provider is shown', () => {
    renderWithIntl(
      <DjScreen
        venueId={VENUE}
        initial={{ ...VIEW, toAnswer: [], set: [], greetings: [], queue: [], waiting: 0 }}
      />,
    )
    expect(screen.getByTestId('dj-empty')).toBeTruthy()
    expect(screen.queryAllByTestId(MARK)).toHaveLength(0)
    expect(document.querySelectorAll('img')).toHaveLength(0)
  })
})
