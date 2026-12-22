// Better Auth's own organisation endpoints for a person who has left (#1252). The membership row
// stays when somebody leaves (the app deletes none, D83), and Better Auth reads only that row: with
// the password they still know, they could list the organisation's people and their addresses.
// So over HTTP every `/organization/*` request of an account with an ended membership is refused.
// The app itself calls none of them from the browser, so an account that still has another
// organisation loses nothing it uses; server code (`auth.api`) runs after `getAccess` and is not
// asked here.
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'

import { membershipsOf } from './staff/leaving'

export function endedMemberships() {
  return {
    id: 'restro-ended-memberships',
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.request !== undefined && (ctx.path ?? '').startsWith('/organization/'),
          handler: createAuthMiddleware(async (ctx) => {
            const token = await ctx.getSignedCookie(
              ctx.context.authCookies.sessionToken.name,
              ctx.context.secret,
            )
            if (!token) return
            const found = await ctx.context.internalAdapter.findSession(token)
            if (found === null) return
            const memberships = await membershipsOf(found.user.id)
            if (memberships.some((membership) => membership.ended)) {
              throw new APIError('FORBIDDEN', { message: 'membership_ended' })
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}
