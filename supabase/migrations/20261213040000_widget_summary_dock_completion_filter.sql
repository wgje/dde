-- Align widget summary dock count with the completed-task exclusion used by the
-- client projection. Completed parked rows remain in the watermark set so a
-- completion still invalidates stale summaries.
--
-- Source preimage: 20260522141000_widget_gate_read_cooldown_reassert.sql
-- SHA256: 199be1b750ff8e0ef6778405c33d18d49cd419f9a43a6b18ad64a5a0a158d2bd
-- Reviewed prosrc preimage: d1544a056adccd0fe745573d9d739345b3824e10fdbdd0bda8278191fa962fd8
-- Reviewed prosrc init body: 8e007ced01d1fe6ef24a6bd65b5200c080991362d5fccbfa5904db2bfe8ac1bf
-- Reviewed prosrc postimage: 18772b41cb1a4394c43ad34b092c6efe809bc95a3646ce1b64494753161529b6
-- This migration changes only dock count eligibility; all gate cooldown, owner,
-- project, soft-delete and preview behavior is intentionally unchanged. The
-- preimage guard also pins language, signature defaults and the ACL boundary
-- before the function body is replaced.

DO $widget_summary_dock_preimage_guard$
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
  v_preimage_hash constant text := 'd1544a056adccd0fe745573d9d739345b3824e10fdbdd0bda8278191fa962fd8';
  v_init_preimage_hash constant text := '8e007ced01d1fe6ef24a6bd65b5200c080991362d5fccbfa5904db2bfe8ac1bf';
  v_postimage_hash constant text := '18772b41cb1a4394c43ad34b092c6efe809bc95a3646ce1b64494753161529b6';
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
    FROM pg_proc AS p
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
       (v_body_hash = v_preimage_hash AND v_config = ARRAY['search_path=pg_catalog, public']::text[])
       OR (v_body_hash = v_init_preimage_hash AND v_config = ARRAY['search_path=public, pg_catalog']::text[])
       OR (v_body_hash = v_postimage_hash AND v_config = ARRAY['search_path=pg_catalog, public']::text[])
     ) THEN
    RAISE EXCEPTION 'widget_summary_wave1 preimage is not the reviewed gate-cooldown shape';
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
$widget_summary_dock_preimage_guard$;

-- Reassert Widget Gate read cooldown after device verification found remote drift:
-- - `read` hides an unfinished entry from Gate for 30 minutes.
-- - After the cooldown, the same unfinished entry can reappear with read-age metadata.
-- This keeps widget-summary aligned with the in-app Gate pendingBlackBoxEntries() filter.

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
  select jsonb_build_object(
    'id', id,
    'updated_at', updated_at,
    'session_state', session_state
  )
    into v_session_json
    from public.focus_sessions
    where user_id = p_user_id
    order by updated_at desc
    limit 1;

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
