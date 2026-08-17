# Lane handoff: judge-evaluator-integrity

**State: PAUSED BY USER REQUEST. Do not continue feature work, merge, deploy, delete the branch, or delete the worktree until the lane is explicitly resumed.**

## Repository, branch, and worktree

- Repository: `mkly/killmysaas-evals-coding-agent`
- Fork remote used for the lane: `https://github.com/jaeyunha/killmysaas-evals-coding-agent.git`
- Branch: `fix/judge-evaluator-integrity`
- Worktree: `/Users/jaeyunha/dev/killmysaas-evals-coding-agent/.worktrees/judge-evaluator-integrity`
- Exact base at pause: `d8fafa41cdc484309e3fda953c5567cc2d462734` (`main` and last-fetched `github/main`)
- Exact branch head before this checkpoint commit: `53422891d33c1488bd640e6bb959f5e111e5622a`
- The pushed checkpoint commit containing this handoff is the branch tip created after the value above. Resolve it with:

  ```bash
  git rev-parse HEAD
  ```
- Shutdown follow-up: before local worktree retirement, the lane added a focused
  recursive `fill` transcript regression in `src/redaction.test.ts`. The final
  pushed branch tip includes that test and this updated handoff; use
  `git rev-parse HEAD` after fetching the branch to resolve the exact checkpoint.
- Shutdown follow-up verification:
  - `pnpm exec node --import tsx --test src/redaction.test.ts` — **6 passed**
  - `pnpm typecheck` — **passed**
  - `git diff --check` — **passed**
  - direct `redactTranscript()` driver — nested password, encoded fill value,
    and bearer material were all redacted
- The full `pnpm test` suite still has one unrelated pre-existing failure in
  `src/scoring.test.ts` (`reportable partial coverage remains visibly
  provisional` expects `Incomplete evidence: 60%`). This checkpoint does not
  modify `src/scoring.ts` or `src/scoring.test.ts`; resolve that mismatch before
  claiming a fully green evaluator release.

## Pull request

- PR: https://github.com/mkly/killmysaas-evals-coding-agent/pull/2
- State at pause: **OPEN**
- Base: `main`
- Head: `jaeyunha:fix/judge-evaluator-integrity`
- The PR must not be merged until every blocker below is resolved and the full verification matrix is rerun.

## Lane objective and scope

Harden evaluator evidence and scoring integrity without silently changing historical evaluation meaning. The lane covers:

- credential and token redaction before model/client output and before persistence;
- safe screenshot capture boundaries;
- owner-only evaluator artifacts and symlink-safe contained path handling;
- evaluator provenance pinning and drift refusal;
- copy-safe legacy sanitation that never repins or rescores;
- persisted judgement/manual-result sanitation;
- automatic evidence-reference validation;
- provisional reportability for unresolved manual halves;
- atomic manual finalization;
- regression coverage using the retained historical run.

This lane does **not** own merging, deployment, or changing historical rubric/verdict semantics.

## Completed implementation in the paused checkpoint

- Added a dedicated `sanitize` CLI path with private staging, a private raw backup, semantic/provenance/content checks, recursive mode hardening, an audit receipt, and an atomic run-directory swap.
- Split sanitation support into focused modules:
  - `src/sanitize.ts`
  - `src/sanitize-files.ts`
  - `src/run-semantics.ts`
  - `src/path-security.ts`
  - `src/secret-patterns.ts`
- Added recursive known-value, sensitive-key, bearer/JWT/API-key, form-encoding, percent-case, and repeated-encoding redaction.
- Added pre-return browser/MCP/agent text redaction and screenshot refusal for visible credentials, password/token controls, credential-bearing URLs, and high-confidence token material.
- Removed live magic-link/final bearer URL logging from auth capture and webhook helpers.
- Added symlink-ancestor rejection, canonical run containment, no-follow config/artifact opens, and a documented persona allowlist.
- Added persisted judgement rewriting and automatic evidence-reference normalization/containment.
- Added `judge-brief` provenance checking before evidence access.
- Added separate evidence coverage and reportable coverage so unresolved `auto-partial` manual halves remain explicitly provisional while score arithmetic remains separate.
- Added private-staging finalization that filters unknown/already-finalized manual entries before evidence planning and rolls back source-visible state on failure.
- Added tests for nested/encoded redaction, screenshot refusal, path ancestry, persona traversal, automatic references, finalize rollback, helper stdout secrecy, and retained-run sanitation.
- Updated README, `AGENTS.md`, and the judge skill with sanitation, reportability, screenshot, and TOCTOU contracts.

## Remaining tasks

### Current evaluator PR review blockers

- [ ] Fix `redactTranscript` so a fill tool call is recursively sanitized exactly once in its final persisted/returned structure. The current full-detail redaction is overwritten by `redactToolCallDetail`, which masks only top-level `text`; nested fill objects and arrays can leak.
- [ ] Add regression tests for nested fill objects, arrays, structured JSON strings, plain text, raw values, and encoded values at both persistence and model/client return boundaries.
- [ ] Prove that ordinary `score` rewrites and sanitizes every hand-authored persisted judgement file before report derivation.
- [ ] Ensure `judge-brief` reads only provenance-verified, sanitized evidence and judgements and performs no read/chmod/write before pin verification.
- [ ] Decide and implement the no-config contract for `rescore` and `finalize`: either reconstruct the exact pinned configuration safely or fail closed requiring `--config` before any mutation/report write.
- [ ] Add no-config tests proving raw and encoded configured markers cannot be re-emitted and refusal leaves the run byte/mode unchanged.
- [ ] Keep recursive sensitive-key/high-confidence-token sanitation active even when no configured known values are available.
- [ ] Preserve the explicit drift-safe legacy sanitation command; ordinary `score`, `rescore`, `finalize`, and `judge-brief` must continue to reject evaluator drift.
- [ ] Make evaluator drift verification read-only. It must not chmod the source run or write `evaluator-drift.json` inside the original run before refusing. Any diagnostic must be outside the original or written only to an explicit disposable copy.
- [ ] Add versioned report, rubric, scoring, and verdict schema compatibility.
- [ ] Render a legacy report with missing `manualVerificationComplete` and `manualPending: 0` as manually complete, not contradictory/incomplete.
- [ ] Preserve legacy `not_applicable` verdicts and their historical denominator/meaning. Do not reinterpret them as a current verdict or rescore them.
- [ ] Preserve historical ABS-07 semantics and the legacy ABS-14 `not_applicable` outcome during sanitation. Do not evaluate either under the current semantic target.
- [ ] Extend the exact retained-run disposable-copy regression to assert `81.5%` overall, `100%` coverage, `0` pending manual items, and all `22` stored manual outcomes before and after sanitation.
- [ ] Prove the original retained run remains byte-for-byte and mode-for-mode untouched after sanitation, drift refusal, no-config refusal, and failed finalize paths.
- [ ] Make legacy sanitation preserve stored score/verdict/manual semantics byte-equivalently except deliberate redaction, permission hardening, path-safe evidence migration, and receipt creation.
- [ ] Archive a reconstructible source snapshot or patch for future dirty evaluator provenance rather than recording only a hash.
- [ ] Document the current retained run as historically preserved but irreproducible from the available dirty-tree hash; do not pretend to rebuild or rescore it.

### Verification and review still required

- [ ] Run the full suite after the final partial helper extraction: `pnpm test`.
- [ ] Run `pnpm typecheck` after all blocker fixes.
- [ ] Run `git diff --check`.
- [ ] Run the exact retained-run sanitation test and capture the `81.5 / 100 / 0 / 22` assertions.
- [ ] Run no-config `rescore` and `finalize` refusal tests with byte/mode snapshots.
- [ ] Run read-only drift-refusal tests for `score`, `rescore`, `finalize`, and `judge-brief`.
- [ ] Run the real CLI/MCP/headless-Playwright QA script.
- [ ] Exercise CLI happy path, bad input, and `--help`.
- [ ] Inspect regenerated responsive screenshots at 375, 768, and 1280 pixels if report rendering changes again.
- [ ] Rerun independent goal/constraints, code-quality, security, hands-on QA, integration-context, and visual reviews.
- [ ] Fetch the latest upstream `main`, integrate it without touching unrelated work, rerun all gates, and record the exact new base SHA before final PR handoff.
- [ ] Update PR #2 with the final evidence and new SHA; do not merge.

## Known findings and unresolved risks

- The latest QA review against published head `5342289` reports a concrete nested-fill leak caused by final top-level-only overwrite in `redactTranscript`.
- No-config `rescore`/`finalize` can lack the known credential set and may re-emit historical values unless they fail closed before any mutation.
- The current drift verifier historically hardened/wrote a drift record inside the source run; the latest requirement is strict read-only refusal.
- Historical schema compatibility is incomplete, especially `not_applicable` and missing `manualVerificationComplete`.
- The exact retained-run assertions for `81.5%`, `100%`, `0` pending, and `22` manual outcomes were **not** added before the pause directive.
- The existing retained run was produced by a dirty evaluator tree for which only a fingerprint is available. It must be preserved as irreproducible historical evidence until a reconstructible snapshot/patch policy exists.
- `src/report.ts` and `src/browser.ts` were already oversized before this checkpoint. Avoid unrelated restructuring while resolving the review blockers; extract only when required for the correctness fix.
- No unrelated/pre-existing validation failure is currently known. The failures above are lane blockers, not external noise.

## Verification status at pause

| Command/check | Status | Evidence |
|---|---|---|
| `git diff --check` | **PASS (current checkpoint)** | No output after generated-artifact cleanup. |
| `pnpm typecheck` | **PASS (current checkpoint)** | Passed after the final path/secret helper extraction. |
| `pnpm exec tsx --test src/redaction.test.ts src/integrity.test.ts src/evidence.test.ts` | **PASS (current checkpoint)** | 19/19 passed. |
| `pnpm test` | **PASS on the immediately preceding partial patch; UNRUN after final helper extraction by pause request** | Earlier run passed 48/48. Only the focused 19-test set was rerun after extraction. |
| `pnpm exec tsx scripts/qa-evaluator-integrity.mts` | **PASS before the pause cleanup; UNRUN after final helper extraction** | Verified CLI sanitation without repinning, screenshot refusal, secret-free evidence/reports, deterministic rescore, private trees, reportability warning, and responsive rendering. Generated screenshots were then restored/removed from the dirty checkpoint as requested. |
| Responsive visual QA | **PASS before artifact cleanup** | Independent functional and fidelity reviewers passed 375/768/1280 screenshots; mobile tables remain dense but not clipped. |
| Exact retained-run `81.5 / 100 / 0 / 22` compatibility | **UNRUN / NOT IMPLEMENTED** | Required by the latest review message after feature work was paused. |
| No-config atomic refusal tests | **UNRUN / NOT IMPLEMENTED** | Required by the latest review message after feature work was paused. |
| Read-only drift refusal tests | **UNRUN / NOT IMPLEMENTED** | Existing drift test does not yet prove zero source-run chmod/write. |
| Final independent review pass | **UNRUN** | Must be rerun only after remaining blockers are fixed. |

## Dependencies and merge order

1. Resume this lane first and fix the review blockers above test-first.
2. Preserve the retained original run; all historical tests must use disposable copies.
3. Do not merge any semantic rubric migration into this lane before legacy schema compatibility is explicit.
4. Fetch and integrate the latest `origin/main` only after the local fixes are coherent, then rerun the complete verification matrix.
5. Update PR #2 and obtain clean independent reviews.
6. Merge only after the evaluator-integrity PR is green; no deployment is part of this lane.

No other lane dependency is currently proven. If another branch modifies `src/report.ts`, `src/cli.ts`, `src/evidence.ts`, `src/evaluator.ts`, or the retained-run schema, coordinate merge order before resolving conflicts.

## Dirty, generated, and untracked file disposition

- The checkpoint intentionally includes only lane-owned source, tests, scripts, documentation, and this handoff.
- New lane-owned source/test files to commit:
  - `src/browser-security.test.ts`
  - `src/path-security.ts`
  - `src/run-semantics.ts`
  - `src/sanitize-files.ts`
  - `src/sanitize.test.ts`
  - `src/sanitize.ts`
  - `src/secret-patterns.ts`
- Regenerated QA screenshots were restored to the prior committed versions and are not part of this checkpoint.
- `.debug-journal.md`, `.sbek-current-run`, and `.omo/` runtime artifacts were removed and are not staged.
- No build output, browser state, temporary run, credential file, or retained-run copy should be committed.
- After the checkpoint commit, `git status --short` should be clean.

## Precise resume instructions

```bash
cd /Users/jaeyunha/dev/killmysaas-evals-coding-agent/.worktrees/judge-evaluator-integrity

# Confirm the pushed checkpoint and read this handoff first.
git status --short --branch
git rev-parse HEAD
cat docs/handoffs/judge-evaluator-integrity.md

# Refresh upstream context without merging yet.
git fetch origin main
git rev-parse origin/main
gh pr view 2 --repo mkly/killmysaas-evals-coding-agent

# Re-establish the current baseline.
pnpm install
pnpm typecheck
pnpm exec tsx --test src/redaction.test.ts src/integrity.test.ts src/evidence.test.ts

# Resume test-first from the first unresolved blocker:
# nested fill structures must be recursively sanitized in the final transcript
# representation, with no top-level-only overwrite.

# After every blocker above is resolved:
pnpm test
pnpm typecheck
git diff --check
pnpm exec tsx scripts/qa-evaluator-integrity.mts

# Then integrate the latest main, rerun every gate/review, update PR #2,
# and leave the PR open for review. Do not merge or deploy.
```
