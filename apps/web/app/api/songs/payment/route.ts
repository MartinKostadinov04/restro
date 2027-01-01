// GET /api/songs/payment: how a song request's hold stands, by the page's handle in
// X-Restro-Payment; POST: the guest is back from the card form, so its check runs now. The logic is
// in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongPayment } from '@/server/songs/guest-api'

export function GET(request: Request): Promise<Response> {
  return handleSongPayment(request, { pool: getPool() })
}

export function POST(request: Request): Promise<Response> {
  return handleSongPayment(request, { pool: getPool() }, true)
}
