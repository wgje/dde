BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP POLICY IF EXISTS task_structure_task_only_restores_owner_access ON public.task_structure_task_only_restore_receipts;
CREATE POLICY task_structure_task_only_restores_owner_access
  ON public.task_structure_task_only_restore_receipts FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));
NOTIFY pgrst, 'reload schema';
COMMIT;
