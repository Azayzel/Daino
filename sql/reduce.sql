-- Fold append-only NDJSON events into one row per run.
--
-- Reads the raw event files directly. No ETL step and no intermediate format:
-- the NDJSON on disk stays the source of truth, and this file is disposable.
-- Re-run it any time you add a metric.
--
-- Usage:  duckdb results.duckdb -c ".read sql/reduce.sql"
-- Expects the glob in ${EVENTS_GLOB}, defaulting to runs/**/events.ndjson

CREATE OR REPLACE TABLE events AS
SELECT *
FROM read_json(
    getvariable('events_glob'),
    format = 'newline_delimited',
    union_by_name = true,
    -- Explicit columns for the envelope; payload stays JSON so new event
    -- types never break ingestion of old runs.
    columns = {
        schema_version: 'INTEGER',
        run_id: 'VARCHAR',
        bundle_id: 'VARCHAR',
        task_id: 'VARCHAR',
        arm: 'VARCHAR',
        replicate: 'INTEGER',
        seq: 'INTEGER',
        ts: 'TIMESTAMP',
        type: 'VARCHAR',
        payload: 'JSON'
    }
);

-- Guard: seq must be dense and start at zero, or the file was truncated.
CREATE OR REPLACE VIEW run_integrity AS
SELECT
    run_id,
    count(*)                                    AS n_events,
    min(seq)                                    AS min_seq,
    max(seq)                                    AS max_seq,
    max(seq) - min(seq) + 1 = count(*)
        AND min(seq) = 0                        AS seq_ok,
    count(*) FILTER (WHERE type = 'run_end') = 1 AS terminated
FROM events
GROUP BY run_id;

-- One row per run. Everything downstream reads this.
CREATE OR REPLACE VIEW runs AS
WITH ends AS (
    SELECT
        run_id,
        payload ->> 'status'                        AS status,
        TRY_CAST(payload ->> 'passed'  AS BOOLEAN)  AS passed,
        TRY_CAST(payload ->> 'turns'   AS INTEGER)  AS turns,
        TRY_CAST(payload ->> 'input_tokens'       AS BIGINT) AS input_tokens,
        TRY_CAST(payload ->> 'output_tokens'      AS BIGINT) AS output_tokens,
        TRY_CAST(payload ->> 'cached_read_tokens' AS BIGINT) AS cached_tokens,
        TRY_CAST(payload ->> 'cost_usd' AS DOUBLE)  AS cost_usd,
        TRY_CAST(payload ->> 'wall_ms'  AS BIGINT)  AS wall_ms
    FROM events WHERE type = 'run_end'
),
starts AS (
    SELECT
        run_id,
        payload ->> 'model'       AS model,
        payload ->> 'fixture_sha' AS fixture_sha,
        min(ts)                   AS started_at
    FROM events WHERE type = 'run_start'
    GROUP BY 1, 2, 3
),
tools AS (
    SELECT
        run_id,
        count(*)                                              AS tool_calls,
        count(DISTINCT payload ->> 'name')                    AS distinct_tools,
        count(*) FILTER (WHERE payload ->> 'name' IN ('str_replace','create_file')) AS edit_calls
    FROM events WHERE type = 'tool_call'
    GROUP BY 1
),
errs AS (
    SELECT
        run_id,
        count(*) FILTER (WHERE NOT TRY_CAST(payload ->> 'ok' AS BOOLEAN)) AS tool_errors,
        sum(TRY_CAST(payload ->> 'duration_ms' AS BIGINT))                AS tool_ms
    FROM events WHERE type = 'tool_result'
    GROUP BY 1
),
blocks AS (
    SELECT
        run_id,
        count(*)                            AS hook_blocks,
        count(DISTINCT payload ->> 'hook')  AS distinct_hooks
    FROM events WHERE type = 'hook_block'
    GROUP BY 1
),
hand AS (
    SELECT run_id, count(*) AS handoffs
    FROM events WHERE type = 'handoff'
    GROUP BY 1
),
-- Reading the same file more than twice in one run is the clearest cheap
-- signal that the agent lost the thread. It moves long before pass rate does.
reads AS (
    SELECT
        run_id,
        count(*)                                    AS reads,
        count(DISTINCT payload ->> 'path')          AS distinct_paths,
        count(*) - count(DISTINCT payload ->> 'path') AS repeat_reads
    FROM events WHERE type = 'context_read'
    GROUP BY 1
),
checks AS (
    SELECT
        run_id,
        count(*)                                                       AS checks_total,
        count(*) FILTER (WHERE TRY_CAST(payload ->> 'pass' AS BOOLEAN)) AS checks_passed
    FROM events WHERE type = 'verify'
    GROUP BY 1
),
meta AS (
    SELECT DISTINCT run_id, bundle_id, task_id, arm, replicate FROM events
)
SELECT
    m.run_id, m.bundle_id, m.task_id, m.arm, m.replicate,
    s.model, s.fixture_sha, s.started_at,
    e.status,
    coalesce(e.passed, false)                       AS passed,
    e.turns, e.input_tokens, e.output_tokens, e.cached_tokens,
    e.input_tokens + e.output_tokens                AS total_tokens,
    e.cost_usd, e.wall_ms,
    coalesce(t.tool_calls, 0)                       AS tool_calls,
    coalesce(t.distinct_tools, 0)                   AS distinct_tools,
    coalesce(t.edit_calls, 0)                       AS edit_calls,
    coalesce(x.tool_errors, 0)                      AS tool_errors,
    coalesce(b.hook_blocks, 0)                      AS hook_blocks,
    coalesce(h.handoffs, 0)                         AS handoffs,
    coalesce(r.repeat_reads, 0)                     AS repeat_reads,
    coalesce(r.distinct_paths, 0)                   AS distinct_paths,
    coalesce(c.checks_passed, 0)                    AS checks_passed,
    coalesce(c.checks_total, 0)                     AS checks_total,
    i.seq_ok, i.terminated
FROM meta m
LEFT JOIN starts s USING (run_id)
LEFT JOIN ends   e USING (run_id)
LEFT JOIN tools  t USING (run_id)
LEFT JOIN errs   x USING (run_id)
LEFT JOIN blocks b USING (run_id)
LEFT JOIN hand   h USING (run_id)
LEFT JOIN reads  r USING (run_id)
LEFT JOIN checks c USING (run_id)
LEFT JOIN run_integrity i USING (run_id);

-- Only runs that are safe to include in a comparison.
CREATE OR REPLACE VIEW valid_runs AS
SELECT * FROM runs WHERE seq_ok AND terminated;

-- Per-check pass rates. Tells you which verifier is doing the work and which
-- check every arm passes (and can therefore be retired).
CREATE OR REPLACE VIEW check_rates AS
SELECT
    e.bundle_id,
    e.arm,
    e.payload ->> 'check'                                                    AS check_name,
    count(*)                                                                 AS n,
    avg(CASE WHEN TRY_CAST(e.payload ->> 'pass' AS BOOLEAN) THEN 1.0 ELSE 0 END) AS pass_rate
FROM events e
JOIN valid_runs v USING (run_id)
WHERE e.type = 'verify'
GROUP BY 1, 2, 3;

-- Task-level aggregate. This is the unit the bootstrap resamples.
CREATE OR REPLACE VIEW task_stats AS
SELECT
    bundle_id, arm, task_id,
    count(*)                                        AS runs,
    avg(CASE WHEN passed THEN 1.0 ELSE 0 END)       AS pass_rate,
    avg(total_tokens)                               AS mean_tokens,
    stddev_samp(total_tokens)                       AS sd_tokens,
    avg(cost_usd)                                   AS mean_cost,
    avg(turns)                                      AS mean_turns,
    avg(repeat_reads)                               AS mean_repeat_reads,
    avg(hook_blocks)                                AS mean_hook_blocks,
    quantile_cont(wall_ms, 0.9)                     AS p90_wall_ms
FROM valid_runs
GROUP BY 1, 2, 3;

-- Headline per arm. Wilson bounds are computed in TypeScript, not here.
CREATE OR REPLACE VIEW arm_summary AS
SELECT
    bundle_id, arm,
    count(DISTINCT task_id)                         AS tasks,
    count(*)                                        AS runs,
    sum(CASE WHEN passed THEN 1 ELSE 0 END)         AS passes,
    avg(CASE WHEN passed THEN 1.0 ELSE 0 END)       AS pass_rate,
    avg(total_tokens)                               AS mean_tokens,
    stddev_samp(total_tokens) / nullif(avg(total_tokens), 0) AS cv_tokens,
    sum(cost_usd)                                   AS total_cost,
    avg(repeat_reads)                               AS mean_repeat_reads,
    sum(hook_blocks)                                AS hook_blocks
FROM valid_runs
GROUP BY 1, 2;
