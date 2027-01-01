// Storing one uploaded image (brief S2-06b): look at the bytes, put them in the asset store under
// a key built from the tenant and the new asset id, then write the `assets` row through core's
// `createAsset` (rule 1: the row is written in core/apply, not here). Attaching the image to an
// item is a separate change set (the item sheet's `image` field), so an upload that is never
// attached leaves an unused asset, not a half-edited item.
import { createHash } from 'node:crypto'
import { type AssetStore, assetStorageKey, type ImageRefusal, inspectImage } from '@restro/assets'
import { type Actor, type AssetImageType, newId } from '@restro/core'
import { type Authority, askToStorePicture, createAsset } from '@restro/core/apply'
import type { DbPool } from '@restro/db'

/** An upload that was refused; `code` says why (see `ImageRefusal`). */
export class UploadError extends Error {
  override name = 'UploadError'
  readonly code: ImageRefusal

  constructor(code: ImageRefusal) {
    super(`image refused: ${code}`)
    this.code = code
  }
}

/** What a stored upload is. */
export interface StoredImage {
  readonly assetId: string
  readonly contentType: AssetImageType
  readonly width: number
  readonly height: number
  readonly checksum: string
}

/** SHA-256 of the bytes as 64 lower-case hex characters. */
export function checksumOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Checks `bytes` (type by magic bytes, size, dimensions) and that whoever brings them may, then
 * stores them and records the asset. Throws before anything is stored: `UploadError` for a file
 * that is refused, core's refusal for a person who is.
 */
export async function storeImage(input: {
  readonly pool: DbPool
  readonly tenantId: string
  readonly store: AssetStore
  readonly bytes: Uint8Array
  /** Who stores it, as the record names them, and what core asks whether they may. */
  readonly actor: Actor
  readonly authority: Authority<'edit'>
}): Promise<StoredImage> {
  const { pool, tenantId, store, bytes, actor, authority } = input
  const inspected = inspectImage(bytes)
  if (!inspected.ok) throw new UploadError(inspected.reason)

  await askToStorePicture(pool, authority, actor)

  const id = newId('as')
  const checksum = checksumOf(bytes)
  const storageKey = assetStorageKey(tenantId, id, inspected.contentType)
  await store.put(storageKey, bytes, inspected.contentType)
  const asset = await createAsset(pool, authority, {
    actor,
    id,
    origin: 'upload',
    contentType: inspected.contentType,
    checksum,
    width: inspected.width,
    height: inspected.height,
    storageKey,
  })
  return {
    assetId: asset.id,
    contentType: inspected.contentType,
    width: inspected.width,
    height: inspected.height,
    checksum,
  }
}
