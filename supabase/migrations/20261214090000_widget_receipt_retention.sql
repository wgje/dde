-- Retain Widget bootstrap and rotate receipts without unbounded growth.
-- Bootstrap cleanup already exists; this migration installs its scheduler.
-- Rotate cleanup is added with a 30-day post-binding grace period, bounded
-- batches, SKIP LOCKED, owner-only execution, an exact retention index, and
-- postgres-owned jobs in the current database.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $widget_receipt_retention_precondition$
DECLARE
  v_bootstrap_table OID := pg_catalog.to_regclass('public.widget_bootstrap_receipts');
  v_bootstrap_cleanup OID := pg_catalog.to_regprocedure('public.cleanup_widget_bootstrap_ticket_receipts(integer)');
  v_rotate_table OID := pg_catalog.to_regclass('public.widget_rotate_receipts');
  v_index_count INTEGER := 0;
  v_secure_table_count INTEGER := 0;
BEGIN
  IF v_bootstrap_table IS NULL OR v_bootstrap_cleanup IS NULL THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_BOOTSTRAP_PREREQUISITE_MISSING' USING ERRCODE = 'P0001';
  END IF;
  IF v_rotate_table IS NULL THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_ROTATE_PREREQUISITE_MISSING' USING ERRCODE = 'P0001';
  END IF;

  -- Both receipt tables are internal state. Fail closed if RLS/FORCE RLS,
  -- owner control, or the no-client-role ACL shape has drifted before we add
  -- the cleanup function and scheduler.
  SELECT count(*) INTO v_secure_table_count
  FROM pg_catalog.pg_class AS table_class
  JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = table_class.relowner
  WHERE table_class.oid IN (v_bootstrap_table, v_rotate_table)
    AND table_class.relkind = 'r'
    AND table_class.relpersistence = 'p'
    AND owner_role.rolname = 'postgres'
    AND table_class.relrowsecurity
    AND table_class.relforcerowsecurity
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.aclexplode(
        COALESCE(table_class.relacl, pg_catalog.acldefault('r', table_class.relowner))
      ) AS acl
      WHERE acl.grantee <> table_class.relowner AND acl.grantee <> 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies AS policies
      WHERE policies.schemaname = 'public' AND policies.tablename = table_class.relname
    )
    AND NOT has_table_privilege('anon', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('anon', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('anon', table_class.oid, 'UPDATE')
    AND NOT has_table_privilege('anon', table_class.oid, 'DELETE')
    AND NOT has_table_privilege('anon', table_class.oid, 'TRUNCATE')
    AND NOT has_table_privilege('anon', table_class.oid, 'REFERENCES')
    AND NOT has_table_privilege('anon', table_class.oid, 'TRIGGER')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'UPDATE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'DELETE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'TRUNCATE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'REFERENCES')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'TRIGGER')
    AND NOT has_table_privilege('service_role', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('service_role', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('service_role', table_class.oid, 'UPDATE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'DELETE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'TRUNCATE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'REFERENCES')
    AND NOT has_table_privilege('service_role', table_class.oid, 'TRIGGER');
  IF v_secure_table_count <> 2 THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_TABLE_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_index_count
  FROM pg_catalog.pg_class AS index_class
  JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
  WHERE index_meta.indrelid = v_rotate_table AND index_class.relkind = 'i';

  IF v_index_count NOT IN (2, 3)
    OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index AS index_meta
      JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
      JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
      JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
      WHERE index_meta.indrelid = v_rotate_table
        AND index_class.relname = 'idx_widget_rotate_receipts_device'
        AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
        AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
        AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
        AND index_meta.indnkeyatts = 2 AND index_meta.indnatts = 2
        AND access_method.amname = 'btree'
        AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
        AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
            'CREATE INDEX idx_widget_rotate_receipts_device ON public.widget_rotate_receipts USING btree (device_id, user_id)'
    )
    OR (
      v_index_count = 3 AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_index AS index_meta
        JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
        JOIN pg_catalog.pg_class AS table_class ON table_class.oid = index_meta.indrelid
        JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
        WHERE index_meta.indrelid = v_rotate_table
          AND index_class.relname = 'idx_widget_rotate_receipts_retention'
          AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
          AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
          AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
          AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
          AND access_method.amname = 'btree'
          AND pg_catalog.pg_get_userbyid(index_class.relowner) = pg_catalog.pg_get_userbyid(table_class.relowner)
          AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
              'CREATE INDEX idx_widget_rotate_receipts_retention ON public.widget_rotate_receipts USING btree (binding_expires_at, device_id, operation_id)'
      )
    )
  THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_INDEX_PRESTATE_DRIFT count=%', v_index_count USING ERRCODE = 'P0001';
  END IF;
END;
$widget_receipt_retention_precondition$;

CREATE INDEX IF NOT EXISTS idx_widget_rotate_receipts_retention
  ON public.widget_rotate_receipts (binding_expires_at, device_id, operation_id);

CREATE OR REPLACE FUNCTION public.cleanup_widget_rotate_receipts(
  p_retention INTERVAL DEFAULT INTERVAL '30 days',
  p_batch_size INTEGER DEFAULT 1000
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $cleanup_widget_rotate_receipts$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_deleted INTEGER := 0;
BEGIN
  IF p_retention IS NULL OR p_retention < INTERVAL '1 day' OR p_retention > INTERVAL '365 days' THEN
    RAISE EXCEPTION 'rotate receipt retention must be between 1 and 365 days' USING ERRCODE = '22023';
  END IF;
  IF p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 10000 THEN
    RAISE EXCEPTION 'rotate receipt batch size must be between 1 and 10000' USING ERRCODE = '22023';
  END IF;

  WITH expired AS MATERIALIZED (
    SELECT receipts.ctid
    FROM public.widget_rotate_receipts AS receipts
    WHERE receipts.binding_expires_at <= v_now - p_retention
    ORDER BY receipts.binding_expires_at, receipts.device_id, receipts.operation_id
    FOR UPDATE OF receipts SKIP LOCKED
    LIMIT p_batch_size
  ),
  deleted AS (
    DELETE FROM public.widget_rotate_receipts AS receipts
    WHERE receipts.ctid IN (SELECT expired.ctid FROM expired)
    RETURNING 1
  )
  SELECT count(*)::INTEGER INTO v_deleted FROM deleted;

  RETURN v_deleted;
END;
$cleanup_widget_rotate_receipts$;

ALTER FUNCTION public.cleanup_widget_rotate_receipts(INTERVAL, INTEGER) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cleanup_widget_rotate_receipts(INTERVAL, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.cleanup_widget_rotate_receipts(INTERVAL, INTEGER) IS
  'Deletes at most the requested batch of rotate receipts whose binding expired beyond the reviewed post-binding grace period.';

COMMENT ON FUNCTION public.cleanup_widget_bootstrap_ticket_receipts(INTEGER) IS
  'Deletes at most 1000 bootstrap receipts whose ticket expired more than seven days ago; scheduled by nanoflow-cleanup-widget-bootstrap-receipts.';

DO $widget_receipt_retention_cron$
DECLARE
  v_job RECORD;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE' USING ERRCODE = 'P0001';
  END IF;

  FOR v_job IN
    SELECT jobid FROM cron.job
    WHERE database = pg_catalog.current_database()
      AND jobname IN (
        'nanoflow-cleanup-widget-bootstrap-receipts',
        'nanoflow-cleanup-widget-rotate-receipts'
      )
  LOOP
    PERFORM cron.unschedule(v_job.jobid);
  END LOOP;

  PERFORM cron.schedule(
    'nanoflow-cleanup-widget-bootstrap-receipts',
    '35 3 * * *',
    $job$SELECT public.cleanup_widget_bootstrap_ticket_receipts();$job$
  );
  PERFORM cron.schedule(
    'nanoflow-cleanup-widget-rotate-receipts',
    '25 3 * * *',
    $job$SELECT public.cleanup_widget_rotate_receipts();$job$
  );
END;
$widget_receipt_retention_cron$;

DO $widget_receipt_retention_postcondition$
DECLARE
  v_bootstrap_table OID := pg_catalog.to_regclass('public.widget_bootstrap_receipts');
  v_rotate_table OID := pg_catalog.to_regclass('public.widget_rotate_receipts');
  v_rotate_cleanup OID := pg_catalog.to_regprocedure('public.cleanup_widget_rotate_receipts(interval,integer)');
  v_secure_table_count INTEGER := 0;
  v_index_count INTEGER := 0;
  v_job_count INTEGER := 0;
BEGIN
  SELECT count(*) INTO v_secure_table_count
  FROM pg_catalog.pg_class AS table_class
  JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = table_class.relowner
  WHERE table_class.oid IN (v_bootstrap_table, v_rotate_table)
    AND table_class.relkind = 'r'
    AND table_class.relpersistence = 'p'
    AND owner_role.rolname = 'postgres'
    AND table_class.relrowsecurity
    AND table_class.relforcerowsecurity
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.aclexplode(
        COALESCE(table_class.relacl, pg_catalog.acldefault('r', table_class.relowner))
      ) AS acl
      WHERE acl.grantee <> table_class.relowner AND acl.grantee <> 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies AS policies
      WHERE policies.schemaname = 'public' AND policies.tablename = table_class.relname
    )
    AND NOT has_table_privilege('anon', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('anon', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'UPDATE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'DELETE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'TRUNCATE')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'REFERENCES')
    AND NOT has_table_privilege('authenticated', table_class.oid, 'TRIGGER')
    AND NOT has_table_privilege('service_role', table_class.oid, 'SELECT')
    AND NOT has_table_privilege('service_role', table_class.oid, 'INSERT')
    AND NOT has_table_privilege('service_role', table_class.oid, 'UPDATE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'DELETE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'TRUNCATE')
    AND NOT has_table_privilege('service_role', table_class.oid, 'REFERENCES')
    AND NOT has_table_privilege('service_role', table_class.oid, 'TRIGGER');
  IF v_secure_table_count <> 2 THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_TABLE_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO v_index_count FROM pg_catalog.pg_class AS index_class
  JOIN pg_catalog.pg_index AS index_meta ON index_meta.indexrelid = index_class.oid
  WHERE index_meta.indrelid = pg_catalog.to_regclass('public.widget_rotate_receipts')
    AND index_class.relkind = 'i';
  IF v_index_count <> 3 OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index AS index_meta
    JOIN pg_catalog.pg_class AS index_class ON index_class.oid = index_meta.indexrelid
    JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_class.relam
    WHERE index_meta.indrelid = pg_catalog.to_regclass('public.widget_rotate_receipts')
      AND index_class.relname = 'idx_widget_rotate_receipts_retention'
      AND index_meta.indisunique = FALSE AND index_meta.indisvalid AND index_meta.indisready
      AND index_meta.indislive AND index_meta.indisprimary = FALSE AND index_meta.indimmediate
      AND index_meta.indpred IS NULL AND index_meta.indexprs IS NULL
      AND index_meta.indnkeyatts = 3 AND index_meta.indnatts = 3
      AND access_method.amname = 'btree'
      AND pg_catalog.pg_get_indexdef(index_meta.indexrelid) =
          'CREATE INDEX idx_widget_rotate_receipts_retention ON public.widget_rotate_receipts USING btree (binding_expires_at, device_id, operation_id)'
  ) THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_POST_INDEX_DRIFT count=%', v_index_count USING ERRCODE = 'P0001';
  END IF;

  IF v_rotate_cleanup IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
    WHERE function_row.oid = v_rotate_cleanup
      AND function_row.proowner = 'postgres'::regrole
      AND function_row.prosecdef
      AND function_row.proconfig = ARRAY['search_path=""']::TEXT[]
      AND function_row.prorettype = 'integer'::regtype
      AND function_row.prokind = 'f'
      AND function_row.pronargs = 2
      AND function_row.pronargdefaults = 2
      AND function_row.proargnames = ARRAY['p_retention','p_batch_size']::TEXT[]
      AND NOT pg_catalog.has_function_privilege('anon', function_row.oid, 'EXECUTE')
      AND NOT pg_catalog.has_function_privilege('authenticated', function_row.oid, 'EXECUTE')
      AND NOT pg_catalog.has_function_privilege('service_role', function_row.oid, 'EXECUTE')
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.aclexplode(COALESCE(function_row.proacl, pg_catalog.acldefault('f', function_row.proowner))) AS acl
        WHERE acl.grantee <> function_row.proowner OR acl.grantee = 0
      )
  ) THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_POST_FUNCTION_AUTHORITY_DRIFT' USING ERRCODE = 'P0001';
  END IF;

  IF to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_CRON_UNAVAILABLE' USING ERRCODE = 'P0001';
  END IF;
  SELECT count(*) INTO v_job_count
    FROM cron.job
    WHERE jobname IN (
      'nanoflow-cleanup-widget-bootstrap-receipts',
      'nanoflow-cleanup-widget-rotate-receipts'
    );
    IF v_job_count <> 2
      OR NOT EXISTS (
        SELECT 1 FROM cron.job
        WHERE jobname = 'nanoflow-cleanup-widget-bootstrap-receipts'
          AND schedule = '35 3 * * *' AND active
          AND username = 'postgres' AND database = pg_catalog.current_database()
          AND command = 'SELECT public.cleanup_widget_bootstrap_ticket_receipts();'
      )
      OR NOT EXISTS (
        SELECT 1 FROM cron.job
        WHERE jobname = 'nanoflow-cleanup-widget-rotate-receipts'
          AND schedule = '25 3 * * *' AND active
          AND username = 'postgres' AND database = pg_catalog.current_database()
          AND command = 'SELECT public.cleanup_widget_rotate_receipts();'
      )
  THEN
    RAISE EXCEPTION 'WIDGET_RECEIPT_RETENTION_POST_CRON_DRIFT count=%', v_job_count USING ERRCODE = 'P0001';
  END IF;
END;
$widget_receipt_retention_postcondition$;

NOTIFY pgrst, 'reload schema';
COMMIT;
