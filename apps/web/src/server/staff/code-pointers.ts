// The way from a one-time code to its venue, for both kinds of code: a bar tablet's (#311) and a
// person's own phone's (#1280). Whoever types a code is nobody yet, so no organisation is known; the
// pointer, a Better Auth `verification` row (the one table read before that), leads from the code's
// first three characters to the organisation and venue. It holds nothing secret: the code's other
// six characters are its proof, and only their keyed hash is stored, with the code's own row.
//
// A tablet's lives as long as the code and is deleted once the code is used, taken back or locked. A
// phone's outlives its code, so whoever types one that ended is told so and not that it is wrong. One
// that ran out is removed by the worker's daily sweep (`pairing-pointer-sweep`, #873).
import { randomBytes } from 'node:crypto'

import { deviceCodeSelector, generateDeviceCode } from '@restro/core/service'
import { authVerification } from '@restro/db'
import { and, eq, gt, sql } from 'drizzle-orm'

import { getAuthDb } from '../db'
import type { SettingsResult } from '../settings/command'

/** Where a pointer leads: the organisation and venue of the code. */
export interface CodePlace {
  readonly tenantId: string
  readonly venueId: string
}

const PLACE = /^(tn_[0-9A-Za-z]+) (vn_[0-9A-Za-z]+)$/

/** How many codes are tried before giving up (a selector clash is 1 in 32,768). */
const ISSUE_ATTEMPTS = 5

/** The pointers of one kind of code, told apart from the other's by how their name starts. */
export function codePointers(prefix: string) {
  /** The live pointers of a selector (one, unless two codes were being made at once). */
  async function placesOf(selector: string): Promise<CodePlace[]> {
    const rows = await getAuthDb()
      .select({ value: authVerification.value })
      .from(authVerification)
      .where(
        and(
          eq(authVerification.identifier, `${prefix}${selector}`),
          gt(authVerification.expiresAt, sql`now()`),
        ),
      )
    return rows.flatMap((row) => {
      const match = PLACE.exec(row.value)
      return match?.[1] === undefined || match[2] === undefined
        ? []
        : [{ tenantId: match[1], venueId: match[2] }]
    })
  }

  /** Deletes the pointer of a selector at a place (the code was used, taken back or locked). */
  async function drop(selector: string, place: CodePlace): Promise<void> {
    await getAuthDb()
      .delete(authVerification)
      .where(
        and(
          eq(authVerification.identifier, `${prefix}${selector}`),
          eq(authVerification.value, `${place.tenantId} ${place.venueId}`),
        ),
      )
  }

  /**
   * Draws a code and has `save` keep it. The selector must be free among the pointers of every
   * organisation: this one is written first and counted, and a clash (or core's `code_taken`) deletes
   * it, by its own id, and draws another code: the other code may be of the same venue.
   */
  async function issue(
    place: CodePlace,
    /** How long the pointer leads somewhere. */
    validSeconds: number,
    save: (code: string, selector: string) => Promise<SettingsResult>,
  ): Promise<{ readonly code: string; readonly result: SettingsResult }> {
    for (let attempt = 0; attempt < ISSUE_ATTEMPTS; attempt++) {
      const code = generateDeviceCode()
      const selector = deviceCodeSelector(code)
      const id = `dp_${randomBytes(16).toString('hex')}`
      const dropThis = () => getAuthDb().delete(authVerification).where(eq(authVerification.id, id))
      await getAuthDb()
        .insert(authVerification)
        .values({
          id,
          identifier: `${prefix}${selector}`,
          value: `${place.tenantId} ${place.venueId}`,
          expiresAt: new Date(Date.now() + validSeconds * 1000),
        })
      if ((await placesOf(selector)).length > 1) {
        await dropThis()
        continue
      }
      const result = await save(code, selector)
      if (!result.ok) {
        await dropThis()
        if (result.error === 'code_taken') continue
      }
      return { code, result }
    }
    return { code: '', result: { ok: false, error: 'failed' } }
  }

  return { placesOf, drop, issue }
}
