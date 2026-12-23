import { organizationClient } from 'better-auth/client/plugins'
import { createAuthClient } from 'better-auth/react'

/**
 * Better Auth's browser client. Sign-in and sign-out go through its HTTP API
 * (/api/auth/*) rather than a server action, so Better Auth's rate limiter and origin check
 * apply to them. The organisation plugin is here for the session's `activeOrganizationId` alone:
 * every one of its own endpoints is closed over HTTP (server/auth.ts).
 */
export const authClient = createAuthClient({ plugins: [organizationClient()] })
