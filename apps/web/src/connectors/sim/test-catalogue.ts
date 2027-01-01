// "Load a test catalogue" (#895, D190): the route's logic, with its dependencies handed in so a
// test can call it with a real `Request` and a folder of its own (app/api/integrations/
// test-catalogue/route.ts wires the session, the pool and the queue).
//
// An operator of Restro's team, outside production, uploads one `menu.json` for a venue that a
// simulated-POS instance serves. This only lands the file and queues the worker's
// `catalogue-upload` job: the worker checks everything again, reads the file, loads it into the
// simulator and writes the menu through `apply()`. The web never reads the file's content and
// never calls the simulator.
//
// A route handler, not a server action: actions cap the body at 1 MB and the file may be 2 MiB. A
// route is not covered by Server Actions' origin check, so it checks the Origin header itself. The
// body is streamed to disk with a hard cap: a bigger one is refused before it is fully written, and
// the folder goes with it. The folder's name is a fresh `im_` id the server makes, never anything
// from the request.
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  type CatalogueUploadJob,
  type IntegrationId,
  isId,
  MAX_CATALOGUE_UPLOAD_BYTES,
  newId,
  type TenantId,
  type VenueId,
} from '@restro/core'
import { type DbPool, integrations, venues, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'

import { isSameOrigin } from '../../server/assets/upload-handler'
import { logError } from '../../server/log'
import { refusedPermission } from '../../server/menu-authority'
import { tillVenueLinks } from '../till-venues'

/** The file name the worker reads in an import's folder. */
export const MENU_JSON_FILE = 'menu.json'

export type CatalogueUploadFailure =
  | 'unauthorized'
  | 'bad_origin'
  | 'not_allowed'
  | 'own_sign_in'
  | 'not_offered'
  | 'not_found'
  | 'empty'
  | 'too_large'
  | 'busy'
  | 'queue_unavailable'
  | 'server_error'

const STATUS: Record<CatalogueUploadFailure, number> = {
  unauthorized: 401,
  bad_origin: 403,
  not_allowed: 403,
  own_sign_in: 403,
  not_offered: 403,
  not_found: 404,
  empty: 400,
  too_large: 413,
  busy: 409,
  queue_unavailable: 503,
  server_error: 500,
}

/** The answer that says why nothing was taken. */
export function uploadFailure(code: CatalogueUploadFailure): Response {
  return Response.json({ error: code }, { status: STATUS[code] })
}

export interface CatalogueUploadDependencies {
  /** The signed-in person: their organisation and their account; null when nobody is signed in. */
  readonly signedIn: () => Promise<{ readonly tenantId: string; readonly userId: string } | null>
  /** Whether this sign-in is Restro's team (a grant that is not revoked). */
  readonly operator: (who: {
    readonly tenantId: string
    readonly userId: string
  }) => Promise<boolean>
  /** Whether this deployment is not production (`simOffered`). */
  readonly offered: () => boolean
  /** Whether this sign-in is a shared device: an upload needs the person's own. */
  readonly sharedDevice: (tenantId: string) => Promise<boolean>
  /** `CATALOGUE_IMPORT_DIR`; undefined where this deployment takes no upload. */
  readonly importDir: string | undefined
  /** Whether the instance is a simulated POS that is not removed and serves this live venue. */
  readonly target: (tenantId: string, integrationId: string, venueId: string) => Promise<boolean>
  /**
   * Queues the worker's job, in the transaction that asks for the permission again
   * (`requestCatalogueUpload`); null when one for this venue is already queued or running.
   */
  readonly queue: (job: CatalogueUploadJob) => Promise<string | null>
}

/** Writes the body to `path`, or answers false as soon as it passes `limit` (the rest is not read). */
async function streamToFile(request: Request, path: string, limit: number): Promise<number | null> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) return null
  // `wx`: the file is new, never one that is there already.
  const file = await open(path, 'wx', 0o600)
  let total = 0
  try {
    if (!request.body) return 0
    const reader = request.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > limit) {
        await reader.cancel()
        return null
      }
      await file.write(value)
    }
    return total
  } finally {
    await file.close()
  }
}

/** Handles `POST ?integrationId=in_…&venueId=vn_…` with the raw `menu.json` as the body. */
export async function handleCatalogueUpload(
  request: Request,
  deps: CatalogueUploadDependencies,
): Promise<Response> {
  const who = await deps.signedIn()
  if (who === null) return uploadFailure('unauthorized')
  if (!isSameOrigin(request)) return uploadFailure('bad_origin')
  // A shared device is never the team's own sign-in, so it is told that before anything else.
  if (await deps.sharedDevice(who.tenantId)) return uploadFailure('own_sign_in')
  // Never shown to anyone else, and checked here again (and by the worker a third time).
  if (!(await deps.operator(who))) return uploadFailure('not_allowed')
  if (!deps.offered() || deps.importDir === undefined) return uploadFailure('not_offered')

  const params = new URL(request.url).searchParams
  const integrationId = params.get('integrationId') ?? ''
  const venueId = params.get('venueId') ?? ''
  if (!isId('in', integrationId) || !isId('vn', venueId)) return uploadFailure('not_found')
  if (!(await deps.target(who.tenantId, integrationId, venueId))) return uploadFailure('not_found')

  const importId = newId('im')
  const folder = join(deps.importDir, importId)
  let queued = false
  try {
    await mkdir(deps.importDir, { recursive: true })
    await mkdir(folder, { mode: 0o700 })
    const size = await streamToFile(
      request,
      join(folder, MENU_JSON_FILE),
      MAX_CATALOGUE_UPLOAD_BYTES,
    )
    if (size === null) return uploadFailure('too_large')
    if (size === 0) return uploadFailure('empty')
    let jobId: string | null
    try {
      jobId = await deps.queue({
        tenantId: who.tenantId as TenantId,
        integrationId: integrationId as IntegrationId,
        venueId: venueId as VenueId,
        importId,
        userId: who.userId,
      })
    } catch (error) {
      if (refusedPermission(error)) return uploadFailure('not_allowed')
      logError('catalogue_upload_not_queued', error)
      return uploadFailure('queue_unavailable')
    }
    if (jobId === null) return uploadFailure('busy')
    queued = true
    return Response.json({ importId }, { status: 202 })
  } catch (error) {
    logError('catalogue_upload_failed', error)
    return uploadFailure('server_error')
  } finally {
    // A file no job will read is not left behind; a queued job deletes its own folder.
    if (!queued) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The upload's target as the route checks it: an instance of the simulated POS that is not
 * removed, serving a venue of ours that is live (D76). A hand-made venue has no link; a venue on
 * another instance or another system has none to this one.
 */
export async function simUploadTarget(
  pool: DbPool,
  tenantId: string,
  integrationId: string,
  venueId: string,
): Promise<boolean> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ id: integrations.id })
      .from(integrations)
      .innerJoin(tillVenueLinks, eq(tillVenueLinks.integrationId, integrations.id))
      .innerJoin(venues, eq(venues.id, tillVenueLinks.venueId))
      .where(
        and(
          eq(integrations.id, integrationId),
          eq(integrations.kind, 'sim'),
          isNull(integrations.removedAt),
          eq(tillVenueLinks.venueId, venueId),
          isNull(venues.archivedAt),
        ),
      )
      .limit(1),
  )
  return rows.length > 0
}
