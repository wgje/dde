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
  versioned_routine REGPROCEDURE := 'public.apply_widget_uninstall_instance_v2(uuid,uuid,text,text,text,text,integer,uuid,text,uuid)'::REGPROCEDURE;
BEGIN
  IF has_function_privilege('anon', versioned_routine, 'EXECUTE')
    OR has_function_privilege('authenticated', versioned_routine, 'EXECUTE')
    OR NOT has_function_privilege('service_role', versioned_routine, 'EXECUTE')
  THEN
    RAISE EXCEPTION 'Versioned widget uninstall must be restricted to the service role';
  END IF;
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

DO $activation$
DECLARE
  device_id CONSTANT UUID := 'bcf63af6-7424-4e17-b7bb-7dfbc53c9e4e';
  owner_id CONSTANT UUID := '72f2193b-011a-4ff9-8717-7583bc34c63b';
  instance_id CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11f332';
  sibling_id CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11f333';
  first_activation CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11fa01';
  second_activation CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11fa02';
  third_activation CONSTANT UUID := 'f92e07f8-49fb-4d74-9bd1-c45b5a11fa03';
  activation UUID;
  prior_activation UUID;
  token_hash CONSTANT TEXT := repeat('a', 64);
  secret_hash CONSTANT TEXT := repeat('b', 64);
  observed JSONB;
  device_patch JSONB;
  instance_patch JSONB;
  registration JSONB;
  outcome TEXT;
BEGIN
  FOR activation IN SELECT unnest(ARRAY[first_activation, second_activation, third_activation]) LOOP
    SELECT jsonb_build_object('id', d.id, 'user_id', d.user_id, 'platform', d.platform,
      'installation_id', d.installation_id, 'binding_generation', d.binding_generation,
      'token_hash', d.token_hash, 'secret_hash', d.secret_hash, 'revoked_at', d.revoked_at,
      'expires_at', d.expires_at) INTO observed FROM public.widget_devices d WHERE d.id = device_id;
    device_patch := observed - 'revoked_at' || jsonb_build_object('action', 'register',
      'capabilities', '{}'::JSONB, 'last_bound_user_hash', repeat('c', 64));
    instance_patch := jsonb_build_object('id', instance_id, 'host_instance_id', 'synthetic-host-1',
      'size_bucket', '2x2', 'config_scope', 'global-summary', 'privacy_mode', 'minimal',
      'binding_generation', 1, 'activation_id', activation);
    registration := public.apply_widget_register_binding(owner_id, device_patch, observed, instance_patch);
    IF registration->>'activation_id' IS DISTINCT FROM activation::TEXT THEN
      RAISE EXCEPTION 'Registration did not atomically settle its activation: %', registration;
    END IF;
    IF activation = first_activation THEN CONTINUE; END IF;
    prior_activation := CASE WHEN activation = second_activation THEN first_activation ELSE second_activation END;

    -- Delayed delivery after a newer registration, both before and after a real uninstall.
    outcome := public.apply_widget_uninstall_instance_v2(device_id, owner_id, 'android-widget',
      'synthetic-uninstall', token_hash, secret_hash, 1, instance_id, 'synthetic-host-1', prior_activation)->>'status';
    IF outcome IS DISTINCT FROM 'activation_mismatch' THEN
      RAISE EXCEPTION 'Old activation removed a newly registered installation: %', outcome;
    END IF;
    outcome := public.apply_widget_uninstall_instance(device_id, owner_id, 'android-widget',
      'synthetic-uninstall', token_hash, secret_hash, 1, instance_id, 'synthetic-host-1')->>'status';
    IF outcome IS DISTINCT FROM 'activation_mismatch' THEN
      RAISE EXCEPTION 'Legacy request bypassed the activation fence: %', outcome;
    END IF;
    IF (SELECT uninstalled_at FROM public.widget_instances WHERE id = instance_id) IS NOT NULL
      OR (SELECT uninstalled_at FROM public.widget_instances WHERE id = sibling_id) IS NOT NULL THEN
      RAISE EXCEPTION 'Stale delivery retired a current or sibling instance';
    END IF;
    registration := public.apply_widget_register_binding(owner_id, device_patch, observed,
      instance_patch || jsonb_build_object('activation_id', first_activation));
    IF registration->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_MISMATCH' THEN
      RAISE EXCEPTION 'Old registration replayed its activation: %', registration;
    END IF;
    registration := public.apply_widget_register_binding(owner_id, device_patch, observed,
      instance_patch - 'activation_id');
    IF registration->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_REQUIRED' THEN
      RAISE EXCEPTION 'Legacy registration downgraded the activation fence: %', registration;
    END IF;
    outcome := public.apply_widget_uninstall_instance_v2(device_id, owner_id, 'android-widget',
      'synthetic-uninstall', token_hash, secret_hash, 1, instance_id, 'synthetic-host-1', activation)->>'status';
    IF outcome IS DISTINCT FROM 'uninstalled' THEN
      RAISE EXCEPTION 'Matching activation could not uninstall: %', outcome;
    END IF;
    outcome := public.apply_widget_uninstall_instance_v2(device_id, owner_id, 'android-widget',
      'synthetic-uninstall', token_hash, secret_hash, 1, instance_id, 'synthetic-host-1', activation)->>'status';
    IF outcome IS DISTINCT FROM 'already_uninstalled' THEN
      RAISE EXCEPTION 'Matching uninstall replay was not idempotent: %', outcome;
    END IF;
    registration := public.apply_widget_register_binding(owner_id, device_patch, observed, instance_patch);
    IF registration->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_MISMATCH' THEN
      RAISE EXCEPTION 'A retired registration reactivated itself: %', registration;
    END IF;
  END LOOP;
END;
$activation$;
ROLLBACK;
