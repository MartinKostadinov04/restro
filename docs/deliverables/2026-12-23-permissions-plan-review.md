# Independent review of the permissions plan, version 3 (planned decision D212)

> This review is of version 3. All of its findings are in version 4, the one Martin approved (`2026-12-23-permissions-plan.md`). The two reviews it names, `fable-opinion.md` and `review.md`, are working notes and are not in the repository.

Fable, 2026-12-23. Read: `permissions-plan.md` v3, `CLAUDE.md`, and the code at `origin/staging` = `6a638a82` (the plan was written at `13927824`; the ten commits since add migration 0090 and Restro's team record, and change no access file). I formed my view from the plan and the code first, and read `fable-opinion.md` and `review.md` afterwards. Nothing was run: no test, no database, no app. Every scene below follows from the text and the code and none was reproduced.

## Verdict

**Build after these changes.** The design is right: roles of the organisation that only add, exact keys stored, one question for server and screens, the check inside the write's transaction, `Held` apart from `Access`, Restro's own role in code. I would not rethink any of it. What is missing is mostly precision: places where two builders following the text literally would build a hole, and a few shapes that cost an hour now and a rebuild later. Findings 1 to 7 must be settled in the plan before step 1, because step 1 fixes the types everything else uses.

Short paths: `core/` = `packages/core/src/service/`, `apply/` = `packages/core/src/apply/`, `web/` = `apps/web/src/server/`.

---

## Findings, by severity

### 1. "You can add only what you hold" does not say where (§5). Read literally, it is an escalation
- **Evidence.** §5: "You need `roles.edit` at every venue where it is used… You can add only what you hold." The first sentence names every venue, the second names none. Today the same check is against the command's one venue: `core/staff.ts:107` (`notHeld` reads `stx.permissions`) and `:423`.
- **Scene.** A manager holds `roles.edit` at venues A and B, and refunds only at A. The role "Shift lead" is used at both. They add `payments.refund_line` to it from A's page. A builder who keeps `notHeld` as it is accepts it, and the shift lead at B now refunds, which the manager cannot do there.
- **The same gap twice more.** (a) "holds nothing you don't, across all their roles and venues": a right the other person holds for the whole organisation must be matched by one the actor holds for the whole organisation, never by the actor holding it at each venue that exists today, or the next venue opened breaks the rule. (b) A permission whose place is `org` counts only from an assignment for the whole organisation; in a role given at one venue it is inert, and a role may never store a `restro` key.
- **Fix.** Write the three rules as one sentence each in §5, and have the one function take the list of places a role is used (read after the role's row is locked, as `lockStaffRows` at `staff.ts:148` does today) and require the added key at every one of them. One property test: after any accepted people or role command, nobody holds at any place a key the actor did not hold there.

### 2. Between the migration and the new code, the old code keeps writing the tables the conversion already read (§7, §10 step 2, §11)
- **Evidence.** `docs/runbooks/staging-coolify.md:164-165`: a migration is run first, then the deploy; "a container never migrates the database". §7: "The old tables are kept, untouched." Web and worker are separate containers.
- **Scene.** The migration runs at 17:00 and converts. The new web container is live at 17:08. At 17:04 an owner takes the Manager role away from somebody they just dismissed. The old code writes `staff_assignments`; the conversion has passed; after 17:08 the new tables still say Manager. A removed right has come back, and nothing shows it. The same eight minutes with the worker one version behind sends alerts by the old tables.
- **Fix.** The conversion is done with web and worker stopped (a few minutes, on an afternoon, a step for the Guide), and the migration ends by taking INSERT and UPDATE on `venue_roles` and `staff_assignments` from the app's database role, so an old container that is still up fails loudly instead of writing into the past. Going back means giving them back; say so in §11.

### 3. A required argument proves the check was handed over, not that it was made (§4.2, §4.3, §9)
- **Evidence.** §4.2 "Each core writer gets a required `authority` and calls it"; §4.3 "a read without a check does not compile". There are about 50 writers (`apply/tables.ts`, `menus.ts`, `venue-lifecycle.ts`, `organization.ts`, …). A writer that takes the argument and never calls it compiles. The generated tests of §9 run through the action, where the wrapper has already refused, so they pass whether core checks or not. D211's trace, the model the plan cites, is optional and called after the change (`apply/tables.ts:552, 566`).
- **Scene.** In step 3 a builder threads `authority` through 17 table writers and forgets the call in one. Every test is green. In step 5 a public route calls that writer directly.
- **Fix, four parts.**
  1. A fixed-need writer or read takes a proof for its own key, not the whole answer: `access.proof('tables.table_edit', venueId)` returns a value of type `Can<'tables.table_edit'>` or refuses, and the function's signature asks for that type. Then the compiler does check which permission, and the action list is generated from the signatures.
  2. For `core.apply`, where the need comes from the difference, the authority's check **returns** the actor text the rows are written with (provenance is NOT NULL, rule 2). A writer that skips the check has nothing to write.
  3. The authority names its principal, and `apply` refuses a change set whose `actor` or `source` disagrees with it (`change-set.ts`, `ActorSchema`): a person's authority with a till source, or the system's with a person's name.
  4. The generated refusal tests also call each core writer directly with an authority that lacks the key.
- **Two details of `apply` the plan must state.** A permission refusal refuses the whole change set, whatever `atomic` says: today a set that is not atomic commits its accepted operations (`apply/apply.ts:270`), and the undo of "fill in from a file" relies on that (`apply/enrichment-runs.ts:600`). And a bulk permission must bound what the bulk may write, in core: `writeEnrichment` (`enrichment-runs.ts:226-285`) applies whatever operations the web's planner hands back, and only the web limits them to description, portion and picture (`web/fill/plan.ts:33`). With "its own permission" and nothing else, `menu.fill_from_file` opens every field, prices included.

### 4. The four sign-in levels assume a session; three callers have none (§3, §4.5)
- **Evidence.** `apps/worker/src/alerts/telegram-poller.ts:138`: a press of "Done" in Telegram acts as `{ kind: 'user', sessionId: 'telegram:<chat>' }`. §2 puts the level on `auth_session`. `calls.alert_done` asks PIN.
- **Scene.** After step 5 the level is read from the session row; there is none for `telegram:…`. Either "Done" in the venue's group stops working on a Saturday, or the builder makes a missing session mean "own" and Telegram reaches everything an own sign-in does.
- **Also without a session:** the re-check of work a person set for later (§4.5), and the worker's own endpoints.
- **Fix.** The level is decided by the channel, from a closed list in code: password or passkey session (own, fresh by age), tablet (tap), tablet with PIN (PIN), Telegram (PIN level, alert commands only), a later run (what the person holds, cut by modules, no sign-in asked). A test finds every place an actor is made and requires a channel.

### 5. How a shipped role nobody edited follows the list is not said, and "New" is measured by a clock (§2, §7)
- **Evidence.** §2 "Exactly the ticked keys are stored" and "`edited_at` (null = as Restro ships it)"; §7 "A new ability is off in every role the club has edited". Today the code table is read live for such a role (`core/permissions.ts`, `roleGrants`), which is the second truth the plan removes. Nothing says what replaces it. `known_permissions`, exact today, is replaced by `edited_at` and "since".
- **Scene 1.** A new permission ships for Manager. One builder reads the row (the plan's words), so no unedited Manager gets it; another reads the list for unedited roles, so the row and the answer differ and the worker's "who holds this" query is wrong.
- **Scene 2.** A key is written on the 10th with "since" the 10th and deployed on the 20th. A club edits its role on the 15th. The key is older than the edit, so it is never marked "New", though the owner never saw it.
- **Fix.** The row is the truth, always. The list carries a whole-number version; a role stores the version its club last saw (`catalogue_seen`); "New" is `since > catalogue_seen`. One function, run by the migration of any pull request that changes the list, writes the shipped set into unedited shipped roles and gives a split to its holders. Add `made_from` (which shipped role a role was copied from) now: it is one column today and cannot be recovered later, and case j needs it. This is where the plan departs from the earlier opinion (`catalogue_version`, `made_from`), and the departure is a loss.

### 6. One account in two organisations: the plan treats it as something to settle by hand (§7)
- **Evidence.** §7: "a duplicate account, somebody in two clubs… is settled by hand first". Today it is legal: `web/session.ts:48-60` lists every organisation of an account, and `staff_members.user_id` has no unique index. The first review mentions a new unique index on `user_id`.
- **Scene.** An owner has a club and a restaurant as two companies, one email. If the index is on `user_id` alone, the conversion fails on them, and afterwards they cannot be a person in both.
- **Fix.** State it: one account may belong to several organisations; each has its own `staff_members` row; the index is on (organisation, account) for live rows. The count before conversion reports such people and changes nothing about them.

### 7. Taking rights out of a role "works as today", but the roles are no longer the same (§5): the product owner's decision
- **Evidence.** `core/staff.ts:423` checks only what is added. §7 makes Admin "an ordinary role" and the venue's Owner editable from step 8.
- **Scene.** A club gives its office manager a role with `roles.edit` for the whole organisation. They untick everything in "Admin". The owner's partner, who is Admin, can do nothing until the owner notices. The Owner role is fixed, so nobody is locked out for good.
- **Question for the owner.** May somebody take rights out of a role whose holders hold more than they do? My recommendation: no. Removing asks the same as changing a person: every holder of the role holds nothing the editor does not.

### 8. A new organisation gets its owner in a third, separate step (§2, §7)
- **Evidence.** `web/auth.ts:112-114`: Better Auth creates the organisation and its member, then a hook calls `provisionTenant`. `apply/` may not write staff tables (`write-targets.test.ts`), so the owner's person, role and assignment are a third write.
- **Scene.** The third write fails. The organisation exists, its creator's membership "grants nothing" (§2), and nobody holds anything.
- **Fix.** One organisation command, safe to repeat, called by the hook; Restro's team has "add an owner" as the written repair; a test stops between the writes and repeats.

### 9. "Before" has to be recorded before anything changes, and the conversion must have one implementation (§7, §10)
- **Evidence.** §7 "runs all 239 actions… before and after". After step 2 the old checks are answered from the new list, so "before" no longer exists in code. The mapping is rules over the whole old set (`plan/convert.mjs`); the migration is SQL.
- **Fix.** Step 1 records, from today's untouched code, the table of role kind × action × sign-in level × what each read shows, and commits it. Every later step must reproduce it, and each named exception is a reviewed line of that file. The migration's SQL is generated from the same rule table the test uses, and a database test converts seeded rows both ways and compares.
- **A consequence worth writing down.** Until step 8 nobody can tick a fine key, so the fine keys are derived from the 26. An area's keys can still be cut differently by running the conversion again. After step 8 every such change is a split or a merge in clubs' own roles. Steps 4 to 7 are therefore the time to find a wrongly cut key.

### 10. Database details a builder will get wrong (§2)
- **One live row per person, role and place:** a unique index treats two empty `venue_id` values as different, so whole-organisation rows can repeat. Use two partial indexes (with and without a venue).
- **The lock on the organisation's row:** which row (`tenants`), how strong (`FOR NO KEY UPDATE`, so the club's inserts do not wait), and where in the fixed order (`core/lock-order.ts`: after the venue, before `staff`). Still open from the first review's M1.
- **`person_phones`:** a sign-in finds a passkey before any organisation is known, and an owner's passkey belongs to an account that may be in two organisations. The credential is an account row like `auth_account`; who gave the code is a tenant row. A builder who puts tenant row security on the credential cannot sign anybody in.
- **A PIN and roles for the whole organisation:** §6 excludes Owner and Admin by kind. Say whether a club-made role held for the whole organisation is carried by a PIN.

### 11. The organisation's Log has no date rule and no reader (§2, §12)
- **Evidence.** `log_entries.venue_id` and `service_date` are NOT NULL (`packages/db/src/schema.ts`, from line 2220); `records.log` is per venue; no key in §12 reads organisation entries.
- **Fix.** A role or assignment change is also written to each venue it touches, as `logAt` does today (`staff.ts:260`); organisation-only entries are read with `org_people.see`. Decide the date they carry.

### 12. Two types named `Access` (§3)
`web/session.ts:31` already exports `Access` (the signed-in person), used by every page. Name the new one differently, or rename the old one in step 1.

### 13. Step 2 is one pull request and should be two (§10)
Tables, the organisation command path and its Log first, read by nothing. Then the conversion, the switch of reads, the worker. The second is the one walked on an afternoon.

### Smaller
- The worker reads every venue's members and roles each minute whether or not an alert needs them (`apps/worker/src/alerts/deliver.ts:257`). Read holders only for venues with an alert to deliver.
- A phone-code account's passkey should be named "person · club", or a waiter at two clubs sees two identical entries.
- The old editor's "Re-issue table codes" tick will not stay ticked between steps 2 and 8; hide it.
- The generated action list is one committed file that steps 4 to 7 change in parallel: one file per area.

---

## Expansion, case by case

Three shapes decide most rows. They cost little in step 1 and a rewrite of every call site later:
- **A.** `Held` and `Access` are closed types with `holds(key, where)` and `covers(other)`, never a bare set that code reads with `.has`.
- **B.** What a write needs is a list of objects (`{ key, venueId, … }`), never bare strings.
- **C.** The authority names a principal of some kind, not a staff member.

| Case | What changes | Kind | Put in now |
|---|---|---|---|
| a. New module | Entries in the list with the module, its commands, its screens; shipped roles through finding 5's function; "New" in edited roles | Addition | Finding 5 |
| b. Part of the menu; the bar and not the kitchen | A scope on the assignment; `apply` already works out the need from the difference, so it knows the section. Lists on Tonight must filter rows, read by read | Addition for the menu; real work for reads, no rebuild | A and B |
| c. Limits with a number | A column of limits on the role, a field in the list, an input in the editor; "holds nothing you don't" becomes "no higher limit" | Addition | A |
| d. A manager's PIN approves one action | The command carries the approver; the engine checks their `Held` at PIN level; the Log names both. PIN counting in the database is already planned | Addition | Nothing |
| e. Chain, regions | A table of venue groups and an assignment to a group; the one query gains a join. Shared menu items need the right at every venue holding them, so only region-wide people edit them: safe, and worth telling a chain | Addition | Nothing |
| f. Shift or days only | Start and end on the assignment, one condition in the one query. Works at once because nothing is cached. "During a shift" needs shifts to exist | Addition | Nothing; if a cache comes later it must respect the end |
| g. Accountant; agency | Accountant: a role and a person, today. They need "no PIN" on the person. Agency: one account in many organisations | Addition | Finding 6 |
| h. Public API with a key | A third maker of authorities; a table of keys with a role; a field in the list saying whether a key may hold it. Possible only because the check is in core | Addition | C |
| i. Split, merge, retire | Split: safe, by migration. Merge: lossy, each one needs a decision on who gets it. Retire: the key keeps its label for old Log entries | Split is planned; merge and retire are not | A "retired" section in the list from day one; finding 5's version |
| j. Role templates by venue type | A register of templates, `made_from`, the version | Addition | `made_from` and the version (finding 5) |
| k. One person, two organisations | Works today, and must keep working | Nothing, unless finding 6 is misread | Finding 6 |
| l. 500 clubs, thousands of Tonight screens | Permissions: one query per request, about 3.5 KB per role read. Cheap next step when measured: keep each role's keys in memory by (role, version) and read only ids. The real cost is the whole screen read every 5 seconds per device, which this plan neither causes nor fixes | Sound | Keep `version` on roles (it is there) |

## Over-built, or could wait without closing a door

1. **Seeing a PIN.** Most of §5's hardest rules (who saw whose PIN, new PINs when rights grow, marks after a role edit) exist only because a PIN can be read. If a PIN could only be set anew, they go. This reverses a decision of the owner's (D122 §7), so it is theirs.
2. **Passkeys for staff phones (step 9)** depend on nothing after step 8 and nothing depends on them. They can be approved and built apart.
3. **Merging unedited Staff and Manager roles in step 8** is cosmetic and is the conversion's second risky write. Let the owner merge.
4. **Fifteen item-level menu keys.** They are what makes `core.apply`'s mapping large. A split is safe later and a merge is not, so starting with fewer closes nothing. The owner's decision 1 says as fine as possible; I only note the price.

## Where the plan departs from the earlier Fable opinion

| Earlier opinion | Plan | Right? |
|---|---|---|
| Catalogue version on the role; `made_from` | `edited_at` and "since" | No (finding 5) |
| `limits` column reserved on the assignment | Left out | Yes: a column is cheap later. The types (A, B) are what must be ready |
| Tablet as a principal with its own role | Fixed list, later | Yes |
| Read cache and a version number on responses | None until measured | Yes |
| 70 to 90 keys behind 30 to 40 capabilities | 157 keys, groups, search | The owner's decision; see over-built 4 |
| PIN bound to the person's phone | Passkey only, tablet as fallback | Yes, simpler and stronger |
| Grow the list area by area, a migration each | One conversion, then checks move | Yes, given no real club yet, with finding 9's note |
| Restro's access by session with a reason | Standing, no reason | The owner's decision |

## Checked and found sound

- The 26 keys, the four Restro rights, the `settings.` prefix rule, the fresh rule and the PIN rule are as the plan says (`core/permissions.ts`; `core/engine.ts:196, 203`; `core/grants.ts:174, 177`).
- 157 keys, 27 groups, 10 areas, no key twice (counted in the plan's text).
- Migration 0091 is the next free number (0090 is on staging).
- `applyService` needs a live venue today (`engine.ts:212`), so the organisation form is needed.
- There is a place in `apply` for the check, after the state is loaded and before the write (`apply/apply.ts:2459-2478`), and handing the check in keeps `apply/` away from the staff tables.
- The split between `packages/core/src/access` and `core/service/access` fits the import rule (`.dependency-cruiser.cjs`, `core-service-only-from-service-callers`), as long as pages reach it through `apps/web/src/server/`.
- `Held` apart from `Access` is right, and people commands all ask a fresh sign-in, so the two cannot be confused there.
- A role edit and an assignment meet on the role's row lock (`staff.ts:148`), so finding 1's rule holds under concurrency if the places are read after the lock.
- Version 3 closes N1 to N10 of the second reading, except the lock's row and strength (finding 10).
- Wrong PINs are counted in the web process's memory today (`web/staff/service.ts`), so moving them to the database is needed.

## Not verified

- Nothing was run. What staging and production hold was not counted.
- The plan's claims about Better Auth's passkey add-on, and the phone versions that can make a passkey.
- The 239 actions and the query counts of §8: taken from the inventory and the access map, not recounted.
- Whether a node really sits in the menus of several venues in today's data; the code allows it.
- Postgres lock behaviour in finding 10, from knowledge.
- Whether web and worker can be stopped and deployed together on the host.
