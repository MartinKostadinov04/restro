// The backfill of photo variants (brief S3-01b): photos stored before variants existed, or
// whose `asset-variants` job never finished, get theirs. It runs in-process, one photo at a time
// (a worker is not needed), and finds only the stored assets with no recorded variants, so it is
// safe to run again: a second run finds nothing to do. Run it with
// `pnpm --filter @restro/worker variants:backfill`.
//
// With `--force` (#835) it makes the variants of EVERY stored photo again, also where the row says
// they exist: for a publish folder that was wiped, and to correct the size of photos stored before
// their EXIF orientation counted. It writes the same files to the same addresses, so it too is safe
// to repeat. It publishes nothing: a corrected size reaches guests with the menu's next publish.
import { parseArgs } from 'node:util'

import { authOrganization, type DbPool, withSystem } from '@restro/db'

import type { Logger } from '../logger'
import {
  assetsWithoutVariants,
  MissingOriginalError,
  runAssetVariants,
  storedAssets,
  type VariantsDeps,
  type VariantsResult,
} from '../publish/variants'

export interface BackfillOptions {
  /** Every stored photo, not only those without recorded variants. */
  readonly force: boolean
}

/** The options of the command; throws for an argument it does not know. */
export function backfillOptions(args: readonly string[]): BackfillOptions {
  const { values } = parseArgs({
    args: [...args],
    options: { force: { type: 'boolean', default: false } },
  })
  return { force: values.force }
}

/** A photo whose variants were not made, by its id alone, and why. */
export interface NotMade {
  readonly assetId: string
  readonly reason:
    | Extract<VariantsResult, { status: 'skipped' }>['reason']
    | 'missing_original'
    /** Anything else; the warning logged for this photo carries the error. */
    | 'error'
}

export interface BackfillSummary {
  /** The assets the run looked at: those without variants, or with `force` all stored ones. */
  readonly found: number
  readonly made: number
  readonly skipped: number
  /** Assets whose variants could not be made (the original is missing, an I/O error …). */
  readonly failed: number
  /** The skipped and the failed ones, named. */
  readonly notMade: readonly NotMade[]
}

/** How the command ends: 1 when a photo was not made, so the shell sees it too. */
export function backfillExitCode(summary: BackfillSummary): 0 | 1 {
  return summary.notMade.length > 0 ? 1 : 0
}

/** Assets are read this many at a time per tenant. */
const PAGE = 100

export async function backfillVariants(
  deps: VariantsDeps & { readonly log: Logger; readonly pool: DbPool },
  options: BackfillOptions = { force: false },
): Promise<BackfillSummary> {
  const nextPage = options.force ? storedAssets : assetsWithoutVariants
  const tenants = await withSystem(deps.pool, (tx) =>
    tx.select({ id: authOrganization.id }).from(authOrganization),
  )
  const summary = { found: 0, made: 0, skipped: 0, failed: 0 }
  const notMade: NotMade[] = []
  for (const tenant of tenants) {
    // Walk by id: an asset that cannot be made stays "without variants" and must not be asked for
    // again in the same run.
    let afterId: string | undefined
    for (;;) {
      const ids = await nextPage(deps.pool, tenant.id, {
        limit: PAGE,
        ...(afterId === undefined ? {} : { afterId }),
      })
      if (ids.length === 0) break
      for (const assetId of ids) {
        summary.found += 1
        try {
          const result = await runAssetVariants(deps, { tenantId: tenant.id, assetId }, options)
          if (result.status === 'made') summary.made += 1
          else summary.skipped += 1
          if (result.status === 'skipped') notMade.push({ assetId, reason: result.reason })
        } catch (error) {
          summary.failed += 1
          const missing = error instanceof MissingOriginalError
          notMade.push({ assetId, reason: missing ? 'missing_original' : 'error' })
          deps.log.warn({ err: error, assetId }, 'the variants of a photo could not be made')
        }
      }
      afterId = ids.at(-1)
    }
  }
  return { ...summary, notMade }
}
