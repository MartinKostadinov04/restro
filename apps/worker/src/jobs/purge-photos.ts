// The purge tick's photo step (#830, D83): removes the photos nothing uses any more, one
// organisation at a time. It deletes data nobody can bring back, so everything here leans one way:
// when it is not sure, the photo stays.
//
// What is a use. No list of columns is kept, because a list goes stale the day somebody adds a
// column. A photo is in use when its id stands anywhere in a row of the database: every table of
// the schema is read from Postgres's own catalogue and searched as text, except the few
// `TABLES_WITHOUT_PHOTOS` names, each with its reason. So a new table, column or JSON field that
// names a photo counts from its first row. Hidden and removed items, both sides of the change log
// (its rows live `CHANGE_LOG_DAYS`, which is what Undo can reach), stored menu versions, designs,
// saved Styles, fills and orders are all rows, and need no rule of their own.
//
// A table neither the purge role nor the app role can read, or that would answer with silence,
// throws: the step then removes nothing for that organisation.
//
// The order of one photo's end:
//   1. A first search without a lock, which on most nights leaves nothing to do.
//   2. One transaction on the purge role, holding the organisation's document lock (`apply()`
//      takes the same one, so no change can put a photo on an item meanwhile): the search again,
//      then the row, then a `purge_log` row that says which files the photo had.
//   3. After the commit the files, the published sizes first and the original last, and a second
//      `purge_log` row that says they are gone.
// A run killed after 2, or a store that refuses, leaves the first `purge_log` row without its
// second: the next night finds it and finishes. While a file cannot be deleted no further row
// goes, so a broken store costs one night's photos at most.
//
// The two races of a photo that is stored already and about to be used again (the till's fetch by
// checksum, a picture picked in the web app) are closed by `claimStoredAssets` in core: it renews
// `updated_at`, and the delete below asks for an old one again on the locked row.
import { type AssetStore, assetStorageKey, type PublishStore, variantPath } from '@restro/assets'
import {
  ASSET_IMAGE_EXTENSIONS,
  type AssetId,
  type AssetImageType,
  cutoff,
  isId,
  PHOTO_GRACE_DAYS,
  parseAssetVariants,
} from '@restro/core'
import { lockTenantDocument } from '@restro/core/apply'
import { assets, type DbPool, purgeLog, withTenant } from '@restro/db'
import { type PurgeTx, withTenantPurge } from '@restro/db/purge'
import { and, asc, eq, isNotNull, lt, type SQL, sql } from 'drizzle-orm'

/** What the step needs: the two roles' pools, and the delete of the two stores. */
export interface PhotoPurgeDeps {
  readonly purgePool: DbPool
  readonly pool: DbPool
  /** The originals. */
  readonly assetStore: Pick<AssetStore, 'delete'>
  /** The published sizes. */
  readonly publishStore: Pick<PublishStore, 'delete'>
  /** Told how long the document lock was held, because every save of the organisation waits for it. */
  readonly log?: { readonly info: (fields: object, message: string) => void }
}

export interface PhotoPurgeResult {
  /** Photos whose row went in this run. */
  readonly removed: number
  /** Photos whose files all went in this run, an earlier night's leftovers included. */
  readonly filesRemoved: number
  /** Photos whose files are still there, with why: the next night tries them again. */
  readonly failures: readonly { readonly photoId: string; readonly error: unknown }[]
}

/**
 * The tables not searched, and why each cannot hold a use. Everything else in the schema is
 * searched, a table added tomorrow included. A line here is a claim that no row of the table can
 * ever name a photo; `tests/purge-photos.test.ts` holds each one to having no column for a picture.
 */
export const TABLES_WITHOUT_PHOTOS: Readonly<Record<string, string>> = {
  assets: 'the photos themselves: a photo does not use itself',
  purge_log: 'what was erased already, this step’s own records among it',
  worker_heartbeats: 'when each worker process was last alive',
  organization_slug_history: 'old address names of an organisation',
  tombstones: 'codes that may never be issued again, by their hash',
  operators: 'who may use the operator screens',
  provider_notices: 'what a payment provider sent; it knows no photo of ours',
  songs: 'the music catalogue, whose cover addresses are the provider’s',
  music_searches: 'counts of searches per day',
  auth_session: 'sign-in sessions',
  auth_account: 'sign-in methods',
  auth_passkey: 'sign-in keys of phones',
  auth_verification: 'sign-in codes',
  auth_member: 'which user belongs to which organisation',
  auth_invitation: 'invitations to an organisation',
}

/** The tables most photos are named in, searched first so the rest are seldom read at all. */
const LIKELIEST_FIRST = ['field_values', 'events', 'snapshots']

/** The transaction calls the search needs; the purge role's and the app role's both have them. */
type Reads = Pick<PurgeTx, 'execute'>

const textArray = (values: readonly string[]): SQL => sql`${sql.param([...values])}::text[]`

/** The tables to search and which role can. Throws for one that would answer with silence. */
async function tablesToSearch(tx: Reads): Promise<{ name: string; readable: boolean }[]> {
  const { rows } = await tx.execute<{ name: string; readable: boolean; silent: boolean }>(sql`
    select c.relname as name,
           has_table_privilege(c.oid, 'SELECT') as readable,
           c.relrowsecurity and not exists (
             select 1 from pg_policy p
              where p.polrelid = c.oid and p.polcmd in ('r', '*') and 0 = any(p.polroles)
           ) as silent
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'restro' and c.relkind in ('r', 'p')`)
  const tables = rows.filter((row) => !Object.hasOwn(TABLES_WITHOUT_PHOTOS, row.name))
  for (const name of LIKELIEST_FIRST) {
    if (!tables.some((table) => table.name === name)) {
      throw new Error(`the photo cleanup does not see the table ${name}: every photo is kept`)
    }
  }
  const silent = tables.find((table) => table.silent)
  if (silent !== undefined) {
    // Row-level security with no policy answers "no rows", which would read as "not used".
    throw new Error(`no policy lets ${silent.name} be read: every photo is kept`)
  }
  const rank = (name: string) => {
    const at = LIKELIEST_FIRST.indexOf(name)
    return at === -1 ? LIKELIEST_FIRST.length : at
  }
  return tables.sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : 1))
}

/** Which of `ids` stand somewhere in a row of `table`, as far as `tx`'s scope reaches. */
async function namedIn(tx: Reads, table: string, ids: readonly string[]): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    select distinct found.parts[1] as id
      from restro.${sql.identifier(table)} as searched
     cross join lateral regexp_matches(searched::text, 'as_[0-9A-Za-z]{22}', 'g') as found(parts)
     where found.parts[1] = any(${textArray(ids)})`)
  return rows.map((row) => row.id)
}

/** The ids of `ids` nothing in the organisation names. Any table it cannot read throws. */
async function unused(
  tx: PurgeTx,
  pool: DbPool,
  tenantId: string,
  ids: readonly string[],
): Promise<string[]> {
  const left = new Set(ids)
  for (const { name, readable } of await tablesToSearch(tx)) {
    if (left.size === 0) break
    // The purge role holds rights only on what a purge erases (D83). The few tables it cannot
    // read (saved Styles among them) are read as the app role, in the same tenant scope.
    const named = readable
      ? await namedIn(tx, name, [...left])
      : await withTenant(pool, tenantId, (reader) => namedIn(reader, name, [...left]))
    for (const id of named) left.delete(id)
  }
  return ids.filter((id) => left.has(id))
}

/**
 * A photo old enough to be looked at: stored, its sizes made, and neither uploaded, processed nor
 * claimed since `before`. An upload still in progress has no sizes yet, and stays.
 */
const oldEnough = (before: Date): SQL | undefined =>
  and(
    eq(assets.status, 'stored'),
    isNotNull(assets.variants),
    lt(assets.createdAt, before),
    lt(assets.updatedAt, before),
  )

/** A photo's files as `purge_log` counts them: `original_jpg`, and `w640` for each size. */
type PhotoFiles = Readonly<Record<string, number>>

/** The files of a photo's row, or null when the row does not say for certain which they are. */
function filesOf(row: typeof assets.$inferSelect): PhotoFiles | null {
  const variants = parseAssetVariants(row.variants)
  const type = (Object.keys(ASSET_IMAGE_EXTENSIONS) as AssetImageType[]).find(
    (known) => known === row.contentType,
  )
  if (variants === null || type === undefined || !isId('as', row.id)) return null
  if (row.storageKey !== assetStorageKey(row.tenantId, row.id, type)) return null
  return {
    [`original_${ASSET_IMAGE_EXTENSIONS[type]}`]: 1,
    ...Object.fromEntries(Object.values(variants).map((width) => [`w${width}`, 1])),
  }
}

/** Deletes a photo's files, the original last. Each delete is a no-op for a file already gone. */
async function deleteFiles(
  deps: PhotoPurgeDeps,
  tenantId: string,
  photoId: AssetId,
  files: PhotoFiles,
): Promise<number> {
  const widths = Object.keys(files).flatMap((name) => {
    const width = /^w([1-9][0-9]*)$/.exec(name)?.[1]
    return width === undefined ? [] : [Number(width)]
  })
  const originals = (Object.entries(ASSET_IMAGE_EXTENSIONS) as [AssetImageType, string][])
    .filter(([, extension]) => Object.hasOwn(files, `original_${extension}`))
    .map(([type]) => assetStorageKey(tenantId, photoId, type))
  if (originals.length === 0) throw new Error('the purge log does not say which files to delete')
  for (const width of widths) await deps.publishStore.delete(variantPath(photoId, width))
  for (const key of originals) await deps.assetStore.delete(key)
  return widths.length + originals.length
}

/**
 * The photos whose row went and whose files have not: a first `purge_log` row with no second. A
 * photo that has a row again (a database put back from a backup) keeps its files.
 */
async function unfinished(
  deps: PhotoPurgeDeps,
  tenantId: string,
): Promise<{ id: AssetId; files: PhotoFiles }[]> {
  const { rows } = await withTenantPurge(deps.purgePool, tenantId, (tx) =>
    tx.execute<{ id: string; files: PhotoFiles }>(sql`
      select gone.subject_id as id, gone.counts as files
        from restro.purge_log gone
       where gone.tenant_id = ${tenantId}
         and starts_with(gone.subject_id, 'as_')
         and jsonb_exists(gone.counts, 'assets')
         and not exists (select 1 from restro.purge_log done
                          where done.tenant_id = gone.tenant_id
                            and done.subject_id = gone.subject_id
                            and jsonb_exists(done.counts, 'asset_files'))
         and not exists (select 1 from restro.assets back where back.id = gone.subject_id)
       order by gone.seq`),
  )
  return rows.flatMap(({ id, files }) => (isId('as', id) ? [{ id, files }] : []))
}

/**
 * Removes the photos of one organisation that nothing uses, `limit` at most, the oldest first, and
 * finishes the files an earlier run left. A file the store refuses is in `failures`, never thrown;
 * anything else that goes wrong throws, and what is not committed by then is kept.
 */
export async function purgeUnusedPhotos(
  deps: PhotoPurgeDeps,
  input: { readonly tenantId: string; readonly now: Date; readonly limit: number },
): Promise<PhotoPurgeResult> {
  const { tenantId, now, limit } = input
  const failures: { photoId: string; error: unknown }[] = []
  let filesRemoved = 0

  const finish = async (photos: readonly { id: AssetId; files: PhotoFiles }[]) => {
    for (const { id, files } of photos) {
      try {
        const deleted = await deleteFiles(deps, tenantId, id, files)
        await withTenantPurge(deps.purgePool, tenantId, (tx) =>
          tx
            .insert(purgeLog)
            .values({ tenantId, kind: 'service', subjectId: id, counts: { asset_files: deleted } }),
        )
        filesRemoved += 1
      } catch (error) {
        failures.push({ photoId: id, error })
      }
    }
  }

  await finish(await unfinished(deps, tenantId))
  if (failures.length > 0 || limit <= 0) return { removed: 0, filesRemoved, failures }

  const before = cutoff(now, PHOTO_GRACE_DAYS)
  const candidates = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    const old = await tx
      .select()
      .from(assets)
      .where(oldEnough(before))
      .orderBy(asc(assets.createdAt), asc(assets.id))
    const known = old.filter((row) => filesOf(row) !== null).map((row) => row.id)
    if (known.length === 0) return []
    return (await unused(tx, deps.pool, tenantId, known)).slice(0, limit)
  })
  if (candidates.length === 0) return { removed: 0, filesRemoved, failures }

  let lockedAt: number | undefined
  let removed = 0
  const gone = await withTenantPurge(deps.purgePool, tenantId, async (tx) => {
    await lockTenantDocument(tx, tenantId)
    lockedAt = performance.now()
    const photos: { id: AssetId; files: PhotoFiles }[] = []
    // One by one in the order of their ids, the order `claimStoredAssets` locks them in.
    for (const id of (await unused(tx, deps.pool, tenantId, candidates)).sort()) {
      const [row] = await tx
        .delete(assets)
        .where(and(eq(assets.id, id), oldEnough(before)))
        .returning()
      if (row === undefined) continue
      const files = filesOf(row)
      if (files === null || !isId('as', row.id)) {
        throw new Error('a photo changed while it was being removed: every photo is kept')
      }
      await tx.insert(purgeLog).values({
        tenantId,
        // The kinds are a check of the table and photos have none; the subject's `as_` id tells
        // these rows from the service step's.
        kind: 'service',
        subjectId: row.id,
        counts: { assets: 1, ...files },
      })
      photos.push({ id: row.id, files })
    }
    return photos
  })
    .then((photos) => {
      removed = photos.length
      return photos
    })
    .finally(() => {
      // The lock ends with the transaction, so this is after the commit or the rollback. Durations
      // and counts only: no organisation and no photo.
      if (lockedAt === undefined) return
      deps.log?.info(
        {
          lockHeldMs: Math.round(performance.now() - lockedAt),
          searched: candidates.length,
          removed,
        },
        'purge: the photo cleanup held the document lock',
      )
    })
  await finish(gone)
  return { removed: gone.length, filesRemoved, failures }
}
