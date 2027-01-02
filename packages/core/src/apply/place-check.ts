// The checks of the writers that always need the same permission (the permissions plan, §4): tables,
// areas, codes, menu routes, the floor, the menu list, tags, languages, stored pictures, publishing,
// venues with their modules and settings, the organisation itself, and the connections to a POS with
// their job runs and what a sync stores.
// Each runs inside the write's own transaction, with the venue of the row the writer loaded and
// locked, before its first write. A failed one throws, so the transaction ends with nothing written;
// a refusal is never a quiet success.
//
// The person's reader takes no lock on the staff rows, as in `check.ts`: a write that began a moment
// before somebody lost a right may still finish, and their next one is refused.

import { venues } from '@restro/db'
import type { WriteTx } from '@restro/db/write'
import { eq } from 'drizzle-orm'
import {
  type ActionName,
  type AnyOf,
  type Authority,
  type Can,
  type JobPurpose,
  type KeyOfAction,
  type OrgKey,
  type Purpose,
  proves,
  type RestroKey,
  type Signed,
  type SystemReason,
  type VenueKey,
  type Where,
} from '../access'
import { type Actor, ActorSchema } from '../change-set'
import { ApplyError } from './apply'
import { PICTURE_KEYS } from './needs'

const notAllowed = (why: string) => new ApplyError('not_allowed', `not allowed: ${why}`)

/** Asks the one permission a write needs, at the venue of the row it loaded. */
export async function requireAt<K extends VenueKey | RestroKey>(
  tx: WriteTx,
  authority: Authority<'edit'>,
  key: K,
  venueId: string,
): Promise<Can<K>> {
  const can = await authority.can(tx, key, { venueId } as Where<K>)
  if (can === null) throw notAllowed(`it needs ${key}`)
  return can
}

/** Who a decision under this authority is recorded as; refused for one that records nobody. */
export function recordedAs({ author }: Authority): Actor {
  const actor = ActorSchema.safeParse(author)
  if (!actor.success) throw notAllowed('it records nobody')
  return actor.data
}

/**
 * Asks a permission of the whole organisation. The rows a transaction sees are the authority's own
 * organisation's, so a venue of another one was never loaded.
 */
export async function requireInOrganization(
  tx: WriteTx,
  authority: Authority<'edit'>,
  key: OrgKey,
): Promise<void> {
  const where = { venueId: null } as Where<OrgKey>
  if ((await authority.can(tx, key, where)) === null) throw notAllowed(`it needs ${key}`)
}

/** The same for an action whose sign-in level is its own (`access/action-sign-in.ts`). */
export async function requireAction<A extends ActionName>(
  tx: WriteTx,
  authority: Authority<'edit'>,
  action: A,
  where: Where<KeyOfAction<A>>,
): Promise<void> {
  if (!(await authority.mayDo(tx, action, where))) throw notAllowed(`it needs to do ${action}`)
}

/** A proof handed over by a command that has already asked: it must be for this row's venue. */
export function requireProof<K extends VenueKey>(
  can: Can<K>,
  key: K,
  row: { readonly tenantId: string; readonly venueId: string },
): void {
  if (!proves(can, key, row as Parameters<typeof proves<K>>[2])) throw notAllowed(`it needs ${key}`)
}

/**
 * The same, for a writer whose change may touch what several permissions cover: a proof for each of
 * `needs`. A change that touches nothing still shows one of `any`, all this writer may need.
 * One of Restro's own jobs is refused, except for a change that needs only the permission `jobs`
 * gives it here.
 */
export function requireProofs<K extends VenueKey>(
  given: { readonly can: Can<K>; readonly more?: readonly Can<K>[] },
  needs: readonly K[],
  any: readonly K[],
  row: { readonly tenantId: string; readonly venueId: string },
  jobs: { readonly [R in SystemReason]?: K } = {},
): void {
  const proofs = [given.can, ...(given.more ?? [])]
  const shown = (key: K) =>
    proofs.some((can) => proves(can, key, row as Parameters<typeof proves<K>>[2]))
  const unshown = needs.length === 0 && !any.some(shown) ? any : needs.filter((key) => !shown(key))
  if (unshown.length > 0) throw notAllowed(`it needs ${unshown.join(', ')}`)
  for (const { who, key } of proofs) {
    if (who.kind !== 'system' || who.reason === 'seed') continue
    const opens = jobs[who.reason]
    if (key !== opens || needs.some((needed) => needed !== opens)) {
      throw notAllowed(`the ${who.reason} job may not`)
    }
  }
}

/**
 * The same, for a writer that works on many rows of one venue and loads none before it writes: the
 * venue's own row says whose it is.
 */
export async function requireProofAt<K extends VenueKey>(
  tx: WriteTx,
  can: Can<K>,
  key: K,
  venueId: string,
): Promise<void> {
  const [venue] = await tx
    .select({ tenantId: venues.tenantId, venueId: venues.id })
    .from(venues)
    .where(eq(venues.id, venueId))
  if (venue === undefined) throw notAllowed(`it needs ${key}`)
  requireProof(can, key, venue)
}

/**
 * The place a read may answer for: the proof's own, never a venue named beside it. A read asks no
 * permission itself; the proof says somebody did, for this key at this venue.
 */
export function placeOf<K extends VenueKey>(
  can: Can<K>,
  key: K,
): { readonly tenantId: string; readonly venueId: string } {
  const { tenantId, venueId } = can
  requireProof(can, key, { tenantId, venueId: venueId ?? '' })
  return { tenantId, venueId: venueId ?? '' }
}

/** The same for a proof of the whole organisation: which organisation the read may answer for. */
export function organizationOf<K extends OrgKey>(can: Can<K>, key: K): string {
  const where = { tenantId: can.tenantId, venueId: null }
  if (!proves(can, key, where as Parameters<typeof proves<K>>[2]))
    throw notAllowed(`it needs ${key}`)
  return can.tenantId
}

/** A writer only one of Restro's own jobs may use. */
export function requireJob<P extends JobPurpose>(
  authority: Authority<P>,
  purpose: P,
  venueId: string | null,
): void {
  if (!authority.isJob(purpose, venueId)) throw notAllowed(`only the ${purpose} job may`)
}

/**
 * Who may pause or resume automatic publishing: whoever holds its permission here. The job that
 * publishes what a person asked for may resume it too, and nothing else: their publish was asked
 * about at the tap, and it ends the pause.
 */
export async function requireAutoPublishing(
  tx: WriteTx,
  authority: Authority<'edit' | 'publish'>,
  venueId: string,
  paused: boolean,
): Promise<void> {
  if (!paused && authority.isJob('publish', venueId)) return
  // Null for the job too: only a person's authority answers for a permission.
  if ((await authority.can(tx, 'publish.auto', { venueId })) === null) {
    throw notAllowed('it needs publish.auto')
  }
}

/** What Restro itself writes because of what the POS sent: the sync signs it as this author. */
const AS_RESTRO = { source: 'manual', actor: 'system' } as const

/** One job's own signature. Another job's is no proof here, whatever else it may write. */
function isJobs(signed: Signed | null, reason: SystemReason): boolean {
  const who = signed?.who
  return who?.kind === 'system' && (who.reason === reason || who.reason === 'seed')
}

/** Asks that a job whose purpose is `edit` signs, and that it is one of `reasons`. */
async function requireEditJob(
  tx: WriteTx,
  authority: Authority<Purpose>,
  reasons: readonly SystemReason[],
): Promise<void> {
  const stated = { tenantId: authority.tenantId, ...AS_RESTRO }
  const signed = await authority.check(tx, stated, [])
  if (!reasons.some((reason) => isJobs(signed, reason))) {
    throw notAllowed(`only these jobs may: ${reasons.join(', ')}`)
  }
}

/** The writer of the records a menu read from a POS cites: the sync's, and the catalogue upload's. */
export async function requireSourceJob(tx: WriteTx, authority: Authority<'edit'>): Promise<void> {
  await requireEditJob(tx, authority, ['sync', 'catalogue_upload'])
}

/** What only the catalogue upload writes: which test catalogue a connection serves. */
export async function requireUpload(tx: WriteTx, authority: Authority<'edit'>): Promise<void> {
  await requireEditJob(tx, authority, ['catalogue_upload'])
}

/** The purposes a job run is opened and closed with. */
export type RunPurpose = 'edit' | 'floor' | 'publish' | 'purge'

/**
 * The kinds of run that belong to one job. Every other kind is the sync's: its names are a
 * connector's own. `null` is a run of a person's (`enrichment-runs.ts`), which no job opens here.
 */
const RUNS_OF: Readonly<Record<string, 'catalogue_upload' | 'floor' | 'publish' | 'purge' | null>> =
  {
    catalogue_upload: 'catalogue_upload',
    floor_read: 'floor',
    publish_menu: 'publish',
    publish_files: 'publish',
    purge_venue: 'purge',
    purge_tick: 'purge',
    enrichment: null,
  }

/**
 * Asks that the run belongs to the job that writes it, at the venue the run is for. The venue is not
 * looked up: a purge that is tried again names one that is gone.
 */
export async function requireRunOf(
  tx: WriteTx,
  authority: Authority<RunPurpose>,
  kind: string,
  venueId: string | null,
): Promise<void> {
  const reason = Object.hasOwn(RUNS_OF, kind) ? RUNS_OF[kind] : 'sync'
  if (reason === null || reason === undefined) throw notAllowed(`no job opens a run of ${kind}`)
  if (authority.venueId !== null && authority.venueId !== venueId) {
    throw notAllowed('the run is for another venue')
  }
  if (reason === 'sync' || reason === 'catalogue_upload') {
    return requireEditJob(tx, authority, [reason])
  }
  if (!authority.isJob(reason, venueId)) throw notAllowed(`only the job ${reason} may`)
}

/** A writer only the sync may use, for something that is no menu change. */
export async function requireSync(tx: WriteTx, authority: Authority<'edit'>): Promise<void> {
  const stated = { tenantId: authority.tenantId, ...AS_RESTRO }
  if (!isJobs(await authority.check(tx, stated, []), 'sync')) throw notAllowed('only the sync may')
}

/**
 * Asks what giving a venue its first menu needs: whoever may add a venue, or the catalogue upload,
 * which fills that menu.
 */
export async function requireFirstMenu(tx: WriteTx, authority: Authority<'edit'>): Promise<void> {
  if (!authority.isSystem) return requireInOrganization(tx, authority, 'venues.create')
  const stated = { tenantId: authority.tenantId, ...AS_RESTRO }
  if (!isJobs(await authority.check(tx, stated, []), 'catalogue_upload')) {
    throw notAllowed('only the catalogue upload may')
  }
}

/** The writer of a new organisation: the sign-up alone, which holds no permission there yet. */
export function requireSignUp(authority: Authority<'sign_up'>): void {
  if (authority.purpose !== 'sign_up') throw notAllowed('only the sign-up may')
}

/** The permissions whose work puts a picture somewhere. */
/**
 * Asks for a permission that uses pictures. A picture belongs to the organisation and to no venue,
 * so one of them at any venue is enough; an authority for one venue answers for that venue only.
 * Filling in from a file has its own permission. The sync stores the pictures from the POS.
 */
export async function requirePictures(
  tx: WriteTx,
  authority: Authority<'edit' | 'fill'>,
  actor: Actor,
): Promise<void> {
  const stated = { tenantId: authority.tenantId, source: AS_RESTRO.source, actor }
  if (authority.isSystem) {
    if (!isJobs(await authority.check(tx, stated, []), 'sync')) {
      throw notAllowed('only the sync may')
    }
    return
  }
  const venueIds =
    authority.venueId === null
      ? (await tx.select({ id: venues.id }).from(venues)).map(({ id }) => id)
      : [authority.venueId]
  const keys = authority.purpose === 'fill' ? (['menu.fill_from_file'] as const) : PICTURE_KEYS
  const anyOf: AnyOf = venueIds.flatMap((venueId) => keys.map((key) => ({ key, venueId })))
  if ((await authority.check(tx, stated, [anyOf])) === null) {
    throw notAllowed('it needs a permission that uses pictures')
  }
}
