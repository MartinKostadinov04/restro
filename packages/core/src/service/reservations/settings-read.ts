// What Settings › Reservations draws (ticket #325): the venue's reservation rules and its spots with
// their seats, read as plain data. Read-only, on `withTenant`; every write is a command through
// `applyService`. Of part 2's values (`online`) the booking page switch (#577), what guests may do
// and whether a booking confirms itself (#580) are here, the ones a screen shows, and the
// prepayment's switch, amount and wording (#582), and whether it comes off the bill (D181, #682).

import { type DbPool, reservationSettings, spots, venueSpotKinds, withTenant } from '@restro/db'
import { and, eq, isNull } from 'drizzle-orm'
import { readVenueCapabilities } from '../table-capabilities'
import { bookingPlanOf } from './booking-plan'
import { closedDatesOf } from './closed-dates'
import { bookingPageOn } from './online'
import { type GuestMay, readOnlineSettings } from './online-settings'

/** One spot as the settings list shows it. */
export interface SettingsSpot {
  readonly id: string
  readonly name: string
  /** The words staff see for the spot's kind; the code when the kind has been removed. */
  readonly kindLabel: string
  /** The spot's own seats, or null when it takes its kind's. */
  readonly seats: number | null
  /** What the kind seats unless the spot says otherwise; null when the kind names no number. */
  readonly kindSeats: number | null
}

/** The venue's reservation rules and spots. */
export interface ReservationSettingsView {
  /** False until an owner sets the turn time: nothing else on the row can be written before. */
  readonly saved: boolean
  /** How long a spot is held, in minutes; null until the venue sets it (D135: no invented default). */
  readonly turnMinutes: number | null
  readonly phoneRequired: boolean
  readonly editPastNights: boolean
  readonly privateNotesOn: boolean
  /** The booking page takes requests (#577): the online booking switch. */
  readonly bookingPage: boolean
  /** What guests may do on the booking page (#580): a night, an Area, or their own spot. */
  readonly guestMay: GuestMay
  /** Whether a booking where the guest picked his own spot confirms itself (#580, D136). */
  readonly autoConfirm: boolean
  /**
   * What the venue could offer (#580): whether a plan with spots is drawn, and whether a visible
   * Area holds one of them. The screen keeps a choice off, with its reason, until it can be offered.
   */
  readonly bookingOffer: { readonly spots: boolean; readonly areas: boolean }
  /**
   * The booking's prepayment (#582, D136): whether a booking asks for one, its amount in minor units
   * of the venue's currency (null until chosen), and the club's own wording per language.
   */
  readonly prepayment: {
    readonly on: boolean
    readonly amountMinor: number | null
    readonly wording: Readonly<Record<string, string>>
    readonly refundWording: Readonly<Record<string, string>>
    /** "Take the prepayment off the bill when guests pay in the app" is on (D181). */
    readonly offBill: boolean
    /** A POS of the venue can take a prepayment off a close (`advanceDiscountOnClose`, D181). */
    readonly offBillOffered: boolean
  }
  /** One-off closed service days, newest first. */
  readonly closedDates: readonly string[]
  /** The club's own websites that may show the booking page in a frame (#609), as added. */
  readonly websites: readonly string[]
  /** The venue's spots still on a plan, by name. */
  readonly spots: readonly SettingsSpot[]
}

/** What a venue with no row yet means: D135's defaults, and no turn time. */
const NOT_SAVED = {
  saved: false,
  turnMinutes: null,
  phoneRequired: true,
  editPastNights: false,
  privateNotesOn: true,
  bookingPage: false,
  guestMay: 'night',
  autoConfirm: false,
  closedDates: [],
  websites: [],
} as const

/** A venue with no row: no prepayment, nothing off the bill. */
const NO_PREPAYMENT = {
  on: false,
  amountMinor: null,
  wording: {},
  refundWording: {},
  offBill: false,
} as const

/** Names the way staff count them: "2" before "10", "Bar 3" before "Bar 12". */
const BY_NAME = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** The venue's reservation settings and spots. */
export async function readReservationSettings(
  pool: DbPool,
  tenantId: string,
  venueId: string,
): Promise<ReservationSettingsView> {
  return withTenant(pool, tenantId, async (tx) => {
    const [row] = await tx
      .select()
      .from(reservationSettings)
      .where(eq(reservationSettings.venueId, venueId))
    const spotRows = await tx
      .select({
        id: spots.id,
        name: spots.name,
        kind: spots.kind,
        seats: spots.seats,
        kindLabel: venueSpotKinds.label,
        kindSeats: venueSpotKinds.defaultSeats,
      })
      .from(spots)
      .leftJoin(
        venueSpotKinds,
        and(
          eq(venueSpotKinds.tenantId, spots.tenantId),
          eq(venueSpotKinds.venueId, spots.venueId),
          eq(venueSpotKinds.key, spots.kind),
        ),
      )
      .where(and(eq(spots.venueId, venueId), isNull(spots.removedAt)))
    const list = spotRows
      .map(
        (spot): SettingsSpot => ({
          id: spot.id,
          name: spot.name,
          kindLabel: spot.kindLabel ?? spot.kind,
          seats: spot.seats,
          kindSeats: spot.kindSeats,
        }),
      )
      .sort((a, b) => BY_NAME.compare(a.name, b.name) || a.id.localeCompare(b.id))
    const offer = await bookingPlanOf(tx, venueId)
    const bookingOffer = {
      spots: offer.plans.some((plan) => plan.spots.length > 0),
      areas: offer.areas.length > 0,
    }
    const offBillOffered = (await readVenueCapabilities(tx, venueId)).some(
      (capabilities) => capabilities.advanceDiscountOnClose,
    )
    if (row === undefined) {
      return {
        ...NOT_SAVED,
        prepayment: { ...NO_PREPAYMENT, offBillOffered },
        bookingOffer,
        spots: list,
      }
    }
    const online = readOnlineSettings(row.online)
    return {
      saved: true,
      turnMinutes: row.turnMinutes,
      phoneRequired: row.phoneRequired,
      editPastNights: row.editPastNights,
      privateNotesOn: row.privateNotesOn,
      bookingPage: bookingPageOn(row),
      guestMay: online.guestMay,
      autoConfirm: online.autoConfirm,
      prepayment: {
        on: online.prepayment,
        amountMinor: online.prepaymentMinor,
        wording: online.prepaymentWording,
        refundWording: online.refundWording,
        offBill: online.prepaymentOffBill,
        offBillOffered,
      },
      bookingOffer,
      closedDates: closedDatesOf(row.closedDates).reverse(),
      websites: online.websites,
      spots: list,
    }
  })
}
