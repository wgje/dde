-- Synthetic local Supabase-profile sandbox only. No production execution.
BEGIN;
SET LOCAL statement_timeout='30s';
INSERT INTO auth.users(id) VALUES
  ('90c00210-0000-4000-8000-000000000001'),('90c00210-0000-4000-8000-000000000002');
INSERT INTO public.widget_devices(id,user_id,platform,installation_id,push_token,secret_hash,
  capabilities,binding_generation,expires_at,last_seen_at,last_bound_user_hash,revoked_at)
SELECT ('90c00211-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
  CASE WHEN i=130 THEN '90c00210-0000-4000-8000-000000000002'::uuid
    ELSE '90c00210-0000-4000-8000-000000000001'::uuid END,
  'android-widget','synthetic-bounded-device-'||i,
  CASE WHEN i=123 THEN '   ' ELSE 'synthetic-push-'||i END,'synthetic-secret-digest',
  jsonb_build_object('synthetic',true),1,
  CASE WHEN i=122 THEN now() ELSE now()+interval '1 day' END,
  now()-make_interval(secs=>i),'synthetic-owner-digest',CASE WHEN i=121 THEN now() ELSE NULL END
FROM generate_series(1,130) AS generated(i) WHERE i<=127 OR i=130;
INSERT INTO public.widget_instances(id,device_id,user_id,platform,host_instance_id,size_bucket,
  binding_generation,uninstalled_at)
SELECT ('90c00212-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
  ('90c00211-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
  CASE WHEN i IN(127,130) THEN '90c00210-0000-4000-8000-000000000002'::uuid
    ELSE '90c00210-0000-4000-8000-000000000001'::uuid END,
  'android-widget','synthetic-host-'||i,'small',CASE WHEN i=125 THEN 2 ELSE 1 END,
  CASE WHEN i=126 THEN now() ELSE NULL END
FROM generate_series(1,130) AS generated(i) WHERE (i<=127 OR i=130) AND i<>124;

SET LOCAL ROLE service_role;
DO $rpc_behavior$
DECLARE
  v_owner uuid:='90c00210-0000-4000-8000-000000000001';
  v_foreign uuid:='90c00210-0000-4000-8000-000000000002';
  v_ids uuid[]; v_expected uuid[]; v_count integer;
BEGIN
  SELECT array_agg(id) INTO v_ids FROM public.list_widget_notify_devices(v_owner,1000);
  SELECT array_agg(('90c00211-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid ORDER BY i)
    INTO v_expected FROM generate_series(1,100) AS generated(i);
  IF v_ids IS DISTINCT FROM v_expected THEN RAISE EXCEPTION 'owner-bound newest-first cap100 failed'; END IF;
  SELECT count(*) INTO v_count FROM public.list_widget_notify_devices(v_owner,NULL);
  IF v_count IS DISTINCT FROM 100 THEN RAISE EXCEPTION 'NULL limit did not clamp to100'; END IF;
  SELECT count(*) INTO v_count FROM public.list_widget_notify_devices(v_owner,0);
  IF v_count IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'zero limit did not clamp to1'; END IF;
  SELECT count(*) INTO v_count FROM public.list_widget_notify_devices(v_owner,-10);
  IF v_count IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'negative limit did not clamp to1'; END IF;
  SELECT array_agg(id) INTO v_ids FROM public.list_widget_notify_devices(v_foreign,500);
  IF v_ids IS DISTINCT FROM ARRAY['90c00211-0000-4000-8000-000000000130'::uuid] THEN
    RAISE EXCEPTION 'cross-owner instance/device filter failed';
  END IF;
  IF EXISTS(SELECT 1 FROM public.list_widget_notify_devices(NULL,100)) THEN
    RAISE EXCEPTION 'NULL owner returned devices';
  END IF;
  IF EXISTS(SELECT 1 FROM public.list_widget_notify_devices(v_owner,500) WHERE id IN(
    '90c00211-0000-4000-8000-000000000121','90c00211-0000-4000-8000-000000000122',
    '90c00211-0000-4000-8000-000000000123','90c00211-0000-4000-8000-000000000124',
    '90c00211-0000-4000-8000-000000000125','90c00211-0000-4000-8000-000000000126',
    '90c00211-0000-4000-8000-000000000127')) THEN
    RAISE EXCEPTION 'revoked/expiry/blank-token/missing-instance/stale-generation/uninstalled/wrong-owner device escaped';
  END IF;
END;
$rpc_behavior$;
RESET ROLE;
-- Make exclusion cases newest so a cap cannot conceal a broken filter.
UPDATE public.widget_devices SET last_seen_at=now()+interval '1 minute'
  WHERE id IN('90c00211-0000-4000-8000-000000000121','90c00211-0000-4000-8000-000000000122',
    '90c00211-0000-4000-8000-000000000123','90c00211-0000-4000-8000-000000000124',
    '90c00211-0000-4000-8000-000000000125','90c00211-0000-4000-8000-000000000126',
    '90c00211-0000-4000-8000-000000000127');
SET LOCAL ROLE service_role;
DO $filter_visibility$
BEGIN
  IF EXISTS(SELECT 1 FROM public.list_widget_notify_devices('90c00210-0000-4000-8000-000000000001',100)
    WHERE id>'90c00211-0000-4000-8000-000000000120'::uuid) THEN
    RAISE EXCEPTION 'newest invalid devices bypassed required owner/generation/expiry/claim filters';
  END IF;
END;
$filter_visibility$;
RESET ROLE;
UPDATE public.widget_instances SET binding_generation=1
  WHERE id='90c00212-0000-4000-8000-000000000125';
SET LOCAL ROLE service_role;
DO $fresh_binding$
BEGIN
  IF (SELECT id FROM public.list_widget_notify_devices('90c00210-0000-4000-8000-000000000001',1))
    IS DISTINCT FROM '90c00211-0000-4000-8000-000000000125'::uuid THEN
    RAISE EXCEPTION 'current generation did not restore eligible device';
  END IF;
END;
$fresh_binding$;
RESET ROLE;
SET LOCAL ROLE authenticated;
DO $auth_denied$
BEGIN
  PERFORM public.list_widget_notify_devices('90c00210-0000-4000-8000-000000000001',100);
  RAISE EXCEPTION 'authenticated must not enumerate push tokens';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$auth_denied$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $anon_denied$
BEGIN
  PERFORM public.list_widget_notify_devices('90c00210-0000-4000-8000-000000000001',100);
  RAISE EXCEPTION 'anon must not enumerate push tokens';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END;
$anon_denied$;
RESET ROLE;
SELECT 'WIDGET_NOTIFY_BOUNDED_DEVICES_SQL_PASS' AS result;
ROLLBACK;
