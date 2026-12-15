// The paths of the publish store and the rules that go with them, in one place (brief S3-01b and
// S3-03; doc "Files on the CDN"). The publish store holds the files a guest page reads: public by
// design, nothing internal. Only nine shapes exist, and every store and the `/cdn` route accept
// those and nothing else, so a path from a URL can never reach another file, and an original
// photo or a private file has no path to be stored under.
//
//   snap/<sn_ id>.json                 a snapshot; never changes
//   m/<nd_ id>/<vn_ id>/current.json   {snapshot_id, version, hash}: which snapshot is current
//   m/<nd_ id>/<vn_ id>/live.json      the live overlay (sold-out marks)
//   a/<as_ id>/w<width>.webp           a photo variant; never changes
//   o/<organisation slug>.json         the organisation's venues by address name, or a redirect
//                                      from an old organisation name: where `/m/<organisation>/<venue>` starts (D84)
//   v/<venue public code>.json         {venue_id, menu_id, slug, organization}: what the old address `/m/<slug>-<code>` shows (S3-03, D68)
//   t/<code's SHA-256>.json            {venue_public_id, venue_slug, organization_slug, table_label, menu_id}: what a table's QR code means
//   b/<vn_ id>.json                    what the venue's booking page shows (#577): name, switch, hours, closed dates;
//                                      and the venue's own privacy notice address (#1136)
//   q/<vn_ id>.json                    the venue's song queue as the room reads it (#525): tonight's
//                                      requests with the DJ and waiting, with their places
//
// Pure: no I/O.
import {
  type AssetId,
  isId,
  isOrganizationSlug,
  isPublicId,
  type NodeId,
  type SnapshotId,
  TABLE_TOKEN_PATTERN,
  type VenueId,
} from '@restro/core'

/** The kinds of file the publish store holds. */
export type PublishPathKind =
  | 'snapshot'
  | 'current'
  | 'live'
  | 'variant'
  | 'organization_index'
  | 'venue_index'
  | 'table_token'
  | 'booking'
  | 'song_queue'

/** What a publish-store path says. */
export type ParsedPublishPath =
  | { readonly kind: 'snapshot'; readonly snapshotId: SnapshotId }
  | { readonly kind: 'current'; readonly menuId: NodeId; readonly venueId: VenueId }
  | { readonly kind: 'live'; readonly menuId: NodeId; readonly venueId: VenueId }
  | { readonly kind: 'variant'; readonly assetId: AssetId; readonly width: number }
  | { readonly kind: 'organization_index'; readonly slug: string }
  | { readonly kind: 'venue_index'; readonly publicId: string }
  | { readonly kind: 'table_token'; readonly token: string }
  | { readonly kind: 'booking'; readonly venueId: VenueId }
  | { readonly kind: 'song_queue'; readonly venueId: VenueId }

/** Thrown for a path that is not one of the shapes. */
export class InvalidPublishPathError extends Error {
  override name = 'InvalidPublishPathError'
  constructor(path: string) {
    super(`not a publish-store path: ${JSON.stringify(path.slice(0, 80))}`)
  }
}

const MAX_PATH_LENGTH = 200

/** Reads a path; null for anything that is not one of the shapes. */
export function parsePublishPath(path: string): ParsedPublishPath | null {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH_LENGTH) return null
  const parts = path.split('/')
  if (parts.length === 2 && parts[0] === 'snap') {
    const match = /^(sn_[0-9A-Za-z]+)\.json$/.exec(parts[1] ?? '')
    if (match && isId('sn', match[1])) return { kind: 'snapshot', snapshotId: match[1] }
    return null
  }
  if (parts.length === 2 && parts[0] === 'v') {
    // The older `v/<slug>.json` files (test data) are no path of ours any more: a slug is not a
    // public code, so they cannot be read, written or served.
    const publicId = /^(.+)\.json$/.exec(parts[1] ?? '')?.[1]
    if (isPublicId(publicId)) return { kind: 'venue_index', publicId }
    return null
  }
  if (parts.length === 2 && parts[0] === 'o') {
    const slug = /^(.+)\.json$/.exec(parts[1] ?? '')?.[1]
    if (isOrganizationSlug(slug)) return { kind: 'organization_index', slug }
    return null
  }
  if (parts.length === 2 && parts[0] === 't') {
    const token = /^(.+)\.json$/.exec(parts[1] ?? '')?.[1]
    if (token !== undefined && TABLE_TOKEN_PATTERN.test(token))
      return { kind: 'table_token', token }
    return null
  }
  if (parts.length === 2 && parts[0] === 'b') {
    const venueId = /^(vn_[0-9A-Za-z]+)\.json$/.exec(parts[1] ?? '')?.[1]
    if (isId('vn', venueId)) return { kind: 'booking', venueId }
    return null
  }
  if (parts.length === 2 && parts[0] === 'q') {
    const venueId = /^(vn_[0-9A-Za-z]+)\.json$/.exec(parts[1] ?? '')?.[1]
    if (isId('vn', venueId)) return { kind: 'song_queue', venueId }
    return null
  }
  if (parts.length === 4 && parts[0] === 'm') {
    const [, menuId, venueId, file] = parts
    if (!isId('nd', menuId) || !isId('vn', venueId)) return null
    if (file === 'current.json') return { kind: 'current', menuId, venueId }
    if (file === 'live.json') return { kind: 'live', menuId, venueId }
    return null
  }
  if (parts.length === 3 && parts[0] === 'a') {
    const [, assetId, file] = parts
    const match = /^w([1-9][0-9]{0,4})\.webp$/.exec(file ?? '')
    if (isId('as', assetId) && match) {
      const width = Number(match[1])
      if (width <= 16_383) return { kind: 'variant', assetId, width }
    }
  }
  return null
}

/** `parsePublishPath`, but throws `InvalidPublishPathError`. */
export function assertPublishPath(path: string): ParsedPublishPath {
  const parsed = parsePublishPath(path)
  if (parsed === null) throw new InvalidPublishPathError(path)
  return parsed
}

/** The path of a snapshot file. */
export const snapshotPath = (snapshotId: SnapshotId): string => `snap/${snapshotId}.json`
/** The path of the pointer file of a menu + venue. */
export const currentPath = (menuId: NodeId, venueId: VenueId): string =>
  `m/${menuId}/${venueId}/current.json`
/** The path of the live overlay of a menu + venue. */
export const livePath = (menuId: NodeId, venueId: VenueId): string =>
  `m/${menuId}/${venueId}/live.json`
/** The path of a photo variant (`assetVariantFile` in core builds the same string). */
export const variantPath = (assetId: AssetId, width: number): string =>
  `a/${assetId}/w${width}.webp`
/** The path of the index of a venue, by its public code: which menu `/m/<slug>-<code>` shows. */
export const venueIndexPath = (publicId: string): string => `v/${publicId}.json`
/** The path of an organisation's index (or redirect) by its slug: where `/m/<organisation>/<venue>` starts. */
export const organizationIndexPath = (slug: string): string => `o/${slug}.json`
/**
 * The path of the file behind a table's QR code: named by the code's SHA-256 (`hashTableCode`,
 * D122 §9), never by the code. (Files named by the plain code, from before #70, are removed by the
 * worker's `seal-table-codes` job; the same path shape still names them for that.)
 */
export const tableTokenPath = (codeHash: string): string => `t/${codeHash}.json`
/** The path of a venue's booking file (#577): what its booking page shows. */
export const bookingPath = (venueId: VenueId): string => `b/${venueId}.json`
/** The path of a venue's song queue (#525): the list every phone in the room reads. */
export const songQueuePath = (venueId: VenueId): string => `q/${venueId}.json`

const IMMUTABLE = 'public, max-age=31536000, immutable'

/**
 * The `Cache-Control` of a file, by its path (doc "Files on the CDN"): snapshots and variants never
 * change under their path (a year, immutable); the pointer, the venue index, a table's file and a
 * venue's booking file are read every 30 seconds; the live overlay and the song queue every 15.
 * Throws for a path that is not one of the shapes.
 */
export function publishCacheControl(path: string): string {
  switch (assertPublishPath(path).kind) {
    case 'snapshot':
    case 'variant':
      return IMMUTABLE
    case 'current':
    case 'organization_index':
    case 'venue_index':
    case 'table_token':
    case 'booking':
      return 'public, max-age=30'
    case 'live':
    // The room's song queue moves as often as the sold-out marks do (#525), and the worker writes
    // it at most once every `SONG_QUEUE_MERGE_SECONDS`, so a phone is at most that much behind.
    case 'song_queue':
      return 'public, max-age=15'
  }
}

/** The `Content-Type` of a file, by its path. Throws for a path that is not one of the shapes. */
export function publishContentType(path: string): string {
  return assertPublishPath(path).kind === 'variant' ? 'image/webp' : 'application/json'
}

/** What a store's `put` takes besides the bytes. */
export interface PublishPutOptions {
  readonly contentType: string
  readonly cacheControl: string
}

/** The options for `put` at `path`: its content type and cache rule, from one place. */
export function publishPutOptions(path: string): PublishPutOptions {
  return { contentType: publishContentType(path), cacheControl: publishCacheControl(path) }
}
