// A paired tablet's own account, told apart from a person's (#311). On its own so that the team's
// commands and the pairing commands can both ask.

/**
 * The reserved domain of every paired tablet's own account (`.invalid` reaches nobody, RFC 2606).
 * It lives on the account itself, so a device's account is told from a person's even once its
 * shared device row is gone (a removed device, a purged venue).
 */
export const DEVICE_ACCOUNT_EMAIL_DOMAIN = 'devices.restro.invalid'

/** The name every device account carries: never the owner's name for the tablet (venue data). */
export const DEVICE_ACCOUNT_NAME = 'Restro device'

/** True for a paired tablet's own account, never a person's. */
export function isDeviceAccountEmail(email: string): boolean {
  return email.toLowerCase().endsWith(`@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`)
}
