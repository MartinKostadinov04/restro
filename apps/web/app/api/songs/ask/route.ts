// POST /api/songs/ask: a guest asks for a song. The logic is in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongAsk } from '@/server/songs/guest-api'

export function POST(request: Request): Promise<Response> {
  return handleSongAsk(request, { pool: getPool() })
}
