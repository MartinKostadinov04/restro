// GET /api/guest/payment: the paying phone's own payment, by the handle in X-Restro-Payment (#110,
// D127). The logic is in src/server/guest-api.ts.
import { route } from '@/server/action/open'
import { getPool } from '@/server/db'
import { guestApiDeps, handleGuestPayment } from '@/server/guest-api'

export const GET = route(
  {
    public:
      'A guest is no member of staff: the payment’s own handle on their phone is what shows it.',
  },
  (request: Request): Promise<Response> => handleGuestPayment(request, guestApiDeps(getPool())),
)
