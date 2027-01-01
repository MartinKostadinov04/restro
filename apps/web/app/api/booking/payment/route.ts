// GET /api/booking/payment: how a booking's prepayment stands, by the page's handle in
// X-Restro-Payment (#582); POST: the guest is back from the card form, so its check runs now. The
// logic is in src/server/booking-api.ts.
import { route } from '@/server/action'
import { bookingApiDeps, handleBookingPayment } from '@/server/booking-api'
import { getPool } from '@/server/db'

export const GET = route(
  { public: 'A guest books on the venue’s public page, without an account.' },
  (request: Request): Promise<Response> => {
    return handleBookingPayment(request, bookingApiDeps(getPool()))
  },
)

export const POST = route(
  { public: 'A guest books on the venue’s public page, without an account.' },
  (request: Request): Promise<Response> => {
    return handleBookingPayment(request, bookingApiDeps(getPool()), true)
  },
)
