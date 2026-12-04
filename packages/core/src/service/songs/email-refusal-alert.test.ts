// **Nothing of the guest can reach the alert that says the provider refused their email** (#915;
// D189 points 1a and 8, which is absolute: the address is in no log and in no Log).
//
// This is the rule, not a spot check, so it is read three ways rather than asserted once:
//
// 1. **The kind is the Restro team's, and only theirs.** A guest lost a song request to a defect of
//    ours; the venue can do nothing about it, so no phone and no venue group is ever told.
// 2. **The command has no field the address or the provider's words could travel in.** The worker
//    sends the payment's id and nothing else, and the schema is strict, so a later ticket that
//    wants to "add the detail for the team" fails this test rather than a review. This is what
//    makes the rule structural: there is no field to strip, because there is no field.
// 3. **The words read none of the alert's details.** Even an alert whose details were planted with
//    the address and the provider's own refusal text words itself without them, in both languages,
//    at every step and for every receiver.
//
// The provider's own words for this refusal **do** quote the address back - #898 measured that in
// the sandbox - which is why `DETAIL` below is written as one and carried through every assertion.
// That the refused call itself raises this and no other refusal does, and that nothing of either
// reaches the stored row, is proved on a real Postgres against the simulated provider in
// `apps/worker/tests/song-holds.test.ts`.
import { describe, expect, it } from 'vitest'

import { RECEIVERS, STEPS } from '../alert-delivery'
import { ruleOf, SONG_HOLD_EMAIL_REFUSED_KIND, TEAM_ALERT_KINDS } from '../alert-rules'
import { type AlertLocale, alertMessage, type MessageContext } from '../alert-text'
import { SONG_COMMANDS } from './commands'

const COMMAND = 'songs.hold_email_refused'
/** An id of the shape the command's schema takes: the prefix and exactly 22 base62 characters. */
const PAYMENT_ID = 'py_915EmailRefusalAlertAa'
const SONG_REQUEST_ID = 'sq_915EmailRefusalAlertBb'

/** What the guest typed on the pay step. */
const ADDRESS = 'guest.typed.this@example.com'
/** The provider's own words for this refusal, which quote the address back (#898). */
const DETAIL = `invalid_request_error 400 Invalid email address: ${ADDRESS}`

const MINUTE = 60_000

describe("the kind for a hold the provider refused over a guest's email (#915)", () => {
  it("is the Restro team's alone: no phone, no venue group", () => {
    expect(TEAM_ALERT_KINDS).toContain(SONG_HOLD_EMAIL_REFUSED_KIND)
    const rule = ruleOf(SONG_HOLD_EMAIL_REFUSED_KIND, 'restro')
    expect(rule.push).toBeNull()
    expect(rule.venueTelegram).toBeNull()
    expect(rule.team).not.toBeNull()
  })

  it('groups a burst into one message, at most one an hour, and never reminds', () => {
    const rule = ruleOf(SONG_HOLD_EMAIL_REFUSED_KIND, 'restro')
    // A signal to look, never a task: only a code change ends it, so a reminder would nag.
    expect(rule.team).toEqual({ firstDelayMs: 5 * MINUTE, minGapMs: 60 * MINUTE, reminder: null })
    expect(rule.untilDone).toBeUndefined()
    expect(rule.closesItself).toBe(false)
    expect(rule.closesByAnswer).toBe(false)
    expect(rule.back).toBe(false)
  })
})

describe("the command that raises it carries nothing of the guest's", () => {
  const definition = SONG_COMMANDS[COMMAND]

  it("is the worker's own, with no permission and no person to ask", () => {
    expect(definition.origins).toEqual(['worker'])
    expect(definition.permission).toBeNull()
    expect(definition.handle).not.toBeNull()
  })

  it('takes the payment and nothing else: the parsed command has exactly those two fields', () => {
    const parsed = definition.schema.parse({ type: COMMAND, paymentId: PAYMENT_ID })
    expect(Object.keys(parsed as object).sort()).toEqual(['paymentId', 'type'])
  })

  it('has no field the address or the provider’s words could travel in', () => {
    // Every name a later ticket might reach for. The schema is strict, so each one is refused:
    // there is nothing to strip, because there is nowhere to put it.
    const planted: Readonly<Record<string, unknown>> = {
      detail: DETAIL,
      refusal: { code: 'request_invalid', detail: DETAIL },
      reason: DETAIL,
      message: DETAIL,
      receiptEmail: ADDRESS,
      email: ADDRESS,
      address: ADDRESS,
      guestEmail: ADDRESS,
      code: 'request_invalid',
    }
    for (const [field, value] of Object.entries(planted)) {
      const parsed = definition.schema.safeParse({
        type: COMMAND,
        paymentId: PAYMENT_ID,
        [field]: value,
      })
      expect(parsed.success, field).toBe(false)
    }
  })
})

describe('the words of the alert', () => {
  const context = (locale: AlertLocale): MessageContext => ({
    locale,
    venueName: 'Club Bíad',
    tableLabel: null,
    source: 'the POS',
  })

  it('name the venue, the lost request and the refused email, without ever carrying one', () => {
    for (const locale of ['bg', 'en'] as const) {
      const message = alertMessage(
        { kind: SONG_HOLD_EMAIL_REFUSED_KIND, details: {} },
        context(locale),
        'new',
        'team',
      )
      // Not the fallback the default branch words an unknown kind with.
      expect(message.title).not.toBe(`Club Bíad: ${SONG_HOLD_EMAIL_REFUSED_KIND}`)
      expect(message.title).toContain('Club Bíad')
      expect(message.body).not.toBe('')
      expect(message.title).toMatch(locale === 'bg' ? /музикална заявка/ : /song request/)
    }
  })

  it('carry neither the address nor the provider’s words, whatever the details hold', () => {
    // The details are planted with both, as no raise of ours writes them: the words must not read
    // the details at all, so that a later writer who does put something there cannot leak it.
    const details = {
      paymentId: PAYMENT_ID,
      songRequestId: SONG_REQUEST_ID,
      receiptEmail: ADDRESS,
      detail: DETAIL,
      code: 'request_invalid',
    }
    for (const locale of ['bg', 'en'] as const) {
      for (const step of STEPS) {
        for (const receiver of RECEIVERS) {
          const message = alertMessage(
            { kind: SONG_HOLD_EMAIL_REFUSED_KIND, details },
            context(locale),
            step,
            receiver,
          )
          const words = `${message.title}\n${message.body}`
          const where = `${locale}/${step}/${receiver}`
          expect(words, where).not.toContain(ADDRESS)
          expect(words, where).not.toContain('guest.typed.this')
          expect(words, where).not.toContain('example.com')
          expect(words, where).not.toContain(DETAIL)
          expect(words, where).not.toContain('Invalid email address')
          expect(words.toLowerCase(), where).not.toContain('@')
        }
      }
    }
  })
})
