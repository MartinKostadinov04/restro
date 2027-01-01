// POST /api/songs/withdraw: a guest takes his own request back while it is still waiting. The logic
// is in src/server/songs/guest-api.ts.
import { route } from '@/server/action'
import { getPool } from '@/server/db'
import { handleSongWithdraw } from '@/server/songs/guest-api'

export const POST = route(
  { public: 'A guest asks for songs from their phone, without an account.' },
  (request: Request): Promise<Response> => {
    return handleSongWithdraw(request, { pool: getPool() })
  },
)
