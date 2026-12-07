-- Server-owned structural revision. This is a version counter, never an entity ID.
-- Foundation only: an inverse still requires an owner/operation-bound actual postimage receipt.
-- Content-only writes do not invalidate a structural receipt. Older writers cannot reset it.
DO $preflight$
DECLARE existing_function record; existing_column record;
BEGIN
  SELECT a.atttypid, a.attnotnull, a.attidentity, a.attgenerated, pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_value
    INTO existing_column FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='public.tasks'::regclass AND a.attname='structure_revision' AND NOT a.attisdropped;
  IF FOUND AND (existing_column.atttypid IS DISTINCT FROM 'bigint'::regtype
    OR NOT existing_column.attnotnull OR existing_column.default_value IS DISTINCT FROM '0'
    OR existing_column.attidentity<>'' OR existing_column.attgenerated<>''
    OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conrelid='public.tasks'::regclass
      AND c.contype='c' AND c.convalidated
      AND pg_catalog.pg_get_expr(c.conbin,c.conrelid)='(structure_revision >= 0)')) THEN
    RAISE EXCEPTION 'unreviewed tasks.structure_revision column contract';
  END IF;
  SELECT p.prosrc,p.prosecdef,p.proconfig,p.prorettype INTO existing_function
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='guard_task_structure_revision' AND p.pronargs=0;
  IF FOUND AND (pg_catalog.md5(pg_catalog.replace(existing_function.prosrc,chr(13)||chr(10),chr(10))) IS DISTINCT FROM '808dd2c164422291e9324227b0525f9c'
    OR existing_function.prosecdef OR existing_function.prorettype IS DISTINCT FROM 'trigger'::regtype
    OR existing_function.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']::text[]) THEN
    RAISE EXCEPTION 'unreviewed guard_task_structure_revision function contract';
  END IF;
  IF EXISTS(SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid='public.tasks'::regclass
    AND t.tgname='zz_task_structure_revision_guard' AND (t.tgtype<>23 OR t.tgenabled<>'O'
      OR t.tgattr::text<>'' OR t.tgqual IS NOT NULL OR t.tgnargs<>0
      OR t.tgfoid IS DISTINCT FROM pg_catalog.to_regprocedure('public.guard_task_structure_revision()'))) THEN
    RAISE EXCEPTION 'unreviewed zz_task_structure_revision_guard trigger contract';
  END IF;
END;
$preflight$;

ALTER TABLE public.tasks ADD COLUMN IF NOT EXISTS structure_revision bigint NOT NULL DEFAULT 0
  CHECK (structure_revision >= 0);
COMMENT ON COLUMN public.tasks.structure_revision IS
  'Server-owned monotonic structural version, not an entity ID; content-only writes preserve it. Legacy revision zero is not historical inverse evidence.';

CREATE OR REPLACE FUNCTION public.guard_task_structure_revision()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.structure_revision := 0;
  ELSIF ROW(NEW.project_id, NEW.parent_id, NEW.stage, NEW."order", NEW.rank, NEW.x, NEW.y, NEW.short_id, NEW.deleted_at, NEW.parking_meta)
    IS DISTINCT FROM ROW(OLD.project_id, OLD.parent_id, OLD.stage, OLD."order", OLD.rank, OLD.x, OLD.y, OLD.short_id, OLD.deleted_at, OLD.parking_meta) THEN
    NEW.structure_revision := OLD.structure_revision + 1;
  ELSE
    NEW.structure_revision := OLD.structure_revision;
  END IF;
  RETURN NEW;
END;
$function$;

-- Run after the existing normalization/validation BEFORE triggers, not only UPDATE OF:
-- the comparison must observe actual row changes, including legacy-writer omissions.
CREATE OR REPLACE TRIGGER zz_task_structure_revision_guard
BEFORE INSERT OR UPDATE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.guard_task_structure_revision();
REVOKE ALL ON FUNCTION public.guard_task_structure_revision() FROM PUBLIC,anon,authenticated,service_role;
NOTIFY pgrst,'reload schema';
