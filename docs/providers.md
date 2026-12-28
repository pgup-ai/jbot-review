# Providers

Each provider in your [`model`](configuration.md#choosing-a-model) needs its own
credential. Pass the Action input from a repository secret; local review and the
webhook app read the environment variable. Unused key inputs are ignored.

> **Reviewing untrusted PRs?** Read [Security](#security) before choosing a backend.

## Model providers

These run on the OpenCode server, except `poolside`, which J-Bot calls directly.

| Provider                | Default model                                                     | Action input                | Environment variable             |
| ----------------------- | ----------------------------------------------------------------- | --------------------------- | -------------------------------- |
| `opencode`              | `opencode/deepseek-v4.1-flash`                                    | `opencode-api-key`          | `OPENCODE_API_KEY`               |
| `opencode-go`           | `opencode-go/deepseek-v4.1-flash`                                 | `opencode-api-key`          | `OPENCODE_API_KEY`               |
| `deepseek`              | `deepseek/deepseek-flash`                                         | `deepseek-api-key`          | `DEEPSEEK_API_KEY`               |
| `openai`                | `openai/gpt-6-luna`                                               | `openai-api-key`            | `OPENAI_API_KEY`                 |
| `openai-compatible`     | none; `model` is required                                         | `openai-compatible-api-key` | `JBOT_OPENAI_COMPATIBLE_API_KEY` |
| `anthropic`             | `anthropic/claude-sonnet-4-6`                                     | `anthropic-api-key`         | `ANTHROPIC_API_KEY`              |
| `google`                | `google/gemini-3.8-flash`                                         | `gemini-api-key`            | `GEMINI_API_KEY`                 |
| `openrouter`            | `openrouter/openai/gpt-4o-mini`                                   | `openrouter-api-key`        | `OPENROUTER_API_KEY`             |
| `nvidia`                | `nvidia/nvidia/nemotron-3-ultra-550b-a55b`                        | `nvidia-api-key`            | `NVIDIA_API_KEY`                 |
| `zai-coding-plan`       | `zai-coding-plan/glm-5.3`                                         | `zai-api-key`               | `ZAI_API_KEY`                    |
| `kimi-code-plan-global` | `kimi-code-plan-global/k3.2-flash`                                | `kimi-api-key`              | `KIMI_API_KEY`                   |
| `kimi-code-plan-cn`     | `kimi-code-plan-cn/k3.2-flash`                                    | `kimi-api-key`              | `KIMI_API_KEY`                   |
| `xai`                   | `xai/grok-4.3`                                                    | `xai-api-key`               | `XAI_API_KEY`                    |
| `fireworks-ai`          | `fireworks-ai/accounts/fireworks/models/deepseek-v4p1-flash-1214` | `fireworks-api-key`         | `FIREWORKS_API_KEY`              |
| `mistral`               | `mistral/mistral-large-4`                                         | `mistral-api-key`           | `MISTRAL_API_KEY`                |
| `xiaomi-token-plan-sgp` | `xiaomi-token-plan-sgp/mimo-v2.6-pro`                             | `mimo-api-key`              | `MIMO_API_KEY`                   |
| `vercel`                | `vercel/deepseek/deepseek-v4.1-flash`                             | `ai-gateway-api-key`        | `AI_GATEWAY_API_KEY`             |
| `tokenrouter`           | `tokenrouter/z-ai/glm-5.3-free`                                   | `tokenrouter-api-key`       | `TOKENROUTER_API_KEY`            |
| `poolside`              | `poolside/laguna-s-2.1`                                           | `poolside-api-key`          | `POOLSIDE_API_KEY`               |

- **Kimi:** use `-global` for keys from kimi.ai and `-cn` for keys from kimi.com.
- **Vercel AI Gateway:** model ids are `vercel/<vendor>/<model>`. To spend only
  [Token Pass](https://vercel.com/docs/ai-gateway/token-pass) credit, create the key with
  `vercel ai-gateway api-keys create --name jbot-review --token-pass`. A standard key
  switches to paid credits, and to other hosts, once the pass runs out.
- **TokenRouter:** set `JBOT_TOKENROUTER_BASE_URL` to override the endpoint. In a
  workflow, set it in the step's `env`. The `tokenrouter-base-url` input exists only in this
  repository's own `action.yml`, not in the published `pgup-ai/jbot-review-action`.

### OpenAI-compatible endpoints

Set the model, key and base URL:

```yaml
model: openai-compatible/my-served-model
openai-compatible-api-key: ${{ secrets.JBOT_OPENAI_COMPATIBLE_API_KEY }}
openai-compatible-base-url: ${{ vars.JBOT_OPENAI_COMPATIBLE_BASE_URL }}
```

For local review:

```dotenv
MODEL=openai-compatible/my-served-model
JBOT_OPENAI_COMPATIBLE_API_KEY=sk-example
JBOT_OPENAI_COMPATIBLE_BASE_URL=https://proxy.example/v1
```

These never fall back to `OPENAI_API_KEY` or `OPENAI_BASE_URL`. The
[hosted worker](../deploy/README.md) does not support this provider.

### DeepSeek Harness

`sdk-engine: dsh` (`JBOT_SDK_ENGINE=dsh`) runs the `opencode` and `opencode-go`
DeepSeek models, except `-free` ones, on
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Everything
else keeps its usual backend. It ships in the full and OpenCode images; elsewhere,
put `dsh` on `PATH` or set `JBOT_DSH_BIN`.

> **Use it only where you trust PR authors.** Its sandbox blocks writes, not reads
> or network access. A prompt injection in a PR could read the GitHub token and
> provider keys and send them out.

Without the binary, a usable sandbox or a passing boot check, the run falls back
to OpenCode and logs why.

## CLI backends

Each runs only when a selected model names it. The default image includes all of
them; [smaller images](../README.md#images) do not.

| Provider              | Default model                             | Get the credential                                                                                                                | Action input                         | Environment variable                      |
| --------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------- |
| `codex`               | `codex/default`                           | `codex login`, then copy all of `~/.codex/auth.json`                                                                              | `codex-auth`                         | `CODEX_AUTH_JSON`                         |
| `cline`, `cline-pass` | `cline/default`, `cline-pass/default`     | `cline auth`, then copy all of `~/.cline/data/settings/providers.json`                                                            | `cline-auth`                         | `CLINE_AUTH_JSON`                         |
| `grok`                | `grok/default`                            | `grok login --device-auth`, then copy `~/.grok/auth.json`; or use an xAI API key                                                  | `grok-auth`, otherwise `xai-api-key` | `GROK_AUTH_JSON`, otherwise `XAI_API_KEY` |
| `cursor`              | `cursor/default`                          | Create a key in [Cursor integrations](https://cursor.com/dashboard/integrations)                                                  | `cursor-api-key`                     | `CURSOR_API_KEY`                          |
| `qoder`               | `qoder/auto`                              | Create a token in [Qoder integrations](https://qoder.com/account/integrations)                                                    | `qoder-token`                        | `QODER_PERSONAL_ACCESS_TOKEN`             |
| `devin`               | `devin/default`                           | `devin auth login`, then copy `windsurf_api_key` from `~/.local/share/devin/credentials.toml` ([docs](https://docs.devin.ai/cli)) | `devin-windsurf-api-key`             | `DEVIN_WINDSURF_API_KEY`                  |
| `commandcode`         | `commandcode/default`                     | Create an access key ([docs](https://commandcode.ai/docs/quickstart)), or copy `apiKey` from `~/.commandcode/auth.json`           | `commandcode-access-key`             | `COMMANDCODE_ACCESS_KEY`                  |
| `kilo`                | `kilo/kilo-auto/free`                     | `kilo auth login`, then copy all of `~/.local/share/kilo/auth.json`                                                               | `kilo-auth`                          | `KILO_AUTH_CONTENT`                       |
| `dim`                 | `dim/dimcode-api-oauth/deepseek-v4-flash` | From a logged-in machine, run `npm run dim:bundle` and copy the output                                                            | `dim-auth`                           | `DIM_AUTH_BUNDLE`                         |
| `vibe`                | `vibe/deepseek-v4-1-flash-1017`           | Create a key in the [Mistral console](https://console.mistral.ai/api-keys)                                                        | `mistral-api-key`                    | `MISTRAL_API_KEY`                         |

Keep JSON credentials on one line in `.env`; `npm run env:minify-auth` does that.

### Backend notes

- **Cline:** `cline` is pay-as-you-go and `cline-pass` is the subscription; both
  use the same credential. `JBOT_CLINE_SDK_VERIFIER=true` verifies findings
  through the Cline SDK with read-only tools instead (full image only).
- **CommandCode:** reads the checkout with native tools in plan mode.
  `JBOT_COMMANDCODE_TOOLS=false` limits it to the supplied diff and context.
  Verification reuses source read earlier in the run;
  `JBOT_PACKED_HANDOFF=false` disables that.
- **Devin:** `devin/swe-2` means `devin/swe-2-medium`. Use `-high` or `-max` for
  more reasoning.
- **Grok:** `grok` is the Grok Build CLI and `xai` is the API. Account login wins
  when both credentials are set. Sessions run one at a time. A login may not
  survive reuse across hosted runners, because refreshed tokens are not saved back
  to your secret.
- **Qoder:** models are the tiers `auto`, `ultimate`, `performance`, `efficient`
  and `lite`.
- **Mistral Vibe:** experimental. Uses the account's Vibe allowance, not its API
  allowance.
- **Remote agents:** `devin`, `cursor`, `codex` and `kilo` can run on another
  machine through the [ACP gateway](gateways.md#acp-gateway).

## Multiple keys

Three inputs accept a comma-separated list. J-Bot reads each key's usage at the
start of the run and picks one:

| Input                    | Picks the key with                                                       | When every key is spent                                                                        |
| ------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `opencode-api-key`       | The most `opencode-go` monthly allowance left per day until its reset    | Prefers one that bills overage to credit. Reading usage needs the `all` permission.            |
| `commandcode-access-key` | The largest share of its weekly limit left                               | Stops the run. It also stops when no key's usage can be read.                                  |
| `mistral-api-key`        | The largest share left of the API (`mistral`) or Vibe (`vibe`) allowance | Uses a pay-as-you-go key, then one whose usage could not be read; otherwise rejects the model. |

If Mistral refuses a request for billing, J-Bot retries it with the next key.

## Security

J-Bot runs a model over text a PR author controls. Backends differ in what a
prompt injection could reach:

| Backend                                  | Access                                                                                                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenCode (default)                       | Reads the checkout and runs shell commands. Common mutating, interpreter and download commands are blocked, which stops accidents, not a determined injection. Edit and web tools are off, and provider keys are left out of tool environments. |
| `poolside`, `grok`                       | No checkout access; they see only the supplied prompt.                                                                                                                                                                                          |
| `qoder`                                  | Reads and searches the checkout. No shell, writes or web.                                                                                                                                                                                       |
| `devin`, `commandcode`, `dim`            | Run in their own read-only or plan modes.                                                                                                                                                                                                       |
| **`codex`, `cursor`, `kilo`**            | **Trusted PRs only.** Run in their own read-only or plan modes, but inherit the runner's environment, including the GitHub token and provider keys.                                                                                             |
| **DeepSeek Harness** (`sdk-engine: dsh`) | **Trusted PRs only.** Can read runner secrets and reach the network.                                                                                                                                                                            |
| **`cline`, `cline-pass`**                | **Trusted PRs only.** Every tool is auto-approved, including shell and writes, and the checkout's `.cline/hooks` and `.clinerules` load.                                                                                                        |
| **`vibe`**                               | **Trusted PRs only.** Runs in the checkout with an auto-approved shell, so it can change the workspace and read `MISTRAL_API_KEY`.                                                                                                              |

CLI credentials are written to temporary homes and removed after the run, or
passed only through the environment. GitHub does not give secrets to
fork-triggered `pull_request` workflows by default.
