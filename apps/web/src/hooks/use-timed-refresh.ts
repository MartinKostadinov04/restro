'use client'

// A timed `router.refresh()` that never turns a lost connection into the browser's offline page
// (RR-88). Offline, Next's refresh fails and falls back to a full browser navigation, which replaces
// the screen with the browser's own error page. So before each refresh the hook asks the server
// whether it can be reached at all, with one small same-origin request; if not, it does not refresh
// and says so (`offline`), and the screen stays as it was.
//
// The probe is `/api/health` (liveness only, no database, no session): the sign-in gate
// (`proxy.ts`) leaves `/api/` alone, so a signed-out person is never sent anywhere by the probe, and
// any answer at all counts as reachable (even an error status, or a redirect: only a request that
// gets no answer is "offline"). A signed-out session still reaches the refresh, which sends it to the
// sign-in page as it always did.
//
// What stays open: the connection can drop in the few milliseconds between the probe's answer and the
// refresh that follows it. The probe is one small request on the same connection, so that window is
// one round trip; a refresh that fails in it falls back to the browser's page as before. Nothing in
// the page can catch that failure (Next does the navigation inside the refresh itself).
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'

/** The endpoint the probe asks: liveness only, outside the sign-in gate. */
export const REACH_URL = '/api/health'
/** How long the probe waits for an answer before the server counts as out of reach. */
export const REACH_TIMEOUT_MS = 4000

/** Whether the server answers at all. Any HTTP answer counts, a redirect and an error included. */
export async function serverReachable(timeoutMs = REACH_TIMEOUT_MS): Promise<boolean> {
  try {
    await fetch(REACH_URL, {
      cache: 'no-store',
      // A redirect (a sign-in gate, a captive portal) is an answer, never a lost connection.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return true
  } catch {
    return false
  }
}

/**
 * A one-off refresh for a change that needs no answer from the server first (closing a sheet): it
 * waits for the same probe, so a closed sheet with no connection leaves the screen as it is.
 */
export async function refreshIfReachable(refresh: () => void): Promise<void> {
  if (await serverReachable()) refresh()
}

/** What a screen asks before it reads again (#1203): the changes route and the mark of what it drew. */
export interface RefreshQuestion {
  readonly url: string
  /** The mark made before the read of what is drawn; null where it could not be made. */
  readonly drawn: string | null
}

/** The address of the changes route for one screen; the reservations screens show one night. */
export function changesUrl(venueId: string, of: 'tonight' | 'alerts'): string
export function changesUrl(venueId: string, of: 'reservations', day: string): string
export function changesUrl(venueId: string, of: string, day?: string): string {
  const night = day === undefined ? '' : `&day=${encodeURIComponent(day)}`
  return `/api/venues/${encodeURIComponent(venueId)}/changes?of=${of}${night}`
}

/**
 * Asks for the mark as it is now. A null mark is "don't know" (signed out, no longer let in, a
 * failing server): the caller then reads, which takes the person where they belong, because a
 * missed order is worse than one read too many. Not reachable is no answer from the liveness probe
 * either (RR-88).
 */
export async function askMark(
  url: string,
  timeoutMs = REACH_TIMEOUT_MS,
): Promise<{ reachable: boolean; mark: string | null }> {
  try {
    const answer = await fetch(url, {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (answer.ok) {
      const body = (await answer.json()) as { mark?: unknown } | null
      return { reachable: true, mark: typeof body?.mark === 'string' ? body.mark : null }
    }
    if (answer.status < 500) return { reachable: true, mark: null }
  } catch {
    // No answer, or not the route's: the probe says which.
  }
  return { reachable: await serverReachable(timeoutMs), mark: null }
}

/**
 * The longest a screen that asks goes without a full read while it is seen: for what moves with the
 * clock alone, which no row and so no mark records.
 */
export const FULL_READ_EVERY_MS = 60_000

const fullReadDue = (lastRead: number) =>
  document.visibilityState === 'visible' && Date.now() - lastRead >= FULL_READ_EVERY_MS

/**
 * For a screen that reads through its own action instead of `router.refresh()`: at each tick,
 * whether to read again, and what to remember once that read got through. Without a question every
 * tick reads.
 */
export function useChangeCheck(question: RefreshQuestion | undefined) {
  const url = useRef(question?.url)
  url.current = question?.url
  // Only the first draw's mark: a later one belongs to rows this screen did not take.
  const drawn = useRef(question?.drawn ?? null)
  const readAt = useRef(Date.now())
  return useMemo(
    () => ({
      async check(): Promise<
        { state: 'same' } | { state: 'offline' } | { state: 'read'; done: () => void }
      > {
        if (url.current === undefined) return { state: 'read', done: () => undefined }
        const { reachable, mark } = await askMark(url.current)
        if (!reachable) return { state: 'offline' }
        if (mark !== null && mark === drawn.current && !fullReadDue(readAt.current)) {
          return { state: 'same' }
        }
        return {
          state: 'read',
          done: () => {
            drawn.current = mark
            readAt.current = Date.now()
          },
        }
      },
      /** The rows are about to change by another route (a new query): the next tick reads. */
      forget() {
        drawn.current = null
      },
    }),
    [],
  )
}

/** How long a quiet refresh keeps its own pace before it slows down. */
export const QUIET_FAST_FOR_MS = 60_000
/** How often a quiet refresh ticks once its fast minute is over. */
export const QUIET_SLOW_EVERY_MS = 30_000

/**
 * Refreshes the page's server data every `every` ms while `enabled`, skipping a tick when the server
 * cannot be reached. `visibleOnly` also skips ticks while the tab is hidden. Returns `offline`: true
 * from the first failed probe until the next one that gets an answer (which also refreshes at once).
 *
 * With `ask` (#1203) a tick first asks for the screen's mark and refreshes only when it differs from
 * the one drawn, or when a seen tab has not refreshed for `FULL_READ_EVERY_MS`; a tab shown again
 * after that long asks at once.
 *
 * `quiet` is for a refresh that waits for a job that may never end (a stopped worker, #1203): a
 * hidden tab does nothing at all, a tab shown again refreshes at once when its last refresh is
 * older than `every`, and after `QUIET_FAST_FOR_MS` of running it ticks only every
 * `QUIET_SLOW_EVERY_MS` (never faster than `every`). Without it the refresh keeps its pace for as
 * long as it is enabled, hidden tab or not, so the screens that rely on that stay as they were.
 */
export function useTimedRefresh({
  every,
  enabled = true,
  visibleOnly = false,
  quiet = false,
  ask,
}: {
  every: number
  enabled?: boolean
  visibleOnly?: boolean
  quiet?: boolean
  ask?: RefreshQuestion
}): { offline: boolean } {
  const router = useRouter()
  // The router object is not guaranteed to keep its identity; the timer must not restart on it.
  const refresh = useRef(router.refresh)
  refresh.current = router.refresh
  // Read at each tick: every refresh draws a new mark, and the timer must not restart on it.
  const question = useRef(ask)
  question.current = ask
  const [offline, setOffline] = useState(false)

  useEffect(() => {
    if (!enabled) return
    let live = true
    let checking = false
    const startedAt = Date.now()
    let lastRefresh = startedAt
    async function tick() {
      if (checking) return
      if ((visibleOnly || quiet) && document.visibilityState !== 'visible') return
      checking = true
      const asked = question.current
      let reachable: boolean
      let changed = true
      if (asked === undefined) reachable = await serverReachable()
      else {
        const answer = await askMark(asked.url)
        reachable = answer.reachable
        changed =
          answer.mark === null ||
          answer.mark !== question.current?.drawn ||
          fullReadDue(lastRefresh)
      }
      checking = false
      if (!live) return
      setOffline(!reachable)
      if (reachable && changed) {
        lastRefresh = Date.now()
        refresh.current()
      }
    }
    // The connection coming back is noticed at once, not at the next tick.
    const back = () => void tick()
    window.addEventListener('online', back)

    let stop: () => void
    if (quiet) {
      // Each tick is followed by the next one at the pace of how long the refresh has been running.
      let timer: number
      const next = () => {
        const wait =
          Date.now() - startedAt < QUIET_FAST_FOR_MS ? every : Math.max(every, QUIET_SLOW_EVERY_MS)
        timer = window.setTimeout(() => {
          next()
          void tick()
        }, wait)
      }
      next()
      // A tab shown again catches up when its last refresh is older than the interval.
      const shown = () => {
        if (document.visibilityState === 'visible' && Date.now() - lastRefresh >= every) {
          void tick()
        }
      }
      document.addEventListener('visibilitychange', shown)
      stop = () => {
        window.clearTimeout(timer)
        document.removeEventListener('visibilitychange', shown)
      }
    } else {
      const timer = window.setInterval(() => void tick(), every)
      // A screen that asks reads at once when it is shown again after a minute.
      const shown = () => {
        if (question.current !== undefined && fullReadDue(lastRefresh)) void tick()
      }
      document.addEventListener('visibilitychange', shown)
      stop = () => {
        window.clearInterval(timer)
        document.removeEventListener('visibilitychange', shown)
      }
    }
    return () => {
      live = false
      stop()
      window.removeEventListener('online', back)
    }
  }, [every, enabled, visibleOnly, quiet])

  return { offline }
}
