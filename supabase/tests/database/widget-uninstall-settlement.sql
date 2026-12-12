-- Synthetic Supabase sandbox only. No production rows are read or changed.
BEGIN;
INSERT INTO auth.users (id) VALUES ('72f2193b-011a-4ff9-8717-7583bc34c63b');
INSERT INTO public.widget_devices (
  id, user_id, platform, installation_id, token_hash, secret_hash,
  binding_generation, expires_at, last_bound_user_hash
) VALUES (
  'bcf63af6-7424-4e17-b7bb-7dfbc53c9e4e', '72f2193b-011a-4ff9-8717-7583bc34c63b',
  'android-widget', 'synthetic-uninstall', repeat('a', 64), repeat('b', 64), 1,
  now() + INTERVAL '1 hour', repeat('c', 64)
);
INSERT INTO public.widget_instances (id, device_id, user_id, platform, host_instance_id, size_bucket, binding_generation)
VALUES
  ('f92e07f8-49fb-4d74-9bd1-c45b5a11f332', 'bcf63af6-7424-4e17-b7bb-7dfbc53c9e4e',
   '72f2193b-011a-4ff9-8717-7583bc34c63b', 'android-widget', 'synthetic-host-1', '2x2', 1),
  ('f92e07f8-49fb-4d74-9bd1-c45b5a11f333', 'bcf63af6-7424-4e17-b7bb-7dfbc53c9e4e',
   '72f2193b-011a-4ff9-8717-7583bc34c63b', 'android-widget', 'synthetic-host-2', '2x2', 1);

DO $acl$
DECLARE
  routine REGPROCEDURE := 'public.apply_widget_uninstall_instance(uuid,uuid,text,text,text,text,integer,uuid,text)'::REGPROCEDURE;
BEGIN
  IF has_function_privilege('anon', routine, 'EXECUTE')
    OR has_function_privilege('authenticated', routine, 'EXECUTE')
    OR NOT has_function_privilege('service_role', routine, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Widget uninstall must be restricted to the service role';
  END IF;
END;
$acl$;

SET LOCAL ROLE service_role;
DO $behavior$
DECLARE
  device_id CONSTANT UUID := 'bcf63af6-7424-4e17-b7bb-7dfbc53c9e4e';
  owner_id CONSTANT UUID := '72f2193b-011a-4ff9-8717-7583bc34c63b';
  removed_id CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11f332';
  other_id CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11f333';
  missing_id CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11f399';
  token_hash CONSTANT TEXT := repeat('a', 64);
  secret_hash CONSTANT TEXT := repeat('b', 64);
  first_uninstall TIMESTAMPTZ;
  test_case RECORD;
  outcome TEXT;
BEGIN
  FOR test_case IN SELECT * FROM (VALUES
    (2, token_hash, secret_hash, removed_id, 'synthetic-host-1', 'stale_binding'),
    (1, repeat('d', 64), secret_hash, removed_id, 'synthetic-host-1', 'stale_binding'),
    (1, token_hash, repeat('d', 64), removed_id, 'synthetic-host-1', 'stale_binding'),
    (1, token_hash, secret_hash, missing_id, 'synthetic-host-1', 'instance_not_found'),
    (1, token_hash, secret_hash, removed_id, 'synthetic-host-2', 'instance_conflict'),
    (1, token_hash, secret_hash, removed_id, 'synthetic-host-1', 'uninstalled'),
    (1, token_hash, secret_hash, removed_id, 'synthetic-host-1', 'already_uninstalled')
  ) AS cases(generation, token, secret, instance_id, host_id, expected)
  LOOP
    SELECT public.apply_widget_uninstall_instance(device_id, owner_id, 'android-widget',
      'synthetic-uninstall', test_case.token, test_case.secret, test_case.generation,
      test_case.instance_id, test_case.host_id)->>'status' INTO outcome;
    IF outcome IS DISTINCT FROM test_case.expected THEN
      RAISE EXCEPTION 'Unexpected widget uninstall result, expected %, got %', test_case.expected, outcome;
    END IF;
    IF outcome = 'uninstalled' THEN
      SELECT uninstalled_at INTO first_uninstall FROM public.widget_instances WHERE id = removed_id;
    END IF;
    IF (SELECT uninstalled_at FROM public.widget_instances WHERE id = removed_id) IS DISTINCT FROM first_uninstall
      OR (SELECT uninstalled_at FROM public.widget_instances WHERE id = other_id) IS NOT NULL
    THEN
      RAISE EXCEPTION 'Unexpected change to a widget instance or its original uninstall time';
    END IF;
  END LOOP;
  IF first_uninstall IS NULL THEN RAISE EXCEPTION 'No uninstall was stored'; END IF;
END;
$behavior$;
ROLLBACK;
