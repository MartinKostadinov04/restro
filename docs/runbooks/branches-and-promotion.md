# Runbook: the branch rules and the promotion to production

Martin's clicks for D179: `staging` becomes the branch everything lands on, and `main` (production)
moves only when you merge a promotion. About 15 minutes, once. The promotion itself (§5) is the
routine you repeat after each acceptance walk.

**Order matters:** do §1–§4 only after the lead says the CI pull request is merged into `staging`
(it makes CI report one result, `checks`, on every pull request; before that, the rule in §3 would
block every docs-only pull request forever).

## 0. Ground rules

- Nothing here touches the database, Coolify's containers or any secret.
- If a screen does not match these steps, stop and send the lead a screenshot rather than guess.

## 1. Make `staging` the default branch

GitHub → the repository → **Settings** → **General** → **Default branch** → the ⇄ button →
pick **`staging`** → **Update** → confirm.

What it changes: a new pull request targets `staging` unless someone picks another base, and the
repository's front page shows `staging`. Nothing is moved or deleted.

## 2. Allow only the merge methods the lines use

Same page, **Pull Requests** section: leave **Allow merge commits** and **Allow squash merging**
ticked, untick **Allow rebase merging**. A rebase merge of `staging` into `main` would copy every
commit under a new id and split the two lines apart.

## 3. The rule for `staging`

**Settings** → **Rules** → **Rulesets** → **New ruleset** → **New branch ruleset**.

- **Ruleset name:** `staging`. **Enforcement status:** **Active**. **Bypass list:** leave empty.
- **Target branches** → **Add target** → **Include by pattern** → `staging`.
- Tick **Restrict deletions** and **Block force pushes**.
- Tick **Require a pull request before merging**. Required approvals: **0** (the lead's review is
  in the pull request; GitHub cannot count it while the lead uses your account). Allowed merge
  methods: **Merge** and **Squash**.
- Tick **Require status checks to pass** → **Add checks** → type `Lint, types` and pick
  **Lint, types, import rules, secrets, tests, build, e2e** (source: GitHub Actions). Leave
  "Require branches to be up to date" unticked.
- **Create**.

## 4. The rule for `main`

**New ruleset** → **New branch ruleset** again, the same as §3 with three differences:

- **Ruleset name:** `main (production)`; target pattern **`main`**.
- Allowed merge methods: **Merge** only. A promotion keeps every commit `staging` had.
- Everything else as §3: deletions restricted, force pushes blocked, a pull request and the
  `checks` result required, bypass list empty.

What this cannot do yet: a rule naming you would also let the lead through, because the lead works
through your GitHub account. "Only Martin merges into `main`" stands on the lead's instructions
until the lead has an account of its own (D179, left open; yours to decide).

## 5. Coolify builds from `staging`

Coolify → the Restro project → the `staging` environment → the application → **Configuration** →
**General** → **Git Branch**. It should read **`staging`** (`staging-coolify.md` §4). If it reads
`main`, change it to `staging`, save, and tell the lead which it was: D172 said `main`, the
runbook said `staging`, and D179 settles it as `staging`.

## 6. Promoting `staging` to production (after each acceptance walk)

1. The lead opens a pull request from `staging` into `main` with the summary of what it carries:
   what changed since the last promotion, what you walked, the database changes in it.
2. Not Thursday–Sunday 18:00–08:00 Sofia time: the freeze check fails the pull request in that
   window unless it carries the label `freeze-override`, which only a fix you approve gets.
3. Optional: run `/code-review ultra <number>` on it (a billed cloud review only you can start).
4. When `checks` is green, press **Create a merge commit** (the only method §4 allows). That is the
   promotion. Production itself does not exist yet (D172), so for now it moves the line and
   deploys nothing.

A fix needed in production goes into `staging` first; the lead then opens a second pull request
into `main` carrying the same commit, and you merge it the same way. GitHub will then show `main`
as some commits "ahead" of `staging`: those are the merge commits, not changes, and harmless.
