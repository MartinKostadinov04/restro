// Refusals of the dev seed. It creates a known owner with a password taken from the environment,
// so it must never run against anything but a developer's own machine.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * Throws unless NODE_ENV is `development` and DATABASE_URL points at this machine. `script` names
 * the command in the refusal, so the person reading it knows which one stopped.
 */
export function assertDevEnvironment(
  env: Record<string, string | undefined>,
  script = 'db:seed:dev',
): void {
  if (env.NODE_ENV !== 'development') {
    throw new Error(
      `${script} refuses to run: NODE_ENV is "${env.NODE_ENV ?? ''}", it must be "development".`,
    )
  }
  const url = env.DATABASE_URL
  if (!url) throw new Error(`${script} refuses to run: DATABASE_URL is not set.`)
  let host: string
  try {
    const parsed = new URL(url)
    host = parsed.searchParams.get('host') ?? parsed.hostname
  } catch {
    throw new Error(`${script} refuses to run: DATABASE_URL is not a valid URL.`)
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`${script} refuses to run: the database host "${host}" is not on this machine.`)
  }
}

/** The demo owner's credentials from the environment, checked; names only in errors. */
export function readAdminCredentials(env: Record<string, string | undefined>): {
  email: string
  password: string
} {
  const email = env.DEV_ADMIN_EMAIL?.trim()
  const password = env.DEV_ADMIN_PASSWORD
  if (!email || !password) {
    throw new Error('Set DEV_ADMIN_EMAIL and DEV_ADMIN_PASSWORD in .env.local (see .env.example).')
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('DEV_ADMIN_EMAIL is not an email address.')
  }
  if (password.length < 8) throw new Error('DEV_ADMIN_PASSWORD needs at least 8 characters.')
  return { email, password }
}

/**
 * Whether the dev seed writes the demo menus (the Demo Club venue's barsy-shaped menu and Demo Bar's
 * simulated-POS menu): not when SEED_DEMO_MENU is 0, which leaves the venues empty for a real sync
 * (the Stage 2 acceptance run). Demo Bar is skipped with it.
 */
export function seedsDemoMenu(env: Record<string, string | undefined>): boolean {
  return env.SEED_DEMO_MENU !== '0'
}

/**
 * Whether the dev seed writes Demo Bar (#71): not when SEED_DEMO_MENU is 0 (it goes with the demo
 * menus) nor when SEED_DEMO_BAR is 0. The e2e seed sets the second, so the specs that take "the
 * venue" or "the menu" keep meeting the one demo venue; a spec of Demo Bar seeds it itself.
 */
export function seedsDemoBar(env: Record<string, string | undefined>): boolean {
  return seedsDemoMenu(env) && env.SEED_DEMO_BAR !== '0'
}

/**
 * Whether the dev seed writes Demo Lounge (#26), the till venue on the made-up barsy instance: not
 * when SEED_DEMO_MENU is 0 nor when SEED_DEMO_TILL is 0. The e2e seed sets the second, for the
 * same reason as SEED_DEMO_BAR: its specs meet the one demo venue, made by hand.
 */
export function seedsDemoTill(env: Record<string, string | undefined>): boolean {
  return seedsDemoMenu(env) && env.SEED_DEMO_TILL !== '0'
}
