// The Settings › Reservations view the component tests start from: online booking off, guests
// asking for a night, no prepayment, so each test states only what it is about. One copy, because
// the panel, its online-booking card and the rows under it are now tested apart (#997) and four
// fixtures of one view would drift. Not part of the app.
import type { ReservationsView } from '@/server/settings/reservations-view'

export const VENUE_ID = 'vn_0000000000000000000001'
export const BOOKING_ADDRESS = 'https://restro.example/book/night-group/club-night'

/** Every part of the section the person's to change, or none of them. */
export const mayAll = (may: boolean): ReservationsView['may'] => ({
  rules: may,
  closed: may,
  online: may,
  prepay: may,
  plan: may,
})

/** The view, with the settings and the rest of it a test cares about put over the defaults. */
export function makeReservationsView(
  settings: Partial<ReservationsView['settings']> = {},
  more: Partial<ReservationsView> = {},
): ReservationsView {
  return {
    venueId: VENUE_ID,
    hoursScreen: 'ordering-settings',
    hoursQuery: {},
    may: mayAll(true),
    email: 'owner@example.com',
    settings: {
      saved: true,
      turnMinutes: 120,
      phoneRequired: true,
      editPastNights: false,
      privateNotesOn: true,
      bookingPage: false,
      guestMay: 'night',
      autoConfirm: false,
      bookingOffer: { spots: false, areas: false },
      closedDates: [],
      websites: [],
      spots: [],
      prepayment: {
        on: false,
        amountMinor: null,
        wording: {},
        refundWording: {},
        offBill: false,
        offBillOffered: false,
      },
      ...settings,
    },
    bookingAddress: BOOKING_ADDRESS,
    prepayment: { allowed: false, payingOn: false, currency: 'EUR', minimumMinor: 50 },
    plan: { plans: [], spots: [], kinds: [], tables: [], unreadable: 0 },
    ...more,
  }
}
