// POST /api/songs/ask: a guest asks for a song. The logic is in src/server/songs/guest-api.ts.
import { route } from '@/server/action'
import { getPool } from '@/server/db'
import { handleSongAsk } from '@/server/songs/guest-api'

export const POST = route(
  { public: 'A guest asks for songs from their phone, without an account.' },
  (request: Request): Promise<Response> => {
    return handleSongAsk(request, { pool: getPool() })
  },
)
