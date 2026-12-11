'use client'

// The browser's own warning when a page with edits that are not saved is closed or left (T88,
// "Edits that are not saved yet" in docs/guides/operational-screens.md). `active` is whether
// there is anything unsaved; the warning is off again as soon as there is not.
import { useEffect } from 'react'

export function useLeaveWarning(active: boolean): void {
  useEffect(() => {
    if (!active) return undefined
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [active])
}
