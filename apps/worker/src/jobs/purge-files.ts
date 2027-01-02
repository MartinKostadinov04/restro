// The files of what the purge erased (#1546, D83), so that none is left behind wherever a run
// stops. The rows are the only place that says which files a venue, a menu, a version or a table
// has, and the publish store cannot list them, so once the rows are gone nobody could tell. So:
//
//   1. The transaction that erases the rows writes the paths into its own `purge_log` row, next
//      to the rows it counts, as the photo step does (./purge-photos.ts). A path is made of our
//      ids, the public code and the codes' hashes; the codes are tombstoned with the rows. A code
//      still stored in plain is never written down: its file goes before the rows (./purge.ts).
//   2. After the commit the files go, for a venue the organisation's index is written again, and a
//      second `purge_log` row names the first one as done.
//
// A run killed after 1, or a store that refuses, leaves the first row without its second. The next
// run finds it and finishes: the nightly tick for its organisations, and a repeated "Delete
// permanently" for its venue. Deleting a file that is gone already changes nothing.
import type { PublishStore } from '@restro/assets'
import { type DbPool, purgeLog } from '@restro/db'
import { type PurgeTx, withTenantPurge } from '@restro/db/purge'
import { sql } from 'drizzle-orm'

import { writeOrganizationIndex } from '../publish/organization-index'

export interface PurgeFilesDeps {
  readonly purgePool: DbPool
  readonly pool: DbPool
  readonly store: PublishStore
}

type PurgeKind = 'venue' | 'menu' | 'instance' | 'versions' | 'tables' | 'service'

/** The files one purge has to remove, as its `purge_log` row names them. */
export interface FilesToGo {
  readonly seq: number
  readonly kind: PurgeKind
  readonly subjectId: string
  readonly files: readonly string[]
}

/** The rows of a purge are gone and its files are not, or not all: the next run finishes them. */
export class FilesLeftError extends Error {
  override name = 'FilesLeftError'
  constructor({ kind, subjectId }: Pick<FilesToGo, 'kind' | 'subjectId'>, cause: unknown) {
    super(`files of ${subjectId} (${kind}) may be still stored`, { cause })
  }
}

/** Writes what a purge erased, and the paths of the files that go once it is committed. */
export async function logPurge(
  tx: PurgeTx,
  tenantId: string,
  kind: PurgeKind,
  subjectId: string,
  counts: Readonly<Record<string, number>>,
  files: readonly string[] = [],
): Promise<FilesToGo> {
  const [row] = await tx
    .insert(purgeLog)
    .values({
      tenantId,
      kind,
      subjectId,
      counts: { ...counts, ...Object.fromEntries(files.map((file) => [file, 1])) },
    })
    .returning({ seq: purgeLog.seq })
  if (row === undefined) throw new Error('the purge log took no row')
  return { seq: row.seq, kind, subjectId, files }
}

/** Removes the files of a committed purge and says so; `FilesLeftError` when it cannot. */
export async function removeFiles(
  deps: PurgeFilesDeps,
  tenantId: string,
  list: FilesToGo,
): Promise<number> {
  const { seq, kind, subjectId, files } = list
  if (files.length === 0) return 0
  try {
    for (const file of files) await deps.store.delete(file)
    if (kind === 'venue') {
      await writeOrganizationIndex({ pool: deps.pool, store: deps.store }, tenantId)
    }
    await withTenantPurge(deps.purgePool, tenantId, (tx) =>
      logPurge(tx, tenantId, kind, subjectId, { files_removed: files.length, files_of: seq }),
    )
  } catch (error) {
    throw new FilesLeftError(list, error)
  }
  return files.length
}

/**
 * Finishes the files earlier runs left in one organisation, or of one subject in it: a `purge_log`
 * row that names files and that no later row names as done. A venue or a menu that has a row again
 * (a database put back from a backup) keeps its files. What the store refuses is in `failures`.
 */
export async function finishFiles(
  deps: PurgeFilesDeps,
  tenantId: string,
  subjectId?: string,
): Promise<{ readonly removed: number; readonly failures: readonly FilesLeftError[] }> {
  const { rows } = await withTenantPurge(deps.purgePool, tenantId, (tx) =>
    tx.execute<{ seq: string; kind: PurgeKind; subjectId: string; files: string[] }>(sql`
      select gone.seq, gone.kind, gone.subject_id as "subjectId", named.files
        from restro.purge_log gone
       cross join lateral (select array_agg(name) as files
                             from jsonb_object_keys(gone.counts) as name
                            where strpos(name, '/') > 0) as named
       where gone.tenant_id = ${tenantId}
         and named.files is not null
         and ${subjectId === undefined ? sql`true` : sql`gone.subject_id = ${subjectId}`}
         and not exists (select 1 from restro.purge_log done
                          where done.tenant_id = gone.tenant_id
                            and done.subject_id = gone.subject_id
                            and (done.counts ->> 'files_of')::bigint = gone.seq)
         and not (gone.kind = 'venue' and exists (
               select 1 from restro.venues back where back.id = gone.subject_id))
         and not (gone.kind = 'menu' and exists (
               select 1 from restro.menus back where back.id = gone.subject_id))
       order by gone.seq`),
  )
  let removed = 0
  const failures: FilesLeftError[] = []
  for (const row of rows) {
    try {
      removed += await removeFiles(deps, tenantId, { ...row, seq: Number(row.seq) })
    } catch (error) {
      if (!(error instanceof FilesLeftError)) throw error
      failures.push(error)
    }
  }
  return { removed, failures }
}
