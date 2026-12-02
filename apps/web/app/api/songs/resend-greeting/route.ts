// POST /api/songs/resend-greeting: a guest sends his own refused tied greeting again with new words
// (D185). The logic is in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongResendGreeting } from '@/server/songs/guest-api'

export function POST(request: Request): Promise<Response> {
  return handleSongResendGreeting(request, { pool: getPool() })
}
