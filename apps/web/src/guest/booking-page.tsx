'use client'

// The booking page `/book/<organisation>/<venue>` (#577; spec #322 stories 1–9, 32, 33): a guest
// asks for a table for one night. Like the menu page it is a static shell over the published files
// (rule 4): the organisation's index finds the venue, the menu's snapshot gives the venue's Style,
// and the venue's booking file `b/<venue id>.json` says whether the page takes requests, which
// nights it offers and which ones the club closed. The renderer draws it (D128); a renderer with no
// booking page shows "online booking is not available".
//
// It asks the server two things only: whether a chosen night can be booked
// (`GET /api/booking/night`) and the request itself (`POST /api/booking`, behind Turnstile). The
// answer screen shows only once the server took the request (D72). The page corrects the address
// bar to the current names, as the menu page does. The venue's own privacy notice, when its booking
// file carries one, is linked beside Restro's two notices (#1136).
//
// With a token (`/book/<organisation>/<venue>/<token>`, #579) it is a guest's own link to his
// booking: the same screen draws that one booking, read from `GET /api/booking/link/<token>`, and
// its Cancel is `POST` to the same path, behind Turnstile.
//
// Where the venue asks for a prepayment (#582, D136), the request's answer carries a payment handle:
// the page keeps it in the tab, asks `GET /api/booking/payment` (the handle in `X-Restro-Payment`)
// how the prepayment stands, and mounts the provider's card form from the values it answers, only
// through `apps/web/src/connectors/` (D127). Back from the form (`POST` to the same path) the
// prepayment is checked at once. The answer screen shows the card held only once the server says so.
//
// A guest's own link pays the same way (#583): where the club asks a prepayment still to pay, its
// Pay (`POST /api/booking/link/<token>/pay`, behind Turnstile) answers a payment handle, which the
// page keeps and follows exactly as a request's; the link shows again once the form is done.

import {
  guestBookingLinkPath,
  guestBookingPath,
  type Locale,
  localeToBcp47,
  type MenuSnapshot,
} from '@restro/core'
import {
  type AmountChange,
  type BookingBinding,
  type BookingForm,
  type BookingHostProps,
  type BookingNightReply,
  BookingNightReplySchema,
  type BookingPaymentReply,
  BookingPaymentReplySchema,
  type BookingPrepaymentState,
  type BookingRefusal,
  BookingReplySchema,
  type BookingRequest,
  type BookingStage,
  bookingPaymentTermsOf,
  bookingViewOf,
  buildViewModel,
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  GuestCancelReplySchema,
  type GuestCancelRequest,
  type GuestLinkBinding,
  type GuestLinkBooking,
  GuestLinkBookingSchema,
  type GuestLinkRefusal,
  type GuestLinkStage,
  GuestPayReplySchema,
  type GuestPayRequest,
  guestLinkPrepaymentAmount,
  type PayFormSlot,
  prepaymentChangeViewOf,
  prepaymentViewAfter,
  shownPrepaymentMinor,
  stringsFor,
  TURNSTILE_BOOKING_ACTION,
  TURNSTILE_BOOKING_CANCEL_ACTION,
} from '@restro/shell'
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { MenuNotice, MenuSkeleton } from '@/faces/notices'
import { bookingLoader, faceEntry } from '@/faces/registry'
import { FONT_STACKS, fontVariableOfFamily, plainFontStack } from '@/fonts'
import type { CardFormLook } from '../connectors/card-form-types'
import { cardFormFor, cardReturnUrl, cleanAddressBar } from '../connectors/card-forms'
import { cardFormLookOf, fontFilesOf } from './card-form-look'
import { CDN_BASE } from './cdn'
import { buildContext, chooseLocale, type TabStorage, tabStorage } from './context'
import {
  type GuestAddress,
  GuestLoadError,
  type LoadDeps,
  type LoadFailure,
  loadBookingFile,
  loadPointer,
  loadSnapshot,
  resolveGuestAddress,
} from './load'
import { turnstileTokens } from './turnstile'

/** The one face (D128). */
const RENDERER = faceEntry(null)

/** What the page loaded: the venue's ids, its snapshot (for the Style) and its booking file. */
interface LoadedBooking {
  readonly organizationId: string
  readonly venueId: string
  readonly canonical: GuestAddress
  /** The venue's public code: Restro's privacy notice is linked with it (#1136). */
  readonly publicId: string
  readonly snapshot: MenuSnapshot
  /** Null when no booking file was written yet: the page takes no requests. */
  readonly file: Awaited<ReturnType<typeof loadBookingFile>> | null
}

type Phase =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly reason: LoadFailure }
  | { readonly kind: 'ready'; readonly booking: LoadedBooking }

async function loadBooking(deps: LoadDeps, address: GuestAddress): Promise<LoadedBooking> {
  const resolved = await resolveGuestAddress(deps, address)
  const [snapshot, file] = await Promise.all([
    loadPointer(deps, resolved.index).then((pointer) => loadSnapshot(deps, pointer)),
    loadBookingFile(deps, resolved.index.venue_id).catch((error: unknown) => {
      if (error instanceof GuestLoadError && error.reason === 'not_published') return null
      throw error
    }),
  ])
  return {
    organizationId: resolved.organizationId,
    venueId: resolved.index.venue_id,
    canonical: resolved.canonical,
    publicId: resolved.publicId,
    snapshot,
    file,
  }
}

/** How often the page asks how a prepayment stands while it waits for a step (as the table's pay). */
const PREPAYMENT_POLL_MS = 2_000

/** The same while the venue's card payments are stopped (#1290): nothing moves until they work. */
const PREPAYMENT_STOPPED_POLL_MS = 10_000

/** Tells the server that this page can read how a stopped prepayment stands (#1290). */
const STOPS_HEADERS = { [GUEST_STOPS_HEADER]: GUEST_STOPS_KNOWN }

/** A request's prepayment as the tab keeps it (#582): its handle, and whether the booking confirmed. */
interface KeptPrepayment {
  readonly handle: string
  readonly confirmed: boolean
}

const HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/
const prepaymentKey = (venueId: string) => `restro.booking.prepayment.${venueId}`
/** Set while the card form may send the guest away to the bank and back (a redirect). */
const prepaymentReturnedKey = (venueId: string) => `restro.booking.prepayment.returned.${venueId}`

/** The tab's prepayment for this venue, or null. Kept per tab, never in an address. */
function keptPrepayment(storage: TabStorage | null, venueId: string): KeptPrepayment | null {
  try {
    const raw = storage?.getItem(prepaymentKey(venueId)) ?? null
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { handle, confirmed } = parsed as Partial<Record<keyof KeptPrepayment, unknown>>
    if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) return null
    return { handle, confirmed: confirmed === true }
  } catch {
    return null
  }
}

function keepPrepayment(
  storage: TabStorage | null,
  venueId: string,
  kept: KeptPrepayment | null,
): void {
  try {
    if (kept === null) storage?.removeItem(prepaymentKey(venueId))
    else storage?.setItem(prepaymentKey(venueId), JSON.stringify(kept))
  } catch {
    // Nothing kept: this page still follows the prepayment until it is reloaded.
  }
}

/**
 * A prepayment state after which the page asks no more (the card was never held, or it is done).
 * Exported for its tests.
 */
export function settled(state: BookingPrepaymentState, confirmed: boolean): boolean {
  switch (state) {
    case 'taken':
    case 'released':
    case 'not_taken':
    case 'not_charged':
    case 'checking':
    case 'charged':
      return true
    // A held prepayment waits for the club's answer: a request asks no more, a confirmed booking
    // asks until it is taken.
    case 'held':
      return !confirmed
    case 'preparing':
    case 'form':
      return false
  }
}

/**
 * The host's side of the form: the night it asked about, the request and its answer. Exported for
 * its tests.
 */
export function useBookingBinding(
  loaded: LoadedBooking | null,
  /** The venue's look for the card form (D130), from the snapshot's view. */
  cardLook: CardFormLook | null,
  /** The language the page is drawn in, for the prepayment's amount and the club's words. */
  locale: Locale,
  /** Bumped when a guest's link kept a new prepayment to follow (#583). */
  resume = 0,
): (BookingBinding & { readonly prepaymentNow: AmountChange | null }) | undefined {
  const [stage, setStage] = useState<BookingStage>('form')
  const [refusal, setRefusal] = useState<BookingRefusal | null>(null)
  const [night, setNight] = useState<BookingNightReply | null>(null)
  // The request's prepayment (#582): the handle the answer gave, and how it stands.
  const [kept, setKept] = useState<KeptPrepayment | null>(null)
  const [prepayment, setPrepayment] = useState<BookingPrepaymentState | null>(null)
  // Set while card payments are stopped at the venue (#1290): what the page says meanwhile.
  const [stopped, setStopped] = useState<BookingPaymentReply['stopped'] | null>(null)
  // All of what it took is refunded (#1388): the page no longer says it is taken.
  const [refunded, setRefunded] = useState(false)
  // What it asks for, as the server says it: the file was read once, maybe before the club set it.
  const [terms, setTerms] = useState<BookingPaymentReply['terms']>(null)
  // The prepayment the server last answered with in place of the published one (D222 point 6): the
  // form shows it from then on, and the next send carries it.
  const [prepaymentNow, setPrepaymentNow] = useState<AmountChange | null>(null)
  const [confirming, setConfirming] = useState(false)
  // The guest is back from the card form: the next ask is a POST, so the check runs at once.
  const returned = useRef(false)
  const [nudge, setNudge] = useState(0)
  const form = useRef<{ provider: string; values: Record<string, string> } | null>(null)
  const look = useRef(cardLook)
  look.current = cardLook
  // One action id per page: sending the same request again is the same request.
  const actionId = useRef<string | null>(null)
  const organizationId = loaded?.organizationId ?? null
  const venueId = loaded?.venueId ?? null

  // A prepayment this tab is following (a reload, back from the bank's check, or one a guest's
  // link just started, #583): the page picks it up where it stands. The provider's values come out
  // of the address first.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `resume` only re-runs the pick-up
  useEffect(() => {
    if (venueId === null) return
    const storage = tabStorage()
    let back = cleanAddressBar(window.location, window.history)
    try {
      if (storage?.getItem(prepaymentReturnedKey(venueId)) !== null) back = true
      storage?.removeItem(prepaymentReturnedKey(venueId))
    } catch {
      // Nothing kept: the poll still finds where it stands.
    }
    const found = keptPrepayment(storage, venueId)
    if (found === null) return
    setKept(found)
    setPrepayment('preparing')
    setStopped(null)
    setRefunded(false)
    setTerms(null)
    setStage('paying')
    returned.current = back
  }, [venueId, resume])

  // Asks how the prepayment stands until it settles; `returned` tells the server the guest is back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `nudge` only re-runs the ask
  useEffect(() => {
    if (kept === null || organizationId === null || venueId === null) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const query = new URLSearchParams({ organization: organizationId, venue: venueId })
    const ask = async () => {
      let wait = PREPAYMENT_POLL_MS
      try {
        const response = await fetch(`/api/booking/payment?${query}`, {
          method: returned.current ? 'POST' : 'GET',
          headers: { 'X-Restro-Payment': kept.handle, ...STOPS_HEADERS },
          cache: 'no-store',
        })
        returned.current = false
        if (!alive) return
        if (response.status === 404) {
          // The server knows no prepayment by this handle: the page forgets it.
          keepPrepayment(tabStorage(), venueId, null)
          setKept(null)
          setPrepayment(null)
          setStopped(null)
          setRefunded(false)
          setStage((now) => (now === 'paying' ? 'sent' : now))
          return
        }
        const parsed = BookingPaymentReplySchema.safeParse(await response.json())
        if (!alive) return
        if (response.ok && parsed.success) {
          const { state } = parsed.data
          form.current = parsed.data.form
          const next = parsed.data.terms
          setTerms((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next))
          setPrepayment(state)
          setStopped(parsed.data.stopped ?? null)
          setRefunded(parsed.data.refundedInFull === true)
          if (state !== 'preparing' && state !== 'form') {
            setStage(kept.confirmed ? 'confirmed' : 'sent')
          }
          if (parsed.data.stopped !== undefined) {
            // Asked on, slower, whatever the state: the page hears when card payments work again.
            wait = PREPAYMENT_STOPPED_POLL_MS
          } else if (settled(state, kept.confirmed)) {
            keepPrepayment(tabStorage(), venueId, null)
            // The provider may still say that the card was charged (#1290): a page left open hears it.
            if (state !== 'not_charged' && state !== 'checking') return
            wait = PREPAYMENT_STOPPED_POLL_MS
          }
        }
      } catch {
        // The next ask tries again.
      }
      if (alive) timer = setTimeout(() => void ask(), wait)
    }
    void ask()
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [kept, organizationId, venueId, nudge])

  // The slot the face places on the paying screen: the provider's card form from the values the
  // server gave, only through the connectors' registry (D127).
  const payForm = useMemo<PayFormSlot>(
    () => ({
      mount(target, props) {
        const values = form.current
        const card = values === null ? null : cardFormFor(values.provider)
        if (values === null || card === null || venueId === null) {
          return { update: () => {}, unmount: () => {} }
        }
        return card.mount(target as HTMLElement, props, {
          look: look.current,
          values: values.values,
          returnUrl: cardReturnUrl(window.location.href),
          onReturned: () => {
            returned.current = true
            setNudge((n) => n + 1)
          },
          markRedirect: (on) => {
            try {
              if (on) tabStorage()?.setItem(prepaymentReturnedKey(venueId), '1')
              else tabStorage()?.removeItem(prepaymentReturnedKey(venueId))
            } catch {
              // Nothing kept: the poll still finds where it stands.
            }
          },
        })
      },
    }),
    [venueId],
  )

  const checkNight = useCallback(
    (date: string) => {
      if (organizationId === null || venueId === null) return
      const query = new URLSearchParams({
        organization: organizationId,
        venue: venueId,
        night: date,
      })
      fetch(`/api/booking/night?${query}`, { cache: 'no-store' })
        .then(async (response) => {
          const parsed = BookingNightReplySchema.safeParse(await response.json())
          if (response.ok && parsed.success) setNight(parsed.data)
        })
        .catch(() => {})
    },
    [organizationId, venueId],
  )

  const seenPrepaymentMinor =
    prepaymentNow?.newMinor ?? shownPrepaymentMinor(loaded?.file ?? null, locale)
  const stepBack = useCallback(() => setConfirming(false), [])

  const send = useCallback(
    (form: BookingForm) => {
      if (organizationId === null || venueId === null) return
      actionId.current ??= crypto.randomUUID()
      const id = actionId.current
      setStage('sending')
      setRefusal(null)
      void (async () => {
        const tokens = turnstileTokens(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY)
        const humanToken = tokens === undefined ? null : await tokens(TURNSTILE_BOOKING_ACTION)
        const body: BookingRequest = {
          ...form,
          organization: organizationId as BookingRequest['organization'],
          venue: venueId as BookingRequest['venue'],
          actionId: id,
          ...(humanToken === null ? {} : { humanToken }),
          seenPrepaymentMinor,
        }
        try {
          const response = await fetch('/api/booking', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
          })
          const parsed = BookingReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          if (parsed.data.ok) {
            const confirmed = parsed.data.confirmed === true
            const handle = parsed.data.prepayment?.handle
            if (handle !== undefined) {
              // The club has the request; the card form holds its prepayment (#582).
              const next = { handle, confirmed }
              keepPrepayment(tabStorage(), venueId, next)
              setKept(next)
              setPrepayment('preparing')
              setStopped(null)
              setRefunded(false)
              setTerms(null)
              setStage('paying')
              return
            }
            // A booking that confirmed itself (#580) has its own answer screen.
            setStage(confirmed ? 'confirmed' : 'sent')
            return
          }
          if (parsed.data.refusal === 'price_changed') {
            setPrepaymentNow(parsed.data.change)
            setConfirming(true)
            setStage('form')
            return
          }
          setConfirming(false)
          setRefusal(parsed.data.refusal)
          // Somebody took the spot meanwhile: read the night again, so the plan shows it taken.
          if (parsed.data.refusal === 'spot_taken') checkNight(form.night)
        } catch {
          setRefusal('unavailable')
        }
        setStage('form')
      })()
    },
    [organizationId, venueId, checkNight, seenPrepaymentMinor],
  )

  const prepaymentTerms = useMemo(() => bookingPaymentTermsOf({ terms }, locale), [terms, locale])

  if (loaded === null) return undefined
  return {
    stage,
    refusal,
    night,
    checkNight,
    send,
    prepayment,
    prepaymentStopped: stopped,
    prepaymentRefunded: refunded,
    prepaymentTerms,
    payForm,
    prepaymentNow,
    prepaymentChange:
      confirming && prepaymentNow !== null ? prepaymentChangeViewOf(prepaymentNow, locale) : null,
    stepBack,
  }
}

/**
 * The host's side of a guest's own link (#579): the booking as the server says it, read from the
 * one narrow endpoint keyed by the token in its path, and its Cancel. Undefined without a token.
 * The page shows the booking cancelled only from the server's answer (D72). Exported for its tests.
 */
export function useGuestLinkBinding(
  loaded: LoadedBooking | null,
  token: string | undefined,
  /** The pay step kept a payment handle in the tab: the booking binding follows it now (#583). */
  onPaying: () => void,
  /** Bumped to read the booking again (after the card form, #583). */
  reread = 0,
): GuestLinkBinding | undefined {
  const [stage, setStage] = useState<GuestLinkStage>('loading')
  const [booking, setBooking] = useState<GuestLinkBooking | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [refusal, setRefusal] = useState<GuestLinkRefusal | null>(null)
  const [paying, setPaying] = useState(false)
  const [payFailed, setPayFailed] = useState(false)
  const [reads, setReads] = useState(0)
  // One action id per page: a Cancel sent again is the same Cancel.
  const actionId = useRef<string | null>(null)
  const organizationId = loaded?.organizationId ?? null
  const venueId = loaded?.venueId ?? null
  const endpoint = token === undefined ? null : `/api/booking/link/${encodeURIComponent(token)}`

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reads` only re-runs the read
  useEffect(() => {
    if (endpoint === null || organizationId === null || venueId === null) return
    let cancelled = false
    const query = new URLSearchParams({ organization: organizationId, venue: venueId })
    fetch(`${endpoint}?${query}`, { headers: STOPS_HEADERS, cache: 'no-store' })
      .then(async (response) => {
        if (cancelled) return
        if (response.status === 404) {
          setStage('gone')
          setBooking(null)
          return
        }
        const parsed = GuestLinkBookingSchema.safeParse(await response.json())
        if (cancelled) return
        if (!response.ok || !parsed.success) throw new Error('unreadable answer')
        setBooking(parsed.data)
        setStage('shown')
      })
      .catch(() => {
        if (!cancelled) setStage('failed')
      })
    return () => {
      cancelled = true
    }
  }, [endpoint, organizationId, venueId, reads, reread])

  const retry = useCallback(() => {
    setStage('loading')
    setReads((n) => n + 1)
  }, [])

  const cancel = useCallback(() => {
    if (endpoint === null || organizationId === null || venueId === null) return
    actionId.current ??= crypto.randomUUID()
    const id = actionId.current
    setCancelling(true)
    setRefusal(null)
    void (async () => {
      const tokens = turnstileTokens(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY)
      const humanToken = tokens === undefined ? null : await tokens(TURNSTILE_BOOKING_CANCEL_ACTION)
      const body: GuestCancelRequest = {
        organization: organizationId as GuestCancelRequest['organization'],
        venue: venueId as GuestCancelRequest['venue'],
        actionId: id,
        ...(humanToken === null ? {} : { humanToken }),
      }
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...STOPS_HEADERS },
          body: JSON.stringify(body),
          cache: 'no-store',
        })
        const parsed = GuestCancelReplySchema.safeParse(await response.json())
        if (!parsed.success) throw new Error('unreadable answer')
        if (parsed.data.ok) {
          setBooking(parsed.data.booking)
        } else if (parsed.data.refusal === 'link_unknown') {
          setStage('gone')
          setBooking(null)
        } else if (response.status === 409) {
          // The booking changed since the page read it (its night started, or the club answered
          // or cancelled it): read it again, so the page shows it as it stands and no dead button.
          // Only the night's own line is worded; any other state speaks for itself.
          setRefusal(parsed.data.refusal === 'night_started' ? 'night_started' : null)
          setReads((n) => n + 1)
        } else {
          setRefusal(parsed.data.refusal)
        }
      } catch {
        setRefusal('unavailable')
      }
      setCancelling(false)
    })()
  }, [endpoint, organizationId, venueId])

  // The pay step (#583): a new action id per tap, as each tap makes a new handle. The handle is
  // kept in the tab, and the booking page's own card form follows it from there.
  const confirmed = booking?.state === 'confirmed'
  const pay = useCallback(
    (receiptByEmail: boolean) => {
      if (endpoint === null || organizationId === null || venueId === null) return
      setPaying(true)
      setPayFailed(false)
      setRefusal(null)
      void (async () => {
        const tokens = turnstileTokens(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY)
        const humanToken = tokens === undefined ? null : await tokens(TURNSTILE_BOOKING_ACTION)
        const body: GuestPayRequest = {
          organization: organizationId as GuestPayRequest['organization'],
          venue: venueId as GuestPayRequest['venue'],
          actionId: crypto.randomUUID(),
          receiptByEmail,
          ...(humanToken === null ? {} : { humanToken }),
        }
        try {
          const response = await fetch(`${endpoint}/pay`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
          })
          const parsed = GuestPayReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          if (parsed.data.ok) {
            keepPrepayment(tabStorage(), venueId, {
              handle: parsed.data.prepayment.handle,
              confirmed,
            })
            onPaying()
          } else if (parsed.data.refusal === 'link_unknown') {
            setStage('gone')
            setBooking(null)
          } else if (response.status === 409) {
            // The booking or its prepayment changed since the page read it (the card is held, the
            // money recorded, the night started): read it again, so it shows as it stands.
            setReads((n) => n + 1)
          } else {
            setPayFailed(true)
          }
        } catch {
          setPayFailed(true)
        }
        setPaying(false)
      })()
    },
    [endpoint, organizationId, venueId, confirmed, onPaying],
  )

  if (token === undefined) return undefined
  return { stage, booking, cancelling, refusal, cancel, retry, pay, paying, payFailed }
}

/** The address of the page: the booking page's, or the guest's own link's when it has a token. */
function canonicalPath(address: GuestAddress, token: string | undefined): string {
  if (token === undefined) return guestBookingPath(address)
  try {
    return guestBookingLinkPath(address, token)
  } catch {
    // A token that is no token: the address stays as it was, and the page says the link opens nothing.
    return window.location.pathname
  }
}

export function BookingPage({
  address,
  token,
}: {
  readonly address: GuestAddress
  /** Set: the page is a guest's own link to his booking (#579). */
  readonly token?: string
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [search, setSearch] = useState('')
  const [browser, setBrowser] = useState<readonly string[]>([])
  const [now] = useState(() => new Date())
  const [Booking, setBooking] = useState<ComponentType<BookingHostProps> | null | undefined>(
    undefined,
  )
  const deps = useMemo<LoadDeps>(() => ({ fetch: (url) => fetch(url), base: CDN_BASE }), [])
  const organization = address.organization
  const venue = address.venue

  useEffect(() => {
    setSearch(window.location.search)
    setBrowser(navigator.languages?.length > 0 ? navigator.languages : [navigator.language])
  }, [])

  // The renderer's booking page, or null for a renderer that has none.
  useEffect(() => {
    let cancelled = false
    const load = bookingLoader(RENDERER.id)
    if (load === undefined) {
      setBooking(null)
      return
    }
    load().then(
      (component) => {
        if (!cancelled) setBooking(() => component)
      },
      () => {
        if (!cancelled) setPhase({ kind: 'error', reason: 'failed' })
      },
    )
    return () => {
      cancelled = true
    }
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only re-runs the load
  useEffect(() => {
    let cancelled = false
    setPhase({ kind: 'loading' })
    loadBooking(deps, { organization, venue }).then(
      (booking) => {
        if (!cancelled) setPhase({ kind: 'ready', booking })
      },
      (error: unknown) => {
        const reason = error instanceof GuestLoadError ? error.reason : 'failed'
        if (!cancelled) setPhase({ kind: 'error', reason })
      },
    )
    return () => {
      cancelled = true
    }
  }, [deps, organization, venue, attempt])

  const loaded = phase.kind === 'ready' ? phase.booking : null

  // The address corrects itself to the current names (D84), with no redirect.
  const canonicalOrganization = loaded?.canonical.organization ?? null
  const canonicalVenue = loaded?.canonical.venue ?? null
  useEffect(() => {
    if (canonicalOrganization === null || canonicalVenue === null) return
    const canonical = canonicalPath(
      { organization: canonicalOrganization, venue: canonicalVenue },
      token,
    )
    if (window.location.pathname === canonical) return
    const url = new URL(window.location.href)
    url.pathname = canonical
    window.history.replaceState(null, '', url)
  }, [canonicalOrganization, canonicalVenue, token])

  const snapshot = loaded?.snapshot ?? null
  const locale: Locale = chooseLocale({
    search,
    browser,
    remembered: null,
    available: snapshot?.locales.available ?? [],
    menuDefault: snapshot?.locales.default ?? null,
  })
  const view = useMemo(
    () =>
      snapshot === null
        ? null
        : buildViewModel(
            snapshot,
            null,
            buildContext({ locale, now, tableToken: null, manifest: RENDERER.manifest }),
          ),
    [snapshot, locale, now],
  )
  const booking = useMemo(() => {
    if (loaded === null || view === null) return null
    if (loaded.file === null) {
      // No file yet (never written since the page existed): the page takes no requests.
      return {
        locale: view.locale,
        venueName: view.menu.title?.text ?? '',
        on: false,
        nights: [],
        guestMay: 'night' as const,
        areas: [],
        plans: [],
        prepayment: null,
      }
    }
    return bookingViewOf(loaded.file, view.locale, now)
  }, [loaded, view, now])
  // The card form looks as the venue's General does (#258, D130), from the snapshot's view.
  const cardLook = useMemo(() => {
    if (view === null) return null
    const look = cardFormLookOf(view, plainFontStack)
    const fontFiles = fontFilesOf(
      typeof document === 'undefined' ? undefined : document,
      view.theme.font,
      fontVariableOfFamily(view.theme.font),
    )
    return fontFiles.length === 0 ? look : { ...look, fontFiles }
  }, [view])
  // A guest's link that started paying (#583) hands over to the booking binding's card form, and
  // is read again once the form is done.
  const [resume, setResume] = useState(0)
  const [reread, setReread] = useState(0)
  const onPaying = useCallback(() => setResume((n) => n + 1), [])
  const binding = useBookingBinding(loaded, cardLook, view?.locale ?? locale, resume)
  const guestLink = useGuestLinkBinding(loaded, token, onPaying, reread)
  const linkPaying = token !== undefined && binding?.stage === 'paying'
  const wasPaying = useRef(false)
  useEffect(() => {
    if (wasPaying.current && !linkPaying) setReread((n) => n + 1)
    wasPaying.current = linkPaying
  }, [linkPaying])
  // The paying screen of a link names the booking's own amount, which the club may have set apart
  // from the page's (a phone booking, a changed amount).
  const linkPrepayment = guestLink?.booking?.prepayment ?? null
  const prepaymentNow = binding?.prepaymentNow ?? null
  const payingBooking = useMemo(() => {
    if (booking === null) return null
    if (!linkPaying) {
      if (prepaymentNow === null) return booking
      return {
        ...booking,
        prepayment: prepaymentViewAfter(booking.prepayment, prepaymentNow, booking.locale),
      }
    }
    const amount =
      linkPrepayment === null
        ? (booking.prepayment?.amount ?? '')
        : guestLinkPrepaymentAmount(linkPrepayment, booking.locale)
    return {
      ...booking,
      on: true,
      prepayment: {
        amount,
        wording: booking.prepayment?.wording ?? null,
        refundWording: booking.prepayment?.refundWording ?? null,
        // The link asked about the receipt on its own pay step (#668): the paying screen draws no
        // form, so no tick here.
        receiptEmail: false,
      },
    }
  }, [booking, linkPaying, linkPrepayment, prepaymentNow])

  // The page around the template is ours, as on the menu page (globals.css).
  useEffect(() => {
    const root = document.documentElement
    root.dataset.guestPage = ''
    return () => {
      delete root.dataset.guestPage
    }
  }, [])

  const shownLocale = view?.locale ?? locale
  const lang = localeToBcp47(shownLocale)
  const guest = stringsFor(shownLocale).guest
  const words = stringsFor(shownLocale).booking
  const title = token === undefined ? words.title : stringsFor(shownLocale).bookingLink.title
  useEffect(() => {
    document.documentElement.lang = lang
    document.title = title
  }, [lang, title])

  if (phase.kind === 'error') {
    const text =
      phase.reason === 'unknown_venue'
        ? { title: guest.notFoundTitle, text: guest.notFoundText }
        : phase.reason === 'not_published'
          ? { title: guest.notPublishedTitle, text: guest.notPublishedText }
          : { title: guest.loadFailedTitle, text: guest.loadFailedText }
    return (
      <MenuNotice
        {...text}
        lang={lang}
        {...(phase.reason === 'unknown_venue'
          ? {}
          : { actionLabel: guest.retry, onAction: () => setAttempt((n) => n + 1) })}
      />
    )
  }
  if (Booking === null) {
    return <MenuNotice title={words.unavailableTitle} text={words.unavailableText} lang={lang} />
  }
  if (view === null || payingBooking === null || Booking === undefined || loaded === null) {
    return <MenuSkeleton label={guest.loading} lang={lang} />
  }
  return (
    <Booking
      view={view}
      booking={payingBooking}
      {...(guestLink !== undefined && !linkPaying
        ? { guestLink }
        : binding === undefined
          ? {}
          : { binding })}
      assetBase={CDN_BASE}
      fontStacks={FONT_STACKS}
      scheme={view.theme.scheme}
      legal={{ venue: loaded.publicId, privacyUrl: loaded.file?.privacy_url ?? null }}
    />
  )
}
