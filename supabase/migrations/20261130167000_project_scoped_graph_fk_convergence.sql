-- Enforce same-project graph references at the database boundary. The unique
-- index is required as the composite FK target; the existing single-column FKs
-- are replaced so parent/connection endpoints cannot cross projects.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_id_project_id
  ON public.tasks (id, project_id);

ALTER TABLE public.tasks
  DROP CONSTRAINT IF EXISTS tasks_parent_id_fkey;
ALTER TABLE public.tasks
  ADD CONSTRAINT tasks_parent_project_fkey
  FOREIGN KEY (parent_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE SET NULL (parent_id)
  NOT VALID;

ALTER TABLE public.connections
  DROP CONSTRAINT IF EXISTS connections_source_id_fkey;
ALTER TABLE public.connections
  DROP CONSTRAINT IF EXISTS connections_target_id_fkey;
ALTER TABLE public.connections
  ADD CONSTRAINT connections_source_project_fkey
  FOREIGN KEY (source_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE CASCADE
  NOT VALID;
ALTER TABLE public.connections
  ADD CONSTRAINT connections_target_project_fkey
  FOREIGN KEY (target_id, project_id)
  REFERENCES public.tasks (id, project_id)
  ON DELETE CASCADE
  NOT VALID;

ALTER TABLE public.tasks
  VALIDATE CONSTRAINT tasks_parent_project_fkey;
ALTER TABLE public.connections
  VALIDATE CONSTRAINT connections_source_project_fkey;
ALTER TABLE public.connections
  VALIDATE CONSTRAINT connections_target_project_fkey;

COMMENT ON CONSTRAINT tasks_parent_project_fkey ON public.tasks IS
  'Parent task must belong to the same project.';
COMMENT ON CONSTRAINT connections_source_project_fkey ON public.connections IS
  'Connection source must belong to the connection project.';
COMMENT ON CONSTRAINT connections_target_project_fkey ON public.connections IS
  'Connection target must belong to the connection project.';
