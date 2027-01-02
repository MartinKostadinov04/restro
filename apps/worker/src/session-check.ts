// Whether the signed-in account an internal request names is really signed in (RR-10). The service
// token proves that the web app's server asks; it says nothing about the session named in the body,
// so the worker looks for it. Only the internal endpoints ask: other work of the worker names no
// sign-in (the poller's Done from Telegram is its own kind of session). A member of Restro's team,
// the `operator`, names their session like everybody else.
//
// A session made with a passkey lasts as long as the passkey (#1280), here as in the web app
// (`keyHolds`): the phone may end while the request is on its way.
import { isPhoneAccountEmail } from '@restro/core/service'
import { authPasskey, authSession, authUser, type DbPool, withSystem } from '@restro/db'
import { and, eq, gt, isNull, or } from 'drizzle-orm'

/** Who an internal request says is asking. */
export type InternalActor =
  | { readonly kind: 'user'; readonly userId: string; readonly sessionId: string }
  | { readonly kind: 'operator'; readonly userId: string; readonly sessionId: string }

/** True when the session exists, is that account's, and neither it nor its passkey has ended. */
export async function sessionIsLive(pool: DbPool, actor: InternalActor): Promise<boolean> {
  const rows = await withSystem(pool, (tx) =>
    tx
      .select({ passkeyId: authSession.passkeyId, email: authUser.email })
      .from(authSession)
      .innerJoin(authUser, eq(authUser.id, authSession.userId))
      .leftJoin(authPasskey, eq(authPasskey.id, authSession.passkeyId))
      .where(
        and(
          eq(authSession.id, actor.sessionId),
          eq(authSession.userId, actor.userId),
          gt(authSession.expiresAt, new Date()),
          or(
            isNull(authSession.passkeyId),
            and(eq(authPasskey.userId, authSession.userId), isNull(authPasskey.revokedAt)),
          ),
        ),
      )
      .limit(1),
  )
  // The account made for somebody's phones has no other way in than a passkey.
  return rows.some(({ passkeyId, email }) => passkeyId !== null || !isPhoneAccountEmail(email))
}
