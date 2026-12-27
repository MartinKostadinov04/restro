'use client'

// The browser's Back while something is unsaved (#1369). Back cannot be refused, so an extra
// history entry of the same address is held in front of the page: Back takes that one, the entry
// is put back, and the caller asks. `release` gives the extra entry up again and resolves once
// the address may be changed.
import { useCallback, useEffect, useRef } from 'react'

export function useBackGuard(active: boolean, onBack: () => void): () => Promise<void> {
  const held = useRef(false)
  const releasing = useRef<{ done: Promise<void>; finish: () => void } | null>(null)
  const back = useRef(onBack)
  back.current = onBack

  const hold = useCallback(() => {
    window.history.pushState(null, '')
    held.current = true
  }, [])

  const release = useCallback((): Promise<void> => {
    if (releasing.current) return releasing.current.done
    if (!held.current) return Promise.resolve()
    held.current = false
    let finish = () => {}
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    releasing.current = { done, finish }
    window.history.back()
    return done
  }, [])

  useEffect(() => {
    const popped = () => {
      if (releasing.current) {
        releasing.current.finish()
        releasing.current = null
        return
      }
      if (!held.current) return
      hold()
      back.current()
    }
    window.addEventListener('popstate', popped)
    return () => window.removeEventListener('popstate', popped)
  }, [hold])

  useEffect(() => {
    if (active && !held.current && !releasing.current) hold()
    else if (!active && held.current) void release()
  }, [active, hold, release])

  return release
}
