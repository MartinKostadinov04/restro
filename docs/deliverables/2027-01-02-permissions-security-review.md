# Security review of the permissions work

2027-01-02, ticket 1282. Done by an agent that built none of it, at staging `cedd704f`, on a local throwaway database; a shorter second look at `30283f60`. The rules under "What holds now" came with the same pull request.

## What was run

Four people were tried: somebody who was dismissed (or dismissed at one of two venues), a manager who wants more than they hold, an owner of another club or somebody with nothing at this venue, and somebody holding the shared tablet, with and without a PIN.

| What was run | Result |
|---|---|
| Each of the 257 actions in the attack table, by somebody with its permission alone | each changed only what the permission names |
| Each, by somebody with every permission but that one | nothing changed |
| Each, with a sign-in two hours old | nothing that asks for a fresh sign-in changed |
| Each, on a tablet with nobody named | only what the tablet's own role holds |
| Each, by somebody who holds everything at one venue, with another venue's ids | the other venue never changed |
| Each, with another organisation's ids | nothing changed and nothing was told |
| What actions, routes and pages answer, as up to 189 people with different permissions | names, phones, amounts, tips, codes and files only with their permissions |
| 300 PINs at once on one tablet | four were checked, the rest had to wait |
| The closed sign-in addresses, spelled ten ways | none answers |
| Two requests at once: phone codes, phones, tablet codes, a PIN being replaced | one wins, and the other knows of it |

## What holds now

1. A Telegram link, for the group or for a person, works only while whoever made it may still make one. A link lives for 15 minutes; one made before this update has to be made again.
2. A publish, a rollback and the answer to a held change are recorded as the person whose permission was checked.
3. Somebody without the permission gets the same answer for any table.
4. "See the night's money" comes with "See tips". A stored role with the first and not the second is read without the night's money, and never gains the tips.
5. Whoever is on a shared tablet stays there only while the PIN they typed is still theirs, on every tablet.

## Tests that stay

- `apps/web/src/server/security/second-look.test.ts`: every action at a second venue of the same organisation.
- `packages/core/src/service/second-look.test.ts`: who a change is recorded as, tables, a stored role, copying a menu, the tablet after its person has left.
- New cases in the tests of Telegram links, phones, tablet codes and PINs. The attack tests' stand-in for the job queue now takes the payment jobs as the real one does.

## Looked at shorter in the second look

Somebody's own passkeys (pull request 1538) and roles made by hand (1542): read through, with their own tests and the two-at-once cases above.

## Not checked

A real browser and a real phone's passkey, real Telegram, an alert pushed to a real phone, and staging itself.
