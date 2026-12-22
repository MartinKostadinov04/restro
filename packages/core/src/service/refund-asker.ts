// Who asked for a refund Restro sent (D148, #1211): the person who marked the line "Not served".
//
// `payment_refunds.actor` is not that person. It is whoever wrote the row last, as every service
// row's provenance is: the worker once it sends or fails the refund, the person who said the storno
// was made or took it back, the worker again for a refund it tries again by itself. So the screens
// read the asker from the Log instead: the refund's own `payment.refund_requested` entry, written in
// the transaction that wrote the row and never changed. An automatic retry has an entry of its own,
// written by the worker, that names the refund it follows in `details.retryOf`; the asker is the
// one of the first request in that chain. Staff who press "Not served" again after a failure write
// a new request of their own (`reason: 'resend'`), so each refund names the person who asked for it.
//
// One bounded read for all the refunds a screen shows: a retry and the refund it follows are rows
// of one payment (`afterRefundFailed` writes both with the locked payment's id), so the payments
// the screen already knows are enough to find every entry of every chain. `log_entries` has no
// index on `payment_id`, so the read is bounded in time as well, on the index of venue and time.

import { logEntries, type ReadTx } from '@restro/db'
import { and, eq, gte, inArray, sql } from 'drizzle-orm'

/** What stands in for the asker when the Log has no request for a refund: Restro, never a guess. */
export const UNKNOWN_ASKER = 'system'

/** A refund a screen shows, with the payment its row belongs to. */
export interface AskedRefund {
  readonly refundId: string
  readonly paymentId: string
}

const DAY_MS = 24 * 60 * 60 * 1000
/**
 * How far before the earliest service day a request can have been logged: the day starts in the
 * venue's zone (at most 14 hours from UTC) and may begin the evening before; three days is wide
 * enough for all of that and still far less than the venue's whole Log.
 */
const MARGIN_MS = 3 * DAY_MS
/** The longest chain of retries followed: far above `REFUND_CARD_TRIES`, a guard against a loop. */
const MAX_CHAIN = 50

/**
 * The actor who asked for each refund, by refund id, over every refund given: the actor of the
 * first request of its chain, or `UNKNOWN_ASKER` where the Log holds none (never the row's own
 * actor, which may be a real but wrong person). `since` is the earliest service day (`YYYY-MM-DD`)
 * of the rows: a request is never logged on an earlier day than its row's.
 */
export async function refundAskers(
  tx: ReadTx,
  venueId: string,
  refunds: readonly AskedRefund[],
  since: string,
): Promise<Map<string, string>> {
  const askers = new Map<string, string>()
  if (refunds.length === 0) return askers
  const paymentIds = [...new Set(refunds.map((refund) => refund.paymentId))]
  const entries = await tx
    .select({
      refundId: sql<string | null>`${logEntries.details} ->> 'refundId'`,
      retryOf: sql<string | null>`${logEntries.details} ->> 'retryOf'`,
      actor: logEntries.actor,
    })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        eq(logEntries.kind, 'payment.refund_requested'),
        inArray(logEntries.paymentId, paymentIds),
        gte(logEntries.at, new Date(new Date(`${since}T00:00:00Z`).getTime() - MARGIN_MS)),
      ),
    )
    .orderBy(logEntries.seq)
  const requests = new Map<string, { readonly retryOf: string | null; readonly actor: string }>()
  for (const entry of entries) {
    if (entry.refundId !== null && !requests.has(entry.refundId)) {
      requests.set(entry.refundId, { retryOf: entry.retryOf, actor: entry.actor })
    }
  }
  /** The actor of the first request of a chain; undefined where the chain is broken or loops. */
  const firstAsker = (refundId: string): string | undefined => {
    const seen = new Set<string>()
    let id = refundId
    for (let step = 0; step <= MAX_CHAIN; step += 1) {
      const request = requests.get(id)
      if (request === undefined || seen.has(id)) return undefined
      if (request.retryOf === null) return request.actor
      seen.add(id)
      id = request.retryOf
    }
    return undefined
  }
  for (const { refundId } of refunds) askers.set(refundId, firstAsker(refundId) ?? UNKNOWN_ASKER)
  return askers
}
