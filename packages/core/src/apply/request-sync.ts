// What a person asks a connection's jobs to do: check the connection, read one venue or every venue,
// read an uploaded test catalogue. The job itself runs later and signs as the system (`sync`,
// `floor`, `catalogue_upload`), so the person is asked here, in the transaction that queues the job
// (the outbox pattern, #592): somebody who lost the permission queues nothing.

import { type DbPool, integrations } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, eq, isNull } from 'drizzle-orm'

import type { Authority } from '../access'
import { tillVenueLinks } from '../connectors/till-venues'
import { isId } from '../ids'
import { requireAt, requireInOrganization } from './place-check'
import { ProvisionError } from './provision'
import { type QueueExecutor, queueExecutorOf } from './queue-executor'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/**
 * The jobs a request owes: the caller's job inserts, on `queue`. What it returns is the request's
 * answer (null when an identical job waits already). A throw leaves nothing queued.
 */
export type RequestOwedJobs<T> = (queue: QueueExecutor) => Promise<T>

/** Refuses a connection the organisation does not have, or has removed. */
async function requireConnection(tx: WriteTx, integrationId: string): Promise<void> {
  const [row] = isId('in', integrationId)
    ? await tx
        .select({ id: integrations.id })
        .from(integrations)
        .where(and(eq(integrations.id, integrationId), isNull(integrations.removedAt)))
    : []
  if (row === undefined) {
    throw new ProvisionError('invalid_input', 'the organisation has no such connection')
  }
}

/** Refuses a venue the organisation does not have, or has deleted (D76). */
async function requireLiveVenue(tx: WriteTx, venueId: string): Promise<void> {
  const { refused } = await lockLiveVenue(tx, venueId)
  if (refused !== null) throw new ProvisionError(refused, venueRefusalText(venueId, refused))
}

/**
 * Asks for a check of a connection. Somebody who sets connections up (`pos.edit`) may, and so may
 * whoever connects a POS (`pos.connect`): saving an address or a login asks for the check of it.
 */
export async function requestConnectionCheck<T>(
  pool: DbPool,
  authority: Authority<'edit'>,
  integrationId: string,
  owed: RequestOwedJobs<T>,
): Promise<T> {
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    if ((await authority.can(tx, 'pos.edit', { venueId: null })) === null) {
      await requireInOrganization(tx, authority, 'pos.connect')
    }
    await requireConnection(tx, integrationId)
    return owed(queueExecutorOf(tx))
  })
}

/** Asks for a read of every venue of a connection (`pos.sync_all`). */
export async function requestSyncOfAll<T>(
  pool: DbPool,
  authority: Authority<'edit'>,
  integrationId: string,
  owed: RequestOwedJobs<T>,
): Promise<T> {
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    await requireInOrganization(tx, authority, 'pos.sync_all')
    await requireConnection(tx, integrationId)
    return owed(queueExecutorOf(tx))
  })
}

/** Asks for a read of one venue now (`venue_pos.now` there), from the connection it is linked to. */
export async function requestVenueSync<T>(
  pool: DbPool,
  authority: Authority<'edit'>,
  input: { readonly integrationId: string; readonly venueId: string },
  owed: RequestOwedJobs<T>,
): Promise<T> {
  const { integrationId, venueId } = input
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    await requireLiveVenue(tx, venueId)
    await requireAt(tx, authority, 'venue_pos.now', venueId)
    await requireConnection(tx, integrationId)
    const [link] = await tx
      .select({ venueId: tillVenueLinks.venueId })
      .from(tillVenueLinks)
      .where(
        and(eq(tillVenueLinks.integrationId, integrationId), eq(tillVenueLinks.venueId, venueId)),
      )
    if (link === undefined) {
      throw new ProvisionError('invalid_input', 'the venue is not linked to this connection')
    }
    return owed(queueExecutorOf(tx))
  })
}

/** Asks for the reading of an uploaded test catalogue at a venue (`restro.test_catalogue`). */
export async function requestCatalogueUpload<T>(
  pool: DbPool,
  authority: Authority<'edit'>,
  venueId: string,
  owed: RequestOwedJobs<T>,
): Promise<T> {
  return withTenantWrite(pool, authority.tenantId, async (tx) => {
    await requireLiveVenue(tx, venueId)
    await requireAt(tx, authority, 'restro.test_catalogue', venueId)
    return owed(queueExecutorOf(tx))
  })
}
