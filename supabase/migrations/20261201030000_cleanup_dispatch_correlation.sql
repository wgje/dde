-- Correlate cron dispatch -> pg_net request id -> authenticated worker checkpoint.
-- Depends on 20261130162000 and the owner-only Vault ACL convergence (20261201027000).
-- Reviewed catalog full-definition MD5: 795205399239cf90943e41af449415fd.
-- prosrc preimages below are that catalog body (CRLF) and its exact fresh-init LF equivalent.
-- No schedule, request body, return type, entity ID, public table or Vault read is added.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $source$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure('public.invoke_cleanup_attachments_worker()')
      AND p.proowner='postgres'::regrole AND p.prosecdef AND NOT p.proretset
      AND p.prorettype='bigint'::regtype AND p.pronargs=0 AND l.lanname='plpgsql'
      AND p.proconfig=ARRAY['search_path=pg_catalog, public, vault, net']::text[]
      AND p.proacl=ARRAY['postgres=X/postgres']::aclitem[]
      AND md5(p.prosrc) IN ('5117d2696e4578ce8a5cc55721d96e8c','bde057383425ecdc98e192599e80987e')
  ) THEN
    RAISE EXCEPTION 'unreviewed cleanup dispatch preimage or owner/ACL/config drift';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid=p.prolang
    WHERE p.oid=to_regprocedure('public.get_vault_secret(text)')
      AND p.proowner='postgres'::regrole AND p.prosecdef AND l.lanname='sql'
      AND p.prorettype='text'::regtype AND NOT p.proretset
      AND p.proconfig=ARRAY['search_path=pg_catalog, vault']::text[]
      AND p.proacl=ARRAY['postgres=X/postgres']::aclitem[]
      AND md5(p.prosrc)='cacf303a47edd5cc6c1cb37218831570'
  ) THEN
    RAISE EXCEPTION 'reviewed owner-only Vault reader dependency is unavailable or changed';
  END IF;
  IF to_regprocedure('pg_catalog.sha256(bytea)') IS NULL THEN
    RAISE EXCEPTION 'built-in SHA256 dependency is unavailable';
  END IF;
END;
$source$;

CREATE OR REPLACE FUNCTION public.invoke_cleanup_attachments_worker()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, vault, net
AS $$
DECLARE
  v_base_url TEXT := rtrim(public.get_vault_secret('widget_notify_base_url'), '/');
  v_bearer TEXT := public.get_vault_secret('cleanup_attachments_bearer');
  v_request_id BIGINT;
  v_dispatch_ref TEXT;
BEGIN
  IF to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NULL THEN
    RAISE EXCEPTION 'pg_net http_post is unavailable; cleanup-attachments cannot be scheduled';
  END IF;
  IF COALESCE(v_base_url, '') = '' OR COALESCE(v_bearer, '') = '' THEN
    RAISE EXCEPTION 'cleanup-attachments scheduler secrets are missing';
  END IF;

  -- Diagnostic correlation only: no entity identity, bearer, URL or payload enters this digest.
  v_dispatch_ref := 'cleanup-dispatch-v1-' || pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.clock_timestamp()::text || ':' || pg_catalog.pg_backend_pid()::text
        || ':' || pg_catalog.txid_current()::text || ':' || pg_catalog.statement_timestamp()::text,
      'UTF8'
    )), 'hex'
  );

  SELECT net.http_post(
    url := v_base_url || '/functions/v1/cleanup-attachments',
    body := '{}'::JSONB,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_bearer,
      'x-nanoflow-dispatch-ref', v_dispatch_ref
    ),
    timeout_milliseconds := 30000
  ) INTO v_request_id;

  RAISE LOG 'nanoflow_cleanup_dispatch ref=% request_id=%', v_dispatch_ref, v_request_id;
  RETURN v_request_id;
END;
$$;

DO $postcondition$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid='public.invoke_cleanup_attachments_worker()'::regprocedure
      AND p.proowner='postgres'::regrole AND p.prosecdef
      AND p.prorettype='bigint'::regtype AND p.pronargs=0 AND NOT p.proretset
      AND p.proconfig=ARRAY['search_path=pg_catalog, public, vault, net']::text[]
      AND p.proacl=ARRAY['postgres=X/postgres']::aclitem[]
      AND md5(p.prosrc)='bfa228ab27915e4ab9e29bc039456e49'
  ) THEN
    RAISE EXCEPTION 'cleanup dispatch owner/ACL/config/body postcondition failed';
  END IF;
END;
$postcondition$;
COMMENT ON FUNCTION public.invoke_cleanup_attachments_worker() IS
  'Enqueues one cleanup-attachments invocation; diagnostic dispatch ref links the logged pg_net request id to the authenticated worker checkpoint. Vault URL/bearer remain private.';
