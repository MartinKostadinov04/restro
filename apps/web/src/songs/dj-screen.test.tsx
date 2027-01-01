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
  setDoorAction: vi.fn(),
  songQueueAction: vi.fn(),
}))
vi.mock('@/server/songs/actions', () => actions)

const request = (id: string, title: string | null, over: Partial<DjRequest> = {}): DjRequest => ({
  id,
  withDj: false,
  kind: 'song',
  title,
  artist: title === null ? null : 'An Artist',
  supporters: 1,
  isFree: false,
  guestName: null,
  greetingText: null,
  attachedTo: null,
  ...over,
})

/**
 * A greeting order of its own (D203): its own `sq_` id, its own words, no title of a song's, and
 * at most one song of this guest's own it asks to be read with.
 */
const greeting = (id: string, words: string, over: Partial<DjRequest> = {}): DjRequest =>
  request(id, null, { kind: 'greeting', greetingText: words, ...over })

/** The song a greeting names, as the tray card reads it: a request to the DJ and nothing more. */
const withSong = (songRequestId: string, title: string) => ({
  songRequestId,
  title,
  artist: 'An Artist',
})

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
  set: [request('sq_a', 'Alpha', { supporters: 3 }), request('sq_b', 'Bravo')],
  greetings: [
    greeting('sq_r', 'Hello window table'),
    greeting('sq_g1', 'For Maria', { attachedTo: withSong('sq_b', 'Bravo') }),
  ],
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

  it('shows the set, the tray of greetings and the queue by place', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    expect(screen.getAllByTestId('set-card')).toHaveLength(2)
    const cards = screen.getAllByTestId('greeting-card')
    expect(cards).toHaveLength(2)
    // The tray is oldest first and not a ranked queue (D203), so no card carries a place number.
    expect((cards[0] as HTMLElement).textContent).toContain('Hello window table')
    const first = screen.getAllByTestId('queue-row')[0] as HTMLElement
    expect(first.textContent).toContain('1')
    expect(first.textContent).toContain('Queue one')
    expect((screen.getAllByTestId('set-card')[0] as HTMLElement).textContent).toContain('3 guests')
  })

  // A greeting is its own order (D203), so its words are on its own card and never on the card of
  // the song it names: the DJ answers each on the card it belongs to, and the song's two taps are
  // about the song alone.
  it('keeps every greeting’s words off the cards of the songs in the set', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    for (const card of screen.getAllByTestId('set-card')) {
      expect(within(card).queryByTestId('greeting-text')).toBeNull()
      expect(card.textContent).not.toContain('For Maria')
    }
    const named = screen.getAllByTestId('greeting-card')[1] as HTMLElement
    expect(within(named).getByTestId('greeting-text').textContent).toContain('For Maria')
  })

  // The song a greeting asks to be read with, where the guest named one: on the greeting's own
  // card, as a note to the DJ (D203). A greeting read on its own names nothing.
  it('names the song a greeting asks to be read with, and nothing on one of its own', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const cards = screen.getAllByTestId('greeting-card')
    expect(within(cards[1] as HTMLElement).getByTestId('greeting-with').textContent).toBe(
      'With Bravo',
    )
    expect(within(cards[0] as HTMLElement).queryByTestId('greeting-with')).toBeNull()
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

  // The same two taps as a song's (D203): "Read out" is the greeting's said-mark, which is what
  // takes its money, and "Won't read" is its refusal. There is no approve-and-refuse pair of its
  // own any more, and no third command: the greeting's own `sq_` id goes to the song's marks.
  it('marks a greeting read out in one tap, by its own id', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const card = screen.getAllByTestId('greeting-card')[0] as HTMLElement
    const count = countTaps()
    await user.click(within(card).getByTestId('card-played'))
    expect(count.taps).toBe(1)
    expect(actions.markPlayedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_r',
    })
  })

  it('takes "won’t read" in two taps, with one of the two reasons that mean something for words', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const card = screen.getAllByTestId('greeting-card')[0] as HTMLElement
    const count = countTaps()
    await user.click(within(card).getByTestId('card-not-played'))
    // A greeting is not in anybody's library and cannot have played a moment ago, so its menu
    // offers the two reasons that are about words.
    expect(screen.queryByTestId('reason-not_in_library')).toBeNull()
    await user.click(await screen.findByTestId('reason-not_for_tonight'))
    expect(count.taps).toBe(2)
    expect(actions.markNotPlayedAction).toHaveBeenCalledWith({
      venueId: VENUE,
      songRequestId: 'sq_r',
      reason: 'not_for_tonight',
    })
  })

  // #1088: the refusal's toast says the money is released only where the mark let some go, and the
  // screen reads that from the command's answer (`details.released`), never from the row's
  // `isFree`. Each row below sets the two against each other, so a toast worded from the flag fails.
  it.each([
    [
      'a song asked free that holds money',
      'song',
      true,
      1,
      'Marked as not played: Alpha. The money is released.',
    ],
    ['a song asked free with nothing on it', 'song', true, 0, 'Marked as not played: Alpha'],
    ['a paid song whose money was already gone', 'song', false, 0, 'Marked as not played: Alpha'],
    ['a paid song', 'song', false, 1, 'Marked as not played: Alpha. The money is released.'],
    [
      'a greeting flagged free that holds money',
      'greeting',
      true,
      1,
      'Greeting marked as not read out. The money is released.',
    ],
    ['a greeting with nothing on it', 'greeting', false, 0, 'Greeting marked as not read out.'],
  ] as const)(
    'words the refusal of %s from what the command released',
    async (_, kind, isFree, released, text) => {
      const user = userEvent.setup()
      actions.markNotPlayedAction.mockResolvedValue({ ok: true, details: { released } })
      const view: DjView =
        kind === 'song'
          ? { ...VIEW, set: [request('sq_a', 'Alpha', { isFree })] }
          : { ...VIEW, greetings: [greeting('sq_r', 'Hello window table', { isFree })] }
      renderWithIntl(<DjScreen venueId={VENUE} initial={view} />)
      const card = screen.getAllByTestId(
        kind === 'song' ? 'set-card' : 'greeting-card',
      )[0] as HTMLElement
      await user.click(within(card).getByTestId('card-not-played'))
      await user.click(await screen.findByTestId('reason-not_my_set'))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(toast.success.mock.calls[0]?.[0]).toBe(text)
    },
  )

  it('words a greeting’s read-out and its Undo as a greeting’s, with no song name', async () => {
    const user = userEvent.setup()
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const card = screen.getAllByTestId('greeting-card')[0] as HTMLElement
    await user.click(within(card).getByTestId('card-played'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [text, options] = toast.success.mock.calls[0] as [
      string,
      { action: { onClick: () => void } },
    ]
    expect(text).toBe('Greeting marked read out')
    options.action.onClick()
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith(
        'Mark undone: the greeting is back with you',
        expect.anything(),
      ),
    )
  })

  // #1214: an undo can end the request instead (the hold was gone), and the answer says which.
  it.each([
    ['song', 'waiting', 'en', 'Mark undone: Alpha'],
    [
      'song',
      'released',
      'en',
      'Mark undone, but Alpha is no longer requested. No money was taken.',
    ],
    ['greeting', 'waiting', 'en', 'Mark undone: the greeting is back with you'],
    [
      'greeting',
      'released',
      'en',
      'Mark undone, but the greeting is no longer requested. No money was taken.',
    ],
    ['song', 'waiting', 'bg', 'Отметката е отменена: Alpha'],
    [
      'song',
      'released',
      'bg',
      'Отметката е отменена, но заявката за Alpha приключи. Не са взети пари.',
    ],
    ['greeting', 'waiting', 'bg', 'Отметката е отменена: поздравът е пак при вас'],
    [
      'greeting',
      'released',
      'bg',
      'Отметката е отменена, но заявката за поздрава приключи. Не са взети пари.',
    ],
  ] as const)('words the Undo of a %s that is %s (%s)', async (kind, status, locale, text) => {
    const user = userEvent.setup()
    actions.undoMarkAction.mockResolvedValue({ ok: true, details: { status } })
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />, { locale })
    const card = screen.getAllByTestId(
      kind === 'song' ? 'set-card' : 'greeting-card',
    )[0] as HTMLElement
    await user.click(within(card).getByTestId('card-played'))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const [, options] = toast.success.mock.calls[0] as [string, { action: { onClick: () => void } }]
    options.action.onClick()
    await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith(text, expect.anything()))
  })

  it('names each greeting’s read-out button, and describes both of its buttons by its words', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={VIEW} />)
    const card = screen.getAllByTestId('greeting-card')[0] as HTMLElement
    const said = within(card).getByRole('button', { name: 'Read out this greeting' })
    const words = within(card).getByTestId('greeting-text')
    expect(said.getAttribute('aria-describedby')).toBe(words.id)
    expect(within(card).getByTestId('card-not-played').getAttribute('aria-describedby')).toBe(
      words.id,
    )
    expect(words.id).not.toBe('')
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

  // The night's figure is songs alone (D203), so what the queue does not show is counted against
  // the songs on the screen — the set and the queue — and never against the tray of greetings.
  it('says how many more are waiting than the queue lists', () => {
    const songs = VIEW.set.length + VIEW.queue.length
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, waiting: songs + 20 }} />)
    expect(screen.getByTestId('queue-more').textContent).toContain(
      '20 more requests are not shown.',
    )
  })

  it('counts no greeting against that figure, however full the tray is', () => {
    const songs = VIEW.set.length + VIEW.queue.length
    const tray = Array.from({ length: 5 }, (_, index) =>
      greeting('sq_t' + String(index), 'Words ' + String(index)),
    )
    renderWithIntl(
      <DjScreen venueId={VENUE} initial={{ ...VIEW, greetings: tray, waiting: songs + 20 }} />,
    )
    expect(screen.getAllByTestId('greeting-card')).toHaveLength(5)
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
  const SECTIONS = ['set', 'greetings', 'queue']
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

  const NONE = { set: [], greetings: [], queue: [] }
  const named = greeting('sq_t', 'Hi', { attachedTo: withSong('sq_s', 'Tango') })
  const alone = greeting('sq_u', 'Cheers')

  it.each([
    ['only the set', { set: [request('sq_a', 'Alpha')] }],
    ['only the queue', { queue: [request('sq_q', 'Queue one')] }],
    ['only a greeting that names the song it asks to be read with', { greetings: [named] }],
    ['the set and the greetings with an empty queue', { set: VIEW.set, greetings: VIEW.greetings }],
  ] as const)('shows the mark on a night of %s', (_name, over) => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...VIEW, ...NONE, ...over, waiting: 1 }} />)
    expect(mark()).toHaveLength(1)
  })

  it.each([['only greetings read on their own', { greetings: [alone] }]] as const)(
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
    for (const id of ['set-card', 'greeting-card', 'queue-row']) {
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
        initial={{ ...VIEW, set: [], greetings: [], queue: [], waiting: 0 }}
      />,
    )
    expect(screen.getByTestId('dj-empty')).toBeTruthy()
    expect(screen.queryAllByTestId(MARK)).toHaveLength(0)
    expect(document.querySelectorAll('img')).toHaveLength(0)
  })
})

// With 'Take song requests' off (#1225), the screen says where the switch is, and links there only
// for whoever may change it.
describe('the DJ’s screen: song requests switched off', () => {
  const OFF: DjView = { ...VIEW, requestsOn: false, requestsOpen: false }
  const NOTHING = { set: [], greetings: [], queue: [], waiting: 0 }
  const banner = () => screen.getByTestId('closed-banner')

  it('links to the settings for a person who may change the switch', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...OFF, mayChangeSetting: true }} />)
    expect(banner().querySelector('p')?.textContent).toBe(
      'Song requests are switched off. Nobody can open them until you switch on “Take song requests”.',
    )
    const link = within(banner()).getByRole('link', { name: 'Song request settings' })
    expect(link.getAttribute('href')).toBe(`/venues/${VENUE}/songs/settings`)
  })

  it('tells anyone else who can switch it on, with no link', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={OFF} />)
    expect(banner().textContent).toBe(
      'Song requests are switched off. Someone whose role includes the song settings can switch on “Take song requests” in Song request settings.',
    )
    expect(within(banner()).queryByRole('link')).toBeNull()
  })

  it.each([
    [
      true,
      'Заявките за песни са изключени. Никой не може да ги отвори, докато не включите „Приемай заявки за песни“.',
      'Настройки на заявките за песни',
    ],
    [
      false,
      'Заявките за песни са изключени. Човек, чиято роля включва настройките за песните, може да включи „Приемай заявки за песни“ в „Настройки на заявките за песни“.',
      '',
    ],
  ])('says it in Bulgarian (may change: %s)', (mayChangeSetting, text, link) => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...OFF, mayChangeSetting }} />, {
      locale: 'bg',
    })
    expect(banner().textContent).toBe(text + link)
  })

  // The switch does not close a door already open, so the banner cannot wait for the door.
  it('says so while the door is still open', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...OFF, requestsOpen: true }} />)
    expect(banner().textContent).toContain('Song requests are switched off.')
  })

  it('shows the empty state’s title only', () => {
    renderWithIntl(<DjScreen venueId={VENUE} initial={{ ...OFF, ...NOTHING }} />)
    expect(screen.getByTestId('dj-empty').textContent).toBe('No requests yet')
  })

  it('keeps the empty state’s invitation while the switch is on', () => {
    renderWithIntl(
      <DjScreen venueId={VENUE} initial={{ ...VIEW, ...NOTHING, requestsOpen: false }} />,
    )
    expect(screen.getByTestId('dj-empty').textContent).toContain(
      'Open requests so guests can ask for songs.',
    )
  })

  it('takes who may change it from each refresh', async () => {
    const user = userEvent.setup()
    actions.songQueueAction.mockResolvedValue({
      ok: true,
      view: { ...OFF, mayChangeSetting: true },
    })
    renderWithIntl(<DjScreen venueId={VENUE} initial={OFF} />)
    await user.click(
      within(screen.getAllByTestId('set-card')[0] as HTMLElement).getByTestId('card-played'),
    )
    await waitFor(() => expect(within(banner()).getByRole('link')).toBeTruthy())
  })

  it('names the switch in the refusal of a tap on Open requests', async () => {
    const user = userEvent.setup()
    actions.setDoorAction.mockResolvedValue({ ok: false, error: 'requests_off' })
    renderWithIntl(<DjScreen venueId={VENUE} initial={OFF} />)
    await user.click(screen.getByRole('button', { name: 'Open requests' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        '“Take song requests” is switched off in Song request settings. It has to be switched on first.',
        expect.anything(),
      ),
    )
  })
})
