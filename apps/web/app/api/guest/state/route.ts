// GET /api/guest/state: the table's shared state for a phone (D121, #75). The logic is in
// src/server/guest-api.ts.
import { route } from '@/server/action/open'
import { getPool } from '@/server/db'
import { guestApiDeps, handleGuestState } from '@/server/guest-api'

export const GET = route(
  { public: 'A guest is no member of staff: their phone’s own token says which table it sees.' },
  (request: Request): Promise<Response> => handleGuestState(request, guestApiDeps(getPool())),
)
