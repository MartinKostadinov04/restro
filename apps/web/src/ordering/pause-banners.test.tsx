// @vitest-environment jsdom
// Restro's own pause (RR-58, D120): nobody at the venue can lift it, so only the Restro team's
// session sees its button, and tapping it lifts as the team. A staff pause keeps its own button.

import { stringsFor } from '@restro/shell'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PauseBanner, TonightView } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { PauseBanners } from './pause-banners'
import { RunProvider } from './run'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const liftRestroPauseAction = vi.hoisted(() => vi.fn())
const liftOrderingAction = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/actions', () => ({
  liftOrderingAction,
  liftRestroPauseAction,
  pauseOrderingAction: vi.fn(),
}))

const VENUE = 'vn_0123456789ABCDEFGHIJKL'
const restro: PauseBanner = {
  id: 'pa_restro',
  kind: 'restro',
  barId: null,
  barName: null,
  who: null,
  restroTeam: false,
  at: '21:10',
  cause: 'pos_unreachable',
}

function draw(over: Partial<TonightView>, locale: 'en' | 'bg' = 'en') {
  return renderBanner(over, locale)
}

function renderBanner(over: Partial<TonightView>, locale: 'en' | 'bg') {
  const view = {
    venueId: VENUE,
    source: 'Mistral',
    device: false,
    operator: false,
    paying: null,
    banners: [restro],
    can: canOf(['tonight.pause_lift']),
    ...over,
  } as unknown as TonightView
  return renderWithIntl(
    <RunProvider>
      <PauseBanners view={view} />
    </RunProvider>,
    { locale },
  )
}

describe('the banner of a Restro pause', () => {
  beforeEach(() => {
    toast.mockClear()
    liftRestroPauseAction.mockReset()
    liftOrderingAction.mockReset()
  })

  it('has no button for anyone at the venue, a manager who may lift a pause included', () => {
    draw({})
    expect(screen.getByTestId('pause-banner').getAttribute('data-kind')).toBe('restro')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('lifts for the Restro team, as the team, with no Undo', async () => {
    liftRestroPauseAction.mockResolvedValue({ ok: true, details: { lifted: true } })
    draw({ operator: true })
    await userEvent.click(screen.getByRole('button', { name: 'Resume ordering' }))
    await waitFor(() =>
      expect(liftRestroPauseAction).toHaveBeenCalledWith({ venueId: VENUE, pauseId: 'pa_restro' }),
    )
    expect(liftOrderingAction).not.toHaveBeenCalled()
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast.mock.calls[0]?.[1]).not.toHaveProperty('action')
  })
})

describe('the banner of a pause by Restro’s team (D211)', () => {
  const byTeam: PauseBanner = { ...restro, kind: 'staff', restroTeam: true, cause: null }

  it('names the team, never a person or Restro itself', () => {
    draw({ banners: [byTeam] })
    expect(screen.getByTestId('pause-banner').textContent).toContain(
      "was paused by Restro's team at 21:10",
    )
  })

  it('names the team in Bulgarian', () => {
    draw({ banners: [byTeam] }, 'bg')
    expect(screen.getByTestId('pause-banner').textContent).toContain(
      'са спрени от екипа на Restro в 21:10',
    )
  })
})

describe('the banner of an unfinished Paying setup (RR-O1)', () => {
  it('says in one line what is still open, with a button to Settings, Paying', () => {
    draw({
      banners: [],
      paying: { state: 'setup', canReconnect: true, missing: 'cardTypeInTill' },
    })
    const banner = screen.getByTestId('pause-banner')
    expect(banner.getAttribute('data-state')).toBe('setup')
    expect(banner.textContent).toContain(
      "Card payments in the app aren't on yet: the card payment type isn't chosen in Mistral yet.",
    )
    expect(screen.getByRole('link', { name: 'Finish setup' }).getAttribute('href')).toBe(
      `/venues/${VENUE}/ordering/settings?section=paying`,
    )
  })
})

describe('the banner of card payments that stopped (#115, #1290)', () => {
  const stopped = (state: NonNullable<TonightView['paying']>['state'], canReconnect = true) =>
    draw({ banners: [], paying: { state, canReconnect } })

  it('offers Reconnect only where connecting again helps', () => {
    // A closed account too: connecting makes a new one.
    for (const state of ['lost', 'restricted', 'closed'] as const) {
      const { unmount } = stopped(state)
      expect(screen.getByRole('link', { name: 'Reconnect' })).toBeTruthy()
      unmount()
      // Only for the person who may connect payments; anyone else reads who does.
      const { container, unmount: gone } = stopped(state, false)
      expect(screen.queryByRole('link')).toBeNull()
      expect(container.textContent).toContain('reconnects it in Settings')
      gone()
    }
    for (const state of ['paused', 'refused', 'restro_key'] as const) {
      const { unmount } = stopped(state)
      expect(screen.queryByRole('link')).toBeNull()
      unmount()
      // Nor is anyone told that somebody else could reconnect it.
      const { container, unmount: gone } = stopped(state, false)
      expect(container.textContent).not.toContain('reconnects it in Settings')
      gone()
    }
  })

  it('says what is wrong: the access refused, the account closed, or a fault at Restro', () => {
    for (const [state, words] of [
      ['refused', "refuses Restro's access to the venue's account. Restro's team is looking"],
      ['closed', 'account is closed. Ordering goes on'],
      ['restro_key', "because of a fault at Restro. Restro's team is working on it"],
    ] as const) {
      const { unmount } = stopped(state)
      expect(screen.getByTestId('pause-banner').textContent).toContain(words)
      unmount()
    }
  })
})

describe('the words of a Restro pause, by cause (#921)', () => {
  const banner = (cause: PauseBanner['cause']): Partial<TonightView> => ({
    banners: [{ ...restro, cause }],
  })
  const WORDS: readonly [NonNullable<PauseBanner['cause']>, string, string][] = [
    [
      'pos_unreachable',
      "Restro paused ordering because it can't reach Mistral. It resumes by itself when the connection is back. You don't need to do anything.",
      'Restro спря поръчките, защото няма връзка с Mistral. Ще ги пусне сам, щом връзката се върне. Не е нужно да правите нищо.',
    ],
    [
      'unconfirmed_orders',
      "Restro paused ordering because orders couldn't be confirmed in Mistral. Check those orders in the Log. Ordering resumes by itself when Mistral answers again.",
      'Restro спря поръчките, защото поръчки не можаха да се потвърдят в Mistral. Проверете ги в Дневника. Поръчките се пускат сами, щом Mistral отговори отново.',
    ],
    [
      'training_mode',
      'Mistral is in training mode, so Restro paused ordering. Switch training mode off in Mistral; ordering resumes by itself.',
      'Mistral е в режим на обучение, затова Restro спря поръчките. Изключете режима на обучение в Mistral и поръчките ще се пуснат сами.',
    ],
    [
      'fiscal_device',
      "Mistral's fiscal device isn't working, so Restro paused ordering. Fix the fiscal device; ordering resumes by itself.",
      'Фискалното устройство на Mistral не работи, затова Restro спря поръчките. Оправете фискалното устройство и поръчките ще се пуснат сами.',
    ],
    [
      'credentials',
      "Mistral refused Restro's login, so Restro paused ordering. Someone whose role includes connecting a POS should check Restro's user in Mistral and its password under Settings → Integrations; ordering resumes by itself.",
      'Mistral отказа влизането на Restro, затова Restro спря поръчките. Човек, чиято роля включва свързване на POS система, трябва да провери потребителя на Restro в Mistral и паролата му в Настройки → Интеграции. След това поръчките ще се пуснат сами.',
    ],
    [
      'no_rights',
      "Restro's user in Mistral lacks a right it needs, so Restro paused ordering. Whoever manages the users in Mistral should check its rights there; ordering resumes by itself.",
      'Потребителят на Restro в Mistral няма нужните права, затова Restro спря поръчките. Който управлява потребителите в Mistral, трябва да провери правата му там. След това поръчките ще се пуснат сами.',
    ],
    [
      'cash_desk_missing',
      "Restro's cash desk is missing in Mistral, so Restro paused ordering. Whoever manages the settings of Mistral should set it up again there; ordering resumes by itself.",
      'Работното място на Restro липсва в Mistral, затова Restro спря поръчките. Който управлява настройките на Mistral, трябва да го настрои отново там. След това поръчките ще се пуснат сами.',
    ],
    [
      'period_closed',
      'The day is closed in Mistral, so Restro paused ordering. Open the new day in Mistral; ordering resumes by itself.',
      'Денят в Mistral е приключен, затова Restro спря поръчките. Отворете новия ден в Mistral и поръчките ще се пуснат сами.',
    ],
    [
      'pos_answer_unreadable',
      "Restro can't read Mistral's answers, so Restro paused ordering. Restro's team has been told; ordering resumes by itself once they fix it. You don't need to do anything.",
      'Restro не може да разчете отговорите на Mistral, затова Restro спря поръчките. Екипът на Restro е уведомен. Поръчките ще се пуснат сами, щом екипът отстрани проблема. Не е нужно да правите нищо.',
    ],
  ]

  it.each(WORDS)('words %s in English and Bulgarian', (cause, en, bg) => {
    const first = renderBanner(banner(cause), 'en')
    expect(screen.getByTestId('pause-banner').textContent).toBe(en)
    first.unmount()
    renderBanner(banner(cause), 'bg')
    expect(screen.getByTestId('pause-banner').textContent).toBe(bg)
  })

  it('says "a problem" for a cause with no words, never its code', () => {
    const first = renderBanner(banner(null), 'en')
    expect(screen.getByTestId('pause-banner').textContent).toBe(
      "Restro paused ordering because of a problem with Mistral. Restro's team has been told.",
    )
    first.unmount()
    renderBanner(banner(null), 'bg')
    expect(screen.getByTestId('pause-banner').textContent).toBe(
      'Restro спря поръчките заради проблем с Mistral. Екипът на Restro е уведомен.',
    )
  })

  it('keeps the guest page’s one calm line (D120)', () => {
    expect(stringsFor('en_US').services.sentNotSentPaused).toBe(
      'Ordering is paused, please call a waiter.',
    )
    expect(stringsFor('bg_BG').services.sentNotSentPaused).toBe(
      'Поръчките са спрени, моля, повикайте сервитьор.',
    )
  })
})
