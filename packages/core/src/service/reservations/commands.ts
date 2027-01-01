// Every reservation command, as the service engine sees it (ticket #323; D122 §9, design §2.1).
// `RESERVATION_COMMANDS` is spread into `SERVICE_COMMANDS`, so **every** write to the reservation
// tables goes through `applyService`, with its origins, permission, provenance, row locks,
// idempotency and Log entry (rule 1). Nothing else writes them; the write-target guard
// (`write-targets.test.ts`) fails the build if anything tries.
//
// The permissions are D141's eight, no more:
// - `reservations.tonight` — the hostess's taps: arrivals, the waiting list, the plan's spots,
//   **taking** a booking (create, copy), **working** any booking whoever took it (edit, cancel:
//   D135 13.18, S20 of the 11-18 screen review), **answering** an online request (confirm,
//   decline: #578) and taking out one she made herself (#328);
// - `reservations.manage` — the manager's acts on the booking book (D135: "stays the manager's"):
//   take out another's, restore, and put back what the night's end closed; being the wider key,
//   it also edits and cancels (`alsoPermittedBy`); and a pending prepayment's payment link and
//   "Paid in cash" (#583; Martin 11-30 on #322);
// - `reservations.block` — blocking and unblocking spots;
// - `reservations.end_night` — ending the night (D138);
// - `reservations.edit_past` — not a command's own key: the handler reads it when the night it is
//   asked to write has already passed (`nightWritable`), so the same command serves both cases;
// - `reservations.pay_rule` — the pay rule a party carries (#334) and the money on a booking (the
//   prepayment's amount, "Record money…"): a key of its own, so a venue may give a hostess the rule
//   without giving her the booking book;
// - `settings.reservations`, `settings.guests` — the plan, the spots, the settings and the guest
//   records; settings-class, so a PIN on a shared device never reaches them (`isSettingsPermission`).
//
// **Where the PIN falls is D141's own rule:** "if the tap only says where people are sitting
// tonight, it is a tap; if it writes the booking book, touches money, touches a guest's details or
// ends the night, it is four digits." So `quickOnSharedDevice` is set on the taps — the status
// moves and their Undo, the spots held, freed and changed, the waiting list and its order — and on
// nothing else: the booking book, the blocks and the night's end ask for the PIN on a shared
// device, and the settings-class two for the person's own sign-in. Which commands are quick is
// pinned in `commands.test.ts`.
//
// **No guest event is recorded by any command here.** T84's event model (D142) is the guest
// phone's: its nine kinds are the menu, the bag, Send, paying, a waiter call and the language, each
// one a tap on the guest page. A reservation is staff work, and what it leaves behind is a Log
// entry (D141) — so there is no kind here to emit, and inventing one would be the second answer to
// a question D142 settles. A later ticket that wants reservations in the night's numbers adds its
// kinds to T84's model first.
//
// Nothing here calls a POS (D134, rule 7): no connector is imported by any module in this folder,
// and `connectors-only-from-worker` in `.dependency-cruiser.cjs` already forbids it from `core`.

import { z } from 'zod'

import type { PermissionKey } from '../../access'
import { idSchema } from '../../ids'
import { PlanScenerySchema } from '../../plan-scenery'
import { SPOT_PLACE_FIELDS, SPOT_SYMBOLS, spotPlaceIssues } from '../../spot-shapes'
import { WebsiteOriginSchema } from '../../website-origin'
import { type CommandDefinition, defineCommand } from '../definition'
import { endTheNightNow } from '../night-end'
import { confirmReservation, declineReservation } from './answer'
import {
  arriveReservation,
  holdReservationSpots,
  releaseReservationSpots,
  seatWalkIn,
  setGuestCount,
  undoReservationArrival,
} from './arrive'
import {
  cancelReservation,
  copyReservation,
  createReservation,
  deleteReservation,
  editReservation,
  restoreReservation,
} from './book'
import { BOOKING_SPOTS_PICKED_MAX } from './booking-plan'
import { changeTables } from './change-tables'
import { addClosedDate, ClosedDateSchema, removeClosedDate } from './closed-dates'
import { cancelReservationByGuest } from './guest-link'
import { eraseGuest, saveGuest, setGuestPrivateNote } from './guests'
import { clearArchivedMakers } from './makers'
import {
  DeductedAtPosSchema,
  deductedAtPos,
  MoneyAnswerSchema,
  RecordMoneySchema,
  recordMoney,
} from './money'
import { sweepPassedNight } from './night'
import { requestReservation, setOnlineBooking } from './online'
import { setOnlineGuests } from './online-choice'
import { GUEST_MAY_VALUES, PREPAYMENT_MAX_MINOR } from './online-settings'
import { TurnMinutesSchema } from './overlap'
import { SetPayRuleSchema, setReservationPayRule } from './pay-rule'
import { PinActionsSchema } from './pin-fall'
import {
  removePlan,
  removeSpot,
  removeSpotKind,
  savePlan,
  saveSpot,
  saveSpotKind,
  setSpotSeats,
} from './plan'
import {
  closePrepaymentUnresolved,
  OnlinePrepaymentSchema,
  PrepaymentAccountGoneSchema,
  PrepaymentAmountSchema,
  PrepaymentCancelSchema,
  PrepaymentCapturedSchema,
  PrepaymentCheckSchema,
  PrepaymentCloseUnresolvedSchema,
  PrepaymentHoldCreatedSchema,
  PrepaymentHoldUnknownSchema,
  PrepaymentSettleSchema,
  PrepaymentStuckSchema,
  prepaymentAccountGone,
  prepaymentCancel,
  prepaymentCaptured,
  prepaymentCheck,
  prepaymentHoldCreated,
  prepaymentHoldUnknown,
  prepaymentSettle,
  prepaymentStuck,
  setOnlinePrepayment,
  setPrepaymentAmount,
} from './prepayment'
import { PrepaymentOffBillSchema, setPrepaymentOffBill } from './prepayment-deduction'
import {
  GuestPaySchema,
  PaidInCashSchema,
  PrepaymentWarnSchema,
  paidInCash,
  payReservationByGuest,
  SendPaymentLinkSchema,
  sendPaymentLink,
  warnPrepayment,
} from './prepayment-pending'
import { setReservationSettings } from './settings'
import {
  addToWaitingList,
  putBackReservation,
  removeBlock,
  reorderWaitingList,
  saveBlock,
  setReservationStatus,
  undoPutBack,
} from './tonight'
import { addWebsite, removeWebsite } from './websites'

const reservationId = idSchema('rv')
const spotId = idSchema('sp')
const planId = idSchema('fp')
const guestId = idSchema('gu')

/** A venue's service day, as the caller names the night (D45: never a calendar date). */
const serviceDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** An hour on the clock, as an instant: the caller's time zone work is already done. */
const instant = z.iso.datetime()

/** A short code, never free text: a reason, a spot kind, a status. */
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)

/** A name staff type. Trimmed length is checked by the column itself. */
const name = z.string().trim().min(1).max(60)

/** The spots a command names, in the order the person tapped them (the refusal names the first). */
const spotIds = z.array(spotId).max(40)

/** A note staff type: never a phone number or an email (those live on the guest record, D140). */
const note = z.string().max(500).nullable()

/** How the caller names the party: the venue's record, a number, or a name on the book. */
const party = {
  guestId: guestId.optional(),
  phone: z.string().min(6).max(40).optional(),
  guestName: z.string().trim().min(1).max(80).optional(),
  partyLabel: z.string().trim().min(1).max(80).optional(),
}

/** A party size; a block carries none. */
const partySize = z.number().int().min(1).max(500)

/**
 * The status a command may move a reservation to: every one of the nine **except** Requested,
 * which only a booking made online starts in (D136), **except Declined**, which only the answer to
 * a request gives (`reservation.decline`, or the night's end: #578), and **except Seated**, because marking a
 * party present opens its table's codes and so has a command of its own (`reservation.arrive`,
 * #329). Leaving Seated out of the schema is what makes a second seat path impossible rather than
 * merely unlikely: a caller asking for it is refused before any handler runs. Listed rather than
 * filtered, so the type a handler gets is the union itself.
 */
const StatusSchema = z.enum([
  'reserved',
  'waiting',
  'finished',
  'no_show',
  'cancelled',
  'not_seated',
])

/** The hostess's answer to "are these the same guests?"; never defaulted (#329). */
const sameGuests = z.boolean()

/** The reservation commands, by type. */
export const RESERVATION_COMMANDS = {
  // --- The plan, its spots and the venue's spot kinds (settings work) ------------------------
  'plan.save': defineCommand({
    schema: z.strictObject({
      type: z.literal('plan.save'),
      planId: planId.optional(),
      name,
      makeCurrent: z.boolean().optional(),
      scenery: PlanScenerySchema.optional(),
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: savePlan,
  }),
  'plan.remove': defineCommand({
    schema: z.strictObject({ type: z.literal('plan.remove'), planId }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: removePlan,
  }),
  'spot.save': defineCommand({
    // The shape folder's own check (#327): a shape it does not hold, a spot off the plan's grid, a
    // circle that is not round or a rotation on one it would not turn is refused here, by its own
    // code, instead of reaching the column constraints.
    schema: z
      .strictObject({
        type: z.literal('spot.save'),
        spotId: spotId.optional(),
        planId,
        name: z.string().trim().min(1).max(40),
        kind: code,
        ...SPOT_PLACE_FIELDS,
        seats: z.number().int().min(1).max(100).nullable().optional(),
        tableId: idSchema('tb').nullable().optional(),
      })
      .superRefine(spotPlaceIssues),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: saveSpot,
  }),
  'spot.remove': defineCommand({
    schema: z.strictObject({ type: z.literal('spot.remove'), spotId }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: removeSpot,
  }),
  // A spot's seats alone (#325). The plan editor (#397) saves seats with the rest of the spot
  // through `spot.save`; this stays for a caller that changes the number alone. Empty seats put the
  // spot back on its kind's default.
  'spot.set_seats': defineCommand({
    schema: z.strictObject({
      type: z.literal('spot.set_seats'),
      spotId,
      seats: z.number().int().min(1).max(100).nullable(),
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setSpotSeats,
  }),
  // The venue's one-off closed dates (#325; D136): the venue's own service hours are not copied
  // here, only the nights it is shut on top of them. The list is one value of the settings row, so
  // two changes queue on the venue's row instead of overwriting each other.
  'reservation_closed_date.add': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_closed_date.add'),
      date: ClosedDateSchema,
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.closed',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: addClosedDate,
  }),
  'reservation_closed_date.remove': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_closed_date.remove'),
      date: ClosedDateSchema,
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.closed',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: removeClosedDate,
  }),
  'spot_kind.save': defineCommand({
    schema: z.strictObject({
      type: z.literal('spot_kind.save'),
      key: code,
      label: z.string().trim().min(1).max(40),
      /** Its legend symbol (#327): a name out of the folder's list, never a picture of its own. */
      symbol: z.enum(SPOT_SYMBOLS).optional(),
      /** Whether the plan offers this kind as a filter (D134). */
      filters: z.boolean().optional(),
      defaultSeats: z.number().int().min(1).max(100).nullable().optional(),
      sortKey: z
        .string()
        .regex(/^[A-Za-z][0-9A-Za-z]*$/)
        .max(40)
        .optional(),
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: saveSpotKind,
  }),
  'spot_kind.remove': defineCommand({
    schema: z.strictObject({ type: z.literal('spot_kind.remove'), key: code }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.plan',
    idempotency: 'by_nature',
    handle: removeSpotKind,
  }),
  // --- The venue's reservation settings --------------------------------------------------------
  // The turn time is one value (D135). `pin_actions` is where the PIN falls (#324, below);
  // `online` (#325) gets its defaults when the row is made and is not written again from here.
  'reservation_settings.set': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_settings.set'),
      turnMinutes: TurnMinutesSchema.max(1440).optional(),
      editPastNights: z.boolean().optional(),
      privateNotesOn: z.boolean().optional(),
      phoneRequired: z.boolean().optional(),
      // Where the PIN falls (D141, #324): the actions this call moves. An action left out keeps
      // what the venue had, and one it never chose follows D141's default.
      pinActions: PinActionsSchema.optional(),
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    // Where the PIN falls has its own permission; every other value of the row is the rules'.
    asksOf: ({ pinActions, ...rules }) => {
      const keys: PermissionKey[] = pinActions === undefined ? [] : ['booking_settings.pin']
      const other = Object.entries(rules).some(
        ([key, value]) => key !== 'type' && value !== undefined,
      )
      return other || keys.length === 0 ? [...keys, 'booking_settings.rules'] : keys
    },
    // A settings-class change: the password is asked again after a stale sign-in (D122 §7, #325).
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: setReservationSettings,
  }),
  // The booking page on or off (#577; spec #322 story 26). A settings-class switch like the rest of
  // the reservation settings: the person's own sign-in, the password again after a stale one. It
  // locks the venue's row because `online` is written back whole.
  'reservation_online.set': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_online.set'),
      bookingPage: z.boolean(),
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.online',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: setOnlineBooking,
  }),
  // What guests may do on the booking page, and whether a booking confirms itself (#580; spec #322
  // stories 26, 27). Settings-class like the switch above, and locked the same way.
  'reservation_online_guests.set': defineCommand({
    schema: z
      .strictObject({
        type: z.literal('reservation_online_guests.set'),
        guestMay: z.enum(GUEST_MAY_VALUES).optional(),
        autoConfirm: z.boolean().optional(),
      })
      .refine((value) => value.guestMay !== undefined || value.autoConfirm !== undefined),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.online',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: setOnlineGuests,
  }),
  // The club's own websites, which may show the booking page in a frame (#609; story 31): a list
  // of up to three, settings-class and locked like the switch above. Undo is the other command.
  'reservation_website.add': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_website.add'),
      origin: WebsiteOriginSchema,
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.online',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: addWebsite,
  }),
  'reservation_website.remove': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_website.remove'),
      origin: WebsiteOriginSchema,
    }),
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.online',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: removeWebsite,
  }),
  // --- The guest records (D140) ----------------------------------------------------------------
  'guest.save': defineCommand({
    schema: z.strictObject({
      type: z.literal('guest.save'),
      guestId: guestId.optional(),
      phone: z.string().min(6).max(40).optional(),
      name: z.string().trim().min(1).max(80).nullable().optional(),
      email: z.string().max(200).nullable().optional(),
      note: note.optional(),
      isRegular: z.boolean().optional(),
      archived: z.boolean().optional(),
    }),
    origins: ['staff'],
    // The venue's list is everyone's who works the door (D140, #333): read, added to and edited
    // with "working tonight's reservations". It touches a guest's details, so it is not quick on a
    // shared device: the PIN names who changed the list (D141). Erasing stays `settings.guests`.
    permission: 'reservations.tonight',
    asks: 'guests.edit',
    idempotency: 'by_nature',
    handle: saveGuest,
  }),
  // A manager's own private note, which other staff never read (D140): the privacy is the read's,
  // because the row is keyed by the staff member whose note it is.
  'guest.private_note': defineCommand({
    schema: z.strictObject({
      type: z.literal('guest.private_note'),
      guestId,
      note,
    }),
    origins: ['staff'],
    permission: 'settings.guests',
    asks: 'guests.notes_edit',
    idempotency: 'by_nature',
    handle: setGuestPrivateNote,
  }),
  // Erasing somebody cannot be taken back, so it asks for the password again on top of the
  // person's own sign-in (D122 §7's `freshSignIn`, which `settings.guests` already implies for the
  // sign-in itself).
  'guest.erase': defineCommand({
    schema: z.strictObject({ type: z.literal('guest.erase'), guestId }),
    origins: ['staff'],
    permission: 'settings.guests',
    asks: 'guests.erase',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: eraseGuest,
  }),
  // --- The booking book ------------------------------------------------------------------------
  'reservation.create': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.create'),
      serviceDate,
      startsAt: instant,
      endsAt: instant.nullable().optional(),
      turnMinutes: TurnMinutesSchema.max(1440).nullable().optional(),
      kind: z.enum(['booking', 'walk_in']),
      // No Seated here either: a party created already sitting is a walk-in being seated, which
      // opens a table, so `reservation.seat_walk_in` is the only way to make one (#329).
      status: z.enum(['reserved', 'waiting']),
      partySize,
      note: note.optional(),
      reason: code.nullable().optional(),
      spotIds: spotIds.optional(),
      ...party,
      // The booking form's "Save to the regulars" tick (#333). Only on taking a booking, which asks
      // for the PIN on a shared device: the waiting list's one tap never writes the regulars.
      saveAsRegular: z.boolean().optional(),
    }),
    origins: ['staff'],
    // Taking a booking is the hostess's work (D141, #328): the same key as her floor.
    permission: 'reservations.tonight',
    // The form's "Save to the regulars" tick writes the venue's guest list as well.
    asksOf: ({ saveAsRegular }) =>
      saveAsRegular === true ? ['bookings.take', 'guests.edit'] : ['bookings.take'],
    idempotency: 'by_nature',
    handle: createReservation,
  }),
  'reservation.edit': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.edit'),
      reservationId,
      // The version the form was opened on (`version.ts`): an edit over somebody's change is
      // refused `reservation_stale`.
      expectedVersion: instant.optional(),
      startsAt: instant.optional(),
      endsAt: instant.nullable().optional(),
      turnMinutes: TurnMinutesSchema.max(1440).nullable().optional(),
      partySize: partySize.optional(),
      note: note.optional(),
      partyLabel: z.string().trim().min(1).max(80).nullable().optional(),
      name: z.string().trim().min(1).max(80).optional(),
      phone: z.string().min(6).max(40).nullable().optional(),
      reason: code.nullable().optional(),
      spotIds: spotIds.optional(),
    }),
    origins: ['staff'],
    // Whoever works tonight edits a booking, whoever took it (D135 13.18), and the booking book's
    // wider key does too; four digits on a shared device (D141, `pin-fall.ts`).
    permission: 'reservations.tonight',
    asks: 'bookings.edit',
    alsoPermittedBy: ['reservations.manage'],
    idempotency: 'by_nature',
    handle: editReservation,
  }),
  'reservation.cancel': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.cancel'),
      reservationId,
      reason: code.nullable().optional(),
      /** What happens to the money on it (#584): asked only where there is money. */
      money: MoneyAnswerSchema.optional(),
    }),
    origins: ['staff'],
    // The hostess on duty cancels a colleague's booking (D135 13.18), and so does whoever holds the
    // booking book's key; four digits on a shared device.
    permission: 'reservations.tonight',
    asks: 'bookings.cancel',
    alsoPermittedBy: ['reservations.manage'],
    idempotency: 'by_nature',
    handle: cancelReservation,
  }),
  // Answering an online request (#578; spec #322, Implementation Decision 2): Confirm makes it
  // Reserved and gives it its spots in the same command, refusing a spot taken meanwhile by name;
  // Decline makes it Declined. Each emails a guest with an address. Both write the booking book, so
  // both take four digits on a shared device (D141: "confirm or decline an online request").
  'reservation.confirm': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.confirm'),
      reservationId,
      spotIds: spotIds.optional(),
    }),
    origins: ['staff'],
    // Answering a request is whoever works tonight's reservations (#578); four digits on a shared
    // device (D141). The booking book's key alone does not widen it (S20 pins the widened list).
    permission: 'reservations.tonight',
    asks: 'bookings.online',
    idempotency: 'by_nature',
    handle: confirmReservation,
  }),
  'reservation.decline': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.decline'),
      reservationId,
    }),
    origins: ['staff'],
    // Answering a request is whoever works tonight's reservations (#578); four digits on a shared
    // device (D141). The booking book's key alone does not widen it (S20 pins the widened list).
    permission: 'reservations.tonight',
    asks: 'bookings.online',
    idempotency: 'by_nature',
    handle: declineReservation,
  }),
  // A guest's request from the booking page (#577; D136): the one reservation command a guest
  // sends. It names the night, the party and how to reach him, and where the venue offers them an
  // Area or his own spots (#580); never a status or a time: it arrives as Requested and a hostess
  // answers it, unless his own spot confirms it (`online-choice.ts`). No permission (a guest holds none);
  // what guards it is Turnstile, checked by its caller before it reaches here (`requestBooking`),
  // and the venue's own switch, checked inside.
  'reservation.request': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.request'),
      /** The page's own id for this tap: a retry of the same request is answered the same. */
      actionId: z.uuid(),
      serviceDate,
      partySize: z.number().int().min(1).max(50),
      guestName: z.string().trim().min(1).max(80),
      phone: z.string().trim().min(6).max(40),
      email: z.email().max(200),
      note: z.string().trim().max(500).nullable().optional(),
      /** The Area asked for, where the venue offers Areas (#580). */
      areaId: idSchema('ar').nullable().optional(),
      /** The spots the guest picked himself, where the venue offers spots (#580). */
      spotIds: z.array(spotId).max(BOOKING_SPOTS_PICKED_MAX).optional(),
      /**
       * The hash of the booking page's payment handle (#582), sent only while the platform lets
       * prepayments run (`prepaymentsAllowed`): without it no prepayment is asked.
       */
      prepaymentHandleHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
      /**
       * The prepayment the page showed, in minor units, 0 where it showed none: compared with what
       * the booking would be asked, never charged (D222 point 6).
       */
      seenPrepaymentMinor: z.number().int().min(0).max(PREPAYMENT_MAX_MINOR).optional(),
      /**
       * The guest ticked "Email me the receipt" (#585): kept only where the venue can send a
       * prepayment's receipt (`prepaymentReceiptWanted`), as a boolean in the `asked` entry.
       */
      receiptByEmail: z.boolean().optional(),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: requestReservation,
  }),
  // The guest calls his booking off from his own link (#579; spec #322 stories 8 and 34): a guest
  // command like the request, with no permission. What lets it in is the link: it carries the hash
  // of the link's token (never the token), and only the booking with that hash is touched.
  // Turnstile is checked by its caller first (`cancelGuestBooking`).
  'reservation.guest_cancel': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.guest_cancel'),
      /** The page's own id for this tap. */
      actionId: z.uuid(),
      tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: cancelReservationByGuest,
  }),
  // D135's "delete": the line leaves the night's list without becoming a cancellation nobody made.
  // The row stays (app code deletes nothing), so Restore can put it back and the Log still names it.
  'reservation.delete': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.delete'),
      reservationId,
      reason: code.nullable().optional(),
      /** What happens to the money on it (#584): asked only where there is money. */
      money: MoneyAnswerSchema.optional(),
    }),
    origins: ['staff'],
    // The engine lets in whoever works tonight's reservations; the handler then asks for
    // `reservations.manage` unless the line is the actor's own (D135: deleting another's stays the
    // manager's). The check needs the row, so it is made inside the transaction.
    permission: 'reservations.tonight',
    // Their own line or, asked inside with the row in hand, anybody's.
    asks: { any: ['bookings.take', 'bookings.delete_any'] },
    idempotency: 'by_nature',
    handle: deleteReservation,
  }),
  'reservation.restore': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.restore'),
      reservationId,
    }),
    origins: ['staff'],
    permission: 'reservations.manage',
    asks: 'bookings.delete_any',
    alsoNeeds: ['reservations.tonight'],
    idempotency: 'by_nature',
    handle: restoreReservation,
  }),
  'reservation.copy': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.copy'),
      reservationId,
      serviceDate,
      startsAt: instant,
      endsAt: instant.nullable().optional(),
      spotIds: spotIds.optional(),
    }),
    origins: ['staff'],
    // A copy is a booking taken again on another night: the hostess's key, like taking one (#328).
    permission: 'reservations.tonight',
    asks: 'bookings.take',
    idempotency: 'by_nature',
    handle: copyReservation,
  }),
  // --- The pay rule a party carries (#334; D135, D122 §5) -------------------------------------
  // Its own key, Manager-class, which a venue may give a hostess: the rule touches money, and a
  // hostess who may seat a party need not be the one who decides how it pays. A table's own
  // setting still beats it and the sheet says so; the rule lasts for that sitting (`pay-rule.ts`).
  // Not quick on a shared device: money is D141's own line for four digits.
  'reservation.set_pay_rule': defineCommand({
    schema: z.strictObject({
      ...SetPayRuleSchema.shape,
      reservationId,
    }),
    origins: ['staff'],
    permission: 'reservations.pay_rule',
    asks: 'booking_money.rule',
    idempotency: 'by_nature',
    handle: setReservationPayRule,
  }),
  // --- A booking's prepayment (#582; D136) -------------------------------------------------------
  // The settings: settings-class like the booking page's switch, and locked the same way.
  'reservation_online_prepayment.set': defineCommand({
    schema: OnlinePrepaymentSchema,
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.prepay',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: setOnlinePrepayment,
  }),
  // Taking the prepayment off the bill when guests pay in the app (D181, #682): the same class.
  'reservation_prepayment_off_bill.set': defineCommand({
    schema: PrepaymentOffBillSchema,
    origins: ['staff'],
    permission: 'settings.reservations',
    asks: 'booking_settings.prepay',
    freshSignIn: true,
    venueLock: 'update',
    idempotency: 'by_nature',
    handle: setPrepaymentOffBill,
  }),
  // The amount Confirm takes, on the reservation's sheet: money on a reservation, the pay rule's
  // own key (Manager-class, which a venue may give a hostess).
  'reservation.prepayment_amount': defineCommand({
    schema: PrepaymentAmountSchema,
    origins: ['staff'],
    permission: 'reservations.pay_rule',
    asks: 'booking_money.rule',
    idempotency: 'by_nature',
    handle: setPrepaymentAmount,
  }),
  // The money on a reservation (#584): "Record money…" on the sheet, by hand, and what became of
  // it. Money, so the pay rule's own key, and four digits on a shared device (D141). On a closed
  // booking it also ends a pending prepayment (#669).
  'reservation.record_money': defineCommand({
    schema: RecordMoneySchema,
    origins: ['staff'],
    permission: 'reservations.pay_rule',
    asks: 'booking_money.record',
    idempotency: 'by_nature',
    handle: recordMoney,
  }),
  // "Deducted in the POS" on Tonight (D180): whoever works tonight's floor says the party's
  // prepayment came off its bill. Only a Log entry; on a shared device, four digits name the hand
  // (it touches money, D141's line, so no tap fall maps it).
  'reservation.deducted_at_pos': defineCommand({
    schema: DeductedAtPosSchema,
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'booking_money.till',
    idempotency: 'by_nature',
    handle: deductedAtPos,
  }),
  // The worker's steps: the provider's hold, its reading, the capture and the release.
  'prepayment.hold_created': defineCommand({
    schema: PrepaymentHoldCreatedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentHoldCreated,
  }),
  'prepayment.check': defineCommand({
    schema: PrepaymentCheckSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentCheck,
  }),
  'prepayment.cancel': defineCommand({
    schema: PrepaymentCancelSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentCancel,
  }),
  'prepayment.hold_unknown': defineCommand({
    schema: PrepaymentHoldUnknownSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentHoldUnknown,
  }),
  'prepayment.settle': defineCommand({
    schema: PrepaymentSettleSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentSettle,
  }),
  // The venue removed Restro from the account it was asked at (D213, #1290): it ends not charged.
  'prepayment.account_gone': defineCommand({
    schema: PrepaymentAccountGoneSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentAccountGone,
  }),
  'prepayment.captured': defineCommand({
    schema: PrepaymentCapturedSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentCaptured,
  }),
  // A prepayment that has not moved past the recovery's bound (#661), or whose card form is over and
  // no reading of it could be recorded (#1294): Restro's team is told once.
  'prepayment.stuck': defineCommand({
    schema: PrepaymentStuckSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: prepaymentStuck,
  }),
  // "Close as unresolved" (#661, Martin 11-30): a prepayment that never settled, 7 days past its
  // capture deadline, closed in Restro only. An owner's: the provider's own right
  // (`settings.connect_payments`, which disconnecting the provider asks too, and only Owner holds
  // of the default roles), on the person's own sign-in, never a PIN on a shared device.
  'reservation.prepayment_close_unresolved': defineCommand({
    schema: PrepaymentCloseUnresolvedSchema,
    origins: ['staff'],
    permission: 'settings.connect_payments',
    asks: 'booking_money.close',
    freshSignIn: true,
    idempotency: 'by_nature',
    handle: closePrepaymentUnresolved,
  }),
  // --- A prepayment still waiting for the guest's money (#583; D136) -------------------------
  // Sending the payment link and recording cash are for whoever manages the booking book
  // (`reservations.manage`; Martin 11-30 on #322), each under that person's name in the Log; four
  // digits on a shared device. Changing the amount stays the pay rule's own key.
  'reservation.send_payment_link': defineCommand({
    schema: SendPaymentLinkSchema,
    origins: ['staff'],
    permission: 'reservations.manage',
    asks: 'booking_money.link',
    idempotency: 'by_nature',
    handle: sendPaymentLink,
  }),
  'reservation.paid_in_cash': defineCommand({
    schema: PaidInCashSchema,
    origins: ['staff'],
    permission: 'reservations.manage',
    asks: 'booking_money.cash',
    idempotency: 'by_nature',
    handle: paidInCash,
  }),
  // The pay step of the guest's own link: a guest command like the link's Cancel, let in by the
  // link's token hash alone; Turnstile is checked by its caller first (`payGuestBooking`).
  'reservation.guest_pay': defineCommand({
    schema: GuestPaySchema,
    origins: ['guest'],
    permission: null,
    idempotency: 'by_nature',
    handle: payReservationByGuest,
  }),
  // The worker's warning 48 hours before a hold's own deadline, once per hold.
  'prepayment.warn': defineCommand({
    schema: PrepaymentWarnSchema,
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: warnPrepayment,
  }),
  // --- Tonight's floor -------------------------------------------------------------------------
  'reservation.set_status': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.set_status'),
      reservationId,
      status: StatusSchema,
      reason: code.nullable().optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    // The one status a screen sends is the no-show; the other moves are the door's or a cancel.
    asksOf: ({ status }) => [
      status === 'no_show'
        ? 'bookings.no_show'
        : status === 'cancelled'
          ? 'bookings.cancel'
          : 'bookings.arrive',
    ],
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    undoable: { kinds: ['reservation.status'] },
    handle: setReservationStatus,
  }),
  // Arrived: the one tap that marks a party present and opens its table's codes, through the open
  // path ordering uses (#329). `sameGuests` is the hostess's answer where a table is already open;
  // with none the command is refused `same_guests_unanswered` rather than guessing for her.
  'reservation.arrive': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.arrive'),
      reservationId,
      spotIds: spotIds.min(1).optional(),
      endsAt: instant.nullable().optional(),
      partySize: partySize.optional(),
      sameGuests: sameGuests.optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.arrive',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    undoable: { kinds: ['reservation.status'] },
    handle: arriveReservation,
  }),
  // People who walked up to a free spot: two taps on the plan, no name and no hour to fill in.
  'reservation.seat_walk_in': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.seat_walk_in'),
      serviceDate,
      spotIds: spotIds.min(1),
      partySize,
      endsAt: instant.nullable().optional(),
      note: note.optional(),
      sameGuests: sameGuests.optional(),
      ...party,
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.arrive',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: seatWalkIn,
  }),
  // More people joining a party already sitting: the number changes and nothing of the table does
  // — this is never "New guests" (#329).
  'reservation.set_guests': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.set_guests'),
      reservationId,
      partySize,
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.arrive',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: setGuestCount,
  }),
  'reservation.put_back': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.put_back'),
      reservationId,
    }),
    origins: ['staff'],
    // The hostess's own No-show is hers to put back; one the night's end marked asks the handler
    // for the booking book's key (`reservations.manage`), read from the Log (#332).
    permission: 'reservations.tonight',
    // Their own no-show; one the night's end closed is asked inside, from the Log.
    asks: { any: ['bookings.no_show', 'bookings.put_back'] },
    idempotency: 'by_nature',
    handle: putBackReservation,
  }),
  // The Undo of putting back a party the night's end marked: the toast's button (#332).
  'reservation.undo_put_back': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.undo_put_back'),
      reservationId,
    }),
    origins: ['staff'],
    permission: 'reservations.manage',
    asks: 'bookings.put_back',
    alsoNeeds: ['reservations.tonight'],
    idempotency: 'by_nature',
    handle: undoPutBack,
  }),
  // The Undo of an arrival (D135): where the party came from is read from the Log, never from a
  // second copy on the row (D141), and so are the tables that arrival opened, which it closes
  // again. Offered for thirty seconds and refused `undo_expired` after them (#329).
  'reservation.undo_arrival': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.undo_arrival'),
      reservationId,
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.arrive',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: undoReservationArrival,
  }),
  'reservation.hold_spots': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.hold_spots'),
      reservationId,
      spotIds: spotIds.min(1),
      // Moving a party that is already sitting opens its new table, so the same question is asked
      // where that table is already open (#329).
      sameGuests: sameGuests.optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.tables',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: holdReservationSpots,
  }),
  // "Free": the party has gone, so its spots go back and its tables' codes close (#329). A bill
  // closing never does this by itself and this never ends the party (D134, D136).
  'reservation.release_spots': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.release_spots'),
      reservationId,
      spotIds: spotIds.optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.tables',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: releaseReservationSpots,
  }),
  // "Change tables" (#331, D137): the party's spots become the ones the hostess saved, and in a
  // swap the other party's too, in one write. The codes follow through the door's own paths; no
  // bill moves (that is the till's, D110).
  'reservation.change_tables': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation.change_tables'),
      reservationId,
      from: spotIds,
      spotIds,
      swap: z.strictObject({ reservationId, from: spotIds, spotIds }).optional(),
      sameGuests: sameGuests.optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.tables',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: changeTables,
  }),
  // The waiting list is a queue on `reservations`, not a table (D137): a walk-in with the Waiting
  // status and a fractional queue key.
  'waiting.add': defineCommand({
    schema: z.strictObject({
      type: z.literal('waiting.add'),
      serviceDate,
      partySize,
      note: note.optional(),
      // The occasion, as the booking form's own field offers it (#330): a booking saved with no
      // spot lands here, and what she typed is not dropped on the way.
      reason: code.nullable().optional(),
      ...party,
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.waiting',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: addToWaitingList,
  }),
  'waiting.reorder': defineCommand({
    schema: z.strictObject({
      type: z.literal('waiting.reorder'),
      reservationId,
      afterId: reservationId.nullable().optional(),
      beforeId: reservationId.nullable().optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.tonight',
    asks: 'bookings.waiting',
    quickOnSharedDevice: true,
    idempotency: 'by_nature',
    handle: reorderWaitingList,
  }),
  // --- Blocks (D137: a block is a reservation of its own kind) ---------------------------------
  'block.save': defineCommand({
    schema: z.strictObject({
      type: z.literal('block.save'),
      reservationId: reservationId.optional(),
      serviceDate,
      startsAt: instant,
      endsAt: instant.nullable().optional(),
      spotIds: spotIds.min(1),
      reason: code.nullable().optional(),
      note: note.optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.block',
    asks: 'bookings.block',
    idempotency: 'by_nature',
    handle: saveBlock,
  }),
  'block.remove': defineCommand({
    schema: z.strictObject({
      type: z.literal('block.remove'),
      reservationId,
      reason: code.nullable().optional(),
    }),
    origins: ['staff'],
    permission: 'reservations.block',
    asks: 'bookings.block',
    idempotency: 'by_nature',
    handle: removeBlock,
  }),
  // --- The night's end and a night that has passed (D138; #332) -----------------------------
  // The admin's early end: the night of her service day, closed now. It takes no date and no count
  // from the caller — the night is the one going on, and the bills still open are counted under the
  // locks of the write itself. The closing hour reaches the same write from `hours.close_tables`.
  // A PIN action on a shared device (D141: it ends the night); no bulk undo exists for it.
  'night.end': defineCommand({
    schema: z.strictObject({ type: z.literal('night.end') }),
    origins: ['staff'],
    permission: 'reservations.end_night',
    asks: 'bookings.end_night',
    idempotency: 'by_nature',
    handle: endTheNightNow,
  }),
  // The one reservation command the worker runs once a night **has passed** (its service day
  // ended, D45): the night's end's sweep again, for whatever it left — a party seated after the
  // hour, a night nobody ended. A worker actor holds no permission, so this command needs none.
  'reservation_night.sweep': defineCommand({
    schema: z.strictObject({
      type: z.literal('reservation_night.sweep'),
      serviceDate,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: sweepPassedNight,
  }),
  // D186 (#788): the daily purge tick clears the name of a staff member 18 months after the
  // archiving (`retain_until`) off the bookings they took; the booking stays. Worker only, and a
  // worker actor holds no permission.
  'reservation_makers.clear': defineCommand({
    schema: z.strictObject({ type: z.literal('reservation_makers.clear') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    handle: clearArchivedMakers,
  }),
} as const satisfies Record<string, CommandDefinition>
