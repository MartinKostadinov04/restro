// `pairing-pointer-sweep` (#873; D153, D83): the expired pointers of bar tablet codes go, and so do
// those of the codes for a person's own phone and the challenges of passkeys (D212, #1280).
//
// "Add a device" leaves a pointer from the code's selector to its organisation and venue: a Better
// Auth `verification` row named `device-pairing:<selector>` (apps/web's `staff/device-pairing.ts`).
// A used, cancelled or locked code drops its pointer, and so does one tried after it expired; a
// code that simply ran out with no tablet trying it left its pointer for ever. Past its expiry a
// pointer is read by nothing (the tablet's lookup takes live ones only), so deleting it changes no
// answer: it is housekeeping, rows that hold only ids.
//
// A phone code's pointer and a passkey's challenge are the same kind of row: dropped once used, read
// by nobody past their expiry, left behind by whoever gave up half-way.
//
// Only those rows, by their identifier's prefix (core's one spelling of each): Better Auth's own verification rows are its own business. The app role may
// delete verification rows (D83's list; `APP_DELETE_TABLES` in packages/db), and the table is a
// system one with no tenant, so this runs as the worker's app role through `withSystem`.
//
// Daily, early morning. One run per day: pg-boss files each occurrence of a schedule under one
// singleton key per slot, so several workers never double it, and a second run would find nothing
// anyway. The log carries the count only.
import { JOB_NAMES } from '@restro/core'
import {
  DEVICE_PAIRING_POINTER_PREFIX,
  PASSKEY_CHALLENGE_PREFIX,
  PHONE_CODE_POINTER_PREFIX,
} from '@restro/core/service'
import { authVerification, type DbPool, withSystem } from '@restro/db'
import { and, like, lte, or, sql } from 'drizzle-orm'

import { defineJob } from './types'

/** What the identifiers of the rows it sweeps start with. */
export const SWEPT_PREFIXES = [
  DEVICE_PAIRING_POINTER_PREFIX,
  PHONE_CODE_POINTER_PREFIX,
  PASSKEY_CHALLENGE_PREFIX,
] as const

/**
 * Deletes the pointers and challenges whose expiry has passed, by the database's clock, and answers
 * how many. Every other verification row, and every live one, is left as it is. The prefixes are
 * matched with LIKE, so they hold no LIKE wildcard (the job's test pins that).
 */
export async function sweepExpiredPairingPointers(pool: DbPool): Promise<number> {
  const gone = await withSystem(pool, (tx) =>
    tx
      .delete(authVerification)
      .where(
        and(
          or(...SWEPT_PREFIXES.map((prefix) => like(authVerification.identifier, `${prefix}%`))),
          lte(authVerification.expiresAt, sql`now()`),
        ),
      )
      .returning({ id: authVerification.id }),
  )
  return gone.length
}

export const pairingPointerSweep = defineJob({
  name: JOB_NAMES.pairingPointerSweep,
  // Early morning, after the service day, before the purge tick (04:30).
  schedule: { cron: '20 4 * * *', tz: 'Europe/Sofia' },
  options: {
    queue: {
      retryLimit: 1,
      retryDelay: 15 * 60,
      expireInSeconds: 10 * 60,
      retentionSeconds: 24 * 60 * 60,
    },
    work: { pollingIntervalSeconds: 30 },
  },
  async handler(_jobs, context) {
    const swept = await sweepExpiredPairingPointers(context.pool)
    if (swept > 0) context.log.info({ swept }, 'expired pairing pointers swept')
  },
})
