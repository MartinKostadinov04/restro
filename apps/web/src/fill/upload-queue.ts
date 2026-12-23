// The pictures of one upload on their way into Restro's store (D208, #1224). Pure: the hash, the
// server and the pause are passed in. A picture is known by its place in the draft's list, and
// what is stored by its SHA-256: a file Restro has is not sent, two files with the same bytes are
// sent once, and moving a picture to another item sends nothing.
import type { UploadFailure } from '../composer/item-sheet-support'
import type { UploadOutcome } from '../composer/item-sheet-upload'
import type { FillStoredPicture } from './rows'

export type PictureState =
  | { readonly at: 'checking' }
  /** Not stored: it is sent once it has an item. */
  | { readonly at: 'local' }
  | { readonly at: 'sending' }
  /** `found`: it was stored before this upload. `ready`: its phone sizes are made. */
  | {
      readonly at: 'stored'
      readonly assetId: string
      readonly ready: boolean
      readonly found: boolean
    }
  | { readonly at: 'failed'; readonly reason: UploadFailure }

export type PictureStates = ReadonlyMap<number, PictureState>

export const SENT_AT_ONCE = 3
export const TRIES = 3
/** A dropped connection or a failed answer may pass; a refused file stays refused. */
const PASSING: ReadonlySet<UploadFailure> = new Set(['network', 'server_error'])

export interface QueueDeps {
  readonly hash: (file: File) => Promise<string>
  /** Which checksums are stored; `queue` asks again for missing phone sizes. null = no answer. */
  readonly lookup: (
    checksums: string[],
    queue: boolean,
  ) => Promise<readonly FillStoredPicture[] | null>
  readonly send: (file: File) => Promise<UploadOutcome>
  readonly pause: (ms: number, signal: AbortSignal) => Promise<void>
}

export function createPictureQueue(deps: QueueDeps) {
  let states: PictureStates = new Map()
  let wanted: readonly number[] = []
  let halt = new AbortController()
  const files = new Map<number, File>()
  const sums = new Map<number, string>()
  const sending = new Set<string>()
  const listeners = new Set<() => void>()

  function update(changes: readonly (readonly [number, PictureState])[]) {
    if (changes.length === 0) return
    states = new Map([...states, ...changes])
    for (const listener of listeners) listener()
  }

  /** The pictures with these bytes that are not stored and have not failed. */
  const unsent = (sum: string): number[] =>
    [...sums]
      .filter(
        ([key, one]) => one === sum && ['local', 'sending'].includes(states.get(key)?.at ?? ''),
      )
      .map(([key]) => key)

  async function send(sum: string, file: File) {
    const { signal } = halt
    let outcome: UploadOutcome = { ok: false, error: 'network' }
    for (let attempt = 1; attempt <= TRIES && !signal.aborted; attempt += 1) {
      outcome = await deps.send(file).catch(() => ({ ok: false, error: 'network' }) as const)
      if (outcome.ok || !PASSING.has(outcome.error) || attempt === TRIES) break
      await deps.pause(attempt * 1000, signal)
    }
    sending.delete(sum)
    if (signal.aborted) return
    const state: PictureState = outcome.ok
      ? { at: 'stored', assetId: outcome.assetId, ready: false, found: false }
      : { at: 'failed', reason: outcome.error }
    update(unsent(sum).map((key) => [key, state]))
    pump()
  }

  /** Sends the pictures that have an item, three at a time. */
  function pump() {
    if (halt.signal.aborted) return
    for (const key of wanted) {
      if (sending.size >= SENT_AT_ONCE) return
      const sum = sums.get(key)
      const file = files.get(key)
      if (states.get(key)?.at !== 'local' || sum === undefined || file === undefined) continue
      if (sending.has(sum)) continue
      sending.add(sum)
      update(unsent(sum).map((one) => [one, { at: 'sending' }]))
      send(sum, file)
    }
  }

  /** Reads each file's checksum and asks which are stored, their missing phone sizes queued. */
  async function check(keys: readonly number[]) {
    const stored = (key: number) => states.get(key)?.at === 'stored'
    update(keys.filter((key) => !stored(key)).map((key) => [key, { at: 'checking' }]))
    for (const key of keys) {
      const file = files.get(key)
      if (sums.has(key) || file === undefined) continue
      try {
        sums.set(key, await deps.hash(file))
      } catch {
        update([[key, { at: 'failed', reason: 'corrupt' }]])
      }
    }
    const asked = keys.filter((key) => sums.has(key))
    if (asked.length === 0 || halt.signal.aborted) return
    const answer = await deps.lookup(
      [...new Set(asked.map((key) => sums.get(key) as string))],
      true,
    )
    update(
      asked.flatMap((key): [number, PictureState][] => {
        const before = states.get(key)
        const found = answer?.find((one) => one.checksum === sums.get(key))
        if (found) {
          const { assetId, ready } = found
          const earlier = before?.at === 'stored' ? before.found : true
          return [[key, { at: 'stored', assetId, ready, found: earlier }]]
        }
        if (before?.at !== 'checking') return []
        return [[key, answer ? { at: 'local' } : { at: 'failed', reason: 'network' }]]
      }),
    )
    pump()
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    states: (): PictureStates => states,
    /** Takes the pictures it does not have yet. */
    add(pictures: readonly File[]) {
      const keys: number[] = []
      pictures.forEach((file, key) => {
        if (files.has(key)) return
        files.set(key, file)
        keys.push(key)
      })
      return keys.length === 0 ? Promise.resolve() : check(keys)
    },
    /** The pictures that have an item: only these are sent. */
    want(keys: readonly number[]) {
      wanted = keys
      pump()
    },
    /** Tries these again: what failed is checked and sent, missing phone sizes are queued. */
    retry(keys: readonly number[]) {
      return check(
        keys.filter((key) => {
          const state = states.get(key)
          return state?.at === 'failed' || (state?.at === 'stored' && !state.ready)
        }),
      )
    },
    /** Asks which of the stored ones have their phone sizes by now. */
    async ask(keys: readonly number[]) {
      const pending = keys.filter((key) => {
        const state = states.get(key)
        return state?.at === 'stored' && !state.ready
      })
      if (pending.length === 0) return
      const answer = await deps.lookup(
        [...new Set(pending.map((key) => sums.get(key) as string))],
        false,
      )
      update(
        pending.flatMap((key): [number, PictureState][] => {
          const state = states.get(key)
          const found = answer?.find((one) => one.checksum === sums.get(key))
          if (state?.at !== 'stored' || !found?.ready) return []
          return [[key, { ...state, assetId: found.assetId, ready: true }]]
        }),
      )
    },
    start() {
      if (halt.signal.aborted) halt = new AbortController()
      pump()
    },
    /** Sends nothing more, and lets every pause go. */
    stop() {
      halt.abort()
    },
  }
}

export type PictureQueue = ReturnType<typeof createPictureQueue>
