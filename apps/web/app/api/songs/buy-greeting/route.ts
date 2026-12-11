// POST /api/songs/buy-greeting: a guest sends the words to go with a song the DJ already has (D200,
// #1065 point 2). The logic is in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongBuyGreeting } from '@/server/songs/guest-api'

export function POST(request: Request): Promise<Response> {
  return handleSongBuyGreeting(request, { pool: getPool() })
}
