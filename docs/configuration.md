# Configuration

Inputs for the GitHub Action, the environment variables behind them, and how
models are chosen. [`action.yml`](../action.yml) is the complete contract.
Provider credentials are in [Providers](providers.md).

## Common inputs

| Input                     | Default               | Description                                                                                                                                        |
| ------------------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                   | `opencode` default    | `provider/model`, or a comma-separated [pool](#model-pools). Required for `openai-compatible`.                                                     |
| `github-token`            | `${{ github.token }}` | Reads the PR and posts the review.                                                                                                                 |
| `thread-resolution-token` | —                     | Resolves threads and minimizes finished reviews when `github-token` [cannot](review-behavior.md#thread-resolution).                                |
| `auto-approve`            | `false`               | Approve a clean, mergeable head. See [auto-approval](review-behavior.md#auto-approval).                                                            |
| `min-severity`            | `nit`                 | Lowest severity to post: `P0`, `P1`, `P2`, `P3` or `nit`.                                                                                          |
| `max-findings`            | `0`                   | Cap on posted findings; `0` means no limit.                                                                                                        |
| `include-prior-comments`  | `true`                | Give the reviewer the PR's existing comments. `false` also stops open threads from suppressing repeats, and turns off automatic thread resolution. |
| `dry-run`                 | `false`               | Log the review instead of posting it.                                                                                                              |
| `fail-on-error`           | `true`                | Fail the job when the review cannot complete. `false` downgrades that to a warning.                                                                |
| `pr-number`               | —                     | PR to review on `workflow_dispatch`.                                                                                                               |
| `sdk-engine`              | `opencode`            | `dsh` runs supported DeepSeek models on [DeepSeek Harness](providers.md#deepseek-harness). Read its security note first.                           |
| `opencode-proxy-url`      | —                     | HTTP(S) proxy for OpenCode. Ignored on fork PRs; skipped with a warning when unreachable. When in use, it forces the OpenCode engine.              |
| `provider`                | from `model`          | Deprecated. See [legacy `provider`](#legacy-provider).                                                                                             |

The old unified `api-key` input is no longer read. Use the provider's own input,
such as `opencode-api-key`.

## Coverage, cost and time

| Input                     | Default            | Description                                                                                                                                                                                                                       |
| ------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review-passes`           | `1`                | Total passes, 1–3. Extra passes add focused lenses that look for issues the main review missed.                                                                                                                                   |
| `enable-guideline-pass`   | `true`             | Check the diff against the repository's [written rules](guidelines.md).                                                                                                                                                           |
| `verify-findings`         | `true`             | Re-check findings in a separate session before posting.                                                                                                                                                                           |
| `dynamic-fanout`          | `true`             | Skip extra lenses, and on a first review the guideline pass, for small low-risk changes: at most 3 files and 60 added lines, with no sensitive path, dependency change or large deletion. Never skips the main review.            |
| `review-shards`           | `1`                | Initial file groups for the main review: `N`, or `0` for automatic. Large diffs are split into more pages whatever this is set to.                                                                                                |
| `max-concurrent-sessions` | `3`                | Simultaneous model sessions. `0` also means `3`. Keep it within your provider's limit.                                                                                                                                            |
| `time-budget-minutes`     | `30`               | Wall-clock target; `0` removes it. Part of it is held back for verification and posting.                                                                                                                                          |
| `model-options`           | provider-dependent | JSON options for the main model, such as `{"reasoningEffort":"high"}`. See [reasoning effort](#reasoning-effort).                                                                                                                 |
| `prompt-cache`            | `true`             | Ask OpenCode providers to cache shared prompt prefixes. Omitted for models and endpoints known not to support it.                                                                                                                 |
| `skip-unchanged`          | `true`             | Skip a push whose diff is identical to the last reviewed one, such as an "Update branch" merge. Comment-triggered, manual and `auto-approve` runs always review, as does a merge that changed a rule document.                    |
| `skip-doc-only`           | `false`            | Skip PRs that change only documentation or diagrams (`.md`, `.mdx`, `.markdown`, `.rst`, `.adoc`, `.txt`, `.pdf`, `.svg`, `.drawio`, `.dio`, `.excalidraw`, `.mmd`, `.puml`, `.plantuml`). Off because review rules live in docs. |
| `evidence-quotes`         | `true`             | Ask each finding to quote the line it flags, so a wrong line number can be corrected instead of losing the inline comment.                                                                                                        |
| `review-telemetry`        | `true`             | Write findings and token usage to `.jbot-review/telemetry.jsonl`. See [telemetry](experiments.md#telemetry).                                                                                                                      |

For the most thorough review on a provider tier that allows concurrency:

```yaml
review-passes: '3'
dynamic-fanout: 'false'
review-shards: '0'
max-concurrent-sessions: '6'
```

On free or throttled tiers, keep `review-shards: '1'` and lower the concurrency.

## Outputs

| Output            | Value                                                                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `findings-posted` | Findings and unverified concerns that no earlier J-Bot review listed, posted or, in a dry run, logged. Unset when the review is skipped or fails before posting.                                                                                             |
| `terminal-state`  | `completed`, also when the review was skipped or a supporting pass failed; `partial` when the main review was cut off or came back empty and its partial results were posted; or `failed`. A partial review fails the job unless `fail-on-error` is `false`. |

`completed` does not prove full coverage. Check the review's coverage notice or
[telemetry](experiments.md#telemetry).

## Choosing a model

A model is written `<provider>/<model id>`. Only the first slash splits, so
`kilo/zai/glm-5.2` and `nvidia/moonshotai/kimi-k2.6` are valid. An id with no
provider segment uses `opencode`. The [model catalog](../MODEL_CATALOG.md) lists
known ids.

To change models without editing the workflow, set the Actions variable
`JBOT_REVIEW_MODEL`:

```yaml
- uses: pgup-ai/jbot-review-action@v0
  with:
    model: ${{ vars.JBOT_REVIEW_MODEL || 'opencode/deepseek-v4.1-flash' }}
    opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
    github-token: ${{ secrets.GITHUB_TOKEN }}
```

### Model pools

A comma-separated `model` is a pool, and it may span providers:

```yaml
model: opencode/deepseek-v4.1-flash,openai/gpt-6-luna
```

- Each run picks one member from the PR's head SHA, so the choice is
  reproducible. Re-running the workflow moves to the next member.
- The main review and the auxiliary sessions (lenses, guideline pass,
  verification) pick independently. Order carries no meaning.
- Every member is validated and needs its credential before the review starts.
  A bad entry fails the run rather than being skipped.
- If a provider permanently rejects the chosen model, for example because
  credits ran out, an Action or App run retries with another member. A
  single-model setup and local review fail instead.

### Reasoning effort

`model-options` sets the main model's effort. An explicit value wins, within what
the model accepts. Otherwise the default is `low`, except:

| Model                                                                                                           | Default                                                               |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Muse Spark 1.3 Contributor on `opencode-go` or `commandcode`                                                    | `high` for the main review only                                       |
| `hy4-flash` and `hy4-flash-free` on `opencode-go`                                                               | `high` for the main review only                                       |
| Muse Ember 1.1, `openai/gpt-6.1-terra`, and Claude Haiku 5 or later on `anthropic`, `opencode` or `opencode-go` | `high`                                                                |
| Space Bunny                                                                                                     | `high`; on CommandCode, `medium` for diffs over 20 KB                 |
| GLM 5.3 and GLM 5.3 Flash                                                                                       | Always `high`, even when set explicitly; `low` for the guideline pass |
| DeepSeek V4 Flash and V4 Pro on `opencode` or `opencode-go`                                                     | Always `low`                                                          |
| `poolside`                                                                                                      | The provider's own default                                            |
| `openai-compatible`                                                                                             | Not sent                                                              |

DeepSeek V4.1 Flash accepts `low` or `high` on `vibe`, `opencode`, `opencode-go` and
`vercel`. In paired tests on `vibe`, `high` found more issues for about 10% more
main review time.

Verification runs at `low`, or one tier below a higher main effort. The guideline
pass runs at `low` or the nearest supported tier.

Backends differ in how they take it:

- **Claude models** on `anthropic`, `opencode` and `opencode-go` receive it as
  `effort`. An explicit `effort` option is sent unchanged, so an unsupported level
  fails at the provider.
- **CommandCode** maps it to the CLI's tiers for models J-Bot knows. Others, and MiMo
  v2.6, keep the CLI's default even when you set an effort.
- **Mistral Vibe** passes it as `--thinking`.
- **Devin** encodes effort in the model id, such as `devin/swe-2-high`.
- **Codex** takes it in brackets: `codex/gpt-6-astra[high]`.
- Other CLI backends ignore `model-options`.

### Legacy `provider`

Setting `provider` (`PROVIDER` for local review and the webhook app) pins it: a matching `provider/` prefix is stripped from the
model, and any other prefix is treated as part of the model id. It exists for old
configurations. New ones should qualify `model` and leave it unset.

`aux-model` and `aux-provider` were removed and are ignored with a warning.

## Environment variables

Local review and the webhook app read `MODEL` and the provider variables in
[Providers](providers.md). They also accept these names in place of inputs:

`JBOT_REVIEW_PASSES`, `JBOT_VERIFY_FINDINGS`, `JBOT_TIME_BUDGET_MINUTES`,
`JBOT_REVIEW_SHARDS`, `JBOT_DYNAMIC_FANOUT`, `JBOT_MODEL_OPTIONS`,
`JBOT_PROMPT_CACHE`, `JBOT_SKIP_DOC_ONLY`, `JBOT_MAX_CONCURRENT_SESSIONS`,
`JBOT_REVIEW_TELEMETRY`, `JBOT_EVIDENCE_QUOTES` and `JBOT_SDK_ENGINE`.
`JBOT_SKIP_UNCHANGED` applies to the webhook app only. `JBOT_LOCAL_BASE` (default base
ref) and `JBOT_LOCAL_REPORT=true` (write `.jbot-review/last-run.md`) apply to local
review only.

These have no input. In a workflow, set them in the action step's `env`:

| Variable                    | Default        | Effect                                                                                                                                                                                                                                    |
| --------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JBOT_RULES_ONLY_TESTS`     | `true`         | New test files get only the guideline pass and are listed in the review. Applies only when that pass runs as its own session (not with `JBOT_GUIDELINE_SWEEP`). Does not apply when `auto-approve` is on, or when the PR adds only tests. |
| `JBOT_GUIDELINE_SWEEP`      | `false`        | Check guidelines as a follow-up in the main review session instead of a separate one (OpenCode, DeepSeek Harness and CommandCode).                                                                                                        |
| `JBOT_GUIDELINE_RANK`       | ranked         | `legacy` restores the earlier per-file guideline budget.                                                                                                                                                                                  |
| `JBOT_GUIDELINE_WIDEN`      | `auto`         | `full` gives the main review full guideline text when the guideline pass is skipped, instead of an excerpt.                                                                                                                               |
| `JBOT_VERIFY_OVERLAP_GRACE` | `false`        | Verify main findings as soon as the main review returns; later findings get another batch.                                                                                                                                                |
| `JBOT_VERIFY_AUX_READY`     | `false`        | With the setting above, start a second verifier once the auxiliary passes finish.                                                                                                                                                         |
| `JBOT_SHARD_CACHE_DIR`      | runner temp    | Where the Action keeps completed review pages for reuse. Empty disables it. Must be outside the checkout.                                                                                                                                 |
| `JBOT_REVIEW_EXPERIMENT`    | `context-pack` | [Experiment preset](experiments.md#presets).                                                                                                                                                                                              |

Backend-specific variables are in [Providers](providers.md), gateway variables in
[Gateways](gateways.md), and prompt experiments in
[Experiments](experiments.md#prompt-variants). Booleans accept only `true` or
`false`; anything else, including an unset repository variable, keeps the default.
