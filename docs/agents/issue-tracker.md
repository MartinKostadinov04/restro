# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `gh` CLI for all operations.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Restro conventions

- **Specs** carry the label `spec`; **tickets** end with the `## Restro` block from `.claude/skills/restro-flow/ship.md`. Create a missing label with `gh label create` before first use.
- **gh is 2.88** on this PC: no `--parent` or `--add-sub-issue`; use the `gh api` forms for sub-issues and blocking links.
- **Decisions are not issues:** they stay D-numbers (`docs/agents/domain.md`).
- **A task is an issue from the moment it exists** (Martin 10-17): label `task` until it carries the Restro block, then `ready-for-agent`; `research` and `upkeep` mark the kind where it helps. Every open issue is on the board with Status, Owner and Why open (D188, **The board** below); `docs/open-items.md` is only a pointer to it, and `docs/tracker.md` is frozen history (search an old T or Q number there; never add one).
- Issue text names concepts in `GLOSSARY.md` terms and is plain enough for Martin to follow.

## The board

The one register of open items (D188): https://github.com/users/MartinKostadinov04/projects/1, project number `1`, owner `MartinKostadinov04`. Read it once per session, write in batches, never poll: the 5000-an-hour API limit is shared by every agent on this PC.

- **Fields:** `Status` (`Doing`, `Ready`, `Waiting`, `Later`), `Owner` (`Martin`, an area chat: `menu`, `ordering`, `payments`, `reservations`, `song requests`, `upkeep`; `agent`, `lawyer`, `accountant`, `Lukanet`, `Mistral`, `myPOS`, `pilot owner`), `Why open` (one sentence), `Revisit when` (`Later` only). D188 says what each status requires: `Waiting` needs a native blocked-by link (or an ask already sent to an outside party); Martin's own decision is `Ready` with Owner `Martin`; `Later` needs its trigger.
- **Read:** `gh project item-list 1 --owner MartinKostadinov04 --format json --limit 300` (one call; fields come back by name).
- **Add an issue:** `gh project item-add 1 --owner MartinKostadinov04 --url <issue url>`, then set its fields in the same step.
- **Set a field:** `gh project item-edit --project-id <project id> --id <item id> --field-id <field id>` with `--single-select-option-id <option id>` or `--text "<text>"`; the ids come from `gh project field-list 1 --owner MartinKostadinov04 --format json` and `gh project view 1 --owner MartinKostadinov04 --format json`. Many edits at once go as one GraphQL mutation with aliases.
- **What blocks an item:** `gh api repos/MartinKostadinov04/restro/issues/<n>/dependencies/blocked_by --jq '.[] | {number, state}'`. Read this list, never `issue_dependencies_summary`: the summary lags a few seconds behind a write and calls a blocked item free. Only issues can be blockers; a pull request that blocks is named in the body.
- **An ask to an outside party** is one issue with every Q-number it covers in its body (D188), labelled `task` and `question`.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(`/triage` reads this flag.)_ GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub also reports `issue_dependencies_summary.blocked_by` (open blockers only), but it lags a few seconds behind a write: read the `dependencies/blocked_by` list instead (**The board** above). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (an open issue in its `dependencies/blocked_by` list, or in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
