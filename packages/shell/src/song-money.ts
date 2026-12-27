// What the guest reads about the money of a song request (#523; D163, decision log rows 1.18 and
// 1.22). Pure: one view in, one of `SongMoneyStrings`' lines out.
//
// The rule this file exists to keep: **a release is not a refund.** The hold was never a charge, so
// a request that did not play owes the guest nothing back and he is told that nothing was taken.
// The bill's refund words are for money that did leave the card (`paidRefundSending`, `paidRefunded`,
// `paidRefundFailed`); no release may borrow them, and `song-money.test.ts` holds the two apart. The
// one line here that says refunded is `playedRefunded`: a payment that was taken, all of it given back
// since (#1388).
//
// The reason codes are read as plain text, not as a type: the shell never imports the service layer
// (dependency-cruiser's `pure-layers-no-io`), so the vocabulary is restated here and an unknown code
// falls back on the request itself, and last on "not played · nothing was taken" — the safest thing
// to say about money nobody took. A card that will never be charged (`not_charged`) gets that last
// line only where the DJ ended the request: otherwise nobody turned it down.
// SR-4 (#524) owns the song screen and places these lines; this file owns which line is true.

import type { SongMoneyStrings } from './strings'

/** Which of the money lines is true for a request. */
export type SongMoneyOutcome = keyof SongMoneyStrings

/** Every outcome, for a test or a preview that wants to show them all. */
export const SONG_MONEY_OUTCOMES = [
  'held',
  'settling',
  'taken',
  'playedRefunded',
  'playedNotTaken',
  'notPlayed',
  'withdrawn',
  'notInTime',
  'nightEnded',
  'notCompleted',
  'sameCard',
  'playedUnconfirmed',
  'unconfirmed',
] as const satisfies readonly SongMoneyOutcome[]

/**
 * What the guest's own second ask looks like from the outside: the request's status, the state of
 * their payment and the reason one of them carries. All three are the strings the guest API hands
 * the page; a free request (no payment) has `moneyState: null` and is never about money at all.
 */
export interface SongMoneyView {
  /** The request's status (`waiting`, `with_dj`, `played`, `released`, `swept`, …). */
  readonly status: string
  /** This guest's payment state (`held`, `captured`, `released`, …); null on a free request. */
  readonly moneyState: string | null
  /** The payment's reason where it has one, else the request's; null while nothing has ended. */
  readonly reason: string | null
  /**
   * The Log says this guest's own payment was held at some point (#773). Left out, it is unknown,
   * and unknown never earns the "payment wasn't completed" headline (D72).
   */
  readonly moneyWasHeld?: boolean
  /**
   * **This guest's own ask** is free, so they have no payment and no money line of theirs is ever
   * about a hold that did not stand. Their own row's kind, which is why it is not named for the
   * request's (D199): a song they asked for free that a later guest paid for is a paid request,
   * and they still owe nothing on it.
   */
  readonly ownFree?: boolean
  /** All of what this guest's own card was charged is refunded (#1388). */
  readonly refundedInFull?: true | undefined
}

/** The release reasons that say the hold never stood, so there was never anything to take. */
const NEVER_STOOD = [
  'card_not_completed',
  'hold_refused',
  'hold_expired',
  'hold_unknown',
  'paying_unavailable',
]

/** Which line is true for this view. Pure; never throws, so a new code can never blank the screen. */
export function songMoneyOutcome(view: SongMoneyView): SongMoneyOutcome {
  if (view.moneyState === 'captured') {
    return view.refundedInFull === true ? 'playedRefunded' : 'taken'
  }
  // Restro lost access while an ask had no definite answer (#1290). Read before everything else:
  // the lines below say that nothing was taken, or that the payment is still going, and here nobody
  // can know the first and the second is not true.
  if (view.moneyState === 'outcome_unknown') {
    return view.status === 'played' ? 'playedUnconfirmed' : 'unconfirmed'
  }
  // Restro lost access and the card will never be charged (#1290): over with nothing taken, as a
  // release is, though the bank and not Restro lets the hold go.
  const neverCharged = view.moneyState === 'not_charged'
  if (
    neverCharged ||
    view.moneyState === 'released' ||
    view.status === 'released' ||
    view.status === 'swept'
  ) {
    const reason = view.reason ?? ''
    // Their own act is read first, and it is not a defensive branch: a guest may take their ask
    // off a request that other guests keep alive (`core/service/songs/ask.ts` drops the request only
    // once every guest has gone), and that request then plays. For them the true line is their
    // withdrawal, not a venue that failed to take his money.
    if (reason === 'guest_withdrew') return 'withdrawn'
    // His own refused tap, read beside his own act and before the played check: the same card was
    // already behind this song, so his hold was let go (#747). Payments settled that, and it is what
    // he must read even if the song then plays - "Played · nothing was taken" would be true and
    // would tell him nothing about the tap that was refused.
    if (reason === 'same_card') return 'sameCard'
    // Then the request's status, before any reason: a song the guest heard was played, whatever the
    // money did afterwards. No reason code - today's `capture_refused`, a hold that lapsed before
    // the capture, or one written later - may tell him his song did not happen.
    if (view.status === 'played') return 'playedNotTaken'
    if (NEVER_STOOD.includes(reason)) return 'notCompleted'
    // The same idea said through the Log instead of a reason, and the one the worker cannot fool:
    // when the request is settled before the card check runs, the release is written with the
    // request's own reason (`songReleaseReason`), so a payment that never held can carry
    // `not_played_in_time` or `night_ended`. A paid request whose hold never stood never waited in
    // the queue, and the headline answers from the same fact as the release sub-line (`releaseOf`).
    // A guest who asked for nothing to be taken has no payment, so `notCompleted` stays
    // unreachable for them (`endedFree`).
    if (view.ownFree === false && view.moneyWasHeld === false) return 'notCompleted'
    if (reason === 'not_played_in_time') return 'notInTime'
    if (reason === 'night_ended') return 'nightEnded'
    // An unknown or missing reason falls back on what the request itself says: the night's sweep
    // where it was swept, and otherwise the safest true sentence - nothing was taken.
    if (view.status === 'swept') return 'nightEnded'
    if (view.status === 'withdrawn') return 'withdrawn'
    // Where neither the DJ nor the night ended it, the request ended because this was the last money
    // behind it, and "not played" would read as the DJ's refusal.
    if (neverCharged && view.status !== 'not_played' && view.status !== 'refused') {
      return 'notCompleted'
    }
    return 'notPlayed'
  }
  // Marked played with the money still in flight (the hold standing, or a refused capture being let
  // go): the paid line comes from a captured payment alone, never from the play-mark (D72).
  // His refused tap is read before the play-mark too (#747): a `same_card` hold is being let go,
  // not processed, and `settling` would say the venue is still taking his money. `songStage`
  // substitutes `released` for a `cancelling` payment everywhere else; the played path keeps the
  // raw state, because a refused capture does read `settling` there.
  if (view.reason === 'same_card') return 'sameCard'
  if (view.status === 'played') return 'settling'
  if (view.status === 'withdrawn') return 'withdrawn'
  if (view.status === 'not_played' || view.status === 'refused') return 'notPlayed'
  return 'held'
}
