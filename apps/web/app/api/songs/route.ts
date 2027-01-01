// GET /api/songs: what a venue takes as song requests, and the guest's own. The logic is in
// src/server/songs/guest-api.ts.
import { route } from '@/server/action'
import { getPool } from '@/server/db'
import { handleSongsState } from '@/server/songs/guest-api'

export const GET = route(
  { public: 'A guest asks for songs from their phone, without an account.' },
  (request: Request): Promise<Response> => {
    return handleSongsState(request, { pool: getPool() })
  },
)
