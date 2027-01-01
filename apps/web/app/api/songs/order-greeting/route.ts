// POST /api/songs/order-greeting: a guest orders a greeting of its own, with at most one of their
// own songs tonight to be read with (D203). The logic is in src/server/songs/guest-api.ts.
import { route } from '@/server/action'
import { getPool } from '@/server/db'
import { handleSongOrderGreeting } from '@/server/songs/guest-api'

export const POST = route(
  { public: 'A guest asks for songs from their phone, without an account.' },
  (request: Request): Promise<Response> => {
    return handleSongOrderGreeting(request, { pool: getPool() })
  },
)
