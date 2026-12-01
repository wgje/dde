-- Forward convergence of reviewed bounded fanout DDL; no historical replay.
-- Exact source: 20260716001000_widget_notify_bounded_fanout_rpc.sql
-- SHA256 e366c042913312982385fafc7ddcbbe976aff01c472c239133e9be9f330a3bd.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $source_absent$
DECLARE v_table text; v_column record;
BEGIN
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='list_widget_notify_devices') THEN
    RAISE EXCEPTION 'bounded device RPC source is not absent; review existing definition before convergence';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['widget_devices','widget_instances'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=to_regclass('public.'||v_table)
      AND c.relkind='r' AND c.relowner='postgres'::regrole AND c.relrowsecurity AND c.relforcerowsecurity)
      OR NOT has_table_privilege('service_role','public.'||v_table,'SELECT')
      OR has_any_column_privilege('anon','public.'||v_table,'SELECT')
      OR has_any_column_privilege('authenticated','public.'||v_table,'SELECT') THEN
      RAISE EXCEPTION 'bounded device RPC table owner/RLS/SELECT ACL drift: %',v_table;
    END IF;
  END LOOP;
  FOR v_column IN SELECT * FROM (VALUES
    ('widget_devices','id','uuid'),('widget_devices','user_id','uuid'),
    ('widget_devices','platform','text'),('widget_devices','installation_id','text'),
    ('widget_devices','binding_generation','integer'),('widget_devices','capabilities','jsonb'),
    ('widget_devices','push_token','text'),('widget_devices','expires_at','timestamp with time zone'),
    ('widget_devices','revoked_at','timestamp with time zone'),('widget_devices','last_seen_at','timestamp with time zone'),
    ('widget_instances','device_id','uuid'),('widget_instances','user_id','uuid'),
    ('widget_instances','platform','text'),('widget_instances','binding_generation','integer'),
    ('widget_instances','uninstalled_at','timestamp with time zone')
  ) AS columns(table_name,column_name,type_name) LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_attribute a
      WHERE a.attrelid=to_regclass('public.'||v_column.table_name)
      AND a.attname=v_column.column_name AND NOT a.attisdropped
      AND a.atttypid=to_regtype(v_column.type_name)) THEN
      RAISE EXCEPTION 'bounded device RPC dependency column drift: %.%',v_column.table_name,v_column.column_name;
    END IF;
  END LOOP;
END;
$source_absent$;

-- Keep widget notification fanout bounded and perform binding validation in Postgres.

CREATE OR REPLACE FUNCTION public.list_widget_notify_devices(
  p_user_id UUID,
  p_limit INTEGER DEFAULT 100
)
RETURNS TABLE (
  id UUID,
  binding_generation INTEGER,
  installation_id TEXT,
  capabilities JSONB,
  push_token TEXT,
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT
    device.id,
    device.binding_generation,
    device.installation_id,
    device.capabilities,
    device.push_token,
    device.expires_at
  FROM public.widget_devices AS device
  WHERE p_user_id IS NOT NULL
    AND device.user_id = p_user_id
    AND device.platform = 'android-widget'
    AND device.revoked_at IS NULL
    AND device.expires_at > NOW()
    AND NULLIF(BTRIM(device.push_token), '') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.widget_instances AS instance
      WHERE instance.user_id = p_user_id
        AND instance.platform = 'android-widget'
        AND instance.device_id = device.id
        AND instance.binding_generation = device.binding_generation
        AND instance.uninstalled_at IS NULL
    )
  ORDER BY device.last_seen_at DESC, device.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100);
$$;

REVOKE ALL ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER)
  TO service_role;

COMMENT ON FUNCTION public.list_widget_notify_devices(UUID, INTEGER) IS
  'Returns at most 100 recently active Android widget devices with a current instance binding.';

DO $postimage$
DECLARE v_function record;
BEGIN
  SELECT * INTO STRICT v_function FROM pg_proc WHERE oid='public.list_widget_notify_devices(uuid,integer)'::regprocedure;
  IF v_function.proowner<>'postgres'::regrole OR v_function.prosecdef OR v_function.provolatile<>'s'
    OR v_function.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
    OR has_function_privilege('anon',v_function.oid,'EXECUTE')
    OR has_function_privilege('authenticated',v_function.oid,'EXECUTE')
    OR NOT has_function_privilege('service_role',v_function.oid,'EXECUTE') THEN
    RAISE EXCEPTION 'bounded device RPC postimage owner/volatility/search_path/ACL drift';
  END IF;
END;
$postimage$;
NOTIFY pgrst,'reload schema';
