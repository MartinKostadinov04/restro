# How Restro's team gets into a club: research and plan

For issue #1226. Made by the lead, 12-22. Research and plan only: nothing is built before Martin's yes and a security review. The decision will be number 211; it has no file until Martin answers.

## The question

Restro's team is to open features for clubs (issue #1026), but an account on the team cannot open a club it is not a member of. Three things to settle: how a person joins the team, how they get into a club, and what the club sees of it.

## What is already decided and built

- **D122 §7** makes Restro's admin team its own role: "in any venue" it adds roles, changes their rights, and sees and manages staff PINs. So entering any club is already promised; only the way in is missing.
- **On the service side it works in any organisation.** `resolveGrants` gives an account with an unrevoked `operators` row four permissions wherever it acts: roles, lifting a pause, connecting payments, and the Log. It does not ask for membership.
- **The admin's door is what stops them.** `requireTenant` offers only organisations the person is a member of.
- **The Log already tells them apart.** A write by the team is stored as `operator:<account>` with the source `restro`, and screens show it as "Restro", without a person's name.
- **A member who is also on the team is mixed.** Service writes carry the `operator` actor; menu, table and design changes carry the member's own account. The club cannot tell that Restro made those.
- **Sign-in is a password only** (at least 8 characters). There is no second step for anybody.
- **Joining the team is a hand-written database change.** No script or workflow does it.
- **Nothing in the repository creates a real club** and its first owner's account either; only the demo and test seeds do. That is outside #1226 and needs its own issue.

## How comparable software does it

| Vendor | Who lets the vendor's staff in | How long | What the customer sees |
|---|---|---|---|
| [Sublime Security](https://docs.sublime.security/docs/customer-account-access) | a standing switch the customer sets, off by default | each session expires by itself | every access, in the customer's audit log, as "Support" |
| [1Password SaaS Manager](https://support.1password.com/saas-manager-grant-1password-saas-manager-customer-success-or-support-teams-access-to-your-organization/) | an option the customer turns on | described as temporary, no length given | the audit log, with the staff member's name |
| [Microsoft Power BI](https://learn.microsoft.com/en-us/power-bi/support/access-customer-data) | the customer, on each support request | until withdrawn or the request closes; read-only | not stated |
| [Okta](https://sec.okta.com/articles/supportactions/) | not stated | not stated | the system log: which staff account viewed or changed what, and why |

OWASP's [multi-tenant cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html) asks that a path across tenants be explicit, separately authorised and auditable, with the least rights that do the job.

**What this shows.** All three vendors whose page answers the question ask the customer first. Three of the four leave a trace the customer can read. They are self-service products, where support looks in from outside. Restro sets the club up itself, often before its owner has signed in once, so an owner's permission cannot be the way in on the first day.

**Not found:** Toast, Shopify, Zendesk and Salesforce. The searches gave nothing on their own staff's access, or the page did not load. No page says what sign-in protection the vendor's staff need.

## Recommendation

**1. Restro's team enters any club without asking, and never unseen.** They see a list of clubs, pick one, and a bar across every screen says they are in this club as Restro. The first time they open a venue in a session, its Log says so; every change there is recorded as Restro's. The record keeps which account it was.

**2. Inside, they do the club's setup, and not its guests or its money.**

| May | May not |
|---|---|
| Open features (#1026), roles and PINs, connect payments, lift a pause, read the Log (D122 today) | See guests' bookings: names, phones, notes |
| Menu, design, tables and codes, venue settings | Refund, or answer for the staff during a night |
| | Delete a venue, or change who owns the club |

This widens D122 §7 by the menu, design, tables and settings, which today need membership.

**3. A person joins or leaves the team through a workflow started by hand,** one per environment, behind that environment's approval. It takes the account and "add" or "remove", and prints no email, because the run's log is public. The app keeps read-only access to the `operators` table.

**4. Two-step sign-in for the team before the first real club.** Today one stolen password would open every club. Better Auth ships a two-factor plugin in the installed version (1.7.7), so no new dependency, but it needs a migration.

**Rejected:** Restro joining each club as a member. It builds nothing, but the club's list then holds a person who looks like its own staff, menu changes carry no sign of Restro, and leaving the team would mean removing them from every club one by one.

**The alternative for Martin:** the owner has a switch, "Restro may enter", and without it Restro stays out. It is what the vendors above do. The cost: setup and night-time help wait for an owner, and Restro cannot open a feature for a club whose owner has not switched it on.

## How to build it

1. **The way in.** The session's organisation is checked against membership, or against an unrevoked `operators` row for a club entered as Restro. Such a person's organisation role is a new value that **no existing role check accepts**. About 50 checks in the web app read that role, so everything stays shut until it is opened one by one.
2. **The first pull request:** the list of clubs, entering and leaving, the bar, the Log entry, D122's four rights, and opening features. This is all #1026 waits for.
3. **The second:** menu, design, tables and settings, with those changes recorded as Restro's.
4. **The workflow** (point 3 above) and **two-step sign-in** (point 4) are pull requests of their own.
5. **No new database rights:** the app role already reads the organisations and `operators`. Every query in the club still runs in `withTenant` for that club, so row-level security is untouched.

**The security review checks at least:** a club id from the address or a request is never trusted; a removed team member loses access at the next request; a shared device can never enter as Restro; a member who is also on the team acts as one or the other, never both; every entry leaves a Log line even when nothing is changed; guests' data is refused by the server, not only hidden.

**Model:** Opus, effort high (D206).

## Parked

What the contract with a club must say about Restro's access to its data belongs on #52. It does not block building (Martin, 12-11).
