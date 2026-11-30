-- Synthetic-only blackbox owner race fixture. Requires a dedicated blackbox_owner_* database.
-- Auth helpers and roles are inherited from the pinned local Supabase SQL profile.
DO $preflight$
BEGIN
  IF current_database() NOT LIKE 'blackbox_owner_%' OR to_regprocedure('auth.uid()') IS NULL THEN
    RAISE EXCEPTION 'blackbox fixture requires a dedicated local Supabase-profile database';
  END IF;
END;
$preflight$;

CREATE TABLE IF NOT EXISTS public.projects (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
CREATE TABLE IF NOT EXISTS public.black_box_entries (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  project_id uuid,
  content text,
  date date,
  created_at timestamptz,
  updated_at timestamptz,
  is_read boolean,
  is_completed boolean,
  completed_at timestamptz,
  is_archived boolean,
  snooze_until timestamptz,
  snooze_count integer,
  deleted_at timestamptz,
  focus_meta jsonb
);
CREATE TABLE IF NOT EXISTS public.sync_protocol_state (
  scope text PRIMARY KEY,
  min_protocol_version integer,
  deployment_epoch bigint
);
CREATE TABLE IF NOT EXISTS public.sync_operation_log (
  operation_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  entity_type text,
  entity_id uuid,
  status text,
  reject_reason text,
  protocol_version integer,
  deployment_epoch bigint,
  deployment_target text,
  client_git_sha text,
  client_origin text,
  result_payload jsonb
);
CREATE OR REPLACE FUNCTION public.sync_extract_local_updated(payload jsonb, entity_key text)
RETURNS timestamptz LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $extract$
  SELECT NULLIF(COALESCE(payload->entity_key->>'updated_at', payload->entity_key->>'updatedAt'), '')::timestamptz;
$extract$;
ALTER TABLE public.black_box_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.black_box_entries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fixture_blackbox_owner ON public.black_box_entries;
CREATE POLICY fixture_blackbox_owner ON public.black_box_entries FOR ALL TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.black_box_entries TO authenticated;
REVOKE ALL ON public.sync_operation_log, public.sync_protocol_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sync_operation_log, public.sync_protocol_state TO service_role;
INSERT INTO public.sync_protocol_state VALUES ('global', 1, 0)
  ON CONFLICT (scope) DO UPDATE SET min_protocol_version = 1, deployment_epoch = 0;

CREATE OR REPLACE FUNCTION public.fixture_blackbox_before_insert()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $barrier$
BEGIN
  IF current_setting('blackbox_test.pause_before_insert', true) = 'on' THEN
    PERFORM pg_advisory_xact_lock(789760240::bigint);
  END IF;
  RETURN NEW;
END;
$barrier$;
DROP TRIGGER IF EXISTS fixture_blackbox_before_insert ON public.black_box_entries;
CREATE TRIGGER fixture_blackbox_before_insert BEFORE INSERT ON public.black_box_entries
  FOR EACH ROW EXECUTE FUNCTION public.fixture_blackbox_before_insert();