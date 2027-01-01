// POST /api/booking/link/<token>/pay: the pay step of a guest's own link, for a booking whose
// prepayment reads "Prepayment pending" (#583). The logic is in src/server/booking-link-api.ts.
import { route } from '@/server/action'
import { bookingLinkApiDeps, handleGuestLinkPay } from '@/server/booking-link-api'
import { getPool } from '@/server/db'

type Context = { params: Promise<{ token: string }> }

export const POST = route(
  { public: 'A guest’s own link: the token in the address is what lets them in.' },
  async (request: Request, { params }: Context): Promise<Response> => {
    const { token } = await params
    return handleGuestLinkPay(request, token, bookingLinkApiDeps(getPool()))
  },
)
