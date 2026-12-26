# Gateways

One service with two optional jobs: watching reviews live (**observer**) and running
them on another machine's agent (**ACP gateway**).

## Observer gateway

The observer records agent sessions and streams them to a web viewer. It covers
`cursor`, `codex` and `kilo` sessions, plus `devin` through the ACP gateway. OpenCode
sessions do not appear.

> **Journals contain prompts and diffs.** Use only a gateway you control, for
> repositories you own. Credentials are not sent.

Try it with a scripted session. Start the gateway, run the demo in a second terminal,
then open <http://127.0.0.1:8790>:

```bash
npm run gateway
```

```bash
npm run gateway:demo
```

To watch a real review with one of those providers:

```bash
JBOT_OBSERVER_URL=http://127.0.0.1:8790 MODEL=codex/default npm run review:local
```

| Reviewer variable     | Purpose                                                   |
| --------------------- | --------------------------------------------------------- |
| `JBOT_OBSERVER_URL`   | Gateway origin. Unset means off.                          |
| `JBOT_OBSERVER_TOKEN` | The gateway's `JBOT_GATEWAY_TOKEN`, if it has one.        |
| `JBOT_OBSERVER_RUN`   | Run name. Defaults to `local-<branch>` for local reviews. |

An unreachable gateway never slows or fails a review.

### Hosting it

Run `npm run build`, copy `dist/`, and start `node dist/gateway/server.js` under any
process manager. [`deploy/observer`](../deploy/observer/README.md) has a full example.

| Gateway variable         | Default                | Purpose                                                                                          |
| ------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------ |
| `JBOT_GATEWAY_PORT`      | `8790`                 | Port.                                                                                            |
| `JBOT_GATEWAY_DATA`      | `gateway-data`         | Journal directory, as plain NDJSON files.                                                        |
| `JBOT_GATEWAY_TOKEN`     | —                      | Required to listen beyond this machine. Clients send it as a bearer token, viewers as `?token=`. |
| `JBOT_GATEWAY_HOST`      | `0.0.0.0` with a token | Set `127.0.0.1` behind a TLS proxy. Without a token it is always `127.0.0.1`.                    |
| `JBOT_GATEWAY_ENDPOINTS` | —                      | Companions allowed to attach, as comma-separated `<endpoint>:<token>`.                           |
| `JBOT_GATEWAY_RESUME_MS` | built in               | How long a dropped companion or client has to reconnect.                                         |

## ACP gateway

The gateway runs a review on an agent hosted by a **companion** on another machine, over
the [Agent Client Protocol](https://agentclientprotocol.com). The agent's credentials
never leave that machine. It serves `devin`, `cursor`,
`codex` and `kilo`. Other providers ignore it.

### Companion

Run this where the agent CLIs are signed in. It does not read `.env`:

```bash
JBOT_COMPANION_GATEWAY=https://observer.example.com \
JBOT_COMPANION_TOKEN=<endpoint token> \
JBOT_COMPANION_ENDPOINT=laptop \
JBOT_COMPANION_AGENTS=devin \
npm run companion
```

| Variable                      | Default  | Purpose                                                                            |
| ----------------------------- | -------- | ---------------------------------------------------------------------------------- |
| `JBOT_COMPANION_GATEWAY`      | required | Gateway origin, no path.                                                           |
| `JBOT_COMPANION_TOKEN`        | required | This endpoint's token from `JBOT_GATEWAY_ENDPOINTS`, **not** `JBOT_GATEWAY_TOKEN`. |
| `JBOT_COMPANION_ENDPOINT`     | required | Endpoint name that clients ask for.                                                |
| `JBOT_COMPANION_AGENTS`       | `kilo`   | Comma-separated agents to offer.                                                   |
| `JBOT_COMPANION_DEVICE`       | hostname | Name shown in the viewer.                                                          |
| `JBOT_COMPANION_MAX_SESSIONS` | `2`      | Concurrent sessions.                                                               |

It logs `attached to <gateway> as <endpoint> (<agents>)`. To list attached companions:

```bash
curl -s -H "authorization: Bearer <JBOT_GATEWAY_TOKEN>" https://observer.example.com/api/endpoints
```

### Client

Run this where the review starts:

```bash
JBOT_ACP_GATEWAY_URL=https://observer.example.com \
JBOT_ACP_GATEWAY_TOKEN=<JBOT_GATEWAY_TOKEN> \
JBOT_ACP_GATEWAY_ENDPOINT=laptop \
JBOT_ACP_GATEWAY_REPO=https://github.com/<owner>/<repo>.git \
JBOT_ACP_GATEWAY_REF=<branch or SHA> \
MODEL=devin/default npm run review:local
```

`JBOT_ACP_GATEWAY_URL` turns routing on; the token and endpoint are then required. The companion clones
`JBOT_ACP_GATEWAY_REPO` itself, so a local review then covers committed `HEAD`, not
uncommitted changes. Push first. Without the repo and ref, the agent works in an empty
directory and sees only the prompt.

In CI, set the ref to the PR head and also pass `JBOT_ACP_GATEWAY_BASE`, as
[this repository's workflow](../.github/workflows/jbot-review.yml) does.
`JBOT_ACP_GATEWAY_RUN` names the run.

### Check where a review ran

Local reviews can appear in the journal too. The session's working directory tells
them apart:

```bash
curl -s --compressed -H "authorization: Bearer <JBOT_GATEWAY_TOKEN>" https://observer.example.com/api/runs/<runId>/sessions/<sessionId>/journal | grep -m1 session/new
```

`jbot-companion-*` means the companion ran it. `/github/workspace` or your own
checkout means it ran locally.
