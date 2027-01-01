// GET and POST /api/booking/link/<token>: a guest's own link to his booking, read and cancelled
// (#579). The logic is in src/server/booking-link-api.ts.
import { route } from '@/server/action'
import {
  bookingLinkApiDeps,
  handleGuestLinkCancel,
  handleGuestLinkRead,
} from '@/server/booking-link-api'
import { getPool } from '@/server/db'

type Context = { params: Promise<{ token: string }> }

export const GET = route(
  { public: 'A guest’s own link: the token in the address is what lets them in.' },
  async (request: Request, { params }: Context): Promise<Response> => {
    const { token } = await params
    return handleGuestLinkRead(request, token, bookingLinkApiDeps(getPool()))
  },
)

export const POST = route(
  { public: 'A guest’s own link: the token in the address is what lets them in.' },
  async (request: Request, { params }: Context): Promise<Response> => {
    const { token } = await params
    return handleGuestLinkCancel(request, token, bookingLinkApiDeps(getPool()))
  },
)
