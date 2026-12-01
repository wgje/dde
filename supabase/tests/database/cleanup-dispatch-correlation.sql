-- Local synthetic regression only. Root runs this before/after migration 030 in its managed sandbox.
-- Real invoker, synthetic net.http_post and temporary synthetic Vault reader; never real HTTP/Vault proof.
-- Every fixture and both function replacements are restored by the final ROLLBACK.
BEGIN;
SET LOCAL statement_timeout='30s';
SET LOCAL lock_timeout='2s';
SET LOCAL client_min_messages='log';
DO $local_only$
BEGIN
  IF current_database()<>'sandbox' OR inet_server_addr() IS NOT NULL OR current_user<>'postgres' THEN
    RAISE EXCEPTION 'cleanup dispatch fixtures require the local managed sandbox database over its Unix socket';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_extension WHERE extname='pg_net')
    OR to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'preserve existing pg_net: this suite permits only a clearly synthetic absent-net fixture';
  END IF;
END;
$local_only$;
CREATE TEMP SEQUENCE cleanup_dispatch_request_ids START 730000001;
CREATE TEMP TABLE cleanup_dispatch_requests(
  request_id bigint PRIMARY KEY, url text, body jsonb, params jsonb, headers jsonb, timeout_ms integer
);
CREATE TEMP TABLE cleanup_dispatch_vault_reads(name text NOT NULL);
CREATE SCHEMA IF NOT EXISTS net;
CREATE FUNCTION net.http_post(
  url text, body jsonb DEFAULT '{}'::jsonb, params jsonb DEFAULT '{}'::jsonb,
  headers jsonb DEFAULT '{}'::jsonb, timeout_milliseconds integer DEFAULT 1000
) RETURNS bigint LANGUAGE plpgsql AS $synthetic_net$
DECLARE id bigint;
BEGIN
  IF current_setting('test.cleanup_dispatch_net_failure',true)='on' THEN
    RAISE EXCEPTION USING ERRCODE='08006',MESSAGE='synthetic net dispatch unavailable';
  END IF;
  id:=nextval('pg_temp.cleanup_dispatch_request_ids');
  INSERT INTO pg_temp.cleanup_dispatch_requests VALUES(id,url,body,params,headers,timeout_milliseconds);
  RETURN id;
END;
$synthetic_net$;
CREATE OR REPLACE FUNCTION public.get_vault_secret(p_name text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $synthetic_vault$
BEGIN
  INSERT INTO pg_temp.cleanup_dispatch_vault_reads VALUES(p_name);
  IF current_setting('test.cleanup_dispatch_missing_secret',true)=p_name THEN RETURN NULL; END IF;
  CASE p_name
    WHEN 'widget_notify_base_url' THEN RETURN 'https://cleanup-dispatch.synthetic.invalid/';
    WHEN 'cleanup_attachments_bearer' THEN RETURN 'synthetic-cleanup-dispatch-bearer-DO-NOT-USE';
    ELSE RAISE EXCEPTION 'unexpected synthetic Vault name';
  END CASE;
END;
$synthetic_vault$;
DO $actual_invoker$
DECLARE first_id bigint; second_id bigint; actor text;
BEGIN
  first_id:=public.invoke_cleanup_attachments_worker();
  IF (SELECT count(*) FROM pg_temp.cleanup_dispatch_vault_reads)<>2 THEN
    RAISE EXCEPTION 'first dispatch must read exactly the two existing Vault names';
  END IF;
  second_id:=public.invoke_cleanup_attachments_worker();
  IF first_id<>730000001 OR second_id<>730000002 OR (SELECT count(*) FROM pg_temp.cleanup_dispatch_requests)<>2 THEN
    RAISE EXCEPTION 'BIGINT request ids did not pass through unchanged';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_temp.cleanup_dispatch_requests r
    WHERE r.url IS DISTINCT FROM 'https://cleanup-dispatch.synthetic.invalid/functions/v1/cleanup-attachments'
      OR r.body IS DISTINCT FROM '{}'::jsonb OR r.params IS DISTINCT FROM '{}'::jsonb
      OR r.timeout_ms IS DISTINCT FROM 30000
      OR r.headers->>'Content-Type' IS DISTINCT FROM 'application/json'
      OR r.headers->>'Authorization' IS DISTINCT FROM 'Bearer synthetic-cleanup-dispatch-bearer-DO-NOT-USE'
      OR r.headers->>'x-nanoflow-dispatch-ref' IS NULL
      OR length(r.headers->>'x-nanoflow-dispatch-ref')<>84
      OR r.headers->>'x-nanoflow-dispatch-ref' !~ '^cleanup-dispatch-v1-[0-9a-f]{64}$'
      OR (SELECT count(*) FROM jsonb_object_keys(r.headers))<>3
  ) THEN RAISE EXCEPTION 'dispatch transport contract or diagnostic ref is incorrect'; END IF;
  IF (SELECT count(DISTINCT headers->>'x-nanoflow-dispatch-ref') FROM pg_temp.cleanup_dispatch_requests)<>2 THEN
    RAISE EXCEPTION 'two dispatch calls reused the same diagnostic ref';
  END IF;
  IF (SELECT count(*) FROM pg_temp.cleanup_dispatch_vault_reads)<>4
    OR (SELECT count(*) FROM pg_temp.cleanup_dispatch_vault_reads WHERE name='widget_notify_base_url')<>2
    OR (SELECT count(*) FROM pg_temp.cleanup_dispatch_vault_reads WHERE name='cleanup_attachments_bearer')<>2 THEN
    RAISE EXCEPTION 'dispatch changed the two-name Vault read count';
  END IF;
  FOREACH actor IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    BEGIN
      EXECUTE format('SET LOCAL ROLE %I',actor);
      PERFORM public.invoke_cleanup_attachments_worker();
      RESET ROLE;
      RAISE EXCEPTION 'API role unexpectedly invoked owner-only dispatch';
    EXCEPTION WHEN insufficient_privilege THEN RESET ROLE;
    END;
  END LOOP;
  IF (SELECT count(*) FROM pg_temp.cleanup_dispatch_requests)<>2
    OR (SELECT count(*) FROM pg_temp.cleanup_dispatch_vault_reads)<>4 THEN
    RAISE EXCEPTION 'denied callers reached Vault or dispatch';
  END IF;
  RAISE NOTICE 'PASS real invoker: two correlated synthetic dispatches, BIGINT/body preserved, exactly two Vault names, API roles denied';
END;
$actual_invoker$;
DO $dispatch_failures$
BEGIN
  PERFORM set_config('test.cleanup_dispatch_missing_secret','cleanup_attachments_bearer',true);
  BEGIN
    PERFORM public.invoke_cleanup_attachments_worker();
    RAISE EXCEPTION 'missing synthetic secret unexpectedly dispatched';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM<>'cleanup-attachments scheduler secrets are missing' THEN RAISE; END IF;
  END;
  PERFORM set_config('test.cleanup_dispatch_missing_secret','',true);
  PERFORM set_config('test.cleanup_dispatch_net_failure','on',true);
  BEGIN
    PERFORM public.invoke_cleanup_attachments_worker();
    RAISE EXCEPTION 'synthetic net failure unexpectedly returned success';
  EXCEPTION WHEN SQLSTATE '08006' THEN NULL;
  END;
  IF (SELECT count(*) FROM pg_temp.cleanup_dispatch_requests)<>2 THEN
    RAISE EXCEPTION 'failed dispatch produced an accepted request';
  END IF;
  RAISE NOTICE 'PASS missing secret and synthetic net failure remain errors without an accepted dispatch';
END;
$dispatch_failures$;
ROLLBACK;
