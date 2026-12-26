# Experiments and telemetry

For people tuning J-Bot. The defaults suit normal use.

## Presets

`JBOT_REVIEW_EXPERIMENT` selects one preset. Unset or empty means `context-pack`;
an unknown value means `off`. No preset changes which hunks get reviewed.

| Value              | Behavior                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `context-pack`     | **Default.** Give each review page the code around its changes, the definitions it uses, import-linked callers and related diffs up front. |
| `off`              | None of the behavior below.                                                                                                                |
| `diff-batches`     | Suggest batched reads of supporting diffs. Also part of `context-pack`.                                                                    |
| `adaptive`         | `diff-batches`, and reuse completed extra passes after documentation-only follow-ups.                                                      |
| `linked`           | Add import-linked source to some main-review reads. OpenCode only.                                                                         |
| `jev`              | Rank caller excerpts with TypeSafe's Jev. Needs `TYPESAFE_API_KEY`, and **sends code excerpts to TypeSafe**.                               |
| `state-evidence`   | `context-pack`, and give verification the source that follows JavaScript/TypeScript state changes.                                         |
| `state-proof`      | `state-evidence`, and require a cited trigger, producer, guard and effect to confirm consequential JavaScript/TypeScript findings.         |
| `verified-support` | `state-evidence`, and ask the verifier for cited supporting evidence, which is added to the comment.                                       |

Measured results, including what did not work:
[preset decision](audits/2026-09-19-experiment-presets.md) ·
[diff paging](audits/2026-09-20-budgeted-diff-pages.md) ·
[auxiliary timing](audits/2026-09-20-auxiliary-review-optimization.md) ·
[session reuse](audits/2026-09-20-auxiliary-session-reuse.md) ·
[adaptive reuse](audits/2026-09-20-adaptive-auxiliary-review.md) ·
[candidate verification](audits/2026-09-20-candidate-verification.md) ·
[auxiliary tuning](audits/2026-09-07-auxiliary-tuning.md) ·
[run data](audits/data/2026-09-19-evidence-runs.csv)

## Prompt variants

| Variable                     | Default | Effect                                                                                                              |
| ---------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `JBOT_EMBEDDED_FIRST_PROMPT` | `true`  | Tell the reviewer to start from the embedded diff, then explore.                                                    |
| `JBOT_CONTEXT_TRIM`          | `false` | Drop prior-thread hints from large prompts. Never drops the diff or guidelines.                                     |
| `JBOT_SHARED_PREFIX_PROMPT`  | `false` | Put the diff first and stagger session starts, so sessions on one model can share the provider's prefix cache.      |
| `JBOT_VERIFIER_SLIM_CONTEXT` | `false` | Give verification only the PR description, linked issues, changed files and diff. `context-pack` already does this. |
| `JBOT_REVIEWER_AGENT`        | off     | `1` replaces OpenCode's coding system prompt with a review one on agentic models.                                   |
| `JBOT_VERIFY_FORK`           | off     | `1` verifies in a fork of the main session when the review ran as one session.                                      |

## Comparing runs

To compare models by eye, use
[`review:compare`](../README.md#comparing-models). To compare settings, keep the
revision, model and everything else fixed:

```bash
export JBOT_RUN_STATS=1 JBOT_REVIEW_TELEMETRY=true
```

```bash
JBOT_REVIEW_EXPERIMENT=off npm run review:local -- --base origin/main
```

```bash
JBOT_REVIEW_EXPERIMENT=context-pack npm run review:local -- --base origin/main
```

Copy `.jbot-review/telemetry.jsonl` between runs. Repeated runs of one configuration
vary, so a single pair proves little.

| Command                                                                                         | Use                                                                                      |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `npm run performance:review -- a.jsonl b.jsonl`                                                 | Compare timing, coverage and tokens from telemetry files.                                |
| `npm run benchmark:review -- --manifest manifest.json --output <directory>`                     | Score recall and precision. See the [corpus contract](../plan/review-quality-corpus.md). |
| `npm run judge:findings -- --references refs.json --results results.json --judge-model <model>` | Score local findings against reference comments.                                         |
| `npm run replay:context-pack -- --runs runs.jsonl --repo /path/to/clone`                        | Score context packs offline.                                                             |
| `npm run evidence:baseline -- --trace "$JBOT_TRANSCRIPT_DIR"`                                   | Analyze what a run read.                                                                 |
| `node --env-file=.env --import tsx scripts/incremental-review-compare.ts`                       | Compare full and incremental reviews without posting.                                    |

`JBOT_TRANSCRIPT_DIR` saves OpenCode session transcripts. Its `evidence-trace.jsonl`
is **not sanitized**: it holds full prompts, source and tool calls.

## Telemetry

With `review-telemetry` on, each run writes to `.jbot-review/`, which is gitignored
here. Upload it as a workflow artifact to keep it.

| File                       | Contents                                                                                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `telemetry.jsonl`          | Models, settings, reviewer commit, coverage, timing, tokens, and what happened to each finding. Excludes keys, endpoints and raw model options. |
| `unverified-findings.json` | Candidates that were not confirmed. Also written with telemetry off.                                                                            |
| `refuted-findings.json`    | Candidates verification rejected, with its reason. Also written with telemetry off.                                                             |

When reading it:

- Token counts depend on the backend. OpenCode, Qoder and CommandCode report them;
  Vibe reports tokens but no cost; most other CLIs report nothing. CommandCode and
  DeepSeek Harness costs are estimates, and OpenCode Go models report $0.
- Parallel session times do not add up to wall time.
- Posted findings are not confirmed true positives.

## Verifier shadow

`JBOT_JEV_VERIFIER_SHADOW=true` asks TypeSafe to score whether each verification
prompt held enough evidence. It only logs, as `Jev verifier shadow`, and works with
any model or preset.

It **sends the full verification prompt, including source code, to TypeSafe**. Map
both values into the action step:

```yaml
env:
  TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
  JBOT_JEV_VERIFIER_SHADOW: ${{ vars.JBOT_JEV_VERIFIER_SHADOW }}
```

Count missing scores separately. Before routing on a score, check it against verdicts
on PRs you did not tune on; see TypeSafe's
[confidence guidance](https://docs.typesafe.ai/confidence).
