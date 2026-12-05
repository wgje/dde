BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';

-- Read-only production database chain inventory. Never returns business row payloads.
-- Run through the authorized Supabase SQL reader and record target project + observation time.

-- Tables, RLS, effective grants, policies, and relation size.
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS force_rls,
       c.reltuples::bigint AS estimated_rows,
       pg_total_relation_size(c.oid) AS total_bytes,
       (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policy_count,
       has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
       has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_select,
       has_table_privilege('authenticated', c.oid, 'INSERT') AS auth_insert,
       has_table_privilege('authenticated', c.oid, 'UPDATE') AS auth_update,
       has_table_privilege('authenticated', c.oid, 'DELETE') AS auth_delete,
       has_table_privilege('authenticated', c.oid, 'TRUNCATE') AS auth_truncate,
       has_table_privilege('authenticated', c.oid, 'REFERENCES') AS auth_references,
       has_table_privilege('authenticated', c.oid, 'TRIGGER') AS auth_trigger
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
ORDER BY c.relname;

SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;

-- Explicit table ACL entries for API roles, including broad privileges that RLS cannot fence.
SELECT c.relname AS table_name,
       COALESCE(r.rolname, 'PUBLIC') AS grantee,
       acl.privilege_type,
       acl.is_grantable,
       pg_get_userbyid(acl.grantor) AS grantor
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) acl
LEFT JOIN pg_roles r ON r.oid = acl.grantee
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  AND (r.rolname IN ('anon', 'authenticated', 'service_role') OR acl.grantee = 0)
ORDER BY c.relname, grantee, acl.privilege_type;

-- Exposed SECURITY DEFINER function owner, configuration, ACL, and stable body identity.
SELECT p.oid::regprocedure AS signature,
       pg_get_userbyid(p.proowner) AS owner,
       p.prosecdef AS security_definer,
       p.proconfig AS configuration,
       p.proacl AS acl,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute,
       has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_execute,
       md5(p.prosrc) AS body_md5
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prosecdef
ORDER BY p.proname, pg_get_function_identity_arguments(p.oid);

-- Trigger inventory for timestamp duplication and data-integrity paths.
SELECT c.relname AS table_name,
       t.tgname AS trigger_name,
       t.tgenabled AS enabled,
       p.proname AS trigger_function,
       pg_get_triggerdef(t.oid, true) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public' AND NOT t.tgisinternal
ORDER BY c.relname, t.tgname;

-- Constraint coverage and validation state.
SELECT conrelid::regclass AS table_name,
       conname,
       contype,
       convalidated,
       pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace
ORDER BY conrelid::regclass::text, conname;

-- Table maintenance health; counters are cumulative since their last reset.
SELECT schemaname, relname, seq_scan, seq_tup_read, idx_scan, n_live_tup, n_dead_tup,
       last_vacuum, last_autovacuum, last_analyze, last_autoanalyze
FROM pg_stat_user_tables
WHERE schemaname = 'public'
ORDER BY n_dead_tup DESC, seq_tup_read DESC;

-- Index validity/use/size; zero scans are only candidates, never automatic drop instructions.
SELECT s.relname AS table_name, s.indexrelname AS index_name,
       s.idx_scan, s.idx_tup_read, s.idx_tup_fetch,
       pg_relation_size(s.indexrelid) AS bytes,
       pg_get_indexdef(s.indexrelid) AS definition
FROM pg_stat_user_indexes s
WHERE s.schemaname = 'public'
ORDER BY pg_relation_size(s.indexrelid) DESC;

-- Query statistics window and normalized top query workload. Review callers before tuning.
SELECT stats_reset, dealloc FROM extensions.pg_stat_statements_info;
SELECT queryid, calls,
       round(total_exec_time::numeric, 2) AS total_exec_ms,
       round(mean_exec_time::numeric, 3) AS mean_exec_ms,
       round(max_exec_time::numeric, 2) AS max_exec_ms,
       rows, temp_blks_written, left(query, 800) AS normalized_query_prefix
FROM extensions.pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND query ~* '(sync_|tasks|projects|focus_sessions|connections|widget_|black_box|routine_)'
  AND query !~* '(pg_stat_statements|EXPLAIN|CREATE |ALTER |GRANT |REVOKE |DROP )'
ORDER BY total_exec_time DESC
LIMIT 30;

-- Operation-receipt compatibility counters; never return result payloads.
SELECT count(*) AS total_receipts,
       count(*) FILTER (WHERE payload_digest IS NULL) AS null_raw_digest,
       count(*) FILTER (WHERE replay_payload_digest IS NULL) AS null_replay_digest,
       count(*) FILTER (WHERE replay_payload_digest IS NULL AND payload_digest IS NOT NULL) AS legacy_with_raw_digest,
       min(created_at) AS oldest_receipt,
       max(created_at) AS newest_receipt
FROM public.sync_operation_log;

-- Retention backlog counts only, not object paths or personal content.
SELECT 'widget_notify_events_over_30d' AS metric, count(*) AS value
FROM public.widget_notify_events WHERE processed_at < now() - interval '30 days'
UNION ALL
SELECT 'widget_black_box_action_receipts_expired', count(*)
FROM public.widget_black_box_action_receipts WHERE expires_at <= now()
UNION ALL
SELECT 'attachment_cleanup_jobs', count(*) FROM public.attachment_cleanup_jobs
UNION ALL
SELECT 'attachment_scans', count(*) FROM public.attachment_scans;

-- Scheduled jobs and bounded run-result evidence.
SELECT jobid, jobname, schedule, active, command FROM cron.job ORDER BY jobid;
SELECT jobid, status, count(*) AS runs,
       min(start_time) AS first_start, max(start_time) AS last_start
FROM cron.job_run_details
WHERE start_time > now() - interval '7 days'
GROUP BY jobid, status
ORDER BY jobid, status;

ROLLBACK;
