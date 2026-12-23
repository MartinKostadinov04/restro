// Liveness only. The deep health checks (outbox age, snapshot age, ...) belong to the worker.
import { route } from '@/server/action'

export const GET = route(
  { public: 'The host asks whether the app is up, and the answer says nothing else.' },
  () => Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } }),
)
