export const functionsSql = `
CREATE SCHEMA loadtest;
CREATE TABLE loadtest.params (n bigint NOT NULL, now_ms bigint NOT NULL, thin int NOT NULL);

CREATE FUNCTION loadtest.u(i bigint, salt int) RETURNS float8 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT ((hashtextextended(i::text, salt) & 2147483647)::float8) / 2147483648.0 $$;

CREATE FUNCTION loadtest.wid(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT md5('wf' || i::text)::uuid::text $$;

CREATE FUNCTION loadtest.created_ms(i bigint, n bigint, now_ms bigint) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT (CASE
     WHEN q < 0.55 THEN now_ms - 365*86400000::float8 + (q / 0.55) * (358*86400000::float8)
     WHEN q < 0.75 THEN now_ms - 7*86400000::float8 + ((q - 0.55) / 0.20) * (6*86400000::float8)
     WHEN q < 0.92 THEN now_ms - 86400000::float8 + ((q - 0.75) / 0.17) * (23*3600000::float8)
     ELSE now_ms - 3600000::float8 + ((q - 0.92) / 0.08) * 3600000::float8 END)::bigint
   FROM (SELECT (i + 0.5) / n AS q) s $$;

CREATE FUNCTION loadtest.status_of(i bigint, created bigint, now_ms bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT CASE
     WHEN now_ms - created < 3600000 THEN
       CASE WHEN r < .04 THEN 'PENDING' WHEN r < .10 THEN 'ENQUEUED' WHEN r < .11 THEN 'DELAYED'
            WHEN r < .112 THEN 'SUSPENDED' WHEN r < .15 THEN 'ERROR' WHEN r2 < .015 THEN 'CANCELLED' ELSE 'SUCCESS' END
     ELSE
       CASE WHEN r < .0002 THEN 'PENDING' WHEN r < .0003 THEN 'ENQUEUED' WHEN r < .00035 THEN 'SUSPENDED'
            WHEN r < (CASE WHEN (created / 3600000) % 29 = 0 AND now_ms - created < 604800000 THEN .35 ELSE .06 END) THEN 'ERROR'
            WHEN r2 < .015 THEN 'CANCELLED' WHEN r2 < .0153 THEN 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' ELSE 'SUCCESS' END
   END
   FROM (SELECT loadtest.u(i, 1) AS r, loadtest.u(i, 2) AS r2) s $$;

CREATE FUNCTION loadtest.queue_of(i bigint, status text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT CASE WHEN status IN ('ENQUEUED','DELAYED') OR loadtest.u(i, 3) < .30
               THEN 'queue_' || floor(12 * power(loadtest.u(i, 4), 2.5))::int END $$;

CREATE FUNCTION loadtest.name_of(i bigint) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT CASE WHEN loadtest.u(i, 5) < 0.00002 THEN 'rare_' || floor(loadtest.u(i, 6) * 20)::int
               ELSE 'wf_' || lpad(floor(300 * power(loadtest.u(i, 6), 3))::int::text, 3, '0') END $$;

CREATE FUNCTION loadtest.ver_idx(created bigint, now_ms bigint) RETURNS int LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT greatest(1, 40 - floor((now_ms - created) / 86400000.0 / 9.2)::int) $$;

CREATE FUNCTION loadtest.ver_of(v int) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT left(md5('ver' || v::text), 12) $$;

CREATE FUNCTION loadtest.exec_of(i bigint, v int) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT 'exec-' || left(md5('ex' || v::text || '-' || floor(loadtest.u(i, 8) * 6)::int::text), 8) $$;

CREATE FUNCTION loadtest.steps_of(i bigint) RETURNS int LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT CASE WHEN r < .45 THEN 1 WHEN r < .70 THEN 2 + floor(r2 * 2)::int WHEN r < .90 THEN 4 + floor(r2 * 3)::int
               WHEN r < .98 THEN 7 + floor(r2 * 12)::int WHEN r < .998 THEN 19 + floor(r2 * 82)::int
               ELSE 101 + floor(r2 * 800)::int END
   FROM (SELECT loadtest.u(i, 20) AS r, loadtest.u(i, 21) AS r2) s $$;

CREATE FUNCTION loadtest.payload(i bigint, salt int, prefix text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT prefix || CASE
     WHEN s < .96 THEN left(repeat(md5(i::text || salt::text), 14), 120 + floor(s2 * 280)::int)
     WHEN s < .997 THEN (SELECT string_agg(md5(i::text || g::text), '') FROM generate_series(1, 32 + floor(s2 * 220)::int) g)
     WHEN s < .9998 THEN (SELECT string_agg(md5(i::text || g::text), '') FROM generate_series(1, 256 + floor(s2 * 1792)::int) g)
     WHEN s < .99995 THEN (SELECT string_agg(md5(i::text || g::text), '') FROM generate_series(1, 2048 + floor(s2 * 6144)::int) g)
     ELSE (SELECT string_agg(md5(i::text || g::text), '') FROM generate_series(1, 8192 + floor(s2 * 24576)::int) g) END
   FROM (SELECT loadtest.u(i, salt) AS s, loadtest.u(i, salt + 1) AS s2) x $$;
`

export type ChunkStatement = { table: string; sql: string }

export function chunkStatements(from: number, to: number, thin: number): ChunkStatement[] {
  const rows = '(SELECT n FROM loadtest.params)'
  const now = '(SELECT now_ms FROM loadtest.params)'
  const withRows = (step: number) => {
    const start = step === 1 ? from : Math.ceil(from / step) * step
    return `
    WITH base AS MATERIALIZED (
      SELECT g.i, loadtest.created_ms(g.i, ${rows}, ${now}) AS c FROM generate_series(${start}::bigint, ${to - 1}::bigint, ${step}) AS g(i)
    ), w AS MATERIALIZED (
      SELECT i, c, loadtest.status_of(i, c, ${now}) AS st, loadtest.ver_idx(c, ${now}) AS v FROM base
    )
    `
  }
  const full = withRows(1)
  const base = withRows(thin)
  const status = `${full}
    INSERT INTO dbos.workflow_status (workflow_uuid, status, name, authenticated_user, executor_id, created_at, updated_at,
        application_version, application_id, recovery_attempts, queue_name, workflow_timeout_ms, workflow_deadline_epoch_ms,
        started_at_epoch_ms, deduplication_id, priority, forked_from, owner_xid, parent_workflow_id, serialization,
        delay_until_epoch_ms, was_forked_from, completed_at, attributes, schedule_name, application_name, creator_xid)
    SELECT loadtest.wid(i), st, loadtest.name_of(i),
      CASE WHEN loadtest.u(i, 40) < .2 THEN 'user_' || floor(loadtest.u(i, 41) * 500)::int END,
      loadtest.exec_of(i, v),
      c,
      CASE WHEN st IN ('ENQUEUED','DELAYED','SUSPENDED') THEN c
           ELSE least(${now}, c + (exp(loadtest.u(i, 9) * 11.0) * 10)::bigint) END,
      loadtest.ver_of(v), '',
      CASE WHEN st = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' THEN 6 WHEN loadtest.u(i, 10) < .02 THEN 1 WHEN loadtest.u(i, 10) < .025 THEN 2 ELSE 0 END,
      q, CASE WHEN loadtest.u(i, 42) < .05 THEN 60000 END,
      CASE WHEN loadtest.u(i, 42) < .05 THEN c + 60000 END,
      CASE WHEN q IS NOT NULL AND st NOT IN ('ENQUEUED','DELAYED') THEN c + (exp(loadtest.u(i, 43) * 8.0) * 5)::bigint END,
      CASE WHEN q IS NOT NULL AND loadtest.u(i, 44) < .01 THEN 'dd-' || i END,
      CASE WHEN q IS NOT NULL AND loadtest.u(i, 45) < .05 THEN 1 + floor(loadtest.u(i, 46) * 9)::int ELSE 0 END,
      CASE WHEN i % 67 = 0 AND i > 5 THEN loadtest.wid(i - 5) END,
      md5(i::text || 'owner')::uuid::text,
      CASE WHEN i > 50 AND loadtest.u(i, 11) < .12 THEN loadtest.wid(i - 1 - floor(power(loadtest.u(i, 12), 2) * 50)::bigint) END,
      CASE WHEN loadtest.u(i, 47) < .6 THEN 'py_pickle' WHEN loadtest.u(i, 47) < .9 THEN 'js_superjson' ELSE 'portable_json' END,
      CASE WHEN st = 'DELAYED' THEN c + 60000 END,
      (i % 67 = 62),
      CASE WHEN st IN ('SUCCESS','ERROR','CANCELLED','MAX_RECOVERY_ATTEMPTS_EXCEEDED')
           THEN least(${now}, c + (exp(loadtest.u(i, 9) * 11.0) * 10)::bigint) END,
      CASE WHEN loadtest.u(i, 48) < .05 THEN jsonb_build_object('tenant', 't' || floor(loadtest.u(i, 49) * 40)::int, 'env', 'prod') END,
      CASE WHEN loadtest.u(i, 50) < .03 THEN 'sched_' || floor(loadtest.u(i, 51) * 10)::int END,
      CASE WHEN loadtest.u(i, 7) < .8 THEN 'orders' WHEN loadtest.u(i, 7) < .95 THEN 'billing' ELSE 'notify' END,
      md5(i::text || 'creator')::uuid::text
    FROM (SELECT w.*, loadtest.queue_of(i, st) AS q FROM w) w2
    `
  const input = `${base}
    INSERT INTO dbos.workflow_input (workflow_uuid, inputs, retention_timestamp)
    SELECT loadtest.wid(i), loadtest.payload(i, 60, '{"positionalArgs":["'), c FROM w
    `
  const output = `${base}
    INSERT INTO dbos.workflow_output (workflow_uuid, output, error, retention_timestamp)
    SELECT loadtest.wid(i),
           CASE WHEN st = 'SUCCESS' THEN loadtest.payload(i, 70, '{"result":"') END,
           CASE WHEN st IN ('ERROR','MAX_RECOVERY_ATTEMPTS_EXCEEDED')
                THEN left(repeat('Traceback (most recent call last): File "app.py", line ' || (10 + i % 400) || ' in step ' ||
                                 md5(i::text) || ' ', 40), 600 + floor(loadtest.u(i, 72) * 2400)::int) END,
           c
    FROM w WHERE st IN ('SUCCESS','ERROR','MAX_RECOVERY_ATTEMPTS_EXCEEDED')
    `
  const steps = `${base}
    , s AS MATERIALIZED (
      SELECT i, c, st, v, loadtest.steps_of(i) AS n,
             1 + floor(loadtest.u(i, 22) * 200)::int AS gap,
             CASE WHEN loadtest.u(i, 47) < .6 THEN 'py_pickle' WHEN loadtest.u(i, 47) < .9 THEN 'js_superjson' ELSE 'portable_json' END AS ser,
             CASE WHEN loadtest.u(i, 7) < .8 THEN 'orders' WHEN loadtest.u(i, 7) < .95 THEN 'billing' ELSE 'notify' END AS app
      FROM w WHERE st NOT IN ('ENQUEUED','DELAYED')
    )
    INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output, error, child_workflow_id,
        started_at_epoch_ms, completed_at_epoch_ms, serialization, application_name, retention_timestamp)
    SELECT loadtest.wid(s.i), f,
      CASE WHEN loadtest.u(s.i * 1000 + f, 23) < .08 THEN 'DBOS.sleep' WHEN loadtest.u(s.i * 1000 + f, 23) < .12 THEN 'DBOS.send'
           WHEN loadtest.u(s.i * 1000 + f, 23) < .15 THEN 'DBOS.recv'
           ELSE 'step_' || lpad(floor(120 * power(loadtest.u(s.i * 1000 + f, 24), 2))::int::text, 3, '0') END,
      CASE WHEN f = s.n AND s.st = 'ERROR' THEN NULL ELSE left(md5(s.i::text || f::text) || md5(f::text), 20 + floor(loadtest.u(s.i * 1000 + f, 25) * 40)::int) END,
      CASE WHEN f = s.n AND s.st = 'ERROR' THEN 'RuntimeError: step failed ' || md5(s.i::text) END,
      NULL,
      s.c + (f - 1) * s.gap + floor(loadtest.u(s.i * 1000 + f, 26) * s.gap)::bigint,
      CASE WHEN s.st = 'PENDING' AND f = s.n THEN NULL
           ELSE s.c + (f - 1) * s.gap + floor(loadtest.u(s.i * 1000 + f, 26) * s.gap)::bigint + floor(loadtest.u(s.i * 1000 + f, 27) * s.gap * 2)::bigint END,
      s.ser, s.app, s.c
    FROM s CROSS JOIN LATERAL generate_series(1, CASE WHEN s.st = 'PENDING' THEN greatest(1, s.n / 2) ELSE s.n END) AS f
    `
  const notifications = `${base}
    INSERT INTO dbos.notifications (message_uuid, destination_uuid, topic, message, created_at_epoch_ms, serialization, consumed, consumed_by_function_id)
    SELECT md5(w.i::text || 'msg' || k::text)::uuid::text, loadtest.wid(w.i), 'topic_' || (k % 4), left(md5(w.i::text) || md5(k::text), 40),
           w.c + 5 * k, 'py_pickle', w.st IN ('SUCCESS','ERROR','CANCELLED'), CASE WHEN w.st IN ('SUCCESS','ERROR','CANCELLED') THEN k END
    FROM w CROSS JOIN LATERAL generate_series(1, 1 + floor(loadtest.u(w.i, 31) * 3)::int) AS k
    WHERE loadtest.u(w.i, 30) < .03
    `
  const events = `${base}
    , e AS MATERIALIZED (SELECT i, c, 1 + floor(loadtest.u(i, 33) * 4)::int AS m FROM w WHERE loadtest.u(i, 32) < .06),
    ins_hist AS (
      INSERT INTO dbos.workflow_events_history (workflow_uuid, function_id, key, value, serialization)
      SELECT loadtest.wid(i), k, 'event_' || (k % 4), '{"progress":' || k || '}', 'py_pickle' FROM e CROSS JOIN LATERAL generate_series(1, m) AS k
      RETURNING 1)
    INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
    SELECT DISTINCT loadtest.wid(i), 'event_' || (k % 4), '{"progress":' || k || '}', 'py_pickle' FROM e CROSS JOIN LATERAL generate_series(1, m) AS k
    WHERE k <= 4 ON CONFLICT DO NOTHING
    `
  const streams = `${base}
    INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", function_id, serialization)
    SELECT loadtest.wid(i), 'stream', left(md5(i::text || o::text), 30), o, 1, 'py_pickle'
    FROM w CROSS JOIN LATERAL generate_series(0, 4 + floor(loadtest.u(i, 35) * 45)::int) AS o
    WHERE loadtest.u(i, 34) < .015
    `
  return [
    { table: 'workflow_status', sql: status },
    { table: 'workflow_input', sql: input },
    { table: 'workflow_output', sql: output },
    { table: 'operation_outputs', sql: steps },
    { table: 'notifications', sql: notifications },
    { table: 'workflow_events', sql: events },
    { table: 'streams', sql: streams },
  ]
}

export function fixtureStatements(nowMs: number): string[] {
  const t = nowMs - 600_000
  const steps = (id: string, n: number, big: boolean) => `
    INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output, started_at_epoch_ms, completed_at_epoch_ms,
        serialization, application_name, retention_timestamp)
    SELECT '${id}', f, 'step_' || lpad((f % 120)::text, 3, '0'),
           ${big ? 'repeat(md5(f::text), 32)' : 'md5(f::text)'},
           ${t} + f * 10, ${t} + f * 10 + 8, 'py_pickle', 'orders', ${t}
    FROM generate_series(1, ${n}) f`
  return [
    `
    INSERT INTO dbos.workflow_status (workflow_uuid, status, name, executor_id, created_at, updated_at, completed_at, application_version,
        application_id, queue_name, owner_xid, serialization, application_name, forked_from, was_forked_from, parent_workflow_id, creator_xid)
    SELECT id, 'SUCCESS', 'fx_' || kind, 'exec-fixture', ${t} + o, ${t} + o + 1000, ${t} + o + 1000, loadtest.ver_of(40), '', NULL,
           md5(id)::uuid::text, 'py_pickle', 'orders', ff, wf, pw, md5(id || 'c')::uuid::text
    FROM (
      SELECT 'fx-steps-5' id, 'steps' kind, 1 o, NULL::text ff, false wf, NULL::text pw UNION ALL
      SELECT 'fx-steps-100', 'steps', 2, NULL, false, NULL UNION ALL
      SELECT 'fx-steps-5000', 'steps', 3, NULL, false, NULL UNION ALL
      SELECT 'fx-payload-1mb', 'payload', 4, NULL, false, NULL UNION ALL
      SELECT 'fx-comm', 'comm', 5, NULL, false, NULL UNION ALL
      SELECT 'fx-fork-' || n, 'fork', 100 + n, CASE WHEN n > 0 THEN 'fx-fork-' || ((n - 1) / 4) END, n < 341, NULL
        FROM generate_series(0, 1364) n UNION ALL
      SELECT 'fx-child-' || n, 'child', 5000 + n, NULL, false, CASE WHEN n > 0 THEN 'fx-child-' || ((n - 1) / 6) END
        FROM generate_series(0, 1554) n
    ) x
    `,
    `
    INSERT INTO dbos.workflow_input (workflow_uuid, inputs)
    SELECT workflow_uuid, CASE WHEN workflow_uuid = 'fx-payload-1mb'
        THEN '{"positionalArgs":["' || (SELECT string_agg(md5(g::text), '') FROM generate_series(1, 32768) g) || '"]}'
        ELSE '{"positionalArgs":[1],"namedArgs":{}}' END
    FROM dbos.workflow_status WHERE workflow_uuid LIKE 'fx-%'
    `,
    `
    INSERT INTO dbos.workflow_output (workflow_uuid, output)
    SELECT workflow_uuid, '{"result":1}' FROM dbos.workflow_status WHERE workflow_uuid LIKE 'fx-%'
    `,
    steps('fx-steps-5', 5, false),
    steps('fx-steps-100', 100, false),
    steps('fx-steps-5000', 5000, true),
    `
    INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
    SELECT 'fx-steps-100', 'event_' || k, '{"k":' || k || '}', 'py_pickle' FROM generate_series(0, 3) k
    `,
    `
    INSERT INTO dbos.notifications (message_uuid, destination_uuid, topic, message, created_at_epoch_ms, serialization)
    SELECT md5('fxmsg' || k::text)::uuid::text, 'fx-steps-100', 'topic_' || (k % 4), '{"m":' || k || '}', ${t} + k, 'py_pickle'
    FROM generate_series(1, 5) k
    `,
    `
    INSERT INTO dbos.workflow_events (workflow_uuid, key, value, serialization)
    SELECT 'fx-comm', 'e-' || lpad(k::text, 4, '0'), '{"k":' || k || ',"pad":"' || repeat(md5(k::text), 8) || '"}', 'py_pickle'
    FROM generate_series(1, 450) k
    `,
    `
    INSERT INTO dbos.workflow_events_history (workflow_uuid, function_id, key, value, serialization)
    SELECT 'fx-comm', k, 'e-' || lpad((k % 450)::text, 4, '0'), '{"k":' || k || ',"pad":"' || repeat(md5(k::text), 8) || '"}', 'py_pickle'
    FROM generate_series(1, 650) k
    `,
    `
    INSERT INTO dbos.streams (workflow_uuid, key, value, "offset", function_id, serialization)
    SELECT 'fx-comm', 'v-' || s, CASE WHEN o = 599 THEN '"__DBOS_STREAM_CLOSED__"' ELSE '{"o":' || o || ',"pad":"' || md5(o::text) || '"}' END,
           o, 1, 'py_pickle'
    FROM generate_series(0, 2) s CROSS JOIN generate_series(0, 599) o
    `,
    `
    INSERT INTO dbos.notifications (message_uuid, destination_uuid, topic, message, created_at_epoch_ms, serialization, consumed, consumed_by_function_id)
    SELECT md5('fxcomm' || k::text)::uuid::text, 'fx-comm', 'topic_' || (k % 4), '{"m":' || k || ',"pad":"' || repeat(md5(k::text), 8) || '"}',
           ${t} + k, 'py_pickle', k % 2 = 0, CASE WHEN k % 2 = 0 THEN k END
    FROM generate_series(1, 450) k
    `,
  ]
}

export const metaStatements = (nowMs: number): string[] => [
  `
    INSERT INTO dbos.queues (name, concurrency, worker_concurrency, application_name)
    SELECT 'queue_' || k, 50, 10, 'orders' FROM generate_series(0, 11) k
    `,
  `
    INSERT INTO dbos.application_versions (version_id, version_name, version_timestamp, created_at, application_name)
    SELECT md5('vid' || v::text), loadtest.ver_of(v), ${nowMs} - (40 - v) * 9 * 86400000::bigint, ${nowMs} - (40 - v) * 9 * 86400000::bigint, 'orders'
    FROM generate_series(1, 40) v
    `,
  `
    INSERT INTO dbos.workflow_schedules (schedule_id, schedule_name, workflow_name, schedule, status, context, application_name)
    SELECT md5('sch' || k::text), 'sched_' || k, 'wf_00' || k, '*/5 * * * *', 'ACTIVE', '{}', 'orders' FROM generate_series(0, 9) k
    `,
]
