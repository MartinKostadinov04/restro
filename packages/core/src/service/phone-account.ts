// The account a person's own phone signs in with (D212, #1280), told apart from one with an email. On
// its own so that the team's commands, the owners' and the phones' can all ask.

/**
 * The reserved domain of these accounts (`.invalid` reaches nobody, RFC 2606). Better Auth wants an
 * address on every account and these people gave none, so this one is made up and never shown.
 */
export const PHONE_ACCOUNT_EMAIL_DOMAIN = 'people.restro.invalid'

/** The made-up address of a new one. */
export const phoneAccountEmail = (userId: string): string =>
  `${userId.toLowerCase()}@${PHONE_ACCOUNT_EMAIL_DOMAIN}`

/** True for the account made for one person's own phones, which has no email and no password. */
export const isPhoneAccountEmail = (email: string): boolean =>
  email.toLowerCase().endsWith(`@${PHONE_ACCOUNT_EMAIL_DOMAIN}`)
