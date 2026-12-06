// POST /api/songs/support: a guest asks for it too on a request somebody else asked for, at the same one
// price (#528). The logic is in src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongSupport } from '@/server/songs/guest-api'

export function POST(request: Request): Promise<Response> {
  return handleSongSupport(request, { pool: getPool() })
}
