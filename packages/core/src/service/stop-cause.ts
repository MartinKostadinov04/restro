// What a payment ended because of (#1290, D213): the `seq` of one Log entry of the same venue, kept as
// `cause_seq` on the payment's ending and on its "capture stopped" record. The entry pointed at tells
// the causes apart by its kind and reason: an account removed or closed
// (`payment_account.removed`), a restriction (`settings.changed`, `payments_lost`), access or
// Restro's key refused (`paying.stopped`), or an outage, which has no entry of its own, so its
// alert's (`alert.raised`; D120). Nothing here decides anything: a payment ends the same with no link.
//
// The first cause that stopped a payment is kept, whatever ends it later.

import { logEntries, paymentAccounts, paymentSteps, payments } from '@restro/db'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'

import { earlierRemovalSeq, goneReason, readAccountChecks } from '../payment-connection'
import { CAPTURE_STOPPED_STEP } from './capture-state'
import type { ServiceTx } from './definition'
import { accessPauseCause } from './pause-alerts'

/** Who paused what a payment waited for, where its ending has no entry to point at: `details.pausedBy`. */
export const PAUSED_BY = [
  /** Restro paused paying, before a pause kept which entry it is. */
  'paying',
  /** Ordering was paused: `details.pauseId` is the pause, which keeps who began it. */
  'ordering',
] as const
export type PausedBy = (typeof PAUSED_BY)[number]

/** The account a payment, or one card of a group payment, was asked at. */
export interface KeptAt {
  readonly providerKind: string
  readonly providerAccountRef: string | null
}

/** Reasons that say an account's removal ended a payment, on its items' table or on the till. */
const REMOVED_REASONS: readonly string[] = ['access_removed', 'access_removed_on_till']
/** Reasons that say it ended because paying had stopped, a table's payment and a song's. */
const PAUSED_REASONS: readonly string[] = ['paying_paused', 'paying_unavailable']
const REFUSED_REASON = 'access_refused'
/** Reasons that say a person ended it (the guest, staff or the venue), whatever else stood there. */
const PERSON_REASONS: readonly string[] = ['cancelled', 'withdrawn', 'guest_withdrew']

/** The states of a payment or a card in which its ending is only under way. */
export const ENDING_STATES: readonly string[] = ['cancelling', 'releasing']
/** Those, and the ones in which it ended without its money being taken as asked. */
export const ENDED_STATES: readonly string[] = [
  ...ENDING_STATES,
  'released',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
  // As a booking's entry says it.
  'not_held',
  'not_taken',
]

/** The venue's account row, as far as "what stops it now" goes. */
export interface AccountCauses {
  readonly providerKind: string
  readonly accountRef: string | null
  readonly checks: unknown
  readonly pausedAt: Date | null
  readonly pausedSeq: number | null
  readonly breaker: unknown
}

/**
 * The Log entry of what stops paying now at the account a payment is kept at (null: the venue's
 * current one), the first where two stand. Null where nothing stands, and where the entry of
 * anything that stands is not known (it began before the link existed): no link is better than a
 * wrong one. `refused` asks only for a cause that can refuse Restro's access: an outage or a
 * restriction never does. An account used earlier has only its own removal.
 */
export function causeAt(
  account: AccountCauses,
  kept: KeptAt | null,
  refused: boolean,
): number | null {
  const checks = readAccountChecks(account.checks)
  if (kept !== null) {
    const { providerKind, providerAccountRef: ref } = kept
    if (account.providerKind !== providerKind || (ref !== null && ref !== account.accountRef)) {
      return ref === null ? null : earlierRemovalSeq(checks, { providerKind, accountRef: ref })
    }
  }
  // An account that is over ends its payments by that alone, whatever pause stands beside it.
  if (goneReason(checks.lostReason) !== null) return checks.lostSeq
  const standing: (number | null)[] = []
  if (checks.lostReason !== null && !refused) standing.push(checks.lostSeq)
  if (account.pausedAt !== null && (!refused || accessPauseCause(account.breaker) !== null)) {
    standing.push(account.pausedSeq)
  }
  const known = standing.filter((seq) => seq !== null)
  return known.length === 0 || known.length < standing.length ? null : Math.min(...known)
}

/** `causeAt` for the venue's account as it stands, read without a lock (`payingStoppedAt`). */
export async function standingCause(
  stx: ServiceTx,
  kept: KeptAt,
  refused: boolean,
): Promise<number | null> {
  const [account] = await stx.tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      checks: paymentAccounts.checks,
      pausedAt: paymentAccounts.payingPausedAt,
      pausedSeq: paymentAccounts.payingPausedSeq,
      breaker: paymentAccounts.breaker,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
  return account === undefined ? null : causeAt(account, kept, refused)
}

/**
 * The Log entry of the removal of the account a payment is kept at, or null where none is known. With
 * no account recorded it can only have been the venue's own of that provider.
 */
export async function removalOf(stx: ServiceTx, kept: KeptAt): Promise<number | null> {
  const [account] = await stx.tx
    .select({
      providerKind: paymentAccounts.providerKind,
      accountRef: paymentAccounts.accountRef,
      checks: paymentAccounts.checks,
    })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
  if (account === undefined) return null
  const { providerKind, providerAccountRef: ref } = kept
  const checks = readAccountChecks(account.checks)
  if (account.providerKind !== providerKind || (ref !== null && ref !== account.accountRef)) {
    return ref === null ? null : earlierRemovalSeq(checks, { providerKind, accountRef: ref })
  }
  return goneReason(checks.lostReason) === null ? null : checks.lostSeq
}

/** What the payment's "capture stopped" record says, or null while there is none. */
async function stopRecord(
  stx: ServiceTx,
  paymentId: string,
): Promise<{
  readonly causeSeq: number | null
  readonly answer: string | null
  readonly at: Date
} | null> {
  const [record] = await stx.tx
    .select({ causeSeq: paymentSteps.causeSeq, answer: paymentSteps.answer, at: paymentSteps.at })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, paymentId), eq(paymentSteps.step, CAPTURE_STOPPED_STEP)))
    .orderBy(paymentSteps.seq)
    .limit(1)
  return record ?? null
}

/**
 * The entry that began this ending, a payment's own or one card's of it, with what it points at:
 * undefined where the ending began with no entry.
 */
async function beganBy(
  stx: ServiceTx,
  paymentId: string,
  from: string,
  holdId: string | null,
): Promise<{ readonly causeSeq: number | null; readonly details: unknown } | undefined> {
  const [entry] = await stx.tx
    .select({ causeSeq: logEntries.causeSeq, details: logEntries.details })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, stx.venueId),
        eq(logEntries.paymentId, paymentId),
        eq(logEntries.toState, from),
        holdId === null
          ? inArray(logEntries.kind, ['payment.state', 'song_request.money'])
          : and(
              eq(logEntries.kind, 'payment.hold'),
              sql`${logEntries.details} ->> 'holdId' = ${holdId}`,
            ),
      ),
    )
    .orderBy(desc(logEntries.seq))
    .limit(1)
  return entry
}

/** One move of a payment, or of one card of it, as its Log entry says it. */
export interface Ending {
  readonly paymentId: string
  /** The card of a group payment it is about, or null for the payment itself. */
  readonly holdId?: string | null
  /** The state it leaves; null where the caller's entry names none. */
  readonly from: string | null
  readonly to: string
  readonly reason: string | null
  /** The account it was asked at; read from the payment's row where it is left out. */
  readonly kept?: KeptAt
  /**
   * When the payment came to the state it leaves: its row's own time. Only a table payment begins to
   * end with no entry (`payment.check` past its deadline), so only its writer gives it.
   */
  readonly since?: Date
  /**
   * True only on the road where a stop leaves a bill `unconfirmed` (`endPartlyCharged`). That state
   * is not among `ENDED_STATES`: the POS brings a payment there too, and then no stop caused it.
   */
  readonly byStop?: boolean
}

/** The details of a Log entry. */
type Details = Readonly<Record<string, string | number | boolean | null>>

/** What a stored entry says of the pause that began an ending, or null. */
function pausedOf(details: unknown): Details | null {
  const { pausedBy, pauseId } = (details ?? {}) as Record<string, unknown>
  if (!(PAUSED_BY as readonly unknown[]).includes(pausedBy)) return null
  return { pausedBy: String(pausedBy), ...(typeof pauseId === 'string' ? { pauseId } : {}) }
}

/**
 * What the entry of a table payment's move says of why it ended: the cause it points at, or, where a
 * pause has no entry to point at, who paused (`PAUSED_BY`). Only the writer that saw the pause names
 * it (`queueWait`, where a payment's wait is used up), and the entries after it repeat what the first
 * one said, from the line that sends its items back on: a pause that began since ended nothing. Where
 * neither is known it says nothing.
 */
export async function whyEnded(
  stx: ServiceTx,
  ending: Ending,
  details: Details | undefined,
): Promise<{ readonly causeSeq?: number; readonly details?: Details }> {
  const { paymentId, from, to, reason } = ending
  if (from !== null && [...ENDING_STATES, 'isolated'].includes(from) && from !== to) {
    const began =
      ENDED_STATES.includes(to) && PAUSED_REASONS.includes(reason ?? '')
        ? pausedOf((await beganBy(stx, paymentId, from, null))?.details)
        : null
    if (began !== null) return { details: { ...details, ...began } }
  }
  // Under ordering's pause too: a stop of paying may have ended its charge for good before that. At
  // the venue's current account no other stop stands there, since `queueWait` is asked for
  // ordering's only where none does; it does not look at an earlier account the payment is kept at,
  // which `causeAt` does.
  const cause = await causeOfEnding(stx, ending)
  if (details === undefined) return cause
  if (cause.causeSeq === undefined) return { details }
  const { pausedBy: _linked, pauseId: _pause, ...rest } = details
  return { ...cause, details: rest }
}

/**
 * The cause an ending's own Log entry stores, or nothing: the move ends nothing, or nothing that
 * stops paying ended it. What a person ended (the guest, staff or the venue) has none. One already
 * ending when paying stopped keeps what began it, unless its reason now says otherwise.
 */
export async function causeOfEnding(
  stx: ServiceTx,
  ending: Ending,
): Promise<{ readonly causeSeq?: number }> {
  const { paymentId, from, to } = ending
  if (from === to || !(ENDED_STATES.includes(to) || ending.byStop === true)) return {}
  const seq = await causeOf(stx, { ...ending, reason: ending.reason ?? '' }, async () => {
    if (ending.kept !== undefined) return ending.kept
    const [row] = await stx.tx
      .select({
        providerKind: payments.providerKind,
        providerAccountRef: payments.providerAccountRef,
      })
      .from(payments)
      .where(eq(payments.id, paymentId))
    return row ?? null
  })
  return seq === null ? {} : { causeSeq: seq }
}

async function causeOf(
  stx: ServiceTx,
  ending: Ending & { readonly reason: string },
  keptAt: () => Promise<KeptAt | null>,
): Promise<number | null> {
  const { paymentId, from, reason, since } = ending
  if (PERSON_REASONS.includes(reason)) return null
  const removed = REMOVED_REASONS.includes(reason)
  const refused = reason === REFUSED_REASON
  const stops = removed || refused || PAUSED_REASONS.includes(reason)
  if (from !== null && ENDING_STATES.includes(from)) {
    const entry = await beganBy(stx, paymentId, from, ending.holdId ?? null)
    if (typeof entry?.causeSeq === 'number') return entry.causeSeq
    if (!stops) {
      // Begun with no entry: the record says what stopped it, if it was there before the ending.
      if (entry !== undefined || since === undefined) return null
      const before = await stopRecord(stx, paymentId)
      return before !== null && before.at < since ? before.causeSeq : null
    }
  }
  const record = await stopRecord(stx, paymentId)
  if (record !== null) {
    if (record.causeSeq !== null) return record.causeSeq
    // A refusal is recorded before the proof that stops paying, so its cause may have come since.
    // Any other record with no link is from before it existed: what stopped it is not known.
    if (record.answer !== REFUSED_REASON) return null
  } else if (!stops) return null
  const kept = await keptAt()
  return kept === null ? null : standingCause(stx, kept, refused || record !== null)
}
