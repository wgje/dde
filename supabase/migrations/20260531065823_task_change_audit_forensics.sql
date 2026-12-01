CREATE TABLE IF NOT EXISTS public.task_change_audit (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id         UUID NOT NULL,
  project_id      UUID,
  owner_id        UUID,
  op              TEXT NOT NULL,
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  old_stage       INTEGER,
  old_parent_id   UUID,
  old_content     TEXT,
  old_title       TEXT,
  old_updated_at  TIMESTAMPTZ,
  old_deleted_at  TIMESTAMPTZ,
  old_record      JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS task_change_audit_task_idx
  ON public.task_change_audit (task_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS task_change_audit_project_idx
  ON public.task_change_audit (project_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS task_change_audit_owner_idx
  ON public.task_change_audit (owner_id, changed_at DESC);

CREATE OR REPLACE FUNCTION public.capture_task_change_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner UUID;
BEGIN
  SELECT p.owner_id INTO v_owner FROM public.projects p WHERE p.id = OLD.project_id;

  INSERT INTO public.task_change_audit (
    task_id, project_id, owner_id, op, old_stage, old_parent_id,
    old_content, old_title, old_updated_at, old_deleted_at, old_record
  )
  VALUES (
    OLD.id, OLD.project_id, v_owner, TG_OP, OLD.stage, OLD.parent_id,
    OLD.content, OLD.title, OLD.updated_at, OLD.deleted_at, to_jsonb(OLD)
  );

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_task_change_audit_update ON public.tasks;
CREATE TRIGGER trg_task_change_audit_update
  AFTER UPDATE ON public.tasks
  FOR EACH ROW
  WHEN (
    OLD.stage IS DISTINCT FROM NEW.stage
    OR OLD.parent_id IS DISTINCT FROM NEW.parent_id
    OR OLD.content IS DISTINCT FROM NEW.content
    OR OLD.title IS DISTINCT FROM NEW.title
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
  )
  EXECUTE FUNCTION public.capture_task_change_audit();

DROP TRIGGER IF EXISTS trg_task_change_audit_delete ON public.tasks;
CREATE TRIGGER trg_task_change_audit_delete
  AFTER DELETE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION public.capture_task_change_audit();

ALTER TABLE public.task_change_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS task_change_audit_owner_select ON public.task_change_audit;
CREATE POLICY task_change_audit_owner_select
  ON public.task_change_audit
  FOR SELECT
  TO authenticated
  USING (owner_id = auth.uid());

REVOKE ALL ON public.task_change_audit FROM PUBLIC, anon;
GRANT SELECT ON public.task_change_audit TO authenticated;

COMMENT ON TABLE public.task_change_audit IS
  '任务关键字段(stage/parent_id/content/title/deleted_at)变更与删除的只追加前像审计, 用于事故取证与恢复。';
COMMENT ON FUNCTION public.capture_task_change_audit() IS
  '由 tasks 表触发器调用, 在关键字段变更或删除时写入变更前完整前像到 task_change_audit。';