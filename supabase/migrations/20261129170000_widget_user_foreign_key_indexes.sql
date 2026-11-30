-- Cover auth.users owner cascades for active and retired Widget rows.
-- Keep the separate active-row fanout indexes and every existing unique/sort index.
-- The 2026-11-29 production readback had 13 devices and 17 instances. A regular
-- build is allowed only for a bounded small-table snapshot held by SHARE locks;
-- growth or contention fails closed for a separately reviewed online build.
-- Rollback (inside a transaction): SET LOCAL lock_timeout = '2s';
-- DROP INDEX IF EXISTS public.idx_widget_devices_user_id;
-- DROP INDEX IF EXISTS public.idx_widget_instances_user_id;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- A fixed order avoids two instances of this migration taking opposite locks.
-- These locks prevent growth between the exact size/count checks and CREATE INDEX.
LOCK TABLE public.widget_devices, public.widget_instances IN SHARE MODE;

DO $widget_user_fk_preflight$
DECLARE
  target RECORD;
  table_oid OID;
  user_attnum SMALLINT;
  index_oid OID;
  observed_rows BIGINT;
  table_bytes BIGINT;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('widget_devices', 'idx_widget_devices_user_id'),
      ('widget_instances', 'idx_widget_instances_user_id')
    ) AS targets(table_name, index_name)
  LOOP
    table_oid := pg_catalog.to_regclass(pg_catalog.format('public.%I', target.table_name));
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS relation_row
      WHERE relation_row.oid = table_oid AND relation_row.relkind = 'r'
    ) THEN
      RAISE EXCEPTION 'widget owner FK index requires an ordinary public.% table', target.table_name;
    END IF;

    SELECT attribute_row.attnum INTO user_attnum
    FROM pg_catalog.pg_attribute AS attribute_row
    WHERE attribute_row.attrelid = table_oid AND attribute_row.attname = 'user_id'
      AND attribute_row.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype
      AND attribute_row.attnum > 0 AND NOT attribute_row.attisdropped;
    IF user_attnum IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
      WHERE constraint_row.conrelid = table_oid AND constraint_row.contype = 'f'
        AND constraint_row.confrelid = 'auth.users'::pg_catalog.regclass
        AND constraint_row.conkey = ARRAY[user_attnum]::SMALLINT[]
        AND constraint_row.confdeltype = 'c' AND constraint_row.convalidated
    ) THEN
      RAISE EXCEPTION 'widget owner FK drift on public.%.user_id', target.table_name;
    END IF;

    table_bytes := pg_catalog.pg_relation_size(table_oid);
    IF table_bytes > 8388608 THEN
      RAISE EXCEPTION 'widget owner FK index small-table byte limit exceeded on public.%: % > 8388608',
        target.table_name, table_bytes
        USING HINT = 'Prepare a separately reviewed concurrent index migration for this larger table.';
    END IF;
    EXECUTE pg_catalog.format(
      'SELECT count(*) FROM (SELECT 1 FROM public.%I LIMIT 10001) AS bounded_rows',
      target.table_name
    ) INTO observed_rows;
    IF observed_rows > 10000 THEN
      RAISE EXCEPTION 'widget owner FK index small-table row limit exceeded on public.%: % > 10000',
        target.table_name, observed_rows
        USING HINT = 'Prepare a separately reviewed concurrent index migration for this larger table.';
    END IF;

    index_oid := pg_catalog.to_regclass(pg_catalog.format('public.%I', target.index_name));
    IF index_oid IS NOT NULL AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_index AS index_row
      JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_row.indexrelid
      JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_relation.relam
      JOIN pg_catalog.pg_opclass AS operator_class ON operator_class.oid = index_row.indclass[0]
      WHERE index_row.indexrelid = index_oid AND index_row.indrelid = table_oid
        AND index_relation.relkind = 'i' AND access_method.amname = 'btree'
        AND index_row.indisvalid AND index_row.indisready AND index_row.indislive
        AND NOT index_row.indisunique AND NOT index_row.indisprimary AND NOT index_row.indisexclusion
        AND index_row.indnkeyatts = 1 AND index_row.indnatts = 1
        AND index_row.indkey[0] = user_attnum AND index_row.indoption[0] = 0
        AND index_row.indcollation[0] = 0
        AND operator_class.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
        AND operator_class.opcname = 'uuid_ops' AND operator_class.opcdefault
        AND index_row.indpred IS NULL AND index_row.indexprs IS NULL
    ) THEN
      RAISE EXCEPTION 'widget owner FK index name is occupied by a different or invalid object: public.%',
        target.index_name;
    END IF;
  END LOOP;
END
$widget_user_fk_preflight$;

CREATE INDEX IF NOT EXISTS idx_widget_devices_user_id
  ON public.widget_devices USING btree (user_id);
CREATE INDEX IF NOT EXISTS idx_widget_instances_user_id
  ON public.widget_instances USING btree (user_id);

DO $widget_user_fk_verify$
DECLARE
  target RECORD;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('widget_devices', 'idx_widget_devices_user_id'),
      ('widget_instances', 'idx_widget_instances_user_id')
    ) AS targets(table_name, index_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_index AS index_row
      JOIN pg_catalog.pg_class AS index_relation ON index_relation.oid = index_row.indexrelid
      JOIN pg_catalog.pg_am AS access_method ON access_method.oid = index_relation.relam
      JOIN pg_catalog.pg_opclass AS operator_class ON operator_class.oid = index_row.indclass[0]
      JOIN pg_catalog.pg_attribute AS attribute_row
        ON attribute_row.attrelid = index_row.indrelid AND attribute_row.attname = 'user_id'
        AND attribute_row.attnum > 0 AND NOT attribute_row.attisdropped
      WHERE index_row.indexrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', target.index_name))
        AND index_row.indrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', target.table_name))
        AND index_relation.relkind = 'i' AND access_method.amname = 'btree'
        AND index_row.indisvalid AND index_row.indisready AND index_row.indislive
        AND NOT index_row.indisunique AND NOT index_row.indisprimary AND NOT index_row.indisexclusion
        AND index_row.indnkeyatts = 1 AND index_row.indnatts = 1
        AND index_row.indkey[0] = attribute_row.attnum AND index_row.indoption[0] = 0
        AND index_row.indcollation[0] = 0
        AND operator_class.opcnamespace = 'pg_catalog'::pg_catalog.regnamespace
        AND operator_class.opcname = 'uuid_ops' AND operator_class.opcdefault
        AND index_row.indpred IS NULL AND index_row.indexprs IS NULL
    ) THEN
      RAISE EXCEPTION 'widget owner FK index postcondition failed: public.%', target.index_name;
    END IF;
  END LOOP;
END
$widget_user_fk_verify$;

SET LOCAL statement_timeout = DEFAULT;
SET LOCAL lock_timeout = DEFAULT;
