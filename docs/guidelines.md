# Project guidelines

J-Bot reads your repository's own rules and checks changes against them. No setup
is needed beyond the files themselves.

## Files it reads

- `AGENTS.md`, `REVIEW.md`, `CLAUDE.md`, `CONTRIBUTING.md`
- `TECHNICAL_STANDARDS.md`, `ARCHITECTURE.md`, `DESIGN.md`, `DECISIONS.md`
- `.github/copilot-instructions.md`
- `.cursorrules`, `.windsurfrules`, `.cursor/BUGBOT.md`, `.cursor/rules/*.{md,mdc}`
- `.coderabbit.yaml`, `.coderabbit.yml`, `greptile.json`
- `.pr-governance/README.md` and the Markdown documents it references

Review files such as `REVIEW.md` and `AGENTS.md` in a changed file's parent
directories are read too. `.mdc` rules whose path scope does not match the PR are
skipped. Documents referenced from the other files are listed for the reviewer to
open if needed.

On a pull request, rules are read from its **base**, so a PR cannot change the rules that
judge it. If they cannot be read, the review runs without them and reports itself
incomplete. Local reviews read rules from your working tree.

## How they are used

The main review gets the most relevant excerpts. The guideline pass gets more and
checks the diff rule by rule; `enable-guideline-pass: false` turns it off.

If your rules define severity levels, the reviewer uses them in place of its own. Write them
as `P0`–`P3`: J-Bot does not recognize other scales, such as Critical/High/Low, as severity
rules, so verification uses the default levels instead. Put the definitions in `REVIEW.md`,
another root guideline file, or a document your governance README requires.

Size limits apply, and J-Bot tells the reviewer what was left out:

| Limit                         | Size   |
| ----------------------------- | ------ |
| Read from one file            | 128 KB |
| Largest file that can be read | 512 KB |
| Given to the guideline pass   | 96 KB  |
| Given to the main review      | 24 KB  |

Over the limit, the guideline pass takes [routed](#routing-rules-to-paths) rule IDs first,
then `REVIEW.md` and required governance documents, then routed files and sections that
mention the changed paths.

## Routing rules to paths

In a large rule set, `.pr-governance/review/rules-for-diff.yaml` says which rules
matter for which files:

```yaml
entries:
  - name: backend
    paths: ['src/**']
    docs: ['AGENTS.md#Code hygiene', 'docs/backend.md#API contracts']
    rules: [TS-13.1, INV-013-A]
```

- `docs` names a file, or one section by its exact heading, including its
  subsections. A missing or ambiguous heading loads the whole file.
- `rules` cites rule IDs. The governance README maps each prefix to a document with a
  line such as `` `TS-<n>` — sections of `design/TECHNICAL_STANDARDS.md` `` or
  `` `TS-<section>.<n>` — a bullet in … ``. J-Bot looks for a heading with the full ID
  (`### INV-013-A`), then for the number (`### 13.1 …`), then for a list item that opens
  with the ID (`- **TS-13.1** …`).

## Deterministic rule checks

A rule that a regular expression can judge on one added line, such as a banned call,
can run in code instead of a model. Commit the checks as
`.github/jbot-review-checks.json`; J-Bot reads them from the PR's merge-base.

```json
{
  "checks": [
    {
      "id": "no-focused-tests",
      "rule": "`TESTING.md` §3: \"Never commit focused tests (`.only`).\"",
      "severity": "P2",
      "title": "Focused test committed",
      "files": ["*.spec.ts", "*.test.ts"],
      "pattern": "\\b(?:it|describe|test)\\.only\\(",
      "mode": "shadow"
    }
  ]
}
```

1. **Draft the file.** This needs a key for the chosen model, which defaults to
   `deepseek/deepseek-flash`:

   ```bash
   npm run rules:compile -- --workspace /path/to/repo
   ```

   It keeps a check only when its quoted rule appears word for word in your
   documents, and when it agrees with any labelled lines passed with `--examples`.
   It reports how often each check matches today's code, and will not overwrite an
   existing file.

2. **Review every check, then commit it in `shadow` mode.** Shadow checks post
   nothing. Reviews log `Rule checks (shadow)` with how many matches had a guideline
   finding within three lines. That compares locations only, so confirm the finding
   cites the same rule. The guideline pass must have run: it is skipped on a small
   low-risk first review unless `dynamic-fanout` is `false`.

3. **Switch a check to `enforce`** once they agree. Matches are then posted, and the
   guideline pass skips that rule in the files the check covers.

Matching has a time limit. If the patterns exceed it, the review logs that, posts no
matches, and leaves every rule to the guideline pass.
