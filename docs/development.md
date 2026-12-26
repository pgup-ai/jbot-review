# Development

Follow the [local review setup](../README.md#local-review), then run the checks:

```bash
npm run typecheck
```

```bash
npm run lint
```

```bash
npm run format:check
```

```bash
npm test
```

```bash
npm run build
```

[AGENTS.md](../AGENTS.md) has the architecture map, the invariants, and when a change
needs a quality benchmark.

This is a public repository. Keep credentials in `.env`, and private fixtures and logs
in `.jbot-review/` or `.research/`. Check the staged diff before pushing: `.gitignore`
does not cover files Git already tracks.

## Entry points

`npm run build` bundles several programs from `src/` into `dist/`. They share the
review code in `src/shared/`, so a change there can affect all of them:

- `workflow/`: the GitHub Action
- `app/`: the GitHub App webhook server (`npm run dev`)
- `worker/`: the [hosted worker](../deploy/README.md)
- `gateway/` and `companion/`: the [gateways](gateways.md)

## Testing a branch

[Local review](../README.md#local-review) runs the pipeline without posting. On a pull
request here, the [dogfood workflow](../.github/workflows/jbot-review.yml) builds the
branch's image and reviews the PR with it.

`JBOT_OPENCODE_BIN` points at a specific OpenCode binary and `JBOT_OPENCODE_PORT` pins
its port. The default is the installed `@opencode/cli`, then `PATH`, on a free port.

To build an image locally, run `npm ci` and `npm run build`, then:

```bash
docker build --platform linux/amd64 --target opencode .
```

Use `--target slim` for the slim image, or no `--target` for the full one.

`npm run models:update` refreshes [MODEL_CATALOG.md](../MODEL_CATALOG.md).

## Publishing the action

CI publishes the images on every push to `main`. Users reference
[`pgup-ai/jbot-review-action`](https://github.com/pgup-ai/jbot-review-action), a thin
`action.yml` that pulls them. To release it:

1. Check that `ghcr.io/pgup-ai/jbot-review:latest` exists and is public.
2. Check that the public `action.yml` matches the one here.
3. In the action repository, move the tag:

   ```bash
   git tag -f v0 && git push origin v0 --force
   ```
