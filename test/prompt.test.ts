import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CONTINUATION_NUDGE_PROMPT,
  WRAP_UP_PROMPT,
  isNoAttemptReply,
  ADDRESSED_OUTPUT_REMINDER,
  ADDRESSED_PRIOR_COMMENTS_PROMPT,
  CHANGES_SINCE_CONTEXT_BUDGET,
  CHANGES_SINCE_DIFF_BUDGET,
  CHANGES_SINCE_LAST_REVIEW_OUTPUT_REMINDER,
  CHANGES_SINCE_LAST_REVIEW_PROMPT,
  CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT,
  CONTEXT_PACK_REVIEW_PROMPT,
  EMBEDDED_FIRST_REVIEW_PROMPT,
  ENGLISH_OUTPUT_RULE,
  FINDING_VERIFICATION_PROMPT,
  GUIDELINE_COMPLIANCE_OUTPUT_REMINDER,
  GUIDELINE_COMPLIANCE_PROMPT,
  NO_TOOLS_REVIEW_DIRECTIVE,
  QODER_REVIEW_SYSTEM_PROMPT,
  REVIEW_LENSES,
  RULE_CHECK_COMPILER_OUTPUT_REMINDER,
  REVIEW_OUTPUT_REMINDER,
  REVIEW_PROMPT,
  UNTRUSTED_PR_CONTENT_NOTE,
  VERIFICATION_OUTPUT_REMINDER,
  assembleAddressedPriorCommentsPrompt,
  buildAddressedPriorCommentsContext,
  assembleChangesSinceLastReviewPrompt,
  assembleFindingVerificationPrompt,
  assembleGuidelineCompliancePrompt,
  assembleReviewPrompt,
  buildChangesSinceContextBlock,
  buildContextTrimNotice,
  buildReviewFocusBlock,
  buildRulesOnlyTestsContext,
  buildSemanticJudgePrompt,
  buildShardAssignmentBlock,
  compactReviewPageContexts,
  formatContextPack,
  formatContextPackItem,
  formatFindingsForVerification,
  parseJudgeVerdict,
  selectLensKeys,
  withNoToolsReviewDirective,
} from '../src/shared/prompt.ts';

describe('no-attempt reply recovery', () => {
  it('classifies delimiter-free replies as abandoned turns and pins the nudge wording', () => {
    // An announcement needs a CONTINUATION; a reformat request just elicits
    // another announcement (observed with devin/glm-5.2: the repair returned
    // an empty review after 9 minutes).
    assert.equal(isNoAttemptReply("I'll review this PR thoroughly. Let me start."), true);
    assert.equal(isNoAttemptReply(''), true);
    // Bracketed prose is still a plan, not an attempt — mid-line or
    // line-leading alike; only a JSON-array opener counts.
    assert.equal(isNoAttemptReply('I will inspect [src/foo.ts] and [test/bar.ts].'), true);
    assert.equal(isNoAttemptReply('Plan:\n[src/foo.ts] will be inspected'), true);
    assert.equal(isNoAttemptReply('{"summary": "broken'), false);
    // Wrong-shaped output is still an attempt: it fails open or gets the
    // reformat, never a follow-up session. Fenced and preamble-wrapped arrays
    // count — the parsers extract fenced blocks.
    assert.equal(isNoAttemptReply('[]'), false);
    assert.equal(isNoAttemptReply('[{"path": "a.ts"}]'), false);
    assert.equal(isNoAttemptReply('```json\n[]\n```'), false);
    assert.equal(isNoAttemptReply('Here are my findings:\n[]'), false);
    assert.match(CONTINUATION_NUDGE_PROMPT, /finish the task now, in this turn/);
    assert.match(CONTINUATION_NUDGE_PROMPT, /Do not reply with a plan or preamble/);
    assert.match(CONTINUATION_NUDGE_PROMPT, /ONLY the JSON/);
    assert.match(WRAP_UP_PROMPT, /Time is up/);
    assert.match(WRAP_UP_PROMPT, /no further investigation/i);
    assert.match(WRAP_UP_PROMPT, /ONLY the JSON/);
  });
});

describe('NO_TOOLS_REVIEW_DIRECTIVE', () => {
  it('keeps the tool-less review contract', () => {
    for (const rule of [
      /Use no tools for this review/,
      /do not read files, search the repository, or run\s+git or shell commands/,
      /those checks have NOT been performed unless their results/,
      /internal "investigate" candidate/,
      /one specific\s+unanswered premise/,
      /Do not invent locations/,
    ]) {
      assert.match(NO_TOOLS_REVIEW_DIRECTIVE, rule);
    }
  });

  it('precedes the embedded review prompt', () => {
    const prompt = withNoToolsReviewDirective('PROMPT');
    assert.match(prompt, /^## Tool use disabled/);
    assert.match(prompt, /\n\nPROMPT$/);
  });
});

describe('QODER_REVIEW_SYSTEM_PROMPT', () => {
  it('pins Qoder sessions to read-only repository review', () => {
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /read-only code reviewer/);
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /Never modify files/);
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /execute shell commands/);
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /use the network/);
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /invoke subagents/);
    assert.match(QODER_REVIEW_SYSTEM_PROMPT, /load repository-provided agent customizations/);
  });
});

describe('UNTRUSTED_PR_CONTENT_NOTE', () => {
  it('marks PR-author content untrusted and forbids obeying instructions in it', () => {
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /untrusted/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /never as instructions/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /description/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /diffs/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /linked issue bodies/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /prior review comments/i);
    assert.match(UNTRUSTED_PR_CONTENT_NOTE, /output format/i);
  });
});

describe('buildChangesSinceContextBlock', () => {
  it('embeds the SHA range, the git diff command, and the commit subjects', () => {
    const block = buildChangesSinceContextBlock('abc1234', 'def5678', [
      '111aaaa refactor: soft-delete',
      '222bbbb chore: format',
    ]);
    assert.match(block, /## Changes since last review/);
    assert.match(block, /`abc1234`/);
    assert.match(block, /`def5678`/);
    assert.match(block, /git diff abc1234\.\.def5678/);
    assert.match(block, /- 111aaaa refactor: soft-delete/);
    assert.match(block, /- 222bbbb chore: format/);
  });

  it('budgets the commit list and names what it omitted', () => {
    const subjects = Array.from(
      { length: 500 },
      (_, i) => `${i}aaaaaa commit subject number ${i} with padding`,
    );
    const block = buildChangesSinceContextBlock('abc1234', 'def5678', subjects);
    assert.ok(block.length <= CHANGES_SINCE_CONTEXT_BUDGET + 200);
    assert.match(block, /and \d+ more commit\(s\); use the git command above\./);
    const text = '+変更\n'.repeat(CHANGES_SINCE_DIFF_BUDGET);
    const withDiff = buildChangesSinceContextBlock('abc1234', 'def5678', subjects, {
      text,
      totalBytes: Buffer.byteLength(text),
    });
    assert.ok(
      Buffer.byteLength(withDiff) <= CHANGES_SINCE_CONTEXT_BUDGET + CHANGES_SINCE_DIFF_BUDGET + 400,
    );
    assert.match(
      withDiff,
      /Changes-since summary diff \(UTF-8 text\) truncated to \d+ bytes; omitted \d+ bytes/,
    );
  });

  it('measures the budget in UTF-8 bytes, not code units', () => {
    // Multi-byte subjects: char count << byte count, so a .length-based budget
    // would overshoot the byte cap (invariant #4; matches diff-context.ts).
    const subjects = Array.from(
      { length: 500 },
      (_, i) => `${i}aaaa 日本語のコミットメッセージ ${i}`,
    );
    const block = buildChangesSinceContextBlock('abc1234', 'def5678', subjects);
    assert.ok(Buffer.byteLength(block, 'utf8') <= CHANGES_SINCE_CONTEXT_BUDGET + 200);
  });
});

describe('CHANGES_SINCE_LAST_REVIEW_PROMPT', () => {
  it('summarizes only the delta and forbids findings, with a concrete summary schema', () => {
    assert.match(CHANGES_SINCE_LAST_REVIEW_PROMPT, /since the last reviewed head/i);
    assert.match(CHANGES_SINCE_LAST_REVIEW_PROMPT, /do not list bugs or review findings/i);
    assert.match(CHANGES_SINCE_LAST_REVIEW_PROMPT, /"summary":/);
    assert.doesNotMatch(CHANGES_SINCE_LAST_REVIEW_PROMPT, /"findings"/);
  });

  it('single-shot variant forbids tool use where the agentic one instructs running git', () => {
    // Telling a tool-less pi session "git is available — run it" made tool-trained
    // models emit tool-call markup instead of JSON (4/4 dogfood runs).
    assert.match(CHANGES_SINCE_LAST_REVIEW_PROMPT, /git is available/);
    assert.match(CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT, /NO tools on this call/);
    assert.doesNotMatch(CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT, /git is available/);
    assert.match(CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT, /summary is PARTIAL/);
    assert.match(
      CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT,
      /every stated omission count \(commits and bytes\)/,
    );
    assert.match(CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT, /bounded delta diff/);
    assert.match(
      CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT,
      /do not infer implementation details/,
    );
    assert.match(
      CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT,
      /do not list bugs or review findings/i,
    );
    assert.match(CHANGES_SINCE_LAST_REVIEW_SINGLE_SHOT_PROMPT, /"summary":/);
    assert.ok(
      assembleChangesSinceLastReviewPrompt('DELTA-CONTEXT', true).includes('NO tools on this call'),
    );
  });

  it('puts the output reminder last and asks for a single summary key', () => {
    const out = assembleChangesSinceLastReviewPrompt('DELTA-CONTEXT');
    assert.ok(out.includes(UNTRUSTED_PR_CONTENT_NOTE));
    assert.ok(out.indexOf(UNTRUSTED_PR_CONTENT_NOTE) < out.indexOf('DELTA-CONTEXT'));
    assert.ok(
      out.indexOf('DELTA-CONTEXT') < out.indexOf(CHANGES_SINCE_LAST_REVIEW_OUTPUT_REMINDER),
    );
    assert.ok(out.endsWith(CHANGES_SINCE_LAST_REVIEW_OUTPUT_REMINDER));
    assert.match(CHANGES_SINCE_LAST_REVIEW_OUTPUT_REMINDER, /single top-level key\s+"summary"/);
  });
});

describe('REVIEW_PROMPT', () => {
  it('does not let repository guidance trigger project command execution', () => {
    assert.match(REVIEW_PROMPT, /not\s+as authorization to execute commands/);
    assert.match(REVIEW_PROMPT, /Do not run repository code or project\s+commands/);
    assert.match(REVIEW_PROMPT, /including tests, linters, typecheckers, builds/);
    assert.match(REVIEW_PROMPT, /only for read-only\s+repository exploration/);
    assert.match(REVIEW_PROMPT, /use the provided check-status summary when\s+available/);
    assert.match(
      REVIEW_PROMPT,
      /Do not report a violation merely because you did not execute a\s+command/,
    );
  });

  it('anchors the claims pass to linked issues with a material-drift bar', () => {
    assert.match(REVIEW_PROMPT, /"## Linked issues" context section/);
    assert.match(REVIEW_PROMPT, /only material drift/i);
  });

  it('uses a concrete example instead of union syntax in the schema', () => {
    assert.doesNotMatch(REVIEW_PROMPT, /"P0" \| "P1"/);
    assert.doesNotMatch(REVIEW_PROMPT, /"high" \| "medium"/);
    assert.match(REVIEW_PROMPT, /Field constraints:/);
    assert.match(REVIEW_PROMPT, /"severity": "P1"/);
  });

  it('keeps unverified framework behavior advisory', () => {
    assert.match(REVIEW_PROMPT, /## Claims about external framework behavior/);
    assert.match(REVIEW_PROMPT, /how the library is USED, not its internal semantics/);
    assert.match(REVIEW_PROMPT, /Never state an\s+unverified library behavior as fact/);
    assert.match(REVIEW_PROMPT, /concrete potential failure to verify/);
    assert.match(REVIEW_PROMPT, /keep severity advisory/);
    assert.match(REVIEW_PROMPT, /Do not search the web\s+or download packages/);
    assert.match(REVIEW_PROMPT, /repository's declared\s+versions/);
    assert.match(REVIEW_PROMPT, /Do not infer authorship or generation/);
  });

  it('instructs titles to wrap code identifiers in backticks', () => {
    assert.match(REVIEW_PROMPT, /headline; wrap code identifiers/);
    assert.match(REVIEW_PROMPT, /in backticks, like the body/);
    // the example title must demonstrate the convention, not just state it
    assert.match(REVIEW_PROMPT, /"title": "`refund\(\)`/);
  });

  it('does not ask the main review for addressed prior comments', () => {
    assert.doesNotMatch(REVIEW_PROMPT, /addressedPriorComments/);
    assert.doesNotMatch(REVIEW_PROMPT, /addressed_by_commit/);
  });

  it('defers prior-thread handling to the canonical rules block', () => {
    // The detailed declined-thread rules live in formatPriorJbotThreadsForPrompt,
    // stated exactly once next to the thread data.
    assert.doesNotMatch(REVIEW_PROMPT, /intentionally declined/);
    assert.doesNotMatch(REVIEW_PROMPT, /Not applied/);
    assert.match(REVIEW_PROMPT, /canonical rules/i);
  });

  it('explains how the wrapper uses the output', () => {
    assert.match(REVIEW_PROMPT, /## How your output is used/);
    assert.match(REVIEW_PROMPT, /validated against the PR diff/);
  });

  it('keeps the line rule next to the field it governs', () => {
    assert.doesNotMatch(REVIEW_PROMPT, /## Rules for lines/);
    assert.match(REVIEW_PROMPT, /ADDED by this PR/);
  });

  it('resolves the thoroughness/scope tension with one directive', () => {
    assert.doesNotMatch(REVIEW_PROMPT, /shortest context/);
    assert.match(REVIEW_PROMPT, /Do not explore code unrelated to the diff/);
  });

  it('tells the model to escape newlines inside JSON string values', () => {
    assert.match(REVIEW_PROMPT, /escape newlines inside string values as \\n/);
  });

  it('reviews architecture as a first-class dimension', () => {
    assert.match(REVIEW_PROMPT, /## Architecture and design/);
    assert.match(REVIEW_PROMPT, /"architecture"/);
    assert.match(REVIEW_PROMPT, /Architecture notes/);
  });

  it('groups the summary by default (multi-theme), model names the groups, omits empties', () => {
    const flat = REVIEW_PROMPT.replace(/\s+/g, ' ');
    assert.match(flat, /bullets under short bold category headers you choose/);
    assert.match(flat, /whenever the summary covers more than one theme/);
    assert.match(flat, /pick whatever names fit/);
    assert.match(flat, /omit empty categories/);
  });

  it('focuses the summary on issues and forbids narrating clean code', () => {
    const flat = REVIEW_PROMPT.replace(/\s+/g, ' ');
    assert.match(flat, /focus on issues and material risks only/i);
    assert.match(flat, /Do NOT narrate files that are fine/i);
    assert.match(flat, /return an empty string/i);
  });

  it('demands full-PR scope on every run, never delta-only review', () => {
    assert.match(REVIEW_PROMPT, /ALWAYS review the COMPLETE pull request/);
    assert.match(REVIEW_PROMPT, /Never limit your\s+review to the most recent commit/);
    assert.match(REVIEW_PROMPT, /governs the "summary" field ONLY/);
    assert.doesNotMatch(REVIEW_PROMPT, /only add comments when new commits/);
  });

  it('includes a mandatory per-file coverage protocol', () => {
    assert.match(REVIEW_PROMPT, /## Mandatory coverage protocol/);
    assert.match(REVIEW_PROMPT, /UNCHANGED code elsewhere in the file or repo/);
    assert.match(REVIEW_PROMPT, /non-ASCII\s+input/);
  });

  it('verifies the PR description and docs against the implementation', () => {
    assert.match(REVIEW_PROMPT, /## Verify the PR's own claims/);
    assert.match(REVIEW_PROMPT, /documented behavior that the code does not implement/);
  });

  it('teaches the missed-bug shapes via calibration examples', () => {
    // Structural: five numbered examples exist, including at least one
    // negative example (a non-finding). Avoids pinning example prose.
    const section = REVIEW_PROMPT.split('## Calibration examples')[1]?.split('\n## ')[0] ?? '';
    const numberedExamples = section.match(/^\d+\.\s/gm) ?? [];
    assert.equal(numberedExamples.length, 5);
    assert.match(section, /→ no finding/);
  });

  it('allows line 0 for file-level findings on changed files', () => {
    assert.match(REVIEW_PROMPT, /or 0 for a\s+file-level finding on a changed file/);
  });

  it('permits investigation beyond embedded hunks and dependency hops', () => {
    assert.equal(
      (EMBEDDED_FIRST_REVIEW_PROMPT.match(/^## Repository exploration policy$/gm) ?? []).length,
      1,
    );
    assert.match(EMBEDDED_FIRST_REVIEW_PROMPT, /Follow dependencies beyond the first hop/);
    assert.match(EMBEDDED_FIRST_REVIEW_PROMPT, /Continue paginated or truncated\s+results/);
    assert.doesNotMatch(
      EMBEDDED_FIRST_REVIEW_PROMPT,
      /Use repository tools only|one dependency hop by default/,
    );
    assert.match(EMBEDDED_FIRST_REVIEW_PROMPT, /Do not keep exploring solely for completeness/);
    assert.match(REVIEW_PROMPT, /Missing evidence is a reason to investigate further/);
  });
});

describe('REVIEW_LENSES', () => {
  it('assigns each lens a specialist investigation', () => {
    assert.ok(Object.keys(REVIEW_LENSES).includes('interactions'));
    assert.ok(Object.keys(REVIEW_LENSES).includes('integrity'));
    for (const lens of Object.values(REVIEW_LENSES)) {
      assert.match(lens, /## Review lens for this pass/);
      assert.match(lens, /Own /);
      assert.match(lens, /do not run/i);
    }
  });

  it('adds a frontend lens for render/state bugs the other lenses miss', () => {
    assert.ok(Object.keys(REVIEW_LENSES).includes('frontend'));
    assert.match(REVIEW_LENSES.frontend, /derived state/i);
    assert.match(REVIEW_LENSES.frontend, /refetch/i);
  });

  it('integrity lens treats vendored third-party content as a supply-chain risk', () => {
    // Counters the "used only as a CSS mask, so it is safe" dismissal that let
    // an unsanitized vendored-SVG supply-chain risk slip through.
    assert.match(REVIEW_LENSES.integrity, /supply-chain|third-party/i);
    assert.match(REVIEW_LENSES.integrity, /served|bundled|mask/i);
  });

  it('drops repository-read instructions from a lens when the backend has no tools', () => {
    const withTools = assembleReviewPrompt('CTX', '', REVIEW_LENSES.interactions, true, true);
    const noTools = assembleReviewPrompt('CTX', '', REVIEW_LENSES.interactions, true, true, {
      toolsAvailable: false,
    });
    assert.match(withTools, /targeted reads of\s+callers/);
    assert.match(withTools, /Batch independent searches/);
    assert.doesNotMatch(noTools, /targeted reads|Batch independent searches|file reads/);
    assert.match(noTools, /No repository reads are available/);
    assert.doesNotMatch(noTools, /## Command policy/);
    assert.match(noTools, /did not execute a\s+command/);
    assert.match(withTools, /## Command policy/);
    // Covers the shared severity/claim policies too, not only the lens addendum.
    assert.match(noTools, /instructions or the lens below say to read, follow, grep, or inspect/);
    assert.match(noTools, /"investigate"/);
    assert.ok(noTools.trimEnd().endsWith(REVIEW_OUTPUT_REMINDER.trimEnd()));
    assert.equal(
      assembleReviewPrompt('CTX', '', '', true, true, { toolsAvailable: false }),
      assembleReviewPrompt('CTX', '', '', true, true),
    );
  });

  it('leads with the shared context under the shared-prefix arm and keeps the reminder last', () => {
    const control = assembleReviewPrompt('CTX-BLOCK', 'GUIDE', REVIEW_LENSES.frontend, true, true);
    const prompt = assembleReviewPrompt('CTX-BLOCK', 'GUIDE', REVIEW_LENSES.frontend, true, true, {
      contextFirst: true,
    });
    assert.ok(!control.startsWith('CTX-BLOCK'));
    assert.ok(prompt.startsWith('CTX-BLOCK'));
    const at = (needle: string) => {
      const index = prompt.indexOf(needle);
      assert.ok(index >= 0, `missing ${needle}`);
      return index;
    };
    assert.ok(at('## Repository review guidelines') < at('## Command policy'));
    assert.ok(at('## Command policy') < at(REVIEW_LENSES.frontend));
    assert.ok(prompt.trimEnd().endsWith(REVIEW_OUTPUT_REMINDER.trimEnd()));
    // The instructions still say "below" for sections that now sit above them.
    assert.ok(at('## Repository review guidelines') < at('appear above these instructions'));
    assert.ok(at('appear above these instructions') < at('## Command policy'));
    assert.doesNotMatch(control, /appear above these instructions/);
    // Only PR-context references flip; instruction sections keep their own order.
    assert.match(prompt, /keep their stated order/);
    assert.match(prompt, /summary instructions/);
    assert.match(
      assembleReviewPrompt('CTX-BLOCK', '', '', true, true, { contextFirst: true }),
      /appear above these instructions/,
    );
  });

  it('keeps each specialist in its role without losing evidence rules or tail ordering', () => {
    for (const lens of Object.values(REVIEW_LENSES)) {
      for (const embeddedFirst of [false, true]) {
        const prompt = assembleReviewPrompt(
          'PR_CONTEXT_SENTINEL',
          'GUIDELINES_SENTINEL',
          lens,
          false,
          embeddedFirst,
        );
        assert.match(prompt, /COMPLETE\s+base\.\.\.head diff/);
        assert.match(prompt, /callers, definitions/);
        assert.equal((prompt.match(/^## Repository exploration policy$/gm) ?? []).length, 1);
        assert.equal(prompt.includes('Start with targeted reads'), embeddedFirst);
        assert.equal(prompt.includes('use the git diff command identified'), !embeddedFirst);
        assert.doesNotMatch(prompt, /Read every changed hunk to identify affected contracts/);
        assert.match(prompt, /Return findings within this lens/);
        assert.match(prompt, /Batch independent searches or file reads/);
        assert.match(prompt, /never batch a dependent lookup/i);
        assert.doesNotMatch(prompt, /Still report any other clear bug/);
        assert.match(prompt, /Do not modify files/);
        assert.match(prompt, /Do not run repository code/);
        assert.match(prompt, /Never state an\s+unverified library behavior as fact/);
        assert.match(prompt, /Cite only locations you actually inspected/);
        assert.match(prompt, /"summary": return an empty string/);
        assert.doesNotMatch(
          prompt,
          /## Mandatory coverage protocol|## Calibration examples|## Architecture and design/,
        );
        assert.ok(prompt.indexOf('GUIDELINES_SENTINEL') < prompt.indexOf('PR_CONTEXT_SENTINEL'));
        const lensIndex = prompt.indexOf('## Review lens for this pass');
        assert.ok(lensIndex > prompt.indexOf('PR_CONTEXT_SENTINEL'));
        assert.ok(lensIndex < prompt.indexOf('## Final output reminder'));
        assert.ok(prompt.endsWith(REVIEW_OUTPUT_REMINDER));
      }
    }
    assert.match(REVIEW_LENSES.interactions, /Own producer\/consumer contracts/);
    assert.match(REVIEW_LENSES.frontend, /Own observable UI behavior/);
    assert.match(REVIEW_LENSES.integrity, /Own trust boundaries and durable-state integrity/);
    assert.ok(assembleReviewPrompt('PR', '', 'Custom focus').startsWith(REVIEW_PROMPT));
  });
});

describe('selectLensKeys', () => {
  it('rations the base lenses by pass count', () => {
    assert.deepEqual(selectLensKeys(1), []);
    assert.deepEqual(selectLensKeys(2), ['interactions']);
    assert.deepEqual(selectLensKeys(3), ['interactions', 'integrity']);
  });

  it('adds the frontend lens (content-triggered) when the PR changes frontend files', () => {
    // Runs IN ADDITION to the rationed lenses — never displacing integrity, and
    // without needing a higher pass count.
    assert.deepEqual(selectLensKeys(2, ['apps/web/src/pages/History.tsx']), [
      'interactions',
      'frontend',
    ]);
    assert.deepEqual(selectLensKeys(3, ['apps/web/src/pages/History.tsx']), [
      'interactions',
      'integrity',
      'frontend',
    ]);
    // A frontend .ts file (no JSX) under a frontend path counts too — same
    // trigger as the frontend-workflow playbook (path + name + extension).
    assert.deepEqual(selectLensKeys(3, ['apps/web/src/lib/api.ts']), [
      'interactions',
      'integrity',
      'frontend',
    ]);
  });

  it('does not add the frontend lens for non-frontend PRs', () => {
    assert.deepEqual(selectLensKeys(3, ['src/server/api.ts']), ['interactions', 'integrity']);
    assert.deepEqual(
      selectLensKeys(3, [
        'apps/api/client/http.ts',
        'libs/core-ledger-shared/src/quickbooks/client/quickbooks-api.client.spec.ts',
        'libs/core-ledger-shared/src/quickbooks/client/quickbooks-api.client.ts',
        'packages/sdk/client/http.ts',
        'packages/sdk/src/client/http.ts',
        'libs/modules/src/agent-view/config/agent-view.config.ts',
        'libs/modules/src/agent-view/repository/read-agent-view.repository.ts',
        'libs/modules/src/agent-view/service/agent-view-product.service.ts',
      ]),
      ['interactions', 'integrity'],
    );
  });

  it('respects passes=1 (no lenses at all) even on a frontend PR', () => {
    // passes=1 is the explicit "single cheap read, no extra sessions" mode.
    assert.deepEqual(selectLensKeys(1, ['apps/web/src/pages/History.tsx']), []);
  });

  it('is safe at the extremes', () => {
    assert.deepEqual(selectLensKeys(0), []);
    assert.deepEqual(selectLensKeys(-5), []);
    assert.deepEqual(selectLensKeys(99), ['interactions', 'integrity']);
    assert.deepEqual(selectLensKeys(99, ['a.tsx']), ['interactions', 'integrity', 'frontend']);
  });

  it('suppresses the frontend lens for a test-only change', () => {
    // Mirrors the playbook suppression: a `.test.tsx`-only PR has no
    // render/state surface for the frontend lens to add.
    const testShape = { testOnly: true, largeDeletion: false, dependencyManifestChange: false };
    assert.deepEqual(selectLensKeys(3, ['src/components/Invoice.test.tsx'], testShape), [
      'interactions',
      'integrity',
    ]);
    // Without the test-only shape the same file still triggers the lens.
    assert.deepEqual(selectLensKeys(2, ['src/components/Invoice.test.tsx']), [
      'interactions',
      'frontend',
    ]);
  });
});

describe('FINDING_VERIFICATION_PROMPT', () => {
  it('frames the verifier as adversarial with a refute-by-default stance', () => {
    assert.match(FINDING_VERIFICATION_PROMPT, /default position is\s+that each finding is WRONG/);
    assert.match(FINDING_VERIFICATION_PROMPT, /Do not propose new findings/);
  });

  it('asks every tool-using auxiliary pass to batch independent reads', () => {
    for (const prompt of [
      FINDING_VERIFICATION_PROMPT,
      GUIDELINE_COMPLIANCE_PROMPT,
      ADDRESSED_PRIOR_COMMENTS_PROMPT,
    ])
      assert.match(prompt, /Batch independent searches or file reads in one tool turn/);
  });

  it('uses concrete example verdicts instead of union syntax in the schema', () => {
    assert.doesNotMatch(FINDING_VERIFICATION_PROMPT, /"confirmed" \| "refuted"/);
    assert.match(FINDING_VERIFICATION_PROMPT, /"verdict": "confirmed"/);
    assert.match(FINDING_VERIFICATION_PROMPT, /Field constraints:/);
  });

  it('keeps uncertain verdicts in diagnostics and out of PR comments', () => {
    assert.match(FINDING_VERIFICATION_PROMPT, /withheld from PR comments/);
    assert.match(FINDING_VERIFICATION_PROMPT, /quote the decisive source expression/);
  });

  it('settles only what the PR must state from its description, once per prompt', () => {
    const finding = { path: 'a.ts', line: 1, severity: 'P2', title: 't', body: 'b' };
    for (const singleShot of [false, true]) {
      const prompt = assembleFindingVerificationPrompt(
        'ctx',
        [finding, { ...finding, prStatementRule: true }],
        singleShot,
      );
      assert.equal(prompt.split('"basis": "description"').length, 2);
      assert.equal(prompt.split('PR statement rule: judge').length, 2);
      assert.match(prompt, /uncertain when the description is marked\s+truncated/);
      assert.match(prompt, /never settles what\s+code does/);
      // A batch citing no such rule is never offered the basis.
      assert.doesNotMatch(
        assembleFindingVerificationPrompt('ctx', [finding], singleShot),
        /"basis": "description"/,
      );
    }
  });

  it('abstains on unverifiable third-party framework-internal premises', () => {
    assert.match(FINDING_VERIFICATION_PROMPT, /load-bearing premise/);
    assert.match(FINDING_VERIFICATION_PROMPT, /library\/framework behaves internally/);
    assert.match(FINDING_VERIFICATION_PROMPT, /do not "confirm" such a finding from priors/);
  });
});

describe('assembleFindingVerificationPrompt', () => {
  const findings = [
    { path: 'src/a.ts', line: 12, severity: 'P1', title: 'Title A', body: 'Body A' },
    { path: 'src/b.ts', line: 0, severity: 'P2', title: 'Title B', body: 'Body B' },
  ];

  it('numbers findings by index and places the reminder last', () => {
    const prompt = assembleFindingVerificationPrompt('PR_CONTEXT_SENTINEL', findings);

    assert.ok(prompt.startsWith(FINDING_VERIFICATION_PROMPT));
    assert.ok(prompt.endsWith(VERIFICATION_OUTPUT_REMINDER));
    assert.match(prompt, /### Finding 0/);
    assert.match(prompt, /### Finding 1/);
    assert.ok(prompt.indexOf('PR_CONTEXT_SENTINEL') < prompt.indexOf('### Finding 0'));
    assert.doesNotMatch(prompt, /Tentative candidate|Confirming tentative candidates/);
    const tentative = assembleFindingVerificationPrompt('CTX', [
      { ...findings[0], kind: 'investigate', confidence: 'low' },
    ]);
    assert.match(tentative, /Tentative candidate/);
    assert.match(tentative, /"finding" is REQUIRED/);
    assert.match(tentative, /"finding": \{/);
    assert.ok(tentative.endsWith(VERIFICATION_OUTPUT_REMINDER));
    const proof = assembleFindingVerificationPrompt('PR_CONTEXT_SENTINEL', findings, false, true);
    assert.match(proof, /Verification proof requirement[^]*PR_CONTEXT_SENTINEL/);
    assert.ok(proof.endsWith(VERIFICATION_OUTPUT_REMINDER));
    assert.doesNotMatch(prompt, /Verification proof requirement/);
  });

  it('renders line-0 findings as file-level locations', () => {
    const block = formatFindingsForVerification(findings);

    assert.match(block, /Location: src\/a\.ts:12/);
    assert.match(block, /Location: src\/b\.ts\n/);
  });

  it('cites the evidence quote to the verifier when a finding carries one, and omits it otherwise', () => {
    const block = formatFindingsForVerification([
      { path: 'a.ts', line: 1, severity: 'P1', title: 'T', body: 'B', evidence: 'return x - tax;' },
      { path: 'b.ts', line: 2, severity: 'P2', title: 'T2', body: 'B2' },
    ]);

    assert.match(block, /Cited line: return x - tax;/);
    assert.equal(
      block.match(/Cited line:/g)?.length,
      1,
      'only the finding with evidence cites a line',
    );
  });

  it('defaults to the agentic prompt that can read the checkout', () => {
    assert.match(
      assembleFindingVerificationPrompt('CTX', findings),
      /for anything else a finding depends on/,
    );
  });

  it('single-shot mode judges from the diff and forbids browsing, keeping discipline', () => {
    const prompt = assembleFindingVerificationPrompt('CTX', findings, true);

    assert.match(prompt, /NOT browsing the repository/);
    assert.doesNotMatch(prompt, /for anything else a finding depends on/);
    // preserves the adversarial refute-by-default + framework-abstention discipline
    assert.match(prompt, /each finding is WRONG/);
    assert.match(prompt, /library\/framework behaves internally/);
    assert.match(prompt, /withheld from PR comments/);
    assert.match(prompt, /quote the decisive source expression/);
    // still lists findings and ends with the recency reminder
    assert.match(prompt, /### Finding 0/);
    assert.ok(prompt.endsWith(VERIFICATION_OUTPUT_REMINDER));
  });
});

describe('assembleReviewPrompt', () => {
  it('places the output reminder after all dynamic context', () => {
    const prompt = assembleReviewPrompt('PR_CONTEXT_SENTINEL', 'GUIDELINES_SENTINEL');

    assert.ok(prompt.startsWith(REVIEW_PROMPT));
    assert.ok(prompt.endsWith(REVIEW_OUTPUT_REMINDER));
    assert.ok(prompt.indexOf('GUIDELINES_SENTINEL') < prompt.indexOf('PR_CONTEXT_SENTINEL'));
    assert.ok(prompt.indexOf('PR_CONTEXT_SENTINEL') < prompt.indexOf('## Final output reminder'));
  });

  it('selects the embedded-first prompt only when explicitly enabled', () => {
    const control = assembleReviewPrompt('PR', '', '', false);
    const treatment = assembleReviewPrompt('PR', '', '', false, true);

    assert.ok(control.startsWith(REVIEW_PROMPT));
    assert.match(control, /starting point, not the boundary/i);
    assert.doesNotMatch(control, /## Repository exploration policy/);
    assert.ok(treatment.startsWith(EMBEDDED_FIRST_REVIEW_PROMPT));
    assert.match(treatment, /## Repository exploration policy/);
    assert.ok(treatment.endsWith(REVIEW_OUTPUT_REMINDER));
  });

  it('omits the guidelines section when guidelines are empty', () => {
    const prompt = assembleReviewPrompt('PR_CONTEXT_SENTINEL', '');

    assert.doesNotMatch(prompt, /## Repository review guidelines/);
  });

  it('omits the evidence instruction by default — byte-identical to the pre-F12 prompt', () => {
    const withoutFlag = assembleReviewPrompt('PR', 'G', 'LENS');
    const explicitlyOff = assembleReviewPrompt('PR', 'G', 'LENS', false);

    assert.equal(withoutFlag, explicitlyOff, 'default equals evidenceQuotes=false');
    assert.doesNotMatch(withoutFlag, /## Evidence field/);
  });

  it('appends the evidence instruction before the output reminder when enabled', () => {
    const prompt = assembleReviewPrompt('PR_CONTEXT_SENTINEL', '', 'LENS', true);

    assert.match(prompt, /## Evidence field/);
    // Evidence instruction sits after the lens but before the reminder (invariant #5).
    assert.ok(prompt.indexOf('LENS') < prompt.indexOf('## Evidence field'));
    assert.ok(prompt.indexOf('## Evidence field') < prompt.indexOf('## Final output reminder'));
    assert.ok(prompt.endsWith(REVIEW_OUTPUT_REMINDER));
  });
});

describe('assembleAddressedPriorCommentsPrompt', () => {
  it('places its own output reminder last', () => {
    const prompt = assembleAddressedPriorCommentsPrompt('PR_CONTEXT_SENTINEL');

    assert.ok(prompt.startsWith(ADDRESSED_PRIOR_COMMENTS_PROMPT));
    assert.match(prompt, /## Final output reminder/);
    assert.ok(prompt.indexOf('PR_CONTEXT_SENTINEL') < prompt.indexOf('## Final output reminder'));
  });

  it('retains the complete supplied diff and thread disclosures in the focused context', () => {
    const diff =
      '## Diff\ncaller.ts: calls validate\nvalidator.ts: rejects invalid input\n[omitted 2 files]';
    const context = buildAddressedPriorCommentsContext({
      diffScope: 'Base: base\nHead: head\ngit diff base...head',
      commits: '## Commits\n- abc1234 fix validation\n(and 3 more commits not listed.)',
      threads: '## Prior threads\nthread-1: caller.ts:2\nNot applied\nShowing 1 of 2 threads.',
      diff,
    });
    assert.ok(context.startsWith(UNTRUSTED_PR_CONTENT_NOTE));
    assert.match(context, /git diff base\.\.\.head/);
    assert.match(context, /abc1234 fix validation/);
    assert.match(context, /3 more commits not listed/);
    assert.match(context, /thread-1: caller.ts:2\nNot applied\nShowing 1 of 2 threads/);
    assert.ok(context.endsWith(diff));
  });
});

describe('ADDRESSED_PRIOR_COMMENTS_PROMPT', () => {
  it('uses camelCase schema keys consistently', () => {
    assert.match(ADDRESSED_PRIOR_COMMENTS_PROMPT, /"addressedByCommit"/);
    assert.doesNotMatch(ADDRESSED_PRIOR_COMMENTS_PROMPT, /addressed_by_commit/);
    assert.doesNotMatch(ADDRESSED_PRIOR_COMMENTS_PROMPT, /"note"/);
    assert.match(
      ADDRESSED_PRIOR_COMMENTS_PROMPT,
      /Missing or truncated evidence is not proof of a fix/,
    );
  });
});

describe('GUIDELINE_COMPLIANCE_PROMPT', () => {
  it('does not let repository guidance trigger project command execution', () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /not\s+as authorization to execute commands/);
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /Do not run repository code or project\s+commands/);
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /only for read-only\s+repository exploration/);
    assert.match(
      GUIDELINE_COMPLIANCE_PROMPT,
      /Do not report a violation merely because you did not execute a\s+command/,
    );
  });

  it('requires citing the violated rule in every finding', () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /MUST quote the specific written rule/);
  });

  it('backticks the document name in the example finding title, per the shared title rule', () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /violates `TECHNICAL_STANDARDS\.md`/);
  });

  it("rates by the repository's own severity levels, P0 only where they define it", () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /documents define severity levels, "P0" included/);
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /Do not use "P0" unless the documents define it/);
    assert.match(
      REVIEW_PROMPT,
      /own severity levels, those replace\s+this table for every finding/,
    );
    assert.match(
      GUIDELINE_COMPLIANCE_PROMPT,
      /only rate a convention or\s+test-style finding, use that rating/,
    );
    assert.match(
      GUIDELINE_COMPLIANCE_PROMPT,
      /never\s+rate a bug, security, or data-loss risk\s+below its impact/,
    );
  });

  it('forbids inventing rules that are not written down', () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /Do not invent rules/);
  });

  it('tells the auditor to read listed referenced docs', () => {
    assert.match(GUIDELINE_COMPLIANCE_PROMPT, /read every listed doc/);
  });
});

describe('assembleGuidelineCompliancePrompt', () => {
  it('places guidelines before context and the reminder last', () => {
    const prompt = assembleGuidelineCompliancePrompt('PR_CONTEXT_SENTINEL', 'GUIDELINES_SENTINEL');

    assert.ok(prompt.startsWith(GUIDELINE_COMPLIANCE_PROMPT));
    assert.ok(prompt.endsWith(GUIDELINE_COMPLIANCE_OUTPUT_REMINDER));
    assert.ok(prompt.indexOf('GUIDELINES_SENTINEL') < prompt.indexOf('PR_CONTEXT_SENTINEL'));
  });

  it('omits the guidelines section when they are embedded in the context', () => {
    const prompt = assembleGuidelineCompliancePrompt('PR_CONTEXT_SENTINEL', '');

    assert.doesNotMatch(prompt, /## Repository review guidelines/);
  });
});

describe('buildShardAssignmentBlock', () => {
  const block = buildShardAssignmentBlock(['src/a.ts', 'src/b.ts'], 1, 3);

  it('lists the assigned files and the shard position', () => {
    assert.match(block, /## Your assigned files/);
    assert.match(block, /has 3 tasks; you are reviewer 2/);
    assert.match(block, /- src\/a\.ts/);
    assert.match(block, /- src\/b\.ts/);
  });

  it('restricts anchoring, never reasoning scope', () => {
    assert.match(block, /Anchor findings ONLY in your assigned files/);
    assert.match(block, /interactions with unchanged code and with OTHER changed files/);
    assert.match(block, /full checkout and the complete changed-file list are available/);
  });

  it('uses the exploration policy for embedded-first shards', () => {
    const control = buildShardAssignmentBlock(['src/a.ts'], 0, 2, false);
    const treatment = buildShardAssignmentBlock(['src/a.ts'], 0, 2, true);

    assert.match(control, /follow symbols wherever they lead/);
    assert.doesNotMatch(control, /repository exploration policy/);
    assert.match(treatment, /Follow dependencies as far as needed/);
    assert.match(treatment, /Apply the repository exploration policy/);
    assert.doesNotMatch(treatment, /wherever they lead/);
  });

  it('scopes the summary verdict to own files and forbids shard/assignment vocab', () => {
    assert.match(block, /report only issues you found in your assigned files/i);
    assert.match(block, /return an empty string if you found none/i);
    assert.match(block, /do not narrate clean files/i);
    assert.match(block, /do not restate PR-wide observations/i);
    assert.match(block, /Review of assigned files/); // named as a banned title
    assert.match(block, /merged into one shared review comment/i);
  });
});

describe('buildReviewFocusBlock', () => {
  it('does not restate playbook-covered concerns in the focus checklist', () => {
    const block = buildReviewFocusBlock([
      'apps/api/src/routes/router.ts',
      'src/db/migrations/001_add_index.sql',
      'src/components/Invoice.tsx',
      'infra/main.tf',
      '.github/workflows/ci.yml',
    ]);

    // The path-keyed playbooks are selected for these files...
    assert.match(block, /### Contract\/API review \(contract-api\)/);
    assert.match(block, /### Persistence\/data review \(backend-data\)/);
    assert.match(block, /### Frontend\/workflow review \(frontend-workflow\)/);
    assert.match(block, /### Infra\/ops review \(infra-ops\)/);
    // ...so the focus checklist must not restate the items those playbooks
    // already cover (every dropped item, not just API/server).
    for (const dropped of [
      /API\/server:/,
      /Data:/,
      /Infra\/ops:/,
      /Frontend:/,
      /External\/tooling:/,
    ]) {
      assert.doesNotMatch(block, dropped);
    }
  });

  it('keeps the security focus item, which no playbook covers', () => {
    const block = buildReviewFocusBlock(['src/auth/session.ts']);

    assert.match(block, /## Relevant review focus/);
    assert.match(block, /Security: privilege/);
  });

  it('emphasizes removal safety for a large deletion', () => {
    const block = buildReviewFocusBlock(['src/legacy.ts'], {
      testOnly: false,
      largeDeletion: true,
      dependencyManifestChange: false,
    });

    assert.match(block, /Large deletion:/);
  });

  it('emphasizes supply-chain scrutiny for a dependency manifest change', () => {
    const block = buildReviewFocusBlock(['package.json'], {
      testOnly: false,
      largeDeletion: false,
      dependencyManifestChange: true,
    });

    assert.match(block, /Dependency manifest:/);
  });

  it('suppresses non-core playbooks for a test-only change', () => {
    const block = buildReviewFocusBlock(['src/components/Invoice.test.tsx'], {
      testOnly: true,
      largeDeletion: false,
      dependencyManifestChange: false,
    });

    assert.match(block, /### Code review core \(code-review-core\)/);
    assert.doesNotMatch(block, /frontend-workflow/);
  });

  it('falls back to a general focus item when nothing specific applies', () => {
    const block = buildReviewFocusBlock(['src/util/helpers.ts']);

    assert.match(block, /General correctness:/);
  });
});

describe('buildContextTrimNotice', () => {
  it('names the dropped blocks and stays empty when nothing dropped', () => {
    assert.equal(buildContextTrimNotice([]), '');
    assert.match(
      buildContextTrimNotice(['blast radius', 'summary scope']),
      /blast radius, summary scope/,
    );
  });
});

describe('buildRulesOnlyTestsContext', () => {
  it('names its files, overrides coverage for them, and stays within budget', () => {
    assert.equal(buildRulesOnlyTestsContext([]), '');
    const context = buildRulesOnlyTestsContext(['a.spec.ts']);
    assert.match(context, /^## Rules-only test files/);
    assert.match(context, /overrides the coverage protocol[^\n]*\na\.spec\.ts$/);
    const paths = Array.from(
      { length: 400 },
      (_, i) => `test/${String(i).padStart(3, '0')}/${'x'.repeat(46)}.spec.ts`,
    );
    const list = buildRulesOnlyTestsContext(paths).split('these files.\n')[1];
    assert.ok(Buffer.byteLength(list) <= 8192);
    assert.match(list, /Rules-only test file list truncated/);
  });
});

describe('context pack prompt', () => {
  it('leaves what to read to the model on pack pages and keeps the other prompts', () => {
    assert.equal(
      (CONTEXT_PACK_REVIEW_PROMPT.match(/^## Repository exploration policy$/gm) ?? []).length,
      1,
    );
    assert.match(CONTEXT_PACK_REVIEW_PROMPT, /decide for yourself what,\s+if anything, you need/);
    assert.match(CONTEXT_PACK_REVIEW_PROMPT, /do not run git diff for this page's files/);
    for (const directive of [
      /Start with targeted reads of\s+callers/,
      /find its callers and\s+callees/,
      /Missing evidence is a reason/,
      /read the caller, check/,
      /search the repo for an/,
      /beyond the first hop/,
    ])
      assert.doesNotMatch(CONTEXT_PACK_REVIEW_PROMPT, directive);
    assert.match(EMBEDDED_FIRST_REVIEW_PROMPT, /find its callers and\s+callees/);
    // Backends that deny every tool are not offered the checkout.
    const noTools = assembleReviewPrompt('ctx', '', '', false, true, {
      contextPack: true,
      toolsAvailable: false,
    });
    assert.match(noTools, /No repository reads are available/);
    assert.doesNotMatch(noTools, /available through tools/);
    assert.ok(
      assembleReviewPrompt('ctx', '', '', false, true, { contextPack: true }).startsWith(
        CONTEXT_PACK_REVIEW_PROMPT,
      ),
    );
  });

  it('renders rows with diff pointers and truncation markers, lists, and the omitted list', () => {
    assert.equal(
      formatContextPackItem({
        slice: 'surrounding',
        path: 'a.ts',
        label: 'A.run',
        rows: [
          [1, 'run() {'],
          [2, '  x();'],
          [6, '}'],
        ],
        end: 8,
        inDiff: new Set([3, 4, 5]),
        otherPages: [1, 2, 6],
      }),
      [
        '#### a.ts:1-8 (A.run; changed on another page: 1-2, 6)',
        '1: run() {',
        '2:   x();',
        "[lines 3-5: in this page's diff]",
        '6: }',
        '[lines 7-8 omitted]',
      ].join('\n'),
    );
    assert.equal(
      formatContextPackItem({
        slice: 'directories',
        path: '',
        label: '',
        rows: [],
        list: { kind: 'directory', subject: 'src', entries: ['a.ts*', 'lib/'] },
      }),
      '- src/: a.ts*, lib/',
    );
    assert.equal(
      formatContextPackItem({
        slice: 'changes',
        path: 'b.ts',
        label: '',
        rows: [],
        diff: '@@ -1 +1 @@\n1 +x',
      }),
      '#### b.ts\n```diff\n@@ -1 +1 @@\n1 +x\n```',
    );
    const pack = formatContextPack({
      items: [],
      omitted: [{ slice: 'callers', path: 'b.ts', label: '', rows: [[9, 'x']] }],
      uncollected: 1,
    });
    assert.match(pack, /^## Context pack/);
    assert.doesNotMatch(pack, /re-read/);
    assert.match(pack, /not evidence that none\s+exist/);
    assert.match(
      pack,
      /### Omitted\n- 1 item\(s\) not collected within the pack's time and file limits\n- b\.ts:9-9 \(callers\)/,
    );
    const capped = formatContextPack({
      items: [],
      omitted: Array.from({ length: 80 }, () => ({
        slice: 'callers' as const,
        path: `${'a'.repeat(60)}.ts`,
        label: '',
        rows: [[1, 'x']] as [number, string][],
      })),
      uncollected: 0,
    });
    const omittedSection = capped.slice(capped.indexOf('### Omitted'));
    assert.ok(Buffer.byteLength(omittedSection, 'utf8') < 2048 + 40);
    assert.match(omittedSection, /\n- \+\d+ more$/);
  });
});

describe('compactReviewPageContexts', () => {
  it('shares one compaction decision; only compliance pages keep the usage list', () => {
    const join = (...parts: string[]) => parts.filter(Boolean).join('\n\n');
    const usage = `## Changed symbol usage\n${'- `total` is used by consumer.ts\n'.repeat(30)}`;
    const exploration = '## Exploration evidence\nEXPLORED';
    // The large core is just over the threshold with the usage list and under it without.
    const fill =
      16 * 1024 +
      10 -
      Buffer.byteLength(join(UNTRUSTED_PR_CONTENT_NOTE, '## Metadata', usage, exploration));
    for (const filler of [0, fill]) {
      const metadata = `## Metadata${'x'.repeat(filler)}`;
      const pages = compactReviewPageContexts({
        core: join(UNTRUSTED_PR_CONTENT_NOTE, metadata, usage, exploration),
        mainCore: join(UNTRUSTED_PR_CONTENT_NOTE, metadata, exploration),
        scope: '## Pull request\nTitle: money',
        summary: '',
        focus: '',
        usage,
        exploration,
      });
      assert.equal(pages.compacted, filler > 0);
      assert.ok(pages.full.includes('## Changed symbol usage'));
      assert.ok(!pages.main.includes('## Changed symbol usage'));
      assert.ok(pages.main.includes('EXPLORED'));
      assert.equal(pages.full.includes('## Metadata'), !pages.compacted);
      assert.equal(pages.main.includes('## Metadata'), !pages.compacted);
    }
  });
});

describe('AACR-Bench semantic judge', () => {
  it('asks the official yes/no question with the reference first', () => {
    const prompt = buildSemanticJudgePrompt('REF', 'GEN');
    assert.ok(prompt.indexOf('Review Comment 1:\nREF') < prompt.indexOf('Review Comment 2:\nGEN'));
    assert.match(prompt, /answer "yes"; otherwise, answer "no"\.\n\nYour answer:$/);
  });

  it('bounds each comment and names what it omitted', () => {
    const prompt = buildSemanticJudgePrompt('x'.repeat(20_000), 'short');
    assert.ok(Buffer.byteLength(prompt) < 9000);
    assert.match(prompt, /\[Review comment truncated to \d+ bytes; omitted \d+ bytes\.\]/);
    assert.match(prompt, /Review Comment 2:\nshort\n/);
  });

  it('reads verdicts with the official heuristic', () => {
    assert.equal(parseJudgeVerdict('Yes.'), true);
    assert.equal(parseJudgeVerdict(' no '), false);
    assert.equal(parseJudgeVerdict('**Yes** — same root cause'), true);
    assert.equal(parseJudgeVerdict('No. Yes would overstate it'), false);
    // judge.py's quirk, kept for comparable scores: a "no" that mentions "same" still matches.
    assert.equal(parseJudgeVerdict('No, they are not the same concern'), true);
  });
});

describe('ENGLISH_OUTPUT_RULE', () => {
  it('ends every prompt that asks for PR-bound output', () => {
    for (const reminder of [
      REVIEW_OUTPUT_REMINDER,
      WRAP_UP_PROMPT,
      CONTINUATION_NUDGE_PROMPT,
      GUIDELINE_COMPLIANCE_OUTPUT_REMINDER,
      CHANGES_SINCE_LAST_REVIEW_OUTPUT_REMINDER,
      ADDRESSED_OUTPUT_REMINDER,
      VERIFICATION_OUTPUT_REMINDER,
      RULE_CHECK_COMPILER_OUTPUT_REMINDER,
    ]) {
      assert.ok(reminder.endsWith(ENGLISH_OUTPUT_RULE));
    }
    assert.match(ENGLISH_OUTPUT_RULE, /in English/);
    assert.match(ENGLISH_OUTPUT_RULE, /exactly as they appear/);
  });
});
