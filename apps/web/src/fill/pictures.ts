// The picture files of an upload (D208; spec "Step 2", Pictures): which files are pictures, which
// are taken, and which item each shows. Runs in the browser.
import type { UploadFailure } from '../composer/item-sheet-support'
import { precheckImage } from '../composer/item-sheet-upload'
import { latinLetters } from '../lib/slug'
import { type FillCandidate, itemsNamed } from './match'
import { FILL_LIMITS } from './rows'

/** A file that is meant as a picture, whether or not Restro accepts it; the rest are lists. */
export const isPicture = ({ name, type }: { name: string; type: string }): boolean =>
  type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?)$/i.test(name)

type Picture = Pick<File, 'name' | 'type' | 'size' | 'lastModified'>

export interface FillTakenPictures<T> {
  readonly pictures: readonly T[]
  /** The files that cannot be sent at all, with why. */
  readonly refused: readonly { readonly name: string; readonly reason: UploadFailure }[]
  /** Some were left because an upload holds 500 at most. */
  readonly tooMany: boolean
}

/** Which of `added` join the pictures in hand: the very same file again is taken once. */
export function takePictures<T extends Picture>(
  held: readonly Picture[],
  added: readonly T[],
): FillTakenPictures<T> {
  const idOf = ({ name, size, lastModified }: Picture) => JSON.stringify([name, size, lastModified])
  const seen = new Set(held.map(idOf))
  const pictures: T[] = []
  const refused: { name: string; reason: UploadFailure }[] = []
  let tooMany = false
  for (const file of added) {
    if (seen.has(idOf(file))) continue
    seen.add(idOf(file))
    const reason = precheckImage(file)
    if (reason !== null) refused.push({ name: file.name, reason })
    else if (held.length + pictures.length >= FILL_LIMITS.pictures) tooMany = true
    else pictures.push(file)
  }
  return { pictures, refused, tooMany }
}

export interface FillPictureMatch {
  readonly itemId: string
  /** `row`: a row of the list names the file. */
  readonly by: 'row' | 'name' | 'similar_name'
}

/** A row that names a picture, and the item it is about as things stand; null = none yet. */
export interface FillNamedPicture {
  readonly picture: string
  readonly itemId: string | null
}

/** A file's name as two are compared: capital letters and the Unicode form ignored. */
export const sameFile = (name: string) => name.trim().normalize('NFC').toLowerCase()

/** The one item a file's name fits, the Bulgarian names also in Latin letters. */
function byFileName(file: string, items: readonly FillCandidate[]): FillPictureMatch | null {
  const stem = file
    .normalize('NFC')
    .replace(/\.[^.]*$/, '')
    .replace(/\s*\(\d+\)\s*$/, '')
  // `-2` may be a copy number or part of the name: the whole name is tried first.
  for (const name of [stem, stem.replace(/[\s._-]+\d{1,2}$/, '')]) {
    const { exact, similar } = itemsNamed(name, items)
    const fits = exact.length > 0 ? exact : similar
    const [only] = fits
    if (only !== undefined) {
      return fits.length === 1
        ? { itemId: only.id, by: exact.length > 0 ? 'name' : 'similar_name' }
        : null
    }
  }
  return null
}

/**
 * A suggestion per file name, in their order; null = it waits for a choice. Two files with one
 * name wait, and so do two that suggest one item; a file a row names goes before both.
 */
export function suggestPictures(
  files: readonly string[],
  items: readonly FillCandidate[],
  named: readonly FillNamedPicture[] = [],
): (FillPictureMatch | null)[] {
  const latin = items.map((item) => ({
    ...item,
    names: [...item.names, ...item.names.map((name) => latinLetters(name.normalize('NFC')))],
  }))
  const names = files.map(sameFile)
  const seen = new Set<string>()
  const repeated = new Set(names.filter((name) => seen.size === seen.add(name).size))
  const rowsNaming = new Map<string, FillNamedPicture[]>()
  for (const row of named) {
    const name = sameFile(row.picture)
    const rows = rowsNaming.get(name)
    if (rows === undefined) rowsNaming.set(name, [row])
    else rows.push(row)
  }
  const matches = files.map((file, at): FillPictureMatch | null => {
    const name = names[at] ?? ''
    if (repeated.has(name)) return null
    const [row, ...others] = rowsNaming.get(name) ?? []
    if (row === undefined) return byFileName(file, latin)
    return others.length === 0 && row.itemId !== null ? { itemId: row.itemId, by: 'row' } : null
  })
  return matches.map((match) => {
    if (match === null) return null
    const claims = matches.filter((other) => other?.itemId === match.itemId)
    const byRow = claims.filter((other) => other?.by === 'row')
    const [winner, ...rivals] = byRow.length > 0 ? byRow : claims
    return winner === match && rivals.length === 0 ? match : null
  })
}
