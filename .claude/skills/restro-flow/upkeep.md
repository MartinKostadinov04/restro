# Upkeep, release, outside questions, human-only steps

Work that isn't a feature but keeps the project moving.

## Start-of-session sweep
Every upkeep session opens with one read of the board (D188; `docs/agents/issue-tracker.md` → The board), before anything else:
1. **Ready, not started:** a `Ready` item with Owner `agent` or an area chat and no open branch or pull request is the next work; one with Owner `Martin` goes in the batch of his questions.
2. **Waiting, blockers closed:** for each `Waiting` item, read its `dependencies/blocked_by` **list** (never `issue_dependencies_summary`, which lags a write); when every blocker is closed, move it to `Ready`, swap `waiting` for `ready-for-agent` or `ready-for-human`, and rewrite Why open.
3. **Later, trigger happened:** for each `Later` item, check its Revisit when against what has merged or been decided since; when it has happened, move it to `Ready` or `Waiting` with a new Why open.
Also: an open issue missing from the board, or missing Status, Owner or Why open, is fixed in the same pass. Report the moves in one line each.

## Codebase health
`improve-codebase-architecture`, scoped to the hot spots in recent commits, one candidate per session. It runs when Martin asks, or when he accepts the lead's offer after a promotion to `main` (`ship.md` §4). The candidate Martin or the lead picks is grilled there, then built through `build.md` → Architecture (or `change.md` when small). The last scan is `docs/reviews/codebase-design-scan.md`; start from it before rescanning.

## Agent environment
- `retro` after work that went sideways, in that session.
- `writing-for-agents` whenever CLAUDE.md, `docs/agents/`, a skill or a ticket template is edited: one place per rule, prune what no longer changes behaviour. A flow file that disagrees with the skill it names is fixed here.
- A **vendored skill** (D106, D109) is a verbatim copy under the `references/` folder of the skill that uses it. Its Restro overrides file opens with a row that neutralises the vendored "Initial Response", and the copy keeps its `disable-model-invocation` flag. Install nothing from a vendored repository as a skill or plugin; the project settings (`.claude/settings.json` → `enabledPlugins`) keep such plugins switched off in Restro even when installed for the user (D146). The vendored set: frontend-design (`template-design`), review-animations and the pinned Vercel rules (`template-review`), break-ui (`restro-flow`), design-critique, accessibility-review and ux-copy (`screen-review`).
- Keep `docs/decisions.md` (`docs/agents/domain.md`) and the board (D188, `docs/agents/issue-tracker.md` → The board) current.
- `teach` when Martin wants to understand a concept over several sittings (RLS, the service day, fiscal rules); a one-off question is `decide.md` → Explain.

## Operations
Rehearsals and refreshes with no feature behind them, each a ticket on a cheap model: the purge rehearsal (T79), re-recording barsy fixtures (`pnpm barsy:record`, Martin's credentials), the dev seed, a backup restore drill, a dependency upgrade (one per ticket; read the migration guide in `node_modules` docs first; `pnpm audit`). Anything that touches a real POS or a remote database needs Martin's OK first.

## Incoming reports
Issues filed by someone other than Martin or the lead (a pilot venue, a tester) go through `triage`. The label vocabulary is in `docs/agents/triage-labels.md`. Tickets made by `to-tickets` are agent-ready already and skip it.

## Release (parked)
No deploys from an agent (CLAUDE.md). When the board opens a deploy (the production deploy, T45, #823): the freeze-window check (`scripts/freeze-window.mjs`, `docs/agents/lead.md`), a migration plan with Martin's OK, `wizard` for every secret or dashboard step, then `audit-behaviour.md` steps 3–5 against staging. An incident on staging or production: restore first (rollback, unpublish), then `bug.md`; reading remote logs needs Martin's OK.

## Outside question
The answer sits outside the repo.
- **Public documents** (barsy docs, a law, a provider's API): `research`, findings with citations as a deliverable in `docs/deliverables/` (D114). A plain set of legal rules (a law's or regulation's text) is researched by agents; a lawyer is asked only for interpretation (Martin 10-18). Official POS docs outrank everything else (CLAUDE.md, "Fact precedence").
- **A person** (Lukanet, the lawyer or accountant, a pilot owner): `to-questionnaire`. Martin sends it; the lead never does. The open questions per person are one ask issue each on the board (Owner names the person, D188); answers tick its checklist.
- The answers feed a grilling round, a D-number, or a ticket.

## Human-only step
Accounts, secrets, DNS, third-party dashboards, anything only Martin can operate (e.g. T25): `wizard`. Martin types the secrets himself; an agent never sees or enters them. A leaked secret is this flow too: rotate first, then purge.
