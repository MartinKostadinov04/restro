// The Log's sentences (#86; plan `2026-10-27-tonight-log-plan.md` §5, §8): a test fails when a kind
// of `LOG_KINDS` has none, `lease.taken_over` never shows, every string a sentence uses exists in
// both languages with the same parameters, and the plan's sentences read as written.
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import type { LogLineView } from '@/server/tonight/night-view'

import bg from '../../messages/bg.json'
import en from '../../messages/en.json'
import * as sentences from './log-sentence'
import {
  logSentence,
  type Say,
  SENTENCES,
  SET_UP_SENTENCES,
  type SentenceContext,
  SONG_GREETING_STATUS_SENTENCES,
  SONG_STATUS_SENTENCES,
} from './log-sentence'
import { PAYMENT_STATE_WORDS } from './payment-state-words'

const messages = {
  bg: bg.tonight as unknown as Record<string, string>,
  en: en.tonight as unknown as Record<string, string>,
}

type SetUpStep = keyof typeof SET_UP_SENTENCES
const SET_UP_STEPS = Object.keys(SET_UP_SENTENCES) as SetUpStep[]
const BORIS: LogLineView['by'] = { who: { kind: 'person', name: 'Boris' }, telegram: false }

/** Fills `{name}` and the one plural of `so_items`; enough for the sentences. */
function fill(template: string, values: Record<string, string | number> = {}): string {
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? `{${name}}`))
}

function context(locale: 'bg' | 'en', used: Set<string>): SentenceContext {
  const say: Say = (key, values) => {
    used.add(key)
    const template = messages[locale][key]
    if (template === undefined) throw new Error(`no ${locale} string "${key}"`)
    return fill(template, values)
  }
  return {
    say,
    table: (line) => (line.table === null ? say('lg_no_table') : say('tb', { n: line.table })),
    who: (by) =>
      by.who.kind === 'person'
        ? by.who.name
        : by.who.kind === 'guest'
          ? 'guest'
          : by.who.kind === 'restro_team'
            ? say('lg_restro_team')
            : 'Restro',
    money: (minor) => `€${(minor / 100).toFixed(2)}`,
    source: 'Mistral',
    paymentStates: {},
  }
}

const line = (kind: LogLineView['kind'], fields: Partial<LogLineView> = {}): LogLineView => ({
  seq: 1,
  time: '01:30',
  kind,
  table: '7',
  numbered: true,
  sentOrderId: null,
  reference: null,
  state: null,
  reason: null,
  answer: null,
  by: { who: { kind: 'person', name: 'Maria' }, telegram: false },
  scope: null,
  cause: null,
  alertTitle: null,
  guard: null,
  setting: [],
  subject: null,
  heldCount: null,
  codeCount: null,
  amountMinor: null,
  paymentState: null,
  paymentReason: null,
  accessRefused: false,
  paymentAnswer: null,
  provider: null,
  disputeState: null,
  refundFailed: false,
  stornoUndone: false,
  refundSeenUndone: false,
  paymentId: null,
  sentOrdersOfDay: null,
  openBills: null,
  endedEarly: false,
  outsideHours: false,
  reservationStatus: null,
  songStatus: null,
  songGreeting: null,
  songReason: null,
  callKinds: [],
  callUndone: false,
  ...fields,
})

/** Every word a changed setting can be named by (S15). */
const SETTING_WORDS = [
  'pay_table',
  'table_tag',
  'table_link',
  'tables_removed',
  'tables_archived',
  'hours',
  'limits',
  'location',
  'calls',
  'alerts',
  'telegram',
  'pay_rule',
  'paying',
  'payments',
  'refunds',
  'setting',
] as const satisfies readonly LogLineView['setting'][number][]

/** Everything the Log can say Restro's team changed (D211). */
const TEAM_PARTS = [
  'menus',
  'tables',
  'areas',
  'venue',
  'organization',
  'system',
  'modules',
  'sync',
  'publish',
  'features',
] as const satisfies readonly NonNullable<LogLineView['changed']>[]

/** The kinds no screen shows. */
const HIDDEN = [
  'lease.taken_over',
  'payment.hold_unread',
  'payment.hold',
  'payment.lines_checked',
] as const satisfies readonly LogLineView['kind'][]

/** What a line about a payment that is stuck always carries (#1290). */
const stuckFields = (kind: LogLineView['kind']): Partial<LogLineView> => {
  const paidFor = { of: 'table', song: null, paymentNumber: 'AB3CD' } as const
  if (kind === 'payment.not_ended') {
    return { paidFor, stuck: { kind: 'not_ended', word: 'pn_payment_captured' } }
  }
  if (kind === 'payment.team_told') return { paidFor, stuck: { kind: 'not_moving', state: 'held' } }
  return {}
}

type ShownKind = Exclude<LogLineView['kind'], (typeof HIDDEN)[number]>

const SHOWN = (Object.keys(SENTENCES) as LogLineView['kind'][]).filter(
  (kind): kind is ShownKind => !(HIDDEN as readonly string[]).includes(kind),
)

describe("the Log's sentences", () => {
  // That the table covers every kind of `LOG_KINDS` is pinned in the server's tests
  // (server/tonight/log-kinds.test.ts), which may import core's service entry.
  it('has one for every shown kind, and the lease and the failed hold reads alone have none', () => {
    for (const kind of HIDDEN) expect(SENTENCES[kind], kind).toBeNull()
    for (const kind of SHOWN) {
      expect(SENTENCES[kind], kind).toBeTypeOf('function')
    }
  })

  it('never shows a lease taken over', () => {
    expect(logSentence(line('lease.taken_over'), context('en', new Set()))).toBeNull()
    expect(logSentence(line('payment.hold_unread'), context('en', new Set()))).toBeNull()
  })

  for (const locale of ['en', 'bg'] as const) {
    it(`words every shown kind in ${locale}, with no raw code and no "something happened"`, () => {
      for (const kind of SHOWN) {
        const text = logSentence(
          line(kind, { reference: 'K7Q', alertTitle: 'Alert title', ...stuckFields(kind) }),
          {
            ...context(locale, new Set()),
            paymentStates: { held: messages[locale].ps_held ?? '' },
          },
        )
        expect(text, kind).toBeTruthy()
        expect(text, kind).not.toMatch(/\{\w+\}/)
        expect(text, kind).not.toContain(kind)
        expect(text, kind).not.toMatch(/[a-z]+\.[a-z_]+/)
      }
    })
  }

  it('uses only strings that exist in both languages with the same parameters', () => {
    const used = new Set<string>()
    for (const kind of SHOWN) {
      for (const variant of [
        line(kind, {
          reference: 'K7Q',
          state: 'added',
          reason: 'soldout',
          answer: 'found',
          cause: 'staff',
        }),
        line(kind, {
          guard: 'pin',
          setting: ['pay_table'],
          scope: { kind: 'connection', name: null },
          paymentAnswer: 'no_receipt',
        }),
        line(kind, {
          scope: { kind: 'bar', name: 'Main bar' },
          cause: 'vanished',
          state: 'approval',
          paymentAnswer: 'receipt_printed',
        }),
        line(kind, { scope: { kind: 'table', name: null }, cause: 'unreachable', guard: 'other' }),
        line(kind, { setting: [...SETTING_WORDS], paymentReason: 'table_freed' }),
        line(kind, { paymentReason: 'release_refused' }),
        line(kind, { soldOut: { names: ['Mojito'], unnamed: 0, studio: false } }),
        line(kind, { soldOut: { names: ['A', 'B', 'C', 'D'], unnamed: 1, studio: true } }),
        line(kind, { soldOut: { names: [], unnamed: 3, studio: false } }),
        ...SET_UP_STEPS.flatMap((step) =>
          [null, 'person_left', 'account_unlinked', 'giver_holds_less'].flatMap((why) =>
            [false, true].map((ownPhone) =>
              line(kind, {
                setUp: { step, why, device: null, giver: BORIS, ownPhone, replaced: true },
              }),
            ),
          ),
        ),
      ]) {
        logSentence(variant, context('en', used))
        logSentence(variant, context('bg', used))
      }
    }
    const params = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((m) => m[1]).sort()
    for (const key of used) {
      expect(messages.en[key], key).toBeDefined()
      expect(messages.bg[key], key).toBeDefined()
      expect(params(messages.bg[key] as string), key).toEqual(params(messages.en[key] as string))
    }
  })

  it("reads the plan's sentences as written", () => {
    const en = context('en', new Set())
    const so = { reference: 'K7Q', sentOrderId: 'so_A1' }
    expect(logSentence(line('sitting.opened'), en)).toBe('Table 7 opened for phones')
    expect(logSentence(line('sitting.opened', { outsideHours: true }), en)).toBe(
      'Table 7 opened for phones outside opening hours',
    )
    expect(logSentence(line('sitting.ended'), en)).toBe('Table 7 closed for phones')
    expect(logSentence(line('sent_order.state', { ...so, state: 'added' }), en)).toBe(
      'Sent order K7Q: Added',
    )
    expect(
      logSentence(line('sent_order.state', { ...so, state: 'notsent', reason: 'soldout' }), en),
    ).toBe('Sent order K7Q: Not sent (sold out)')
    expect(
      logSentence(line('sent_order.state', { ...so, state: 'added', answer: 'found' }), en),
    ).toBe('Sent order K7Q: Found on the bill')
    expect(logSentence(line('sent_order.landed_late', so), en)).toBe(
      'Sent order K7Q found on the bill',
    )
    const asked = { callKinds: ['ice', 'water'] }
    expect(logSentence(line('waiter_call.called', asked), en)).toBe('Table 7 asked for: Ice, Water')
    expect(logSentence(line('waiter_call.done', asked), en)).toBe(
      'Call at Table 7 handled (Ice, Water)',
    )
    expect(logSentence(line('waiter_call.done', { ...asked, callUndone: true }), en)).toBe(
      'Maria undid "handled" · Table 7',
    )
    expect(logSentence(line('waiter_call.lapsed', asked), en)).toBe(
      'Call at Table 7 ran out (Ice, Water)',
    )
    expect(logSentence(line('service_day.closed', { sentOrdersOfDay: 84 }), en)).toBe(
      'The night closed: 84 sent orders',
    )
    // The night's end (#332): the bills it found still open, counted and named.
    expect(logSentence(line('night.closed', { openBills: 2 }), en)).toBe(
      'The night ended at the closing hour · bills still open: 2',
    )
    expect(logSentence(line('night.closed', { openBills: 1, endedEarly: true }), en)).toBe(
      'Maria ended the night early · bills still open: 1',
    )
    expect(logSentence(line('night.closed', { openBills: 0 }), en)).toBe(
      'The night ended at the closing hour · bills still open: 0',
    )
    expect(logSentence(line('table_code.reissued'), en)).toBe('New code for Table 7')
    expect(logSentence(line('table_code.revealed'), en)).toBe('Code shown for Table 7')
    expect(logSentence(line('table_code.revealed', { codeCount: 3 }), en)).toBe(
      'Codes shown for 3 tables',
    )
    expect(logSentence(line('alert.raised', { alertTitle: 'Sent order not confirmed' }), en)).toBe(
      'Alert: Sent order not confirmed',
    )
    expect(logSentence(line('alert.done', { alertTitle: 'Sent order not confirmed' }), en)).toBe(
      'Alert done: Sent order not confirmed',
    )
    expect(logSentence(line('alert.cleared', { alertTitle: 'Sent order not confirmed' }), en)).toBe(
      'Cleared at the end of the night: Sent order not confirmed',
    )
  })

  it('words a receipt marked Brought, and its Undo by the state the line carries (#200)', () => {
    const en = context('en', new Set())
    const bg = context('bg', new Set())
    const marked = { receipt: { undone: false, paymentNumber: 'KQ7MD' } }
    const undone = { receipt: { undone: true, paymentNumber: 'KQ7MD' } }
    // Screen 1's `r_toast` for the mark; a line without the optional field reads as the mark.
    expect(logSentence(line('receipt.brought', marked), en)).toBe('Receipt for Table 7 brought')
    expect(logSentence(line('receipt.brought'), en)).toBe('Receipt for Table 7 brought')
    expect(logSentence(line('receipt.brought', marked), bg)).toBe('Бележката за Маса 7 е занесена')
    // The lead's words for Undo, awaiting Martin: who, and the number the guest shows.
    expect(logSentence(line('receipt.brought', undone), en)).toBe(
      'Maria undid "receipt brought" · payment KQ7MD',
    )
    expect(logSentence(line('receipt.brought', undone), bg)).toBe(
      'Maria отмени „донесена бележка" · плащане KQ7MD',
    )
    // No amount anywhere in either.
    for (const entry of [marked, undone]) {
      expect(logSentence(line('receipt.brought', entry), en)).not.toMatch(/[€\d]{2,}/)
    }
  })

  it('says what Restro’s team changed, and that it made, deleted or brought back the venue (D211)', () => {
    const say = (locale: 'en' | 'bg') => {
      const c = context(locale, new Set())
      return [
        ...TEAM_PARTS.map((changed) => logSentence(line('restro.changed', { changed }), c)),
        logSentence(line('restro.venue_created'), c),
        logSentence(line('restro.venue_deleted'), c),
        logSentence(line('restro.venue_restored'), c),
      ]
    }
    expect(say('en')).toEqual([
      "Restro's team changed: menus",
      "Restro's team changed: tables",
      "Restro's team changed: areas",
      "Restro's team changed: the venue's details",
      "Restro's team changed: the organisation's details",
      "Restro's team changed: a connected system",
      "Restro's team changed: modules",
      "Restro's team changed: sync rules",
      "Restro's team changed: publish rules",
      "Restro's team changed: guest features",
      "Restro's team created the venue",
      "Restro's team deleted the venue",
      "Restro's team restored the venue",
    ])
    expect(say('bg')).toEqual([
      'Екипът на Restro промени: менютата',
      'Екипът на Restro промени: масите',
      'Екипът на Restro промени: зоните',
      'Екипът на Restro промени: данните на заведението',
      'Екипът на Restro промени: данните на организацията',
      'Екипът на Restro промени: свързана система',
      'Екипът на Restro промени: модулите',
      'Екипът на Restro промени: правилата за синхронизация',
      'Екипът на Restro промени: правилата за публикуване',
      'Екипът на Restro промени: функциите за гостите',
      'Екипът на Restro създаде заведението',
      'Екипът на Restro изтри заведението',
      'Екипът на Restro върна заведението',
    ])
  })

  it('names the scope of a pause and its cause', () => {
    const en = context('en', new Set())
    expect(
      logSentence(
        line('pause.started', { scope: { kind: 'venue', name: null }, cause: 'staff' }),
        en,
      ),
    ).toBe('Ordering paused: All bars · by Maria')
    expect(
      logSentence(line('pause.started', { scope: { kind: 'bar', name: 'Main bar' } }), en),
    ).toBe('Ordering paused: Main bar')
    expect(
      logSentence(
        line('pause.started', { scope: { kind: 'connection', name: null }, cause: 'unreachable' }),
        en,
      ),
    ).toBe("Ordering paused: the connection to Mistral · Mistral didn't answer")
    // Why, after the cause (#918); the codes are never in the sentence.
    expect(
      logSentence(
        line('pause.started', {
          scope: { kind: 'connection', name: null },
          cause: 'unreachable',
          failure: {
            class: 'connect',
            ms: null,
            team: { class: 'connect', netCode: 'ECONNREFUSED' },
          },
        }),
        en,
      ),
    ).toBe(
      "Ordering paused: the connection to Mistral · Mistral didn't answer · Mistral could not be reached",
    )
    expect(
      logSentence(
        line('pause.started', {
          scope: { kind: 'connection', name: null },
          cause: 'unreachable',
          failure: { class: 'timeout', ms: 3000, team: null },
        }),
        context('bg', new Set()),
      ),
    ).toContain(' · Mistral не отговори навреме (3 с)')
    expect(logSentence(line('pause.lifted', { scope: { kind: 'table', name: null } }), en)).toBe(
      'Ordering back on: Table 7',
    )
  })

  it('words a connection pause by its cause, in both languages (#921)', () => {
    const start = (cause: LogLineView['cause'], failure?: LogLineView['failure']) =>
      line('pause.started', {
        scope: { kind: 'connection', name: null },
        cause,
        ...(failure === undefined ? {} : { failure }),
      })
    const refused = { class: 'refused' as const, ms: null, team: null }
    const WORDS = [
      ['training_mode', 'Mistral is in training mode', 'Mistral е в режим на обучение'],
      [
        'fiscal_device',
        "Mistral's fiscal device isn't working",
        'фискалното устройство на Mistral не работи',
      ],
      ['credentials', "Mistral refused Restro's login", 'Mistral отказа влизането на Restro'],
      [
        'no_rights',
        "Restro's user in Mistral lacks a right it needs",
        'потребителят на Restro в Mistral няма нужните права',
      ],
      [
        'cash_desk_missing',
        "Restro's cash desk is missing in Mistral",
        'работното място на Restro липсва в Mistral',
      ],
      ['period_closed', 'the day is closed in Mistral', 'денят в Mistral е приключен'],
      ['other', 'a problem with Mistral', 'проблем с Mistral'],
    ] as const
    for (const [cause, en, bg] of WORDS) {
      // The refusal's own cause is the words: "refused the request" is not said as well.
      expect(logSentence(start(cause, refused), context('en', new Set()))).toBe(
        `Ordering paused: the connection to Mistral · ${en}`,
      )
      expect(logSentence(start(cause, refused), context('bg', new Set()))).toBe(
        `Поръчките са спрени: връзката с Mistral · ${bg}`,
      )
    }
  })

  it('words a pause because Restro can’t read the answers by its cause alone (#919)', () => {
    const start = line('pause.started', {
      scope: { kind: 'connection', name: null },
      cause: 'pos_answer_unreadable',
      failure: { class: 'unparseable' as const, ms: 40, team: null },
    })
    expect(logSentence(start, context('en', new Set()))).toBe(
      "Ordering paused: the connection to Mistral · Restro can't read Mistral's answers",
    )
    expect(logSentence(start, context('bg', new Set()))).toBe(
      'Поръчките са спрени: връзката с Mistral · Restro не може да разчете отговорите на Mistral',
    )
  })

  it('words the settings and staff entries by name, never by id', () => {
    const en = context('en', new Set())
    expect(logSentence(line('role.changed', { subject: 'Manager' }), en)).toBe(
      'Role changed: Manager',
    )
    expect(logSentence(line('staff.changed', { subject: 'Georgi' }), en)).toBe(
      'Staff changed: Georgi',
    )
    expect(logSentence(line('pin.changed', { subject: 'Georgi' }), en)).toBe('PIN changed: Georgi')
    expect(logSentence(line('pin.revealed', { subject: 'Georgi' }), en)).toBe('PIN shown: Georgi')
    expect(logSentence(line('device.changed', { subject: 'Bar tablet' }), en)).toBe(
      'Device changed: Bar tablet',
    )
    expect(logSentence(line('settings.changed', { setting: ['pay_table'] }), en)).toBe(
      'Settings changed: a payment table',
    )
    expect(logSentence(line('settings.changed', { setting: ['table_tag'] }), en)).toBe(
      'Settings changed: a table’s tag',
    )
    expect(logSentence(line('settings.changed', { setting: ['table_link'] }), en)).toBe(
      'Settings changed: the Mistral table a table stands for',
    )
    expect(logSentence(line('settings.changed', { setting: ['tables_removed'] }), en)).toBe(
      'Settings changed: gone tables removed',
    )
    expect(logSentence(line('settings.changed', { setting: ['tables_archived'] }), en)).toBe(
      'Settings changed: gone tables removed automatically',
    )
    expect(logSentence(line('settings.changed', { setting: ['menu_languages'] }), en)).toBe(
      'Settings changed: menu languages',
    )
    // The link's word names the POS the table belongs to; the other two carry no name.
    const bgCtx = context('bg', new Set())
    expect(logSentence(line('settings.changed', { setting: ['menu_languages'] }), bgCtx)).toBe(
      'Променени настройки: езици на менюто',
    )
    expect(logSentence(line('settings.changed', { setting: ['table_link'] }), bgCtx)).toBe(
      'Променени настройки: масата в Mistral, на която отговаря маса',
    )
    expect(logSentence(line('settings.changed', { setting: ['tables_removed'] }), bgCtx)).toBe(
      'Променени настройки: премахнати изчезнали маси',
    )
    expect(logSentence(line('settings.changed', { setting: ['tables_archived'] }), bgCtx)).toBe(
      'Променени настройки: автоматично премахнати изчезнали маси',
    )
    expect(logSentence(line('guard.tripped', { guard: 'cap' }), en)).toBe(
      'A guard stopped an order over the limit',
    )
    expect(logSentence(line('staff.changed', { subject: null }), en)).toBe('Staff changed: someone')
  })

  it('says what was done with a phone, a tablet and their codes, and who gave them (#1280)', () => {
    const say = (
      locale: 'en' | 'bg',
      step: SetUpStep,
      more: Partial<NonNullable<LogLineView['setUp']>> = {},
    ) => {
      const phone = /phone/.test(step)
      const person = phone || /passkey/.test(step)
      const setUp = {
        step,
        device: step.startsWith('own_phone') ? 'iPhone' : null,
        giver: phone ? BORIS : null,
        ownPhone: false,
        why: null,
        replaced: false,
        ...more,
      }
      const subject = person ? 'Ana' : 'Bar tablet'
      const kind = person ? 'staff.changed' : 'device.changed'
      return logSentence(line(kind, { subject, setUp }), context(locale, new Set()))
    }
    const both = (...args: [SetUpStep, Parameters<typeof say>[2]?]) => [
      say('en', ...args),
      say('bg', ...args),
    ]
    expect(both('phone_code_issued')).toEqual([
      'Phone code made: Ana',
      'Направен код за телефон: Ana',
    ])
    expect(both('phone_code_issued', { replaced: true })).toEqual([
      'Phone code made: Ana · the earlier code no longer works',
      'Направен код за телефон: Ana · предишният код вече не важи',
    ])
    expect(both('phone_code_cancelled')).toEqual([
      'Phone code cancelled: Ana · code from Boris',
      'Отменен код за телефон: Ana · код от Boris',
    ])
    expect(both('phone_code_locked')).toEqual([
      'Phone code stopped after too many wrong tries: Ana · code from Boris',
      'Спрян код за телефон след твърде много грешни опити: Ana · код от Boris',
    ])
    const team = { who: { kind: 'restro_team' }, telegram: false } as const
    expect(both('own_phone_added', { giver: team })).toEqual([
      "Phone added: Ana (iPhone) · code from Restro's team",
      'Добавен телефон: Ana (iPhone) · код от Екип Restro',
    ])
    expect(both('own_phone_ended', { why: 'removed' })).toEqual([
      'Phone removed: Ana (iPhone) · code from Boris',
      'Премахнат телефон: Ana (iPhone) · код от Boris',
    ])
    expect(both('own_phone_ended', { why: 'person_left' })).toEqual([
      'Phone removed: Ana (iPhone) · no longer on the staff',
      'Премахнат телефон: Ana (iPhone) · вече не е в персонала',
    ])
    expect(both('own_phone_ended', { why: 'account_unlinked' })).toEqual([
      'Phone removed: Ana (iPhone) · their account was unlinked',
      'Премахнат телефон: Ana (iPhone) · акаунтът вече не е свързан',
    ])
    expect(both('own_phone_ended', { why: 'giver_holds_less' })).toEqual([
      'Phone removed: Ana (iPhone) · Boris no longer has every permission they have',
      'Премахнат телефон: Ana (iPhone) · Boris вече няма всичките им права',
    ])
    // Made on a phone of their own: nobody gave it, though somebody answers for it.
    for (const [step, more, en, bg] of [
      ['phone_code_cancelled', {}, 'Phone code cancelled: Ana', 'Отменен код за телефон: Ana'],
      [
        'phone_code_locked',
        {},
        'Phone code stopped after too many wrong tries: Ana',
        'Спрян код за телефон след твърде много грешни опити: Ana',
      ],
      ['own_phone_added', {}, 'Phone added: Ana (iPhone)', 'Добавен телефон: Ana (iPhone)'],
      [
        'own_phone_ended',
        { why: 'removed' },
        'Phone removed: Ana (iPhone)',
        'Премахнат телефон: Ana (iPhone)',
      ],
    ] as const) {
      expect(both(step, { ...more, ownPhone: true })).toEqual([
        `${en} · code from their own phone`,
        `${bg} · код от собствения им телефон`,
      ])
    }
    expect(both('own_phone_ended', { why: 'giver_holds_less', ownPhone: true })).toEqual(
      both('own_phone_ended', { why: 'giver_holds_less' }),
    )
    expect(both('passkey_added', { device: 'iPhone' })).toEqual([
      'Passkey added: Ana (iPhone)',
      'Добавен ключ за достъп: Ana (iPhone)',
    ])
    expect(both('passkey_removed')).toEqual([
      'Passkey removed: Ana',
      'Премахнат ключ за достъп: Ana',
    ])
    // Nobody to name any more: nothing is said of them.
    expect(both('own_phone_ended', { why: 'giver_holds_less', giver: null, device: null })).toEqual(
      ['Phone removed: Ana', 'Премахнат телефон: Ana'],
    )
    expect(both('code_issued')).toEqual([
      'Tablet code made: Bar tablet',
      'Направен код за таблет: Bar tablet',
    ])
    expect(both('code_cancelled')).toEqual([
      'Tablet code cancelled: Bar tablet',
      'Отменен код за таблет: Bar tablet',
    ])
    expect(both('code_locked')).toEqual([
      'Tablet code stopped after too many wrong tries: Bar tablet',
      'Спрян код за таблет след твърде много грешни опити: Bar tablet',
    ])
    expect(both('paired')).toEqual(['Tablet added: Bar tablet', 'Добавен таблет: Bar tablet'])
  })

  // A price taken away is not a price changed (#991, D196): it gets its own line, as every other
  // removal and switch-off in the Log does, and it says what follows from it — the requests from
  // then on are free, while the ones already waiting keep the price they were asked at.
  it('words the song price taken away apart from a price changed, in both languages', () => {
    const en = context('en', new Set())
    expect(logSentence(line('song_settings.changed', { songStatus: 'price_removed' }), en)).toBe(
      'Song request price removed, so new requests are free',
    )
    expect(logSentence(line('song_settings.changed', { songStatus: 'prices' }), en)).toBe(
      'Song request prices changed',
    )
    const bgCtx = context('bg', new Set())
    expect(logSentence(line('song_settings.changed', { songStatus: 'price_removed' }), bgCtx)).toBe(
      'Премахната цена на музикалните заявки, затова новите заявки са безплатни',
    )
  })

  it("words a payment step with part 2's state word, or without one until #115 sends them", () => {
    const base = { paymentState: 'captured', amountMinor: 3800 }
    const none = context('en', new Set())
    expect(logSentence(line('payment.state', base), none)).toBe('Payment for Table 7')
    const withWord = { ...none, paymentStates: { captured: 'captured' } }
    expect(logSentence(line('payment.state', base), withWord)).toBe(
      'Payment for Table 7, €38.00: captured',
    )
    expect(logSentence(line('payment.answered', { paymentAnswer: 'receipt_printed' }), none)).toBe(
      'Payment for Table 7: Receipt printed',
    )
    expect(logSentence(line('payment.answered', { paymentAnswer: 'no_receipt' }), none)).toBe(
      'Payment for Table 7: No receipt',
    )
  })

  it("words a pay-first sent order's answers as the till's, never as a receipt's (#115)", () => {
    const none = context('en', new Set())
    expect(logSentence(line('payment.answered', { paymentAnswer: 'on_till' }), none)).toBe(
      'Payment for Table 7: On the till',
    )
    expect(logSentence(line('payment.answered', { paymentAnswer: 'not_on_till' }), none)).toBe(
      'Payment for Table 7: Not on the till',
    )
    const bg = context('bg', new Set())
    expect(logSentence(line('payment.answered', { paymentAnswer: 'on_till' }), bg)).toContain(
      'В касата е',
    )
  })

  it('words "Paid twice" (D221)', () => {
    const answered = line('payment.answered', { paymentAnswer: 'paid_twice' })
    expect(logSentence(answered, context('en', new Set()))).toBe(
      'Payment for Table 7: paid twice, the receipt is for the other payment',
    )
    expect(logSentence(answered, context('bg', new Set()))).toContain(
      'платено два пъти, бележката е за другото плащане',
    )
  })

  // D202: paid by card, the close not confirmed; the manager closes it in the venue's POS.
  it('words "I\'ll close it" with the venue\'s POS by name', () => {
    const answered = line('payment.answered', { paymentAnswer: 'close_on_till' })
    expect(logSentence(answered, context('en', new Set()))).toBe(
      'Payment for Table 7: To be closed in Mistral by hand',
    )
    expect(logSentence(answered, context('bg', new Set()))).toContain(
      'Ще бъде затворена ръчно в Mistral',
    )
  })
})

describe('the sentences of refunds, stornos and disputes (#222)', () => {
  const used = new Set<string>()
  const en = (l: LogLineView) => logSentence(l, context('en', used))
  const bgText = (l: LogLineView) => logSentence(l, context('bg', used))

  it('words a refund with its amount and the provider it was made in, and one that failed', () => {
    const refund = line('payment.refund_seen', { amountMinor: 500, provider: 'Stripe' })
    expect(en(refund)).toBe('Refund of €5.00 made in Stripe')
    expect(bgText(refund)).toBe('Връщане на €5.00, направено в Stripe')
    // A provider the screen does not know is named plainly, never left as a gap.
    expect(en(line('payment.refund_seen', { amountMinor: 500 }))).toBe(
      'Refund of €5.00 made in the payment provider',
    )
    expect(en(line('payment.refund_seen', { amountMinor: 500, refundFailed: true }))).toBe(
      "The refund didn't go through at the payment provider",
    )
  })

  it('words a refund its provider holds as started, not made (#1398)', () => {
    const held = line('payment.refund_seen', {
      amountMinor: 500,
      provider: 'Stripe',
      refundHeld: true,
    })
    expect(en(held)).toBe('Refund of €5.00 started in Stripe, not made yet')
    expect(bgText(held)).toBe('Връщане на €5.00: започнато в Stripe, още не е направено')
  })

  it('words the refund Restro sends for a line marked Not served, step by step, with who asked', () => {
    const base = {
      amountMinor: 1200,
      provider: 'Stripe',
      by: { who: { kind: 'person', name: 'Ivan' }, telegram: false },
    } as Partial<LogLineView>
    expect(en(line('payment.refund_requested', base))).toBe(
      'Ivan: not served, refund of €12.00 asked (Table 7)',
    )
    expect(en(line('payment.refund_sent', { ...base, refundStep: 'sent' }))).toBe(
      'Refund of €12.00 sent to Stripe',
    )
    expect(en(line('payment.refund_sent', { ...base, refundStep: 'confirmed' }))).toBe(
      'Refund of €12.00 confirmed by Stripe',
    )
    expect(en(line('payment.refund_sent', { ...base, refundStep: 'failed' }))).toBe(
      "Refund of €12.00 didn't go through at Stripe",
    )
    expect(bgText(line('payment.refund_sent', { ...base, refundStep: 'confirmed' }))).toBe(
      'Връщане на €12.00 е потвърдено от Stripe',
    )
  })

  it('words a refund nobody knows the end of by why Restro could not follow it (#1412)', () => {
    const base = { amountMinor: 1200, provider: 'Stripe' } as Partial<LogLineView>
    expect(en(line('payment.refund_unknown', base))).toBe(
      'Not known if the refund of €12.00 went through: Restro lost access to the payment account',
    )
    expect(en(line('payment.refund_unknown', { ...base, refundNotListed: true }))).toBe(
      'Not known if the refund of €12.00 went through: Stripe no longer lists it',
    )
    expect(bgText(line('payment.refund_unknown', { ...base, refundNotListed: true }))).toBe(
      'Не е ясно дали връщането на €12.00 е минало: вече го няма в списъка на Stripe',
    )
  })

  it('words a storno done and taken back', () => {
    expect(en(line('payment.storno'))).toBe('Storno done')
    expect(bgText(line('payment.storno'))).toBe('Сторно направено')
    expect(en(line('payment.storno', { stornoUndone: true }))).toBe('Storno taken back')
  })

  it('words "Got it" on a failed refund and its Undo (#234)', () => {
    expect(en(line('payment.refund_failed_seen'))).toBe("Seen: refund that didn't go through")
    expect(bgText(line('payment.refund_failed_seen'))).toBe('Видяно: неуспешно връщане')
    expect(en(line('payment.refund_failed_seen', { refundSeenUndone: true }))).toBe(
      "Seen taken back: refund that didn't go through",
    )
    expect(bgText(line('payment.refund_failed_seen', { refundSeenUndone: true }))).toBe(
      'Видяното е отменено: неуспешно връщане',
    )
  })

  it("words a refund whose result isn't known, and each answer about it (#1290)", () => {
    const amount = { amountMinor: 1200 }
    const said = (refundAnswer: 'refunded' | 'not_refunded' | 'undone') =>
      line('payment.refund_answered', { ...amount, refundAnswer })
    expect(en(line('payment.refund_unknown', amount))).toBe(
      'Not known if the refund of €12.00 went through: Restro lost access to the payment account',
    )
    expect(bgText(line('payment.refund_unknown', amount))).toBe(
      'Не е ясно дали връщането на €12.00 е минало: Restro загуби достъп до платежната сметка',
    )
    expect(en(said('refunded'))).toBe('Refund of €12.00: recorded as refunded')
    expect(bgText(said('refunded'))).toBe('Връщане на €12.00: записано като върнато')
    expect(en(said('not_refunded'))).toBe('Refund of €12.00: recorded as not refunded')
    expect(bgText(said('not_refunded'))).toBe('Връщане на €12.00: записано като невърнато')
    expect(en(said('undone'))).toBe('Refund of €12.00: the answer was taken back')
    expect(bgText(said('undone'))).toBe('Връщане на €12.00: отговорът е отменен')
  })

  it('words "No receipt was printed" and its Undo (#1290)', () => {
    expect(en(line('payment.no_receipt'))).toBe('No receipt was printed, no storno needed')
    expect(bgText(line('payment.no_receipt'))).toBe('Няма отпечатана бележка, не е нужно сторно')
    expect(en(line('payment.no_receipt', { noReceiptUndone: true }))).toBe(
      'Taken back: no receipt was printed',
    )
    expect(bgText(line('payment.no_receipt', { noReceiptUndone: true }))).toBe(
      'Отменено: няма отпечатана бележка',
    )
  })

  it('words a dispute by where it stands', () => {
    expect(en(line('payment.dispute', { disputeState: 'open' }))).toBe('Card dispute: Disputed')
    expect(en(line('payment.dispute', { disputeState: 'won' }))).toMatch(
      /^Card dispute: Dispute won: the venue keeps the money\.$/,
    )
    expect(en(line('payment.dispute', { disputeState: 'lost' }))).toMatch(
      /^Card dispute: Dispute lost: the money went back to the guest's bank\./,
    )
    expect(bgText(line('payment.dispute', { disputeState: 'open' }))).toBe(
      'Спор по плащането: Оспорено',
    )
  })

  it('words which reservation rule a settings change moved (#325), and a seats change', () => {
    const settings = (code: string | null) =>
      line('reservation_settings.changed', { reservationStatus: code })
    expect(en(settings('phone_required'))).toBe('Phone requirement for bookings changed')
    expect(en(settings('closed_date_added'))).toBe('Closed date added')
    expect(en(settings('closed_date_removed'))).toBe('Closed date removed')
    expect(bgText(settings('closed_date_added'))).toBe('Добавена затворена дата')
    // A change that moved several rules, or only where the PIN falls, keeps the plain sentence.
    expect(en(settings('changed'))).toBe('Reservation settings changed')
    expect(en(settings(null))).toBe('Reservation settings changed')
    expect(en(line('spot.changed', { reservationStatus: 'seats' }))).toBe('Seats of a spot changed')
    expect(bgText(line('spot.changed', { reservationStatus: 'seats' }))).toBe(
      'Променени места на маса',
    )
  })
})

describe('the screen review lines (S15, S20)', () => {
  const en = context('en', new Set())
  const bgSay = context('bg', new Set())

  it('names the settings that changed, not "a setting"', () => {
    expect(logSentence(line('settings.changed', { setting: ['hours'] }), bgSay)).toBe(
      'Променени настройки: часове за поръчки',
    )
    expect(logSentence(line('settings.changed', { setting: ['hours', 'limits'] }), en)).toBe(
      'Settings changed: ordering hours, order limits',
    )
    expect(logSentence(line('settings.changed', { setting: [] }), en)).toBe(
      'Settings changed: a setting',
    )
  })

  it('says a payment stopped for access was not charged, and who refused (#1290)', () => {
    const refused = {
      paymentState: 'isolated',
      amountMinor: 3800,
      accessRefused: true,
      provider: 'Stripe',
    }
    const states = { paymentStates: { isolated: 'being charged' } }
    expect(
      logSentence(line('payment.state', refused), { ...context('en', new Set()), ...states }),
    ).toBe("Payment for Table 7, €38.00: not charged, Stripe refused Restro's access")
    expect(
      logSentence(line('payment.state', refused), { ...context('bg', new Set()), ...states }),
    ).toBe('Плащане за Маса 7, €38.00: не е таксувано, достъпът на Restro е отказан от Stripe')
    // What it says of any other step of that payment stays.
    const other = { ...refused, accessRefused: false }
    expect(
      logSentence(line('payment.state', other), {
        ...context('en', new Set()),
        ...states,
      }),
    ).toBe('Payment for Table 7, €38.00: being charged')
  })

  it("says that the provider refused Restro's access, or that the fault is Restro's (#1290)", () => {
    const say = (locale: 'en' | 'bg', over: Partial<LogLineView>) =>
      logSentence(line('paying.stopped', over), context(locale, new Set()))
    const refused = { restroKey: false, provider: 'Stripe' }
    expect(say('en', refused)).toBe(
      "Restro's access is refused by Stripe. No message came that it was removed.",
    )
    expect(say('bg', refused)).toContain('Stripe')
    // Restro's own key: the provider's name would point at the venue's account.
    const key = { restroKey: true, provider: 'Stripe' }
    expect(say('en', key)).toBe('A fault at Restro stopped card payments in the app')
    expect(say('bg', key)).not.toContain('Stripe')
  })

  it('says whose access was removed or which account was closed, never a Disconnect (#1290)', () => {
    const say = (locale: 'en' | 'bg', closed: boolean, earlier: boolean, provider: string | null) =>
      logSentence(
        line('payment_account.removed', { accountRemoved: { closed, earlier }, provider }),
        context(locale, new Set()),
      )
    expect(say('en', false, false, 'Stripe')).toBe(
      "Restro's access to the venue's account at Stripe was removed",
    )
    expect(say('en', false, true, 'Stripe')).toBe(
      "Restro's access to an earlier account of the venue at Stripe was removed",
    )
    expect(say('en', true, false, 'Stripe')).toBe("The venue's account at Stripe was closed")
    expect(say('en', true, true, 'Stripe')).toBe(
      'An earlier account of the venue at Stripe was closed',
    )
    expect(say('bg', false, false, 'Stripe')).toBe(
      'Достъпът на Restro до сметката на заведението в Stripe е премахнат',
    )
    expect(say('bg', false, true, 'Stripe')).toBe(
      'Достъпът на Restro до предишна сметка на заведението в Stripe е премахнат',
    )
    expect(say('bg', true, false, 'Stripe')).toBe('Сметката на заведението в Stripe е закрита')
    expect(say('bg', true, true, 'Stripe')).toBe(
      'Предишна сметка на заведението в Stripe е закрита',
    )
    // A provider this version has no name for.
    expect(say('en', true, false, null)).toBe(
      "The venue's account at the payment provider was closed",
    )
  })

  it('words a freed payment table and a refused release, never a second charge', () => {
    const charged = { ...en, paymentStates: { captured: 'captured' } }
    const base = { paymentState: 'captured', amountMinor: 9500 }
    expect(
      logSentence(line('payment.state', { ...base, paymentReason: 'table_freed' }), charged),
    ).toBe('Payment for Table 7: payment table freed')
    expect(
      logSentence(line('payment.state', { ...base, paymentReason: 'release_refused' }), charged),
    ).toBe('Payment for Table 7: the payment provider refused to cancel it')
    expect(logSentence(line('payment.state', base), charged)).toBe(
      'Payment for Table 7, €95.00: captured',
    )
  })
})

// What a stop did to the payments, why a payment ended, and an answer that came later (#1290), in
// the words approved for them.
/** The real strings with their plurals. */
const real = (locale: 'en' | 'bg'): Say => {
  const t = createTranslator({
    locale,
    messages: locale === 'bg' ? bg : en,
    namespace: 'tonight',
  })
  return (key, values) => t(key as never, values as never)
}

/** What the screen and the CSV give a line: the real strings, and every payment state's own word. */
const realContext = (locale: 'en' | 'bg'): SentenceContext => {
  const say = real(locale)
  return {
    ...context(locale, new Set()),
    say,
    table: (row) => (row.table === null ? say('lg_no_table') : say('tb', { n: row.table })),
    paymentStates: Object.fromEntries(
      Object.entries(PAYMENT_STATE_WORDS).map(([state, key]) => [state, say(key)]),
    ),
  }
}

describe('the chain between a stop and the payments it ended', () => {
  const stopped = (
    total: number,
    notCharged: number,
    unknown: number,
    charged: number,
    payingPaused = false,
  ) =>
    line('payment_account.removed', {
      stop: {
        kind: 'access_removed',
        payingPaused,
        ended: { total, notCharged, unknown, charged },
      },
    })
  const why = (
    kind: NonNullable<LogLineView['why']>['kind'],
    provider: string | null = 'Stripe',
  ): LogLineView =>
    line('payment.state', {
      paymentState: 'not_charged',
      why: { seq: 7, kind, provider, day: '2026-10-26', when: '23:05' },
    })

  it('counts the payments, and leaves a zero part out', () => {
    const say = (locale: 'en' | 'bg', ...counts: [number, number, number, number]) =>
      sentences.endedText(stopped(...counts), real(locale))
    expect(say('en', 3, 2, 1, 0)).toEqual({
      count: 'Because of this, 3 payments were closed by Restro, not by anyone at the venue.',
      parts: 'not charged: 2 · not known if charged: 1',
    })
    expect(say('en', 1, 1, 0, 0)).toEqual({
      count: 'Because of this, 1 payment was closed by Restro, not by anyone at the venue.',
      parts: 'not charged: 1',
    })
    expect(say('bg', 3, 2, 1, 0)).toEqual({
      count: 'Заради това 3 плащания бяха затворени от Restro, а не от човек в заведението.',
      parts: 'не е таксувано: 2 · не е ясно дали е таксувано: 1',
    })
    expect(say('bg', 1, 0, 1, 0)).toEqual({
      count: 'Заради това 1 плащане беше затворено от Restro, а не от човек в заведението.',
      parts: 'не е ясно дали е таксувано: 1',
    })
    // One charged after all is the last part.
    expect(say('en', 4, 2, 1, 1)?.parts).toBe(
      'not charged: 2 · not known if charged: 1 · charged after all: 1',
    )
    expect(say('bg', 4, 2, 1, 1)?.parts).toBe(
      'не е таксувано: 2 · не е ясно дали е таксувано: 1 · все пак е таксувано: 1',
    )
    expect(say('en', 1, 0, 0, 1)?.parts).toBe('charged after all: 1')
    expect(say('bg', 2, 0, 0, 2)?.parts).toBe('все пак е таксувано: 2')
  })

  it('says nothing of payments where none ended', () => {
    const none = line('payment_account.removed', {
      stop: { kind: 'access_removed', payingPaused: false, ended: null },
    })
    expect(sentences.endedText(none, real('en'))).toBeNull()
    expect(sentences.logUnder(none, realContext('en'))).toEqual([])
    expect(sentences.logUnder(line('sitting.opened'), realContext('en'))).toEqual([])
  })

  it('says that paying stopped, under the count', () => {
    expect(sentences.logUnder(stopped(1, 1, 0, 0, true), realContext('en'))).toEqual([
      'Because of this, 1 payment was closed by Restro, not by anyone at the venue.',
      'not charged: 1',
      'Card payments in the app were paused because of this',
    ])
    expect(sentences.logUnder(stopped(1, 1, 0, 0, true), realContext('bg')).at(-1)).toBe(
      'Плащането с карта в приложението спря заради това',
    )
  })

  it.each([
    ['access_removed', "Why: Restro's access was removed, 23:05"],
    ['account_closed', 'Why: the account at Stripe was closed, 23:05'],
    ['restricted', "Why: the account at Stripe couldn't take card payments, 23:05"],
    ['access_refused', "Why: Stripe refused Restro's access, 23:05"],
    ['restro_key', 'Why: a fault at Restro, 23:05'],
    ['outage', "Why: Stripe wasn't answering, 23:05"],
  ] as const)('says why in English: %s', (kind, words) => {
    expect(sentences.whyText(why(kind), real('en'))).toBe(words)
  })

  it.each([
    ['access_removed', 'Причина: достъпът на Restro е премахнат, 23:05'],
    ['account_closed', 'Причина: сметката в Stripe е закрита, 23:05'],
    ['restricted', 'Причина: сметката в Stripe не можеше да приема плащания с карта, 23:05'],
    ['access_refused', 'Причина: достъпът на Restro е отказан от Stripe, 23:05'],
    ['restro_key', 'Причина: проблем при Restro, 23:05'],
    ['outage', 'Причина: нямаше отговор от Stripe, 23:05'],
  ] as const)('says why in Bulgarian: %s', (kind, words) => {
    expect(sentences.whyText(why(kind), real('bg'))).toBe(words)
  })

  it('names no provider it has no name for', () => {
    expect(sentences.whyText(why('account_closed', null), real('en'))).toBe(
      'Why: the account at the payment provider was closed, 23:05',
    )
  })

  it('words the restriction as its own, never as a removal or a changed setting', () => {
    const lost = line('settings.changed', {
      setting: ['payments'],
      provider: 'Stripe',
      stop: { kind: 'restricted', payingPaused: true, ended: null },
    })
    expect(logSentence(lost, context('en', new Set()))).toBe(
      "The venue's account at Stripe can't take card payments right now",
    )
    expect(logSentence(lost, context('bg', new Set()))).toBe(
      'Сметката на заведението в Stripe в момента не може да приема плащания с карта',
    )
  })

  it('words a late answer for a table, a song and a booking, in both languages', () => {
    const late = (
      locale: 'en' | 'bg',
      of: 'table' | 'song' | 'booking',
      charged: boolean,
      over: Partial<LogLineView> = {},
    ) =>
      logSentence(
        line('payment.late_answer' as LogLineView['kind'], {
          provider: 'Stripe',
          table: of === 'table' ? '7' : null,
          songGreeting: of === 'song' ? false : null,
          lateAnswer: {
            charged,
            of,
            song: of === 'song' ? { title: 'Alpha', artist: 'A Band' } : null,
            paymentNumber: 'AB12CD',
          },
          ...over,
        }),
        context(locale, new Set()),
      )
    expect(late('en', 'table', true)).toBe('Payment for Table 7: Stripe said later: charged')
    expect(late('en', 'table', false)).toBe('Payment for Table 7: Stripe said later: not charged')
    expect(late('en', 'song', true)).toMatch(/Alpha.*A Band.*Stripe said later: charged$/)
    expect(late('en', 'booking', true)).toBe('Prepayment: Stripe said later that it was taken')
    expect(late('en', 'booking', false)).toBe('Prepayment: Stripe said later that it was not taken')
    expect(late('bg', 'table', true)).toContain('по-късно дойде отговор от Stripe: таксувано')
    expect(late('bg', 'song', false)).toContain('по-късно дойде отговор от Stripe: не е таксувано')
    expect(late('bg', 'booking', true)).toBe(
      'Предплащане: по-късно дойде отговор от Stripe, че е взето',
    )
    expect(late('bg', 'booking', false)).toBe(
      'Предплащане: по-късно дойде отговор от Stripe, че не е взето',
    )
  })
})

// A sold-out line names its items by the guest menu's names (#514) and says when it was the
// Studio (#516); an item no menu holds any more is counted, never named by an id.
describe('the sold-out lines', () => {
  const en = context('en', new Set())
  const bgSay = context('bg', new Set())
  const items = (names: string[], unnamed = 0, studio = false) => ({
    soldOut: { names, unnamed, studio },
  })

  it('names the item, in both languages', () => {
    expect(logSentence(line('sold_out.marked', items(['Mojito'])), en)).toBe(
      'Marked sold out tonight: Mojito',
    )
    expect(logSentence(line('sold_out.cleared', items(['Мохито'])), bgSay)).toBe(
      'Върнато в продажба: Мохито',
    )
  })

  it('says a mark was made in the Studio', () => {
    expect(logSentence(line('sold_out.marked', items(['Mojito', 'Gin'], 0, true)), en)).toBe(
      'Marked sold out tonight in the Studio: Mojito, Gin',
    )
    expect(logSentence(line('sold_out.cleared', items(['Мохито'], 0, true)), bgSay)).toBe(
      'Върнато в продажба в студиото: Мохито',
    )
  })

  it('names three items of a bulk mark and counts the rest with the ones gone', () => {
    expect(
      logSentence(line('sold_out.marked', items(['A', 'B', 'C', 'D', 'E'], 1, true)), en),
    ).toBe('Marked sold out tonight in the Studio: A, B, C and 3 more')
    expect(logSentence(line('sold_out.marked', items(['Мохито'], 2)), bgSay)).toBe(
      'Отбелязано като изчерпано тази вечер: Мохито и още 2',
    )
  })

  it('still reads, with no id, when the item is no longer on any menu', () => {
    expect(logSentence(line('sold_out.marked', items([], 1)), en)).toBe('Marked sold out tonight')
    expect(logSentence(line('sold_out.cleared', items([], 1, true)), en)).toBe(
      'Put back on sale in the Studio',
    )
    expect(logSentence(line('sold_out.marked', items([], 4)), bgSay)).toBe(
      'Отбелязано като изчерпано тази вечер: 4 артикула',
    )
    // A line from before the view carried items reads as it always did.
    expect(logSentence(line('sold_out.marked'), en)).toBe('Marked sold out tonight')
  })
})

describe('a prepayment that ended when Restro lost access to the payment account (D213)', () => {
  it('names each ending, and nobody at the venue', () => {
    const said = (status: string, locale: 'en' | 'bg') =>
      logSentence(
        line('reservation.prepayment', { reservationStatus: status }),
        context(locale, new Set()),
      )
    expect(said('not_charged', 'en')).toBe(
      'Prepayment not taken: Restro lost access to the payment account',
    )
    expect(said('outcome_unknown', 'en')).toBe(
      'Not known if the prepayment was taken: Restro lost access to the payment account',
    )
    expect(said('not_charged', 'bg')).toBe(
      'Предплащането не е взето: Restro загуби достъп до платежната сметка',
    )
    expect(said('outcome_unknown', 'bg')).toBe(
      'Не е ясно дали предплащането е взето: Restro загуби достъп до платежната сметка',
    )
  })
})

describe("a prepaid party's deduction in the POS (D180)", () => {
  it('names who said the prepayment came off the bill, and the POS, in both languages', () => {
    const deducted = line('reservation.money', { reservationStatus: 'deducted_at_pos' })
    const en = context('en', new Set())
    expect(logSentence(deducted, en)).toBe(`Maria deducted the prepayment in ${en.source}`)
    const bg = context('bg', new Set())
    expect(logSentence(deducted, bg)).toContain('Maria')
    expect(logSentence(deducted, bg)).toContain(bg.source)
  })
})

// A greeting order's own lines (D203, #1086): a greeting is its own order, so its Log entries are
// told apart by the kind of the request they name, and read as a greeting rather than as a song.
describe("a greeting order's own Log lines (D203)", () => {
  const greeting = (kind: LogLineView['kind'], fields: Partial<LogLineView> = {}) =>
    line(kind, { songGreeting: true, ...fields })
  const song = (kind: LogLineView['kind'], fields: Partial<LogLineView> = {}) =>
    line(kind, { songGreeting: false, ...fields })

  it('says a greeting was sent, where a song was asked for, in both languages', () => {
    expect(logSentence(greeting('song_request.asked'), context('en', new Set()))).toBe(
      'Greeting sent',
    )
    expect(logSentence(greeting('song_request.asked'), context('bg', new Set()))).toBe(
      'Изпратен е поздрав',
    )
    for (const locale of ['en', 'bg'] as const) {
      const ctx = context(locale, new Set())
      expect(logSentence(greeting('song_request.asked'), ctx), locale).not.toBe(
        logSentence(song('song_request.asked'), ctx),
      )
    }
  })

  // The DJ's two taps are a greeting's said-mark and its refusal (D203), so the same status codes
  // a song's line reads must reach the greeting's own words and never the song's.
  it('reads the mark as a greeting read out, or not read out', () => {
    const en = context('en', new Set())
    expect(logSentence(greeting('song_request.status', { songStatus: 'played' }), en)).toBe(
      'Greeting read out',
    )
    expect(logSentence(greeting('song_request.status', { songStatus: 'not_played' }), en)).toBe(
      'Greeting not read out: nothing taken',
    )
    expect(logSentence(greeting('song_request.status', { songStatus: 'waiting' }), en)).toBe(
      'Greeting back with the DJ: the mark was undone',
    )
    const bg = context('bg', new Set())
    expect(logSentence(greeting('song_request.status', { songStatus: 'played' }), bg)).toBe(
      'Поздравът е прочетен',
    )
  })

  it('reads its own two releases as a greeting let go, nothing taken', () => {
    const en = context('en', new Set())
    expect(logSentence(greeting('song_request.status', { songStatus: 'released' }), en)).toBe(
      'Greeting let go after the time it was promised: nothing taken',
    )
    expect(logSentence(greeting('song_request.status', { songStatus: 'swept' }), en)).toBe(
      "Greeting let go at the night's end: nothing taken",
    )
    for (const state of ['released', 'swept']) {
      const text = logSentence(greeting('song_request.status', { songStatus: state }), en)
      // A release and a sweep are never a refund (D163): nothing was taken, so nothing goes back.
      expect(text, state).not.toMatch(/back|refund/i)
    }
  })

  // A request nobody stands behind any more (D207): no window ran out, so it never borrows the line
  // of one that did, and a greeting's line is its own.
  it('says a song or a greeting was let go because no payment went through, in both languages', () => {
    expect(SONG_STATUS_SENTENCES.not_confirmed).toBe('lg_sq_not_confirmed')
    expect(SONG_GREETING_STATUS_SENTENCES.not_confirmed).toBe('lg_sq_greet_not_confirmed')
    const entry = { songStatus: 'not_confirmed' }
    const en = context('en', new Set())
    expect(logSentence(song('song_request.status', entry), en)).toBe(
      'Song request let go because no payment went through: nothing taken',
    )
    expect(logSentence(greeting('song_request.status', entry), en)).toBe(
      'Greeting let go because no payment went through: nothing taken',
    )
    const bg = context('bg', new Set())
    expect(logSentence(song('song_request.status', entry), bg)).toBe(
      'Заявката е освободена, защото няма успешно плащане: нищо не е взето',
    )
    expect(logSentence(greeting('song_request.status', entry), bg)).toBe(
      'Поздравът е освободен, защото няма успешно плащане: нищо не е взето',
    )
  })

  it("says the greeting's money was taken, or let go, in both languages", () => {
    const en = context('en', new Set())
    expect(logSentence(greeting('song_request.money', { songStatus: 'captured' }), en)).toBe(
      'Greeting: the money was taken',
    )
    expect(logSentence(greeting('song_request.money', { songStatus: 'released' }), en)).toBe(
      'Greeting: the money was let go, nothing taken',
    )
    const bg = context('bg', new Set())
    expect(logSentence(greeting('song_request.money', { songStatus: 'captured' }), bg)).toBe(
      'Поздрав: парите са взети',
    )
    for (const state of ['captured', 'released']) {
      const ctx = context('en', new Set())
      expect(
        logSentence(greeting('song_request.money', { songStatus: state }), ctx),
        state,
      ).not.toBe(logSentence(song('song_request.money', { songStatus: state }), ctx))
    }
  })

  // A guest can take their own order back, a greeting as well as a song (#1118): the entry reads the
  // request's kind, so the greeting's line never says a song request was withdrawn.
  it('says a greeting was withdrawn in its own words, and a song in the song line', () => {
    expect(SONG_GREETING_STATUS_SENTENCES.withdrawn).toBe('lg_sq_greet_withdrawn')
    expect(SONG_STATUS_SENTENCES.withdrawn).toBe('lg_sq_withdrawn')

    const enUsed = new Set<string>()
    const en = context('en', enUsed)
    expect(logSentence(greeting('song_request.status', { songStatus: 'withdrawn' }), en)).toBe(
      'Greeting withdrawn by the guest: nothing taken',
    )
    expect([...enUsed]).toEqual(['lg_sq_greet_withdrawn'])
    enUsed.clear()
    expect(logSentence(song('song_request.status', { songStatus: 'withdrawn' }), en)).toBe(
      'Song request withdrawn by the guests: the money goes back',
    )
    expect([...enUsed]).toEqual(['lg_sq_withdrawn'])

    const bgUsed = new Set<string>()
    const bg = context('bg', bgUsed)
    expect(logSentence(greeting('song_request.status', { songStatus: 'withdrawn' }), bg)).toBe(
      'Гостът оттегли поздрава: нищо не е взето',
    )
    expect([...bgUsed]).toEqual(['lg_sq_greet_withdrawn'])
    bgUsed.clear()
    expect(logSentence(song('song_request.status', { songStatus: 'withdrawn' }), bg)).toBe(
      'Гостите оттеглиха заявката: парите се връщат',
    )
    expect([...bgUsed]).toEqual(['lg_sq_withdrawn'])
  })

  // Written before the money is counted again, so the request may end in the next line: the
  // sentence says only that this guest withdrew (#1214).
  it('says only that one guest withdrew, never that the request stays', () => {
    const left = song('song_request.status', { songStatus: 'support_withdrawn' })
    expect(logSentence(left, context('en', new Set()))).toBe(
      'One of the guests who asked for this song withdrew',
    )
    expect(logSentence(left, context('bg', new Set()))).toBe(
      'Един от гостите, поискали тази песен, се отказа',
    )
  })

  // A greeting is always withdrawn whole (`supportSongRequest` refuses it for anything but a song),
  // so a greeting has no line for one guest leaving: a state with no greeting words reads as the
  // generic line rather than borrowing the song's.
  it('falls to the generic line for a state the wording owner wrote no greeting words for', () => {
    expect(SONG_GREETING_STATUS_SENTENCES.support_withdrawn).toBeUndefined()
    const en = context('en', new Set())
    expect(
      logSentence(greeting('song_request.status', { songStatus: 'support_withdrawn' }), en),
    ).toBe(logSentence(line('song_request.status', { songStatus: 'nothing_of_the_sort' }), en))
    expect(
      logSentence(greeting('song_request.status', { songStatus: 'support_withdrawn' }), en),
    ).not.toBe(logSentence(song('song_request.status', { songStatus: 'support_withdrawn' }), en))
  })

  // A line that names no request, and one whose request has since been erased, carry no kind at
  // all: they read as the song lines they always did, and never as a greeting.
  it("reads a line with no kind of its own as a song's", () => {
    const en = context('en', new Set())
    expect(logSentence(line('song_request.asked', { songGreeting: null }), en)).toBe(
      logSentence(song('song_request.asked'), en),
    )
    expect(logSentence(line('song_request.status', { songStatus: 'played' }), en)).toBe(
      logSentence(song('song_request.status', { songStatus: 'played' }), en),
    )
  })
})

describe("a guest's song report (#530)", () => {
  it('names what he reported in both languages, and never the reply', () => {
    const texts = new Set<string>()
    for (const locale of ['en', 'bg'] as const) {
      for (const reason of ['song', 'greeting', 'money', 'other']) {
        const text = logSentence(
          line('song_request.report', { songStatus: 'open', songReason: reason }),
          context(locale, new Set()),
        )
        expect(text, `${locale} ${reason}`).toBeTruthy()
        expect(text).not.toMatch(/\{\w+\}|song_request/)
        texts.add(`${locale}:${text}`)
      }
    }
    // Four different sentences in each language: the reason is in the words.
    expect(texts.size).toBe(8)
  })

  it('falls back to the plain sentence for a report with no reason, and words the later steps', () => {
    const en = context('en', new Set())
    expect(logSentence(line('song_request.report', { songStatus: 'open' }), en)).toBe(
      'A guest reported a problem with this song request',
    )
    for (const step of ['reviewing', 'closed']) {
      expect(logSentence(line('song_request.report', { songStatus: step }), en)).toBeTruthy()
    }
  })
})

describe('a payment Restro could not finish by itself (#1290)', () => {
  const NOT_MOVING = { kind: 'not_moving', state: 'held' } as const
  const TABLE = { of: 'table', song: null, paymentNumber: 'AB3CD' } as const
  const SONG = {
    of: 'song',
    song: { title: 'Alpha', artist: 'A Band' },
    paymentNumber: 'AB3CD',
  } as const
  const BOOKING = { of: 'booking', song: null, paymentNumber: 'AB3CD' } as const
  const said = (
    locale: 'en' | 'bg',
    fields: Partial<LogLineView>,
    kind: LogLineView['kind'] = 'payment.team_told',
  ) => logSentence(line(kind, { provider: 'Stripe', ...fields }), realContext(locale))

  it.each([
    [
      'en',
      "Payment for Table 7, €36.00: not moving on, last state “on hold”. Restro's team was told",
      "Song request: “Alpha” – A Band · payment not moving on, last state “on hold”. Restro's team was told",
      "Greeting · payment not moving on, last state “on hold”. Restro's team was told",
      "Prepayment: not moving on, last state “on hold”. Restro's team was told",
    ],
    [
      'bg',
      'Плащане за Маса 7, €36.00: не продължава, последно състояние „задържано“. Екипът на Restro е уведомен',
      'Музикална заявка: „Alpha“ – A Band · плащането не продължава, последно състояние „задържано“. Екипът на Restro е уведомен',
      'Поздрав · плащането не продължава, последно състояние „задържано“. Екипът на Restro е уведомен',
      'Предплащане: не продължава, последно състояние „задържано“. Екипът на Restro е уведомен',
    ],
  ] as const)(
    'is named as its other lines name it, in %s',
    (locale, table, song, greeting, booking) => {
      const at = (fields: Partial<LogLineView>) => said(locale, { stuck: NOT_MOVING, ...fields })
      expect(at({ paidFor: TABLE, amountMinor: 3600 })).toBe(table)
      expect(at({ paidFor: SONG, table: null, amountMinor: 500 })).toBe(song)
      expect(at({ paidFor: SONG, table: null, songGreeting: true })).toBe(greeting)
      expect(at({ paidFor: BOOKING, table: null, amountMinor: 2000 })).toBe(booking)
    },
  )

  it('says a card was charged and not recorded, and names no provider it does not know', () => {
    const stuck = { kind: 'charge_not_recorded' } as const
    expect(said('en', { stuck, paidFor: TABLE, amountMinor: 3600 })).toBe(
      "Payment for Table 7, €36.00: Stripe says a card was charged, but Restro couldn't record it. Restro's team was told",
    )
    expect(said('bg', { stuck, paidFor: SONG, table: null })).toMatch(
      /^Музикална заявка: „Alpha“ – A Band · .*Stripe.*Екипът на Restro е уведомен$/,
    )
    expect(said('en', { stuck, paidFor: TABLE, amountMinor: 3600, provider: null })).toContain(
      'the payment provider says a card was charged',
    )
  })

  it('says why Restro could not end it by itself', () => {
    const at = (word: string, fields: Partial<LogLineView>, locale: 'en' | 'bg' = 'en') =>
      said(locale, { stuck: { kind: 'not_ended', word }, ...fields }, 'payment.not_ended')
    expect(at('pn_close_attempted', { paidFor: TABLE, amountMinor: 3600 })).toBe(
      "Payment for Table 7, €36.00: Restro couldn't close it by itself: Mistral was already asked to close the bill",
    )
    expect(at('pn_account_unrecorded', { paidFor: BOOKING, table: null })).toBe(
      "Prepayment: Restro couldn't close it by itself: no record of which account at Stripe was used",
    )
    expect(at('pn_song_not_played', { paidFor: SONG, table: null })).toBe(
      "Song request: “Alpha” – A Band · Restro couldn't close it by itself: the song isn't marked as played",
    )
    expect(at('pn_greet_not_read', { paidFor: SONG, table: null, songGreeting: true }, 'bg')).toBe(
      'Поздрав · Restro не можа да го затвори автоматично: поздравът не е отбелязан като прочетен',
    )
  })

  it('is no line where the state or the reason has no word, never a raw code', () => {
    expect(
      said('en', { stuck: { kind: 'not_moving', state: 'a_new_state' }, paidFor: TABLE }),
    ).toBeNull()
    expect(said('en', { stuck: { kind: 'not_moving', state: null }, paidFor: TABLE })).toBeNull()
    expect(
      said('en', { stuck: { kind: 'not_ended', word: null }, paidFor: TABLE }, 'payment.not_ended'),
    ).toBeNull()
  })
})

describe('how a payment ended, under its line (#1290)', () => {
  const ended = (fields: Partial<LogLineView>, kind: LogLineView['kind'] = 'payment.state') =>
    line(kind, { paymentState: 'released', provider: 'Stripe', ...fields })
  const under = (row: LogLineView, locale: 'en' | 'bg' = 'en') =>
    sentences.logUnder(row, realContext(locale))

  it('says who and why, and leaves out who where it is not known', () => {
    const why = (because: NonNullable<LogLineView['because']>) => ended({ because })
    expect(under(why({ key: 'pr_expired', who: null, provider: 'Stripe' }))).toEqual([
      "Why: the card payment wasn't completed",
    ])
    expect(under(why({ key: 'pw_withdrawn', who: 'guest', provider: 'Stripe' }))).toEqual([
      'Why (the guest): the guest took their part back',
    ])
    expect(under(why({ key: 'pw_close_refused', who: 'source', provider: 'Stripe' }))).toEqual([
      'Why (Mistral): Mistral refused to close the bill',
    ])
    expect(
      under(why({ key: 'pw_restro_paused', who: 'restro', provider: 'Stripe' }), 'bg'),
    ).toEqual(['Причина (Restro): Restro спря плащането с карта'])
    const paused = { key: 'pw_ordering_paused', who: 'person', provider: 'Stripe' } as const
    expect(under(why(paused))).toEqual(['Why: ordering was paused'])
    expect(
      under(why({ ...paused, by: { who: { kind: 'person', name: 'Maria' }, telegram: false } })),
    ).toEqual(['Why (Maria): ordering was paused'])
  })

  it("gives the provider's own code, and no name it does not know", () => {
    const code = (provider: string | null) =>
      ended({ because: { key: 'pw_code', who: 'provider', provider, code: 'amount_too_small' } })
    expect(under(code('Stripe'))).toEqual(['Why (Stripe): Stripe refused, code amount_too_small'])
    expect(under(code(null))).toEqual(['Why: the payment provider refused, code amount_too_small'])
  })

  it('gives each card that stopped a line of its own, a failed refund said as one', () => {
    const row = ended({
      paymentState: 'not_charged',
      parts: [
        { amountMinor: 1200, state: 'captured', refundFailed: true },
        {
          amountMinor: 800,
          state: 'released',
          refundFailed: false,
          because: { key: 'pw_withdrawn', who: 'guest', provider: 'Stripe' },
        },
        { amountMinor: 700, state: 'a_new_state', refundFailed: false },
      ],
    })
    expect(under(row)).toEqual([
      "One guest's part, €12.00: charged, the refund didn't go through",
      `One guest's part, €8.00: ${en.tonight.ps_released}`,
      'Why (the guest): the guest took their part back',
    ])
    expect(under(row, 'bg')[0]).toBe('Частта на един гост, €12.00: таксувано, връщането не мина')
  })

  it('says what the provider answered afterwards, as the kind of payment is named', () => {
    const later = (kind: LogLineView['kind'], charged: boolean, provider: string | null) =>
      line(kind, { laterAnswers: [{ charged, provider, when: '23:40' }] })
    expect(under(later('payment.state', true, 'Stripe'))).toEqual([
      'Stripe said later: charged, 23:40',
    ])
    expect(under(later('payment.state', false, null), 'bg')).toEqual([
      'По-късно дойде отговор от доставчика на плащания: не е таксувано, 23:40',
    ])
    expect(under(later('reservation.prepayment', true, 'Stripe'))).toEqual([
      'Prepayment: Stripe said later that it was taken, 23:40',
    ])
  })
})
