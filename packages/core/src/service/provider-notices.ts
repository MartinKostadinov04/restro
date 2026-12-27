// The worker's side of the provider notices (#108; D127 1.4, design §8): the stored notices not
// handled yet, page by page; marking one handled; and the venue a provider account belongs to.
// The notice route only stores (`./notices.ts`); the `provider-notices` job reads each notice's
// payment back from the provider and records it with `payment.observe`.

import {
  authOrganization,
  type DbPool,
  type PROVIDER_NOTICE_KINDS,
  type ProviderNoticeOutcome,
  paymentAccounts,
  providerNotices,
  venues,
  withSystem,
  withTenant,
} from '@restro/db'
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm'
import { readAccountChecks, readEarlierAccounts } from '../payment-connection'

/** A notice's kind in the platform's words, which picks the worker's handler. */
export type StoredNoticeKind = (typeof PROVIDER_NOTICE_KINDS)[number]

/** A stored notice the worker has not handled. Its refs are backend only (rule 3). */
export interface StoredProviderNotice {
  readonly seq: number
  readonly providerKind: string
  readonly eventId: string
  readonly live: boolean
  readonly accountRef: string | null
  readonly type: string
  readonly kind: StoredNoticeKind
  readonly objectRef: string | null
  /** When it happened by the provider's clock; null on a notice stored before it was kept. */
  readonly providerAt: Date | null
  readonly receivedAt: Date
}

/** Which unhandled notices to read: a page of a keyset walk by `seq`. */
export interface UnhandledNoticesPage {
  /** At most this many. */
  readonly limit: number
  /** Only notices after this `seq` (0 for the start). */
  readonly afterSeq?: number
  /** Only notices of these provider kinds (all when left out). */
  readonly providerKinds?: readonly string[]
}

/**
 * The notices not handled yet, in the order they were stored (`seq`). A caller pages through
 * them with `afterSeq`, so notices that keep waiting never hide the ones stored after them.
 */
export async function unhandledProviderNotices(
  pool: DbPool,
  page: UnhandledNoticesPage,
): Promise<StoredProviderNotice[]> {
  if (page.providerKinds?.length === 0) return []
  const rows = await withSystem(pool, (tx) =>
    tx
      .select({
        seq: providerNotices.seq,
        providerKind: providerNotices.providerKind,
        eventId: providerNotices.eventId,
        live: providerNotices.live,
        accountRef: providerNotices.accountRef,
        type: providerNotices.type,
        kind: providerNotices.kind,
        objectRef: providerNotices.objectRef,
        providerAt: providerNotices.providerAt,
        receivedAt: providerNotices.receivedAt,
      })
      .from(providerNotices)
      .where(
        and(
          isNull(providerNotices.handledAt),
          gt(providerNotices.seq, page.afterSeq ?? 0),
          page.providerKinds === undefined
            ? undefined
            : inArray(providerNotices.providerKind, [...page.providerKinds]),
        ),
      )
      .orderBy(asc(providerNotices.seq))
      .limit(page.limit),
  )
  return rows.map((row) => ({ ...row, kind: row.kind as StoredNoticeKind }))
}

/**
 * Marks a notice handled, with what handling it came to in the same write; false when it was
 * handled already (by another run), whose outcome stays.
 */
export async function markProviderNoticeHandled(
  pool: DbPool,
  seq: number,
  outcome: ProviderNoticeOutcome,
): Promise<boolean> {
  const updated = await withSystem(pool, (tx) =>
    tx
      .update(providerNotices)
      .set({ handledAt: sql`now()`, outcome })
      .where(and(eq(providerNotices.seq, seq), isNull(providerNotices.handledAt)))
      .returning({ seq: providerNotices.seq }),
  )
  return updated.length > 0
}

/** A notice Restro's team is still to be told of. */
export interface UntoldNotice {
  readonly seq: number
  readonly providerKind: string
  /** A removal at an account no venue has, or a notice still not handled after a day. */
  readonly why: 'no_venue' | 'late'
}

/**
 * The notices Restro's team was not told of yet (#1290), in the order stored: a removal that
 * matched no venue, and any still not handled that was received before `lateBefore`, whichever
 * provider it is from. A notice handled before outcomes were kept has none, so it is never told. Nor
 * is a removal at a deleted venue while the venue stays deleted: it waits only for a restore.
 */
export async function untoldProviderNotices(
  pool: DbPool,
  options: { readonly lateBefore: Date; readonly limit: number },
): Promise<UntoldNotice[]> {
  const late = and(
    isNull(providerNotices.handledAt),
    lt(providerNotices.receivedAt, options.lateBefore),
  )
  const deleted = await removalsAtDeletedVenues(pool, late)
  const rows = await withSystem(pool, (tx) =>
    tx
      .select({
        seq: providerNotices.seq,
        providerKind: providerNotices.providerKind,
        handledAt: providerNotices.handledAt,
      })
      .from(providerNotices)
      .where(
        and(
          isNull(providerNotices.teamToldAt),
          or(
            and(
              eq(providerNotices.kind, 'access_lost'),
              eq(providerNotices.outcome, 'unknown_account'),
            ),
            and(late, deleted.length === 0 ? undefined : notInArray(providerNotices.seq, deleted)),
          ),
        ),
      )
      .orderBy(asc(providerNotices.seq))
      .limit(options.limit),
  )
  return rows.map(({ handledAt, ...row }) => ({
    ...row,
    why: handledAt === null ? 'late' : 'no_venue',
  }))
}

/** Of the late notices nobody was told of: the removals at an account of a deleted venue, by `seq`. */
async function removalsAtDeletedVenues(pool: DbPool, late: SQL | undefined): Promise<number[]> {
  const removals = await withSystem(pool, (tx) =>
    tx
      .select({
        seq: providerNotices.seq,
        providerKind: providerNotices.providerKind,
        accountRef: providerNotices.accountRef,
      })
      .from(providerNotices)
      .where(
        and(isNull(providerNotices.teamToldAt), eq(providerNotices.kind, 'access_lost'), late),
      ),
  )
  const found: number[] = []
  for (const kind of new Set(removals.map((notice) => notice.providerKind))) {
    const all = await paymentAccountVenues(pool, kind, { earlier: true })
    const live = await paymentAccountVenues(pool, kind, { earlier: true, liveOnly: true })
    for (const { seq, providerKind, accountRef } of removals) {
      if (providerKind !== kind || accountRef === null) continue
      const venue = all.get(accountRef)
      if (venue !== undefined && live.get(accountRef)?.venueId !== venue.venueId) found.push(seq)
    }
  }
  return found
}

/** Keeps that Restro's team was told of a notice, once the message went out. */
export async function markProviderNoticeTold(pool: DbPool, seq: number): Promise<void> {
  await withSystem(pool, (tx) =>
    tx
      .update(providerNotices)
      .set({ teamToldAt: sql`now()` })
      .where(and(eq(providerNotices.seq, seq), isNull(providerNotices.teamToldAt))),
  )
}

/** Where a provider account belongs: one venue of one tenant (`payment_accounts_account_unique`). */
export interface AccountVenue {
  readonly tenantId: string
  readonly venueId: string
}

/**
 * The venues of a provider's accounts, by account ref. A notice names only the account; the
 * accounts live in tenant tables under row-level security, so each tenant is read in turn, as the
 * floor tick does. A venue that was deleted still maps (its notices are refused there, and logged)
 * unless `liveOnly` leaves archived venues out (a job that acts for the venue). `earlier` maps the
 * accounts the venues used before the ones they have now as well (D213 §3): only a removal of
 * access is read for those.
 */
export async function paymentAccountVenues(
  pool: DbPool,
  providerKind: string,
  options: { readonly liveOnly?: boolean; readonly earlier?: boolean } = {},
): Promise<Map<string, AccountVenue>> {
  const organisations = await withSystem(pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const byAccount = new Map<string, AccountVenue>()
  for (const organisation of organisations) {
    const rows = await withTenant(pool, organisation.id, (tx) =>
      tx
        .select({
          providerKind: paymentAccounts.providerKind,
          accountRef: paymentAccounts.accountRef,
          checks: paymentAccounts.checks,
          venueId: paymentAccounts.venueId,
        })
        .from(paymentAccounts)
        .innerJoin(venues, eq(venues.id, paymentAccounts.venueId))
        .where(
          and(
            // A venue connecting again, or at another provider now, still has its earlier accounts.
            options.earlier === true
              ? undefined
              : and(
                  eq(paymentAccounts.providerKind, providerKind),
                  isNotNull(paymentAccounts.accountRef),
                ),
            options.liveOnly === true ? isNull(venues.archivedAt) : undefined,
          ),
        ),
    )
    for (const row of rows) {
      const venue = { tenantId: organisation.id, venueId: row.venueId }
      if (row.providerKind === providerKind && row.accountRef !== null) {
        byAccount.set(row.accountRef, venue)
      }
      if (options.earlier !== true) continue
      for (const earlier of readEarlierAccounts(readAccountChecks(row.checks)).accounts) {
        if (earlier.providerKind === providerKind && !byAccount.has(earlier.accountRef)) {
          byAccount.set(earlier.accountRef, venue)
        }
      }
    }
  }
  return byAccount
}
