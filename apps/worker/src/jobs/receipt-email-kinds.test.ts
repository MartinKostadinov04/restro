// Which kinds of payment may carry a guest's email, and which may not (#883; D189 points 1 and 2,
// D125 §3.7).
//
// D189 opens one exception to D125 §3.7: a song request's payment may carry the address the
// **provider** sends its own confirmation of the payment to. Every other kind keeps §3.7 whole —
// no address, and no customer. That property is not a thing one can spot-check: it is a property of
// every create-hold call there is, so this test **enumerates the kinds** instead.
//
// It is a static read of the worker's own source, like `capture-paths.test.ts` in core: a kind
// added later with no entry here fails this test rather than a review, and so does a create call
// that starts passing an address from a module that must not.
//
// The three guarantees, in order:
//
// 1. Every kind in `PAYMENT_KINDS` is named below, with the module that creates its hold.
// 2. Of every `createHold` call the worker makes, only the song request's carries an address.
// 3. The connector is never told the kind: the words for the kinds appear nowhere in the Stripe
//    package, so there is no `if (song)` to find and the other calls stay what they were.
//
// Note what is deliberately **not** asserted: that the word `receiptEmail` is absent from the other
// modules. `payments.ts` has one of its own — the address a guest leaves on the pay screen so the
// **POS** can issue its electronic receipt (#186). That one never goes near the payment provider,
// which is why this test reads the create-hold calls themselves rather than the whole file.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { PAYMENT_KINDS } from '@restro/db'
import { describe, expect, it } from 'vitest'

const jobsDir = fileURLToPath(new URL('.', import.meta.url))
const job = (file: string) => readFileSync(join(jobsDir, file), 'utf8')
const stripeSource = (file: string) =>
  readFileSync(join(jobsDir, '../../../../packages/payments/stripe/src', file), 'utf8')

/**
 * Each kind of payment and the worker module that creates its hold. `on_bill` and `pay_first` are
 * both a table's bill paid by card, so they share one module (a group payment's own share is made
 * there too). The record is exhaustive over `PAYMENT_KINDS` by its type, so a fifth kind does not
 * compile until it is placed here — and the first test below says so at runtime as well.
 */
const HOLD_MAKERS: Record<(typeof PAYMENT_KINDS)[number], string> = {
  on_bill: 'payments.ts',
  pay_first: 'payments.ts',
  prepayment: 'prepayments.ts',
  song_request: 'song-holds.ts',
}

/** The one kind D189 lets carry an address, and the module that may pass it. */
const MAY_CARRY_AN_ADDRESS = 'song_request'

/**
 * The argument text of every `createHold({ … })` call in this source, braces balanced, so a call's
 * own fields are read and nothing of the code around it.
 */
function createCalls(source: string): string[] {
  const calls: string[] = []
  const opener = 'createHold({'
  for (let at = source.indexOf(opener); at !== -1; at = source.indexOf(opener, at + 1)) {
    const from = at + opener.length - 1
    let depth = 0
    for (let i = from; i < source.length; i += 1) {
      const letter = source[i]
      if (letter === '{') depth += 1
      else if (letter === '}') {
        depth -= 1
        if (depth === 0) {
          calls.push(source.slice(from, i + 1))
          break
        }
      }
    }
  }
  return calls
}

describe("which payments may carry a guest's email (#883)", () => {
  it('names every kind of payment there is, and the module that makes its hold', () => {
    expect(Object.keys(HOLD_MAKERS).sort()).toEqual([...PAYMENT_KINDS].sort())
    // Each named module does create holds, so none of these entries is stale.
    for (const file of new Set(Object.values(HOLD_MAKERS))) {
      expect(job(file), file).toContain('createHold({')
    }
  })

  it("lets only the song request's hold carry an address, out of every hold the worker makes", () => {
    for (const [kind, file] of Object.entries(HOLD_MAKERS)) {
      const calls = createCalls(job(file))
      expect(calls.length, file).toBeGreaterThan(0)
      for (const call of calls) {
        // D125 §3.7 for a bill's payment, a shared bill and a booking's prepayment: no address and
        // no customer, over every call rather than by a reviewer's eye.
        expect(/receipt/i.test(call), `${file} (${kind})`).toBe(kind === MAY_CARRY_AN_ADDRESS)
        expect(/customer/i.test(call), `${file} (${kind})`).toBe(false)
      }
    }
  })

  it('passes the address only where the guest left one: absent, never null and never empty', () => {
    const source = job(HOLD_MAKERS[MAY_CARRY_AN_ADDRESS])
    const [call, ...rest] = createCalls(source)
    expect(rest).toEqual([])
    // The one mention in the call is the spread that leaves the field out where there is none.
    expect(call).toContain(
      '...(support.receiptEmail === null ? {} : { receiptEmail: support.receiptEmail })',
    )
    expect(call?.match(/receiptEmail/g) ?? []).toHaveLength(3)
    // Nothing of the address is logged: it is in no log line of this module (D189 point 8).
    for (const line of source.split('\n')) {
      if (line.includes('receiptEmail')) expect(line).not.toMatch(/log\.(warn|info|error|debug)/)
    }
  })

  it('never tells the connector what kind of payment it is making', () => {
    for (const file of ['provider.ts', 'mapping.ts', 'api.ts', 'index.ts']) {
      const source = stripeSource(file)
      for (const kind of PAYMENT_KINDS) {
        expect(source, `${file}: ${kind}`).not.toContain(kind)
      }
      expect(source.toLowerCase(), file).not.toContain('song')
    }
    // And the one place it does read the address reads it as plain data off the request.
    expect(stripeSource('provider.ts')).toContain(
      '...(req.receiptEmail === undefined ? {} : { receipt_email: req.receiptEmail })',
    )
  })
})
