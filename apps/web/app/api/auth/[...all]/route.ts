// Better Auth's HTTP API (sign-in, sign-out, session). The endpoints the admin does not offer are
// switched off in src/server/auth.ts; Better Auth's rate limiter guards sign-in here.
import { route } from '@/server/action/open'
import { getAuth } from '@/server/auth'
import { assertAuthRoleIsSafe } from '@/server/db'

async function handle(request: Request): Promise<Response> {
  await assertAuthRoleIsSafe()
  return getAuth().handler(request)
}

// No staff permission applies: this is how somebody signs in, so nobody is signed in yet.
export const GET = route({ public: 'Signing in: Better Auth checks who is asking itself.' }, handle)
export const POST = route(
  { public: 'Signing in: Better Auth checks who is asking itself.' },
  handle,
)
