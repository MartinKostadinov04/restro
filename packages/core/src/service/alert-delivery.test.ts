import { describe, expect, it } from 'vitest'

import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import {
  CLEARED_AT_DAY_CLOSE,
  closedByItself,
  type DeliveryState,
  type PlanInput,
  type PlannedAlert,
  planDelivery,
  readDelivery,
  recordStep,
  withDelivery,
} from './alert-delivery'
import {
  ALERT_RULES,
  CONNECTION_UNREADABLE_KIND,
  CONNECTION_UNSTABLE_KIND,
  MONEY_REPEAT_MS,
  ORDER_PACE_KIND,
  ORDER_RATE_KIND,
  ORDER_UNCONFIRMED_KIND,
  PAUSED_KIND,
  PAYING_UNSTABLE_KIND,
  PAYMENT_ACCOUNT_LOST_KIND,
  PAYMENT_ALERT_KINDS,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_DISPUTED_KIND,
  PAYMENT_OUTCOME_UNKNOWN_KIND,
  PAYMENT_RECOVERY_FAILING_KIND,
  PAYMENT_REFUND_ROUTE_OFF_KIND,
  PAYMENT_RELEASE_REFUSED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_STUCK_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  ruleOf,
  SONG_HOLD_EMAIL_REFUSED_KIND,
  serviceHoursWindow,
  TABLE_CODE_BLOCK_KIND,
  TEAM_ALERT_KINDS,
} from './alert-rules'

const NOW = new Date('2026-10-23T20:00:00Z')
const at = (secondsAgo: number) => new Date(NOW.getTime() - secondsAgo * 1000)
const iso = (secondsAgo: number) => at(secondsAgo).toISOString()

const OPEN_WINDOW = {
  date: '2026-10-23',
  opensAt: new Date('2026-10-23T10:00:00Z'),
  closesAt: new Date('2026-10-24T02:00:00Z'),
  inService: true,
}
const CLOSED_WINDOW = { ...OPEN_WINDOW, inService: false }
const EVERYWHERE = { push: true, venueTelegram: true, team: true }

function alert(partial: Partial<PlannedAlert> & { id: string }): PlannedAlert {
  return {
    kind: 'order_unconfirmed',
    audience: 'venue',
    raisedAt: at(60),
    doneAt: null,
    delivery: {},
    telegramRef: null,
    ...partial,
  }
}

function plan(alerts: PlannedAlert[], overrides: Partial<PlanInput> = {}) {
  return planDelivery({
    now: NOW,
    window: OPEN_WINDOW,
    reachable: EVERYWHERE,
    alerts,
    ...overrides,
  })
}

describe('a new alert', () => {
  it('goes to the ticked accounts, the venue group and the Restro team', () => {
    const result = plan([alert({ id: 'al_1' })])
    expect(result.steps).toEqual([
      { receiver: 'push', step: 'new', alertIds: ['al_1'], ownersOnly: false },
      { receiver: 'venueTelegram', step: 'new', alertIds: ['al_1'], ownersOnly: false },
      { receiver: 'team', step: 'new', alertIds: ['al_1'], ownersOnly: false },
    ])
    expect(result.suppress).toEqual([])
  })

  it('waits 10 seconds so a burst of Unconfirmed orders goes as one push', () => {
    expect(
      plan([alert({ id: 'al_1', raisedAt: at(5) })]).steps.map((step) => step.receiver),
    ).toEqual(['team'])
    const result = plan([
      alert({ id: 'al_1', raisedAt: at(40) }),
      alert({ id: 'al_2', raisedAt: at(12) }),
      alert({ id: 'al_3', raisedAt: at(3) }),
    ])
    const push = result.steps.find((step) => step.receiver === 'push')
    expect(push?.alertIds).toEqual(['al_1', 'al_2'])
  })

  it('sends one message to the venue group for each alert, so each has its own Done', () => {
    const result = plan([alert({ id: 'al_1' }), alert({ id: 'al_2' })])
    const group = result.steps.filter((step) => step.receiver === 'venueTelegram')
    expect(group.map((step) => step.alertIds)).toEqual([['al_1'], ['al_2']])
  })

  it('sends at most one push a minute, and one team digest every 10 minutes', () => {
    const told: DeliveryState = {
      push: { firstAt: iso(30), lastAt: iso(30), count: 1 },
      team: { firstAt: iso(300), lastAt: iso(300), count: 1 },
    }
    const result = plan([
      alert({ id: 'al_old', raisedAt: at(200), delivery: told }),
      alert({ id: 'al_new', raisedAt: at(20) }),
    ])
    expect(result.steps.filter((step) => step.step === 'new').map((step) => step.receiver)).toEqual(
      ['venueTelegram', 'venueTelegram'],
    )
    const later = plan(
      [
        alert({ id: 'al_old', raisedAt: at(200), delivery: told }),
        alert({ id: 'al_new', raisedAt: at(20) }),
      ],
      { now: new Date(NOW.getTime() + 31_000) },
    )
    expect(later.steps.find((step) => step.receiver === 'push')?.alertIds).toEqual(['al_new'])
    expect(later.steps.find((step) => step.receiver === 'team')).toBeUndefined()
  })

  it('goes only to the Restro team when it is the team’s alert', () => {
    const result = plan([alert({ id: 'al_1', kind: 'order_pace', audience: 'restro' })])
    expect(result.steps).toEqual([
      { receiver: 'team', step: 'new', alertIds: ['al_1'], ownersOnly: false },
    ])
  })

  it('skips a receiver that has nobody to tell, and the stock notice altogether', () => {
    const result = plan([alert({ id: 'al_1' }), alert({ id: 'al_2', kind: 'item_out_of_stock' })], {
      reachable: { push: false, venueTelegram: false, team: true },
    })
    expect(result.steps).toEqual([
      { receiver: 'team', step: 'new', alertIds: ['al_1'], ownersOnly: false },
    ])
  })

  it('is not sent twice', () => {
    const told: DeliveryState = {
      push: { firstAt: iso(30), lastAt: iso(30), count: 1 },
      venueTelegram: { firstAt: iso(30), lastAt: iso(30), count: 1 },
      team: { firstAt: iso(30), lastAt: iso(30), count: 1 },
    }
    expect(plan([alert({ id: 'al_1', delivery: told })]).steps).toEqual([])
  })
})

describe('an old alert nobody was told about', () => {
  it('is not announced late: a venue that links its group today hears nothing of last night', () => {
    const old = alert({ id: 'al_old', raisedAt: at(7 * 3600) })
    expect(plan([old]).steps).toEqual([])
  })

  it('still counts for a pause, which is announced at opening', () => {
    const pause = alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: new Date(OPEN_WINDOW.opensAt.getTime() - 5 * 3_600_000),
      delivery: { suppressed: true },
    })
    expect(plan([pause]).steps.map((step) => step.step)).toContain('still_paused')
  })
})

describe('quiet hours (D120: nothing outside service hours)', () => {
  it('holds back an alert raised while the venue is closed, and says to drop it', () => {
    const result = plan([alert({ id: 'al_1' })], { window: CLOSED_WINDOW })
    expect(result.steps).toEqual([])
    expect(result.suppress).toEqual(['al_1'])
  })

  it('never sends a suppressed alert later', () => {
    const result = plan([alert({ id: 'al_1', delivery: { suppressed: true } })])
    expect(result.steps).toEqual([])
    expect(result.suppress).toEqual([])
  })

  it.each([
    CONNECTION_UNREADABLE_KIND,
    CONNECTION_UNSTABLE_KIND,
    PAYING_UNSTABLE_KIND,
    SONG_HOLD_EMAIL_REFUSED_KIND,
  ])('tells Restro’s team of %s while closed as in service, once (#1332)', (kind) => {
    // Past the song alert's own five-minute wait; the other three have none.
    const raised = { id: 'al_t', kind, audience: 'restro' as const, raisedAt: at(5 * 60) }
    const told = { team: { count: 1, firstAt: iso(3 * 3600), lastAt: iso(3 * 3600) } }
    for (const window of [OPEN_WINDOW, CLOSED_WINDOW]) {
      const result = plan([alert(raised)], { window })
      expect(result.steps).toEqual([
        { receiver: 'team', step: 'new', alertIds: ['al_t'], ownersOnly: false },
      ])
      expect(result.suppress).toEqual([])
      // Told once: no reminder, and nothing more at opening although it was raised before it.
      const later = alert({ ...raised, raisedAt: at(12 * 3600), delivery: told })
      expect(plan([later], { window })).toMatchObject({ steps: [], suppress: [] })
    }
  })

  it('keeps the refused song email’s five-minute wait while closed (#1332)', () => {
    const song = { id: 'al_s', kind: SONG_HOLD_EMAIL_REFUSED_KIND, audience: 'restro' as const }
    const early = plan([alert({ ...song, raisedAt: at(60) })], { window: CLOSED_WINDOW })
    expect(early).toMatchObject({ steps: [], suppress: [] })
  })

  it.each([ORDER_RATE_KIND, ORDER_PACE_KIND, TABLE_CODE_BLOCK_KIND])(
    'drops %s while the venue is closed, and tells it in service (#1332)',
    (kind) => {
      const raised = alert({ id: 'al_q', kind, audience: 'restro' })
      const closed = plan([raised], { window: CLOSED_WINDOW })
      expect(closed.steps).toEqual([])
      expect(closed.suppress).toEqual(['al_q'])
      expect(plan([raised]).steps).toHaveLength(1)
    },
  )

  it('tells Restro’s team of a payment nobody can read while the venue is closed, once (D213)', () => {
    const lost = {
      id: 'al_o',
      kind: PAYMENT_OUTCOME_UNKNOWN_KIND,
      audience: 'restro' as const,
    }
    const result = plan([alert(lost)], { window: CLOSED_WINDOW })
    expect(result.steps).toEqual([
      { receiver: 'team', step: 'new', alertIds: ['al_o'], ownersOnly: false },
    ])
    expect(result.suppress).toEqual([])
    const told = { team: { count: 1, firstAt: iso(7200), lastAt: iso(7200) } }
    expect(plan([alert({ ...lost, raisedAt: at(7200), delivery: told })]).steps).toEqual([])
  })

  it.each([
    ['in service', OPEN_WINDOW],
    ['while the venue is closed', CLOSED_WINDOW],
  ])('tells Restro’s team of stuck payments %s, grouped (#1328)', (_when, window) => {
    const stuck = { kind: PAYMENT_STUCK_KIND, audience: 'restro' as const }
    const both = [alert({ ...stuck, id: 'al_1' }), alert({ ...stuck, id: 'al_2' })]
    expect(plan(both, { window })).toEqual({
      steps: [{ receiver: 'team', step: 'new', alertIds: ['al_1', 'al_2'], ownersOnly: false }],
      suppress: [],
    })
    // One message per 10 minutes: a later one waits its turn, and is never dropped meanwhile.
    const next = (toldAgo: number) => {
      const told: DeliveryState = {
        team: { count: 1, firstAt: iso(toldAgo), lastAt: iso(toldAgo) },
      }
      return plan(
        [
          alert({ ...stuck, id: 'al_1', raisedAt: at(toldAgo), delivery: told }),
          alert({ ...stuck, id: 'al_2' }),
        ],
        { window },
      )
    }
    expect(next(599)).toEqual({ steps: [], suppress: [] })
    expect(next(600)).toEqual({
      steps: [{ receiver: 'team', step: 'new', alertIds: ['al_2'], ownersOnly: false }],
      suppress: [],
    })
  })

  it('lets the pre-opening check through', () => {
    const result = plan([alert({ id: 'al_1', kind: 'pre_opening_check' })], {
      window: CLOSED_WINDOW,
    })
    expect(result.steps.map((step) => step.receiver)).toEqual(['push', 'venueTelegram', 'team'])
  })

  it('sends no reminder outside service hours', () => {
    const told: DeliveryState = { push: { firstAt: iso(900), lastAt: iso(900), count: 1 } }
    const result = plan([alert({ id: 'al_1', raisedAt: at(900), delivery: told })], {
      window: CLOSED_WINDOW,
    })
    expect(result.steps).toEqual([])
  })
})

describe('a venue that has opened no weekday (#1336)', () => {
  const windowAt = (hours: Partial<typeof DEFAULT_ORDERING_SETTINGS.serviceHours>) =>
    serviceHoursWindow(
      {
        ...DEFAULT_ORDERING_SETTINGS,
        serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, ...hours },
      },
      'Europe/Sofia',
      '07:00',
      NOW, // 23:00 on Friday in Sofia
    )
  const NO_HOURS = windowAt({})
  const IN_SERVICE = windowAt({ fri: { opens: '20:00', lastOrders: '04:00', closes: '05:00' } })
  const BEFORE_OPENING = windowAt({
    fri: { opens: '23:30', lastOrders: '04:00', closes: '05:00' },
  })
  const CLOSED_WEEKDAY = windowAt({ sat: { opens: '20:00', lastOrders: '04:00', closes: '05:00' } })

  /** Every kind with a rule, and a kind without one for each audience. */
  const KINDS = [
    ...Object.keys(ALERT_RULES).map((kind) => ({
      kind,
      audience: TEAM_ALERT_KINDS.some((team) => team === kind)
        ? ('restro' as const)
        : ('venue' as const),
    })),
    { kind: 'something_new', audience: 'venue' as const },
    { kind: 'something_new', audience: 'restro' as const },
  ]
  /** The receivers a kind's rule names, in the planner's order. */
  const receiversOf = (kind: string, audience: 'venue' | 'restro') => {
    const rule = ruleOf(kind, audience)
    return (['push', 'venueTelegram', 'team'] as const).filter((name) => rule[name] !== null)
  }

  it.each(KINDS)('tells every receiver of $kind ($audience), as in service', (of) => {
    // Past every kind's first delay.
    const raised = [alert({ id: 'al_1', ...of, raisedAt: at(10 * 60) })]
    const result = plan(raised, { window: NO_HOURS })
    expect(result.steps.map(({ receiver, step }) => [receiver, step])).toEqual(
      receiversOf(of.kind, of.audience).map((receiver) => [receiver, 'new']),
    )
    expect(result.suppress).toEqual([])
    expect(result).toEqual(plan(raised, { window: IN_SERVICE }))
  })

  it.each(KINDS)('leaves $kind ($audience) as it was at a venue with hours', (of) => {
    const raised = [alert({ id: 'al_1', ...of, raisedAt: at(10 * 60) })]
    const receivers = receiversOf(of.kind, of.audience)
    const told = plan(raised, { window: IN_SERVICE })
    expect(told.steps.map(({ receiver }) => receiver)).toEqual(receivers)
    const atAnyHour = ruleOf(of.kind, of.audience).outsideServiceHours
    for (const window of [BEFORE_OPENING, CLOSED_WEEKDAY]) {
      expect(plan(raised, { window })).toEqual(
        atAnyHour ? told : { steps: [], suppress: receivers.length > 0 ? ['al_1'] : [] },
      )
    }
  })

  it('says “still paused” when the venue opens, not when a table is opened before it (#1338)', () => {
    const pause = alert({ id: 'al_1', kind: PAUSED_KIND, raisedAt: at(3600) })
    const early = { ...BEFORE_OPENING, inService: true }
    expect(plan([pause], { window: early }).steps.map(({ step }) => step)).not.toContain(
      'still_paused',
    )
    expect(plan([pause], { window: early, now: early.opensAt as Date }).steps).toContainEqual(
      expect.objectContaining({ step: 'still_paused' }),
    )
  })

  it('reminds of an Unconfirmed order there as in service', () => {
    const told: DeliveryState = { push: { firstAt: iso(900), lastAt: iso(900), count: 1 } }
    const waiting = alert({
      id: 'al_1',
      kind: ORDER_UNCONFIRMED_KIND,
      raisedAt: at(910),
      delivery: told,
    })
    const reachable = { push: true, venueTelegram: false, team: false }
    expect(plan([waiting], { window: NO_HOURS, reachable }).steps).toEqual([
      { receiver: 'push', step: 'reminder', alertIds: ['al_1'], ownersOnly: false },
    ])
  })

  it('has no opening: a pause dropped before is not told as "still paused"', () => {
    const dropped = alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: at(5 * 3600),
      delivery: { suppressed: true },
    })
    expect(plan([dropped], { window: NO_HOURS })).toEqual({ steps: [], suppress: [] })
  })
})

describe('reminders', () => {
  it('reminds once after 10 minutes if nobody acted on an Unconfirmed order', () => {
    const told: DeliveryState = { push: { firstAt: iso(601), lastAt: iso(601), count: 1 } }
    const result = plan([alert({ id: 'al_1', raisedAt: at(620), delivery: told })])
    expect(result.steps).toContainEqual({
      receiver: 'push',
      step: 'reminder',
      alertIds: ['al_1'],
      ownersOnly: false,
    })
  })

  it('does not remind twice', () => {
    const once = { firstAt: iso(2000), lastAt: iso(2000), count: 1 }
    const told: DeliveryState = {
      push: { firstAt: iso(2000), lastAt: iso(700), count: 2 },
      venueTelegram: once,
      team: once,
    }
    expect(plan([alert({ id: 'al_1', raisedAt: at(2000), delivery: told })]).steps).toEqual([])
  })

  it('reminds the owners once after an hour about a pause, and the team hourly up to 3 times', () => {
    const hour = 3600
    const told: DeliveryState = {
      push: { firstAt: iso(hour + 5), lastAt: iso(hour + 5), count: 1 },
      venueTelegram: { firstAt: iso(hour + 5), lastAt: iso(hour + 5), count: 1 },
      team: { firstAt: iso(hour + 5), lastAt: iso(hour + 5), count: 1 },
    }
    const result = plan([
      alert({ id: 'al_p', kind: PAUSED_KIND, raisedAt: at(hour + 5), delivery: told }),
    ])
    expect(result.steps).toEqual([
      { receiver: 'push', step: 'reminder', alertIds: ['al_p'], ownersOnly: true },
      { receiver: 'team', step: 'reminder', alertIds: ['al_p'], ownersOnly: false },
    ])
    const fourth: DeliveryState = {
      team: { firstAt: iso(4 * hour), lastAt: iso(hour + 1), count: 4 },
    }
    expect(
      plan([
        alert({ id: 'al_p', kind: PAUSED_KIND, raisedAt: at(4 * hour), delivery: fourth }),
      ]).steps.filter((step) => step.receiver === 'team'),
    ).toEqual([])
  })
})

describe('a money alert (D122 §7)', () => {
  const told = (agoMs: number, count = 1): DeliveryState => {
    const lastAt = new Date(NOW.getTime() - agoMs).toISOString()
    const state = { firstAt: iso(3600), lastAt, count }
    return { push: state, venueTelegram: state, team: state }
  }
  const steps = (result: ReturnType<typeof plan>) =>
    result.steps.map((step) => `${step.receiver}:${step.step}`)

  it.each(PAYMENT_ALERT_KINDS)('%s raised after closing is told, not dropped', (kind) => {
    const result = plan([alert({ id: 'al_m', kind })], { window: CLOSED_WINDOW })
    expect(result.suppress).toEqual([])
    expect(steps(result)).toContain('push:new')
    expect(steps(result)).toContain('team:new')
  })

  it('reaches the people an earlier version dropped, however late', () => {
    const result = plan([
      alert({
        id: 'al_m',
        kind: PAYMENT_STRANDED_KIND,
        raisedAt: at(24 * 3600),
        delivery: { suppressed: true },
      }),
    ])
    expect(steps(result)).toEqual(['push:new', 'venueTelegram:new', 'team:new'])
  })

  it('repeats at 5 minutes, after closing too, and the team is told once', () => {
    const open = (agoMs: number, count: number) =>
      plan(
        [
          alert({
            id: 'al_m',
            kind: PAYMENT_UNCONFIRMED_KIND,
            raisedAt: at(3600),
            delivery: told(agoMs, count),
          }),
        ],
        { window: CLOSED_WINDOW },
      )
    expect(steps(open(MONEY_REPEAT_MS - 1000, 1))).toEqual([])
    expect(steps(open(MONEY_REPEAT_MS, 1))).toEqual(['push:reminder', 'venueTelegram:reminder'])
    // There is no last one: the fiftieth repeat is due as the second was.
    expect(steps(open(MONEY_REPEAT_MS, 50))).toEqual(['push:reminder', 'venueTelegram:reminder'])
  })

  it('stops as soon as a person closes it', () => {
    const result = plan([
      alert({
        id: 'al_m',
        kind: PAYMENT_STRANDED_KIND,
        raisedAt: at(3600),
        doneAt: at(10),
        telegramRef: '-1:7',
        delivery: told(MONEY_REPEAT_MS),
      }),
    ])
    expect(steps(result)).toEqual(['venueTelegram:done_edit'])
  })

  it('keeps a failed capture to the owners, and repeats it to them', () => {
    const result = plan(
      [
        alert({
          id: 'al_m',
          kind: PAYMENT_CAPTURE_FAILED_KIND,
          raisedAt: at(3600),
          delivery: { push: told(MONEY_REPEAT_MS).push, team: told(MONEY_REPEAT_MS).team },
        }),
      ],
      { window: CLOSED_WINDOW },
    )
    expect(result.steps).toEqual([
      { receiver: 'push', step: 'reminder', alertIds: ['al_m'], ownersOnly: true },
    ])
  })

  it('leaves paperwork alone: a dispute after closing is still dropped', () => {
    const result = plan([alert({ id: 'al_d', kind: PAYMENT_DISPUTED_KIND })], {
      window: CLOSED_WINDOW,
    })
    expect(result.steps).toEqual([])
    expect(result.suppress).toEqual(['al_d'])
  })
})

describe('"back" and Done', () => {
  const pauseTold: DeliveryState = {
    push: { firstAt: iso(1800), lastAt: iso(1800), count: 1 },
    venueTelegram: { firstAt: iso(1800), lastAt: iso(1800), count: 1 },
    team: { firstAt: iso(1800), lastAt: iso(1800), count: 1 },
  }

  it('tells everyone who heard "paused" that ordering is back, 10 minutes after the pause lifted', () => {
    const closed = (secondsAgo: number) =>
      alert({
        id: 'al_p',
        kind: PAUSED_KIND,
        raisedAt: at(2000),
        doneAt: at(secondsAgo),
        delivery: pauseTold,
      })
    expect(plan([closed(300)]).steps).toEqual([])
    expect(plan([closed(601)]).steps.map((step) => [step.receiver, step.step])).toEqual([
      ['push', 'back'],
      ['venueTelegram', 'back'],
      ['team', 'back'],
    ])
  })

  it('does not say "back" to a receiver that never heard of the pause, nor twice', () => {
    const quiet = alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: at(2000),
      doneAt: at(700),
      delivery: { suppressed: true },
    })
    expect(plan([quiet]).steps).toEqual([])
    const done = alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: at(2000),
      doneAt: at(700),
      delivery: {
        push: { firstAt: iso(1800), lastAt: iso(1800), count: 1, backAt: iso(60) },
      },
    })
    expect(plan([done]).steps).toEqual([])
  })

  it('says "back" outside service hours too, to those who were told', () => {
    const closed = alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: at(2000),
      doneAt: at(700),
      delivery: pauseTold,
    })
    expect(plan([closed], { window: CLOSED_WINDOW }).steps).toHaveLength(3)
  })

  it('has the bot edit the venue group’s message once an alert is Done elsewhere', () => {
    const done = alert({
      id: 'al_1',
      doneAt: at(30),
      telegramRef: '-1:9',
      delivery: {
        venueTelegram: { firstAt: iso(100), lastAt: iso(100), count: 1 },
      },
    })
    expect(plan([done]).steps).toEqual([
      { receiver: 'venueTelegram', step: 'done_edit', alertIds: ['al_1'], ownersOnly: false },
    ])
    const edited = alert({
      id: 'al_1',
      doneAt: at(30),
      telegramRef: '-1:9',
      delivery: {
        venueTelegram: {
          firstAt: iso(100),
          lastAt: iso(100),
          count: 1,
          editedDoneAt: iso(10),
        },
      },
    })
    expect(plan([edited]).steps).toEqual([])
  })
})

describe('resolved by itself (#1060)', () => {
  const told = (secondsAgo: number) => ({
    firstAt: iso(secondsAgo),
    lastAt: iso(secondsAgo),
    count: 1,
  })
  const toldEveryone: DeliveryState = {
    push: told(1800),
    venueTelegram: told(1800),
    team: told(1800),
  }
  /** Paying lost and found again: a venue alert told to all three receivers. */
  const accountLost = (partial: Partial<PlannedAlert> = {}) =>
    alert({
      id: 'al_lost',
      kind: PAYMENT_ACCOUNT_LOST_KIND,
      raisedAt: at(2000),
      doneAt: at(5),
      closedByItself: true,
      telegramRef: '-1:9',
      delivery: toldEveryone,
      ...partial,
    })
  /** A recovery phase failing for an organisation (#1050): Restro's team alone is told. */
  const recovery = (partial: Partial<PlannedAlert> = {}) =>
    alert({
      id: 'al_rec',
      kind: PAYMENT_RECOVERY_FAILING_KIND,
      audience: 'restro',
      raisedAt: at(2000),
      doneAt: at(5),
      closedByItself: true,
      delivery: { team: told(1800) },
      ...partial,
    })

  it('tells each receiver that heard it began, once each, on the next pass', () => {
    expect(plan([accountLost()]).steps).toEqual([
      { receiver: 'push', step: 'resolved', alertIds: ['al_lost'], ownersOnly: false },
      { receiver: 'venueTelegram', step: 'resolved', alertIds: ['al_lost'], ownersOnly: false },
      { receiver: 'team', step: 'resolved', alertIds: ['al_lost'], ownersOnly: false },
    ])
    expect(plan([recovery()]).steps).toEqual([
      { receiver: 'team', step: 'resolved', alertIds: ['al_rec'], ownersOnly: false },
    ])
  })

  it('tells a receiver at any hour, since it was told the alert began', () => {
    expect(plan([recovery()], { window: CLOSED_WINDOW }).steps).toEqual([
      { receiver: 'team', step: 'resolved', alertIds: ['al_rec'], ownersOnly: false },
    ])
  })

  it('tells no receiver that never heard of it', () => {
    expect(plan([accountLost({ delivery: { team: told(1800) } })]).steps).toEqual([
      { receiver: 'team', step: 'resolved', alertIds: ['al_lost'], ownersOnly: false },
    ])
    expect(plan([accountLost({ delivery: { suppressed: true } })]).steps).toEqual([])
    expect(plan([recovery({ delivery: {} })]).steps).toEqual([])
  })

  it('tells nobody when a person closed it: the group’s message says who, as before', () => {
    expect(plan([recovery({ closedByItself: false })]).steps).toEqual([])
    expect(plan([accountLost({ closedByItself: false })]).steps).toEqual([
      { receiver: 'venueTelegram', step: 'done_edit', alertIds: ['al_lost'], ownersOnly: false },
    ])
  })

  it('tells nobody when the night’s end cleared it: nothing got better', () => {
    const cleared = {
      doneAt: at(5),
      doneBy: 'system',
      details: { clearedAt: CLEARED_AT_DAY_CLOSE },
    }
    expect(closedByItself(cleared)).toBe(false)
    expect(
      plan([recovery({ closedByItself: closedByItself(cleared) })]).steps.map((s) => s.step),
    ).toEqual([])
  })

  it('never tells a receiver twice', () => {
    const once = { ...told(1800), resolvedAt: iso(3) }
    expect(plan([recovery({ delivery: { team: once } })]).steps).toEqual([])
    expect(
      plan([accountLost({ delivery: { push: once, venueTelegram: once, team: told(1800) } })])
        .steps,
    ).toEqual([{ receiver: 'team', step: 'resolved', alertIds: ['al_lost'], ownersOnly: false }])
  })

  it('does not tell of one that closed on another night', () => {
    expect(plan([recovery({ doneAt: at(6 * 3600) })]).steps).toHaveLength(1)
    expect(plan([recovery({ doneAt: at(6 * 3600 + 1) })]).steps).toEqual([])
  })

  it('tells several of a kind in one message, where the receiver groups', () => {
    const steps = plan([recovery(), recovery({ id: 'al_rec2' })]).steps
    expect(steps).toEqual([
      { receiver: 'team', step: 'resolved', alertIds: ['al_rec', 'al_rec2'], ownersOnly: false },
    ])
  })

  it('leaves a pause to its own "back", 10 minutes after it lifted', () => {
    const lifted = (secondsAgo: number) =>
      alert({
        id: 'al_p',
        kind: PAUSED_KIND,
        raisedAt: at(2000),
        doneAt: at(secondsAgo),
        closedByItself: true,
        delivery: toldEveryone,
      })
    expect(plan([lifted(5)]).steps).toEqual([])
    expect(plan([lifted(601)]).steps.map((s) => s.step)).toEqual(['back', 'back', 'back'])
  })

  describe('a refused hold release, which opts in although the owners may press Done', () => {
    /** Told to the owners' push and Restro's team, as every owners' money alert is. */
    const refused = (partial: Partial<PlannedAlert> = {}) =>
      alert({
        id: 'al_rel',
        kind: PAYMENT_RELEASE_REFUSED_KIND,
        raisedAt: at(2000),
        doneAt: at(5),
        closedByItself: true,
        delivery: { push: told(1800), team: told(1800) },
        ...partial,
      })

    it('tells the owners and the team once when the bank dropped the hold', () => {
      expect(plan([refused()]).steps).toEqual([
        { receiver: 'push', step: 'resolved', alertIds: ['al_rel'], ownersOnly: true },
        { receiver: 'team', step: 'resolved', alertIds: ['al_rel'], ownersOnly: false },
      ])
      const once = { ...told(1800), resolvedAt: iso(3) }
      expect(plan([refused({ delivery: { push: once, team: once } })]).steps).toEqual([])
    })

    it('tells only a receiver that heard of it', () => {
      expect(plan([refused({ delivery: { team: told(1800) } })]).steps).toEqual([
        { receiver: 'team', step: 'resolved', alertIds: ['al_rel'], ownersOnly: false },
      ])
      expect(plan([refused({ delivery: {} })]).steps).toEqual([])
    })

    it('tells nothing new after a person’s Done', () => {
      expect(plan([refused({ closedByItself: false })]).steps).toEqual([])
    })
  })

  describe('refunds from Restro switched back on by Restro’s team (#1081)', () => {
    /** The stray-refund stop, pushed and told to the team. */
    const stop = (doneBy: string) =>
      alert({
        id: 'al_off',
        kind: PAYMENT_REFUND_ROUTE_OFF_KIND,
        raisedAt: at(2000),
        doneAt: at(5),
        closedByItself: closedByItself({
          kind: PAYMENT_REFUND_ROUTE_OFF_KIND,
          doneAt: at(5),
          doneBy,
          details: {},
        }),
        delivery: { push: told(1800), team: told(1800) },
      })

    it('tells each receiver told "off" once that refunds are back on', () => {
      // The same people as the "off" push: its first message goes to every ticked account.
      expect(plan([stop('operator:us_1')]).steps).toEqual([
        { receiver: 'push', step: 'resolved', alertIds: ['al_off'], ownersOnly: false },
        { receiver: 'team', step: 'resolved', alertIds: ['al_off'], ownersOnly: false },
      ])
    })

    it('counts no venue person’s close as Restro’s', () => {
      for (const person of ['user:us_1', 'staff:sm_1', 'guest']) {
        expect(plan([stop(person)]).steps, person).toEqual([])
      }
    })
  })

  it('tells nothing new for a kind a person closes, whoever closed it', () => {
    const answered = alert({
      id: 'al_1',
      doneAt: at(5),
      closedByItself: true,
      telegramRef: '-1:9',
      delivery: toldEveryone,
    })
    expect(plan([answered]).steps).toEqual([
      { receiver: 'venueTelegram', step: 'done_edit', alertIds: ['al_1'], ownersOnly: false },
    ])
  })
})

describe('closedByItself', () => {
  const closed = (doneBy: string | null, details: Record<string, unknown> = {}) => ({
    doneAt: NOW,
    doneBy,
    details,
  })

  it('is Restro itself or an integration, never a person', () => {
    expect(closedByItself(closed('system'))).toBe(true)
    expect(closedByItself(closed('integration:in_1'))).toBe(true)
    for (const person of ['user:us_1', 'staff:sm_1', 'operator:us_2', 'guest', null]) {
      expect(closedByItself(closed(person)), String(person)).toBe(false)
    }
  })

  it('counts Restro’s team only on a kind only the team closes (#1081)', () => {
    const operator = closed('operator:us_2')
    expect(closedByItself({ ...operator, kind: PAYMENT_REFUND_ROUTE_OFF_KIND })).toBe(true)
    expect(closedByItself({ ...operator, kind: PAYMENT_RELEASE_REFUSED_KIND })).toBe(false)
    expect(closedByItself({ ...closed('user:us_1'), kind: PAYMENT_REFUND_ROUTE_OFF_KIND })).toBe(
      false,
    )
  })

  it('is not an open alert, nor one the day’s close cleared', () => {
    expect(closedByItself({ doneAt: null, doneBy: 'system', details: {} })).toBe(false)
    expect(closedByItself(closed('system', { clearedAt: CLEARED_AT_DAY_CLOSE }))).toBe(false)
  })
})

describe('"still paused" at opening', () => {
  const pausedSince = (hoursAgo: number, delivery: DeliveryState = {}) =>
    alert({
      id: 'al_p',
      kind: PAUSED_KIND,
      raisedAt: new Date(OPEN_WINDOW.opensAt.getTime() - hoursAgo * 3_600_000),
      delivery,
    })

  it('tells everyone once when the venue opens still paused', () => {
    const result = plan([pausedSince(5, { suppressed: true })])
    expect(result.steps.map((step) => [step.receiver, step.step])).toEqual([
      ['push', 'still_paused'],
      ['venueTelegram', 'still_paused'],
      ['team', 'still_paused'],
    ])
    expect(result.suppress).toEqual([])
  })

  it('does it once a service day', () => {
    const told: DeliveryState = {
      push: { firstAt: iso(100), lastAt: iso(100), count: 2, stillPausedOn: '2026-10-23' },
      venueTelegram: {
        firstAt: iso(100),
        lastAt: iso(100),
        count: 2,
        stillPausedOn: '2026-10-23',
      },
      team: { firstAt: iso(100), lastAt: iso(100), count: 2, stillPausedOn: '2026-10-23' },
    }
    expect(plan([pausedSince(5, told)]).steps).toEqual([])
  })

  it('says nothing before the venue opens', () => {
    const result = plan([pausedSince(5, { suppressed: true })], { window: CLOSED_WINDOW })
    expect(result.steps).toEqual([])
  })
})

describe('recordStep', () => {
  const first = new Date('2026-10-23T20:00:00Z')

  it('opens a receiver’s state on its first message', () => {
    const state = recordStep({}, 'push', 'new', first)
    expect(state.push).toEqual({
      firstAt: first.toISOString(),
      lastAt: first.toISOString(),
      count: 1,
    })
  })

  it('counts a reminder and keeps the first time', () => {
    const later = new Date(first.getTime() + 600_000)
    const state = recordStep(recordStep({}, 'team', 'new', first), 'team', 'reminder', later)
    expect(state.team).toEqual({
      firstAt: first.toISOString(),
      lastAt: later.toISOString(),
      count: 2,
    })
  })

  it('marks back, the edit to Done and "still paused"', () => {
    let state = recordStep({}, 'venueTelegram', 'new', first)
    state = recordStep(state, 'venueTelegram', 'done_edit', first)
    expect(state.venueTelegram?.editedDoneAt).toBe(first.toISOString())
    state = recordStep(state, 'venueTelegram', 'back', first)
    expect(state.venueTelegram?.backAt).toBe(first.toISOString())
    state = recordStep(state, 'venueTelegram', 'still_paused', first, { day: '2026-10-23' })
    expect(state.venueTelegram?.stillPausedOn).toBe('2026-10-23')
  })

  it('marks resolved, and keeps the count and the last message’s time (#1060)', () => {
    const later = new Date(first.getTime() + 600_000)
    const state = recordStep(recordStep({}, 'team', 'new', first), 'team', 'resolved', later)
    expect(state.team).toEqual({
      firstAt: first.toISOString(),
      lastAt: first.toISOString(),
      count: 1,
      resolvedAt: later.toISOString(),
    })
    expect(readDelivery(withDelivery({}, state))).toEqual(state)
  })
})

describe('the state in the alert’s details', () => {
  it('reads what was written and shrugs off what was not', () => {
    const state = recordStep({}, 'push', 'new', NOW)
    expect(readDelivery({ delivery: state, reference: 'K7Q' })).toEqual(state)
    expect(readDelivery({})).toEqual({})
    expect(readDelivery({ delivery: { push: 'yes' } })).toEqual({})
  })

  it('writes it back beside the other details', () => {
    const state = recordStep({}, 'team', 'new', NOW)
    expect(withDelivery({ reference: 'K7Q' }, state)).toEqual({ reference: 'K7Q', delivery: state })
  })
})

describe('a receiver an alert keeps quiet (#503)', () => {
  const refunded = (id: string, quiet: boolean) =>
    alert({
      id,
      kind: 'payment_refunded',
      ...(quiet ? { quietFor: ['push'] as const } : {}),
    })

  it('skips the push of a refund the owners need not be pushed about, and still tells the group', () => {
    const result = plan([refunded('al_own', true)])
    expect(result.steps).toEqual([
      { receiver: 'venueTelegram', step: 'new', alertIds: ['al_own'], ownersOnly: false },
    ])
  })

  it('pushes a refund outside Restro to the owners alone, at any hour', () => {
    const result = plan([refunded('al_out', false), refunded('al_own', true)], {
      window: CLOSED_WINDOW,
    })
    expect(result.steps).toEqual([
      { receiver: 'push', step: 'new', alertIds: ['al_out'], ownersOnly: true },
      { receiver: 'venueTelegram', step: 'new', alertIds: ['al_out'], ownersOnly: false },
      { receiver: 'venueTelegram', step: 'new', alertIds: ['al_own'], ownersOnly: false },
    ])
    expect(result.suppress).toEqual([])
  })
})
