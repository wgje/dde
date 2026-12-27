-- Supersedes the pre-owner-history cleanup for these two legacy indexes.
-- Keep the separate active-by-device index while observed scans are being attributed.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog;

DO $widget_legacy_indexes$
DECLARE
  target record;
  index_oid oid;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('idx_widget_devices_active_owner_platform', 'widget_devices', false, true,
        '(user_id, platform) WHERE (revoked_at IS NULL)'),
      ('idx_widget_instances_active_owner_platform', 'widget_instances', false, true,
        '(user_id, platform) INCLUDE (device_id, binding_generation) WHERE (uninstalled_at IS NULL)'),
      ('widget_instances_device_owner_host_key', 'widget_instances', true, true,
        '(device_id, user_id, host_instance_id)'),
      ('idx_widget_devices_user_platform_active', 'widget_devices', false, false,
        '(user_id, platform, updated_at DESC) WHERE (revoked_at IS NULL)'),
      ('idx_widget_instances_user_platform', 'widget_instances', false, false,
        '(user_id, platform, updated_at DESC)')
    ) AS expected(index_name, table_name, unique_index, keep_index, keys_and_predicate)
  LOOP
    index_oid := to_regclass(format('public.%I', target.index_name));
    IF index_oid IS NULL AND NOT target.keep_index THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_index AS meta
      WHERE meta.indexrelid = index_oid
        AND meta.indrelid = to_regclass(format('public.%I', target.table_name))
        AND meta.indisvalid AND meta.indisready AND meta.indislive
        AND meta.indisunique = target.unique_index
        AND pg_get_indexdef(index_oid) = format(
          'CREATE %sINDEX %I ON public.%I USING btree %s',
          CASE WHEN target.unique_index THEN 'UNIQUE ' ELSE '' END,
          target.index_name, target.table_name, target.keys_and_predicate
        )
        AND (target.keep_index OR NOT EXISTS (
          SELECT 1 FROM pg_constraint AS dependency WHERE dependency.conindid = index_oid
        ))
    ) THEN
      RAISE EXCEPTION 'Widget index % is missing, changed, or unsafe to retire', target.index_name;
    END IF;
  END LOOP;
END
$widget_legacy_indexes$;

DROP INDEX IF EXISTS public.idx_widget_devices_user_platform_active;
DROP INDEX IF EXISTS public.idx_widget_instances_user_platform;
COMMIT;
