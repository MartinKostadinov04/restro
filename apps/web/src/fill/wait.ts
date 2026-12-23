// Save waits for the pictures of the ticked items (D208, #1224): uploaded, and their phone sizes
// made. Pure: the time, the page and the server are passed in. A picture that is not ready holds
// its whole item back (`readyRows`): the server would save such a row's texts.
import type { PictureStates } from './upload-queue'

export const ASK_EVERY_MS = 3_000
/** With nothing uploaded or made for this long, the person is asked what to do. */
export const STUCK_AFTER_MS = 10 * 60_000

/** Where the pictures Save waits for stand. */
export interface PicturesNow {
  readonly ready: number
  readonly total: number
  /** Grows with every picture uploaded and every one that gets its phone sizes. */
  readonly moved: number
  /** Uploaded, with no phone sizes yet: these are asked about. */
  readonly asking: readonly number[]
  /** Some picture is still being checked or uploaded. */
  readonly working: boolean
}

export function picturesNow(states: PictureStates, keys: readonly number[]): PicturesNow {
  let ready = 0
  let moved = 0
  let working = false
  const asking: number[] = []
  for (const key of keys) {
    const state = states.get(key)
    if (state?.at === 'stored') {
      moved += state.ready ? 2 : 1
      if (state.ready) ready += 1
      else asking.push(key)
    } else if (state?.at !== 'failed') working = true
  }
  return { ready, total: keys.length, moved, asking, working }
}

export interface WaitDeps {
  readonly look: () => PicturesNow
  readonly ask: (keys: readonly number[]) => Promise<void>
  readonly now: () => number
  /** Ends early, leaving no timer, when `signal` aborts. */
  readonly pause: (ms: number, signal: AbortSignal) => Promise<void>
  readonly hidden: () => boolean
  /** Ends when the page is shown again, or `signal` aborts. */
  readonly shown: (signal: AbortSignal) => Promise<void>
}

/**
 * `ready`: every picture is. `stuck`: one failed and nothing else is going, or nothing moved for
 * ten minutes. `stopped`: `signal` aborted. Nothing is asked while the page is hidden, and the ten
 * minutes start again when it is shown.
 */
export async function waitForPictures(
  deps: WaitDeps,
  signal: AbortSignal,
): Promise<'ready' | 'stuck' | 'stopped'> {
  let since = deps.now()
  let moved = -1
  while (!signal.aborted) {
    if (deps.hidden()) {
      await deps.shown(signal)
      since = deps.now()
      continue
    }
    let at = deps.look()
    if (at.asking.length > 0) {
      await deps.ask(at.asking)
      if (signal.aborted) break
      at = deps.look()
    }
    if (at.ready === at.total) return 'ready'
    if (at.moved !== moved) {
      moved = at.moved
      since = deps.now()
    }
    if (!at.working && at.asking.length === 0) return 'stuck'
    if (deps.now() - since >= STUCK_AFTER_MS) return 'stuck'
    await deps.pause(ASK_EVERY_MS, signal)
  }
  return 'stopped'
}

/** A ticked item's row, and the picture on it: `changes` = the item gets it. */
export interface FillToSave<R> {
  readonly row: R
  readonly picture?: { readonly key: number; readonly changes: boolean } | undefined
}

/**
 * The rows to send, each with its picture's asset, and the items held back whole because the
 * picture they would get is not ready.
 */
export function readyRows<R extends { readonly itemId: string }>(
  chosen: readonly FillToSave<R>[],
  states: PictureStates,
): { readonly rows: (R & { readonly asset?: string })[]; readonly held: string[] } {
  const rows: (R & { readonly asset?: string })[] = []
  const held: string[] = []
  for (const { row, picture } of chosen) {
    const state = picture && states.get(picture.key)
    if (state?.at === 'stored' && (state.ready || !picture?.changes)) {
      rows.push({ ...row, asset: state.assetId })
    } else if (picture?.changes) held.push(row.itemId)
    else rows.push(row)
  }
  return { rows, held }
}
