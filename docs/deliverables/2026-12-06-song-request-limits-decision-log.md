# Song request limits - what Martin decided

The one thing T81 left open (#879): whether a venue needs limits on how often one guest may ask, and
if so what they are and who sets them. Run on 2026-12-06 as a Decide flow, three rounds. The
venue-wide side was settled in the grilling of 11-22 (D168: the DJ's door, no intake cap) and was not
reopened. The queue's own order came up inside it and was settled in the same run.

**Status vocabulary** (the guard's): `firm` - `later` - `on request` - `out` - `open`.

| Row | The question | What Martin decided | Status | Recorded |
| --- | --- | --- | --- | --- |
| 2.1 | Should one guest have a limit on how many **paid** requests they may have waiting? | No limit. "correct", to the recommendation. The price is the brake, a song more guests asked for comes first anyway, and the DJ refuses with one tap. | firm | D193 |
| 2.2 | Should one guest have a limit on how many **free** requests they may have waiting? | Yes, and the number is a venue setting rather than the lead's: "a setting with 1 by default". | firm | D193; the eleventh setting of D171 |
| 2.3 | Should asking for a song another guest has already asked for count against that limit? | Overtaken by the answer below: there is no separate gesture to count. Martin struck the word "support" and restated the rule as one kind of ask, where more guests asking moves a song up - "that is not bidding bur rather interest priority". | firm | D193 (one kind of ask); GLOSSARY (#944); the venue's Log (#945) |
| 2.3a | Is the queue ordered by the **number** of guests who asked, or by the **cumulative amount** paid? | The amount: "No, money amount", answered with the one case where the two differ in front of them - two guests at 10 lv against one guest at 20 lv after a mid-service-day price change, where the amount ties them and the earlier ask wins only on time. The lead had recommended the count, because a raised price can then put a later single guest in front of an earlier pair. Not bidding either way: a guest cannot pay anything but the venue's one price. | firm | D193, amending D162 and D166; the code change is #946 |
| 2.3b | Does that reach the **free** list too, where nothing has been paid? | No: "yes" to a free song moving up when more guests ask for it. Read literally, row 2.3a would order the free list by an amount that is nothing for every request on it, so the count stays there. Raised by the lead after writing 2.3a down, because the first draft of D193 recorded strict ask order for the free list as a consequence of "same amount activates timestamp priority". | firm | D193; the code keeps D166's key for the free block (#946) |
| 2.4 | Should a **free** request expire on the venue's release time, as a paid one does, so the guest's slot frees itself? | Yes. The question that came with it - "do you identify each user to keep their clock?" - is answered by D165's cookie: per phone browser and per venue, and a cleared cookie is a new guest. | firm | D193 |
| 2.5 | Does the limit count only requests still **waiting**, or also one already with the DJ? | "i think that is alr setteled through other answers and grillings". No decision states it, and none could - there was no limit before this grilling - but the line is drawn twice already, so the limit follows it: only what is still waiting counts. | firm | D193, following D163 (taking a request back) and D166 (reordering) |

## What the lead settled, reported rather than asked

- **The network limiter is not an abuse limit and never was.** One cap exists in the code today: 60 write
  actions per network over ten minutes, then that network is refused for a quarter of an hour. On a
  venue's wi-fi a network is the whole room, and a 180-request service day averages about five asks per
  ten minutes, so it does not bite on ordinary use - it bites on a burst, and then it refuses everybody.
  Tuning the lead owns, in its own ticket, and flagged so nobody reads it as a per-guest limit.
- **The limit's own wording** belongs to the screen plan (D123) and the design area, not here.

## Where this leaves #879

Nothing is open. Every row is written into D193, with two tickets behind it: #946 for the queue's order
in the code, and #949 for the setting, the cap and the free request's expiry. The network limiter's
numbers are the lead's, in a ticket of their own.
