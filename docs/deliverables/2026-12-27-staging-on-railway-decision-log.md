# Decision log: staging on Railway

Made by: the Railway planning chat (Opus), from 2026-12-27, from Martin's answers in that chat. Draft: the grilling is still open, and nothing here binds until the decision file it leads to is merged.

Statuses: firm, later, on request, out, open. "This plan's decision" is the decision file still to be numbered; the numbers replace those words before this log is merged.

## 1. What Martin decided

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 1.1 | Staging gets a parallel branch, `staging-railway`. | "I want a parallel branch to staging called staging-railway". Created on 2026-12-27 from `staging` at 0dcb4351. | firm | this plan's decision |
| 1.2 | Staging uses Railway's own free addresses; no domain is bought for it. | "i will use the free ones in railway" (answering the point about addresses). | firm | this plan's decision |
| 1.3 | No printed QR code has to keep working. | "we dont have anything printend" | firm | this plan's decision |
| 1.4 | Signing in, pairing tablets and switching notifications on again after the move is accepted. | "we are still testing and building no problem" | firm | this plan's decision |
| 1.5 | Railway's data terms (Amsterdam location, processing mainly in the United States by contract) are accepted for staging only. Production is judged again. | "its staging its fine, we can move later" | firm | this plan's decision |
| 1.6 | Railway starts on the free trial ($5 once, up to 30 days). When it runs out, staging moves to the $5-a-month plan, with a spending limit set. | "Yes, then pay". The free plan after the trial allows three services and Restro runs four. | firm | this plan's decision |
| 1.7 | Staging on Railway starts with an empty database and the demo club; nothing is copied from the old staging. | Martin asked: "you dont copy the data you establish the connection to the pos dont you?" Read as a yes to starting clean; put back to them to correct. | open | this plan's decision |

## 2. Settled by the planning chat (technical)

| # | Decision | Why | Status | Recorded in |
|---|---|---|---|---|
| 2.1 | Files keep their present order: each organisation's originals under its own folder, each menu's published files under its menu and venue. | Martin: "i thought we have organised the file storage for each client and each service in the according way?" They are right. Only the place changes: one disk shared by web and worker cannot exist on Railway. The switch to online storage is already built (`ASSET_STORE`, `PUBLISH_STORE`). | firm | this plan's decision |
| 2.2 | Work keeps landing on `staging`. `staging` is merged into `staging-railway` regularly, only Railway changes land there directly, and one pull request brings them back at the end. | A second branch that others build on would drift (D179). | open | this plan's decision |

## 3. Still to ask

Whether the move of the database on Coolify is cancelled; how production follows.
