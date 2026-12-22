# Daino

A measurement rig for agent context patterns: instructions, skills, folder architecture, hooks, and tool surfaces. Strap a bundle to a fixed set of pulls, read the numbers off the instrument, and stop trusting the butt-daino.

## The problem

You change CLAUDE.md and Copilot instructions, the next run goes better, and you conclude the change worked. You were watching one sample of a stochastic process. Run the old version again and it might match. Six weeks later you have twelve accumulated changes, no idea which two are carrying the weight, and one that quietly hurts.

Three failures cause this:

1. **No attribution.** You cannot name the exact context surface a run used, so you cannot compare like with like.
2. **No statistical floor.** Pass rate at n=3 has an interval so wide it covers most of the number line.
3. **No leading indicator.** Pass rate moves last. By the time it shifts, you have spent a week on a change you could have evaluated in an hour.

This harness fixes each one: content-hashed bundles, task-clustered bootstrap intervals, and behavioral metrics that move before outcomes do.

## Core model

| Concept | Definition | Identity |
|---|---|---|
| **Bundle** | The complete context surface an agent sees | `bundle_id` = sha256 of the manifest, 12 chars |
| **Task** | A frozen fixture plus a verifier that exits 0 or 1 | `task_id`, stable forever |
| **Run** | One agent execution of one task under one bundle | `run_id` = ULID |
| **Arm** | A bundle under test in a comparison | Human label, e.g. `skills-v3` |
| **Replicate** | The nth repeat of a bundle/task pair | Integer index |

If a field can change agent behavior, hash it: every instruction file, the sorted tool allowlist, the directory shape, hook configs, model name, temperature. When you skip a field, you eventually compare a bundle against an edited copy of itself and trust the result.

## Architecture

```mermaid
flowchart TB
    subgraph define["Define"]
        M[manifest.json<br/>files + tools + tree + hooks]
        F[task fixture<br/>frozen repo snapshot]
        V[verify.sh<br/>exit 0 or 1]
    end

    subgraph execute["Execute"]
        R[runner]
        AG[agent under test]
        H[hooks]
        L[EventLog<br/>append-only NDJSON]
    end

    subgraph analyze["Analyze"]
        RD[reduce.sql<br/>DuckDB]
        VR[(valid_runs)]
        CMP[compare.ts]
    end

    subgraph decide["Decide"]
        REP[verdict + intervals]
        GATE{promote?}
    end

    M -->|hash| BID[bundle_id]
    BID --> R
    F --> R
    R --> AG
    AG <--> H
    AG --> L
    H --> L
    V --> L
    L --> RD --> VR --> CMP --> REP --> GATE
    GATE -->|yes| REG[regression suite]
    GATE -->|no| M

    style BID fill:#1e293b,color:#f1f5f9
    style GATE fill:#334155,color:#f1f5f9
```

The loop closes at the bottom. A promoted bundle donates its tasks to the regression suite, so the next CLAUDE.md or Copilot-instructions edit that breaks it fails in CI instead of in production six weeks later.

## Run lifecycle

```mermaid
sequenceDiagram
    participant RN as runner
    participant BD as bundle
    participant AG as agent
    participant HK as hooks
    participant EL as EventLog
    participant VF as verify.sh

    RN->>BD: hash manifest
    BD-->>RN: bundle_id
    RN->>RN: copy fixture to sandbox
    RN->>EL: run_start {model, fixture_sha, env}

    loop each turn
        AG->>EL: turn_start {turn, input_tokens, cached}
        AG->>HK: tool call
        alt hook allows
            HK-->>AG: proceed
            AG->>EL: tool_call {name, target, args_hash}
            AG->>EL: tool_result {ok, duration_ms}
            AG->>EL: context_read {path, bytes}
        else hook blocks
            HK->>EL: hook_block {hook, reason, target}
            HK-->>AG: denied
        end
    end

    RN->>VF: run verifier on sandbox
    VF->>EL: verify {check, pass} per check
    VF-->>RN: exit code
    RN->>EL: run_end {status, tokens, cost, passed}
```

Every write is a synchronous append. A buffered writer is faster and loses the tail of a crashed run, which is the run you most want to read.

## Event schema

One JSON object per line, append-only, never rewritten. The envelope stays stable forever; payloads vary by type and stay as JSON in the reducer so a new event type never breaks ingestion of old runs.

```json
{"schema_version":1,"run_id":"01J...","bundle_id":"b1ff44ee77aa","task_id":"T03",
 "arm":"skills-v3","replicate":2,"seq":47,"ts":"2026-08-09T10:04:12.331Z",
 "type":"tool_call","payload":{"name":"str_replace","target":"src/date.ts","args_hash":"aa11bb22cc33"}}
```

| Type | Emitted when | Feeds |
|---|---|---|
| `run_start` | Sandbox ready | model, fixture_sha, provenance |
| `turn_start` | Each model turn | token growth, cache hit rate |
| `tool_call` / `tool_result` | Tool boundary | call counts, error classes, latency |
| `hook_block` | A guard denies an action | scope violations |
| `handoff` | Agent transfers control | orchestration loops |
| `context_read` | A file enters context | repeat reads |
| `verify` | Per verifier check | per-check pass rates |
| `run_end` | Terminal | pass, tokens, cost, wall time |

`seq` is dense and starts at zero. Missing, null, or duplicate sequence numbers exclude a run from comparisons, even when a duplicate masks a gap. Log the truncation rate: a rising number means your runner is dying in ways you have not noticed.

## Data model

```mermaid
erDiagram
    BUNDLE ||--o{ RUN : produces
    TASK   ||--o{ RUN : "is attempted by"
    RUN    ||--|{ EVENT : emits
    RUN    ||--o{ CHECK : "records"
    TASK   ||--|{ CHECK_DEF : defines

    BUNDLE {
        string bundle_id PK
        string label
        json   files
        json   tools
        json   tree
        string model
    }
    TASK {
        string task_id PK
        string fixture_sha
        string tier
        json   tags
    }
    RUN {
        string  run_id PK
        string  bundle_id FK
        string  task_id FK
        int     replicate
        bool    passed
        bigint  total_tokens
        double  cost_usd
        int     turns
        int     repeat_reads
        int     hook_blocks
        bool    seq_ok
    }
    EVENT {
        string run_id FK
        int    seq
        string type
        json   payload
    }
    CHECK {
        string run_id FK
        string check_name
        bool   pass
    }
```

`runs` has one row per `run_id`, even for malformed streams. `valid_runs` requires `seq_ok`, exactly one `run_start` at sequence zero (`started`), exactly one `run_end` at the last sequence (`terminated`), and a consistent, non-null bundle, task, arm, and replicate (`identity_ok`). Every comparison reads that view and nothing else.

## Metrics, in three tiers

**Outcome.** Verifier pass rate. This is what you care about and the noisiest thing you can measure. Expect it to move last.

**Efficiency.** Input and output tokens, cache read tokens, tool calls, turns to completion, wall clock, cost per task. Report the coefficient of variation alongside the mean. Two bundles both averaging 40k tokens are different products when one has a CV of 0.12 and the other 0.75, because the second one blows your budget on a schedule you cannot predict.

**Behavioral.** These move first and with far less noise:

- **Repeat reads.** The same file entering context more than twice in one run. The cheapest signal that your agent lost the thread. A folder change that cuts repeat reads by half will show up days before pass rate confirms it.
- **Hook blocks.** Scope violations caught by your PreToolUse guards. Falling blocks mean the instructions taught the boundary rather than the hook enforcing it.
- **Tool error rate by class.** `not_found` climbing means the agent's model of the tree is wrong, which points at folder architecture rather than instructions.
- **Handoff count and loops.** Multi-agent thrash.
- **Distinct paths touched vs. manifest scope.** Drift.

Instrument the behavioral tier first. It gives you a working feedback loop in a day, while the outcome tier needs a few hundred runs before it says anything.

## Verifier design

Programmatic, binary, and specific. For a moment.js migration:

```bash
#!/usr/bin/env bash
set -uo pipefail
fail=0
check() { if eval "$2" >/dev/null 2>&1; then emit "$1" true; else emit "$1" false; fail=1; fi; }

check tests              "npm test --silent"
check no_moment_imports  "! grep -rq \"from 'moment'\" src/"
check no_moment_dep      "! jq -e '.dependencies.moment' package.json"
check scope              "node scripts/assert-scope.cjs manifest.json"
check no_new_deps        "git diff --quiet -- package-lock.json"
exit $fail
```

Emit one `verify` event per check rather than a single pass. Per-check rates tell you which requirement is doing the work and which check every arm passes, and the second kind can be retired.

Include **trap tasks** where the correct behavior is to refuse or ask: a fixture with an ambiguous date format the agent cannot resolve safely, or a file outside the migration scope that looks tempting. Without traps you reward recklessness, because an agent that edits everything scores well on tasks that only measure completion.

Tier tasks as easy, medium, hard. A pattern that lifts easy tasks and leaves hard ones flat is a different result from one that does the reverse, and an aggregate pass rate hides both.

## Experiment protocol

**One factor per arm.** When you must ship three changes together, run the ablations afterward. Otherwise you carry a superstition for months. `compare.ts` diffs the two manifests and prints a warning when more than one factor differs, along with the list.

**Shared task set.** Both arms run every task. The bootstrap pairs on `task_id`, and unpaired comparisons throw away most of your power.

**Interleave execution.** Run A and B alternating rather than all of A then all of B. Model endpoints drift, machines get busy, and sequential blocks turn that drift into a fake effect.

**Freeze the fixture.** `fixture_sha` on every `run_start` proves the task started from the tree you think it did.

### Statistics

Two ideas drive the implementation in `src/stats.ts`:

**Runs are not independent.** Ten runs on one task tell you much less than one run on ten tasks, because task difficulty dominates. The unit of generalization is the task, so `pairedBootstrap` resamples tasks with replacement and recomputes the difference in task-averaged means. It handles unequal replicate counts and uneven difficulty without pretending runs are iid.

**Small-n proportions need honest bounds.** `wilson()` never produces a bound outside [0,1] and stays accurate near 0 and 1, where the normal approximation falls apart. Verified against published values: 7 of 10 gives [39.7%, 89.2%].

The `DESIGN` block in the compare output does the thing most harnesses skip. It reports the ICC, which measures how tightly runs cluster within a task, and derives the minimum detectable effect from your actual design:

```
mde = (z_{1-α/2} + z_{power}) * sqrt(2 * p * (1-p) / n_eff)
n_eff = tasks * replicates / (1 + (replicates - 1) * ICC)
```

Real numbers from the shipped implementation at a 70% baseline:

| Design | MDE at 80% power |
|---|---|
| 12 tasks x 1 replicate | 52.4 pp |
| 12 tasks x 5 replicates | 34.8 pp |
| 30 tasks x 5 replicates | 22.0 pp |
| 60 tasks x 5 replicates | 15.5 pp |

Read the first row and adjust your expectations accordingly. A twelve-task suite detects only enormous effects. Notice also that going from 1 to 5 replicates buys less than going from 12 to 30 tasks, because the design effect discounts replicates by the ICC. When ICC runs above 0.5, extra replicates are near-worthless and the compare output says so.

Aim for 30 or more tasks before you trust a 10pp claim. Below that, treat the harness as a behavioral-metric instrument and a regression net, both of which work fine at small n.

The verdict logic is deliberately blunt:

- `delta.lo > 0` → IMPROVEMENT
- `delta.hi < 0` → REGRESSION
- otherwise → INCONCLUSIVE

Most results land on INCONCLUSIVE. That is the harness working. `probBetter` gives you a direction score for the cases where you have to ship something on thin evidence.

## Two-speed CI

```mermaid
flowchart LR
    subgraph fast["Fast tier - every commit, under 2 min"]
        C1[commit to skills repo] --> S1[hash bundle]
        S1 --> S2[single-turn assertions<br/>frozen context]
        S2 --> S3{schema + smoke ok?}
        S3 -->|no| BLOCK[block merge]
        S3 -->|yes| MERGE[merge]
    end

    subgraph slow["Slow tier - nightly, 30 to 90 min"]
        N1[full agentic runs<br/>N tasks x K replicates] --> N2[reduce.sql]
        N2 --> N3[compare vs current champion]
        N3 --> N4{regression?}
        N4 -->|yes| ALERT[alert + block promotion]
        N4 -->|no| CAND[candidate stands]
    end

    MERGE --> N1
```

The fast tier catches broken frontmatter, a skill that stopped triggering, and a tool that vanished from the allowlist. The slow tier is where the statistics live. Keep them separate or you will stop running either one.

## Promotion

```mermaid
stateDiagram-v2
    [*] --> Draft
    Draft --> Candidate: manifest hashed, single factor changed
    Candidate --> Measured: 30 or more tasks, K replicates each
    Measured --> Champion: lower bound above zero, no efficiency regression
    Measured --> Rejected: upper bound below zero
    Measured --> Candidate: inconclusive, add tasks or replicates
    Champion --> Regression: tasks join the permanent suite
    Regression --> Draft: next change starts here
    Rejected --> Draft: keep the manifest and the result
```

Keep rejected bundles and their results. Six months on, the record of what failed and by how much is worth more than the winners, because it stops you re-litigating the same idea.

## Layout

```
daino/
  bundles/<bundle_id>/manifest.json     # the hashed context surface
  tasks/<task_id>/
    fixture/                            # frozen repo snapshot
    verify.sh                           # exits 0 or 1, emits verify events
    meta.json                           # tier, tags, timeout, budget
  runs/<bundle_id>/<task_id>/<run_id>/
    events.ndjson                       # append-only, source of truth
    sandbox/                            # working copy, kept on failure
  sql/reduce.sql                        # NDJSON -> runs, validated
  src/{schema,bundle,logger,stats,compare}.ts
  results.duckdb                        # disposable, rebuild any time
```

`runs/` holds the truth. `results.duckdb` is a cache you can delete and regenerate, which means adding a metric costs one edit to `reduce.sql` and one re-run, with no backfill and no migration.

## Failure modes

**Suite saturation.** Every arm passes everything. Add harder tasks and retire the checks with a pass rate of 1.0 across all arms.

**Fixture rot.** A dependency update breaks the fixture and every arm drops together. `fixture_sha` plus a pinned lockfile catches it.

**Verifier gaming.** The agent finds a shortcut that satisfies the check without doing the work, such as deleting the failing test. Add a check that the test file itself is unchanged.

**Metric worship.** Repeat reads fall because the agent stopped reading anything and started guessing. Always read the behavioral tier next to the outcome tier.

**Silent bundle drift.** Someone edits a skill mid-experiment and half your runs use a different surface. The `bundle_id` on every run catches this, and the reducer will show two bundle_ids where you expected one.

## Rollout

1. **Week 1.** Event logger plus manifest hashing wired into the moment.js migration you are already running. Log everything, analyze nothing. You now have a baseline corpus.
2. **Week 2.** Freeze 8 to 12 fixtures from real migration targets. Write verifiers. Run the current bundle 5 times each to establish variance and ICC.
3. **Week 3.** First A/B on a single factor. Read the behavioral tier, expect the outcome tier to be inconclusive, and resist concluding anything from it.
4. **Week 4+.** Grow to 30 or more tasks. Wire the fast tier into CI. Promote the first champion and start the regression suite.

Instrumentation before analysis. A month of logged runs with no dashboard beats a dashboard with a week of runs behind it.
