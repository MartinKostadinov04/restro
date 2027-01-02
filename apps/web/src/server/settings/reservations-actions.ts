'use server'

// The Reservations section's server actions (#325): thin wrappers over the reservation commands,
// one reversible change each. Each is a person's settings change: a `booking_settings` permission and a
// sign-in of the last 15 minutes, which the service write path checks (a PIN never reaches it) and
// the screen words. Nothing here is saved as a whole form. A change the booking page shows (the
// online booking switch, a closed date, what guests may choose) queues the venue's booking file
// with it (#577, #580), and so does a website the page may be framed by (#609).
import { idSchema, prepaymentsAllowed, WEBSITE_ORIGIN_MAX_LENGTH } from '@restro/core'
import { GUEST_MAY_VALUES } from '@restro/core/service'
import { z } from 'zod'
import { action } from '@/server/action'
import { prepaymentTermsOf } from '@/server/prepayment-terms'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getVenue } from '@/server/venues'

import { queueBookingFile } from './booking-file'
import {
  INVALID,
  inSettingsScope,
  refusedSettings,
  runSettingsCommand,
  type SettingsResult,
} from './scope'

const venueId = idSchema('vn')
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** The rules the venue switches or sets: only the keys it changes (the service path checks each). */
const Rules = z.strictObject({
  venueId,
  /** How long a spot is held, in minutes (D135). */
  turnMinutes: z.number().int().positive().max(1440).optional(),
  phoneRequired: z.boolean().optional(),
  editPastNights: z.boolean().optional(),
  privateNotesOn: z.boolean().optional(),
})

const OnDate = z.strictObject({ venueId, date })

/** The online booking switch (#577): whether the venue's booking page takes requests. */
const OnlineBooking = z.strictObject({ venueId, bookingPage: z.boolean() })

/** What guests may choose on the booking page, and whether a picked spot confirms itself (#580). */
const OnlineGuests = z.strictObject({
  venueId,
  guestMay: z.enum(GUEST_MAY_VALUES).optional(),
  autoConfirm: z.boolean().optional(),
})

/** One language's wording, saved when its field is left (an empty text removes it). */
const Wording = z.strictObject({
  language: z.enum(['bg', 'en']),
  text: z.string().max(2000),
})

/**
 * A booking's prepayment (#582): the switch and the amount (one reversible write), or one
 * language's prepayment or refund wording.
 */
const OnlinePrepayment = z.strictObject({
  venueId,
  prepayment: z.boolean().optional(),
  prepaymentMinor: z.number().int().min(1).max(1_000_000).optional(),
  prepaymentWording: Wording.optional(),
  refundWording: Wording.optional(),
})

/** "Take the prepayment off the bill when guests pay in the app" (D181, #682). */
const PrepaymentOffBill = z.strictObject({ venueId, on: z.boolean() })

/**
 * One of the club's own websites (#609): the command checks its shape (`WebsiteOriginSchema`, an
 * `https://` origin with no path) and stores it as the browser writes it.
 */
const Website = z.strictObject({ venueId, origin: z.string().max(WEBSITE_ORIGIN_MAX_LENGTH) })

/**
 * Runs one command at the venue and refreshes the page on success; `booking` queues the venue's
 * booking file in the same transaction.
 */
async function runAt(
  venue: string,
  command: Record<string, unknown>,
  booking = false,
): Promise<SettingsResult> {
  return inSettingsScope(venue, async (scope) => {
    const result = await runSettingsCommand(
      scope,
      command,
      booking ? { service: queueBookingFile(scope) } : {},
    )
    if (result.ok) revalidateVenueScreens(scope.venueId)
    return result
  })
}

/** Sets one or more of the venue's reservation rules. */
export const saveReservationRulesAction = action(
  {
    permission: 'booking_settings.rules',
    input: Rules,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...rules } = input
    return runAt(venue, { type: 'reservation_settings.set', ...rules })
  },
)

/** Closes a night. */
export const addClosedDateAction = action(
  {
    permission: 'booking_settings.closed',
    input: OnDate,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(
      input.venueId,
      {
        type: 'reservation_closed_date.add',
        date: input.date,
      },
      true,
    )
  },
)

/** Opens a closed night again. */
export const removeClosedDateAction = action(
  {
    permission: 'booking_settings.closed',
    input: OnDate,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(
      input.venueId,
      {
        type: 'reservation_closed_date.remove',
        date: input.date,
      },
      true,
    )
  },
)

/**
 * Switches the venue's booking page on or off (#577). Undo is the screen sending the previous
 * value again.
 */
export const saveOnlineBookingAction = action(
  {
    permission: 'booking_settings.online',
    input: OnlineBooking,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(
      input.venueId,
      { type: 'reservation_online.set', bookingPage: input.bookingPage },
      true,
    )
  },
)

/**
 * Sets what guests may choose on the booking page (a night, an Area, their own spot) or whether a
 * booking with a spot the guest picked confirms itself (#580). The booking file is queued with it:
 * the page offers the new choice once it is published. Undo is the screen sending the previous
 * value again.
 */
export const saveOnlineGuestsAction = action(
  {
    permission: 'booking_settings.online',
    input: OnlineGuests,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...change } = input
    if (change.guestMay === undefined && change.autoConfirm === undefined) return INVALID
    return runAt(venue, { type: 'reservation_online_guests.set', ...change }, true)
  },
)

/**
 * Adds a website that may show the booking page in a frame (#609). The booking file is queued with
 * it: the page's framing rule names the site once the file is published. Undo is the screen
 * removing it again.
 */
export const addWebsiteAction = action(
  {
    permission: 'booking_settings.online',
    input: Website,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(input.venueId, { type: 'reservation_website.add', origin: input.origin }, true)
  },
)

/** Removes a website (#609); Undo is the screen adding it again. */
export const removeWebsiteAction = action(
  {
    permission: 'booking_settings.online',
    input: Website,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return runAt(input.venueId, { type: 'reservation_website.remove', origin: input.origin }, true)
  },
)

/**
 * Switches "Take the prepayment off the bill when guests pay in the app" (D181, #682): the command
 * refuses it on where the venue asks for no prepayment, has no payment account, or no POS of the
 * venue can take a prepayment off a close. Only where the platform's prepayment gate is open, as
 * the prepayment itself. Undo is the screen sending the previous value again.
 */
export const savePrepaymentOffBillAction = action(
  {
    permission: 'booking_settings.prepay',
    input: PrepaymentOffBill,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    return inSettingsScope(input.venueId, async (scope) => {
      // After the venue is checked: who may not reach it learns nothing of the platform's gate.
      if (!prepaymentsAllowed(process.env)) return { ok: false, error: 'prepayments_closed' }
      const result = await runSettingsCommand(scope, {
        type: 'reservation_prepayment_off_bill.set',
        on: input.on,
      })
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    })
  },
)

/**
 * Sets a booking's prepayment (#582, D136): the switch and the amount together, or one language's
 * wording. Only where the platform's gate is open (`prepaymentsAllowed`: never in production); the
 * smallest amount the venue's payment account takes is read here from the provider's declared
 * minimum and checked by the command, which names it when it refuses (`below_minimum`). The booking
 * file is queued with it: the page asks for the prepayment once it is published.
 */
export const saveOnlinePrepaymentAction = action(
  {
    permission: 'booking_settings.prepay',
    input: OnlinePrepayment,
    venue: (input) => input.venueId,
    refused: refusedSettings,
    event: 'owner_settings_action_failed',
  },
  async ({ input }): Promise<SettingsResult> => {
    const { venueId: venue, ...change } = input
    if (Object.keys(change).length === 0) return INVALID
    return inSettingsScope(venue, async (scope) => {
      // After the venue is checked: who may not reach it learns nothing of the platform's gate.
      if (!prepaymentsAllowed(process.env)) return { ok: false, error: 'prepayments_closed' }
      const row = await getVenue(scope.tenantId, scope.venueId)
      if (!row) return { ok: false, error: 'venue_missing' }
      const terms = await prepaymentTermsOf(scope.tenantId, row)
      const result = await runSettingsCommand(
        scope,
        {
          type: 'reservation_online_prepayment.set',
          ...change,
          providerMinimumMinor: terms.minimumMinor,
        },
        { service: queueBookingFile(scope) },
      )
      if (result.ok) revalidateVenueScreens(scope.venueId)
      return result
    })
  },
)
