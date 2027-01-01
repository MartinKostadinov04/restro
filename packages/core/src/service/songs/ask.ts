// What a guest's phone does: ask for a song, ask for one somebody else already asked for, order a
// greeting, and take their own ask back (ticket #521, #1086; D162, D163, D165, D166, D170, D203).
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
import { seenAmountRefusal } from '../price-check'
import { accepted, type ServiceResult } from '../results'
import {
  cooldownOf,
  currentSongPrice,
  fillAwaitingSet,
  GREETINGS_WAITING_PER_GUEST,
  leaveAwaitingSet,
  lockLiveRequestForSong,
  lockRequestOnItsNight,
  lockSongNight,
  MARK_UNDO_MS,
  paymentBehind,
  readSong,
  readSongSettings,
  refuse,
  restateReleaseWindow,
  restateStandingMoney,
  type SongNight,
  type SongRequest,
  type SongSettings,
  type SongSupport,
  songPaymentAccountOf,
  supportOf,
  supportsOf,
} from './rows'

/** What a guest's phone sends to ask for a song. A greeting is its own order (D203). */
export interface AskSongRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly songId: string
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
  /** What the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
  readonly seenMinor?: number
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
  /** What the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
  readonly seenMinor?: number
}

/** What a guest's phone sends to take their own ask back. */
export interface WithdrawSongRequest {
  readonly sessionHash: string
  readonly songRequestId: string
}

/**
 * Asks for a song. A repeat of the same tap answers with the request it already made, which is what
 * makes a lost answer on a phone harmless: the action id sits on whichever row the tap wrote — the
 * request, or the `song_supports` row when the song was already asked for and the ask fell through
 * to one (`requestOfAction`, #751).
 *
 * **Songs only** (D203): a greeting is its own order, with its own price, its own hold and its own
 * mark, so it is `orderSongGreeting` below and never a field on this one.
 */
export async function askSongRequest(
  stx: ServiceTx,
  command: AskSongRequest,
): Promise<ServiceResult> {
  const repeat = await requestOfAction(stx, command.actionId)
  if (repeat !== null) {
    return repeatOf(command.actionId, repeat)
  }
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const night = await lockSongNight(stx, stx.serviceDate)
  if (night === null || !night.requestsOpen) return refuse('requests_closed')

  // **The second door is the venue's to open, and it is checked first** (D162, #992): before the
  // join below, so that a free ask can never reach a live request by way of a venue that has not
  // opened it. The price-less path never meets this refusal: `free_requests_on` is off by default
  // (D171), so gating the whole of `free` on it would shut the venue D196 opens.
  if (command.free === true && !settings.freeRequestsOn) return refuse('free_not_allowed')

  // The song already asked for tonight: this guest asks for it too instead (D166).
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
    if (command.free === true && !live.isFree && !withDj) {
      // Their own request answers first (issue 1422): a paid ask whose answer was lost, sent again
      // as a free one, is about a request they already have.
      const own = await supportOf(stx, live.id, command.sessionHash)
      return asksStill(own, own === null ? null : await paymentBehind(stx, own))
        ? refuse('already_supporting')
        : refuse('free_not_allowed')
    }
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
      seenMinor: command.seenMinor,
      // **The tap sells nothing** (D200: "Nothing is held and no card step opens. The tap is a
      // refusal carrying an offer, so a guest with a saved card is not charged on one tap"). The
      // answer's `withDj` is what tells the screen the DJ has this song, which it cannot know
      // for itself — a published queue row carries no song id — and the offer it then makes is a
      // greeting order with this song already chosen (D203), priced in front of the guest.
    })
  }
  if (await isSpentTap(stx, command.actionId)) return refuse('request_settled')
  const cooldownRefusal = await sameSongTooSoon(stx, settings, command.songId)
  if (cooldownRefusal !== null) return refuse(cooldownRefusal)

  const price = await currentSongPrice(stx)
  // **The venue's price decides the kind of this request** (D196): a venue that has set none takes
  // every request free, and the guest is shown no choice. `command.free` keeps the meaning D162
  // gave it — the second door a priced venue may open, which the guest's screen sends when they
  // choose a free request (#992). The venue's permission for it is checked above, before the join.
  const free = command.free === true || price === null
  if (free && (await freeWaitingOf(stx, command.sessionHash)) >= settings.freeRequestsPerGuest) {
    return refuse('free_limit_reached')
  }
  if (!free && price === null) return refuse('no_price')

  const requestId = newId('sq')
  const amountMinor = free || price === null ? 0 : price.requestMinor
  const currency = price?.currency ?? stx.venue.currency
  if (!free && amountMinor <= 0) return refuse('no_price')
  // The amount their button showed against the one this request will carry (D222 point 6).
  const changed = seenAmountRefusal(command.seenMinor, amountMinor, currency)
  if (changed !== null) return changed

  await stx.tx.insert(songRequests).values({
    id: requestId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: 'song',
    songId: command.songId,
    guestSessionHash: command.sessionHash,
    guestName: settings.showGuestNames ? (command.guestName ?? null) : null,
    status: 'waiting',
    actionId: command.actionId,
    isFree: free,
    // What *one* guest pays. A second guest does not pay this amount again: their join is
    // charged the venue's price as it stands when they tap (D197), which is this one only while
    // the venue has not re-priced since. This asker's own amount never moves (D162 point 4, D196).
    amountMinor,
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
    details: { requestKind: 'song', free, amountMinor, currency },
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
    seenMinor: command.seenMinor,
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
  // Their ask leaving changes what stands behind the song, so the release time is recounted and a
  // song that only their money had moved to the paid block goes back to the free one (D199) — and
  // where every other guest's card has already gone, theirs was the last that could bring it to the
  // DJ, so it ends here and the song can be asked for again (D207). Not where the request itself has
  // gone: it has left the queue, and there is nothing to put back.
  if (!gone) await restateStandingMoney(stx, request, settings)
  await fillAwaitingSet(stx, night, settings)
  return accepted(null, { details: { songRequestId: request.id, supporters: left } })
}

// ---------------------------------------------------------------------------------------------

/**
 * Whether this guest's own ask still stands on a request: not taken back, and its payment, where it
 * has one, not over (#1233).
 */
function asksStill(own: SongSupport | null, payment: { readonly over: boolean } | null): boolean {
  return own !== null && own.withdrawnAt === null && payment?.over !== true
}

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
    /** What this guest's button showed, in minor units, 0 for free (D222 point 6). */
    readonly seenMinor: number | undefined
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
  // A guest whose payment is over reads that it was not completed, so the song is theirs to ask for
  // again at once, while that payment is still being let go too (#1233).
  const earlier = existing === null ? null : await paymentBehind(stx, existing)
  if (asksStill(existing, earlier)) {
    return refuse('already_supporting')
  }
  if (await isSpentTap(stx, guest.actionId)) return refuse('request_settled')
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
  // so it belongs among their own requests and the DJ can see the interest. What the screen offers
  // in its place is a greeting to be read with the song, which is its own order (D203) and writes
  // no part of this row.
  const withDj = request.status === 'with_dj'
  // **The door this guest chose decides what their own ask is, and not yet what the song is**
  // (D199, Martin 12-09: "we let them pay, and then the song moves to the paid queue"). They asked
  // for money to be taken, so a payment is opened at tonight's price (D197) — and the song stays the
  // free request it was until their card is confirmed (D207), which is when `songHoldChecked`
  // (`money.ts`) moves it to the paid block. A card form nobody finishes therefore moves nothing,
  // and until then the free door on the song stays open to every other guest. D196's "a join takes
  // the kind of the request it joins" holds in one direction only: a free join cannot reach a paid
  // row, because the free door is not offered on one and an ask that arrives anyway is refused above.
  //
  // A join with no door behind it takes the row's kind, as D196 had it: the queue's "ask for it
  // too" shows no choice, so there is nothing to read off the tap. And the venue that has since
  // cleared its price takes nothing whatever the door said (D197): there is no price to charge.
  const chosenFree = price === null ? true : (guest.freeDoor ?? request.isFree)
  // A join is always on a song: `supportSongRequest` refuses every other kind, and the ask path
  // reaches this only through a live request for a song. So it is the song's own price — nothing
  // where this guest chose the free door, and nothing at all where the DJ has the song.
  const amountMinor = withDj || chosenFree || price === null ? 0 : price.requestMinor
  // What this tap costs decides whether it opens a payment at all: nothing on a song the DJ has,
  // and nothing through the free door (D199, D200).
  const free = amountMinor <= 0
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
  // The amount their button showed against the one this join will carry (D222 point 6). Not where
  // the DJ has the song: nothing is taken there, whatever the button said, and the answer makes an
  // offer of its own (D200), so there is no amount to agree to.
  const changed = withDj ? null : seenAmountRefusal(guest.seenMinor, amountMinor, currency)
  if (changed !== null) return changed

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
        // This tap's address, or none: a guest asking for it again after taking their
        // ask back is this tap's choice, never the one they gave the tap before it.
        receiptEmail: free ? null : guest.receiptEmail,
        // The card behind the payment before it says nothing about this one (#747).
        cardHash: null,
        supportedAt: sql`now()`,
        withdrawnAt: null,
        ...stx.provenance,
      },
    })

  const supporters = (await supportsOf(stx, request.id)).length
  await stx.tx
    .update(songRequests)
    .set({ supporters, ...stx.provenance, updatedAt: sql`now()` })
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
      // The backing the DJ's own set took nothing for (D200).
      ...(withDj ? { withDj: true } : {}),
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  // No row names the payment before it from here on: the worker lets it go (`paymentBehind`).
  if (earlier !== null && !earlier.settled) stx.owePaymentStep(earlier.id)
  // **The window the venue set is this guest's from their own tap** (D199, #1024): money arriving
  // on a song whose ask may be hours old, which without this the sweep would take a minute later
  // (`lockExpiredRequests`). The kind is never touched here — a song the DJ has is not demoted
  // (D166, D200), and the money this tap commits is not standing yet, so the demotion must not
  // read it.
  if (paymentId !== null) await restateReleaseWindow(stx, request, settings)
  await fillAwaitingSet(stx, night, settings)
  return accepted(guest.actionId, {
    // `free` says whether a payment was opened at all, which is what decides whether the door above
    // hands this guest a payment handle (#528): a free request's `song_supports` row opens none.
    // `withDj` says the DJ already has this song, so nothing was taken for it and what the screen
    // offers instead is a greeting to be read with it, ordered on its own (D200, D203).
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
 * a tap older than the row's current id finds nothing. Where that tap opened a payment, the payment
 * still says so (`isSpentTap`).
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

/**
 * The answer to a tap that already made its request. `repeated` says this answer wrote nothing: no
 * second request, and no payment row, so the door above it knows not to hand out a payment handle that
 * would name nothing (#528).
 */
function repeatOf(actionId: string, repeat: PriorTap): ServiceResult {
  return accepted(actionId, {
    details: { songRequestId: repeat.id, status: repeat.status, repeated: true },
  })
}

/**
 * Whether this tap already opened a payment that no row answers for any more (`requestOfAction` is
 * asked first): the guest took that ask back and a newer tap of theirs took its place on the row
 * (#1233). One tap never opens two payments, so when it arrives again it is refused, whatever became
 * of the song since; the ask it once made is over. Asked with the night in hand and before anything is
 * written, on every path that can open a payment. By the organisation, as the ids are unique.
 */
async function isSpentTap(stx: ServiceTx, actionId: string): Promise<boolean> {
  const [row] = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.tenantId, stx.tenantId), eq(payments.actionId, actionId)))
  return row !== undefined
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
 * its slot, and a paid request never counts. Neither does a paid ask of theirs on a free request
 * whose card is not confirmed yet (D207): the request is still free then, and their own ask is not.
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
        eq(songSupports.isFree, true),
        eq(songRequests.serviceDate, stx.serviceDate),
        eq(songRequests.isFree, true),
        eq(songRequests.status, 'waiting'),
        isNull(songRequests.settledAt),
      ),
    )
  return row?.n ?? 0
}

/**
 * How many greetings this guest (the song-session cookie's hash, per venue) has waiting for the DJ
 * tonight, which is what D203's cap counts. A greeting the DJ has marked — said or won't read — is
 * settled and no longer waiting, and so is one released or swept, so nothing the guest can no
 * longer see counts against them.
 */
async function waitingGreetingsOf(stx: ServiceTx, sessionHash: string): Promise<number> {
  const [row] = await stx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(songRequests)
    .where(
      and(
        eq(songRequests.venueId, stx.venueId),
        eq(songRequests.guestSessionHash, sessionHash),
        eq(songRequests.serviceDate, stx.serviceDate),
        eq(songRequests.kind, 'greeting'),
        isNull(songRequests.settledAt),
      ),
    )
  return row?.n ?? 0
}

/**
 * Whether this guest may ask for a greeting to be read with that song (D203), and which refusal
 * says why not.
 *
 * **Their own** means asked for by them or joined by them: a `song_supports` row they have not
 * taken back is as much theirs as the request itself (D166), and D203 names both ("asked for or
 * joined"). A request this venue does not hold and one belonging to somebody else are the same
 * code, because the guest is told the same thing by either and neither says anything about another
 * guest's request.
 */
async function attachmentRefusal(
  stx: ServiceTx,
  sessionHash: string,
  attachedToId: string,
): Promise<'attachment_not_yours' | 'attachment_not_a_song' | 'attachment_settled' | null> {
  const [row] = await stx.tx
    .select({
      kind: songRequests.kind,
      guestSessionHash: songRequests.guestSessionHash,
      settledAt: songRequests.settledAt,
    })
    .from(songRequests)
    .where(and(eq(songRequests.venueId, stx.venueId), eq(songRequests.id, attachedToId)))
  if (row === undefined) return 'attachment_not_yours'
  // **Their backing is what makes it theirs, asker or joiner** (D166). Every asker has a
  // `song_supports` row of their own from the ask itself (#528), and `withdrawSongRequest` takes
  // that row back by the same command a joiner uses: an asker whose own backing is withdrawn while
  // the song lives on somebody else's is no more its guest than a joiner who has left, so the one
  // check answers both. Their session alone is not read, because it stays on the request after the
  // backing behind it has gone.
  const theirs = await supportOf(stx, attachedToId, sessionHash)
  if (theirs === null || theirs.withdrawnAt !== null) return 'attachment_not_yours'
  if (row.kind !== 'song') return 'attachment_not_a_song'
  // Played, not played, withdrawn, refused, released or swept: there is no song left to read it
  // with, and the order is refused rather than quietly read on its own (D203).
  if (row.settledAt !== null) return 'attachment_settled'
  return null
}

/**
 * The venue's same-song cooldown (D168, D171: 30 minutes by default), and never shorter than the
 * DJ's undo of the play-mark that started it (D209): a song has one live request a night, so a new
 * one taken while the mark can still be undone would stand in the undo's way. A venue that set 0
 * therefore still waits that one minute.
 *
 * Read off the database's clock, as the mark was written and as the undo is judged: on the web
 * server's own the two minutes would not end together.
 */
async function sameSongTooSoon(
  stx: ServiceTx,
  settings: SongSettings,
  songId: string,
): Promise<'song_on_cooldown' | null> {
  const cooldown = await cooldownOf(stx, stx.serviceDate, songId)
  if (cooldown === null) return null
  const since = (await stx.dbNow()).getTime() - cooldown.lastPlayedAt.getTime()
  const pause = Math.max(settings.sameSongMinutes * 60_000, MARK_UNDO_MS)
  return since < pause ? 'song_on_cooldown' : null
}

// ---------------------------------------------------------------------------------------------

/** What a guest's phone sends to order a greeting (D203). */
export interface OrderGreetingRequest {
  readonly actionId: string
  readonly sessionHash: string
  readonly greetingText: string
  /**
   * The guest's own song they ask this greeting to be read with (D203), or null for one read on its
   * own. **A request to the DJ and not a promise**: nothing holds the song back for the greeting,
   * nothing reads the greeting because the song played, and the money is the greeting's own.
   */
  readonly attachedToId?: string | null
  /**
   * The address the payment provider sends its own confirmation of the payment to, where this guest
   * left one (D189 points 1 and 2); null for none, which is the ordinary case. Kept on their
   * `song_supports` row only until the hold ends (D189 point 8b), and only where the greeting is
   * paid for: a greeting the venue gives away has no payment for anybody to confirm (point 8a).
   */
  readonly receiptEmail?: string | null
  /**
   * The hash of the payment handle the guest's page keeps for its own card form (D127 2.2), as the
   * ask above takes one. The handle itself is the page's secret, given to the page once and never
   * stored; only this hash reaches us. Null on a greeting the venue gives away, which opens no
   * payment.
   */
  readonly handleHash?: string | null
  /** What the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
  readonly seenMinor?: number
}

/**
 * Orders a greeting: its own row, its own price, its own hold and its own mark (D203, which
 * supersedes D185 in full and the greeting parts of D169, D199 and D200).
 *
 * **What makes it an order and not a field on a song**: the money is taken when the DJ marks this
 * greeting said and by nothing else. So the row carries its own status, its own mark and its own
 * payment, and a song it asks to be read with is a note on it (`attached_to_id`) with no money rule
 * of its own — a greeting is never released because its song was marked, and a song never waits for
 * a greeting.
 *
 * **A refused greeting is simply ordered again** (D203): no re-send, no attempt limit and no final
 * refusal, so this one command is the whole of the guest's side of it. A guest may order as many
 * as they like through the night; `GREETINGS_WAITING_PER_GUEST` caps how many may be waiting for
 * the DJ at once, and the one over that is refused by name.
 */
export async function orderSongGreeting(
  stx: ServiceTx,
  command: OrderGreetingRequest,
): Promise<ServiceResult> {
  const repeat = await requestOfAction(stx, command.actionId)
  if (repeat !== null) {
    return repeatOf(command.actionId, repeat)
  }
  const settings = await readSongSettings(stx)
  if (settings === null || !settings.requestsOn) return refuse('requests_off')
  const night = await lockSongNight(stx, stx.serviceDate)
  if (night === null || !night.requestsOpen) return refuse('requests_closed')
  // The same tap sent twice at once: the other one had the night first and has made its greeting since
  // this one looked. A song's second tap finds the live request instead, and asks there again.
  const other = await requestOfAction(stx, command.actionId)
  if (other !== null) return repeatOf(command.actionId, other)
  if (await isSpentTap(stx, command.actionId)) return refuse('request_settled')
  // **The venue's own switch for greetings**: a venue may take songs and no greetings (D169,
  // D203, D204 one switch).
  if (!settings.greetingsOn) return refuse('greetings_off')

  if ((await waitingGreetingsOf(stx, command.sessionHash)) >= GREETINGS_WAITING_PER_GUEST) {
    return refuse('greeting_limit_reached')
  }

  const attachedToId = command.attachedToId ?? null
  if (attachedToId !== null) {
    const refusal = await attachmentRefusal(stx, command.sessionHash, attachedToId)
    if (refusal !== null) return refuse(refusal)
  }

  // **One price, whether a song is named with it or not** (D203, D204): the attachment is a note
  // to the DJ and has no money rule of its own, so ticking the dropdown can never move the price in
  // front of a guest. Where the venue has set no greeting price, its own no-charge switch decides
  // whether greetings are given away — off by default, because giving one away is the venue's to
  // choose and saying nothing is saying no (D196).
  const price = await currentSongPrice(stx)
  const greetingMinor = price?.greetingMinor ?? null
  const free = greetingMinor === null
  if (free && !settings.freeGreetingsOn) return refuse('free_greeting_not_allowed')
  const amountMinor = greetingMinor ?? 0
  const currency = price?.currency ?? stx.venue.currency
  if (!free && amountMinor <= 0) return refuse('no_price')
  // The amount their button showed against the one this greeting will carry (D222 point 6).
  const changed = seenAmountRefusal(command.seenMinor, amountMinor, currency)
  if (changed !== null) return changed

  const requestId = newId('sq')
  await stx.tx.insert(songRequests).values({
    id: requestId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: 'greeting',
    songId: null,
    attachedToId,
    guestSessionHash: command.sessionHash,
    greetingText: command.greetingText,
    status: 'waiting',
    actionId: command.actionId,
    isFree: free,
    amountMinor,
    currency,
    priceId: free ? null : (price?.id ?? null),
    supporters: 1,
    // **One clock, not two** (D200, D203). The window is the venue's release time from this
    // greeting's own payment, which is what `releaseAt` reads off the row's newest standing money,
    // and from this ask where the venue gives greetings away and there is no payment at all.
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

  // The guest who ordered it has a `song_supports` row like every guest of every request (D166):
  // the money is one guest's, and so is the address the provider may confirm it to.
  await stx.tx.insert(songSupports).values({
    id: newId('sb'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    songRequestId: requestId,
    guestSessionHash: command.sessionHash,
    actionId: command.actionId,
    paymentId,
    isFree: free,
    amountMinor: free ? 0 : amountMinor,
    // Only a paid greeting has a provider payment for the provider to send a confirmation of, so
    // one the venue gives away keeps no address at all (D189 point 8a: kept for that one purpose
    // and no other).
    receiptEmail: free ? null : (command.receiptEmail ?? null),
    ...stx.provenance,
  })

  await stx.log({
    kind: 'song_request.asked',
    songRequestId: requestId,
    ...(paymentId === null ? {} : { paymentId }),
    toState: 'waiting',
    details: {
      requestKind: 'greeting',
      attached: attachedToId !== null,
      free,
      amountMinor,
      currency,
    },
  })
  if (paymentId !== null) stx.owePaymentStep(paymentId)
  // The awaiting-play set is songs alone (D203), so a greeting never fills it and never waits for
  // room in it: the DJ reads the greetings waiting for them beside that set.
  return accepted(command.actionId, {
    details: { songRequestId: requestId, free, amountMinor, currency },
  })
}
