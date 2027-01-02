// POST /api/guest/events: what the guest's phone itself did (D142, #335). The logic is in
// src/server/guest-api.ts.
import { route } from '@/server/action/open'
import { getPool } from '@/server/db'
import { guestApiDeps, handleGuestEvents } from '@/server/guest-api'

export const POST = route(
  {
    public:
      'A guest is no member of staff: their phone’s own token says which table it reports about.',
  },
  (request: Request): Promise<Response> => handleGuestEvents(request, guestApiDeps(getPool())),
)
