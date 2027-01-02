import { describe, expect, it } from 'vitest'

import { DEFAULT_ORDERING_SETTINGS, type OrderingSettings } from '../ordering-settings'
import { guestNight, phonesMaySend } from '../service-hours'
import {
  ALERT_RULES,
  alertPermission,
  BILL_TO_CLOSE_KIND,
  CONNECTION_UNREADABLE_KIND,
  CONNECTION_UNSTABLE_KIND,
  CONNECTIONS_PAUSED_TOGETHER_KIND,
  FLOOR_TABLES_GONE_KIND,
  FLOOR_TABLES_NEW_KIND,
  MENU_CHANGED_A_LOT_KIND,
  ORDER_PACE_KIND,
  ORDER_RATE_KIND,
  ORDER_UNCONFIRMED_KIND,
  OUT_OF_STOCK_KIND,
  PAUSED_KIND,
  PAYING_PAUSED_KIND,
  PAYING_UNSTABLE_KIND,
  PAYMENT_ACCESS_REFUSED_KIND,
  PAYMENT_ACCESS_REFUSED_TEAM_KIND,
  PAYMENT_ACCESS_WAITING_KIND,
  PAYMENT_ACCOUNT_LOST_KIND,
  PAYMENT_ALERT_KINDS,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_DISPUTED_KIND,
  PAYMENT_HOLD_EXPIRED_KIND,
  PAYMENT_KEY_REFUSED_KIND,
  PAYMENT_LINES_NOT_BACK_KIND,
  PAYMENT_OUTCOME_UNKNOWN_KIND,
  PAYMENT_PERMISSION_MISSING_KIND,
  PAYMENT_RECOVERY_FAILING_KIND,
  PAYMENT_REFUND_ALARM_KIND,
  PAYMENT_REFUND_FAILED_KIND,
  PAYMENT_REFUND_HELD_KIND,
  PAYMENT_REFUND_ROUTE_OFF_KIND,
  PAYMENT_REFUND_TWICE_KIND,
  PAYMENT_REFUNDED_KIND,
  PAYMENT_RELEASE_REFUSED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_STUCK_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  PRE_OPENING_KIND,
  PREPAYMENT_DEDUCTION_UNPROVEN_KIND,
  PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND,
  PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND,
  quietReceivers,
  ruleOf,
  SONG_HOLD_EMAIL_REFUSED_KIND,
  SONG_REPORT_KIND,
  serviceHoursWindow,
  TABLE_CODE_BLOCK_KIND,
  TEAM_ALERT_KINDS,
} from './alert-rules'
import { ORDER_RATE_ALERT } from './order-rate'
import { CONNECTION_UNSTABLE_ALERT } from './pauses'
import { ORDER_PACE_ALERT } from './send-guards'
import { ORDER_UNCONFIRMED_ALERT } from './sent-order'

const SOFIA = 'Europe/Sofia'

const friday = { opens: '22:00', lastOrders: '04:00', closes: '05:00' }
const settings: OrderingSettings = {
  ...DEFAULT_ORDERING_SETTINGS,
  serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: friday },
}

describe('the kinds other tickets raise', () => {
  it('are the names those tickets write', () => {
    expect(ORDER_UNCONFIRMED_KIND).toBe(ORDER_UNCONFIRMED_ALERT)
    expect(ORDER_RATE_KIND).toBe(ORDER_RATE_ALERT)
    expect(ORDER_PACE_KIND).toBe(ORDER_PACE_ALERT)
    expect(CONNECTION_UNSTABLE_KIND).toBe(CONNECTION_UNSTABLE_ALERT)
  })
})

describe('the money alerts (D122 §7)', () => {
  it('are told outside service hours and repeated until Done: those seven, no other kind', () => {
    const repeating = Object.entries(ALERT_RULES)
      .filter(([, rule]) => rule.untilDone === true)
      .map(([kind]) => kind)
    expect(repeating.sort()).toEqual([...PAYMENT_ALERT_KINDS].sort())
    for (const kind of PAYMENT_ALERT_KINDS) {
      const rule = ruleOf(kind, 'venue')
      expect(rule.outsideServiceHours).toBe(true)
      expect(rule.push?.reminder).toMatchObject({ afterMs: 5 * 60_000, max: Infinity })
      expect(rule.team?.reminder).toBeNull()
    }
  })
})

describe('a refused access (#1290)', () => {
  it('tells the venue and the team by two alerts, each once, and both close by themselves', () => {
    const venue = ruleOf(PAYMENT_ACCESS_REFUSED_KIND, 'venue')
    expect(venue.push).not.toBeNull()
    expect(venue.team).toBeNull()
    const team = ruleOf(PAYMENT_ACCESS_REFUSED_TEAM_KIND, 'restro')
    expect([team.push, team.venueTelegram]).toEqual([null, null])
    expect(team.team).toMatchObject({ firstDelayMs: 0, reminder: null })
    expect([venue.closesItself, team.closesItself]).toEqual([true, true])
  })
})

describe('the team’s own alerts (D122 §7)', () => {
  it('list every kind told to the team alone', () => {
    const teamOnly = Object.entries(ALERT_RULES)
      .filter(([, rule]) => rule.team !== null && rule.push === null && rule.venueTelegram === null)
      .map(([kind]) => kind)
    expect([...TEAM_ALERT_KINDS].sort()).toEqual(teamOnly.sort())
  })
})

describe('the one permission of a kind (#1275)', () => {
  it('is named by every kind somebody at the venue is told of or sees, and by none of the team’s', () => {
    const unnamed = Object.entries(ALERT_RULES)
      .filter(([, rule]) => rule.permission === null)
      .map(([kind]) => kind)
    expect(unnamed.sort()).toEqual([...TEAM_ALERT_KINDS].sort())
  })

  it('is as written here, kind by kind', () => {
    const named: Record<string, string[]> = {}
    for (const [kind, { permission }] of Object.entries(ALERT_RULES)) {
      if (permission !== null) named[permission] = [...(named[permission] ?? []), kind].sort()
    }
    expect(named).toEqual(
      Object.fromEntries(
        Object.entries({
          'calls.see': [
            ORDER_UNCONFIRMED_KIND,
            PAUSED_KIND,
            PRE_OPENING_KIND,
            MENU_CHANGED_A_LOT_KIND,
            BILL_TO_CLOSE_KIND,
            OUT_OF_STOCK_KIND,
            PAYMENT_STRANDED_KIND,
            PAYMENT_CHECK_FAILED_KIND,
          ],
          'payments.todo_see': [
            PAYMENT_UNCONFIRMED_KIND,
            PAYMENT_LINES_NOT_BACK_KIND,
            PAYMENT_CAPTURE_FAILED_KIND,
            PAYMENT_HOLD_EXPIRED_KIND,
            PAYMENT_RELEASE_REFUSED_KIND,
            PAYING_PAUSED_KIND,
            PAYMENT_REFUNDED_KIND,
            PAYMENT_REFUND_HELD_KIND,
            PAYMENT_REFUND_FAILED_KIND,
            PAYMENT_REFUND_TWICE_KIND,
            PAYMENT_REFUND_ALARM_KIND,
            PAYMENT_REFUND_ROUTE_OFF_KIND,
            PAYMENT_DISPUTED_KIND,
            PREPAYMENT_DEDUCTION_UNPROVEN_KIND,
            PREPAYMENT_REFUNDED_WHILE_DEDUCTED_KIND,
            PREPAYMENT_DISPUTED_WHILE_DEDUCTED_KIND,
            PAYMENT_ACCOUNT_LOST_KIND,
            PAYMENT_ACCESS_REFUSED_KIND,
          ],
          'tables.payment_table': [FLOOR_TABLES_NEW_KIND],
          'tables.pos_tables': [FLOOR_TABLES_GONE_KIND],
          'songs.see': [SONG_REPORT_KIND],
        }).map(([key, kinds]) => [key, kinds.sort()]),
      ),
    )
  })

  it('follows the audience for a kind without a rule, and never lets a venue read the team’s', () => {
    expect(alertPermission('something_new', 'venue')).toBe('calls.see')
    expect(alertPermission('something_new', 'restro')).toBeNull()
    expect(alertPermission(PAUSED_KIND, 'restro')).toBeNull()
  })

  it('rings nobody for money without the one permission of that (the phones, not the list)', () => {
    const rings = Object.entries(ALERT_RULES)
      .filter(([, { push }]) => push?.asks !== undefined || push?.reminder?.asks !== undefined)
      .map(([kind, { permission, push }]) => [permission, push?.asks ?? push?.reminder?.asks, kind])
    expect(new Set(rings.map(([, asks]) => asks))).toEqual(new Set(['payments.alerts']))
    expect(rings.filter(([permission]) => permission !== 'payments.todo_see')).toEqual([
      ['calls.see', 'payments.alerts', PAUSED_KIND],
    ])
  })
})

describe('ruleOf (D120: who is told, how often)', () => {
  it('tells the ticked accounts, the venue group and the Restro team about an Unconfirmed order', () => {
    const rule = ruleOf(ORDER_UNCONFIRMED_KIND, 'venue')
    expect(rule.push).toMatchObject({ firstDelayMs: 10_000, minGapMs: 60_000 })
    expect(rule.push?.reminder).toEqual({ afterMs: 10 * 60_000, max: 1 })
    expect(rule.venueTelegram).not.toBeNull()
    expect(rule.team?.minGapMs).toBe(10 * 60_000)
  })

  it('tells a pause once, with "back"; reminds owners once after an hour and the team hourly, 3 at most', () => {
    const rule = ruleOf(PAUSED_KIND, 'venue')
    expect(rule.back).toBe(true)
    expect(rule.closesItself).toBe(true)
    expect(rule.push?.reminder).toEqual({ afterMs: 60 * 60_000, max: 1, asks: 'payments.alerts' })
    expect(rule.venueTelegram?.reminder).toBeNull()
    expect(rule.team?.reminder).toEqual({ afterMs: 60 * 60_000, max: 3 })
  })

  it("sends the guards' trips to the Restro team only, grouped", () => {
    for (const kind of [ORDER_RATE_KIND, ORDER_PACE_KIND, CONNECTION_UNSTABLE_KIND]) {
      const rule = ruleOf(kind, 'restro')
      expect(rule.push).toBeNull()
      expect(rule.venueTelegram).toBeNull()
      expect(rule.team?.minGapMs).toBe(10 * 60_000)
    }
  })

  it('leaves the stock notice to Tonight', () => {
    const rule = ruleOf('item_out_of_stock', 'venue')
    expect([rule.push, rule.venueTelegram, rule.team]).toEqual([null, null, null])
  })

  it('treats a kind it does not know by its audience', () => {
    expect(ruleOf('something_new', 'restro').team).not.toBeNull()
    expect(ruleOf('something_new', 'restro').push).toBeNull()
    expect(ruleOf('something_new', 'venue').push).not.toBeNull()
  })

  it('closes by answer only the two payment questions a card hold waits on (#162) and a guest’s song report (#530)', () => {
    const byAnswer = Object.entries(ALERT_RULES)
      .filter(([, rule]) => rule.closesByAnswer)
      .map(([kind]) => kind)
    expect(byAnswer.sort()).toEqual([
      'payment_lines_not_back',
      'payment_unconfirmed',
      'song_report',
    ])
    expect(ruleOf('something_new', 'venue').closesByAnswer).toBe(false)
    expect(ruleOf(PAUSED_KIND, 'venue').closesByAnswer).toBe(false)
  })

  it('lets only the pre-opening check, the money alerts, the refund warnings, a big menu change, the floor’s tables, an empty bill left to staff, and the team’s alerts that daytime work can raise outside service hours', () => {
    const outside = Object.entries(ALERT_RULES)
      .filter(([, rule]) => rule.outsideServiceHours)
      .map(([kind]) => kind)
    expect(outside.sort()).toEqual(
      [
        'pre_opening_check',
        ...PAYMENT_ALERT_KINDS,
        // #503: a refund outside Restro reaches the owners at any hour, and so does the stop.
        PAYMENT_REFUNDED_KIND,
        PAYMENT_REFUND_ROUTE_OFF_KIND,
        // D191: a menu read runs at any hour, and the menu it changed is already live.
        MENU_CHANGED_A_LOT_KIND,
        // #920: a POS vendor's outage is the team's whatever the anchor venue's hours.
        CONNECTIONS_PAUSED_TOGETHER_KIND,
        // #960: a floor read runs at any hour; its new and gone tables are the owner's to sort.
        FLOOR_TABLES_NEW_KIND,
        FLOOR_TABLES_GONE_KIND,
        // #1050: a recovery that keeps failing may leave guests’ money held at any hour.
        PAYMENT_RECOVERY_FAILING_KIND,
        // D213: a venue may remove Restro at the provider by day, while it is closed.
        PAYMENT_OUTCOME_UNKNOWN_KIND,
        // #1290: access may be refused by day, and so a release or a refund may wait by day.
        PAYMENT_ACCESS_WAITING_KIND,
        // #1290: Restro's team hears of a refused access, key or permission at any hour.
        PAYMENT_ACCESS_REFUSED_TEAM_KIND,
        // #1465: the last guests pay as the venue closes, and a dropped task is never raised again.
        BILL_TO_CLOSE_KIND,
        PAYMENT_KEY_REFUSED_KIND,
        PAYMENT_PERMISSION_MISSING_KIND,
        // #1290: any write of the account's record may find an entry nobody can read.
        'payment_record_unreadable',
        // #1290: a call refused three times running and a refused refund key are seen by day too.
        'payment_call_refused',
        'payment_refund_key_refused',
        // #1328: a prepayment is paid, and gets stuck, by day too.
        PAYMENT_STUCK_KIND,
        // #1332: the check before opening, a daytime prepayment and a daytime song request raise these.
        CONNECTION_UNSTABLE_KIND,
        CONNECTION_UNREADABLE_KIND,
        PAYING_UNSTABLE_KIND,
        SONG_HOLD_EMAIL_REFUSED_KIND,
      ].sort(),
    )
  })

  it('keeps an ordering phone’s trips and the code block quiet outside service hours (#1332)', () => {
    for (const kind of [ORDER_RATE_KIND, ORDER_PACE_KIND, TABLE_CODE_BLOCK_KIND]) {
      expect(ruleOf(kind, 'restro'), kind).toEqual(ruleOf('something_new', 'restro'))
      expect(ruleOf(kind, 'restro').outsideServiceHours, kind).toBe(false)
    }
  })
})

describe('a payment that stays where it should not (#112, #1328)', () => {
  it('tells Restro’s team alone at any hour, grouped as the team’s other alerts are', () => {
    const rule = ruleOf(PAYMENT_STUCK_KIND, 'restro')
    expect(rule).toEqual({ ...ruleOf('something_new', 'restro'), outsideServiceHours: true })
    expect(rule.team).toEqual({ firstDelayMs: 0, minGapMs: 10 * 60_000, reminder: null })
    expect(rule.push).toBeNull()
    expect(rule.venueTelegram).toBeNull()
  })
})

describe('a payment that waits for access (#1290)', () => {
  it('tells Restro’s team alone, once, at any hour', () => {
    const rule = ruleOf(PAYMENT_ACCESS_WAITING_KIND, 'restro')
    expect(rule).toEqual(ruleOf(PAYMENT_OUTCOME_UNKNOWN_KIND, 'restro'))
    expect(TEAM_ALERT_KINDS).toContain('payment_access_waiting')
  })
})

describe('unstable connections and unstable paying (D120, #1332)', () => {
  it('tell Restro’s team alone at any hour, grouped as the team’s other alerts are', () => {
    for (const kind of [CONNECTION_UNSTABLE_KIND, PAYING_UNSTABLE_KIND]) {
      const rule = ruleOf(kind, 'restro')
      expect(rule, kind).toEqual({
        ...ruleOf('something_new', 'restro'),
        outsideServiceHours: true,
      })
      expect(rule.team, kind).toEqual({ firstDelayMs: 0, minGapMs: 10 * 60_000, reminder: null })
    }
  })
})

describe('an answer Restro can’t read (#919)', () => {
  it('tells Restro’s team alone, at once, with no reminder', () => {
    const rule = ruleOf(CONNECTION_UNREADABLE_KIND, 'restro')
    expect(rule.team).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.push).toBeNull()
    expect(rule.venueTelegram).toBeNull()
    expect(rule.back).toBe(false)
    expect(TEAM_ALERT_KINDS).toContain(CONNECTION_UNREADABLE_KIND)
  })
})

describe('venues on one POS paused together (#920)', () => {
  it('tells Restro’s team alone, at once, leaving the repeat to the worker’s grouping', () => {
    const rule = ruleOf(CONNECTIONS_PAUSED_TOGETHER_KIND, 'restro')
    expect(rule.team).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.push).toBeNull()
    expect(rule.venueTelegram).toBeNull()
    expect(rule.back).toBe(false)
    expect(TEAM_ALERT_KINDS).toContain(CONNECTIONS_PAUSED_TOGETHER_KIND)
  })
})

describe('a menu that changed a lot (D191)', () => {
  it('tells the ticked accounts, the venue group and the team once, at any hour', () => {
    const rule = ruleOf(MENU_CHANGED_A_LOT_KIND, 'venue')
    expect(rule.push).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.venueTelegram).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.team).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.outsideServiceHours).toBe(true)
    expect([rule.untilDone ?? false, rule.closesByAnswer, rule.closesItself]).toEqual([
      false,
      false,
      false,
    ])
  })
})

describe('a refund outside Restro (#503)', () => {
  it('pushes once to the owners, at once, and tells the venue group once', () => {
    const rule = ruleOf(PAYMENT_REFUNDED_KIND, 'venue')
    expect(rule.push).toEqual({
      firstDelayMs: 0,
      minGapMs: 0,
      reminder: null,
      asks: 'payments.alerts',
    })
    expect(rule.venueTelegram).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
    expect(rule.team).toBeNull()
  })

  it('pushes only a refund outside Restro the stop has not already told the owners of', () => {
    expect(
      quietReceivers(PAYMENT_REFUNDED_KIND, { outsideRestro: true }, { ordering: true }),
    ).toEqual([])
    // Restro's own refund (no mark of outside): the group's storno message only.
    expect(quietReceivers(PAYMENT_REFUNDED_KIND, {}, { ordering: true })).toEqual(['push'])
    // A stray refund whose stop pushed already: one push, not two.
    expect(
      quietReceivers(
        PAYMENT_REFUNDED_KIND,
        { outsideRestro: true, ownersToldBy: 'al_stop' },
        { ordering: true },
      ),
    ).toEqual(['push'])
    // The provider holds it (#1398): no storno to make until it is made, so the owners only.
    expect(
      quietReceivers(
        PAYMENT_REFUNDED_KIND,
        { outsideRestro: true, held: true },
        { ordering: true },
      ),
    ).toEqual(['venueTelegram'])
    // No receipt covers that card's money (#1290): the group's message asks for a storno that
    // nobody owes, so it is not sent; the owners are told of the refund all the same.
    expect(
      quietReceivers(
        PAYMENT_REFUNDED_KIND,
        { outsideRestro: true, noReceipt: true },
        { ordering: true },
      ),
    ).toEqual(['venueTelegram'])
    // Every other kind keeps its receivers.
    expect(
      quietReceivers(PAYMENT_REFUND_ROUTE_OFF_KIND, { outsideRestro: true }, { ordering: true }),
    ).toEqual([])
    expect(quietReceivers(PAUSED_KIND, {}, { ordering: true })).toEqual([])
  })

  it('sends nothing more about an alert that closed without a word (#1290)', () => {
    for (const kind of [
      PAYING_PAUSED_KIND,
      PAYMENT_ACCESS_REFUSED_KIND,
      PAYMENT_ACCESS_REFUSED_TEAM_KIND,
      PAYMENT_KEY_REFUSED_KIND,
    ]) {
      expect(quietReceivers(kind, { closedQuietly: true }, { ordering: true })).toEqual([
        'push',
        'venueTelegram',
        'team',
      ])
      expect(quietReceivers(kind, {}, { ordering: true })).toEqual([])
    }
  })

  it('sends nothing more to those another alert tells the same (#1290)', () => {
    for (const kind of [
      PAYING_PAUSED_KIND,
      PAYMENT_ACCESS_REFUSED_KIND,
      PAYMENT_ACCOUNT_LOST_KIND,
    ]) {
      expect(quietReceivers(kind, { quietFor: ['team', 'push'] }, { ordering: true })).toEqual([
        'push',
        'team',
      ])
      expect(quietReceivers(kind, { quietFor: [] }, { ordering: true })).toEqual([])
      expect(quietReceivers(kind, { quietFor: 'push' }, { ordering: true })).toEqual([])
    }
  })
})

describe('a pause at a venue with Ordering off (#1339)', () => {
  it('is kept from its people, never from Restro’s team', () => {
    expect(quietReceivers(PAUSED_KIND, {}, { ordering: false })).toEqual(['push', 'venueTelegram'])
    expect(quietReceivers(PAUSED_KIND, {}, { ordering: true })).toEqual([])
    // Only the pause's alert is about ordering: every other kind keeps its receivers.
    expect(quietReceivers(PAYMENT_REFUND_ROUTE_OFF_KIND, {}, { ordering: false })).toEqual([])
    expect(
      quietReceivers(PAYMENT_REFUNDED_KIND, { outsideRestro: true }, { ordering: false }),
    ).toEqual([])
  })
})

describe('serviceHoursWindow', () => {
  it('opens in the evening and closes past midnight on the same service day', () => {
    const window = serviceHoursWindow(settings, SOFIA, '07:00', new Date('2026-10-23T20:00:00Z'))
    // Friday 2026-10-23, 23:00 local.
    expect(window.date).toBe('2026-10-23')
    expect(window.opensAt?.toISOString()).toBe('2026-10-23T19:00:00.000Z')
    expect(window.closesAt?.toISOString()).toBe('2026-10-24T02:00:00.000Z')
    expect(window.inService).toBe(true)
  })

  it('is still the same service day after midnight', () => {
    const window = serviceHoursWindow(settings, SOFIA, '07:00', new Date('2026-10-24T00:30:00Z'))
    expect(window.date).toBe('2026-10-23')
    expect(window.inService).toBe(true)
  })

  it('is out of service before opening and after closing', () => {
    expect(
      serviceHoursWindow(settings, SOFIA, '07:00', new Date('2026-10-23T15:00:00Z')).inService,
    ).toBe(false)
    expect(
      serviceHoursWindow(settings, SOFIA, '07:00', new Date('2026-10-24T03:00:00Z')).inService,
    ).toBe(false)
  })

  it('has no window on a day the venue is closed', () => {
    const window = serviceHoursWindow(settings, SOFIA, '07:00', new Date('2026-10-21T20:00:00Z'))
    expect(window).toMatchObject({ date: '2026-10-21', opensAt: null, closesAt: null })
    expect(window.inService).toBe(false)
  })

  it('is in service at every hour where no weekday is opened, though phones may not order (#1336, #1338)', () => {
    const none = DEFAULT_ORDERING_SETTINGS
    const start = Date.parse('2026-10-19T00:00:00Z')
    for (let hour = 0; hour < 7 * 24; hour++) {
      const now = new Date(start + hour * 3_600_000)
      const window = serviceHoursWindow(none, SOFIA, '07:00', now)
      const mayOrder = phonesMaySend(guestNight(none, SOFIA, '07:00', now))
      expect({ mayOrder, ...window }, now.toISOString()).toEqual({
        mayOrder: false,
        inService: true,
        // No hours, so no opening and no closing is made up.
        opensAt: null,
        closesAt: null,
        date: window.date,
      })
    }
  })

  it('is in service outside the hours while a table staff opened then is open (#1338)', () => {
    for (const at of [
      '2026-10-23T15:00:00Z', // before opening
      '2026-10-24T03:00:00Z', // after closing
      '2026-10-21T20:00:00Z', // a closed weekday
    ]) {
      const now = new Date(at)
      const unmarked = serviceHoursWindow(settings, SOFIA, '07:00', now)
      expect(unmarked.inService, at).toBe(false)
      expect(serviceHoursWindow(settings, SOFIA, '07:00', now, true), at).toEqual({
        ...unmarked,
        inService: true,
      })
    }
  })
})

describe('a guest’s song report (#530)', () => {
  it('is closed by an answer only, never by Done or the day’s close, and never reminds', () => {
    const rule = ruleOf(SONG_REPORT_KIND, 'venue')
    expect(rule).toMatchObject({ closesByAnswer: true, closesItself: false })
    expect(rule.push?.reminder).toBeNull()
    expect(rule.team).toBeNull()
    expect(SONG_REPORT_KIND).toBe('song_report')
  })
})

describe('the floor’s new and gone tables (#960)', () => {
  it('pushes to the people who tag tables once, at any hour, and to no group or team', () => {
    for (const kind of [FLOOR_TABLES_NEW_KIND, FLOOR_TABLES_GONE_KIND]) {
      const rule = ruleOf(kind, 'venue')
      expect(rule.push).toEqual({ firstDelayMs: 0, minGapMs: 0, reminder: null })
      expect(rule.venueTelegram).toBeNull()
      expect(rule.team).toBeNull()
      expect(rule.outsideServiceHours).toBe(true)
      expect([rule.untilDone ?? false, rule.closesByAnswer, rule.closesItself]).toEqual([
        false,
        false,
        false,
      ])
    }
  })
})

describe('a refused hold release that the bank drops after all (#1060)', () => {
  it('is announced resolved, and stays a money alert the owners may still mark Done', () => {
    const rule = ruleOf(PAYMENT_RELEASE_REFUSED_KIND, 'venue')
    expect(rule.resolvedNotice).toBe(true)
    expect([rule.untilDone ?? false, rule.closesByAnswer, rule.closesItself]).toEqual([
      true,
      false,
      false,
    ])
    const { resolvedNotice: _, ...rest } = rule
    expect(rest).toEqual(ruleOf(PAYMENT_CAPTURE_FAILED_KIND, 'venue'))
  })
})
