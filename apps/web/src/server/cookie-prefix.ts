/** Prefix of Better Auth's cookies (`restro.session_token`). Shared by the auth config and the proxy. */
export const AUTH_COOKIE_PREFIX = 'restro'

/**
 * The cookie holding a paired tablet's device key (D153, #311), by its plain name: only where
 * cookies are not secure (development over http).
 */
export const DEVICE_KEY_COOKIE = `${AUTH_COOKIE_PREFIX}.device_key`

/**
 * The same cookie wherever cookies are secure: `__Host-` makes the browser accept it only when it
 * is Secure, for path `/` and with no Domain, so no other host of the domain can set or shadow it.
 */
export const DEVICE_KEY_HOST_COOKIE = `__Host-${DEVICE_KEY_COOKIE}`

/** The device key cookie's name: `__Host-` where cookies are secure, the plain name elsewhere. */
export function deviceKeyCookieName(secure: boolean): string {
  return secure ? DEVICE_KEY_HOST_COOKIE : DEVICE_KEY_COOKIE
}

/**
 * The device key a request carries. Where cookies are secure only the `__Host-` cookie counts, so
 * a plain one another host set is never read.
 */
export function deviceKeyOf(
  read: (name: string) => string | undefined,
  secure: boolean,
): string | undefined {
  const value = read(deviceKeyCookieName(secure))
  return value === '' ? undefined : value
}

/**
 * How long a paired tablet's cookies last: 400 days, the most a browser keeps one (Chrome caps
 * every cookie there). The proxy sets them again on the tablet's requests, so a tablet in use never
 * reaches it; its session itself ends only when the device is removed.
 */
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60
