// What a guest's phone does: ask for a song or a greeting, ask for one somebody else already asked
// for, and take their own ask back (ticket #521; D162, D163, D165, D166, D169, D170).
//
// Three things in here are the shape of the whole feature, and each is a decision, not a choice of
// mine:
//
// - **A second ask for the same song is added to the request already there, not made a second
//   request** (D166). One song has one live request a night (`song_requests_live_song_unique`), and
//   each guest is their own row with their own payment (decision log row 1.10a: "payments as their
//   own rows, plural, from the first commit"). So `ask` falls through to `support` when the night
//   already holds that song, and the price is never multiplied into one bigger number.
// - **A request carries no table** (D170, decision log row 1.8), although the session does know
//   one. The venue arrives with the menu page the guest already has; nothing here reads a table, a
//   sitting or a bill, and the write-target guard fails the build if it ever does.
// - **Identity is D121's guest session and nothing else** (D165, row 1.14). Only the sha-256 of the
//   cookie is stored, never the cookie: a stolen hash reads nothing, and an invented one matches no
//   row. There is no account, no profile and no name the guest did not type (D162).
//
// No provider is called from here (rule 7, D127): a paid request writes its payment row in state
// `priced` and owes the worker the hold (`stx.owePaymentStep`).

import { payments, songRequests, songSupports } from '@restro/db'
import { and, eq, isNull, sql } from 'drizzle-orm'

import { newId } from '../../ids'
import type { ServiceTx } from '../definition'
import { accepted, type ServiceResult } from '../results'
import {
  cooldownOf,
  currentSongPrice,
  fillAwaitingSet,
  leaveAwaitingSet,
  lockLiveRequestForSong,
  lockRequestOnItsNight,
  lockSongNight,
  readSong,
  readSongSettings,
  refuse,
  restateReleaseWindow,
  restateStandingMoney,
  type SongNight,
  type SongPrice,
  type SongRequest,
  type SongSettings,
  songPaymentAccountOf,
  supportOf,
  supportsOf,
} from './rows'

/** What a guest's phone sends to ask for a song or a greeting. */
export interface AskSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songId?: string
  readonly greetingText?: string
  readonly guestName?: string | null
  readonly free?: boolean
  /**
   * The address the payment provider sends its own confirmation of the payment to, where this guest
   * left one (D189 points 1 and 2); null for none, which is the ordinary case. Kept on their
   * `song_supports` row only until the hold ends (D189 point 8b).
   */
  readonly receiptEmail?: string | null
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as a
   * booking's prepayment takes one. The handle itself is the page's secret, given to it once and
   * never stored; only this hash reaches us. Null on a free request, which opens no payment.
   */
  readonly handleHash?: string | null
}

/** What a guest's phone sends to ask for a song somebody else already requested. */
export interface SupportSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly guestName?: string | null
  /** The address the provider sends its own confirmation to, where he left one (D189 point 1). */
  readonly receiptEmail?: string | null
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as a
   * booking's prepayment takes one. The handle itself is the page's secret, given to it once and
   * never stored; only this hash reaches us. Null on a free request, which opens no payment.
   */
  readonly handleHash?: string | null
}

/** What a guest's phone sends to take their own ask back. */
export interface WithdrawSongRequest {
  readonly sessionHash: string
  readonly songRequestId: string
}

/**
 * Asks for a song, or for a greeting (D169's two kinds: tied to a song, or free-standing). A repeat
 * of the same tap answers with the request it already made, which is what makes a lost answer on a
 * phone harmless: the action id sits on whichever row the tap wrote — the request, or the
 * `song_supports` row when the song was already asked for and the ask fell through to one
 * (`requestOfAction`, #751).
 */
export async function askSongRequest(
  stx: ServiceTx,
  command: AskSongRequest,
): Promise<ServiceResult> {
  const repeat = await requestOfAction(stx, command.actionId)
  if (repeat !== null) {
    // `repeated` says this answer wrote nothing: no second request, and no payment row, so the
    // door above it knows not to hand out a payment handle that would name nothing (#528).
    return accepted(command.actionId, {
      details: { songRequestId: repeat.id, status: repeat.status, repeated: true },
    })
  }
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const night = await lockSongNight(stx, stx.serviceDate)
  if (night === null || !night.requestsOpen) return refuse('requests_closed')

  const kind = command.songId === undefined ? 'greeting' : 'song'
  const hasGreeting = command.greetingText !== undefined
  if (kind === 'greeting' && !hasGreeting) return refuse('invalid_command')
  if (hasGreeting) {
    const allowed = kind === 'song' ? settings.tiedGreetingsOn : settings.freeStandingGreetingsOn
    if (!allowed) return refuse('greetings_off')
  }

  // **The second door is the venue's to open, and it is checked first** (D162, #992): before the
  // join below, so that a free ask can never reach a live request by way of a venue that has not
  // opened it. The price-less path never meets this refusal: `free_requests_on` is off by default
  // (D171), so gating the whole of `free` on it would shut the venue D196 opens.
  //
  // **Songs only** (Martin 12-07): a greeting sent on its own keeps its own price whatever the
  // door says, and a venue that gives those away does it with its own switch, not this one. So the
  // flag on a greeting with no song is refused as the door being shut is.
  if (command.free === true && (kind === 'greeting' || !settings.freeRequestsOn)) {
    return refuse('free_not_allowed')
  }

  // The song already asked for tonight: this guest asks for it too instead (D166). Their greeting
  // cannot ride on somebody else's song, because a tied greeting is read with the song it is tied
  // to and one mark covers both (D169) — they send a free-standing one if they want words of
  // their own.
  if (command.songId !== undefined) {
    const song = await readSong(stx, command.songId)
    if (song === null) return refuse('song_missing')
    const live = await lockLiveRequestForSong(stx, stx.serviceDate, command.songId)
    if (live !== null) {
      // **A song the DJ already has is backed on either door, and words may be bought with it**
      // (D200, Martin 12-09: "Every song with DJ"). Both guards below protect the paid block, and a
      // song in the DJ's set has no place in that block at all (D164), so neither has anything left
      // to protect there: the two doors lead to the same answer, and the greeting offered in the
      // song's place is the one greeting a guest may send on somebody else's song.
      const withDj = live.status === 'with_dj'
      // **No free choice on a song somebody has paid for** (Martin 12-07, #992). The screen offers
      // none, and says nothing about why, because a line saying another guest paid would tell this
      // one about their money (D162). A free ask that still arrives (the request went live after
      // the guest's screen was read) is refused rather than turned into a paid join: the guest
      // asked for nothing to be taken, so no card step may open on it. The paid join stays open to
      // them with `free` left out. **Only while the song is still waiting**: there it would take
      // the front of the paid block without paying for it, which is what the refusal is for.
      if (command.free === true && !live.isFree && !withDj) return refuse('free_not_allowed')
      // A guest never adds words to a song still waiting: a tied greeting is read with the song it
      // is tied to and one mark covers both (D169), so the asker's is the song's one greeting. On a
      // song the DJ already has there is nothing left to buy for the song, and a greeting is what
      // is sold instead (D199, D200) — on this guest's own row, with its own state.
      if (hasGreeting && !withDj) return refuse('already_supporting')
      return await addSupport(stx, night, settings, live, {
        actionId: command.actionId,
        sessionHash: command.sessionHash,
        guestName: command.guestName ?? null,
        receiptEmail: command.receiptEmail ?? null,
        handleHash: command.handleHash ?? null,
        // **The door this guest chose, which is this path's and not the join path's** (D199). The
        // screen offered both on a song with a live free request, and the paid one sends no flag;
        // taking that as the row's kind is what joined them free and took nothing (#1013).
        freeDoor: command.free === true,
        // **A tap carries words, and sells none of them** (D200: "Nothing is held and no card step
        // opens. The tap is a refusal carrying an offer, so a guest with a saved card is not
        // charged on one tap"). The guest's screen cannot know the DJ has this song until this
        // answer — a published queue row carries no song id — so the words it had travel with the
        // tap. Pricing them here takes an amount no form ever quoted: what the guest was shown was
        // the song's price and the greeting's, and the greeting's alone is what would be taken. So
        // the words are not passed on: the backing is recorded free, nothing is held, and the
        // answer's `withDj` is what tells the screen to offer them again with their price in front
        // of the guest. The guard above lets them arrive rather than refusing the tap, because the
        // tap itself is one a guest may make; what sells the words is the offer's own send, which
        // is its own command and does not exist yet.
      })
    }
    const cooldownRefusal = await sameSongTooSoon(stx, settings, command.songId)
    if (cooldownRefusal !== null) return refuse(cooldownRefusal)
  }

  const price = await currentSongPrice(stx)
  // **The venue's price decides the kind of this request** (D196): a venue that has set none takes
  // every request free, and the guest is shown no choice. `command.free` keeps the meaning D162
  // gave it — the second door a priced venue may open, which the guest's screen sends when they
  // choose a free request (#992). The venue's permission for it is checked above, before the join.
  const free = command.free === true || price === null
  if (free && (await freeWaitingOf(stx, command.sessionHash)) >= settings.freeRequestsPerGuest) {
    return refuse('free_limit_reached')
  }
  // **What a greeting costs comes from one of two places, and never from the other.** A paid
  // request prices its greeting from the venue's price for that kind (D169), and refuses where the
  // venue has set none. A free request has no price to read at all, so what decides there is the
  // venue's own no-charge switch for that kind — off by default, because giving a greeting away is
  // the venue's to choose and saying nothing is saying no (D196, built on D169's two switches).
  //
  // `free_greeting_not_allowed` rather than `no_greeting_price`: on this path no price is missing,
  // and the guest has words of their own for it rather than being told to ask without a greeting —
  // which would mean nothing to somebody sending one with no song under it.
  if (!free) {
    if (price === null) return refuse('no_price')
    if (hasGreeting && greetingMinorOf(price, kind) === null) return refuse('no_greeting_price')
  } else if (hasGreeting && !freeGreetingAllowed(settings, kind)) {
    return refuse('free_greeting_not_allowed')
  }

  const requestId = newId('sq')
  const requestMinor = free || price === null ? 0 : requestPriceOf(price, kind)
  const greetingMinor =
    free || price === null || !hasGreeting ? 0 : (greetingMinorOf(price, kind) ?? 0)
  // A free-standing greeting is priced by the greeting alone: there is no song under it (D169).
  const amountMinor = kind === 'greeting' ? greetingMinor : requestMinor + greetingMinor
  const currency = price?.currency ?? stx.venue.currency
  if (!free && amountMinor <= 0) return refuse('no_price')

  await stx.tx.insert(songRequests).values({
    id: requestId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    songId: command.songId ?? null,
    guestSessionHash: command.sessionHash,
    guestName: settings.showGuestNames ? (command.guestName ?? null) : null,
    greetingText: command.greetingText ?? null,
    // A greeting waits for the DJ's eyes before anything of it reaches the room (D167's condition).
    greetingState: hasGreeting ? 'waiting' : null,
    status: 'waiting',
    actionId: command.actionId,
    isFree: free,
    // What *one* guest pays. A second guest does not pay this amount again: their join is
    // charged the venue's price as it stands when they tap (D197), which is this one only while
    // the venue has not re-priced since. This asker's own amount never moves (D162 point 4, D196).
    amountMinor: kind === 'greeting' ? greetingMinor : requestMinor,
    currency,
    priceId: free ? null : (price?.id ?? null),
    supporters: 1,
    // The release time counts from the ask, whatever happens after it (D163), and a free request
    // carries it too (D193): nothing is held, so the request only leaves the queue.
    releaseBy: releaseDeadline(settings),
    ...stx.provenance,
  })

  if (!free && (command.handleHash === undefined || command.handleHash === null)) {
    return refuse('no_payment_handle')
  }
  const paymentId =
    free || command.handleHash === undefined || command.handleHash === null
      ? null
      : await openSongPayment(stx, {
          songRequestId: requestId,
          actionId: command.actionId,
          amountMinor,
          currency,
          handleHash: command.handleHash,
        })
  if (!free && paymentId === null) return refuse('paying_unavailable')

  // The asker asked for their own request too, so they have a `song_supports` row like every other
  // guest. It carries the same action id as the request above it: a repeat of this tap is
  // answered from the request, which `requestOfAction` looks for first.
  await stx.tx.insert(songSupports).values({
    id: newId('sb'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    songRequestId: requestId,
    guestSessionHash: command.sessionHash,
    guestName: settings.showGuestNames ? (command.guestName ?? null) : null,
    actionId: command.actionId,
    paymentId,
    isFree: free,
    amountMinor: free ? 0 : amountMinor,
    greetingMinor: free ? 0 : greetingMinor,
    // Only a paid request has a provider payment for the provider to send a confirmation of, so a
    // free one keeps no address at all (D189 point 8a: kept for that one purpose and no other).
    receiptEmail: free ? null : (command.receiptEmail ?? null),
    ...stx.provenance,
  })

  await stx.log({
    kind: 'song_request.asked',
    songRequestId: requestId,
    ...(paymentId === null ? {} : { paymentId }),
    toState: 'waiting',
    details: {
      requestKind: kind,
      greeting: hasGreeting,
      free,
      amountMinor,
      greetingMinor,
      currency,
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  await fillAwaitingSet(stx, night, settings)
  return accepted(command.actionId, {
    details: { songRequestId: requestId, free, amountMinor, currency },
  })
}

/**
 * Adds an ask to a request somebody else asked for: this guest's own row and their own payment
 * (D166).
 */
export async function supportSongRequest(
  stx: ServiceTx,
  command: SupportSongRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  // Only a song can take a second ask (D166): a greeting has no queue place to add one to, so a
  // crafted command carrying one is refused here, before any money is held (#748). It is checked
  // ahead of the door because the kind is what this request is and the door is only what the night
  // is doing.
  if (locked.request.kind !== 'song') return refuse('not_supportable')
  if (!locked.night.requestsOpen) return refuse('requests_closed')
  return await addSupport(stx, locked.night, settings, locked.request, {
    actionId: command.actionId,
    sessionHash: command.sessionHash,
    guestName: command.guestName ?? null,
    receiptEmail: command.receiptEmail ?? null,
    handleHash: command.handleHash ?? null,
  })
}

/**
 * Takes this guest's own ask back (D163, row 1.15: while the request is still waiting, never
 * once it has reached the DJ). The others' asks stand; a request nobody asks for any more is
 * withdrawn as a whole and leaves the queue.
 */
export async function withdrawSongRequest(
  stx: ServiceTx,
  command: WithdrawSongRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { night, request } = locked
  if (request.settledAt !== null) return refuse('request_settled')
  if (request.status !== 'waiting') return refuse('already_with_dj')
  const support = await supportOf(stx, request.id, command.sessionHash)
  if (support === null || support.withdrawnAt !== null) return refuse('not_supporting')

  await stx.tx
    .update(songSupports)
    .set({ withdrawnAt: sql`now()`, ...stx.provenance })
    .where(
      and(
        eq(songSupports.songRequestId, request.id),
        eq(songSupports.guestSessionHash, command.sessionHash),
      ),
    )
  const left = (await supportsOf(stx, request.id)).length
  const gone = left === 0
  await stx.tx
    .update(songRequests)
    .set({
      supporters: Math.max(left, 1),
      ...(gone
        ? {
            status: 'withdrawn',
            reason: 'guest_withdrew',
            settledAt: sql`now()`,
            releaseBy: null,
          }
        : {}),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  if (gone) await leaveAwaitingSet(stx, request.id)

  await stx.log({
    kind: 'song_request.status',
    songRequestId: request.id,
    ...(support.paymentId === null ? {} : { paymentId: support.paymentId }),
    fromState: request.status,
    // One guest leaving is not the request leaving: the entry says which happened.
    toState: gone ? 'withdrawn' : 'support_withdrawn',
    reason: 'guest_withdrew',
    details: { supporters: left },
  })
  // His money goes back whatever the request does next (`songPaymentStep`): a release, never a
  // refund, because nothing of it was ever taken (decision log row 1.18).
  if (support.paymentId !== null) stx.owePaymentStep(support.paymentId)
  // Their money leaving changes what stands behind the song, so the release time is recounted and a
  // song that only their money had moved to the paid block goes back to the free one (D199). Not
  // where the request itself has gone: it has left the queue, and there is nothing to put back.
  if (!gone) await restateStandingMoney(stx, request, settings)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, supporters: left } })
}

// ---------------------------------------------------------------------------------------------

/**
 * Adds one guest's second ask to a request that is still open, with their own payment row (D166),
 * charged the venue's current price rather than the amount frozen on the row they join (D197).
 */
async function addSupport(
  stx: ServiceTx,
  night: SongNight,
  settings: SongSettings,
  request: SongRequest,
  guest: {
    readonly actionId: string
    readonly sessionHash: string
    readonly guestName: string | null
    readonly receiptEmail: string | null
    readonly handleHash?: string | null
    /**
     * Which door this guest chose, where they were shown one: `true` for the free door, `false` for
     * the paid one. Left out by the join path (`song_request.support`), the queue's own "ask for it
     * too", which offers no choice and so takes the row's kind (D196).
     */
    readonly freeDoor?: boolean
    /**
     * The words of a greeting of this guest's own, bought in the song's place on a song the DJ
     * already has (D200). Left out everywhere else, and the ask path refuses one before it reaches
     * here: on a song still waiting the asker's greeting is the song's one greeting (D169).
     */
    readonly greetingText?: string
  },
): Promise<ServiceResult> {
  if (request.settledAt !== null) return refuse('request_settled')
  const repeat = await requestOfAction(stx, guest.actionId)
  if (repeat !== null) {
    // The same tap again: their `song_supports` row and their payment were written the first time,
    // so this answer wrote nothing and owns no new handle (#528; see `madeAPayment` in `guest.ts`).
    // It stops here even when they have since taken that ask back: walking on would insert over the
    // withdrawn row and hand them a `song_supports` row they deliberately gave up (#751).
    // `supported` is read off the row as it stands, so no screen is told something the data
    // contradicts — and the page reads their own state back from the server either way (D72: no
    // local success).
    return accepted(guest.actionId, {
      details: { songRequestId: repeat.id, supported: repeat.supporting ?? true, repeated: true },
    })
  }
  const existing = await supportOf(stx, request.id, guest.sessionHash)
  if (existing !== null && existing.withdrawnAt === null) return refuse('already_supporting')
  // **A join is charged the venue's current price, never the amount frozen on the row it joins**
  // (D197). This guest is asking now, so what it costs is what asking costs tonight; the guest
  // who asked first is not re-priced, their own amount being already held or taken (D162 point
  // 4, D196). Read here rather than passed in, because neither caller has it: the ask path
  // returns above its own read, and `supportSongRequest` reads no price at all. After the three
  // guards above, so a repeated tap still costs no query.
  const price = await currentSongPrice(stx)
  // **Nothing is taken for the song itself once the DJ has it** (D200, Martin 12-09: "Every song
  // with DJ"). There is nothing left to buy for it: the DJ's set has no order inside it (D164), so
  // money could not move the song even if it were taken, and the request does not change block.
  // The tap is still recorded, as a free backing (D200's lead call) — the guest asked for the song,
  // so it belongs among their own requests and the DJ can see the interest. What is sold in its
  // place is a greeting to go with it, carried on this guest's own row.
  const withDj = request.status === 'with_dj'
  const greetingText = guest.greetingText ?? null
  // **Where the venue takes no tied greeting or has set no price for one, there is nothing to
  // offer** (D200): only the message applies, and a tap that asks for words anyway is refused the
  // way a free greeting the venue has not given away is (`free_greeting_not_allowed`) — on this
  // path the song costs nothing, so the greeting would be the free kind.
  const greetingMinor = greetingText === null ? 0 : tiedGreetingMinorOf(price, settings)
  if (greetingMinor === null) return refuse('free_greeting_not_allowed')
  // **The door this guest chose decides the kind, and a paid door on a free row moves the row**
  // (D199, Martin 12-09: "we let them pay, and then the song moves to the paid queue"). They asked
  // for money to be taken, so it is taken, at tonight's price (D197) — and the song stops being a
  // free request and becomes a paid one. D196's "a join takes the kind of the request it joins"
  // now holds in one direction only: a free join still cannot reach a paid row, because the free
  // door is not offered on one and an ask that arrives anyway is refused above.
  //
  // A join with no door behind it takes the row's kind, as D196 had it: the queue's "ask for it
  // too" shows no choice, so there is nothing to read off the tap. And the venue that has since
  // cleared its price takes nothing whatever the door said (D197): there is no price to charge.
  const chosenFree = price === null ? true : (guest.freeDoor ?? request.isFree)
  // A join is always on a song: `supportSongRequest` refuses every other kind, and the ask path
  // reaches this only through a live request for a song. So it is the song's own price — nothing
  // where this guest chose the free door, and nothing at all where the DJ has the song.
  const songMinor = withDj || chosenFree || price === null ? 0 : requestPriceOf(price, 'song')
  const amountMinor = songMinor + greetingMinor
  // What this tap costs decides whether it opens a payment at all: a greeting bought on a song the
  // DJ has is the one paid `song_supports` row whose money is not the song's (D200).
  const free = amountMinor <= 0
  // **The move**: the kind of a request lives in this one column, and `queueOrder` splits the two
  // blocks on it. It is the **song's** money that moves a song, so a row paying for a greeting
  // alone moves nothing — and a song the DJ has is never moved (D164, D200). The first asker's own
  // `song_supports` row is untouched and stays free — their amount never moves (D162 point 4,
  // D197) — and they are never charged; what they gain is a place number, because every paid
  // request has one and no free one does (D162).
  const moves = songMinor > 0 && request.isFree
  const currency = price?.currency ?? stx.venue.currency
  // A free join is a free request this guest has waiting too (D193); a paid one is never capped. A
  // backing on a song the DJ already has is neither: the cap counts free requests still **waiting**
  // and that song is not one (D193, D200), so it spends no slot of theirs and meets no limit.
  if (
    free &&
    !withDj &&
    (await freeWaitingOf(stx, guest.sessionHash)) >= settings.freeRequestsPerGuest
  ) {
    return refuse('free_limit_reached')
  }

  const name = settings.showGuestNames ? guest.guestName : null
  if (!free && (guest.handleHash === undefined || guest.handleHash === null)) {
    return refuse('no_payment_handle')
  }
  const paymentId =
    free || guest.handleHash === undefined || guest.handleHash === null
      ? null
      : await openSongPayment(stx, {
          songRequestId: request.id,
          actionId: guest.actionId,
          amountMinor,
          currency,
          handleHash: guest.handleHash,
        })
  if (!free && paymentId === null) return refuse('paying_unavailable')

  // The same guest asking again after taking their ask back keeps their one row (D166 counts
  // distinct guests, so a row per guest is the fact the count is read from). The newest tap's
  // action id goes on it, so that tap is the one a lost answer can safely repeat; the schema's
  // comment on the column says what that costs an older tap on the same row.
  await stx.tx
    .insert(songSupports)
    .values({
      // A backing's own id, which the row keeps for life: the conflict branch below never sets it
      // again, so a guest who asks for the song a second time is still the same backing (#1028).
      id: newId('sb'),
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      songRequestId: request.id,
      guestSessionHash: guest.sessionHash,
      guestName: name,
      actionId: guest.actionId,
      paymentId,
      isFree: free,
      amountMinor: free ? 0 : amountMinor,
      // A guest adds words on one path only: a song the DJ already has, where the greeting is what
      // is sold in the song's place (D200). Everywhere else a tied greeting is the asker's and
      // rides on the request's own row, so this stays 0 and the columns below stay null.
      greetingMinor,
      greetingText,
      // A greeting waits for the DJ's eyes before anything of it reaches the room (D167's
      // condition), this guest's own as much as the asker's.
      greetingState: greetingText === null ? null : 'waiting',
      // A free `song_supports` row has no provider payment, so it keeps no address (D189 point 8a).
      receiptEmail: free ? null : guest.receiptEmail,
      ...stx.provenance,
    })
    .onConflictDoUpdate({
      target: [songSupports.tenantId, songSupports.songRequestId, songSupports.guestSessionHash],
      set: {
        guestName: name,
        actionId: guest.actionId,
        paymentId,
        isFree: free,
        amountMinor: free ? 0 : amountMinor,
        greetingMinor,
        // This tap's words and nothing of the tap before it, as with the address below: a guest
        // asking for it again after taking their ask back is asking now, so an answer the DJ gave
        // the words they withdrew is cleared with them.
        greetingText,
        greetingState: greetingText === null ? null : 'waiting',
        greetingBy: null,
        greetingAt: null,
        greetingResent: false,
        // This tap's address, or none: a guest asking for it again after taking their
        // ask back is this tap's choice, never the one they gave the tap before it.
        receiptEmail: free ? null : guest.receiptEmail,
        supportedAt: sql`now()`,
        withdrawnAt: null,
        ...stx.provenance,
      },
    })

  const supporters = (await supportsOf(stx, request.id)).length
  // Beside the kind, the two columns the table's own check requires of a paid request
  // (`song_requests_amount`): what the request costs and the price row it was charged from. They
  // are the paying guest's, because theirs is the only money on it — the first asker's own amount
  // stays the nothing they asked at, on their own row — and no later join reads them, a join being
  // charged tonight's price (D197).
  // The **song's** price and not this row's total: the two differ only where a greeting was bought
  // with the tap, and such a tap never moves a song (D200).
  const toPaid =
    moves && price !== null ? { isFree: false, amountMinor: songMinor, priceId: price.id } : {}
  await stx.tx
    .update(songRequests)
    .set({ supporters, ...toPaid, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(songRequests.id, request.id))
  await stx.log({
    kind: 'song_request.supported',
    songRequestId: request.id,
    ...(paymentId === null ? {} : { paymentId }),
    details: {
      supporters,
      free,
      amountMinor: free ? 0 : amountMinor,
      currency,
      // The one entry that says this song changed block (D199), free to paid being the only way it
      // can move; `free` above is false on it, the join that moved it having paid.
      ...(moves ? { moved: true } : {}),
      // The backing the DJ's own set took nothing for (D200), and whether words were bought with
      // it. Never the words themselves (rule 3, D111).
      ...(withDj ? { withDj: true, greeting: greetingText !== null } : {}),
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  // **The window the venue set is this guest's from their own tap** (D199, #1024), and a greeting
  // bought on a song the DJ already has is money arriving on a song whose ask may be hours old
  // (D200): without this the sweep would take it a minute later (`lockExpiredRequests`). The kind
  // is never touched here — a song the DJ has is not demoted (D166, D200), and the money this tap
  // commits is not standing yet, so the demotion must not read it.
  if (paymentId !== null) await restateReleaseWindow(stx, request, settings)
  await fillAwaitingSet(stx, night, settings)
  return accepted(guest.actionId, {
    // `free` says whether a payment was opened at all, which is what decides whether the door above
    // hands this guest a payment handle (#528): a free request's `song_supports` row opens none.
    // `withDj` says the DJ already has this song, so nothing was taken for the song and a greeting
    // is what is offered in its place (D200).
    details: {
      songRequestId: request.id,
      supporters,
      supported: true,
      free,
      ...(withDj ? { withDj: true } : {}),
    },
  })
}

/**
 * Writes one guest's payment row, held until the song plays (D163), and leaves the provider
 * call to the worker. Null when the venue cannot take a payment now (D125): no request is taken on
 * a venue whose paying is paused, rather than one taken with nothing behind it.
 */
async function openSongPayment(
  stx: ServiceTx,
  support: {
    readonly songRequestId: string
    readonly actionId: string
    readonly amountMinor: number
    readonly currency: string
    readonly handleHash: string
  },
): Promise<string | null> {
  const account = await songPaymentAccountOf(stx.tx, stx.venueId)
  if (account === null) return null
  const paymentId = newId('py')
  await stx.tx.insert(payments).values({
    id: paymentId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    tableId: null,
    sittingId: null,
    reservationId: null,
    songRequestId: support.songRequestId,
    serviceDate: stx.serviceDate,
    kind: 'song_request',
    state: 'priced',
    // The page's own secret for its card form, hashed (D127 2.2). One handle per payment row, so
    // two guests of one song hold two handles and neither can reach the other's money.
    handleHash: support.handleHash,
    actionId: support.actionId,
    amountMinor: support.amountMinor,
    currency: support.currency,
    providerKind: account.providerKind,
    ...stx.provenance,
  })
  return paymentId
}

/** What one tap has already written, read back off the row it wrote. */
interface PriorTap {
  readonly id: string
  /** The request's status now, not what it was when the tap was new. */
  readonly status: string
  /** Whether that `song_supports` row stands now; null when the tap made the request itself. */
  readonly supporting: boolean | null
}

/**
 * What this tap already wrote, if it wrote anything: the request it made, or the `song_supports`
 * row it added to somebody else's. A repeat of the same tap is answered with it rather than
 * refused, which is what makes a lost answer on a phone harmless.
 *
 * **The action id is on the row whose repeat it guarantees**, on both paths:
 * `song_requests.action_id` for an ask, `song_supports.action_id` for a second ask (migration
 * `0071`). A `song_supports` row used to be reached through its payment's copy of the id, which
 * held for a paid tap and not for a free one, because a free `song_supports` row has no payment at
 * all (#751, D162) — so the guarantee was quietly conditional on the request not being free. The
 * join below is kept only for the `song_supports` rows written before `0071`, whose own column is
 * null.
 *
 * **A withdrawn `song_supports` row is still a match, and `supporting` says so.** The caller
 * answers from what it finds here and never walks on into `addSupport`'s insert, which would put a
 * `song_supports` row back that the guest deliberately took away. The column's own comment in the
 * schema holds the one case this cannot cover: the row is one per guest per request, so a replay of
 * a tap older than the row's current id finds nothing.
 */
async function requestOfAction(stx: ServiceTx, actionId: string): Promise<PriorTap | null> {
  const [row] = await stx.tx
    .select({ id: songRequests.id, status: songRequests.status })
    .from(songRequests)
    .where(and(eq(songRequests.venueId, stx.venueId), eq(songRequests.actionId, actionId)))
  if (row !== undefined) return { id: row.id, status: row.status, supporting: null }
  const [support] = await stx.tx
    .select({
      id: songSupports.songRequestId,
      status: songRequests.status,
      withdrawnAt: songSupports.withdrawnAt,
    })
    .from(songSupports)
    .innerJoin(
      songRequests,
      and(
        eq(songRequests.tenantId, songSupports.tenantId),
        eq(songRequests.id, songSupports.songRequestId),
      ),
    )
    .where(and(eq(songSupports.venueId, stx.venueId), eq(songSupports.actionId, actionId)))
  if (support !== undefined) {
    return { id: support.id, status: support.status, supporting: support.withdrawnAt === null }
  }
  // The `song_supports` rows written before `0071`: no id of their own, so a paid one is still
  // found through its payment's. A free one from then is found by nothing, which is the behaviour
  // of #751 and ends with those rows.
  const [older] = await stx.tx
    .select({
      id: songSupports.songRequestId,
      status: songRequests.status,
      withdrawnAt: songSupports.withdrawnAt,
    })
    .from(songSupports)
    .innerJoin(
      songRequests,
      and(
        eq(songRequests.tenantId, songSupports.tenantId),
        eq(songRequests.id, songSupports.songRequestId),
      ),
    )
    .innerJoin(
      payments,
      and(eq(payments.tenantId, songSupports.tenantId), eq(payments.id, songSupports.paymentId)),
    )
    .where(and(eq(songSupports.venueId, stx.venueId), eq(payments.actionId, actionId)))
  if (older === undefined) return null
  return { id: older.id, status: older.status, supporting: older.withdrawnAt === null }
}

/** What one guest pays for the request itself: a song's price, or nothing for a greeting. */
function requestPriceOf(price: SongPrice, kind: 'song' | 'greeting'): number {
  return kind === 'song' ? price.requestMinor : 0
}

/** The price of a greeting of this kind, or null when the venue has set none (D169, D171). */
function greetingMinorOf(price: SongPrice, kind: 'song' | 'greeting'): number | null {
  return kind === 'song' ? price.tiedGreetingMinor : price.freeGreetingMinor
}

/**
 * What a greeting bought **in the song's place** costs, on a song the DJ already has (D200): the
 * venue's price for a greeting tied to a song (D169), 0 where it has set none and gives that kind
 * away (D196's free option), and **null where it does neither** — then there is nothing to offer and
 * the guest is told only that the DJ has the song.
 *
 * The tied price and the tied switch, never the free-standing ones: what is sold here goes with a
 * song, so it is that kind of greeting (D169). Whether the venue takes tied greetings at all is
 * checked earlier, with the ask itself (`greetings_off`).
 */
function tiedGreetingMinorOf(price: SongPrice | null, settings: SongSettings): number | null {
  const tied = price === null ? null : greetingMinorOf(price, 'song')
  if (tied !== null) return tied
  return freeGreetingAllowed(settings, 'song') ? 0 : null
}

/**
 * Whether the venue gives a greeting of this kind away where the request is free (D196): each kind
 * has its own switch, off by default. It says nothing about whether the venue takes that kind of
 * greeting at all — `tied_greetings_on` and `free_standing_greetings_on` decide that, earlier and
 * for both kinds of request (D169).
 *
 * `kind` is the **request's** kind, as everywhere in this file: a song's greeting is the tied one,
 * and a request that is only words is the standalone one.
 */
function freeGreetingAllowed(
  settings: { readonly freeTiedGreetingsOn: boolean; readonly freeStandaloneGreetingsOn: boolean },
  kind: 'song' | 'greeting',
): boolean {
  return kind === 'song' ? settings.freeTiedGreetingsOn : settings.freeStandaloneGreetingsOn
}

/** When the venue's release time runs out on this request, by the database's clock (D163). */
function releaseDeadline(settings: SongSettings) {
  return sql`now() + make_interval(mins => ${settings.releaseMinutes})`
}

/**
 * How many free requests this guest (the song-session cookie's hash, per venue) has still waiting
 * tonight (D193). The asker asked for their own request and has a `song_supports` row like every
 * second guest (D166), so one count of the guest's standing `song_supports` rows covers asking and
 * asking for it too. A request already with the DJ no longer counts, a second ask taken back frees
 * its slot, and a paid request never counts.
 */
async function freeWaitingOf(stx: ServiceTx, sessionHash: string): Promise<number> {
  const [row] = await stx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(songSupports)
    .innerJoin(
      songRequests,
      and(
        eq(songRequests.tenantId, songSupports.tenantId),
        eq(songRequests.id, songSupports.songRequestId),
      ),
    )
    .where(
      and(
        eq(songSupports.venueId, stx.venueId),
        eq(songSupports.guestSessionHash, sessionHash),
        isNull(songSupports.withdrawnAt),
        eq(songRequests.serviceDate, stx.serviceDate),
        eq(songRequests.isFree, true),
        eq(songRequests.status, 'waiting'),
        isNull(songRequests.settledAt),
      ),
    )
  return row?.n ?? 0
}

/**
 * The venue's same-song cooldown (D168, D171: 30 minutes by default). 0 minutes turns it off, which
 * is a venue's choice and not a default.
 */
async function sameSongTooSoon(
  stx: ServiceTx,
  settings: SongSettings,
  songId: string,
): Promise<'song_on_cooldown' | null> {
  if (settings.sameSongMinutes <= 0) return null
  const cooldown = await cooldownOf(stx, stx.serviceDate, songId)
  if (cooldown === null || cooldown.lastPlayedAt === null) return null
  const since = stx.now.getTime() - cooldown.lastPlayedAt.getTime()
  return since < settings.sameSongMinutes * 60_000 ? 'song_on_cooldown' : null
}

// ---------------------------------------------------------------------------------------------

/** What a guest's phone sends to put new words on a refused tied greeting (D185). */
export interface ResendGreetingRequest {
  readonly sessionHash: string
  readonly songRequestId: string
  readonly greetingText: string
}

/**
 * Sends a refused tied greeting again with new words (D169's "change the wording and send it
 * again", D185). A state change and nothing more: the words are replaced, the greeting waits for
 * the DJ's eyes again, and the song's own hold, its place and its payment rows are not touched. The
 * hold the request took at the ask still contains the greeting's share, because a refusal releases
 * nothing until the song is marked (`answerSongGreeting`, `songPaymentStep`), so nothing is held or
 * charged here.
 *
 * Two guards, both the service's own and neither a hidden button:
 * - **Only while the request is still in the queue** (`greeting_with_dj`). A re-send on a song in
 *   the DJ's set would put its greeting back to waiting, which takes the song out of the set
 *   (`fillAwaitingSet`) and blocks its play-mark (`greeting_unanswered`), and a guest could repeat
 *   that for ever and keep his own song unplayable.
 * - **Once** (`greeting_resend_used`): the second refusal is final.
 *
 * Only the guest who asked may do it, on his own request.
 */
export async function resendSongGreeting(
  stx: ServiceTx,
  command: ResendGreetingRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { request } = locked
  // Another guest's request reads as no request of his, as a missing one does.
  if (request.guestSessionHash !== command.sessionHash) return refuse('request_missing')
  if (request.settledAt !== null) return refuse('request_settled')
  // Only a tied greeting waits on its song: a free-standing one refused is over (D169).
  if (request.kind !== 'song' || request.greetingText === null || request.greetingState === null) {
    return refuse('no_greeting')
  }
  // A repeat of the same tap (a lost answer) finds it done, and says so.
  if (
    request.greetingResent &&
    request.greetingState === 'waiting' &&
    request.greetingText === command.greetingText
  ) {
    return accepted(null, {
      details: { songRequestId: request.id, greetingState: 'waiting', repeated: true },
    })
  }
  if (request.status !== 'waiting') return refuse('greeting_with_dj')
  if (request.greetingState === 'waiting') return refuse('greeting_unanswered')
  if (request.greetingState === 'approved') return refuse('greeting_answered')
  if (request.greetingResent) return refuse('greeting_resend_used')
  if (!settings.tiedGreetingsOn) return refuse('greetings_off')

  await stx.tx
    .update(songRequests)
    .set({
      greetingText: command.greetingText,
      greetingState: 'waiting',
      greetingBy: null,
      greetingAt: null,
      greetingResent: true,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(songRequests.id, request.id))
  // The words themselves are never in the Log (rule 3, D111): the state and the id, nothing else.
  await stx.log({
    kind: 'song_request.greeting',
    songRequestId: request.id,
    fromState: 'refused',
    toState: 'waiting',
    details: { requestKind: request.kind, resent: true },
  })
  return accepted(null, { details: { songRequestId: request.id, greetingState: 'waiting' } })
}

// ---------------------------------------------------------------------------------------------

/** What a guest's phone sends to buy the words to go with a song the DJ already has (D200). */
export interface BuyBackingGreetingRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songRequestId: string
  readonly greetingText: string
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as the
   * ask takes one. Left out where the venue gives this kind of greeting away, which opens no
   * payment.
   */
  readonly handleHash?: string | null
  /**
   * The address the payment provider sends its own confirmation of the payment to, where the guest
   * left one (D189 points 1 and 2), as the ask takes one. Optional and never required. **Kept only
   * where this greeting is paid for**: the expression below is what decides that, not the screen
   * that drew the field (D189 point 8a).
   */
  readonly receiptEmail?: string | null
}

/**
 * Buys the words to go with a song the DJ already has (D200, #1065 point 2), on this guest's own
 * backing of it.
 *
 * **This is the command the tap's answer offers, and the only thing that sells a backer's words.**
 * The tap itself takes nothing and stores nothing (`addSupport`): a guest whose screen could not
 * know the DJ had the song must not be charged for words it had already typed, so the tap records
 * the backing and the offer is made with the greeting's price in front of them. This is its send.
 *
 * Its own command rather than a second ask, because `already_supporting` guards the waiting path
 * too, where a second ask would re-run the free cap and the join's price.
 *
 * **The price is read here, now** (D197, as a join is: "what it costs is what asking costs
 * tonight"). The screen sends no amount and none is trusted: a venue that re-priced while the guest
 * typed is charged at its price now, and one door is open at a time — a tied price set makes the
 * words paid, no price with the venue's free option on makes them free, and neither leaves nothing
 * to buy.
 *
 * Nothing of the song moves: the DJ's set has no order inside it (D164), these words gate no
 * play-mark (D200), and the request's own greeting is not touched — the two states are never read
 * for each other.
 */
export async function buyBackingSongGreeting(
  stx: ServiceTx,
  command: BuyBackingGreetingRequest,
): Promise<ServiceResult> {
  const settings = await readSongSettings(stx)
  if (settings === null) return refuse('requests_off')
  const locked = await lockRequestOnItsNight(stx, command.songRequestId)
  if ('refusal' in locked) return refuse(locked.refusal)
  const { request } = locked
  if (request.settledAt !== null) return refuse('request_settled')
  // Their own backing and no other guest's: the row is one per guest per request, so the session is
  // the whole of the identity here (D165). A backing they have taken back is none of theirs.
  const backing = await supportOf(stx, request.id, command.sessionHash)
  if (backing === null || backing.withdrawnAt !== null) return refuse('not_supporting')
  // **One backing, one greeting.** The same send again (a lost answer on a phone) finds its own
  // words already waiting and says so, so nothing is bought twice and no second payment is opened;
  // any other words are refused, there being no revision loop (D169) and no second greeting to buy.
  if (backing.greetingText !== null) {
    if (backing.greetingState === 'waiting' && backing.greetingText === command.greetingText) {
      return accepted(command.actionId, {
        details: {
          songRequestId: request.id,
          songBackingId: backing.id,
          free: backing.isFree,
          greetingState: 'waiting',
          repeated: true,
        },
      })
    }
    return refuse(backing.greetingState === 'waiting' ? 'greeting_unanswered' : 'greeting_answered')
  }
  // Only on a song the DJ has. A song back in the queue has one greeting and it is the asker's
  // (D169), so there is nothing of this guest's to buy on it. No screen offers this: the song
  // leaving the DJ's set while the guest had the offer open is a race — the DJ's undo, or a
  // not-played mark.
  //
  // **Its own code, because no other one's words are true here.** The ask path refuses words on a
  // waiting song with `already_supporting`, which the screen words as "You already asked for this
  // song. Choose another one" — false twice over for a guest who backed a song the DJ had and was
  // buying words for it. The wording owner's sentence for this race says what happened, and that
  // the song is untouched and nothing was taken; it is true because this refusal returns above
  // every payment write below, and the tap that made the backing held nothing either.
  if (request.status !== 'with_dj') return refuse('song_left_dj')
  if (!settings.tiedGreetingsOn) return refuse('greetings_off')
  const price = await currentSongPrice(stx)
  const greetingMinor = tiedGreetingMinorOf(price, settings)
  if (greetingMinor === null) return refuse('free_greeting_not_allowed')
  const free = greetingMinor <= 0
  if (!free && (command.handleHash === undefined || command.handleHash === null)) {
    return refuse('no_payment_handle')
  }
  const currency = price?.currency ?? stx.venue.currency
  const paymentId =
    free || command.handleHash === undefined || command.handleHash === null
      ? null
      : await openSongPayment(stx, {
          songRequestId: request.id,
          actionId: command.actionId,
          amountMinor: greetingMinor,
          currency,
          handleHash: command.handleHash,
        })
  if (!free && paymentId === null) return refuse('paying_unavailable')

  // The one paid `song_supports` row whose money is not the song's (D200): what it costs is the
  // greeting's price, and the row stops being free because money of theirs is now on it. A given-
  // away greeting leaves all three as the tap left them.
  await stx.tx
    .update(songSupports)
    .set({
      ...(paymentId === null ? {} : { paymentId, isFree: false, amountMinor: greetingMinor }),
      greetingMinor,
      greetingText: command.greetingText,
      // A greeting waits for the DJ's eyes before anything of it reaches the room (D167's
      // condition), this guest's own as much as the asker's.
      greetingState: 'waiting',
      greetingBy: null,
      greetingAt: null,
      greetingResent: false,
      // The provider's own confirmation goes to the address this guest left, and a greeting the
      // venue gives away has no provider payment to confirm, so it keeps none (D189 points 2 and
      // 8a). The decision is here and not on the screen: a field the page drew anyway, or a page
      // that sent an address with a free greeting, still leaves nothing stored.
      receiptEmail: free ? null : (command.receiptEmail ?? null),
      ...stx.provenance,
    })
    .where(and(eq(songSupports.tenantId, stx.tenantId), eq(songSupports.id, backing.id)))
  // The words themselves are never in the Log (rule 3, D111), and nor is the guest: the backing's
  // own id, the request it is on, the state and what it costs (D189 point 8).
  await stx.log({
    kind: 'song_support.greeting',
    songRequestId: request.id,
    ...(paymentId === null ? {} : { paymentId }),
    toState: 'waiting',
    details: { backingId: backing.id, free, amountMinor: free ? 0 : greetingMinor, currency },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  // **The window the venue set is this guest's from their own send** (D199, #1024): money arriving
  // on a song whose ask may be hours old, which the sweep would otherwise take a minute later
  // (`lockExpiredRequests`). The kind is never touched — a song the DJ has is not demoted (D166,
  // D200) — and a given-away greeting holds nothing, so it moves no window.
  if (paymentId !== null) await restateReleaseWindow(stx, request, settings)
  return accepted(command.actionId, {
    // `free` says whether a payment was opened, which is what decides whether the door above hands
    // this guest a payment handle (#528).
    details: {
      songRequestId: request.id,
      songBackingId: backing.id,
      free,
      greetingState: 'waiting',
      amountMinor: free ? 0 : greetingMinor,
      currency,
    },
  })
}
