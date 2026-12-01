SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE INDEX IF NOT EXISTS external_source_links_user_id_cursor_idx
  ON public.external_source_links (user_id, id);

CREATE INDEX IF NOT EXISTS idx_cleanup_logs_attachment_cursor
  ON public.cleanup_logs (created_at DESC)
  WHERE type = 'attachment_cleanup';

CREATE INDEX IF NOT EXISTS idx_tasks_nonempty_attachments_id
  ON public.tasks (id)
  WHERE attachments IS NOT NULL
    AND attachments <> '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_tasks_attachments_containment_gin
  ON public.tasks USING GIN (attachments jsonb_path_ops);

CREATE INDEX IF NOT EXISTS idx_tasks_project_created_id
  ON public.tasks (project_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_connection_tombstones_legacy_project_deleted
  ON public.connection_tombstones (project_id, deleted_at DESC)
  WHERE source_id IS NULL AND target_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_projects_owner_id_active
  ON public.projects (owner_id, id)
  WHERE deleted_at IS NULL;