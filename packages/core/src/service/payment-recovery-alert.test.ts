// The payment recovery's own alarm (#1050): a phase of the recovery that fails for an organisation
// on three passes in a row tells Restro's team, once per organisation and phase, and closes by
// itself on that phase's first good pass. Pure: the kind's rule, the two commands' schemas and the
// words. The worker's side (the failures in a row, the raise and the close) is proved in
// `apps/worker/tests/payment-recovery-isolation.test.ts`, and the commands on Postgres in
// `apps/worker/tests/payment-recovery-alert.test.ts`.
import { describe, expect, it } from 'vitest'

import { RECEIVERS, STEPS } from './alert-delivery'
import {
  PAYMENT_RECOVERY_FAILING_KIND,
  RECOVERY_PHASES,
  ruleOf,
  TEAM_ALERT_KINDS,
} from './alert-rules'
import { type AlertLocale, alertMessage, type MessageContext } from './alert-text'
import { PAYMENT_RECOVERY_ALERT_COMMANDS } from './payment-recovery-alert'

/** What a Postgres error's message can quote: a row's own values. */
const ROW_TEXT = 'key (name)=(Anna P.) is taken'

describe('the kind of a recovery phase that keeps failing (#1050)', () => {
  it("is the Restro team's alone, told at any hour, and closes by itself", () => {
    expect(TEAM_ALERT_KINDS).toContain(PAYMENT_RECOVERY_FAILING_KIND)
    const rule = ruleOf(PAYMENT_RECOVERY_FAILING_KIND, 'restro')
    expect(rule.push).toBeNull()
    expect(rule.venueTelegram).toBeNull()
    expect(rule.team).toEqual({
      firstDelayMs: 0,
      minGapMs: 0,
      reminder: { afterMs: 60 * 60_000, max: 3, ownersOnly: false },
    })
    expect(rule.outsideServiceHours).toBe(true)
    expect(rule.closesItself).toBe(true)
    expect(rule.untilDone).toBeUndefined()
  })
})

describe('its two commands', () => {
  const failing = PAYMENT_RECOVERY_ALERT_COMMANDS['payment_recovery.failing']
  const recovered = PAYMENT_RECOVERY_ALERT_COMMANDS['payment_recovery.recovered']

  it("are the worker's own, with no permission", () => {
    for (const definition of [failing, recovered]) {
      expect(definition.origins).toEqual(['worker'])
      expect(definition.permission).toBeNull()
    }
  })

  it('take a phase of the list, and the failure only as error types and codes', () => {
    const parsed = failing.schema.parse({
      type: 'payment_recovery.failing',
      phase: 'song_payments',
      types: ['DrizzleQueryError', 'DatabaseError'],
      codes: ['42702'],
    })
    expect(Object.keys(parsed).sort()).toEqual(['codes', 'phase', 'type', 'types'])
    expect(
      failing.schema.safeParse({ ...parsed, phase: 'everything' }).success,
      'an unknown phase',
    ).toBe(false)
    // A message cannot travel as a type or a code, nor in a field of its own.
    expect(failing.schema.safeParse({ ...parsed, codes: [ROW_TEXT] }).success).toBe(false)
    expect(failing.schema.safeParse({ ...parsed, types: [ROW_TEXT] }).success).toBe(false)
    for (const field of ['message', 'detail', 'row', 'error']) {
      expect(failing.schema.safeParse({ ...parsed, [field]: ROW_TEXT }).success, field).toBe(false)
    }
    expect(
      Object.keys(recovered.schema.parse({ type: 'payment_recovery.recovered', phase: 'probes' })),
    ).toEqual(['type', 'phase'])
  })
})

describe('its words', () => {
  const context = (locale: AlertLocale): MessageContext => ({
    locale,
    venueName: 'Club Nova',
    tableLabel: null,
    source: 'the POS',
  })

  it('name the venue it sits on, the phase and the failure’s codes, in both languages', () => {
    for (const locale of ['bg', 'en'] as const) {
      const seen = new Set<string>()
      for (const phase of RECOVERY_PHASES) {
        const message = alertMessage(
          {
            kind: PAYMENT_RECOVERY_FAILING_KIND,
            details: { phase, types: ['DrizzleQueryError', 'DatabaseError'], codes: ['42702'] },
          },
          context(locale),
          'new',
          'team',
        )
        expect(message.title).not.toBe(`Club Nova: ${PAYMENT_RECOVERY_FAILING_KIND}`)
        expect(message.title).toContain('Club Nova')
        expect(message.body).toContain('DrizzleQueryError, DatabaseError (42702)')
        seen.add(message.title)
      }
      // Each phase words its own title.
      expect(seen.size).toBe(RECOVERY_PHASES.length)
    }
  })

  it('read nothing of the details but the phase and the codes', () => {
    const details = {
      phase: 'prepayments',
      types: ['Error', ROW_TEXT],
      codes: ['23505', ROW_TEXT],
      message: ROW_TEXT,
      email: 'anna@example.test',
    }
    for (const locale of ['bg', 'en'] as const) {
      for (const step of STEPS) {
        for (const receiver of RECEIVERS) {
          const message = alertMessage(
            { kind: PAYMENT_RECOVERY_FAILING_KIND, details },
            context(locale),
            step,
            receiver,
          )
          const words = `${message.title}\n${message.body}`
          expect(words, `${locale}/${step}/${receiver}`).not.toContain('Anna')
          expect(words, `${locale}/${step}/${receiver}`).not.toContain('@')
          // The resolved notice (#1060) names no failure at all: it is over.
          if (step === 'resolved') {
            expect(words, `${locale}/${step}/${receiver}`).not.toContain('23505')
          } else {
            expect(words, `${locale}/${step}/${receiver}`).toContain('Error (23505)')
          }
        }
      }
    }
  })
})
