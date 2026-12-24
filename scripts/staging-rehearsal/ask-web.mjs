// For scripts/staging-rehearsal.sh, piped into a web container: asks the running web app what a
// browser would.
//
//   sign-in <email> <password>   signs in and prints the session's cookies, as a Cookie header
//   who <cookies>                prints the session those cookies open: { email, userId, sessionId }
const [action, first = '', second = ''] = process.argv.slice(2)
const origin = process.env.BETTER_AUTH_URL ?? ''

/**
 * @param {string} path
 * @param {RequestInit & { headers: Record<string, string> }} init
 */
const ask = (path, init) =>
  fetch(`http://127.0.0.1:3000${path}`, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
    headers: { origin, 'x-forwarded-for': '203.0.113.7', ...init.headers },
  })

if (action === 'sign-in') {
  const answer = await ask('/api/auth/sign-in/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: first, password: second }),
  })
  if (!answer.ok) throw new Error(`signing in as ${first} answered ${answer.status}`)
  const cookies = answer.headers.getSetCookie().map((cookie) => cookie.split(';', 1)[0])
  if (cookies.length === 0) throw new Error(`signing in as ${first} set no cookie`)
  console.log(cookies.join('; '))
} else if (action === 'who') {
  const answer = await ask('/api/auth/get-session', { headers: { cookie: first } })
  /** @type {any} */
  const session = answer.ok ? await answer.json() : null
  if (session === null) throw new Error(`the session is not known (${answer.status})`)
  console.log(
    JSON.stringify({
      email: session.user.email,
      userId: session.user.id,
      sessionId: session.session.id,
    }),
  )
} else {
  throw new Error('usage: sign-in <email> <password> | who <cookies>')
}
