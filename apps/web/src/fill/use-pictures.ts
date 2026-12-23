'use client'

// The browser's side of an upload's pictures (D208, #1224): the checksum, the server, the timers
// and the page, around the queue (`./upload-queue`) and the waiting (`./wait`).
import { useEffect, useState, useSyncExternalStore } from 'react'

import { uploadImage } from '@/composer/item-sheet-upload'
import { storedFillPicturesAction } from '@/server/fill/actions'

import { createPictureQueue } from './upload-queue'
import type { WaitDeps } from './wait'

/** SHA-256 as 64 lower-case hex characters, as the server records it of an upload. */
async function sha256(file: File): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(await file.arrayBuffer()))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A pause that ends early, its timer gone, when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}

function shown(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (document.visibilityState === 'hidden' && !signal.aborted) return
      document.removeEventListener('visibilitychange', check)
      signal.removeEventListener('abort', check)
      resolve()
    }
    document.addEventListener('visibilitychange', check)
    signal.addEventListener('abort', check)
    check()
  })
}

export const PAGE_DEPS: Pick<WaitDeps, 'now' | 'pause' | 'hidden' | 'shown'> = {
  now: () => Date.now(),
  pause,
  hidden: () => document.visibilityState === 'hidden',
  shown,
}

const queueFor = (venueId: string) =>
  createPictureQueue({
    hash: sha256,
    lookup: async (checksums, queue) => {
      try {
        const answer = await storedFillPicturesAction({ venueId, checksums, queue })
        return answer.ok ? answer.stored : null
      } catch {
        return null
      }
    },
    send: (file) => uploadImage(file),
    pause,
  })

/** The queue of the draft in hand. `reset` drops it: nothing more of it is sent. */
export function usePictures(venueId: string) {
  const [queue, setQueue] = useState(() => queueFor(venueId))
  useEffect(() => {
    queue.start()
    return () => queue.stop()
  }, [queue])
  const states = useSyncExternalStore(queue.subscribe, queue.states, queue.states)
  return { queue, states, reset: () => setQueue(queueFor(venueId)) }
}
