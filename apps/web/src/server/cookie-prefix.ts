/** Prefix of Better Auth's cookies (`restro.session_token`). Shared by the auth config and the proxy. */
export const AUTH_COOKIE_PREFIX = 'restro'

/** The cookie holding a paired tablet's device key (D153, #311). */
export const DEVICE_KEY_COOKIE = `${AUTH_COOKIE_PREFIX}.device_key`

/**
 * How long a paired tablet's cookies last: 400 days, the most a browser keeps one (Chrome caps
 * every cookie there). The proxy sets them again on the tablet's requests, so a tablet in use never
 * reaches it; its session itself ends only when the device is removed.
 */
export const DEVICE_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60
