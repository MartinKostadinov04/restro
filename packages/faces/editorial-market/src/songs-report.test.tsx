// @vitest-environment jsdom
// The guest's own report on his request, on the request's own row (#530, row 1.18; D72, D165). What
// is proved, in both languages where the words matter:
//   - the list of reasons follows the request's **kind** and never its money state;
//   - nothing inside the block promises a time, in either language and in every state it draws;
//   - the open line appears only once the server reads the report back (D72), never on the tap;
//   - the focus goes to the list's heading, back to the button on Close, and to the read-back line
//     when the report arrives, because the list and the button go with it (#763's lesson);
//   - the button is offered on every stage but the card step, and never once a report exists;
//   - a refused report keeps the list open and the focus on the reason he tapped, and its sentence
//     is never drawn beside a report the row can already read back.
import {
  type Locale,
  type SongReportReason,
  type SongsBinding,
  type SongsState,
  stringsFor,
} from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketSongs } from './songs'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const LANGUAGES: readonly (readonly [string, Locale])[] = [
  ['English', 'en_US'],
  ['Bulgarian', 'bg_BG'],
]

/** Anything that would read as a promise about when an answer comes (row 1.18, D165). */
const TIME_WORDS = /soon|shortly|within|minute|hour|скоро|минут|час/i

const STATE: SongsState = {
  venueName: 'Songs Club',
  door: 'open',
  price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
  tiedGreetings: true,
  freeStandingGreetings: true,
  freeTiedGreetings: false,
  freeStandaloneGreetings: false,
  freeRequests: false,
  livePaid: [],
  showNames: true,
  releaseMinutes: 90,
  timeZone: 'Europe/Sofia',
  canPay: true,
  mine: [],
}

type Mine = SongsState['mine'][number]

/** One of his own requests: a paid song, held and waiting, with nothing reported yet. */
const request = (over: Partial<Mine> = {}): Mine => ({
  id: 'sq_0123456789abcdefABCDEF' as Mine['id'],
  kind: 'song',
  title: 'Song A',
  artist: 'Artist A',
  isFree: false,
  // Their own ask, which the request's kind is not once another guest has paid for the same song
  // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
  ownFree: over.isFree ?? false,
  status: 'waiting',
  place: 3,
  greeting: null,
  greetingResent: false,
  ahead: null,
  moneyState: 'held',
  reason: null,
  amountMinor: 500,
  currency: 'EUR',
  canWithdraw: false,
  withdrawn: false,
  moneyWasHeld: true,
  report: null,
  canReport: true,
  ...over,
})

const binding = (over: Partial<SongsBinding> = {}): SongsBinding => ({
  stage: 'ready',
  state: STATE,
  retry: vi.fn(),
  query: '',
  setQuery: vi.fn(),
  searchStatus: 'idle',
  hits: [],
  narrowed: false,
  searchWider: vi.fn(),
  picked: null,
  pick: vi.fn(),
  name: '',
  setName: vi.fn(),
  email: '',
  setEmail: vi.fn(),
  greeting: '',
  setGreeting: vi.fn(),
  standaloneGreeting: '',
  setStandaloneGreeting: vi.fn(),
  askGreeting: vi.fn(),
  resendGreeting: vi.fn(),
  sentGreetingWords: () => undefined,
  resendTiedGreeting: vi.fn(),
  resendingTied: null,
  buyGreeting: vi.fn(),
  ask: vi.fn(),
  asking: false,
  refusal: null,
  joined: null,
  withDj: null,
  withdraw: vi.fn(),
  withdrawing: null,
  queue: null,
  support: vi.fn(),
  supporting: null,
  report: vi.fn(),
  reporting: null,
  reportRefusal: null,
  payment: null,
  ...over,
})

function draw(locale: Locale, row: Mine, over: Partial<SongsBinding> = {}) {
  const state: SongsState = { ...STATE, mine: [row] }
  const view = { ...richView(), locale }
  const result = render(<EditorialMarketSongs view={view} songs={binding({ state, ...over })} />)
  return {
    ...result,
    /** The same screen again, with a changed row or binding: what a fresh reading brings. */
    again: (nextRow: Mine, nextOver: Partial<SongsBinding> = {}) =>
      result.rerender(
        <EditorialMarketSongs
          view={view}
          songs={binding({ state: { ...STATE, mine: [nextRow] }, ...over, ...nextOver })}
        />,
      ),
  }
}

const block = () => screen.getByTestId('song-report')
const openList = () => fireEvent.click(screen.getByTestId('song-report-open'))
const reasons = () =>
  screen.queryAllByTestId('song-report-reason').map((node) => node.getAttribute('data-reason'))

/** A filed report, as the server reads it back on the row. */
const filed = (over: Partial<NonNullable<Mine['report']>> = {}): Mine['report'] => ({
  state: 'open',
  reason: 'song',
  reply: null,
  ...over,
})

describe.each(LANGUAGES)('the reason list in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('follows the request’s kind, and drops money only where the request was free', () => {
    // A song with no greeting: there is no greeting of his to have been read wrong.
    draw(locale, request())
    openList()
    expect(reasons()).toEqual(['song', 'money', 'other'])
    cleanup()

    // A song with a tied greeting adds it, in Menu design's own order.
    draw(locale, request({ greeting: 'approved' }))
    openList()
    expect(reasons()).toEqual(['song', 'greeting', 'money', 'other'])
    cleanup()

    // A greeting on its own has no song that could have not played.
    draw(locale, request({ kind: 'greeting', title: null, artist: null, greeting: 'approved' }))
    openList()
    expect(reasons()).toEqual(['greeting', 'money', 'other'])
    cleanup()

    // A free request took no money, so none can have been taken wrongly.
    draw(locale, request({ isFree: true, moneyState: null, amountMinor: 0, moneyWasHeld: false }))
    openList()
    expect(reasons()).toEqual(['song', 'other'])
  })

  it('reads the request’s kind and never its money state', () => {
    // The same song, held and captured: the money's own state changes nothing in the list.
    for (const moneyState of ['held', 'captured', 'released', 'cancelling']) {
      draw(locale, request({ moneyState, status: 'played' }))
      openList()
      expect(reasons()).toEqual(['song', 'money', 'other'])
      cleanup()
    }
  })

  it('says each reason in Menu design’s own words', () => {
    draw(locale, request({ greeting: 'approved' }))
    openList()
    expect(screen.getByRole('heading', { name: words.report.heading })).toBeTruthy()
    for (const reason of ['song', 'greeting', 'money', 'other'] satisfies SongReportReason[]) {
      expect(block().textContent).toContain(words.report.reasons[reason])
    }
    expect(block().textContent).toContain(words.report.close)
  })
})

describe.each(LANGUAGES)('what the block says in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('promises no time, in any state it draws', () => {
    // The button alone.
    draw(locale, request())
    expect(block().textContent ?? '').not.toMatch(TIME_WORDS)
    // The list, open, with every reason on it.
    openList()
    expect(block().textContent ?? '').not.toMatch(TIME_WORDS)
    cleanup()

    // Filed and open: the line names where the reply will show, never when.
    draw(locale, request({ canReport: false, report: filed() }))
    expect(block().textContent ?? '').not.toMatch(TIME_WORDS)
    cleanup()

    // Closed, with the venue's reply.
    draw(
      locale,
      request({ canReport: false, report: filed({ state: 'closed', reply: 'We checked.' }) }),
    )
    expect(block().textContent ?? '').not.toMatch(TIME_WORDS)
    cleanup()

    // Refused: the sentence that says he already reported it.
    draw(locale, request(), {
      reportRefusal: { requestId: request().id, code: 'report_open' },
    })
    expect(block().textContent ?? '').not.toMatch(TIME_WORDS)
    // The hold's own ninety minutes stand elsewhere on the screen by design, so the check above is
    // the block's subtree and not the page: this proves the page would have failed it.
    expect(document.body.textContent ?? '').toMatch(TIME_WORDS)
  })

  it('draws the open line only once the server reads the report back (D72)', () => {
    const report = vi.fn()
    const { again } = draw(locale, request(), { report })
    openList()
    fireEvent.click(screen.getAllByTestId('song-report-reason')[0] as HTMLElement)
    expect(report).toHaveBeenCalledWith(request().id, 'song')
    // Sent, and nothing read back yet: no line, and nothing claims the report exists.
    expect(screen.queryByTestId('song-report-filed')).toBeNull()
    expect(block().textContent ?? '').not.toContain(words.report.open(words.report.reasons.song))

    // The next reading brings it back, and the line is drawn from that and from nothing else.
    again(request({ canReport: false, report: filed() }))
    expect(screen.getByTestId('song-report-filed').textContent).toBe(
      words.report.open(words.report.reasons.song),
    )
    expect(screen.getByTestId('song-report-filed').getAttribute('role')).toBe('status')
  })

  it('frames the venue’s reply once the report is closed, and drops the open line', () => {
    const reply = 'The DJ’s list shows it played, and the money was never taken.'
    draw(locale, request({ canReport: false, report: filed({ state: 'closed', reply }) }))
    expect(screen.queryByTestId('song-report-filed')).toBeNull()
    const closed = screen.getByTestId('song-report-reply')
    expect(closed.textContent).toContain(words.report.replied)
    expect(closed.textContent).toContain(reply)
    // The reply is not a live region: it is read where it stands.
    expect(closed.querySelector('[role="status"]')).toBeNull()
  })

  it('shows the busy word on the reason he tapped while it is in flight', () => {
    draw(locale, request(), { reporting: request().id })
    openList()
    const tapped = screen.getAllByTestId('song-report-reason')[0] as HTMLElement
    fireEvent.click(tapped)
    expect(tapped.textContent).toBe(words.decide.sending)
    expect(tapped.getAttribute('aria-busy')).toBe('true')
    // Never disabled: a disabled button loses the focus the guest put on it.
    expect(tapped.hasAttribute('disabled')).toBe(false)
  })
})

describe('the button', () => {
  it('is offered on every stage but the card step', () => {
    const stages: readonly (readonly [string, Partial<Mine>])[] = [
      ['waiting', { status: 'waiting', moneyState: 'held' }],
      ['with_dj', { status: 'with_dj', moneyState: 'held' }],
      ['played', { status: 'played', moneyState: 'captured' }],
      ['ended', { status: 'not_played', moneyState: 'released' }],
    ]
    for (const [name, over] of stages) {
      draw('en_US', request(over))
      expect(screen.getByTestId('song-request').getAttribute('data-stage'), name).toBe(name)
      expect(screen.queryByTestId('song-report-open'), name).not.toBeNull()
      cleanup()
    }
    // The card step: nothing has happened yet, and a hold is not money taken.
    draw('en_US', request({ status: 'waiting', moneyState: 'awaiting_guest' }))
    expect(screen.getByTestId('song-request').getAttribute('data-stage')).toBe('card')
    expect(screen.queryByTestId('song-report-open')).toBeNull()
    expect(screen.queryByTestId('song-report')).toBeNull()
  })

  it('is gone for good once a report exists, open or closed', () => {
    for (const report of [
      filed(),
      filed({ state: 'reviewing' }),
      filed({ state: 'closed', reply: 'We checked.' }),
    ]) {
      draw('en_US', request({ canReport: false, report }))
      expect(screen.queryByTestId('song-report-open')).toBeNull()
      cleanup()
      // Even where the server said he may: the row never draws a button beside its own report.
      draw('en_US', request({ canReport: true, report }))
      expect(screen.queryByTestId('song-report-open')).toBeNull()
      cleanup()
    }
  })

  it('is not offered on a request they only added an ask to (the report is the asker’s)', () => {
    // What the read gives a guest: no report of their own, and no offer to make one.
    draw('en_US', request({ canReport: false, report: null }))
    expect(screen.queryByTestId('song-report')).toBeNull()
  })
})

describe('the focus', () => {
  it('goes to the heading, back to the button, and to the line the report is read back on', () => {
    const { again } = draw('en_US', request())
    openList()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 3 }))

    fireEvent.click(screen.getByTestId('song-report-close'))
    expect(document.activeElement).toBe(screen.getByTestId('song-report-open'))

    // Filed: the list and the button go, so the focus follows the line that replaces them.
    openList()
    again(request({ canReport: false, report: filed() }))
    expect(document.activeElement).toBe(screen.getByTestId('song-report-filed'))
  })

  it('stays on the reason he tapped when the report is refused, with the list still open', () => {
    const { again } = draw('en_US', request(), { reporting: request().id })
    openList()
    const tapped = screen.getAllByTestId('song-report-reason')[0] as HTMLElement
    tapped.focus()
    fireEvent.click(tapped)
    expect(document.activeElement).toBe(tapped)

    // The answer: refused. The list stays open and the focus stays where he put it.
    again(request(), {
      reporting: null,
      reportRefusal: { requestId: request().id, code: 'report_open' },
    })
    expect(screen.queryByTestId('song-report-list')).not.toBeNull()
    expect(document.activeElement).toBe(screen.getAllByTestId('song-report-reason')[0])
  })
})

describe.each(LANGUAGES)('a refused report in %s', (_name, locale) => {
  const words = stringsFor(locale).songs

  it('says so on the request’s own row, and goes once the row reads a report back', () => {
    const id = request().id
    const { again } = draw(locale, request(), {
      reportRefusal: { requestId: id, code: 'report_open' },
    })
    const said = screen.getByTestId('song-report-refusal')
    expect(said.textContent).toBe(words.report.alreadyReported)
    expect(said.getAttribute('role')).toBe('alert')

    // `report_open` is refused because the server already holds his report: the next reading brings
    // it back, and the row then shows the open line alone.
    again(request({ canReport: false, report: filed() }), {
      reportRefusal: { requestId: id, code: 'report_open' },
    })
    expect(screen.queryByTestId('song-report-refusal')).toBeNull()
    expect(screen.getByTestId('song-report-filed').textContent).toBe(
      words.report.open(words.report.reasons.song),
    )
  })

  it('is never drawn beside the venue’s reply either', () => {
    const id = request().id
    draw(
      locale,
      request({ canReport: false, report: filed({ state: 'closed', reply: 'Sorted.' }) }),
      {
        reportRefusal: { requestId: id, code: 'report_open' },
      },
    )
    expect(screen.queryByTestId('song-report-refusal')).toBeNull()
    expect(screen.getByTestId('song-report-reply').textContent).toContain(words.report.replied)
  })

  it('stays on its own row: another request’s refusal says nothing here', () => {
    draw(locale, request(), {
      reportRefusal: { requestId: 'sq_zzzzzzzzzzzzzzzzzzzzzz', code: 'report_open' },
    })
    expect(screen.queryByTestId('song-report-refusal')).toBeNull()
  })
})
