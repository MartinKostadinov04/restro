// The permissions-only guard (#1281, D212, D67): what somebody may do is asked of the permission
// list and of nothing else. These rules read source text and message text; `old-questions.test.ts`
// runs them over the repository and shows each one going red. A rule is never removed and a file is
// never added to the safeguards to let code through.

/** The old permissions' names. Each is a question nothing asks any more. */
export function oldKeyRule(oldKeys: readonly string[]): (code: string) => string[] {
  const literal = new RegExp(
    `['"\`](${oldKeys.map((key) => key.replaceAll('.', '\\.')).join('|')})['"\`]`,
    'g',
  )
  return (code) => [...code.matchAll(literal)].map((match) => match[1] ?? '')
}

// A kind of role that somebody could be picked by, and any kind, Staff's too.
const PRIV = `['"](?:owner|admin|venue_owner|manager)['"]`
const STAFF = `['"]staff['"]`
/** A value read as a role's kind: `role.kind`, `row.defaultKind`, `roleKind`. */
const OF_A_ROLE = String.raw`(?:[\w?.]*\b[rR]ole\w*\??\.(?:kind|role)|[\w?.]*\b(?:defaultKind|roleKind))\b`

const rule = (source: string) => new RegExp(source, 'g')

/** The "owner or admin" question, and picking people by the kind of their role. */
const BY_ROLE_KIND: readonly RegExp[] = [
  /\b(?:canManageIntegration|OWNER_KINDS|ownersOnly|runsOrganisation|runsOrganization|isOwnerOrAdmin|isOwnerOrManager|organizationRoleIn|venueRoleIn)\b/g,
  // A role's or a member's kind compared with one of the default roles, either way round.
  rule(String.raw`\b(?:kind|role|defaultKind|roleKind)\s*[!=]==?\s*${PRIV}`),
  rule(String.raw`${PRIV}\s*[!=]==?\s*[\w?.]*\b(?:kind|role|defaultKind|roleKind)\b`),
  // Staff's kind too, where it is a role's that is read (an actor can be "staff" as well).
  rule(String.raw`${OF_A_ROLE}\s*[!=]==?\s*${STAFF}`),
  rule(String.raw`${STAFF}\s*[!=]==?\s*${OF_A_ROLE}`),
  rule(String.raw`\bcase\s+${PRIV}\s*:`),
  rule(String.raw`\bswitch\s*\(\s*${OF_A_ROLE}\s*\)`),
  // A list of kinds, written where it is asked or kept under a name.
  rule(String.raw`\[\s*${PRIV}(?:\s*,\s*['"]\w+['"])*\s*,?\s*\]\s*(?:as const\s*)?\)?\.includes\(`),
  rule(String.raw`\bnew Set(?:<[^>]*>)?\(\s*\[[^\]]*${PRIV}`),
  rule(String.raw`\.(?:includes|has)\(\s*${OF_A_ROLE}`),
  // Rows picked by kind, whatever they are compared with.
  rule(
    String.raw`\b(?:eq|ne|inArray|notInArray)\(\s*[\w.]*\b(?:roles|authMember)\.(?:kind|role|defaultKind)\b`,
  ),
  rule(String.raw`\b(?:kind|role)\s*(?:=|<>|!=|(?:not\s+)?in\s*\()\s*${PRIV}`),
  // What a default role ships with, read in place of what the stored role holds.
  /\bshippedRole\((?:[^()]|\([^()]*\))*\)\??\.permissions\b/g,
  /\{[^{}]*\bpermissions\b[^{}]*\}\s*=\s*shippedRole\(/g,
]

/** The guesses that read a whole role from one thing it holds or lacks. */
const GUESSES: readonly RegExp[] = [
  /\b(?:beyond_staff|holdsStaffRightsOnly|holdsSongRightsOnly|newPermissionsOfRole|isSettingsPermission|songsOnly|alsoNeeds|alsoPermittedBy)\b/g,
  // The old list and its conversion are for tests and the access record alone.
  /['"][^'"\n]*(?:testing\/old-permissions|service\/testing|\/testing\/old-ticks|role-rows)[^'"\n]*['"]/g,
]

const matches = (rules: readonly RegExp[], code: string) =>
  rules.flatMap((rule) => code.match(rule) ?? [])

export const byRoleKind = (code: string) => matches(BY_ROLE_KIND, code)
export const guesses = (code: string) => matches(GUESSES, code)

/** Source without its comments, which may name what is gone. */
export const codeOf = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1')

/** What only looks like a role: a screen's name, and "the admin" meaning the product's back office. */
const NOT_A_PERSON = /Table manager|venue admin|\b(?:in|of|out of|from) the admin\b/gi
/** A default role's name standing alone. */
const ROLE_NAMES = new Set(['Owner', 'Admin', 'Manager', 'Собственик', 'Администратор', 'Мениджър'])
const ROLE_WORDS =
  /\b(?:owners?|admins?|administrators?|managers?)\b|\bonly (?:the )?staff (?:can|may)\b|собственик|собственици|администратор|мениджър|управител|само (?:персоналът|служителите?) (?:може|могат)/i

/** Whether a sentence names an owner, an admin or a manager as a person, or says only staff may. */
export const namesARole = (sentence: string) =>
  !ROLE_NAMES.has(sentence) && ROLE_WORDS.test(sentence.replace(NOT_A_PERSON, ''))
