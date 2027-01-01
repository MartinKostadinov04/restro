// POST /api/songs/report: a guest reports his own request, from a short fixed list of reasons. The
// logic is in src/server/songs/guest-api.ts.
import { route } from '@/server/action'
import { getPool } from '@/server/db'
import { handleSongReport } from '@/server/songs/guest-api'

export const POST = route(
  { public: 'A guest asks for songs from their phone, without an account.' },
  (request: Request): Promise<Response> => {
    return handleSongReport(request, { pool: getPool() })
  },
)
