// Photo variants (brief S3-01b, job `asset-variants`): small webp copies of a stored photo for
// phones, put in the publish store at `a/<as_ id>/w<width>.webp`, and recorded in
// `assets.variants` so that the next publish names them in its snapshot.
//
// The widths are 320, 640 and 1280, never wider than the original and with the aspect ratio kept
// (`planAssetVariants` in core decides). Metadata (EXIF with its GPS position, colour profiles) is
// not copied: sharp drops it unless asked to keep it, and the orientation is applied to the pixels
// first so a phone photo does not turn sideways without it. The original stays in the private
// asset store and is never put in the publish store.
//
// The size the photo is shown at is recorded with them. New photos are stored with it already
// (`inspectImage`); this corrects the ones stored before #835, whose row holds the file's own sides.
import { type AssetStore, type PublishStore, publishPutOptions, variantPath } from '@restro/assets'
import {
  type AssetId,
  type AssetVariantWidths,
  MAX_IMAGE_PIXELS,
  parseAssetVariants,
  planAssetVariants,
} from '@restro/core'
import { setAssetVariants } from '@restro/core/apply'
import { systemAuthority } from '@restro/core/system-authority'
import { assets, type DbPool, withTenant } from '@restro/db'
import { and, asc, eq, gt, isNull, type SQL } from 'drizzle-orm'
import sharp from 'sharp'

/** The quality of the webp copies: small files, no visible loss on a phone. */
const WEBP_QUALITY = 80

export interface VariantsDeps {
  readonly pool: DbPool
  /** Where the originals are (private). */
  readonly assets: Pick<AssetStore, 'get'>
  /** Where the variants go (public). */
  readonly store: PublishStore
}

export type VariantsResult =
  | { readonly status: 'made'; readonly variants: AssetVariantWidths; readonly files: number[] }
  | { readonly status: 'already' }
  | {
      readonly status: 'skipped'
      readonly reason: 'unknown_asset' | 'not_stored' | 'unreadable'
    }

/** The original of an asset is not in the asset store (yet: the upload may still be landing). */
export class MissingOriginalError extends Error {
  override name = 'MissingOriginalError'
  constructor() {
    super('the original of an asset is not in the asset store')
  }
}

function openInput(original: Uint8Array) {
  // limitInputPixels repeats the upload limit: a decompression bomb is refused, not decoded.
  return sharp(Buffer.from(original), { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error' })
}

/** One webp copy `width` pixels wide (or the original's width when that is smaller). */
export async function renderVariant(original: Uint8Array, width: number): Promise<Uint8Array> {
  return openInput(original)
    .rotate()
    .resize({ width, withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer()
}

/** The size of the picture as it is shown, with its EXIF orientation applied. */
async function shownSize(original: Uint8Array): Promise<{ width: number; height: number }> {
  const { width, height } = (await openInput(original).metadata()).autoOrient
  return { width, height }
}

/**
 * Makes and records the variants of one asset. Idempotent: an asset that has them is left alone
 * (`already`), unless `force` asks for them again (the publish folder was wiped); then the same
 * files are written over the old ones. A missing original throws, so the queue retries (the upload
 * may still be landing); an unreadable one is `skipped` (retrying will not make it a picture).
 */
export async function runAssetVariants(
  deps: VariantsDeps,
  job: { readonly tenantId: string; readonly assetId: string },
  options: { readonly force?: boolean } = {},
): Promise<VariantsResult> {
  const [asset] = await withTenant(deps.pool, job.tenantId, (tx) =>
    tx.select().from(assets).where(eq(assets.id, job.assetId)),
  )
  if (asset === undefined) return { status: 'skipped', reason: 'unknown_asset' }
  if (asset.status !== 'stored' || asset.storageKey === null) {
    return { status: 'skipped', reason: 'not_stored' }
  }
  if (!options.force && parseAssetVariants(asset.variants) !== null) return { status: 'already' }

  const original = await deps.assets.get(asset.storageKey)
  if (original === null) throw new MissingOriginalError()
  let shown: { width: number; height: number }
  try {
    shown = await shownSize(original)
  } catch {
    return { status: 'skipped', reason: 'unreadable' }
  }

  const plan = planAssetVariants(shown.width)
  for (const fileWidth of plan.files) {
    const bytes = await renderVariant(original, fileWidth)
    const file = variantPath(asset.id as AssetId, fileWidth)
    await deps.store.put(file, bytes, publishPutOptions(file))
  }
  // Recorded only after every file is in place: a snapshot names these files.
  const recorded = await setAssetVariants(
    deps.pool,
    systemAuthority({ tenantId: job.tenantId, reason: 'upkeep' }),
    asset.id,
    plan.variants,
    shown,
  )
  if (!recorded) {
    // The nightly cleanup removed the photo meanwhile (#830): leave no public file behind.
    for (const fileWidth of plan.files) {
      await deps.store.delete(variantPath(asset.id as AssetId, fileWidth))
    }
    return { status: 'skipped', reason: 'unknown_asset' }
  }
  return { status: 'made', variants: plan.variants, files: [...plan.files] }
}

/** One page of an organisation's stored assets, in the order of their ids. */
export interface AssetPage {
  readonly limit?: number
  /** Only the assets after this one. */
  readonly afterId?: string
}

/** The stored assets of one tenant that have no variants yet. */
export function assetsWithoutVariants(
  pool: DbPool,
  tenantId: string,
  page: AssetPage = {},
): Promise<string[]> {
  return storedAssets(pool, tenantId, page, isNull(assets.variants))
}

/** All stored assets of one tenant, or those that match `only`. */
export async function storedAssets(
  pool: DbPool,
  tenantId: string,
  page: AssetPage = {},
  only?: SQL,
): Promise<string[]> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ id: assets.id })
      .from(assets)
      .where(
        and(
          eq(assets.status, 'stored'),
          only,
          page.afterId === undefined ? undefined : gt(assets.id, page.afterId),
        ),
      )
      .orderBy(asc(assets.id))
      .limit(page.limit ?? 200),
  )
  return rows.map((row) => row.id)
}
