# Decision log: fine permissions and roles of the organisation (D212)

Made by: the lead (Opus), 2026-12-22 and 12-23, from Martin's answers in the lead's chat. The plan went through two versions reviewed by an independent Opus reviewer and a third reviewed by Fable; Martin approved version 4.

Only D-numbers bind; this log is the index to them. Statuses: firm, later, on request, out, open.

## 1. What Martin decided

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 1.1 | "Edit the menu" is a group that opens into single permissions for the composer and the designer. | "edit the menu is a group of permissions that drops down to granular things from the designer and the composer and their functionalities, can we do that like that? In general that was the whole idea of the RBAC?" | firm | D212 |
| 1.2 | **Permissions are as fine as possible, and each club sets its own.** | Asked which default a manager should get: "look these are variable depenging on the desires of each venue and organisation, the idea is to make the permission sets as granular as possible so they can fit each team upon setting them up and onboarding all staff with their roles and permissions". | firm | D212 |
| 1.3 | A price has its own permission; several roles for one person add up; part of the menu comes as a second step. | "1. yes / 2. yes / 3. yes" | firm | D212 |
| 1.4 | **Staff sign in quickly; how is the lead's choice.** | "you use pins to log in into your role, i am not sure if emails is a good idea cuz they have to type fast, i allow you to decide on how to doit" | firm | D212 |
| 1.5 | **The whole product is in scope,** the settings and the organisation included, planned for security, robustness, scale and later features. | "yes, but that is a venue-wide setting and as you know we have manu other functionalities, the whole scope should be accounted for and coded appropriately, please map out and plan properly the changes, consider security, robustnes, scalability and the potential feature expansion at the future" | firm | D212 |
| 1.6 | The plan says what happens to everything that exists: replaced, kept or removed. | "we currently have something with permissions inside, plan what are we going to do with it - is it going to be replaced, removed, etc etc." | firm | D212; the plan, §7 |
| 1.7 | **Every permission visible, in groups, with search.** This replaces Fable's proposal of 30 to 40 simpler choices with the fine list hidden behind them. | "fine control with groups, something like the stripe api, with search available" | firm | D212 |
| 1.8 | **A role belongs to the organisation** and is used at one or more venues. This replaces copying a role to another venue. | "yes" | firm | D212 |
| 1.9 | **Restro's admin role holds everything,** with no reason asked and no time limit. This replaces Fable's proposal of a timed visit with a reason. | "Restro admin is a general full permission superadmin role for setup and etc, idt if we need reason" | firm | D211, D212 |
| 1.10 | **Build it now, before the walk.** Asked whether to build before the walk, after it, or change something first. The yes covers rewriting the tests of the old rules, the two libraries, the short stop and the named losses, all listed with the question. | "do it now" | firm | D212 |
| 1.11 | **Each club decides what a shared tablet may do with nobody named.** Asked whether a role with only reservations should see Tonight and its bills, and whether a shared tablet in the DJ booth should see bills. The lead's way to build it: the tablet holds a role. | "that depends on each individual team, right now we are setting up just an instance" and "same" | firm | D212; the plan, §6 |

## 2. What the lead decided

Not Martin's words; reported to Martin with the plan.

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 2.1 | A passkey on a person's own phone, made with a manager's one-time code. This replaces the lead's first idea, the PIN on phones. | A four-digit code a server checks is too weak outside the club; a fingerprint is stronger and quicker. | firm | D212; the plan, §6 |
| 2.2 | Taking permissions out of a role asks the same as changing the people who have it. | Fable's finding 7: an office manager could empty the role of the owner's partner. | firm | D212; the plan, §5 |
| 2.3 | The site and the background worker stop for the few minutes of the conversion. | Fable's finding 2: the old version could bring back a right that was just taken away. | firm | D212; the plan, §7 |
| 2.4 | One conversion of everything, then area by area the checks move. | No real club works on it yet, so two systems side by side would cost more than they protect. | firm | the plan, §7 and §10, under D212 |
| 2.5 | Part of the menu only, a manager's PIN to approve one action, a refund limit. (A tablet with a list of its own was here too; 1.11 brought it in.) | None needs a rebuild later; each has its own questions first. | later | D212; the plan, §12 |

## 3. What the reviews changed

Fable's review of version 3 is `2026-12-23-permissions-plan-review.md`. All of its findings are in version 4. Its four suggestions to build less were weighed and not taken: seeing a PIN stays (D122 §7, Martin's own decision), the fine menu permissions stay (row 1.2), phones with passkeys stay as a step nothing else waits for, and the unedited Staff and Manager roles still become one for the organisation, moved to step 8, and only when they are equal.
