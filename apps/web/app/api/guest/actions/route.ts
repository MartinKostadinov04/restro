// POST /api/guest/actions: one guest command on the table (D121, #75). The logic is in
// src/server/guest-api.ts.
import { route } from '@/server/action/open'
import { getPool } from '@/server/db'
import { guestApiDeps, handleGuestAction } from '@/server/guest-api'

export const POST = route(
  {
    public:
      'A guest is no member of staff: their phone’s own token says which table’s command it may send.',
  },
  (request: Request): Promise<Response> => handleGuestAction(request, guestApiDeps(getPool())),
)
