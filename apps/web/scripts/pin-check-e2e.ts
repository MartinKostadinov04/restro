// For scripts/staging-rehearsal.sh, run in the web container: who a PIN names on the shared device
// signed in with a session, asked of the function the app itself calls. It prints `ok` or
// the refusal's code, never the PIN.
//
//   pin-check-e2e.ts <tenant> <venue> <user> <session> <pin>
import { getPool } from '../src/server/db'
import { identifyAtSharedDevice } from '../src/server/staff/service'

const [tenantId, venueId, userId, sessionId, pin] = process.argv.slice(2)
if (!tenantId || !venueId || !userId || !sessionId || !pin) {
  throw new Error('usage: pin-check-e2e.ts <tenant> <venue> <user> <session> <pin>')
}

try {
  const found = await identifyAtSharedDevice({ tenantId, venueId, userId, sessionId, pin })
  console.log(found.ok ? 'ok' : found.code)
} finally {
  await getPool().end()
}
