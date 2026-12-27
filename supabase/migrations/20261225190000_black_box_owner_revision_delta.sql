BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;

-- Prevent a write between seeding the feed and registering its triggers.
LOCK TABLE public.black_box_entries IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE public.black_box_sync_heads (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision > 0)
);
CREATE TABLE public.black_box_sync_changes (
  user_id uuid NOT NULL REFERENCES public.black_box_sync_heads(user_id) ON DELETE CASCADE,
  entry_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision > 0),
  removed boolean NOT NULL,
  PRIMARY KEY (user_id, entry_id),
  UNIQUE (user_id, revision)
);
ALTER TABLE public.black_box_sync_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.black_box_sync_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.black_box_sync_heads, public.black_box_sync_changes
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.black_box_sync_heads (user_id, revision)
SELECT user_id, count(*) FROM public.black_box_entries GROUP BY user_id;

INSERT INTO public.black_box_sync_changes (user_id, entry_id, revision, removed)
SELECT user_id, id, row_number() OVER (PARTITION BY user_id ORDER BY id), false
FROM public.black_box_entries;

ALTER TABLE public.black_box_sync_heads FORCE ROW LEVEL SECURITY;
ALTER TABLE public.black_box_sync_changes FORCE ROW LEVEL SECURITY;

CREATE FUNCTION public.capture_black_box_sync_changes()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog
AS $capture$
DECLARE
  changed_rows_sql text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    changed_rows_sql := 'SELECT user_id, id, false AS removed FROM new_entries';
  ELSIF TG_OP = 'DELETE' THEN
    changed_rows_sql := 'SELECT user_id, id, true AS removed FROM old_entries';
  ELSE
    changed_rows_sql := $update$
      SELECT coalesce(n.user_id, o.user_id) AS user_id,
             coalesce(n.id, o.id) AS id, n.id IS NULL AS removed
      FROM old_entries o FULL JOIN new_entries n ON n.id = o.id AND n.user_id = o.user_id
      WHERE n IS DISTINCT FROM o
    $update$;
  END IF;

  -- SQL fragments are constants. The transition tables contain only the current statement.
  EXECUTE format($capture_sql$
    WITH changes AS MATERIALIZED (
      SELECT c.user_id, c.id, c.removed,
        row_number() OVER (PARTITION BY c.user_id ORDER BY c.id DESC) - 1 AS offset_from_head
      FROM (%s) c
      JOIN auth.users u ON u.id = c.user_id
    ), heads AS (
      INSERT INTO public.black_box_sync_heads AS h (user_id, revision)
      SELECT user_id, count(*) FROM changes GROUP BY user_id ORDER BY user_id
      ON CONFLICT (user_id) DO UPDATE SET revision = h.revision + excluded.revision
      RETURNING user_id, revision
    )
    INSERT INTO public.black_box_sync_changes (user_id, entry_id, revision, removed)
    SELECT c.user_id, c.id, h.revision - c.offset_from_head, c.removed
    FROM changes c JOIN heads h USING (user_id)
    ON CONFLICT (user_id, entry_id) DO UPDATE
      SET revision = excluded.revision, removed = excluded.removed
  $capture_sql$, changed_rows_sql);
  RETURN NULL;
END;
$capture$;

ALTER FUNCTION public.capture_black_box_sync_changes() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.capture_black_box_sync_changes()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER capture_black_box_sync_insert
  AFTER INSERT ON public.black_box_entries
  REFERENCING NEW TABLE AS new_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.capture_black_box_sync_changes();
CREATE TRIGGER capture_black_box_sync_update
  AFTER UPDATE ON public.black_box_entries
  REFERENCING OLD TABLE AS old_entries NEW TABLE AS new_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.capture_black_box_sync_changes();
CREATE TRIGGER capture_black_box_sync_delete
  AFTER DELETE ON public.black_box_entries
  REFERENCING OLD TABLE AS old_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.capture_black_box_sync_changes();

CREATE FUNCTION public.get_black_box_sync_delta(
  p_after bigint DEFAULT 0,
  p_until bigint DEFAULT NULL,
  p_limit integer DEFAULT 200
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $read$
DECLARE
  v_user uuid := auth.uid();
  v_head bigint;
  v_until bigint;
  v_result jsonb;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'black_box_sync_requires_owner' USING ERRCODE = '42501';
  END IF;
  IF p_after IS NULL OR p_after < 0 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'black_box_sync_invalid_page' USING ERRCODE = '22023';
  END IF;
  SELECT revision INTO v_head FROM public.black_box_sync_heads WHERE user_id = v_user;
  v_head := coalesce(v_head, 0);
  v_until := coalesce(p_until, v_head);
  IF p_after > v_until OR v_until > v_head THEN
    RAISE EXCEPTION 'black_box_sync_invalid_bounds' USING ERRCODE = '22023';
  END IF;

  WITH bounded AS MATERIALIZED (
    SELECT c.entry_id, c.revision, c.removed
    FROM public.black_box_sync_changes c
    WHERE c.user_id = v_user AND c.revision > p_after AND c.revision <= v_until
    ORDER BY c.revision LIMIT p_limit + 1
  ), page AS (
    SELECT * FROM bounded ORDER BY revision LIMIT p_limit
  ), response AS (
    SELECT p.revision, p.entry_id, p.removed, b.id AS live_id,
      CASE WHEN b.id IS NOT NULL THEN jsonb_build_object(
        'id', b.id, 'user_id', b.user_id, 'project_id', b.project_id, 'content', b.content,
        'focus_meta', b.focus_meta, 'date', b.date, 'created_at', b.created_at,
        'updated_at', b.updated_at, 'completed_at', b.completed_at, 'is_read', b.is_read,
        'is_completed', b.is_completed, 'is_archived', b.is_archived,
        'snooze_until', b.snooze_until, 'snooze_count', b.snooze_count, 'deleted_at', b.deleted_at
      ) END AS entry
    FROM page p LEFT JOIN public.black_box_entries b
      ON NOT p.removed AND b.user_id = v_user AND b.id = p.entry_id
  )
  SELECT jsonb_build_object(
    'until', v_until::text,
    'next', (CASE WHEN (SELECT count(*) FROM bounded) > p_limit
      THEN max(revision) ELSE v_until END)::text,
    'changes', coalesce(jsonb_agg(jsonb_build_object(
      'revision', revision::text, 'id', entry_id, 'removed', removed, 'entry', entry
    ) ORDER BY revision), '[]'::jsonb),
    'inconsistent', coalesce(bool_or(NOT removed AND live_id IS NULL), false)
  ) INTO v_result FROM response;

  IF (v_result->>'inconsistent')::boolean THEN
    RAISE EXCEPTION 'black_box_sync_missing_live_row';
  END IF;
  RETURN v_result - 'inconsistent';
END;
$read$;

ALTER FUNCTION public.get_black_box_sync_delta(bigint, bigint, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_black_box_sync_delta(bigint, bigint, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_black_box_sync_delta(bigint, bigint, integer) TO authenticated;

COMMIT;
