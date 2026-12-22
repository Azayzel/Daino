# Daino Workflow

This guide is the practical operating playbook for running Daino in day-to-day engineering.

## Daily Loop

1. Pick one change factor to test (instructions, tool policy, model setting, or skill).
2. Create or update a candidate bundle manifest in `bundles/<bundle_id>/manifest.json`.
3. Use the same task set for baseline and candidate (`tasks/<task_id>/`).
4. Create run scaffolds:

   ```bash
   bun run new-run -- --bundle <bundle_id> --task <task_id> --replicate 0
   ```

   The scaffold contains a single `run_start`. Its arm, model, and optional
   temperature come from the bundle manifest. Its `fixture_sha` comes from
   `tasks/<task_id>/fixture/`; use `--fixture-sha <hash>` if your runner supplies
   a frozen fixture elsewhere.

5. Execute runs in an interleaved order across arms. Append events to each
   scaffold starting at `seq: 1`, keep the run identity unchanged, and append
   exactly one `run_end` with the actual outcome as the final event.
6. Reduce and validate:

   ```bash
   bun run reduce
   bun run check
   ```

   `check` exits nonzero if more than 5% of run IDs are dropped. A pending
   scaffold counts as unterminated, not as a verifier failure. Older, unused
   scaffolds that already contain a placeholder `run_end` still look terminal;
   exclude those from the input glob rather than appending to them.

7. Compare:

   ```bash
   bun run compare -- <baseline_bundle_id> <candidate_bundle_id>
   ```

8. Autopsy suspicious runs:

   ```bash
   bun run autopsy -- <run_id>
   ```

## PR Checklist

1. Run smoke tasks for baseline and candidate.
2. Run `bun run reduce` and `bun run check`.
3. Run compare for baseline vs candidate.
4. Include summary verdict in PR notes.

## Decision Rules

- Promote when outcome improves and efficiency regressions are acceptable.
- Reject when outcome confidence bounds clearly favor baseline.
- Keep testing when verdict is inconclusive.

## How to Read Compare Output

Read results in this order:

1. Verdict (`IMPROVEMENT`, `REGRESSION`, `INCONCLUSIVE`).
2. Outcome delta and confidence interval (pass-rate movement).
3. Behavioral deltas (repeat reads, hook blocks, tool error classes).
4. Efficiency deltas (tokens, turns, wall time, cost).
5. Design hints (sample size, ICC, detectable effect guidance).

Quick interpretation example:

- Outcome delta: `+4.0 pp`, CI `[-1.8 pp, +9.2 pp]`
- Repeat reads: `-28%`
- Hook blocks: `-35%`
- Cost: `+3%`
- Verdict: `INCONCLUSIVE`

Interpretation:

1. Outcome evidence is not strong yet because CI crosses zero.
2. Behavioral metrics improved, which is an early positive signal.
3. Cost increase is small, but not free.
4. Best next step is to add more shared tasks before promotion.

## Common Mistakes

1. Changing multiple factors between arms.
2. Comparing different task sets.
3. Ignoring check failures before interpreting results.
4. Reading pass rate alone without behavioral metrics.
