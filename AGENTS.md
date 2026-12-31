# jbot-review — agent guide

Agentic PR reviewer: an opencode server drives read-only review sessions over
a checked-out repo; structured JSON findings become diff-anchored GitHub
review comments. This file is the single source of truth for agents working
in this repo; `CLAUDE.md` just points here.

Repo skills live under `.agents/skills`: use `jbot-review-de-slop` for a hostile
cleanup pass and `jbot-review-pr-self-review` before opening or updating a PR.

## Commands

- `npm test` — all tests (node:test via tsx); single file: `node --import tsx --test test/<file>.test.ts`
- `npm run typecheck` / `npm run lint` / `npm run format` — tsc, oxlint (deny-warnings), prettier (owns formatting)
- `npm run build` — esbuild bundles to `dist/` (gitignored build artifact, not committed; `build.yml` rebuilds it in CI before the Docker image `COPY`s it — run locally to verify the bundle compiles)
- `npm run review:local` — dogfood the real review pipeline on the current branch's committed + uncommitted changes with no GitHub/PR/token (needs only a provider key; see README “Local review”)
- `npm run holdout:aacr -- <sample|run|score>` — AACR-Bench external holdout (usage in `scripts/aacr-bench.ts`); results go to `docs/audits/` reports, never the ledger, and never drive tuning
- `npm run judge:findings` — quick-screen scoring: local review outputs vs reference comments, matched by the AACR judge instead of keywords
- `npm run rules:compile` — draft a repo's `.github/jbot-review-checks.json` from its rule docs; every kept check starts in shadow (needs the chosen model's provider key)

## Architecture

| Module                              | Responsibility                                                                                                                                                                                                                                                   |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/workflow/index.ts`             | GitHub Action entry: parse inputs → `runPrReview`                                                                                                                                                                                                                |
| `src/app/*`                         | Webhook-app entry: auth, clone, queue → `runPrReview`                                                                                                                                                                                                            |
| `src/local/*`                       | `npm run review:local` entry: merge-base→worktree git diff → `PrFile[]` → `runPrReview` dry-run; zero GitHub                                                                                                                                                     |
| `src/shared/runner.ts`              | Orchestrator: context assembly → parallel sessions → finding pipeline → post. Keep it THIN.                                                                                                                                                                      |
| `src/shared/prompt.ts`              | ALL prompt text + pure assembly functions. No prompt strings anywhere else.                                                                                                                                                                                      |
| `src/shared/dsh.ts`                 | DeepSeek Harness engine for catalogued opencode/opencode-go DeepSeek models: `dsh --profile headless --json` children with a per-session home, a read-only patch overlay and PTC tools; other SDK models stay on opencode, CLI and Poolside routes are unchanged |
| `src/shared/opencode.ts`            | OpenCode V2 runners (review, aux checks, verification), JSON parsing (strict + repair); boot lives in `opencode-server.ts`, session driving in `opencode-session.ts`, config in `opencode-config.ts`, the plugin in `opencode-plugin.ts`                         |
| `@symma/protocol` (npm)             | ACP engine: framing, JSON-RPC peer, session driving, read-only permission floor, agent specs and their credential helpers, relay controls. Extracted from this repo; the local copies are gone                                                                   |
| `@symma/client` (npm)               | Drives one ACP prompt: local child-process lifecycle, timeouts, teardown, and the gateway transport. Extracted from this repo                                                                                                                                    |
| `src/shared/acp.ts`                 | ACP ReviewBackends over those runners: the shared backend surface both local and gateway-remote use, plus response parsing                                                                                                                                       |
| `src/shared/session-concurrency.ts` | Priority-aware global and provider-local session limiting                                                                                                                                                                                                        |
| `src/shared/verification-passes.ts` | Pure order of the tool-less and tool-using verification passes: together when every shard has two free sessions, else in turn; only an accepted tool-less confirmation is final                                                                                  |
| `src/shared/review-context.ts`      | PR metadata context + budgeted guideline discovery/preloading                                                                                                                                                                                                    |
| `src/shared/diff-context.ts`        | Budgeted diff-hunk embedding + the shared path-risk taxonomy (`PATH_PATTERNS`)                                                                                                                                                                                   |
| `src/shared/context-pack.ts`        | Pure per-page context pack for `JBOT_REVIEW_EXPERIMENT=context-pack`: selects, ranks and byte-budgets surrounding code, used definitions, import-linked callers, other pages' diffs and a directory map via an injected provider                                 |
| `src/shared/fanout.ts`              | Pure dynamic fan-out: scale recall-supplement sessions (lenses, guideline pass) to diff shape; never gates the main review or verify                                                                                                                             |
| `src/shared/blast-radius.ts`        | Call sites of changed exported symbols (git grep, best-effort)                                                                                                                                                                                                   |
| `src/shared/filter.ts`              | Pure finding pipeline: noise files, dedupe, prior-thread suppression, over-reach filters, confidence gate, verdicts                                                                                                                                              |
| `src/shared/rule-checks.ts`         | Pure deterministic rule checks: parse the repo's committed checks, match added lines, shadow agreement with the guideline pass, compiler validation                                                                                                              |
| `src/shared/benchmark-judge.ts`     | Pure port of AACR-Bench's comment matcher (path → side → line window → LLM same-concern) and official metrics; judge sessions run via `semantic-judge.ts`                                                                                                        |
| `src/shared/aacr-bench.ts`          | Pure AACR-Bench dataset model: official commit mapping, seeded per-language sample, finding → comment conversion                                                                                                                                                 |
| `src/shared/carried-candidates.ts`  | Pure carry-forward of withheld concerns: reads the latest review's Unverified section back through its `carry` marker, picks those on PR files whose patch is unchanged, and counts carries per site so each is verified again once                              |
| `src/shared/report.ts`              | Pure review-body layout: outside-the-diff findings section + multi-shard summary dedupe                                                                                                                                                                          |
| `src/shared/github.ts`              | GitHub REST/GraphQL: listing, posting, markers, thread resolution                                                                                                                                                                                                |

## Invariants — do not break these

1. **Complete delivery for the selected review scope.** Every full review covers the complete
   base...head diff — as one session or as the UNION of parallel shards
   (`shardFilesForReview` assigns file groups; `buildShardPlans` partitions every
   hunk into budgeted pages, with byte-conserving splits for oversized hunks).
   Every mandatory page must complete; repository access alone is not delivery.
   The one exception is a main page cut off at its time limit, timed out, or empty
   without using a tool (after one retry when time allows): the run may post that page's recovered findings
   (reported mid-review, plus any wrap-up answer) with a coverage notice naming
   the files and hunks it left unreviewed. Never silently, never as a baseline,
   and any other page failure still refuses partial coverage.
   Findings remain clamped to assigned files in code. Automatic incremental
   follow-ups may select affected files after a completed, matching baseline; every selected file still receives its complete base...head
   patch. Earlier PR files remain available as context, and findings there may
   still be reported. Missing history, changed policy, a changed rule document the
   PR does not itself edit, a base tip the PR has not merged, uncertain
   dependencies and explicit reruns require a full review. A severity floor stricter than the
   baseline's is not a changed policy; a looser or unrecorded one is. Policies
   hash options and a single model, not a pool's members, the jbot build or rule text: discovery follows
   the diff, and a rule document the PR edits is reviewed as a changed file. A merge from the base branch, or a rebase or amend whose reviewed head can still be fetched, does not: the follow-up selects the PR files
   the author or the merged commits edited, plus PR files importing a module they
   changed. Never silently narrow
   scope via summary instructions. Incremental scope must be visible in the report
   and telemetry; incomplete runs cannot establish a new baseline, and a run with
   unverified concerns on PR files records those files for the next follow-up to
   re-review (a concern outside the PR keeps the earlier baseline).
   The opt-in `adaptive` preset may reuse a completed auxiliary pass after routine
   documentation-only follow-ups with unchanged base and policy. Incremental
   follow-ups may also reuse a matching completed guideline pass when no scoped
   rule applies and complete global guidance is delivered in the main prompt;
   unknown scope or incomplete guidance keeps the pass enabled. Within a full
   review, the guideline pass may check only files whose own edits changed
   since the latest review's completed pass, under the same pass policy and with
   the same delivered rules: the documents its prompt carries, the control files
   and the rule-checks list unchanged, and the prompt's rule text identical to
   the one formatted at that pass's fork for today's files (a document the prompt
   leaves out cannot change what a recheck applies). Deleted guideline sources,
   incomplete discovery, explicit reruns and unavailable history check every
   file; the report and telemetry show that scope. Main review
   still covers its selected scope and verification remains enabled. Repeat-comment noise is handled downstream by
   `suppressPreviouslyReported`, not by narrowing the model's input.
   With `JBOT_RULES_ONLY_TESTS` (on by default), new test-case files (matched by
   name) leave the main and lens pages and are delivered by the guideline pass
   alone, only when that standalone pass runs, auto-approval is off and another
   file remains in the main review; the report and telemetry list them.
   Dynamic fan-out (`fanout.ts`) scales only the NUMBER of recall-supplement
   sessions (lens passes, guideline pass) by diff shape — it never narrows the
   diff or gates the main review or verification.
2. **Trust-boundary rules live in code, not prompts.** Confidence gating,
   duplicate suppression, verdict application, and severity filtering are
   enforced in `filter.ts`; the prompt versions are guidance only.
3. **Auxiliary sessions fail open.** Lens passes, the addressed check, the
   guideline pass, and finding verification must never fail the run or drop
   findings when they break. A broken precision filter must not become a
   recall hole. Unresolved candidates remain in run diagnostics and local output;
   preserving a candidate does not require publishing it as a PR comment.
4. **Every injected context block has a hard byte budget** and lists what it
   omitted (diff hunks, guidelines, prior threads). No unbounded prompt
   fragments.
5. **Prompt assembly order:** base instructions → guidelines → PR context →
   optional lens → output reminder LAST (recency bias for small models).
   The opt-in `JBOT_SHARED_PREFIX_PROMPT` arm moves the PR context (diff block
   first) ahead of guidelines and instructions for prefix caching; the
   reminder stays last there too. Schemas use concrete JSON examples, never
   union syntax. Each rule is stated exactly once.
6. **Markers are contracts.** `FINDING_MARKER` / `REVIEW_MARKER` /
   `ADDRESSED_MARKER` in `github.ts` and `BODY_FINDING_MARKER` in `filter.ts`
   are how prior runs recognize their own output; each posting path carries the
   marker for its output (use the shared builders): `FINDING_MARKER` on inline
   and file-level comments, site keys on body-only and unverified entries. The
   `carry` marker and the Unverified section's block layout are one contract:
   a later run reads withheld concerns back from them (`carried-candidates.ts`).
7. **Three-dot diff only** (`base...head`) on GitHub-posting paths: GitHub
   patches — which anchors are validated against — are merge-base-relative.
   Local mode (`src/local/*`) is the one sanctioned exception: it diffs
   merge-base→**working tree** (two-dot `git diff <merge-base>`) to include
   uncommitted changes, but keeps the merge-base as the left side and never
   posts, so anchor validity is unaffected. Routing local mode to the ACP
   gateway pins the right side back to HEAD in a throwaway linked worktree —
   the companion clones a committed ref, and the two must agree.
8. **Read-only enforced in four layers** for every opencode session: the
   `plan` agent (or the opt-in `jbot-reviewer`, or the context-pack preset's
   step-capped `jbot-verify` and tool-less `jbot-closed-book`, with the same
   session rules),
   the ordered `permissions` ruleset (config-level and repeated on
   `session.create`: `edit`/`external_directory`/`question` deny, the shell
   globs from `BASH_PERMISSIONS`, plus a `subagent` deny so no child session
   escapes the env allowlist, a `skill` deny so no skill catalog, from the
   operator's HOME or the reviewed repo, reaches a prompt, and
   `generate_image`/`generate_video` denies; `automations: false` in the
   config keeps a session from scheduling prompts or shell commands), the jbot plugin's
   `context` hook (removes
   write/edit/patch/apply_patch/multiedit/question/subagent/task and the
   webfetch/websearch/execute/image- and video-generation tools from every request and every tool for the
   single-shot agent, and drops the
   "Instructions from:" messages opencode's read tool injects for nested
   `AGENTS.md` files so repo text never reaches a session as instructions;
   its own `report_finding` tool reaches only main review and guideline-compliance
   pages on agentic models and
   appends to a file in the run's data dir, never the workspace;
   wrap-up and `jbot-closed-book` retain native tool schemas for model and
   free-tier gateway compatibility, and the permission hook denies wrap-up
   shell execution and every `jbot-closed-book` call), and `OPENCODE_DISABLE_PROJECT_CONFIG` on
   the server child so the reviewed repo's committed `.opencode/` (plugins,
   config) never loads — that code runs at server start OUTSIDE the tool
   sandbox. Sessions are hermetic on both sides: the operator's global config
   is excluded too (`XDG_CONFIG_HOME` is a jbot-owned dir holding only the jbot
   plugin; per-run `XDG_DATA_HOME`; `OPENCODE_DISABLE_CLAUDE_CODE` so neither the
   repo's `CLAUDE.md` files nor `~/.claude/CLAUDE.md` load), and each session's shell env is replaced
   with an allowlist (`sessionEnvironment`) so provider keys and
   `OPENCODE_CONFIG_CONTENT` never reach a tool call. The sessions must never mutate the workspace;
   bash stays allowed for git diff/log/grep. Scope is the model sessions — the
   local driver's opt-in, gitignored `.jbot-review/last-run.md` report is
   post-review output, not a session write.
   dsh sessions get the equivalent from their `--patch` overlay: a read-only
   OS sandbox (Landlock, bwrap or Seatbelt; no usable sandbox routes to
   opencode) that also confines PTC `run_code` programs, approvals never, the
   write/web/skill/subagent/instruction-file rows disabled, a per-session
   `DSH_HOME`, an env holding only the key and credential-free network
   settings (dsh keeps the key out of tool env; a credentialed proxy routes to
   opencode), and a launch dir outside the checkout so the repo's `.env` never
   loads. The sandbox governs file effects only: reads are unconfined and PTC
   programs and shell commands can reach the network, so a prompt-injected
   session could read same-user process environments (the jbot process's
   GitHub token and provider keys) and send them out. Accepted for repos whose
   PR authors are trusted; `sdk-engine: opencode` keeps a repo off dsh.
9. **Resolved threads never suppress** re-detections — a re-detection at a
   resolved location is a regression signal. The one exception is a declined
   thread: resolved without jbot's addressed reply, with the PR author or a
   writer replying last. Nothing was fixed there, so until its lines change it
   suppresses a P2-or-lower, non-security finding within three lines that repeats
   its title, or cites the same guideline rule ID with an overlapping title.
   Open threads do suppress, unless this run resolves them as addressed. A P0/P1
   or security finding is hidden only by a thread at its own site that is rated at
   least as high as the finding or is a security thread, never by a grouped
   thread's other sites.
10. **Extract pure logic for tests.** New decision logic goes in a pure
    module (like `filter.ts`), unit-tested; `runner.ts` only wires.
11. **Compromise means shutdown, not mitigation.** Runtime components never
    try to keep operating across a compromised peer — a compromised gateway
    or companion is shut down and its tokens rotated. In-band integrity
    machinery attests only downward in the trust chain (a viewer served by
    the gateway can never audit the gateway). The post-incident audit path is
    `scripts/verify-journal.ts` on copied journals with companion-sourced
    keys; durable key identity is M3.

## Review-quality gate

Benchmark policy for changes that alter model inputs or finding disposition
(corpus contract: `plan/review-quality-corpus.md`). The benchmark is
**advisory**: no PR is blocked on a missing run. Run it when a change
plausibly moves review quality; when you skip it, say so in the PR.

- **Trigger paths:** `src/shared/prompt.ts`, `src/shared/filter.ts`,
  `src/shared/diff-context.ts`, `src/shared/review-context.ts`,
  `src/shared/fanout.ts`, `src/shared/context-trim.ts`,
  `src/shared/review-playbooks.ts`, `src/shared/exploration-policy.ts`,
  session driving in `src/shared/opencode.ts` / `src/shared/acp.ts` /
  `src/shared/dsh.ts`, and
  model/provider defaults (`src/shared/config.ts`, `src/shared/model.ts`).
  When a change's effect on model inputs is unclear, prefer running it.
- Touching a trigger path → **recommended** before merge: run the **core** subset, 3
  repetitions, git `fixtureMode`; blind-adjudicate the retained findings and
  rescore per the corpus contract with `--subset core` (the rescore inherits
  `repetitions` from the manifest). A live run scores
  `adjudication-required`; only the rescored row can pass the gate. Record
  it:
  `npm run benchmark:ledger -- --results <rescored> [--audit-doc docs/audits/<doc>.md]`.
  The experiment manifest must set `treatmentCommit` to the revision under
  test (the derivation refuses to record a run without it, and the append
  must run from that revision), and any `--audit-doc` link must be supplied
  at append time — rows are append-only and dedupe ignores it.
- Default-policy flips (changing what ships enabled) → the one case still
  **required**: **full** subset, per the corpus contract's quality and merge
  gates.
- Everything else → no benchmark run required. CI keeps only the
  deterministic replay-mode contract check.

Results accumulate in `docs/audits/benchmark-ledger.jsonl` — committed,
append-only, one JSON row per run, created on first append. Rows are
sanitized by construction (model identity, outcome metrics, and token counts
only — no endpoints, credentials, sampling config, or spend); the full
comparability record stays in the local results directory, tied back via
`resultsHash`.

## Conventions

- TypeScript ESM with `.ts` import specifiers (run via tsx); no new
  dependencies without clear need.
- Tests: node:test + `node:assert/strict`; pin invariants, not incidental
  prose (prompt tests assert structure and load-bearing phrases only).
- Prompt constants are template literals: escape backticks as `` \` `` and
  write `\\n` for a literal `\n` the model should see.

## Code hygiene

Ship the smallest change that does the job. If a reviewer can delete a line
without losing behavior, it should not have been written.

- **Public repository.** Commit only synthetic fixtures and sanitized audit
  summaries. Keep credentials, private repository/PR/run identifiers, raw logs,
  account usage and internal specs in ignored local storage (`.env`,
  `.jbot-review/`, `.research/`, `docs/superpowers/`). Review the staged diff;
  ignore rules do not protect files already tracked by Git.
- **Comments earn their place** by explaining the non-obvious WHY. Delete any
  comment that restates the code; one line beats three. Don't narrate the
  size/layer of a change.
- **No dead surface.** No field, parameter, option, generic, or exported helper
  without a caller. Inline a helper used once; don't add speculative generality
  or "flexibility" nobody asked for.
- **No defensive cruft.** No null checks for values a caller already guards, no
  `catch` that only rethrows, no fallbacks for states that cannot occur.
  Validate once at the trust boundary and let real bugs throw. (The required
  auxiliary-session fail-open — see the Invariants — is the one exception, not
  cruft.)
- **Reuse before adding.** Search for an existing helper before writing one;
  extend it rather than fork a parallel copy.
- **Match the surrounding code** — its density, naming, and idiom. No ceremony,
  no names spelled longer than their neighbours.

<!-- context7 -->

Use the `ctx7` CLI to fetch current documentation whenever the user asks about a library, framework, SDK, API, CLI tool, or cloud service -- even well-known ones like React, Next.js, Prisma, Express, Tailwind, Django, or Spring Boot. This includes API syntax, configuration, version migration, library-specific debugging, setup instructions, and CLI tool usage. Use even when you think you know the answer -- your training data may not reflect recent changes. Prefer this over web search for library docs.

Do not use for: refactoring, writing scripts from scratch, debugging business logic, code review, or general programming concepts.

## Context7 Steps

1. Resolve library: `npx ctx7@latest library <name> "<user's question>"` -- use the official library name with proper punctuation (e.g., "Next.js" not "nextjs", "Customer.io" not "customerio", "Three.js" not "threejs").
2. Pick the best match (ID format: `/org/project`) by exact name match, description relevance, code snippet count, source reputation (High/Medium preferred), and benchmark score (higher is better). If results do not look right, try alternate names or queries.
3. Fetch docs: `npx ctx7@latest docs <libraryId> "<user's question>"`.
4. Answer using the fetched documentation.

You MUST call `library` first to get a valid ID unless the user provides one directly in `/org/project` format. Use the user's full question as the query; specific and detailed queries return better results than vague single words. Do not run more than 3 commands per question. Do not include sensitive information (API keys, passwords, credentials) in queries.

For version-specific docs, use `/org/project/version` from the `library` output (e.g., `/vercel/next.js/v14.3.0`).

If a command fails with a quota error, inform the user and suggest `npx ctx7@latest login` or setting `CONTEXT7_API_KEY` env var for higher limits. Do not silently fall back to training data.

Run Context7 CLI requests outside Codex's default sandbox. If a Context7 CLI command fails with DNS or network errors such as ENOTFOUND, host resolution failures, or fetch failed, rerun it outside the sandbox instead of retrying inside the sandbox.

<!-- context7 -->

## Review MCP Stack

Keep the review stack tight. Use MCPs only when they provide a more authoritative source of truth than local code inspection.

### GitHub MCP

Use GitHub MCP as the primary live-state source for PR review workflows. Fetch PR review threads, flat issue comments, review submissions, commit checks, workflow runs, job steps, and logs before drawing conclusions about the current PR state.

When fixing or validating review feedback, compare the current diff against the live GitHub state instead of relying only on local files. Re-query unresolved review threads after pushes or replies, and stop based on the live thread state.

### GitHub Actions Logs

For dogfooding and failed review runs, inspect the exact workflow run, job steps, and job logs before deciding whether the issue is a code regression, provider/API failure, auth or configuration problem, or transient infrastructure failure.

Do not call a dogfood run validated from local checks alone when the posted bot comment, check result, or workflow logs are the actual validation surface.
