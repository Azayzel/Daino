# Contributing to Daino

Thanks for contributing. This project is an evaluation harness, so reproducibility and clear attribution matter more than cleverness.

## Development Setup

1. Install dependencies:

```bash
bun install --frozen-lockfile
```

2. Run core checks before opening a PR:

```bash
bun test
bun run reduce
bun run check
```

3. If relevant, run a local comparison:

```bash
bun run compare -- <baseline_bundle_id> <candidate_bundle_id>
```

## Pull Request Expectations

1. Keep changes scoped to one intent.
2. Explain behavioral impact, not only code changes.
3. Include command output summary for `reduce`, `check`, and `compare` when experiment logic changes.
4. Call out any data shape or schema changes explicitly.

## Code and Data Conventions

- Keep event logs append-only.
- Prefer backward-compatible schema evolution.
- Do not rewrite historical run artifacts.
- Keep task verifiers binary and deterministic.
- Keep bundle manifests explicit so `bundle_id` attribution is trustworthy.

## Directory Responsibilities

- `src/`: harness logic and analysis utilities
- `sql/`: reduction/query definitions
- `bundles/`: context manifests
- `tasks/`: fixture contracts and verifiers
- `runs/`: committed sample run streams only
- `scratch-runs/`: local non-committed execution output
- `results/`: generated outputs

## Commit Hygiene

1. Use clear commit messages with the subsystem first, e.g. `docs:`, `stats:`, `reduce:`.
2. Avoid mixing docs-only and behavior-changing edits in one commit.
3. Keep generated or local artifacts out of commits unless they are intentional fixtures.

## When Adding New Metrics

1. Define the metric in schema/reduction clearly.
2. Document interpretation in workflow docs.
3. Explain potential failure modes (false positives, missing events, sparse tasks).
4. Add at least one sample run path that exercises the metric when possible.
