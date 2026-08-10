# Task Contract Template

Use this template whenever you create a new task under `tasks/`.

## Required Structure

- `tasks/<task_id>/fixture/`
- `tasks/<task_id>/verify.sh`
- `tasks/<task_id>/meta.json`

Suggested naming:

- `T<work_item_or_ticket>-<short-slug>`
- Example: `T14231-date-parse`

## Contract Goals

A task contract should be:

1. Reproducible: fixture starts from a frozen state.
2. Binary: verifier checks emit clear pass/fail outcomes.
3. Scoped: allowed and forbidden areas are explicit.
4. Comparable: same task runs across all bundles.

## `meta.json` Suggested Fields

```json
{
  "task_id": "T14231-date-parse",
  "title": "Replace deprecated date parsing in module X",
  "tier": "smoke",
  "tags": ["migration", "date"],
  "timeout_sec": 300,
  "token_budget": 120000,
  "owner": "team-ai-platform"
}
```

## `verify.sh` Guidelines

- Exit code must be `0` only when all required checks pass.
- Emit check-level outcomes where possible (one check name per acceptance criterion).
- Keep checks deterministic and side-effect free.

Skeleton:

```bash
#!/usr/bin/env bash
set -euo pipefail

fail=0

check() {
  local name="$1"
  local cmd="$2"
  if eval "$cmd" >/dev/null 2>&1; then
    echo "verify:${name}:pass"
  else
    echo "verify:${name}:fail"
    fail=1
  fi
}

check tests "bun test"
check scope "test -f src/target-file.ts"

exit $fail
```

## Fixture Rules

1. Include only files needed for the task.
2. Freeze inputs that influence behavior (config, lockfiles when relevant).
3. Avoid environment-dependent defaults.
4. Include negative/trap conditions if safe refusal behavior matters.

## Review Checklist

1. Does the task map directly to one intent?
2. Are checks tied to explicit acceptance criteria?
3. Would two engineers create the same verdict from this contract?
4. Can baseline and candidate run it without special local setup?
