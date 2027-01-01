'use client'

// The host's side of the guest's song screen (#524): what the venue takes and his own requests
// (`GET /api/songs`), the search, the ask, the card step, the withdrawal and his own report on one
// of his requests (#530). Nothing here is a table: the venue is the page's own address (D170), and
// he is the server's cookie (D165).
//
// **Tonight's queue is a published file** (#525, rule 4): the room's list comes from
// `q/<venue id>.json` on the CDN and never from the database, read again on the cadence of the
// file's own cache rule. Adding an ask to one of its requests (#528) is a call of its own
// (`POST /api/songs/support`) with its own action id per request, so a lost answer costs nothing
// twice; his own card step follows it exactly as it follows an ask.
//
// **No local success (D72).** A request shows only once the server's own read says it is his; the
// ask's answer only starts the card step. The card step is followed by its handle (the page's
// secret, kept in this tab, never in an address) until the hold stands or ends.
//
// **A refused search is repeated once** when a read says the door is open (#1325). Once, because
// the search also refuses text it cannot accept while the door is open.
//
// The card form is mounted only through `connectors/card-forms` (D127). Nothing here estimates a
// time: the one clock it keeps is the form's own deadline, which the server states.

import type { SongQueueFile } from '@restro/core'
import {
  GUEST_STOPS_HEADER,
  GUEST_STOPS_KNOWN,
  type GuestSongRefusal,
  SONG_MIN_LETTERS,
  type SongAskReply,
  SongAskReplySchema,
  type SongChoice,
  SongOrderGreetingReplySchema,
  type SongPaymentReply,
  SongPaymentReplySchema,
  type SongPriceChange,
  type SongQueueView,
  type SongReportReason,
  SongReportReplySchema,
  type SongSearchStatus,
  SongSupportReplySchema,
  type SongsBinding,
  type SongsState,
  SongsStateSchema,
  SongWithdrawReplySchema,
  songQueueViewOf,
} from '@restro/shell'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { searchSongsAction } from '@/music/actions'
import { CDN_BASE } from '../../guest/cdn'
import { type TabStorage, tabStorage } from '../../guest/context'
import { type LoadDeps, loadSongQueueFile } from '../../guest/load'
import {
  CLOSED_POLL_MS,
  followReads,
  type ReadLedger,
  STATE_POLL_MS,
  spendRead,
  wantsClosedRead,
  wantsRead,
} from './keep-reading'

/** How long the page waits after the last keystroke before it searches. */
const TYPING_PAUSE_MS = 350
/** How often it asks how a card step stands while one is open. */
const PAYMENT_POLL_MS = 2_000
/**
 * How often the room's queue file is read (#528). The file's own cache rule is fifteen seconds and
 * the worker writes it at most once every five (`SONG_QUEUE_MERGE_SECONDS`), so reading it faster
 * than this only costs the CDN a round trip and tells a phone nothing new.
 */
const QUEUE_POLL_MS = 15_000

/** How long a read of the song state may take before it is given up. */
const STATE_READ_LIMIT_MS = 10_000

/**
 * Each venue's state reads, one after another. A read with no session cookie is answered with a new
 * one (issue 1422), so of two that overlap the later answer would replace the cookie the guest has
 * since asked under. Kept by the module and not by the page: leaving the page and opening it again
 * must not start a second read beside the first.
 */
const stateReads = new Map<string, Promise<unknown>>()

function inTurn<T>(venueId: string, read: () => Promise<T>): Promise<T> {
  const next = (stateReads.get(venueId) ?? Promise.resolve()).then(read)
  stateReads.set(
    venueId,
    next.catch(() => undefined),
  )
  return next
}

/** One read of the song state, aborted at its limit so it never holds up the reads behind it. */
async function readState(url: string): Promise<{ readonly ok: boolean; readonly body: unknown }> {
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(), STATE_READ_LIMIT_MS)
  try {
    const response = await fetch(url, {
      headers: { [GUEST_STOPS_HEADER]: GUEST_STOPS_KNOWN },
      cache: 'no-store',
      signal: limit.signal,
    })
    return { ok: response.ok, body: await response.json() }
  } finally {
    clearTimeout(timer)
  }
}

const HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/
const keptKey = (venueId: string) => `restro.songs.payment.${venueId}`
const returnedKey = (venueId: string) => `restro.songs.payment.returned.${venueId}`

interface KeptPayment {
  readonly requestId: string
  readonly handle: string
}

function readKept(storage: TabStorage | null, venueId: string): KeptPayment | null {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(keptKey(venueId)) ?? 'null')
    if (typeof parsed !== 'object' || parsed === null) return null
    const { requestId, handle } = parsed as Record<string, unknown>
    if (typeof requestId !== 'string' || typeof handle !== 'string') return null
    return HANDLE_PATTERN.test(handle) ? { requestId, handle } : null
  } catch {
    return null
  }
}

function writeKept(storage: TabStorage | null, venueId: string, kept: KeptPayment | null): void {
  try {
    if (kept === null) storage?.removeItem(keptKey(venueId))
    else storage?.setItem(keptKey(venueId), JSON.stringify(kept))
  } catch {
    // Nothing kept: this page still follows the payment until it is reloaded.
  }
}

/**
 * Everything the face's screen draws and does (the shell's `SongsBinding`), and what the page needs
 * to mount the card form: the form's own two calls (`cardReturned`, `markRedirect`). The slot the
 * face receives is made from these by `use-song-pay-form.ts`.
 */
export interface Songs extends Omit<SongsBinding, 'payForm'> {
  /** Called by the card form when the guest is back from a redirect or the form confirmed. */
  readonly cardReturned: () => void
  readonly markRedirect: (on: boolean) => void
}

/** The song screen's state for one venue. */
export function useSongs(
  ids: { readonly organization: string; readonly venue: string } | null,
): Songs {
  const organization = ids?.organization ?? null
  const venue = ids?.venue ?? null
  const [stage, setStage] = useState<Songs['stage']>('loading')
  const [state, setState] = useState<SongsState | null>(null)
  const [reads, setReads] = useState(0)
  const [query, setQuery] = useState('')
  const [searchStatus, setSearchStatus] = useState<SongSearchStatus>('idle')
  const [hits, setHits] = useState<readonly SongChoice[]>([])
  const [narrowed, setNarrowed] = useState<Songs['narrowed']>(false)
  const [wider, setWider] = useState(0)
  const [picked, setPicked] = useState<SongChoice | null>(null)
  const [name, setName] = useState('')
  // The optional address the payment provider sends its own confirmation of the payment to (D189
  // point 1). It lives beside the name and is sent the same way: left out of the body entirely when
  // he leaves it empty, never as null or an empty string.
  const [email, setEmail] = useState('')
  // One field for one order (D203): a greeting is its own order wherever it is reached from, so
  // there is one place its words live and one send that takes them.
  const [greetingWords, setGreetingWords] = useState('')
  const [asking, setAsking] = useState(false)
  const [refusal, setRefusal] = useState<GuestSongRefusal | null>(null)
  /** The last send's price is not the one its button showed: both amounts, to confirm (D222). */
  const [priceChange, setPriceChange] = useState<SongPriceChange | null>(null)
  const [joined, setJoined] = useState<string | null>(null)
  // The song the last tap found already in the DJ's set (D200), by the provider's ref: the one
  // thing the page cannot work out for itself, the published queue carrying no song id. It is the
  // command's own answer and not a local success (D72): the tap was taken, and what it says is
  // that nothing was taken for the song.
  const [withDj, setWithDj] = useState<string | null>(null)
  // The request that tap recorded, which is the song the offer's greeting asks to be read with
  // (D203): the shortcut opens the greeting order with that song already chosen, so the page holds
  // its id until the order is sent. It is kept beside `withDj` and not on it, because the face
  // compares that one with the chosen song's own ref, and the page has only the song until the tap
  // answers.
  const [withDjRequest, setWithDjRequest] = useState<string | null>(null)
  const [withdrawing, setWithdrawing] = useState<string | null>(null)
  const [queueFile, setQueueFile] = useState<SongQueueFile | null>(null)
  const [queueReads, setQueueReads] = useState(0)
  const [supporting, setSupporting] = useState<string | null>(null)
  const [reporting, setReporting] = useState<string | null>(null)
  const [reportRefusal, setReportRefusal] = useState<SongsBinding['reportRefusal']>(null)
  const [kept, setKept] = useState<KeptPayment | null>(null)
  const [reply, setReply] = useState<SongPaymentReply | null>(null)
  const returned = useRef(false)
  const [nudge, setNudge] = useState(0)
  // One action id per tap that is still unanswered: the same tap again is the same request.
  const actionId = useRef<string | null>(null)
  /** What the last send under that id was: anything else is a new send, with a new id. */
  const sentAs = useRef<string | null>(null)
  /** The same, per request they are adding an ask to: one unanswered second ask each (#528). */
  const supportActions = useRef(new Map<string, string>())
  /** The same, per request he reports: the same tap again is the same report (#530). */
  const reportActions = useRef(new Map<string, string>())
  const widerNext = useRef(false)
  /** What each of their requests has left of its wait, and whether any still has some (#1323). */
  const ledger = useRef<ReadLedger>(new Map())
  const [going, setGoing] = useState(false)
  const [closedSpent, setClosedSpent] = useState(0)
  const closedGoing = wantsClosedRead(state?.door, closedSpent)
  /** The text last refused, and whether its one automatic search is used up (#1325). */
  const refused = useRef<{ readonly text: string; retried: boolean } | null>(null)
  const [again, setAgain] = useState(0)
  const lastReturn = useRef(Number.NEGATIVE_INFINITY)

  const refresh = useCallback(() => setReads((n) => n + 1), [])
  const refreshQueue = useCallback(() => setQueueReads((n) => n + 1), [])
  const files = useMemo<LoadDeps>(() => ({ fetch: (url) => fetch(url), base: CDN_BASE }), [])

  // Tonight's queue, from the published file every phone in the room reads (#525, rule 4). No file
  // is "nothing is waiting", never an error; a read that fails leaves the list as it was.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `queueReads` only re-runs the read
  useEffect(() => {
    if (venue === null) return
    let alive = true
    loadSongQueueFile(files, venue).then(
      (file) => {
        if (alive) setQueueFile(file)
      },
      () => {
        // The next read tries again.
      },
    )
    return () => {
      alive = false
    }
  }, [files, venue, queueReads])

  useEffect(() => {
    if (venue === null) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') refreshQueue()
    }, QUEUE_POLL_MS)
    return () => clearInterval(timer)
  }, [venue, refreshQueue])

  // Which of the room's requests this phone already asked for is their own reading's to say, so
  // the queue's view is built from both and never from a local success (D72, D166).
  const queue = useMemo<SongQueueView | null>(
    () => (queueFile === null ? null : songQueueViewOf(queueFile, state?.mine ?? [])),
    [queueFile, state],
  )

  // What the venue takes and his own requests.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reads` only re-runs the read
  useEffect(() => {
    if (organization === null || venue === null) return
    let alive = true
    const query = new URLSearchParams({ organization, venue })
    // A read that a newer one has replaced before its turn came is not sent at all.
    inTurn(venue, async () => (alive ? await readState(`/api/songs?${query}`) : null))
      .then((response) => {
        if (response === null || !alive) return
        const parsed = SongsStateSchema.safeParse(response.body)
        if (response.ok && parsed.success) {
          const read = parsed.data
          setState(read)
          ledger.current = followReads(ledger.current, read.mine)
          setGoing(wantsRead(ledger.current))
          setStage('ready')
          if (read.door !== 'closed') setClosedSpent(0)
          const turnedAway = refused.current
          if (turnedAway !== null) {
            if (read.door !== 'open') turnedAway.retried = false
            else if (!turnedAway.retried) {
              turnedAway.retried = true
              setAgain((n) => n + 1)
            }
          }
          // A row that now reads a report back has had its answer, so a refusal left on it is
          // stale: the row shows the report alone. The face also refuses to draw one beside a
          // report it can see, because a render-time truth cannot race this read (#530).
          setReportRefusal((now) =>
            now !== null && read.mine.some((row) => row.id === now.requestId && row.report !== null)
              ? null
              : now,
          )
        } else setStage((now) => (now === 'ready' ? now : 'failed'))
      })
      .catch(() => {
        if (alive) setStage((now) => (now === 'ready' ? now : 'failed'))
      })
    return () => {
      alive = false
    }
  }, [organization, venue, reads])

  // Their requests are read again while the line of any can still change (a place moves, the DJ
  // takes it, the payment ends): how long for each is `keep-reading`'s rule.
  useEffect(() => {
    if (!going) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      ledger.current = spendRead(ledger.current)
      setGoing(wantsRead(ledger.current))
      refresh()
    }, STATE_POLL_MS)
    return () => clearInterval(timer)
  }, [going, refresh])

  // A closed door, where the reads above are not running already.
  useEffect(() => {
    if (!closedGoing || going) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      setClosedSpent((n) => n + 1)
      refresh()
    }, CLOSED_POLL_MS)
    return () => clearInterval(timer)
  }, [closedGoing, going, refresh])

  // Coming back to the page reads at once: the door, or the venue's answer to a report.
  useEffect(() => {
    if (venue === null) return
    const back = () => {
      if (document.visibilityState !== 'visible') return
      if (Date.now() - lastReturn.current < STATE_POLL_MS) return
      lastReturn.current = Date.now()
      setClosedSpent(0)
      refresh()
    }
    document.addEventListener('visibilitychange', back)
    return () => document.removeEventListener('visibilitychange', back)
  }, [venue, refresh])

  // A card step this tab is following (a reload, or back from the bank's check).
  useEffect(() => {
    if (venue === null) return
    const storage = tabStorage()
    try {
      if (storage?.getItem(returnedKey(venue)) !== null) returned.current = true
      storage?.removeItem(returnedKey(venue))
    } catch {
      // Nothing kept: the poll still finds where it stands.
    }
    setKept(readKept(storage, venue))
  }, [venue])

  // Asks how the hold stands until it settles; `returned` tells the server the guest is back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `nudge` only re-runs the ask
  useEffect(() => {
    if (kept === null || organization === null || venue === null) return
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const query = new URLSearchParams({ organization, venue })
    const forget = () => {
      writeKept(tabStorage(), venue, null)
      setKept(null)
      setReply(null)
      refresh()
    }
    const ask = async () => {
      try {
        const response = await fetch(`/api/songs/payment?${query}`, {
          method: returned.current ? 'POST' : 'GET',
          headers: { 'X-Restro-Payment': kept.handle },
          cache: 'no-store',
        })
        returned.current = false
        if (!alive) return
        if (response.status === 404) return forget()
        const parsed = SongPaymentReplySchema.safeParse(await response.json())
        if (!alive) return
        if (response.ok && parsed.success) {
          setReply(parsed.data)
          if (parsed.data.state !== 'preparing' && parsed.data.state !== 'form') return forget()
        }
      } catch {
        // The next ask tries again.
      }
      if (alive) timer = setTimeout(() => void ask(), PAYMENT_POLL_MS)
    }
    void ask()
    return () => {
      alive = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [kept, organization, venue, nudge, refresh])

  // The search: three letters, a short pause, one call; a newer one cancels the older answer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `wider` and `again` re-run it by hand
  useEffect(() => {
    const typed = query.trim()
    if (refused.current?.text !== typed) refused.current = null
    if (organization === null || venue === null) return
    if (typed.length < SONG_MIN_LETTERS) {
      setSearchStatus('idle')
      setHits([])
      return
    }
    let alive = true
    const asWider = widerNext.current
    widerNext.current = false
    const timer = setTimeout(
      () => {
        setSearchStatus('searching')
        searchSongsAction({
          organization,
          venue,
          query: typed,
          ...(asWider ? { wider: true } : {}),
        }).then(
          (answer) => {
            if (!alive) return
            if (!answer.ok) {
              setHits([])
              setSearchStatus('closed')
              refused.current ??= { text: typed, retried: false }
              // What the page shows of the door may be out of date.
              refresh()
              return
            }
            refused.current = null
            setHits(
              answer.answer.songs.map((song) => ({
                providerRef: song.providerRef,
                title: song.title,
                artist: song.artist,
              })),
            )
            // Which line the screen says, not how it was narrowed: the network's brake lifts on its
            // own, every other reason holds until the night is over (#963).
            setNarrowed(
              answer.answer.narrowed === null
                ? false
                : answer.answer.narrowed === 'too_many_searches'
                  ? 'forNow'
                  : 'tonight',
            )
            setSearchStatus('done')
          },
          () => {
            if (alive) setSearchStatus('failed')
          },
        )
      },
      asWider ? 0 : TYPING_PAUSE_MS,
    )
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [query, organization, venue, wider, again, refresh])

  const searchWider = useCallback(() => {
    widerNext.current = true
    setWider((n) => n + 1)
  }, [])

  const pick = useCallback((song: SongChoice | null) => {
    setPicked(song)
    setRefusal(null)
    setPriceChange(null)
    setJoined(null)
    // Another song is another decision: the offer the DJ's set made on the last one goes with it.
    setWithDj(null)
    setWithDjRequest(null)
    actionId.current = null
  }, [])

  const stepBack = useCallback(() => setPriceChange(null), [])

  /**
   * The action id for a send of a song or a greeting. A lost answer and then the same send again
   * keeps it; another kind of send, song, choice, words or attached song does not, as the old id
   * would be answered with what the first send made (issue 1422). The receipt email is left out,
   * and so is the amount the button showed: a send the server took already is answered as it was
   * then, whatever the price is now (D222).
   */
  const idFor = useCallback((what: readonly (string | boolean | null)[]): string => {
    const send = JSON.stringify(what)
    if (sentAs.current !== send) actionId.current = null
    sentAs.current = send
    actionId.current ??= crypto.randomUUID()
    return actionId.current
  }, [])

  // The ask of a song, and nothing else: a greeting is its own order with its own send (D203).
  const send = useCallback(
    (what: {
      readonly providerRef: string
      readonly free?: boolean
      readonly seenMinor: number
    }) => {
      // Nothing is sent before a read has answered: its answer is what carries the session cookie.
      if (organization === null || venue === null || state === null) return
      const id = idFor(['song', what.providerRef, what.free === true])
      setAsking(true)
      setRefusal(null)
      // The question stays while its confirmation is sent; any other send closes it.
      setPriceChange((now) => (now?.send === 'ask' ? now : null))
      void (async () => {
        try {
          const response = await fetch('/api/songs/ask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              organization,
              venue,
              actionId: id,
              providerRef: what.providerRef,
              ...(name.trim() === '' ? {} : { guestName: name.trim() }),
              // A free request has no payment to confirm, so no address goes with it (D189 point 8a).
              ...(email.trim() === '' || what.free === true ? {} : { receiptEmail: email.trim() }),
              ...(what.free === true ? { free: true } : {}),
              seenMinor: what.seenMinor,
            }),
            cache: 'no-store',
          })
          const parsed = SongAskReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          const answer: SongAskReply = parsed.data
          if (answer.ok) {
            setPriceChange(null)
            setJoined(answer.supported ? answer.songRequestId : null)
            // **The DJ already has this song** (D200): nothing was taken for it, and a greeting is
            // what is offered in its place — an ordinary greeting order with that song chosen to be
            // read with (D203). The chosen song stays on the screen so the offer can be made on it,
            // with anything they had typed still in the greeting's field, where they can see it
            // before they send it.
            if (answer.withDj) {
              setWithDj(what.providerRef)
              setWithDjRequest(answer.songRequestId)
            }
            if (answer.payment !== null) {
              const next = { requestId: answer.songRequestId, handle: answer.payment.handle }
              writeKept(tabStorage(), venue, next)
              setReply(null)
              setKept(next)
            }
            if (!answer.withDj) {
              setPicked(null)
              setQuery('')
            }
            actionId.current = null
            refresh()
          } else {
            if (answer.refusal === 'price_changed') {
              setPriceChange({ ...answer.change, send: 'ask', songRequestId: null })
            } else {
              setPriceChange(null)
              setRefusal(answer.refusal)
            }
            actionId.current = null
            // Read the state again, so the form shows what is true now. A refused free ask (the
            // song went paid-live, or the venue shut the door, after this screen was read) says
            // "ask for it at the price": that is only true if the choice is gone from the form,
            // not still showing Free selected for the guest to send and be refused again.
            refresh()
          }
        } catch {
          // The answer was lost: the same tap again, with the same choice, is the same request (the
          // action id stays).
          setRefusal('unavailable')
        }
        setAsking(false)
      })()
    },
    [organization, venue, state, name, email, refresh, idFor],
  )

  const ask = useCallback(
    (options: { readonly free?: boolean; readonly seenMinor: number }) => {
      if (picked === null) return
      send({
        providerRef: picked.providerRef,
        ...(options.free === true ? { free: true } : {}),
        seenMinor: options.seenMinor,
      })
    },
    [picked, send],
  )

  /**
   * Orders the greeting (D203): `POST /api/songs/order-greeting` with the words, and at most one of
   * the guest's own songs tonight to be read with. One send for every road to a greeting, the offer
   * a tap on a song the DJ already has carried back included (D200) — there is one greeting order,
   * so there is one call.
   *
   * **The attachment is the host's to remember.** The face sends none from the shortcut's panel, so
   * the song the tap recorded is put on the order here; a song the guest picks for themselves, or
   * their choice of none (`null`), is passed in and wins. What a greeting costs is the command's
   * own read of the venue's price (D197); the amount the button showed goes along only to be
   * compared with it (D222).
   *
   * What comes back is a handle or nothing: nothing where the venue gives greetings away, and then
   * no card step opens. The address the guest left goes with it where they left one; **whether it is
   * kept is the command's decision**, which drops it for a greeting the venue gives away (D189
   * point 8a), so this does not depend on the screen having hidden the field.
   */
  const orderGreeting = useCallback(
    (attachedToId: string | null | undefined, seenMinor: number) => {
      if (organization === null || venue === null || state === null) return
      const words = greetingWords.trim()
      if (words === '') return
      // `null` is the guest's own "no song"; only a send that says nothing takes the tap's song.
      const attachment = attachedToId === undefined ? withDjRequest : attachedToId
      // An order whose answer was lost cannot be paid for, so a changed one is never a second
      // charge: its handle was only ever in that answer.
      const id = idFor(['greeting', words, attachment])
      setAsking(true)
      setRefusal(null)
      setPriceChange((now) => (now?.send === 'greeting' ? now : null))
      void (async () => {
        try {
          const response = await fetch('/api/songs/order-greeting', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              organization,
              venue,
              actionId: id,
              greetingText: words,
              ...(attachment === null ? {} : { attachedToId: attachment }),
              ...(email.trim() === '' ? {} : { receiptEmail: email.trim() }),
              seenMinor,
            }),
            cache: 'no-store',
          })
          const parsed = SongOrderGreetingReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          const answer = parsed.data
          if (answer.ok) {
            if (answer.payment !== null) {
              const next = { requestId: answer.songRequestId, handle: answer.payment.handle }
              writeKept(tabStorage(), venue, next)
              setReply(null)
              setKept(next)
            }
            // The order has been taken, so the step is left as the ask leaves it: the greeting shows
            // itself from the host's own read of it and from nothing local (D72).
            setGreetingWords('')
            setPriceChange(null)
            setWithDj(null)
            setWithDjRequest(null)
            setPicked(null)
            setQuery('')
            actionId.current = null
            refresh()
          } else {
            if (answer.refusal === 'price_changed') {
              setPriceChange({ ...answer.change, send: 'greeting', songRequestId: null })
            } else {
              setPriceChange(null)
              setRefusal(answer.refusal)
            }
            actionId.current = null
            // The state again, so what the screen offers is true now: the song they chose to be
            // read with may have been played or ended while these words were being typed. Their
            // words stay in the field, which is the refusal's own promise (D203).
            refresh()
          }
        } catch {
          // The answer was lost: the same send again is the same order (the action id stays).
          setRefusal('unavailable')
        }
        setAsking(false)
      })()
    },
    [organization, venue, state, email, greetingWords, withDjRequest, refresh, idFor],
  )

  const withdraw = useCallback(
    (songRequestId: string) => {
      if (organization === null || venue === null) return
      setWithdrawing(songRequestId)
      setRefusal(null)
      void (async () => {
        try {
          const response = await fetch('/api/songs/withdraw', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ organization, venue, songRequestId }),
            cache: 'no-store',
          })
          const parsed = SongWithdrawReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          if (!parsed.data.ok) setRefusal(parsed.data.refusal)
          refresh()
        } catch {
          setRefusal('unavailable')
        }
        setWithdrawing(null)
      })()
    },
    [organization, venue, refresh],
  )

  /**
   * Adds their ask to a request somebody else asked for, at the venue's current price (#528, row
   * 1.5, D197). One action id per request, kept until the server answers: a lost answer tapped
   * again is the same second ask and takes money once (D58). Their card step follows it as an
   * ask's does.
   */
  const support = useCallback(
    (songRequestId: string, seenMinor: number) => {
      if (organization === null || venue === null || state === null) return
      let actionId = supportActions.current.get(songRequestId)
      if (actionId === undefined) {
        actionId = crypto.randomUUID()
        supportActions.current.set(songRequestId, actionId)
      }
      setSupporting(songRequestId)
      setRefusal(null)
      setPriceChange((now) => (now?.songRequestId === songRequestId ? now : null))
      void (async () => {
        try {
          const response = await fetch('/api/songs/support', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              organization,
              venue,
              actionId,
              songRequestId,
              ...(name.trim() === '' ? {} : { guestName: name.trim() }),
              ...(email.trim() === '' ? {} : { receiptEmail: email.trim() }),
              seenMinor,
            }),
            cache: 'no-store',
          })
          const parsed = SongSupportReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          const answer = parsed.data
          supportActions.current.delete(songRequestId)
          if (answer.ok) {
            setPriceChange(null)
            if (answer.payment !== null) {
              const next = { requestId: answer.songRequestId, handle: answer.payment.handle }
              writeKept(tabStorage(), venue, next)
              setReply(null)
              setKept(next)
            }
            refresh()
            refreshQueue()
          } else if (answer.refusal === 'price_changed') {
            setPriceChange({ ...answer.change, send: 'support', songRequestId })
            // The price every other row shows is read again with it.
            refresh()
          } else {
            setPriceChange(null)
            setRefusal(answer.refusal)
          }
        } catch {
          // The answer was lost: the same tap again is the same second ask (the action id stays).
          setRefusal('unavailable')
        }
        setSupporting(null)
      })()
    },
    [organization, venue, state, name, email, refresh, refreshQueue],
  )

  /**
   * Reports a problem with one of his own requests (#530, row 1.18): one reason from the fixed list,
   * one tap, nothing typed. One action id per request, kept until the server answers, exactly as
   * `support` keeps one: a tap repeated because the answer was lost is **the same report**, which
   * the command answers back (`repeated: true`) instead of filing a second one. That is why the
   * screen's reason buttons need no `disabled` while one is in flight — do not add it, because a
   * disabled button loses the focus the guest put on it.
   *
   * The row itself changes only once the server's own read says so (D72): nothing local is drawn
   * here, so a refusal is all this call ever sets on the screen, and it names the request it is
   * about, because every code of the report's list is about one request.
   */
  const report = useCallback(
    (songRequestId: string, reason: SongReportReason) => {
      if (organization === null || venue === null) return
      let actionId = reportActions.current.get(songRequestId)
      if (actionId === undefined) {
        actionId = crypto.randomUUID()
        reportActions.current.set(songRequestId, actionId)
      }
      setReporting(songRequestId)
      setReportRefusal(null)
      void (async () => {
        try {
          const response = await fetch('/api/songs/report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ organization, venue, actionId, songRequestId, reason }),
            cache: 'no-store',
          })
          const parsed = SongReportReplySchema.safeParse(await response.json())
          if (!parsed.success) throw new Error('unreadable answer')
          reportActions.current.delete(songRequestId)
          if (!parsed.data.ok) {
            setReportRefusal({ requestId: songRequestId, code: parsed.data.refusal })
          }
          // The row draws the report from the server's read and from nothing else (D72), so a
          // refreshed reading follows every answer, the refused ones included: a `report_open`
          // means the server already holds his report, and that read is what brings it back.
          refresh()
        } catch {
          // The answer was lost: the same tap again is the same report (the action id stays).
          setReportRefusal({ requestId: songRequestId, code: 'unavailable' })
        }
        setReporting(null)
      })()
    },
    [organization, venue, refresh],
  )

  const cardReturned = useCallback(() => {
    returned.current = true
    setNudge((n) => n + 1)
  }, [])

  const markRedirect = useCallback(
    (on: boolean) => {
      if (venue === null) return
      try {
        if (on) tabStorage()?.setItem(returnedKey(venue), '1')
        else tabStorage()?.removeItem(returnedKey(venue))
      } catch {
        // Nothing kept: the poll still finds where it stands.
      }
    },
    [venue],
  )

  return {
    stage,
    state,
    retry: () => {
      setStage('loading')
      refresh()
      refreshQueue()
    },
    query,
    setQuery,
    searchStatus,
    hits,
    narrowed,
    searchWider,
    picked,
    pick,
    name,
    setName,
    email,
    setEmail,
    greetingWords,
    setGreetingWords,
    orderGreeting,
    ask,
    asking,
    refusal,
    priceChange,
    stepBack,
    joined,
    withDj,
    withDjRequest,
    withdraw,
    withdrawing,
    queue,
    support,
    supporting,
    report,
    reporting,
    reportRefusal,
    payment: kept === null ? null : { requestId: kept.requestId, reply },
    cardReturned,
    markRedirect,
  }
}
