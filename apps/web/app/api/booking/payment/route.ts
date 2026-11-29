// GET /api/booking/payment: how a booking's prepayment stands, by the page's handle in
// X-Restro-Payment (#582); POST: the guest is back from the card form, so its check runs now. The
// logic is in src/server/booking-api.ts.
import { bookingApiDeps, handleBookingPayment } from '@/server/booking-api'
import { getPool } from '@/server/db'

export function GET(request: Request): Promise<Response> {
  return handleBookingPayment(request, bookingApiDeps(getPool()))
}

export function POST(request: Request): Promise<Response> {
  return handleBookingPayment(request, bookingApiDeps(getPool()), true)
}
