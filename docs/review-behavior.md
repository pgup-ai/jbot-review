# Review behavior

What J-Bot reviews, what it posts, and when it approves. Inputs named here are
described in [Configuration](configuration.md).

## What gets reviewed

A full review covers the complete `base...head` diff. Large diffs are split into
pages that together contain every hunk. Lockfiles, minified and generated files,
and `dist/`, `vendor/` and `node_modules/` are left out.

Each run can use several sessions:

| Session           | Job                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| Main review       | Review all changed behavior.                                                                        |
| Interactions lens | Cross-file contracts: arguments, schemas, configuration. Needs `review-passes: 2` or more.          |
| Integrity lens    | Trust boundaries, durable data, concurrency. Needs `review-passes: 3`.                              |
| Frontend lens     | Rendering, client state, user actions. Added when UI files change and `review-passes` is 2 or more. |
| Guideline pass    | Violations of the repository's [written rules](guidelines.md).                                      |
| Verification      | Confirm or refute each candidate finding. Never looks for new ones.                                 |
| Addressed check   | Decide whether earlier findings were fixed.                                                         |
| Changes since     | Summarize what changed since the last review.                                                       |

The reviewer also gets short built-in checklists chosen by the files changed:
core review always, plus API contracts, backend data, frontend, external
integrations and infrastructure. They focus attention without limiting scope.

Claims about how a library behaves internally must be backed by its types or source in
the checkout. Otherwise they are listed under **Unverified concerns**.

## Follow-up reviews

After a push, J-Bot may review only the affected files instead of the whole PR.
Each selected file still gets its complete PR patch, and the review says it was
incremental.

This applies to small edits to existing JavaScript or TypeScript files (plus prose
and dotenv files) when an earlier review finished with matching settings. J-Bot
follows imports and symbol references to find affected files. Base-branch merges,
rebases and amends can qualify too.

It falls back to a full review when it cannot be confident, including when:

- there is no completed earlier review, or the model, settings or rules changed
- exports change, or files outside the PR may be affected
- the change is broad, or touches security, data, API, infrastructure or tooling
  paths
- the reviewer has no repository tools
- you ask for a review with `/jbot`, or set `skip-unchanged: false`

Impact detection is conservative but cannot see every runtime relationship. Comment
`/jbot` for a full review before a final approval. See the
[comparison results](audits/incremental-followup-review.md).

On a full follow-up, the guideline pass may check only the files edited since it
last completed. The review states when it did.

## Findings

Severities are `P0`, `P1`, `P2`, `P3` and `nit`. If your guidelines define
`P0`–`P3`, J-Bot uses [those definitions](guidelines.md#how-they-are-used) for every finding.

### Verification

With `verify-findings` on, a separate session checks each candidate before it is
posted. It skips those `min-severity` would hide, unless verification could raise them:

- **Refuted** findings are dropped, except a P0 or P1: it is listed with the
  uncertain ones, with the verifier's reason, because a wrong refutation would hide a
  serious bug. When the next review checks it again, a second refutation drops it,
  unless that review raised it as a P0 or P1 again.
- **Confirmed** findings are posted. Verification can raise a confirmed P2 bug,
  security or performance finding, or a P3 bug or security finding, to P0 or P1.
  The comment then says why.
- **Uncertain** candidates appear under **Unverified concerns** in the review body,
  never as comments. They are left out of severity counts and prevent approval.
  The body lists up to 10; the rest are in the run logs and, when written,
  [`unverified-findings.json`](experiments.md#telemetry). The next review that
  actually runs (not one skipped for an unchanged diff) checks each listed one again,
  once, if its file's patch has not changed.

### Where findings appear

- **Inline**, on lines the PR added.
- **On the file**, when no added line can carry the finding.
- **In the review body**, when the finding is on code the PR only moved or shows as
  context, is outside the diff, or could not be confirmed as posted inline. On a PR
  into a non-default branch, so are findings on lines the PR did not add.

Confirmed findings that cite the same rule with nearly the same title share one
comment that lists every location.

### Repeats

J-Bot does not repeat a finding that an open thread already covers:

- A P0, P1 or security finding is hidden only by a thread at the same place that is
  rated at least as high or is itself a security thread.
- A thread this run resolves as fixed does not hide a new finding there.
- A resolved thread does not hide a finding either, so regressions are reported.
  The exception is a thread the PR author or a maintainer declined: a matching
  P2-or-lower, non-security finding stays hidden until those lines change.

### Other filters

- Non-security findings on design notes and plans (`*-design-note.md`, `*-plan.md`,
  `docs/**/plans/**`) are dropped.
- Low-confidence P0–P2 findings do not block unless verification confirms them, and it then
  sets their severity.
- Findings that cite only `TS-6` test-convention rules are rated `nit`, unless they
  concern what a test covers or could miss.

## What gets posted

The first completed review of a PR is posted, even when clean, unless `dry-run` is on or
the PR was skipped. Later runs post only when they have
something new, so a clean re-run is usually silent.

The review body gives an advisory verdict:

| Verdict                                | When                                                     |
| -------------------------------------- | -------------------------------------------------------- |
| `Needs changes before approval`        | Any P0, P1 or P2 finding                                 |
| `Review incomplete`                    | No blocking finding, but a session did not finish        |
| `Unverified concerns remain`           | No blocking finding, but some candidates are unconfirmed |
| `Mergeable with non-blocking comments` | Only P3 or nit findings                                  |
| `Good to go from jbot-review`          | No new findings                                          |

J-Bot never requests changes and never dismisses a review, so findings alone do not
block a merge.

A 🚀 reaction on the PR means a completed review found nothing new and every earlier
finding thread is resolved. It is removed when a new review starts. It needs the
`issues: write` permission.

### Thread resolution

When an earlier finding is fixed, J-Bot replies and resolves its thread. A comment that
lists several locations is not resolved automatically; resolve it yourself once all are
fixed. When every thread in a review is resolved, that review is collapsed and minimized.

Some `GITHUB_TOKEN`s cannot do this and log
`Resource not accessible by integration`. Store a PAT or GitHub App token that can
manage PR reviews as a secret and pass it:

```yaml
thread-resolution-token: ${{ secrets.JBOT_REVIEW_THREAD_RESOLUTION_TOKEN }}
```

## Auto-approval

With `auto-approve: true`, J-Bot approves the exact commit it reviewed when:

- the run is complete, with no findings and no unverified concerns, including any
  that `min-severity` or `max-findings` would hide
- every earlier J-Bot thread is resolved
- the PR is open, not a draft, and GitHub reports it mergeable

CI and other merge requirements stay with GitHub.

> **Require approval of the most recent reviewable push** in your branch
> protection. Otherwise an old approval can cover new commits. That rule does not
> withdraw an approval if a later run on the same commit finds something; add
> another safeguard if you need that to block merging.

## When a review does not finish

- **An extra session fails:** the review still posts and names what did not run. It
  cannot approve or add the 🚀.
- **The main review runs out of time:** its findings so far are posted with a list
  of the files and hunks it did not finish, and `terminal-state` is `partial`.
- **The main review fails any other way:** the run fails and nothing is posted.

Time and concurrency are shared between sessions, with part of `time-budget-minutes`
held back for verification. The addressed check and the changes summary are skipped
if they have not finished by the end of the main review; threads then stay open
until a later run.
