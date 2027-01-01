// A price that changes while a guest pays for an order that is not in yet (D222, #1479). Restro
// reads the menu on its own clock, so a new price can arrive while the card form is open: whoever
// stored it queues a check of the venue's open payments here, and the payment's own job ends the ones
// whose order it changed. A price that was missed (a failed read, a lost job) is found by the
// payment's next check, which the recovery asks for about every minute.

import { JOB_NAMES, prepareJob } from '@restro/core'
import {
  openPaymentsAtOldPrices,
  type PriceChange,
  pricesReadSinceSend,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

import type { Logger } from '../logger'
import type { Enqueue } from '../sync/context'

interface Reads {
  readonly pool: DbPool
  readonly log: Logger
}

/**
 * The items of the payment's order whose newly read price is not the one its guest agreed to. Never
 * throws: a menu that could not be read stops no payment, and the check after the entry still
 * decides.
 */
export async function pricesChangedSinceSend(
  env: Reads,
  target: { readonly tenantId: string; readonly venueId: string; readonly paymentId: string },
): Promise<PriceChange[]> {
  try {
    return await pricesReadSinceSend(env.pool, target)
  } catch (err) {
    env.log.warn(
      { paymentId: target.paymentId, err },
      'the newest prices could not be read: the payment goes on',
    )
    return []
  }
}

/**
 * New prices were stored for the venue: queues an immediate check of every payment whose card form
 * is open at an old one. Never throws: the menu is stored whatever happens here.
 */
export async function checkPaymentsAtOldPrices(
  env: Reads & { readonly enqueue: Enqueue },
  venue: { readonly tenantId: string; readonly venueId: string },
): Promise<void> {
  try {
    const { tenantId, venueId } = venue
    for (const paymentId of await openPaymentsAtOldPrices(env.pool, { tenantId, venueId })) {
      const job = prepareJob(JOB_NAMES.paymentCheck, { tenantId, venueId, paymentId })
      await env.enqueue(JOB_NAMES.paymentCheck, job.data, {
        singletonKey: job.singletonKey,
        ...(job.group === undefined ? {} : { group: job.group }),
      })
    }
  } catch (err) {
    env.log.warn(
      { venueId: venue.venueId, err },
      'the open payments could not be checked at the new prices: the recovery does it',
    )
  }
}
