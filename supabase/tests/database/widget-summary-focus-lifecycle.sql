-- Synthetic, rollback-only contract for the active widget summary RPC.
BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL TIME ZONE 'UTC';

INSERT INTO auth.users (id) VALUES
  ('bc9b3e07-0000-4000-8000-000000000001'),
  ('bc9b3e07-0000-4000-8000-000000000002'),
  ('bc9b3e07-0000-4000-8000-000000000003');

INSERT INTO public.focus_sessions (id, user_id, started_at, ended_at, session_state, updated_at) VALUES
  ('bc9b3e07-0000-4000-8000-000000000011', 'bc9b3e07-0000-4000-8000-000000000001',
   '2026-12-20 08:00:00+00', NULL, '{}', '2026-12-20 13:00:00.123456+00'),
  ('bc9b3e07-0000-4000-8000-000000000012', 'bc9b3e07-0000-4000-8000-000000000001',
   '2026-12-20 10:00:00+00', '2026-12-20 12:00:00+00', '{}', '2026-12-20 12:00:00.123455+00'),
  ('bc9b3e07-0000-4000-8000-000000000021', 'bc9b3e07-0000-4000-8000-000000000002',
   '2026-12-20 14:00:00+00', NULL, '{}', '2026-12-20 16:00:00.000001+00');

SET LOCAL ROLE service_role;
DO $focus_lifecycle$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.widget_summary_wave1('bc9b3e07-0000-4000-8000-000000000001', DATE '2026-12-20', 6);
  IF (v_result #>> '{focusSession,id}') IS DISTINCT FROM 'bc9b3e07-0000-4000-8000-000000000012'
     OR (v_result #>> '{focusSession,updated_at}')::timestamptz IS DISTINCT FROM TIMESTAMPTZ '2026-12-20 12:00:00.123455+00'
     OR (v_result ->> 'focusSessionsWatermark')::timestamptz IS DISTINCT FROM TIMESTAMPTZ '2026-12-20 13:00:00.123456+00'
  THEN
    RAISE EXCEPTION 'Late update to an older session changed the lifecycle or crossed the owner watermark boundary';
  END IF;

  v_result := public.widget_summary_wave1('bc9b3e07-0000-4000-8000-000000000002', DATE '2026-12-20');
  IF (v_result #>> '{focusSession,id}') IS DISTINCT FROM 'bc9b3e07-0000-4000-8000-000000000021'
     OR (v_result ->> 'focusSessionsWatermark')::timestamptz IS DISTINCT FROM TIMESTAMPTZ '2026-12-20 16:00:00.000001+00'
  THEN
    RAISE EXCEPTION 'Second owner received the wrong Focus lifecycle or watermark';
  END IF;

  v_result := public.widget_summary_wave1('bc9b3e07-0000-4000-8000-000000000003', DATE '2026-12-20');
  IF (v_result -> 'focusSession') IS DISTINCT FROM 'null'::jsonb
     OR (v_result -> 'focusSessionsWatermark') IS DISTINCT FROM 'null'::jsonb
  THEN
    RAISE EXCEPTION 'An owner with no sessions received a lifecycle or watermark';
  END IF;
END;
$focus_lifecycle$;
RESET ROLE;
ROLLBACK;
