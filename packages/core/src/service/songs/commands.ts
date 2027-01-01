// Every song-request command, as the service engine sees it (ticket #521; D122 §9, design §2.1).
// `SONG_COMMANDS` is spread into `SERVICE_COMMANDS`, so **every** write to the song tables goes
// through `applyService`, with its origins, permission, provenance, row locks, idempotency and Log
// entry (rule 1). Nothing else writes them; the write-target guard (`write-targets.test.ts`) fails
// the build if anything tries.
//
// The permissions are D171's, and there are only two keys:
// - `songs.queue` — the DJ's night: the play-marks and their undo, the one-tap refusals, and how
//   many requests sit with them at once ("adjustable from the DJ's own screen as well, because the
//   person who knows the number is the DJ"). A greeting needs no key of its own: marking one said
//   is `songs.mark_played` and refusing it `songs.mark_not_played`, the same two taps (D203);
// - `settings.songs` — the venue's settings and its prices; settings-class, so a PIN on a shared
//   device never reaches the price of a request and a stale sign-in asks for the password again
//   (D122 §7).
//
// **The door has no key of its own.** D171: "who may open and close requests is not a setting: it
// reuses the roles that already hold the ordering pause" — so the door's commands ask for
// `ordering.pause`. They ask for `songs.queue` beside it (D212): the door stands on the DJ's
// screen, which only that key opens.
//
// **Where the PIN falls.** The DJ's taps are quick on a shared device, which is D141's own test read
// honestly: a play-mark is one tap of his night, and on a shared device the Log names the device's
// account — in a club, the booth's own account, which is exactly the name worth having. The
// settings and the prices are not quick, because they are money and settings.
//
// **No guest event is recorded by any command here.** T84's nine kinds (D142) are the guest page's
// taps on a table's menu, and a song request has no table (D170). A later ticket that wants song
// requests in the night's numbers adds its kinds to T84's model first, rather than borrowing one
// that means something else.
//
// Nothing here calls a POS or a payment provider (rule 7, D127, D134): no connector and no provider
// package is imported by any module in this folder, the guard test checks it file by file, and
// `connectors-only-from-worker` in `.dependency-cruiser.cjs` already forbids it from `core`.

import { z } from 'zod'

import { idSchema } from '../../ids'
import { SONG_REPORT_REASONS, SONG_REPORT_REPLY_MAX } from '../../song-report'
import { type CommandDefinition, defineCommand } from '../definition'
import { askSongRequest, orderSongGreeting, supportSongRequest, withdrawSongRequest } from './ask'
import {
  autoStopSongRequests,
  releaseExpiredSongRequests,
  setSongDoor,
  sweepSongNight,
} from './door'
import {
  captureSongHold,
  releaseSongHold,
  SONG_CANCELLING_ASKS,
  SONG_HOLD_READING_STATUSES,
  songAccountGone,
  songHoldChecked,
  songHoldCreated,
  songHoldDue,
  songHoldEmailRefused,
  songHoldStuck,
  songHoldUnknown,
} from './money'
import { markSongNotPlayed, markSongPlayed, undoSongMark } from './queue'
import { replySongReport, reportSongRequest } from './reports'
import { SONG_DJ_REASONS, SONG_MONEY_REASONS } from './rows'
import { clearSongPrices, setAwaitingSetSize, setSongPrices, setSongSettings } from './settings'

const songRequestId = idSchema('sq')
const songId = idSchema('sg')
const paymentId = idSchema('py')

/** A venue's service day, as the worker names the night (D45: a night, never a calendar date). */
const serviceDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/**
 * The sha-256 of the guest's session cookie (D121, D165). The caller hashes it; the cookie itself
 * never reaches a command, never reaches the Log and is never stored (row 1.14a).
 */
const sessionHash = z.string().regex(/^[0-9a-f]{64}$/)

/** A payment handle's hash, the same shape the table's and a booking's prepayment use. */
const handleHash = z.string().regex(/^[0-9a-f]{64}$/)

/**
 * The name a guest chooses to show, or null for none (D162: "each guest still chooses whether his
 * own shows"). Trimmed, short, and never a name he did not type.
 */
const guestName = z.string().trim().min(1).max(40).nullable()

/**
 * The email a guest may leave on the pay step so the **payment provider** sends him its own
 * confirmation of the payment (D189 points 1 and 2). Optional and never required: null is the
 * ordinary case, and nothing about the request waits on one. Trimmed and validated here as the
 * provider seam validates one (`z.email().max(254)`): an address that is not one is refused, never
 * stored as it came. Restro sends no payment email of its own for a song request.
 */
const receiptEmail = z.string().trim().pipe(z.email().max(254)).nullable()

/**
 * A greeting's words (D169). The prototype's own length limit and control-character stripping come
 * across as they are (row 1.23: no blocked-word list, no checks beyond these) — the DJ's eyes are
 * the filter, and he sees the text before it is read.
 */
const greetingText = z
  .string()
  .transform((text) => text.replaceAll(/[\p{Cc}\p{Cf}]/gu, ' ').trim())
  .refine((text) => text.length >= 1 && text.length <= 200)

/** Money as integer minor units (rule 8): never a decimal, never a float. */
const minor = z.number().int().min(0).max(1_000_000)

/** *Backend*: a provider's id, in the database's pattern (rule 3: it never reaches a guest). */
const providerRefText = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/)

/** A short code, as the database names one. */
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

/** The card form's values: opaque, kept only while the guest is at the form (`pay.ts`). */
const formValues = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().min(1).max(2000))
  .refine((values) => Object.keys(values).length <= 16)

/**
 * The provider's reading of one song payment, restated field by field as a booking's prepayment
 * restates it: the platform never passes a provider's own response object into a command.
 */
const holdReading = z.strictObject({
  ref: providerRefText,
  status: z.enum(SONG_HOLD_READING_STATUSES),
  needsGuestAction: z.boolean(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  heldMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  capturedMinor: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  captureBefore: z.iso.datetime({ offset: true }).nullable(),
  threeDs: code.nullable(),
  authorisationCode: z.string().min(1).max(64).nullable(),
  /** The provider's opaque key for the card behind it, or null: backend only (#747). */
  cardKey: z.string().min(1).max(200).nullable(),
})

export const SONG_COMMANDS = {
  // --- The guest's phone (D162, D165, D166, D169, D170) ---------------------------------------
  // One tap, one action id. A repeat of the same id answers with the request it already made, so a
  // phone back from a lost signal never asks twice and never pays twice.
  'song_request.ask': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_request.ask'),
      actionId: z.uuid(),
      sessionHash,
      /** The amount the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
      seenMinor: minor.optional(),
      songId,
      guestName: guestName.optional(),
      receiptEmail: receiptEmail.optional(),
      /** Asked without paying, where the venue allows it (D171: off wherever a price is set). */
      free: z.boolean().optional(),
      /**
       * The hash of the payment handle the guest's page minted for its own card form (D127 2.2), as
       * a booking's prepayment sends one. Left out on a free request, which opens no payment.
       */
      handleHash: handleHash.optional(),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: askSongRequest,
  }),
  'song_request.support': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_request.support'),
      actionId: z.uuid(),
      sessionHash,
      /** The amount the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
      seenMinor: minor.optional(),
      songRequestId,
      guestName: guestName.optional(),
      receiptEmail: receiptEmail.optional(),
      /**
       * The hash of the payment handle the guest's page minted for its own card form (D127 2.2), as
       * a booking's prepayment sends one. Left out on a free request, which opens no payment.
       */
      handleHash: handleHash.optional(),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: supportSongRequest,
  }),
  'song_request.withdraw': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_request.withdraw'),
      sessionHash,
      songRequestId,
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: withdrawSongRequest,
  }),
  // **A greeting is its own order** (D203), so it is its own command beside the ask and never a
  // field on it: its own price, its own hold, and the DJ's mark on it is what takes the money. One
  // command covers every way a guest reaches it — the greeting screen, and the offer the tap on a
  // song the DJ already has carries back (D200) — because there is one order to make.
  //
  // One tap, one action id, as the ask: a phone back from a lost signal is answered with the
  // greeting it already ordered and pays once. The attachment is a request to the DJ with no money
  // rule of its own, so it never changes what this costs.
  'song_request.order_greeting': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_request.order_greeting'),
      actionId: z.uuid(),
      sessionHash,
      /** The amount the guest's button showed, 0 for free: compared, never charged (D222 point 6). */
      seenMinor: minor.optional(),
      greetingText,
      /**
       * The guest's own song request this greeting is to be read with (D203), or left out for one
       * read on its own. Their own: asked for by them, or joined by them.
       */
      attachedToId: songRequestId.optional(),
      /**
       * The hash of the payment handle the guest's page minted for its own card form (D127 2.2), as
       * the ask sends one. Left out where the venue gives greetings away, which opens no payment.
       */
      handleHash: handleHash.optional(),
      /**
       * The address the provider sends its own confirmation of the payment to, where the guest left
       * one (D189 points 1 and 2), as the ask takes one. The handler keeps it only where the
       * greeting is paid for (point 8a).
       */
      receiptEmail: receiptEmail.optional(),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: orderSongGreeting,
  }),
  // A report on his own request, from a fixed list of reasons (#530, row 1.18). One tap, one action
  // id; the same tap again is the same report. It writes an alert and a Log line and moves nothing
  // the published queue carries.
  'song_request.report': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_request.report'),
      actionId: z.uuid(),
      sessionHash,
      songRequestId,
      reason: z.enum(SONG_REPORT_REASONS),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: reportSongRequest,
  }),
  // Staff look at a report, or close it; a close needs the written reply (#530). The key of the
  // request queue, which the managers and owners who answer such a dispute hold. Not a quick tap on
  // a shared device: the reply is a person's own words and the Log names him.
  'songs.reply_report': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.reply_report'),
      alertId: idSchema('al'),
      state: z.enum(['reviewing', 'closed']),
      reply: z
        .string()
        .transform((text) => text.replaceAll(/[\p{Cc}\p{Cf}]/gu, ' ').trim())
        .refine((text) => text.length <= SONG_REPORT_REPLY_MAX)
        .optional(),
    }),
    origins: ['staff'],
    permission: 'songs.queue',
    idempotency: 'by_nature',
    handle: replySongReport,
  }),

  // --- The DJ's queue (D164, D167, D169) -----------------------------------------------------
  // "Played" is the only command in the feature that can lead to money being taken, and even it
  // takes nothing itself: it sets the status and the sixty seconds, and `songPaymentStep` decides.
  'songs.mark_played': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.mark_played'), songRequestId }),
    origins: ['staff'],
    permission: 'songs.queue',
    // A greeting has its own permission: which one this row needs is asked with it in hand.
    asks: { any: ['songs.play', 'songs.greeting'] },
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: markSongPlayed,
  }),
  // "Didn't play", with one reason from D167's short fixed list. The platform's own reasons (the
  // ninety minutes, the night's end, a guest's withdrawal, a refused greeting) are not in the
  // schema: the DJ cannot tap them, because they are not his to say.
  'songs.mark_not_played': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.mark_not_played'),
      songRequestId,
      reason: z.enum(SONG_DJ_REASONS),
    }),
    origins: ['staff'],
    permission: 'songs.queue',
    asks: 'songs.refuse',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: markSongNotPlayed,
  }),
  // The sixty-second undo of a start (D164). Only a play-mark can be undone: "didn't play" released
  // the money at once (D167), so there is nothing for an undo to put back.
  'songs.undo_mark': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.undo_mark'), songRequestId }),
    origins: ['staff'],
    permission: 'songs.queue',
    asks: { any: ['songs.play', 'songs.greeting'] },
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: undoSongMark,
  }),
  // **A greeting is answered by the same two taps as a song** (D203): `songs.mark_played` above is
  // the said-mark, which is what takes its money, and `songs.mark_not_played` is the refusal, which
  // lets it go. So there is no `approve`/`refuse` pair of its own, and no mark that is a state and
  // no money — which is what made a greeting hard to read in the Log.
  // How many requests sit with the DJ at once: his own control as well as the owner's setting
  // (D171). His key, and a tap like the rest of his night.
  'songs.set_awaiting_size': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.set_awaiting_size'),
      awaitingSetSize: z.number().int().min(1).max(20),
    }),
    origins: ['staff'],
    permission: 'songs.queue',
    asks: 'songs.waiting_size',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: setAwaitingSetSize,
  }),

  // --- The door to new requests (D168, D171) -------------------------------------------------
  // `ordering.pause`, because D171 says the door is not a setting of its own: it reuses the roles
  // that already hold the pause; and `songs.queue`, which opens the screen it is on. Opening a night writes its record; a guest's ask never does.
  'songs.open_door': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.open_door') }),
    origins: ['staff'],
    permission: 'ordering.pause',
    asks: 'songs.door',
    alsoNeeds: ['songs.queue'],
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: (stx) => setSongDoor(stx, { open: true }),
  }),
  'songs.close_door': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.close_door') }),
    origins: ['staff'],
    permission: 'ordering.pause',
    asks: 'songs.door',
    alsoNeeds: ['songs.queue'],
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: (stx) => setSongDoor(stx, { open: false }),
  }),

  // --- The venue's settings and prices (D162, D169, D171) ------------------------------------
  // Settings-class: the person's own sign-in, and the password again after a stale one (D122 §7).
  'song_settings.set': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_settings.set'),
      requestsOn: z.boolean().optional(),
      freeRequestsOn: z.boolean().optional(),
      autoStopMinutes: z.number().int().min(0).max(240).optional(),
      sameSongMinutes: z.number().int().min(0).max(1440).optional(),
      releaseMinutes: z.number().int().min(5).max(720).optional(),
      greetingsOn: z.boolean().optional(),
      freeGreetingsOn: z.boolean().optional(),
      showGuestNames: z.boolean().optional(),
      freeRequestsPerGuest: z.number().int().min(1).max(20).optional(),
    }),
    origins: ['staff'],
    permission: 'settings.songs',
    asks: 'songs.settings',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setSongSettings,
  }),
  // A price change writes a new current row and ends the old one, so a request already waiting keeps
  // the price it was taken at (D162 point 4).
  'song_prices.set': defineCommand({
    schema: z.strictObject({
      type: z.literal('song_prices.set'),
      requestMinor: minor.min(1),
      greetingMinor: minor.min(1).nullable(),
    }),
    origins: ['staff'],
    permission: 'settings.songs',
    asks: 'songs.prices',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setSongPrices,
  }),
  // Taking the price away ends the current row and writes no successor, so every request from now
  // on is free (D196) and the ones already waiting keep what they were asked at. Its own command
  // because a cleared price cannot be a row: `song_prices` requires `request_minor > 0`, and that
  // guardrail is not weakened to make room for one (D67).
  'song_prices.clear': defineCommand({
    schema: z.strictObject({ type: z.literal('song_prices.clear') }),
    origins: ['staff'],
    permission: 'settings.songs',
    asks: 'songs.prices',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: (stx) => clearSongPrices(stx),
  }),

  // --- The worker (D163, D168, and decision log row 1.13) ------------------------------------
  // The venue's automatic stop, which D168 makes the weaker of the two controls: a night the DJ has
  // opened again is never closed by it a second time.
  'songs.auto_stop': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.auto_stop'), serviceDate }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: autoStopSongRequests,
  }),
  // The ninety minutes (D163, row 1.22): the money goes back whatever the DJ is doing.
  'songs.release_expired': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.release_expired'), serviceDate }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: releaseExpiredSongRequests,
  }),
  // The night's end: whatever is still held when the music stops (row 1.13).
  'song_night.sweep': defineCommand({
    schema: z.strictObject({ type: z.literal('song_night.sweep'), serviceDate }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: sweepSongNight,
  }),
  // --- The hold at the provider (#523; D125, D126, D127) --------------------------------------
  // The worker's own steps, each one only writing down what the provider answered. None of them
  // can reach a capture: `songs.hold_checked` hands a reading that says the money was taken to
  // `songs.capture_hold`'s own handler, which refuses unless the play-mark makes it due.
  'songs.hold_created': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.hold_created'),
      paymentId,
      providerPaymentRef: providerRefText,
      formValues,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldCreated,
  }),
  'songs.hold_checked': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.hold_checked'),
      paymentId,
      reading: holdReading,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldChecked,
  }),
  // A hold that may still stand at the provider, handed to the release: the hold's own call had no
  // answer, a capture was refused with the hold still standing (#523), its guest asked again over
  // it (#1233), or Restro will never charge it (#1290). The reasons decided inside `songs.hold_checked` are not askable here
  // (`SONG_CANCELLING_ASKS`). Either way the payment is only marked `cancelling`; the release settles it
  // on a reading.
  'songs.hold_unknown': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.hold_unknown'),
      paymentId,
      reason: z.enum(SONG_CANCELLING_ASKS).optional(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldUnknown,
  }),
  // The worker's last look before it asks the provider for a played song's money (#1241): is it due by
  // the database's clock, with the night in hand, or how long is left? It writes nothing.
  'songs.hold_due': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.hold_due'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldDue,
  }),
  // The recovery's alarm on a hold that was to be let go and still is not (#1233), or whose money is
  // due and is not taken (#1261), as `prepayment.stuck` is a booking's; and the check's on a card form
  // that is over and of which no reading could be recorded (`unreadForm`, #1294). Restro's team is
  // told once of each code, and the payment is not changed.
  'songs.hold_stuck': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.hold_stuck'),
      paymentId,
      unreadForm: z.literal(true).optional(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldStuck,
  }),
  // What the provider answered. The capture is refused unless the request was marked played and the
  // undo window has closed — the one road to a capture in the whole feature (#521's acceptance).
  'songs.capture_hold': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.capture_hold'),
      paymentId,
      capturedMinor: minor.min(1),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: captureSongHold,
  }),
  // The provider refused the hold because of the email the guest left for its own confirmation
  // (#915; D189 point 1a): a defect of ours that costs a guest their request, so Restro's team is
  // told. The command carries the payment and nothing else — there is no field on it for the
  // address or for the provider's own words about it, which quote the address back (D189 point 8).
  'songs.hold_email_refused': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.hold_email_refused'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songHoldEmailRefused,
  }),
  // A release, never a refund (row 1.18): nothing was taken, so there is nothing to give back.
  'songs.release_hold': defineCommand({
    schema: z.strictObject({
      type: z.literal('songs.release_hold'),
      paymentId,
      // Why the song did not play, or why the hold itself ended (`SONG_HOLD_REASONS`): a release
      // is a release whichever it is, and never a refund (row 1.18).
      reason: z.enum(SONG_MONEY_REASONS),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: releaseSongHold,
  }),
  'songs.account_gone': defineCommand({
    schema: z.strictObject({ type: z.literal('songs.account_gone'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: songAccountGone,
  }),
} as const satisfies Record<string, CommandDefinition>
