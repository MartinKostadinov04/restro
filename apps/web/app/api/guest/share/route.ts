// GET /api/guest/share: the table's group payment (D160 §3), as any phone of the table sees it,
// with this phone's own part where it sends the part's handle in X-Restro-Payment. The logic is in
// src/server/guest-api.ts.
import { route } from '@/server/action/open'
import { getPool } from '@/server/db'
import { guestApiDeps, handleGuestShare } from '@/server/guest-api'

export const GET = route(
  {
    public:
      'A guest is no member of staff: their phone’s own token says which table’s group payment it sees.',
  },
  (request: Request): Promise<Response> => handleGuestShare(request, guestApiDeps(getPool())),
)
