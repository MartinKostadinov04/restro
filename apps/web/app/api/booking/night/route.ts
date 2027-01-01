// GET /api/booking/night: whether a night can be booked on the booking page (#577), and nothing
// else. The logic is in src/server/booking-api.ts.
import { route } from '@/server/action'
import { bookingApiDeps, handleBookingNight } from '@/server/booking-api'
import { getPool } from '@/server/db'

export const GET = route(
  { public: 'A guest books on the venue’s public page, without an account.' },
  (request: Request): Promise<Response> => {
    return handleBookingNight(request, bookingApiDeps(getPool()))
  },
)
