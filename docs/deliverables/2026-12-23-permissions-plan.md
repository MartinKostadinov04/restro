# Permissions: the plan (D212)

The lead, 2026-12-23. **Approved by Martin on 2026-12-23 ("do it now"); version 4.** What binds is in D212, this is how. Read from `origin/staging` at `13927824`; Fable's review read it at `6a638a82`.
Built on: the action inventory (239 actions), the access map, Fable's opinion and the research on comparable products. Version 4: versions 1 and 2 were reviewed by an independent Opus reviewer, version 3 by Fable, who said "Build after these changes". Those changes are in this version, and Fable checked them; the last corrections Fable asked for are in too. What can be added later is in §12, the full list in §13.

## What Martin decided (12-22)

| # | Decision | Martin's words |
|---|---|---|
| 1 | Every area of the product gets its own permissions, as fine as possible; the default roles are only starting points | "the idea is to make the permission sets as granular as possible so they can fit each team" |
| 2 | Organisation-wide actions are covered too | "the whole scope should be accounted for and coded appropriately" |
| 3 | A price has its own permission; several roles for one person add up; a permission for part of the menu comes as a second step | "yes" to each |
| 4 | Every single permission is visible, in groups, with search, in the way of Stripe's keys | "fine control with groups, something like the stripe api, with search available" |
| 5 | A role belongs to the organisation and is used at one or more venues | "yes" (replaces copying a role to another venue) |
| 6 | Restro's admin role holds everything, with no reason asked and no time limit | "Restro admin is a general full permission superadmin role for setup and etc, idt if we need reason" |
| 7 | Staff sign-in must be fast; how is the lead's choice | "i allow you to decide on how to doit" |

## 1. The rule

A person may do X at a place when: one of their roles **there** (or one for the whole organisation) contains X; the module X belongs to is on there; and they signed in strongly enough for X. One function answers this, and the server and the screens both ask it. Roles only add; there is no "deny". Anything unknown is refused.

Built inside Restro. No policy engine, no outside service, no Redis, no roles from Better Auth.

## 2. Data

Migration 0093.

- **`roles`**: `id` (`rl_`), `tenant_id`, `name`, `permissions text[]`, `kind` (`owner`, `admin`, `venue_owner`, `staff`, `manager`, `shared_tablet`, or null for a role the club made), `edited_at` (null = as Restro ships it), `catalogue_seen` (the version of the permission list the club last saw), `made_from` (the shipped role it was copied from), `version`, `archived_at`, provenance.
  - Exactly the ticked keys are stored. "Everything" on a group stores each key, never the group: otherwise a new permission would silently reach everybody who had the group.
  - **The row is always the truth,** for a shipped role too. Nothing reads a shipped role's permissions from code. How a shipped role gets a new permission is in §7.
  - A role never stores a Restro-only key.
  - `owner` is fixed, holds everything a club can hold, and is always held for the whole organisation.
- **`role_assignments`**: `id`, `tenant_id`, `staff_member_id`, `role_id`, `venue_id` (null = the whole organisation), `ended_at`, provenance. One live row for each person, role and place, held by two partial unique indexes (with a venue, and without one, because the database treats two empty venues as different). Rows end; they are never deleted.
- **`shared_devices`** gains the role a tablet holds with nobody named (§6): a role of the same organisation, held by a foreign key that includes the tenant, and empty until the conversion has run. A tablet can never hold the Owner or the Admin role, and the `shared_tablet` role can never be given to a person; the database refuses both.
- **Passkeys, in two tables.** The key itself belongs to the account, like `auth_account`, because a sign-in finds it before any organisation is known. `person_phones` belongs to the organisation: which person, who gave the code, when, and `revoked_at`.
- **One account may belong to several organisations,** as today: an owner with a club and a restaurant as two companies keeps one email. Each organisation has its own `staff_members` row for them; the unique index is on organisation and account together, for live rows.
- **`auth_session`** gains how it was made: password, passkey, or a tablet's.
- **The Log** takes entries that belong to the organisation and to no venue. Role and owner changes need this: today a command must have a live venue. `applyService` gets an organisation form of itself (same steps, no venue lock), so there is still one write path. A change to a role or to who has it is also written in the Log of every venue it touches. Entries that belong only to the organisation carry the date and time of the change and no service day (so that column may be empty from step 2a, and the purge, which reads it, is changed with it), and are read with `org_people.see`.
- Every person who can act is a `staff_members` row, the owner included. `auth_member` only says "this account belongs to this organisation"; its `role` text grants nothing.
- **The last owner:** every path that ends an owner (role ended, person removed, sign-in or phone removed, Restro's team) takes one lock on the organisation's row in `tenants` (`FOR NO KEY UPDATE`, so ordinary work does not wait; after the venue and before `staff` in the fixed lock order) and is refused when no other owner **who can sign in** would remain.
- **A new organisation's owner:** one organisation command makes the person, the Owner role and the assignment together. It is safe to repeat, and the step that runs after an organisation is made calls it. If it fails halfway, repeating it repairs it, and Restro's team also has "add an owner". A test stops between the writes and repeats.

## 3. The permission list in code

- **The list** is one entry for each permission: area, group, place (`venue`, `org`, or `restro` for what only Restro's team may do), module (or none), sign-in strength, what it needs, which shipped roles have it, and since which version of the list (a whole number that goes up by one when a permission is added or ended, not when a label changes; never a date: a date is wrong whenever writing and deploying are days apart). Every field is required, so nobody adds a permission without deciding these.
- **A "retired" part of the list** exists from the first day: a permission that ends keeps its name there, so old Log entries stay readable, and its key is never used again.
- **Two different answers, two different types:** `Held` is what a person's roles contain, uncut. `Access` is what they may do right now, cut down by modules and by sign-in. Power over other people (§5) always compares `Held`; everything else asks `Access`. Both are closed types that answer questions, `holds(key, where)` and `covers(other)`; no code sees a bare set of names. What an action needs is a list of objects (`{ key, venueId }`), never bare names. These two shapes are what lets part of a menu, limits and regions be added later without touching every call. `web/session.ts` already has a type named `Access` (the signed-in person); step 1 renames that one.
- **A permission for the whole organisation** counts only from a role held for the whole organisation. In a role given at one venue it does nothing, and the editor says so.
- **Where it lives:** the list and the types, with no reading in them, in `packages/core/src/access`, which the menu side and the pages may import. The queries and the check stay in `core/service/access`, inside the folder that may already read the staff tables. No import rule is loosened.
- A key is never renamed for better wording; only its label changes.

**Restro only**, never shown to a club: switch refunds back on, open a module for a club, lift a pause Restro started, load a test catalogue.

**Sign-in strength** replaces "the name starts with `settings.`":

| Level | Meaning |
|---|---|
| tap | the shared tablet, nobody named |
| PIN | a PIN on the shared tablet |
| own | the person's own sign-in on their own phone or computer |
| fresh | own sign-in, confirmed in the last 15 minutes |

**The level comes from how the person reached us,** from one closed list in code:

| Way in | Level |
|---|---|
| their own session (password or passkey) | own; fresh for 15 minutes after confirming |
| shared tablet | tap |
| shared tablet with a PIN | PIN |
| a press in Telegram | PIN, and only for answering alerts |
| something a person set for later | what they hold at that moment, cut by modules; no sign-in asked |

Those who are not a club's person are on the list too: a guest, the system and a POS integration hold no permission and run only commands that need none; Restro's team holds everything. A way in that is not on the list is refused. A test finds every place in the code where somebody is named as the one acting, and requires a way in from this list.

One permission can cover actions that differ (restoring a venue asks less than deleting it). An action may set its own level by name, with a reason, in a tested list. That list starts as exactly today's levels, so on the day nothing asks for more or less than now. The 17 reservation actions a venue can move between tap and PIN stay as they are.

## 4. Where it is checked

1. **Orders, payments, reservations, songs, settings:** `applyService` keeps its check inside the write's transaction, now against the new list, with one or several permissions for a command.
2. **The menu, design, publishing, tables, venue and POS settings:** today the page checks and the write trusts it. Each core writer gets a **required** `authority` and uses it inside its own transaction. Only `access` can make one, and it names who acts, as one of several kinds: a person, Restro's team, or the system with a named reason (sync, purge). A key for another company's software can be one more kind later.
   - **Handing the check over is not the same as making it,** so the compiler and the data ask for the result. A writer or a read with one fixed need takes a proof for its own permission (`Can<'tables.table_edit'>`), which only a passed check returns. A proof names its place, and the writer refuses when the row it loaded belongs to another venue. For `core.apply`, the check returns the "who" that every row must carry: a writer that skips the check has nothing to write.
   - `apply` refuses a change whose stated author or source is not the one in the authority.
   - **A refused permission refuses the whole change,** even where a change set may otherwise be accepted in part.
   - **`core.apply` works out what a change needs** after it has loaded the current state and before it writes, from the difference between old and new. The operation alone doesn't say enough: a name and its translations are one write, and hide, delete and restore are one operation.
   - **The venue:** the caller names it and core checks that the item is there. An item on the menus of several venues needs the permission at **every** one of them. An item on no menu needs it only at the named venue. Sold out is the exception: whoever may mark it at one of the venues may mark it, as today.
   - **Adding an item with a price** also needs the price permission; otherwise deleting and adding again would get round it.
   - **Bulk writers** (fill in from a file, its undo, copying a menu) carry their own permission, by a name only that folder can make, and core itself limits what each may write. Fill in from a file may write a description, a portion and a picture, nothing else: today only the web page limits it, so a price could pass. Copying also needs to see the other venue's menu. Choosing the live menu also needs "Publish".
   - Uploading a picture has no venue; it needs a permission that uses pictures (item photo, section layout or design) at some venue.
   - A field nobody mapped is refused, and a test goes through every field and kind of item there is.
   - `core/apply` still never reads the staff tables: the check is handed in, as D211's record is.
3. **Reading:** every read takes the proof for its own permission, so a read without the right check does not compile. A read whose content depends on several permissions, as Tonight's does, takes the proof for its door and the `Access` for the rest. "No rights" stops being a success. Exports, live refreshes, previews, images and print pages included. What the shared tablet reads today by exception gets "see" permissions at the tap level.
4. **Screens and buttons** ask the same answer through `can('key')`. The rules that guess (anything beyond Staff opens everything; Staff-only; DJ-only) go; a screen opens when the person holds a permission on it.
5. **Work that waits:** a job that runs within seconds relies on the check at the tap. Something a person set for later is checked again when it runs. Automatic publishing and syncing belong to the system, not to whoever switched them on.
6. **Alerts** go to whoever holds the permission now and is on the venue's list. Each kind of alert names one new permission. The worker looks up who holds it only for venues that have an alert to deliver. Leaving takes a person off the list (issue 1252).

A write that began a moment before somebody lost a right may finish; their next one is refused.

## 5. People, roles and power over others

One function holds these rules for every people and role command, always on `Held`, under the row locks the staff commands take today:

- **You give or assign only what you hold at that place.** A role for the whole organisation can be given only by somebody who holds all of it for the whole organisation; holding it at each venue that exists today is not enough, or the next venue opened would break the rule.
- You change, remove, reset or see the PIN of, or give a phone code for, only a person who holds nothing you don't, across **all** their roles and venues, compared place by place.
- Editing a role changes everybody who has it. You need `roles.edit` at every venue where it is used, and for the whole organisation if anybody holds it that way. **You can add only what you hold at every one of those places,** read after the role is locked: somebody who may refund at one club cannot add refunds to a role that is also used at another. **You can take permissions out only if nobody who has the role holds more than you:** an office manager cannot empty the role of the owner's partner. Today anybody who may edit roles can.
- Only an owner adds or removes an owner. That covers both removing the person from the team and changing the account they sign in with.
- **When one person is given more,** and somebody who holds less has seen their PIN, a new PIN is drawn and shown to whoever gave the role; phones added with such a person's code end. The Log records who saw whose PIN (today it keeps only a count).
- **When a role is edited, or somebody who saw a PIN is given less,** nobody's PIN changes mid-shift. The page names the people it applies to and offers new PINs in one tap; until then they stay marked and the owner sees it. Phones added with the code of somebody who now holds less end at once.
- Every change is in the Log with what was held before and after.
- **One test over random cases:** after any accepted change to people or roles, nobody has gained anything, at any place, that the person who made the change did not hold there.

**Restro's admin role** is in code, not a row in each club: it holds everything, nothing asks a reason, and every change is recorded as Restro's team (D211). An account on Restro's team can't also be staff of a club.

## 6. Signing in

- **Shared tablet:** as today, with the PIN. A PIN never carries the Owner or Admin role, only the person's other roles there: an owner who is also on the Staff list is Staff at the tablet, as today. A role the club made and gave for the whole organisation does count with a PIN, only for what the PIN level allows. **What it may do with nobody named is a role of the organisation, held by the tablet at its own venue.** Restro ships the role "Shared tablet" with exactly the list every tablet has today, and the conversion gives it to every paired tablet. A club may edit it or make another, such as "DJ booth" with only the song permissions. Only permissions of the "tap" level work with nobody named, whatever the role holds. Whoever may add a tablet (`devices.add`) chooses its role, and only one whose permissions they hold themselves (§5). A tablet never holds the Owner or Admin role, and the "Shared tablet" role is never given to a person. Wrong PINs are counted in the database for each tablet; the organisation's count slows and alerts, and never blocks a tablet that made no mistakes.
- **A person's own phone:** somebody who may (`people.phone`) shows a code for one named person; it works once, for 10 minutes. The phone then makes a **passkey**: from then on signing in is a fingerprint, a face or the phone's own lock. No email and no password.
  - The code signs out whatever the phone was signed in to, is spent in the same step that saves the phone, and is refused if the phone's lock was not used.
  - It works only for an account made for that one person at that one club. Somebody with an email account adds a phone themselves, from their own fresh sign-in. Otherwise a manager here could open the club where that person is an owner.
- **A phone that can't make a passkey** (older than Android 9 or iOS 16): that person uses the shared tablet. No second way in.
- **Why not the PIN on phones,** as I first said: the US sign-in standard accepts a four-digit code only when it unlocks a key inside the phone, not when a server checks it. A passkey is that, and is quicker than typing.
- **Owners** keep email and password and can add a passkey. **Restro's team** must have one before the first real club.
- Each person's phones are listed under their name and can be ended there, with their sessions. Leaving ends all of them. Ending a phone also ends what was set up from it: the phones its person added for themselves from it, and every code still waiting that was made with it or for that person. A phone given from it to somebody else stays, listed under them. A phone Restro's team gave stays until somebody removes it or its person leaves, whatever happens to the one who gave it: the team holds everything a club can, so nobody ever outgrows it, and a change in our team must not sign a club's people out. The phone shows the passkey as "person · club", so somebody who works at two clubs can tell them apart.
- **Built as our own route** on `@simplewebauthn/server` and `@simplewebauthn/browser`, the library underneath Better Auth's passkey add-on. The add-on, at our version, adds a phone to whoever is signed in on it, where ours goes by the code whoever is signed in, and it saves the passkey apart from our own step, so the code couldn't be spent in the same one.

## 7. What happens to what exists

| Today | Then |
|---|---|
| The 26 permissions | Replaced by finer ones |
| Checks for "owner or admin" (about 60 places) | Removed. Each action names its permission |
| Staff, Manager | Kept, as roles of the organisation, still editable |
| A venue's own roles | Kept, moved to the organisation, used where they are used today |
| "Owner" of the whole organisation | The Owner role |
| "Owner" given at one venue | A role of its own, "Owner" with the venue's name, with exactly what it opens today; fixed until step 8, then editable by an owner |
| Organisation "admin" | An ordinary role "Admin" for every venue, with exactly what it opens today: so without modules, adding a tablet, deleting a venue and renaming the organisation |
| One role for a person at a venue | Several, which add up |
| "Restro ships this role" marker (`known_permissions`) | Replaced by `edited_at`, `catalogue_seen` and the list's version |
| The central check (`applyService`) | Kept and extended |
| PINs, paired tablets, which reservation action asks a PIN | Kept |
| A shared tablet's fixed list | The role "Shared tablet", with exactly that list. Every paired tablet gets it in the conversion; a club may then edit it or choose another (§6) |
| Marking any browser as a shared tablet | Removed; pairing with a code is the one way. Those browsers are signed out and paired again, on an afternoon |
| Linking a person to an email account | Replaced by the phone code; accounts already linked stay |
| Restro's four rights | Replaced by the full role (D211) |
| The roles page | Rebuilt in the same place |

**Nobody gains or loses anything on the day:**

- The conversion looks at everything a role holds together, because some actions need two of today's permissions at once.
- A role gets exactly what follows from the permissions it holds today, and nothing is added because a permission `needs` it (§3). So a converted role may hold a permission without what it `needs`, such as a role with other reservation permissions and not `bookings.see`: the check doesn't ask for it, and what opens on such a permission alone today still opens. The editor adds what is needed only when somebody saves the role.
- Rights that were never ticks become ticks for whoever has them today: a role with something beyond Staff gets the "see" permissions of the Studio, Design, Tables, settings and the POS.
- Every role keeps its own venue until step 8, because the old page edits one venue at a time. In step 8, with the new page, Staff and Manager roles nobody edited become one for the organisation, and only when their stored permissions are equal, with a test that every person holds the same at every venue before and after; an edited one stays apart, with its venue's name. Nothing else is merged.
- **One truth from the first day.** The new tables are the only ones read and written after the conversion. Checks not yet moved ask the old question, and the answer is worked out from the new list: "owner or admin" from the kind of the role held for the whole organisation, and "Staff only" or "DJ only" from the new "see" permissions. The old tables are kept until step 10. New clubs, venues and owners are written in the new form at once.
- **Restro is stopped for the few minutes of the conversion,** on an afternoon, both the site and the background worker (a step for the Guide). Otherwise the old version could take a role away from somebody just dismissed after the conversion had already copied it, and the right would come back. The migration ends by taking away the app's right to write the old tables, so an old copy that is still running fails loudly.
- **Checked already on paper:** turning 200,000 random sets of the 26 old permissions into the new list and back gives the same permissions, but for two: "Re-issue table codes" is not carried, because it does nothing without being owner or admin (what it opened by being "beyond Staff" is carried by the "see" permissions), and "the whole night" comes back with "the night", which it contains.
- **One set of rules:** the migration is generated from the same table of rules the test uses, and a database test converts sample rows both ways.
- **The proof when built:** before anything changes, step 1 records today's answers from the untouched code: every kind of role, all 239 actions, every way of signing in, and what each read shows. The record is committed. Every later step must give the same answers, and each exception is one reviewed line in that file.
- **Corrected on 2027-01-01 (#1275):** `payments.see`, `records.night` and `records.past` ask a tap, not a PIN. They were cut wrongly: a shared tablet with nobody named reads the end of each night and its payments today, without the tips, so the role "Shared tablet" has them too.
- **Three named gains:**
  1. A manager can also mark sold out from the Studio, which they can already do from Tonight.
  2. An owner or admin can keep their own private guest list and notes at a venue that has them switched on. Nobody sees anybody else's. They do it signed in as themselves, never on a shared device or by PIN.
  3. Whoever gives roles at one venue also sees, on its Staff page, the people whose only role is for the whole organisation (Owner, Admin) and who work at no venue: their name, that role, and whether a venue they have or had a role at has a Telegram group. That is how such a person gets a role at a venue. No email is in that list; the accounts the same page offers for linking showed names and emails before too, and now also say which person each belongs to.
- **Six named losses:**
  1. A role with only Staff and song permissions no longer opens the Studio and the settings, which it opens today by accident (found by the ordering area, 12-22).
  2. Somebody who may edit roles can no longer take permissions out of a role when a person who has it holds more than they do (§5).
  3. Stopping or starting new song requests asks for `songs.queue` beside `ordering.pause`, so a hand-made call from somebody with `ordering.pause` and not `songs.queue` stops getting through, the shipped Staff role and a tablet with nobody named included (nothing on any screen changes with this one, because the only control for it is on the DJ's screen, which already asks for `songs.queue`).
  4. A role with `reservations.manage` and not `reservations.tonight` can no longer restore a deleted booking with its PIN at a shared tablet, and the hand-made calls for restoring one and for undoing a put-back stop too. No shipped role is like that, and the count below looks for any that is.
  5. Removing a person for good, or changing the account they sign in with, compares what they hold in the whole organisation too, as §5 says. So a manager can no longer do either to somebody who is also an admin or an owner of the organisation, and an admin can no longer do it to an owner. The same goes for renaming that person, seeing or changing their PIN and unlinking their Telegram. Making a Telegram link for somebody else compares what both hold at every venue and in the whole organisation; anybody may still link themselves. Taking a person off one venue compares what it does today.
  6. An owner or admin who is removed for good, or whose account is unlinked or replaced, keeps nothing in the organisation: their membership, sign-ins, phones, alerts and shared browsers there end, as they do for everybody else. Today they keep all of these, because their title in the organisation outlives the person. Somebody taken off one venue who still has a role for the whole organisation keeps their alerts and browsers there, as today. What an account holds as Restro's team is not touched, and the last owner who can sign in still can't be removed (§2).
- **Before it runs anywhere,** the real roles, admins, owners, linked accounts and tablets on staging and production are counted (a read-only step for the Guide). An organisation without an owner, a duplicate account, or a Restro account that is a club's member (perhaps its only owner) is settled by hand first. The count also lists by name every role with `reservations.manage` and not `reservations.tonight`: if there is one, it is settled by hand with Martin before the conversion runs, never widened or narrowed silently. Somebody in two organisations is only counted; nothing about them changes.
- **Until step 8** the fine permissions follow from the old 26, so a permission that turns out to be cut wrongly is fixed by converting again. After step 8 clubs have their own fine roles, and the same fix is a split. Steps 4 to 7 are the time to find those. The old editor's "Re-issue table codes" tick is hidden from step 2, because it no longer does anything.

**New permissions later.** One function does this, run by the migration of every change to the list:

- A shipped role nobody edited gets what Restro now ships for it, written into its row.
- A split goes to everybody who held the whole.
- A new ability is off in every role the club has edited or made, marked "New" (its version is later than the one the club last saw), and the owner is told once.
- A permission that ends moves to "retired". Joining two into one is a decision each time, because somebody may hold only one of them.

## 8. Cost

Today one open Tonight screen asks 6 to 8 times per refresh, 24 to 32 queries. Then: one query per request, shared by everything on the page. Writes always ask again, in their transaction. No cache between requests at first; one is added only if a measurement asks for it. Nothing about permissions is stored in a cookie or trusted from the browser.

## 9. Making it impossible to forget

- A server action or route is made through one wrapper that requires a permission or a written reason for being public (the interface language, switching organisation and the QR guide are such). Those not moved yet are on a list that may only get shorter.
- The list of actions and their permissions is generated and committed, one file for each area, so a change to who may do what shows up in review.
- For every action, generated tests: somebody with every permission but this one is refused; somebody with only this one (and what it needs) gets through; so does nobody from another venue, another organisation, or with a weaker sign-in. The same tests also call each core writer directly, past the page, so a missing check in core shows.
- A test: every permission is used, has words in both languages, and appears in the editor.

Some of today's tests pin the old rules (only owners edit the menu, only the owner pairs a tablet, one role for a person). They are rewritten to the new rules, never dropped. Guardrails only tighten, so this needs Martin's yes, once, with this plan.

## 10. The order

Each step is a pull request (two or more where it says so) that leaves staging working.

| # | Step | Model |
|---|---|---|
| 0 | First, already under way: bills and sent orders (issue 1243), leaving (issue 1252), and Restro's admin role (issue 1226), both parts. It is the way back in if a club is ever locked out | Opus |
| 1 | The record of today's answers, first. Then the list in code, the types, the ways in, the wrapper with its shrinking list, the generated tests. Nothing changes for anybody | Opus: every later step rests on it |
| 2a | The new tables, the role a shared tablet holds, organisation commands and their Log. Nothing reads them yet | Opus: migration, tenancy |
| 2b | The conversion with its proof, every tablet's role with it, the one question, new clubs, the worker's alerts, one query for a page. The short stop happens here | Opus: migration, tenancy |
| 3 | The menu's check inside its write: `core.apply`; then design, publishing, tables, venue and POS writers (two pull requests) | Opus: the one write path |
| 4 | Menu, design and publishing move to their own permissions | Sonnet |
| 5 | Tables, codes, Tonight, payments, the Log and their alerts. From here on, a screen opens on a shared tablet by what the tablet's role holds | Opus: refunds and money |
| 6 | Reservations, guests and songs | Sonnet |
| 7 | Venue settings, payment account, POS and organisation. The role of a shared tablet is chosen here, when it is added and later | Sonnet |
| 8 | Several roles for a person and the rules of §5, together with the new roles page and "what this person can do, and through which role" (two pull requests, released together) | Opus for the rules, Sonnet for the page |
| 9 | Phones with passkeys | Opus: sign-in |
| 10 | Remove the old parts; an automatic check refuses their return | Sonnet |
| 11 | A security review of the whole, by somebody who built none of it | Opus |
| Later | Part of the menu only; a manager's PIN to approve one action; a refund limit | after its own questions |

Steps 4 to 7 can run beside each other once 3 is in. 9 needs only 2 and 8, nothing needs 9, and it can wait without holding anything up.

## 11. Risks

| Risk | What holds it |
|---|---|
| The conversion quietly changes what somebody may do | the before-and-after proof on all actions, and the count of real data first |
| Going back after the conversion | the old tables stay as they were on the day, and the app is given back the right to write them; changes to roles made since would have to be redone, so it happens before a real club works on it |
| Everybody locked out | the last owner is protected on every path, and Restro's admin role does not depend on the new tables |
| Other areas keep building meanwhile | step 1's wrapper makes every new action name its permission |
| Too many ticks for a new owner | shipped roles, groups with None / View / Everything, search, and duplicating a role |

## 12. What can be added later

Fable tested twelve likely wishes against the plan. None needs a rebuild, as long as the two shapes in §3 and the kinds of author in §4 go in with step 1.

| Later wish | What it takes |
|---|---|
| A new module (as songs and reservations were) | Its permissions on the list and its screens. Unedited roles get them; edited ones show "New" |
| Only part of the menu: the bar, not the kitchen | A field on "who has this role where". For the menu this is small, because the check already knows which item changes. Showing only the bar's orders on Tonight is real work, screen by screen |
| A limit: refunds up to 50 € | A number beside the permission in the role |
| A manager's PIN approves one action | The action carries who approved it; the Log names both |
| A chain with regions | A table of venue groups; a role can be given for a group |
| A role for one shift, or until a date | A start and an end on "who has this role where" |
| An accountant, or an agency that works for many clubs | A role and a person; works with this plan as it is |
| Another company's software with its own key | One more kind of author, with a role of its own |
| Permissions split, joined or ended | Planned (§7) |
| Ready sets of roles by type of venue | A list of templates; `made_from` and the version are already stored |
| One person at two companies | Works from the first day (§2) |
| 500 clubs, thousands of open screens | One small query per request; if it is ever measured as slow, a role's permissions can be kept in memory by its version. The real load is that Tonight reads itself again every few seconds, which this plan neither causes nor solves |

## 13. The full draft list

157 permissions in 27 groups and 10 areas. "Today" is what decides it now. The wording owner still checks the words. Publish progress is also seen by whoever opens Reservations; the organisation's Settings open for whoever may see a venue's settings, or holds any permission on that page.

### Menu (Меню) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Items** | | Артикули | | |
| `menu.see` | See the menu and its draft | Вижда менюто и черновата | own | any permission beyond Staff |
| `menu.item_text` | Descriptions, portions and notes | Описания, порции и бележки | own | owner or admin |
| `menu.item_diet` | Allergens and diets | Алергени и хранителни режими | own | owner or admin |
| `menu.item_options` | Options, choices and availability | Добавки, избори и наличност | own | owner or admin |
| `menu.item_translate` | Translations | Преводи | own | owner or admin |
| `menu.item_photo` | Pictures | Снимки | own | owner or admin |
| `menu.item_name` | Names | Имена | own | owner or admin |
| `menu.item_price` | Prices (only on a menu made by hand) | Цени (само в меню, направено на ръка) | own | owner or admin |
| `menu.item_tags` | Put tags on an item | Слага тагове на артикул | own | owner or admin |
| `menu.item_hide` | Hide and show | Скрива и показва | own | owner or admin |
| `menu.item_sold_out` | Mark sold out | Отбелязва изчерпано | PIN | sold_out |
| `menu.item_place` | Reorder and move | Подрежда и мести | own | owner or admin |
| `menu.item_add` | Add items | Добавя артикули | own | owner or admin |
| `menu.item_delete` | Delete and restore items | Изтрива и връща артикули | own | owner or admin |
| `menu.item_pay_rule` | How an item is paid | Как се плаща артикулът | own | owner or admin |
| **Sections** | | Секции | | |
| `menu.section_add` | Add sections | Добавя секции | own | owner or admin |
| `menu.section_name` | Rename sections | Преименува секции | own | owner or admin |
| `menu.section_move` | Reorder sections | Подрежда секции | own | owner or admin |
| `menu.section_hide` | Hide and show sections | Скрива и показва секции | own | owner or admin |
| `menu.section_layout` | How a section is laid out | Как изглежда секцията | own | owner or admin |
| `menu.section_delete` | Delete and restore sections | Изтрива и връща секции | own | owner or admin |
| **Menus and tags** | | Менюта и тагове | | |
| `menu.tags_edit` | The list of tags | Списъкът с тагове | own | owner or admin |
| `menu.menu_edit` | Create, rename and reorder menus | Създава, преименува и подрежда менюта | own | owner or admin |
| `menu.menu_delete` | Delete and restore menus | Изтрива и връща менюта | own | owner or admin |
| `menu.menu_live` | Choose the live menu | Избира кое меню е активно | own | owner or admin |
| `menu.menu_route` | Which menu each area and table shows | Кое меню вижда всяка зона и маса | own | owner or admin |
| `menu.menu_copy` | Copy a menu from another venue | Копира меню от друго заведение | own | owner or admin |
| `menu.fill_from_file` | Fill in from a file | Попълване от файл | own | owner or admin |
| **Design** | | Дизайн | | |
| `design.see` | See the design | Вижда дизайна | own | any permission beyond Staff |
| `design.edit` | Change the design | Променя дизайна | own | owner or admin |
| **Publishing** | | Публикуване | | |
| `publish.see` | See versions and progress | Вижда версиите и напредъка | own | any permission beyond Staff |
| `publish.now` | Publish | Публикува | own | owner or admin |
| `publish.held` | Approve or reject a held publish | Одобрява или отказва спряно публикуване | own | owner or admin |
| `publish.back` | Go back to an earlier version | Връща по-стара версия | own | owner or admin |
| `publish.auto` | Automatic publishing and syncing | Автоматично публикуване и синхронизиране | own | owner or admin |

### Tables and codes (Маси и кодове) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Tables and areas** | | Маси и зони | | |
| `tables.see` | See the tables | Вижда масите | own | any permission beyond Staff |
| `tables.area_edit` | Add and change areas | Добавя и променя зони | own | owner or admin |
| `tables.area_delete` | Delete areas | Изтрива зони | fresh | owner or admin |
| `tables.table_edit` | Add and change tables | Добавя и променя маси | own | owner or admin |
| `tables.table_delete` | Delete tables | Изтрива маси | fresh | owner or admin |
| `tables.payment_table` | Payment tables | Служебни маси за плащане | fresh | `settings.payment_tables` |
| `tables.pos_tables` | Link POS tables and remove missing ones | Свързва маси от POS системата и маха изчезнали | fresh | `settings.payment_tables` |
| `tables.pay_first` | Pay first for a table or area | Плащане преди поръчка за маса или зона | fresh | `settings.payment_tables` |
| **QR codes** | | QR кодове | | |
| `codes.see` | See and print codes | Вижда и печата кодове | own | owner or admin |
| `codes.create` | Create codes | Създава кодове | fresh | owner or admin |
| `codes.replace` | Replace or switch off a code | Сменя или спира код | fresh | owner or admin |

### Tonight (Тази вечер) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Tables and orders** | | Маси и поръчки | | |
| `tonight.see` | See tonight’s tables | Вижда масите тази вечер | tap | any permission, except a DJ-only role |
| `tonight.bill_see` | See a table’s bill | Вижда сметката на маса | tap | any permission, except a DJ-only role |
| `tonight.orders_see` | See sent orders | Вижда изпратените поръчки | tap | any permission, except a DJ-only role |
| `tonight.table_open` | Open and close a table | Отваря и затваря маса | tap | `tables.open_close` |
| `tonight.table_all` | Open and close all tables | Отваря и затваря всички маси | PIN | `tables.open_close` |
| `tonight.new_guests` | New guests at a table | Нови гости на масата | tap | `tables.open_close` |
| `tonight.share_cancel` | Cancel a shared payment | Спира споделено плащане | tap | `tables.open_close` |
| `tonight.table_resume` | Resume a paused table | Пуска спряна маса | PIN | `tables.resume` |
| `tonight.pause` | Pause ordering | Спира поръчките | tap | `ordering.pause` |
| `tonight.pause_lift` | Resume ordering | Пуска поръчките отново | PIN | `ordering.lift` |
| **Calls and alerts** | | Повиквания и известия | | |
| `calls.see` | See calls, receipts and alerts | Вижда повиквания, бонове и известия | tap | `alerts.answer` |
| `calls.answer` | Answer waiter calls | Отговаря на повиквания | tap | `alerts.answer` |
| `calls.alert_done` | Close alerts | Затваря известия | PIN | `alerts.answer` |
| `calls.order_found` | Say whether an order is on the bill | Казва дали поръчка е на сметката | PIN | `alerts.answer` |
| `calls.receipt` | Mark a receipt brought | Отбелязва донесен бон | tap | `alerts.answer` |
| `calls.receipt_number` | Enter a receipt number | Въвежда номер на бон | tap | `alerts.answer` |
| `calls.push` | Get alerts on their own phone | Получава известия на телефона си | tap | `alerts.answer` |

### Money and records (Пари и отчети) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Payments and refunds** | | Плащания и връщане | | |
| `payments.todo_see` | See stornos, disputes and failed refunds | Вижда сторна, спорове и неуспешни връщания | tap | `money.follow_up` |
| `payments.see` | See and find a payment | Вижда и търси плащане | tap | `night.view`, `night.view_full`, `log.view` |
| `payments.find` | Find a payment by its number | Намира плащане по номер | PIN | `log.view` + `money.follow_up` |
| `payments.refund_line` | Refund something not served | Връща пари за несервирано | PIN | `alerts.answer` |
| `payments.storno` | Close a storno or failed refund | Приключва сторно и неуспешно връщане | PIN | `money.follow_up` |
| `payments.answer` | Answer a payment question | Отговаря на въпрос за плащане | PIN | `money.follow_up` |
| `payments.dispute` | Evidence for a disputed payment | Доказателства при оспорено плащане | PIN | `money.follow_up` + `night.view_full` |
| `payments.alerts` | Get money alerts on their own phone | Получава известия за пари на телефона си | tap | Owner, Admin, a venue's Owner |
| **Log and night** | | Дневник и нощ | | |
| `records.log` | See the Log | Вижда дневника | PIN | `log.view` |
| `records.night` | See the night summary | Вижда отчета за нощта | tap | `night.view`, `night.view_full` |
| `records.past` | See earlier nights | Вижда минали нощи | tap | `night.view`, `night.view_full` |
| `records.tips` | See tips | Вижда бакшишите | PIN | `night.view_full` |
| `records.money` | See the night’s money | Вижда парите за нощта | PIN | `money.follow_up` + `night.view_full` |
| `records.download` | Download the night summary | Сваля отчета за нощта | own | `night.view_full` |
| `records.export` | Download orders and the Log for a period | Сваля поръчки и дневника за период | own | `log.view` + `night.view_full` |

### Reservations (Резервации) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Bookings** | | Резервации | | |
| `bookings.see` | See reservations | Вижда резервациите | tap | `reservations.tonight` |
| `bookings.take` | Take, copy and delete their own booking | Записва, копира и трие своя резервация | PIN | `reservations.tonight` |
| `bookings.edit` | Change a booking | Променя резервация | PIN | `reservations.tonight`, `reservations.manage` |
| `bookings.cancel` | Cancel a booking | Отказва резервация | PIN | `reservations.tonight`, `reservations.manage` |
| `bookings.online` | Confirm or decline an online request | Потвърждава или отказва онлайн заявка | PIN | `reservations.tonight` |
| `bookings.arrive` | Arrivals, walk-ins and number of guests | Пристигнали, без резервация и брой гости | tap | `reservations.tonight` |
| `bookings.no_show` | Mark a no-show and put it back | Отбелязва неявили се и ги връща | tap | `reservations.tonight` |
| `bookings.tables` | Change tables | Сменя маси | tap | `reservations.tonight` |
| `bookings.waiting` | Waiting list | Списък с чакащи | tap | `reservations.tonight` |
| `bookings.delete_any` | Delete someone else’s booking and restore one | Изтрива чужда резервация и връща изтрита | PIN | `reservations.tonight` + `reservations.manage` |
| `bookings.put_back` | Put back a booking the night’s end closed | Връща резервация, приключена с нощта | PIN | `reservations.tonight` + `reservations.manage` |
| `bookings.block` | Block a table | Блокира маса | PIN | `reservations.block` |
| `bookings.past_night` | Change a night that has passed | Променя минала нощ | PIN | `reservations.edit_past` |
| `bookings.end_night` | End the night | Приключва нощта | PIN | `reservations.end_night` |
| **Money on bookings** | | Пари по резервации | | |
| `booking_money.rule` | Pay rule and prepayment amount | Правило и сума за предплащане | PIN | `reservations.pay_rule` |
| `booking_money.link` | Send a payment link | Изпраща линк за плащане | PIN | `reservations.manage` |
| `booking_money.cash` | Record paid in cash | Отбелязва платено в брой | PIN | `reservations.manage` |
| `booking_money.record` | Record money received and returned | Записва получени и върнати пари | PIN | `reservations.pay_rule` |
| `booking_money.till` | See prepayments and mark them taken off the bill | Вижда и отбелязва предплащания по сметката | tap | `reservations.tonight` |
| `booking_money.close` | Close an unresolved prepayment | Приключва неясно предплащане | fresh | `settings.connect_payments` |
| **Guests** | | Гости | | |
| `guests.see` | See guests | Вижда гостите | tap | `reservations.tonight` |
| `guests.edit` | Add and change a guest | Добавя и променя гост | PIN | `reservations.tonight` |
| `guests.notes_see` | Read private notes | Чете личните бележки | own | `settings.guests` |
| `guests.notes_edit` | Write private notes | Пише лични бележки | own | `settings.guests` |
| `guests.erase` | Erase a guest’s details | Изтрива данните на гост | fresh | `settings.guests` |
| **Reservation settings** | | Настройки за резервации | | |
| `booking_settings.see` | See the settings | Вижда настройките | own | any permission beyond Staff |
| `booking_settings.rules` | Reservation rules | Правила за резервациите | fresh | `settings.reservations` |
| `booking_settings.plan` | Floor plan | План на залата | own | `settings.reservations` |
| `booking_settings.closed` | Closed dates | Почивни дни | fresh | `settings.reservations` |
| `booking_settings.online` | Online booking page | Онлайн страница за резервации | fresh | `settings.reservations` |
| `booking_settings.prepay` | Online prepayment | Онлайн предплащане | fresh | `settings.reservations` |
| `booking_settings.pin` | When a PIN is asked | Кога се иска ПИН | fresh | `settings.reservations` |

### Song requests (Песни) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Song requests** | | Заявки за песни | | |
| `songs.see` | See the requests | Вижда заявките | tap | `songs.queue` |
| `songs.play` | Mark a song played | Отбелязва пусната песен | tap | `songs.queue` |
| `songs.refuse` | Refuse a song | Отказва песен | tap | `songs.queue` |
| `songs.greeting` | Approve greetings | Одобрява поздрави | tap | `songs.queue` |
| `songs.door` | Stop and start new requests | Спира и пуска нови заявки | tap | `ordering.pause` + `songs.queue` |
| `songs.waiting_size` | How many songs may wait | Колко песни чакат | tap | `songs.queue` |
| `songs.settings` | Song settings | Настройки за песните | fresh | `settings.songs` |
| `songs.prices` | Song prices | Цени на песните | fresh | `settings.songs` |

### Team (Екип) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **People** | | Хора | | |
| `people.see` | See the team | Вижда екипа | own | `settings.roles` |
| `people.edit` | Add and rename people, unlink their Telegram | Добавя и преименува хора, маха техния Telegram | fresh | `settings.roles` |
| `people.give_role` | Give and change roles | Дава и сменя роли | fresh | `settings.roles` |
| `people.remove` | Remove people from the venue and for good | Маха хора от заведението и съвсем | fresh | `settings.roles` |
| `people.pin` | See and change PINs | Вижда и сменя ПИН | fresh | `settings.roles` |
| `people.phone` | Add and remove a person’s phone | Добавя и маха телефон на човек | fresh | `settings.roles` |
| **Roles** | | Роли | | |
| `roles.see` | See the roles | Вижда ролите | own | `settings.roles` |
| `roles.edit` | Make and change roles | Създава и променя роли | fresh | `settings.roles` |
| **Tablets** | | Таблети | | |
| `devices.see` | See the tablets | Вижда таблетите | own | `settings.roles` |
| `devices.add` | Add a tablet | Добавя таблет | fresh | owner only |
| `devices.remove` | Remove a tablet | Маха таблет | fresh | `settings.roles` |

### Venue settings (Настройки на заведението) · per venue

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Venue** | | Заведение | | |
| `venue.see` | See the settings | Вижда настройките | own | any permission beyond Staff |
| `venue.order_rules` | Ordering rules | Правила за поръчките | fresh | `settings.guards` |
| `venue.hours` | Opening hours | Работно време | fresh | `settings.guards` |
| `venue.alerts` | Who gets alerts | Кой получава известия | fresh | `settings.alerts` |
| `venue.telegram` | Telegram for the group and for people | Telegram за групата и хората | fresh | `settings.alerts` |
| `venue.features` | Guest features | Функции за гостите | own | owner or admin |
| `venue.name` | The venue’s name and address | Име и адрес на заведението | fresh | owner or admin |
| `venue.offline` | Take the menu offline | Сваля менюто от интернет | fresh | owner or admin |
| `venue.modules` | Switch modules on and off | Включва и изключва модули | fresh | owner only |
| **Payment account** | | Разплащателен акаунт | | |
| `account.see` | See the account’s state | Вижда състоянието на акаунта | own | any permission beyond Staff |
| `account.connect` | Connect and disconnect the account | Свързва и прекъсва акаунта | fresh | `settings.connect_payments` |
| `account.legal` | Company details | Фирмени данни | fresh | `settings.connect_payments` |
| `account.minimum` | Smallest card payment | Най-малка сума с карта | fresh | `settings.connect_payments` |
| `account.pay_first` | Pay first for the venue | Плащане преди поръчка за заведението | fresh | `settings.connect_payments` |
| **The venue’s POS** | | POS система на заведението | | |
| `venue_pos.see` | See the POS and its syncing | Вижда POS системата и синхронизирането | own | any permission beyond Staff |
| `venue_pos.rules` | Sync rules | Правила за синхронизация | own | owner or admin |
| `venue_pos.now` | Sync now | Синхронизира сега | own | owner or admin |

### Organisation (Организация) · whole organisation

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **People across all venues** | | Хора в цялата организация | | |
| `org_people.see` | See people in every venue | Вижда хората във всички заведения | own | owner or admin |
| `org_people.give` | Give a role for every venue | Дава роля за всички заведения | fresh | owner or admin |
| **Styles** | | Стилове | | |
| `styles.save` | Save Styles | Запазва стилове | own | owner or admin |
| `styles.delete` | Change and delete Styles (shared by all venues) | Променя и изтрива стилове (общи за всички заведения) | own | owner or admin |
| **POS connections** | | Връзки с POS системи | | |
| `pos.edit` | Rename, check and set up a connection | Преименува, проверява и настройва връзка | own | owner or admin |
| `pos.connect` | Connect a POS and change its access | Свързва POS система и променя достъпа | fresh | owner or admin |
| `pos.remove` | Remove a connection | Маха връзка | fresh | owner or admin |
| `pos.sync_all` | Sync every venue | Синхронизира всички заведения | own | owner or admin |
| **Venues** | | Заведения | | |
| `venues.create` | Create a venue | Създава заведение | own | owner or admin |

### Ownership (Собственост) · whole organisation

| Permission | Meaning | Bulgarian | Sign-in | Today |
|---|---|---|---|---|
| **Ownership** | | Собственост | | |
| `owner.venue_delete` | Delete, restore and erase a venue | Изтрива, връща и заличава заведение | fresh | owner only |
| `owner.rename` | Change the organisation’s name and address | Променя името и адреса на организацията | fresh | owner only |
| `owner.owners` | Add and remove an owner | Добавя и маха собственик | fresh | not possible in the app |
