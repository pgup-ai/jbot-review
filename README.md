<p align="center">
  <img src="docs/assets/social-preview.png" alt="J-Bot Review" />
</p>

# J-Bot Code Review

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/pgup-ai/jbot-review)

J-Bot reviews pull requests on your own GitHub Actions runner, using the model you
choose. It explores the repository, checks its own findings, and posts them as inline
comments. You can run the same review locally before you push.

## Quick start

1. **Add a secret.** Under Settings → Secrets and variables → Actions, add
   `OPENCODE_API_KEY` with your [OpenCode](https://opencode.ai) key. To use another
   provider, see [Provider configuration](#provider-configuration-in-repo).

2. **Add `.github/workflows/jbot-review.yml`:**

   ```yaml
   name: J-Bot Code Review
   on:
     pull_request:
       types: [opened, reopened, ready_for_review, synchronize, closed]

   concurrency:
     group: jbot-review-${{ github.event.pull_request.number }}
     cancel-in-progress: true

   permissions:
     contents: read
     packages: read
     pull-requests: write
     issues: write # optional: the 🚀 reaction
     checks: read

   jobs:
     review:
       if: github.event.action != 'closed' && github.event.pull_request.draft == false
       runs-on: ubuntu-latest
       steps:
         - uses: actions/checkout@v7
           with:
             fetch-depth: 0
         - uses: pgup-ai/jbot-review-action@v0
           with:
             opencode-api-key: ${{ secrets.OPENCODE_API_KEY }}
             github-token: ${{ secrets.GITHUB_TOKEN }}
   ```

   The `closed` trigger cancels a running review when the PR is merged or closed. If you set
   `concurrency` on the job instead, add a separate job for `closed` in the same group.

3. **Open a non-draft PR.** J-Bot reviews it, and again after each push.

To teach it your team's rules, add an `AGENTS.md` or `REVIEW.md`. See
[Project guidelines](docs/guidelines.md).

## How it works

1. J-Bot loads your repository's guidelines and the PR diff.
2. The main review covers the whole diff. Other sessions can check your written rules
   and look for specific kinds of bugs.
3. A separate session tries to confirm or refute each finding. Refuted ones are
   dropped, and unconfirmed ones are listed apart.
4. J-Bot posts what is new, and resolves earlier threads you have fixed.

After a small push it may review only the affected files. Findings never block a merge
by themselves, but a review that cannot finish fails its job, which blocks the merge if
you made it a required check (see [`fail-on-error`](docs/configuration.md)).
J-Bot approves only if you turn on `auto-approve`. See
[Review behavior](docs/review-behavior.md).

### One-off reviews

With the
[full workflow example](https://github.com/pgup-ai/jbot-review-action/blob/main/examples/jbot-review.yml),
repository owners, members and collaborators can comment on a PR to run a full review,
optionally with a different model:

```text
/jbot --model=devin/glm-5.2 --auto-approve
```

See the
[action's documentation](https://github.com/pgup-ai/jbot-review-action#one-off-reviews-jbot).

## Common inputs

| Input                 | Default                        | Description                                                                              |
| --------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| `model`               | `opencode/deepseek-v4.1-flash` | `provider/model`, or a comma-separated pool to rotate through                            |
| `min-severity`        | `nit`                          | Lowest severity to post: `P0`, `P1`, `P2`, `P3` or `nit`                                 |
| `auto-approve`        | `false`                        | Approve clean PRs. Read the [requirements](docs/review-behavior.md#auto-approval) first. |
| `review-passes`       | `1`                            | Up to `3`. More passes find more, and cost more.                                         |
| `time-budget-minutes` | `30`                           | Target for the whole run                                                                 |
| `fail-on-error`       | `true`                         | Fail the job when a review cannot complete                                               |
| `dry-run`             | `false`                        | Log the review instead of posting it                                                     |

All inputs, outputs and environment variables are in
[Configuration](docs/configuration.md).

## Provider configuration (in-repo)

Set `model` to `<provider>/<model id>` and pass that provider's credential:

```yaml
with:
  model: anthropic/claude-sonnet-4-6
  anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
  github-token: ${{ secrets.GITHUB_TOKEN }}
```

- **Model APIs:** OpenCode Zen and Go, DeepSeek, OpenAI, Anthropic, Google, OpenRouter,
  NVIDIA, Z.AI, Kimi, xAI, Fireworks, Mistral, Xiaomi MiMo, Vercel AI Gateway, TokenRouter,
  Poolside, and any OpenAI-compatible endpoint
- **Coding agents and subscriptions:** Codex, Cline, Grok Build, Cursor, Qoder, Devin,
  CommandCode, Kilo, DimAgent and Mistral Vibe

[Providers](docs/providers.md) lists each one's credential and default model. The
[model catalog](MODEL_CATALOG.md) lists model ids.

## Images

| Action                                   | Image tag         | Includes                   |
| ---------------------------------------- | ----------------- | -------------------------- |
| `pgup-ai/jbot-review-action@v0`          | `latest`          | Every backend              |
| `pgup-ai/jbot-review-action/opencode@v0` | `latest-opencode` | OpenCode, DeepSeek Harness |
| `pgup-ai/jbot-review-action/slim@v0`     | `latest-slim`     | OpenCode, Mistral Vibe     |

The smaller images pull faster. A model the image cannot run fails before the review
starts. Slim also supports Poolside and the [ACP gateway](docs/gateways.md#acp-gateway).

`v0` and the `latest` tags move. To pin a version, use
`ghcr.io/pgup-ai/jbot-review:<commit-sha>`, with `-slim` or `-opencode` for those
variants. Images are Linux amd64 only.

## Local review

Review your branch before pushing. Nothing is posted and no GitHub token is needed. You
need Git, Node.js 22.19 or newer, and a provider key.

In a checkout of this repository:

```bash
npm ci
```

Put your provider settings in `.env`:

```dotenv
MODEL=opencode/deepseek-v4.1-flash
OPENCODE_API_KEY=your-api-key
```

Then review the current branch:

```bash
npm run review:local
```

Or another checkout on your machine:

```bash
npm run review:local -- --workspace /path/to/repo --base origin/main
```

- It compares your working tree with the merge-base of `origin/HEAD`, or of
  `origin/main` if that is not set. Uncommitted changes are included; untracked files
  are listed but not reviewed. Through the [ACP gateway](docs/gateways.md#client) with a
  repository and ref set, only committed changes are reviewed.
- `--base <ref>` or `JBOT_LOCAL_BASE` changes the base. Nothing is fetched for you.
- `--preview` shows the plan without calling a model.
- `JBOT_LOCAL_REPORT=true` also writes `.jbot-review/last-run.md`.
- `.env` and output files belong to the directory you run from, not to `--workspace`.
- Settings use the [environment variables](docs/configuration.md#environment-variables).
  `JBOT_REVIEW_SHARDS` defaults to `0` (automatic) here.

### Comparing models

```bash
npm run review:compare -- --models opencode/grok-code,zai-coding-plan/glm-5.2
```

Each model reviews the same diff in turn, and a table shows time, findings and
severities. It takes `--workspace` and `--base` too. It does not judge which findings
are right.

## Security

- **Your code goes to the provider you choose.** J-Bot runs on your runner, but the diff
  and the files it reads are sent to that model.
- **PR text can try to manipulate the reviewer.** The default backend has no edit or
  web tools and leaves provider keys out of its shell environment, but the shell is not a
  security boundary and can read files on the machine, such as a local `.env`.
- **Some backends are for trusted PRs only:** `cline`, `cline-pass`, `codex`,
  `cursor`, `kilo`, `vibe`, and `sdk-engine: dsh`. See [what each backend can access](docs/providers.md#security).
- **PRs from forks get no secrets** by default, so J-Bot cannot review them with your
  key. See
  [GitHub's documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request).

## Documentation

- [Configuration](docs/configuration.md): inputs, outputs, models, environment variables
- [Providers](docs/providers.md): credentials, backend notes, security
- [Review behavior](docs/review-behavior.md): scope, findings, posting, approval
- [Project guidelines](docs/guidelines.md): rule files, routing, deterministic checks
- [Experiments and telemetry](docs/experiments.md): presets, comparisons, run data
- [Gateways](docs/gateways.md): watch reviews live, or run them on another machine
- [Self-hosted worker](deploy/README.md)
- [Development](docs/development.md) and [AGENTS.md](AGENTS.md)
