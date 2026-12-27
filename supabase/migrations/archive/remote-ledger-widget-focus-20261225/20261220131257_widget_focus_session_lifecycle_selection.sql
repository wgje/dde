-- Prefer the newest focus-session lifecycle instead of the row with the latest
-- revision timestamp, and expose an owner-scoped focusSessionsWatermark
-- (max(updated_at)) independent of which lifecycle row is selected. A late
-- update to an old ended session may refresh updated_at, but it must neither
-- shadow a newer active session nor resurrect an older unended session after a
-- newer lifecycle has ended. The separate watermark lets summary version
-- cursors remain monotonic when lifecycle selection changes rows.
--
-- Source preimage: 20261213040000_widget_summary_dock_completion_filter.sql
-- Source SHA256: 5b1f890859971b6893e59526be9d03b4875b6aa5a442d9721720282688e4e30d
-- Reviewed prosrc canonical predecessor: 18772b41cb1a4394c43ad34b092c6efe809bc95a3646ce1b64494753161529b6
-- Reviewed prosrc local-only unpublished candidate preimage: 847f295a8192a3b1a1a5ebdc2a34a0131098a6528a04d3648b6aa506edf4d61f (not production evidence)
-- Reviewed prosrc postimage: ec9c0cacd670b4f7134a8e7ff4e4495d010992bd20ba509f9690f2e85fdc5e78
-- This forward migration changes only focus-session lifecycle selection and the
-- additive owner-scoped watermark. Existing summary aggregation behavior is
-- unchanged. It pins the canonical function signature, body, search path,
-- volatility and ACL boundary before replacement so an unknown live definition
-- cannot be overwritten. The 847f... hash is accepted solely to converge a
-- local database that applied the previous unpublished candidate; it is not
-- production evidence.
--
-- Lifecycle order is: started_at DESC, updated_at DESC, id DESC.
-- ended_at is deliberately not a selection predicate: active-first selection
-- would resurrect an older unended row after a newer lifecycle has ended.

BEGIN;
SET LOCAL statement_timeout = '30s';
SET LOCAL lock_timeout = '5s';
SET LOCAL TIME ZONE 'UTC';

DO $widget_summary_focus_lifecycle_preimage_guard$
DECLARE
  v_function oid := to_regprocedure('public.widget_summary_wave1(uuid,date,integer)');
  v_owner text;
  v_language_oid oid;
  v_security_definer boolean;
  v_volatility "char";
  v_config text[];
  v_return_type oid;
  v_arg_names text[];
  v_arg_default_count smallint;
  v_arg_defaults text;
  v_body_hash text;
  v_canonical_preimage_hash constant text := '18772b41cb1a4394c43ad34b092c6efe809bc95a3646ce1b64494753161529b6';
  -- Local-only unpublished candidate convergence only; not production evidence.
  v_unpublished_candidate_preimage_hash constant text := '847f295a8192a3b1a1a5ebdc2a34a0131098a6528a04d3648b6aa506edf4d61f';
  v_postimage_hash constant text := 'ec9c0cacd670b4f7134a8e7ff4e4495d010992bd20ba509f9690f2e85fdc5e78';
BEGIN
  IF v_function IS NULL THEN
    RAISE EXCEPTION 'widget_summary_wave1 preimage is missing';
  END IF;
  SELECT p.prosrc, pg_catalog.pg_get_userbyid(p.proowner),
         p.prolang, p.prosecdef, p.provolatile, p.proconfig, p.prorettype,
         p.proargnames, p.pronargdefaults,
         pg_catalog.pg_get_expr(p.proargdefaults, 0)
    INTO v_body_hash, v_owner,
         v_language_oid, v_security_definer, v_volatility, v_config, v_return_type,
         v_arg_names, v_arg_default_count, v_arg_defaults
    FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_function;
  v_body_hash := encode(extensions.digest(v_body_hash, 'sha256'), 'hex');
  IF v_owner IS DISTINCT FROM 'postgres'
     OR v_language_oid IS DISTINCT FROM (
       SELECT l.oid FROM pg_catalog.pg_language AS l WHERE l.lanname = 'plpgsql'
     )
     OR v_security_definer IS NOT TRUE
     OR v_volatility IS DISTINCT FROM 's'
     OR v_return_type IS DISTINCT FROM 'jsonb'::regtype
     OR v_arg_names IS DISTINCT FROM ARRAY['p_user_id', 'p_today', 'p_preview_limit']::text[]
     OR v_arg_default_count IS DISTINCT FROM 1
     OR v_arg_defaults IS DISTINCT FROM '6'
     OR NOT (
       ((v_body_hash = v_canonical_preimage_hash
         OR v_body_hash = v_unpublished_candidate_preimage_hash)
        AND v_config = ARRAY['search_path=pg_catalog, public']::text[])
       OR (v_body_hash = v_postimage_hash AND v_config = ARRAY['search_path=pg_catalog, public']::text[])
     ) THEN
    RAISE EXCEPTION 'widget_summary_wave1 preimage is not the reviewed focus lifecycle shape';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_proc AS metadata
      CROSS JOIN LATERAL pg_catalog.aclexplode(
        COALESCE(metadata.proacl, pg_catalog.acldefault('f', metadata.proowner))
      ) AS acl
      LEFT JOIN pg_catalog.pg_roles AS grantee ON grantee.oid = acl.grantee
     WHERE metadata.oid = v_function
       AND acl.privilege_type = 'EXECUTE'
       AND (
         acl.grantee = 0
         OR grantee.rolname IS NULL
         OR grantee.rolname NOT IN ('postgres', 'service_role')
         OR (grantee.rolname = 'service_role' AND acl.is_grantable)
       )
  ) THEN
    RAISE EXCEPTION 'widget_summary_wave1 preimage ACL is outside the reviewed boundary';
  END IF;
  IF NOT has_function_privilege('service_role', v_function, 'EXECUTE')
     OR has_function_privilege('anon', v_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'widget_summary_wave1 preimage ACL is outside the reviewed boundary';
  END IF;
END;
$widget_summary_focus_lifecycle_preimage_guard$;

create or replace function public.widget_summary_wave1(
  p_user_id uuid,
  p_today date,
  p_preview_limit int default 6
)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_session_json jsonb := null;
  v_focus_sessions_watermark timestamptz;
  v_accessible_project_ids uuid[] := array[]::uuid[];
  v_pending_count int := 0;
  v_unread_count int := 0;
  v_preview jsonb := '[]'::jsonb;
  v_black_box_watermark timestamptz;
  v_gate_read_cooldown_cutoff timestamptz := now() - interval '30 minutes';
  v_next_gate_review_at timestamptz;
  v_dock_count int := 0;
  v_dock_watermark timestamptz;
begin
  -- focus_sessions row identity represents one lifecycle generation. The
  -- started_at value is its generation key; updated_at is only a revision
  -- tie-breaker. A late update to an old ended row must neither shadow a newer
  -- active lifecycle nor resurrect an older unended row after a newer lifecycle
  -- has ended.
  select jsonb_build_object(
    'id', id,
    'updated_at', updated_at,
    'session_state', session_state
  )
    into v_session_json
    from public.focus_sessions
    where user_id = p_user_id
    order by started_at desc, updated_at desc, id desc
    limit 1;

  -- The version watermark is owner-scoped and independent of which lifecycle row
  -- is selected above. A late update to an older session may keep this watermark
  -- monotonic when lifecycle selection moves to a row with an older updated_at.
  select max(updated_at)
    into v_focus_sessions_watermark
    from public.focus_sessions
    where user_id = p_user_id;

  select coalesce(array_agg(id), array[]::uuid[])
    into v_accessible_project_ids
    from public.projects
    where owner_id = p_user_id
      and deleted_at is null;

  select count(*)::int
    into v_pending_count
    from public.black_box_entries
    where user_id = p_user_id
      and deleted_at is null
      and is_completed = false
      and is_archived = false
      and date < p_today
      and (snooze_until is null or snooze_until <= p_today)
      and (is_read = false or updated_at <= v_gate_read_cooldown_cutoff);

  select count(*)::int
    into v_unread_count
    from public.black_box_entries
    where user_id = p_user_id
      and deleted_at is null
      and is_read = false
      and is_completed = false
      and is_archived = false
      and date < p_today
      and (snooze_until is null or snooze_until <= p_today);

  select max(updated_at)
    into v_black_box_watermark
    from public.black_box_entries
    where user_id = p_user_id
      and deleted_at is null
      and is_archived = false
      and date < p_today;

  select min(updated_at + interval '30 minutes')
    into v_next_gate_review_at
    from public.black_box_entries
    where user_id = p_user_id
      and deleted_at is null
      and is_read = true
      and is_completed = false
      and is_archived = false
      and date < p_today
      and (snooze_until is null or snooze_until <= p_today)
      and updated_at > v_gate_read_cooldown_cutoff;

  select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', bb.id,
        'date', bb.date,
        'project_id', bb.project_id,
        'content', bb.content,
        'is_read', bb.is_read,
        'created_at', bb.created_at,
        'snooze_until', bb.snooze_until,
        'updated_at', bb.updated_at
      ) order by bb.created_at asc
    ), '[]'::jsonb)
    into v_preview
    from (
      select id, date, project_id, content, is_read, created_at, snooze_until, updated_at
        from public.black_box_entries
        where user_id = p_user_id
          and deleted_at is null
          and is_completed = false
          and is_archived = false
          and date < p_today
          and (snooze_until is null or snooze_until <= p_today)
          and (is_read = false or updated_at <= v_gate_read_cooldown_cutoff)
        order by created_at asc
        limit greatest(p_preview_limit, 0)
    ) bb;

  if array_length(v_accessible_project_ids, 1) is not null then
    select (count(*) filter (where status is distinct from 'completed'))::int,
           max(updated_at)
      into v_dock_count, v_dock_watermark
      from public.tasks
      where project_id = any(v_accessible_project_ids)
        and deleted_at is null
        and parking_meta @> '{"state":"parked"}'::jsonb;
  end if;

  return jsonb_build_object(
    'focusSession', v_session_json,
    'focusSessionsWatermark', v_focus_sessions_watermark,
    'accessibleProjectIds', to_jsonb(v_accessible_project_ids),
    'pendingBlackBoxCount', v_pending_count,
    'unreadBlackBoxCount', v_unread_count,
    'nextGateReviewAt', v_next_gate_review_at,
    'blackBoxPreview', v_preview,
    'blackBoxWatermark', v_black_box_watermark,
    'dockCount', v_dock_count,
    'dockWatermark', v_dock_watermark
  );
end;
$$;

revoke all on function public.widget_summary_wave1(uuid, date, int) from public, anon, authenticated;
grant execute on function public.widget_summary_wave1(uuid, date, int) to service_role;
comment on function public.widget_summary_wave1(uuid, date, int) is
  'Widget summary 第一波聚合：focus_sessions + projects + black_box read cooldown pending/unread counts/preview/watermark + dock count/watermark 合并到单次 RPC。';

DO $widget_summary_focus_lifecycle_postcondition$
DECLARE
  v_function oid := to_regprocedure('public.widget_summary_wave1(uuid,date,integer)');
  v_body_hash text;
  v_owner text;
  v_security_definer boolean;
  v_volatility "char";
  v_config text[];
BEGIN
  SELECT encode(extensions.digest(p.prosrc, 'sha256'), 'hex'),
         pg_catalog.pg_get_userbyid(p.proowner),
         p.prosecdef, p.provolatile, p.proconfig
    INTO v_body_hash, v_owner, v_security_definer, v_volatility, v_config
    FROM pg_catalog.pg_proc AS p
   WHERE p.oid = v_function;
  IF v_body_hash IS DISTINCT FROM 'ec9c0cacd670b4f7134a8e7ff4e4495d010992bd20ba509f9690f2e85fdc5e78'
     OR v_owner IS DISTINCT FROM 'postgres'
     OR v_security_definer IS NOT TRUE
     OR v_volatility IS DISTINCT FROM 's'
     OR v_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public']::text[]
     OR NOT has_function_privilege('service_role', v_function, 'EXECUTE')
     OR has_function_privilege('anon', v_function, 'EXECUTE')
     OR has_function_privilege('authenticated', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'widget_summary_wave1 focus lifecycle/watermark postcondition failed';
  END IF;
END;
$widget_summary_focus_lifecycle_postcondition$;

COMMIT;

