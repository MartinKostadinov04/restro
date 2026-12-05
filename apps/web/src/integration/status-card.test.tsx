// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { INSTANCE_ID, instanceView } from '@/connectors/test-view'
import type { InstanceView } from '@/server/integration/view'
import { renderWithIntl } from '@/test-utils'
import { StatusCard } from './status-card'

const actions = vi.hoisted(() => ({ checkConnectionAction: vi.fn() }))
vi.mock('@/server/integration/actions', () => actions)

beforeEach(() => {
  actions.checkConnectionAction.mockReset()
})

const card = (change: Partial<InstanceView> = {}, canManage = true) =>
  renderWithIntl(<StatusCard instance={instanceView(change)} canManage={canManage} />)

describe('the Status card of an instance', () => {
  it.each([
    ['new', 'Not checked yet'],
    ['connected', 'Connected'],
    ['error', 'Connection problem'],
  ] as const)('shows status %s as "%s"', (status, text) => {
    card({ status })
    const badge = screen.getByTestId('status-badge')
    expect(badge.textContent).toBe(text)
    expect(badge.getAttribute('data-status')).toBe(status)
  })

  it('names the system in its description', () => {
    card()
    expect(
      screen.getByText('Whether Restro can reach barsy with the saved credentials.'),
    ).toBeTruthy()
  })

  it('shows the address and the last check in the instance’s time zone', () => {
    card()
    expect(screen.getByText('demo.barsyonline.com')).toBeTruthy()
    // 10:00 UTC on 9 October is 13:00 in Sofia (UTC+3).
    expect(screen.getByTestId('status-details').textContent).toMatch(/13:00/)
  })

  it('uses the instance’s clock whatever the browser’s', () => {
    card({ timeZone: 'America/New_York' })
    // 10:00 UTC is 06:00 in New York (UTC-4 in October).
    expect(screen.getByTestId('status-details').textContent).toMatch(/06:00/)
  })

  it('says "Never" when it has not been checked', () => {
    card({ status: 'new', lastCheckedAt: null })
    expect(screen.getByText('Never')).toBeTruthy()
  })

  it('shows the detail, translating the worker’s status code for rejected credentials', () => {
    const { unmount } = renderWithIntl(
      <StatusCard
        instance={instanceView({ status: 'error', statusDetail: 'wrong_credentials' })}
        canManage
      />,
      { locale: 'bg' },
    )
    expect(screen.getByTestId('status-detail').textContent).toBe('Грешен потребител или парола.')
    unmount()
    card({ status: 'error', statusDetail: 'This barsy host is not allowed.' })
    expect(screen.getByTestId('status-detail').textContent).toBe('This barsy host is not allowed.')
  })

  it.each([
    ['wrong_credentials', 'Wrong user or password.'],
    ['host_refused', 'This barsy address is not allowed.'],
    ['credentials_unreadable', 'The saved credentials cannot be read. Enter them again.'],
  ])('translates the status code %s', (code, text) => {
    card({ status: 'error', statusDetail: code })
    expect(screen.getByTestId('status-detail').textContent).toBe(text)
  })

  it('uses the instance’s own name for the system in a message that names it', () => {
    renderWithIntl(
      <StatusCard
        instance={instanceView({
          source: 'Another POS',
          status: 'error',
          statusDetail: 'host_refused',
        })}
        canManage
      />,
    )
    expect(screen.getByTestId('status-detail').textContent).toBe(
      'This Another POS address is not allowed.',
    )
  })

  it('shows what is queued or running, and offers no new check meanwhile', () => {
    const { unmount } = card({ activeJob: 'connect' })
    expect(screen.getByTestId('status-active').textContent).toBe('Checking the connection…')
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
    unmount()
    card({ activeJob: 'pull' })
    expect(screen.getByTestId('status-active').textContent).toBe('A sync is queued or running…')
  })

  it('"Check again" queues the check of this instance, for managers only', async () => {
    const user = userEvent.setup()
    actions.checkConnectionAction.mockResolvedValue({ ok: true, queued: true })
    const { unmount } = card()
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(actions.checkConnectionAction).toHaveBeenCalledWith({ integrationId: INSTANCE_ID })
    await waitFor(() => expect(screen.getByText('The connection check is queued.')).toBeTruthy())
    unmount()

    card({}, false)
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
  })

  it('offers no check for an instance without credentials', () => {
    card({ hasCredentials: false, status: 'new' })
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull()
  })

  it('offers the check for a system that takes no credentials', () => {
    card({ hasCredentials: false, takesCredentials: false, status: 'connected' })
    expect(screen.getByRole('button', { name: 'Check again' })).toBeTruthy()
  })

  it('shows why a check could not be queued', async () => {
    const user = userEvent.setup()
    actions.checkConnectionAction.mockResolvedValue({ ok: false, error: 'queue_unavailable' })
    card()
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect((await screen.findByRole('alert')).textContent).toContain('could not be reached')
  })

  it('shows the currency warning on a connection that works, in both languages', () => {
    const view = instanceView({ status: 'connected', statusDetail: 'currency_not_eur' })
    const { unmount } = renderWithIntl(<StatusCard instance={view} canManage />)
    expect(screen.getByTestId('status-badge').getAttribute('data-status')).toBe('connected')
    const detail = screen.getByTestId('status-detail')
    expect(detail.textContent).toBe(
      'The main currency in barsy is not EUR; Restro shows prices in EUR only.',
    )
    expect(detail.getAttribute('data-level')).toBe('warning')
    unmount()
    renderWithIntl(<StatusCard instance={view} canManage />, { locale: 'bg' })
    expect(screen.getByTestId('status-detail').textContent).toBe(
      'Основната валута в barsy не е EUR; Restro показва цените само в EUR.',
    )
  })

  it('marks a connection problem as a problem, not a warning', () => {
    card({ status: 'error', statusDetail: 'wrong_credentials' })
    expect(screen.getByTestId('status-detail').getAttribute('data-level')).toBe('problem')
  })

  describe('the warnings: a held full sync names the venue it concerns', () => {
    const held = (
      venue: { id: string; name: string } | null,
      reason: 'too_many_missing' | 'empty_read' = 'too_many_missing',
    ) => ({
      reason,
      wouldHide: 61,
      active: 65,
      finishedAt: '2026-10-09T10:00:00.000Z',
      venue,
    })

    it('shows one warning per venue, with the numbers', () => {
      card({
        heldSyncs: [
          held({ id: 'vn_a', name: 'Main bar' }),
          held({ id: 'vn_b', name: 'Roof' }, 'empty_read'),
        ],
      })
      const warnings = screen.getAllByTestId('sync-held')
      expect(warnings).toHaveLength(2)
      expect(warnings[0]?.textContent).toContain('The last full read of Main bar was held back')
      expect(warnings[0]?.textContent).toContain('it would have hidden 61 of 65 items')
      expect(warnings[0]?.textContent).toContain('Check the venue and its menus in barsy.')
      expect(warnings[0]?.getAttribute('data-reason')).toBe('too_many_missing')
      expect(warnings[1]?.textContent).toContain('The last full read of Roof was held back')
      expect(warnings[1]?.getAttribute('data-reason')).toBe('empty_read')
    })

    it('says so without a venue for an older run that names none, and shows nothing when none was held', () => {
      const { unmount } = card({ heldSyncs: [held(null)] })
      expect(screen.getByTestId('sync-held').textContent).toContain(
        'The last full read was held back',
      )
      unmount()
      card()
      expect(screen.queryByTestId('sync-held')).toBeNull()
    })

    it('speaks Bulgarian', () => {
      renderWithIntl(
        <StatusCard
          instance={instanceView({ heldSyncs: [held({ id: 'vn_a', name: 'Main bar' })] })}
          canManage
        />,
        { locale: 'bg' },
      )
      expect(screen.getByTestId('sync-held').textContent).toContain(
        'Последното пълно четене на Main bar е задържано',
      )
    })
  })
})

describe('the Ordering row while the connection is paused (#918)', () => {
  const ordering = (team: boolean): NonNullable<InstanceView['ordering']> => ({
    since: '22:14',
    lastGood: '22:13',
    nextCheck: '22:16',
    cause: 'pos_unreachable',
    failure: {
      class: 'timeout',
      ms: 3000,
      team: team ? { class: 'timeout', ms: 3000 } : null,
    },
    recent: team
      ? [
          { time: '22:14', outcome: 'bad', class: 'timeout', ms: 3000 },
          { time: '22:15', outcome: 'bad', class: 'connect', ms: 40 },
        ]
      : [],
  })

  it('tells an owner since when, why, the last good answer and the next check, and no codes', () => {
    card({ ordering: ordering(false) })
    expect(screen.getByTestId('status-ordering').textContent).toBe(
      'Paused since 22:14: barsy did not answer in time (3 s). Last good answer 22:13. Next check 22:16.',
    )
    expect(screen.queryByTestId('status-ordering-team')).toBeNull()
  })

  it('says it in Bulgarian on the same clock', () => {
    renderWithIntl(
      <StatusCard instance={instanceView({ ordering: ordering(false) })} canManage />,
      {
        locale: 'bg',
      },
    )
    expect(screen.getByTestId('status-ordering').textContent).toBe(
      'На пауза от 22:14: barsy не отговори навреме (3 с). Последен успешен отговор: 22:13. Следваща проверка: 22:16.',
    )
  })

  it('shows Restro’s team the codes and the last probes too', () => {
    card({ ordering: ordering(true) })
    const team = screen.getByTestId('status-ordering-team')
    expect(team.textContent).toContain('timeout · 3000 ms')
    expect(
      screen.getAllByTestId('status-ordering-probe').map((probe) => probe.textContent),
    ).toEqual(['22:14 · failed · timeout · 3000 ms', '22:15 · failed · connect · 40 ms'])
  })

  it('has no Ordering row without an active connection pause', () => {
    card({ ordering: null })
    expect(screen.queryByTestId('status-ordering')).toBeNull()
    expect(screen.queryByText('Ordering')).toBeNull()
  })

  it('says since when without a reason for a row written before the diagnosis', () => {
    card({
      ordering: {
        since: '22:14',
        lastGood: null,
        nextCheck: null,
        failure: null,
        cause: null,
        recent: [],
      },
    })
    expect(screen.getByTestId('status-ordering').textContent).toBe('Paused since 22:14.')
  })

  it('words each class with the system’s name', () => {
    const words = {
      connect: 'barsy could not be reached',
      http_5xx: 'barsy answered with an error',
      http_4xx: "barsy did not accept Restro's request",
      degraded: 'barsy reports that it is not working fully',
      slow: 'barsy answered too slowly',
      unparseable: "barsy's answer could not be read",
      refused: 'barsy refused the request',
      unknown: 'barsy gave no clear answer',
      other: 'barsy gave no clear answer',
    } as const
    for (const [kind, text] of Object.entries(words)) {
      const { unmount } = card({
        ordering: {
          since: '22:14',
          lastGood: null,
          nextCheck: null,
          failure: { class: kind as keyof typeof words, ms: null, team: null },
          cause: null,
          recent: [],
        },
      })
      expect(screen.getByTestId('status-ordering').textContent).toBe(`Paused since 22:14: ${text}.`)
      unmount()
    }
  })

  it('words a refusal by its cause, and keeps "refused the request" for any other (#921)', () => {
    const refused = (cause: NonNullable<InstanceView['ordering']>['cause']) => ({
      since: '22:14',
      lastGood: null,
      nextCheck: null,
      failure: { class: 'refused' as const, ms: null, team: null },
      cause,
      recent: [],
    })
    const WORDS = [
      ['training_mode', 'barsy is in training mode', 'barsy е в режим на обучение'],
      [
        'fiscal_device',
        "barsy's fiscal device isn't working",
        'фискалното устройство на barsy не работи',
      ],
      ['credentials', "barsy refused Restro's login", 'barsy отказа влизането на Restro'],
      [
        'no_rights',
        "Restro's user in barsy lacks a right it needs",
        'потребителят на Restro в barsy няма нужните права',
      ],
      [
        'cash_desk_missing',
        "Restro's cash desk is missing in barsy",
        'работното място на Restro липсва в barsy',
      ],
      ['period_closed', 'the day is closed in barsy', 'денят в barsy е приключен'],
    ] as const
    for (const [cause, en, bg] of WORDS) {
      const first = card({ ordering: refused(cause) })
      expect(screen.getByTestId('status-ordering').textContent).toBe(`Paused since 22:14: ${en}.`)
      first.unmount()
      const second = renderWithIntl(
        <StatusCard instance={instanceView({ ordering: refused(cause) })} canManage />,
        { locale: 'bg' },
      )
      expect(screen.getByTestId('status-ordering').textContent).toBe(`На пауза от 22:14: ${bg}.`)
      second.unmount()
    }
    card({ ordering: refused(null) })
    expect(screen.getByTestId('status-ordering').textContent).toBe(
      'Paused since 22:14: barsy refused the request.',
    )
  })

  it('words a pause because Restro can’t read the answers by its cause (#919)', () => {
    const ordering = {
      since: '22:14',
      lastGood: null,
      nextCheck: null,
      failure: { class: 'unparseable' as const, ms: 40, team: null },
      cause: 'pos_answer_unreadable' as const,
      recent: [],
    }
    const first = card({ ordering })
    expect(screen.getByTestId('status-ordering').textContent).toBe(
      "Paused since 22:14: Restro can't read barsy's answers.",
    )
    first.unmount()
    renderWithIntl(<StatusCard instance={instanceView({ ordering })} canManage />, {
      locale: 'bg',
    })
    expect(screen.getByTestId('status-ordering').textContent).toBe(
      'На пауза от 22:14: Restro не може да разчете отговорите на barsy.',
    )
  })
})
