// POST /api/songs/withdraw: a guest takes his own request back while it is still waiting. The logic
// is in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongWithdraw } from '@/server/songs/guest-api'

export function POST(request: Request): Promise<Response> {
  return handleSongWithdraw(request, { pool: getPool() })
}
