// Ending the session of this browser. False when it could not be ended (no connection): the caller
// then stays where it is and says so, instead of sending the browser to a page it cannot load (RR-88).
import { authClient } from '@/lib/auth-client'
import { alertsHere } from '@/service/push-device'

export async function endSession(): Promise<boolean> {
  try {
    // The server ends this browser's alerts with the session, so that they stop even where the browser
    // fails to end them itself (`stopPushOnThisBrowser`).
    const alerts = await alertsHere()
    const result = await authClient.signOut(
      alerts === null ? undefined : { fetchOptions: { body: { alerts } } },
    )
    return !result?.error
  } catch {
    return false
  }
}
