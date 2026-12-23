'use client'

// What an open venue screen does while a publish is running (#1203). It used to reload the whole
// page every 3 seconds, hidden tab included and for ever: with the worker stopped, a forgotten tab
// cost about 280 KB of database traffic a reload, thousands of times a day. Now it asks one small
// route, `GET /api/venues/<id>/publisher` (the publisher's state alone: how the last run ended, and
// whether a job waits), and reloads the page only when the answer differs from what the page
// holds. The page then words the outcome from its own data, as it always did (`usePublisher`).
//
//   pace      every 3 s for the first minute after a press, then every 30 s; the next ask is made
//             only after the last one was answered, so there are never two at once
//   hidden    a hidden tab asks nothing; shown again, it asks at once
//   changed   a run ended that the page does not hold as ended, or the job that kept it busy is
//             gone: one `router.refresh()`. A run that only started or is still running, a job
//             that waits, and the same answer again, refresh nothing. The end of the run and the
//             clearing of `busy` can arrive in two answers, so a publish makes two refreshes; a
//             job that fails and is tried again ends a run each time, so it can make more
//   no answer an ask that gets none (connection lost, timeout, a server error) never refreshes the
//             page, so the browser's own offline page never replaces the screen (RR-88, see
//             `use-timed-refresh.ts`); it is tried again at the next turn
//   signed out 401 (and a venue that is gone, 403/404) refreshes once, so the person reaches the
//             sign-in page (or the not-found page) the way the old reload brought them
//
// A new press (Publish, Approve, Reject) starts the fast minute again.
import { useRouter } from 'next/navigation'
import { useEffect, useRef } from 'react'
import { z } from 'zod'

import type { PublisherState } from './use-publisher'

/** The pace of the first minute after a press. */
export const WATCH_FAST_MS = 3000
/** How long the fast pace lasts. */
export const WATCH_FAST_FOR_MS = 60_000
/** The pace after that, for as long as the publisher stays busy. */
export const WATCH_SLOW_MS = 30_000
/** How long an ask waits for its answer before it counts as no answer. */
export const WATCH_ASK_TIMEOUT_MS = 10_000

/** The route's answer: only what the page's own publisher state holds. */
const answerSchema = z.object({
  lastRun: z
    .object({
      id: z.string(),
      state: z.enum(['running', 'published', 'unchanged', 'held', 'refused', 'failed']),
      version: z.number().nullable(),
      refusal: z.string().nullable(),
    })
    .nullable(),
  busy: z.enum(['publish', 'files']).nullable(),
})
type Answer = z.infer<typeof answerSchema>

/** What one ask came to. */
type Asked =
  | { readonly kind: 'state'; readonly state: Answer }
  /** The server answered that this person or this venue is not there (signed out, gone). */
  | { readonly kind: 'refused'; readonly status: number }
  /** No usable answer: nothing to act on. */
  | { readonly kind: 'none' }

async function ask(venueId: string): Promise<Asked> {
  let response: Response
  try {
    response = await fetch(`/api/venues/${venueId}/publisher`, {
      cache: 'no-store',
      // A redirect (a captive portal) is not the publisher's answer.
      redirect: 'manual',
      signal: AbortSignal.timeout(WATCH_ASK_TIMEOUT_MS),
    })
  } catch {
    return { kind: 'none' }
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    return { kind: 'refused', status: response.status }
  }
  if (!response.ok) return { kind: 'none' }
  try {
    const parsed = answerSchema.safeParse(await response.json())
    return parsed.success ? { kind: 'state', state: parsed.data } : { kind: 'none' }
  } catch {
    return { kind: 'none' }
  }
}

/**
 * True when the answer says something the page needs to word: a run that has ended and that the
 * page does not hold as ended, or the job that kept the publisher busy being gone. A run that has
 * only started, or is still running, changes nothing the page shows, so it asks nothing of it.
 */
function differs(page: PublisherState, answer: Answer): boolean {
  const ended = answer.lastRun !== null && answer.lastRun.state !== 'running'
  const unseenEnd =
    ended &&
    (page.lastRun?.id !== answer.lastRun?.id || page.lastRun?.state !== answer.lastRun?.state)
  const cleared = answer.busy === null && page.busy !== null
  return unseenEnd || cleared
}

const keyOf = (answer: Answer) => `${answer.busy}|${answer.lastRun?.id}|${answer.lastRun?.state}`

/**
 * Watches the publisher while `active`, refreshing the page when its state changed. `page` is what
 * the page holds now; `presses` restarts the fast minute (a new press while still busy).
 */
export function usePublisherWatch({
  venueId,
  active,
  presses,
  page,
}: {
  venueId: string
  active: boolean
  presses: number
  page: PublisherState
}): void {
  const router = useRouter()
  // Neither the router's identity nor the page's data may restart the watch.
  const refresh = useRef(router.refresh)
  refresh.current = router.refresh
  const held = useRef(page)
  held.current = page

  // biome-ignore lint/correctness/useExhaustiveDependencies: `presses` is the trigger
  useEffect(() => {
    if (!active) return
    let live = true
    let asking = false
    let timer: number | undefined
    // What the one refresh this watch made was for, so the same answer never refreshes twice.
    let refreshedFor: string | null = null
    const startedAt = Date.now()
    const visible = () => document.visibilityState === 'visible'

    function schedule() {
      const wait = Date.now() - startedAt < WATCH_FAST_FOR_MS ? WATCH_FAST_MS : WATCH_SLOW_MS
      timer = window.setTimeout(() => void turn(), wait)
    }

    function act(asked: Asked) {
      if (asked.kind === 'none') return
      if (asked.kind === 'refused') {
        const key = `refused:${asked.status}`
        if (refreshedFor === key) return
        refreshedFor = key
        refresh.current()
        return
      }
      if (!differs(held.current, asked.state)) {
        // The page has caught up: a later difference is a new one.
        refreshedFor = null
        return
      }
      const key = keyOf(asked.state)
      if (refreshedFor === key) return
      refreshedFor = key
      refresh.current()
    }

    async function turn() {
      timer = undefined
      if (!live || asking || !visible()) return
      asking = true
      let asked: Asked
      try {
        asked = await ask(venueId)
      } finally {
        asking = false
      }
      if (!live) return
      act(asked)
      // A hidden tab waits for `visibilitychange` instead of scheduling.
      if (visible() && timer === undefined) schedule()
    }

    function changed() {
      if (visible()) {
        // Shown again: ask at once, unless an ask is already out (it schedules the next one).
        if (!asking && timer === undefined) void turn()
      } else if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
    }

    document.addEventListener('visibilitychange', changed)
    if (visible()) schedule()
    return () => {
      live = false
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', changed)
    }
  }, [active, venueId, presses])
}
