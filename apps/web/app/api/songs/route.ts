// GET /api/songs: what a venue takes as song requests, and the guest's own. The logic is in
// src/server/songs/guest-api.ts.
import { getPool } from '@/server/db'
import { handleSongsState } from '@/server/songs/guest-api'

export function GET(request: Request): Promise<Response> {
  return handleSongsState(request, { pool: getPool() })
}
