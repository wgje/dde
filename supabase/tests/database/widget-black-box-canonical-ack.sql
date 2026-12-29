-- Run against a fresh task-owned Supabase sandbox after checked initialization.
BEGIN;

INSERT INTO auth.users(id) VALUES ('90cf0000-0000-4000-8000-000000000001');
INSERT INTO public.widget_devices(
  id, user_id, platform, installation_id, secret_hash, token_hash, capabilities,
  binding_generation, expires_at, last_bound_user_hash
) VALUES (
  '90cf0000-0000-4000-8000-000000000002', '90cf0000-0000-4000-8000-000000000001',
  'android-widget', 'synthetic-gate-ack', repeat('a',64), repeat('b',64), '{}'::jsonb,
  1, now() + interval '1 day', repeat('c',64)
);
INSERT INTO public.black_box_entries(id,user_id,content)
VALUES ('90cf0000-0000-4000-8000-000000000003','90cf0000-0000-4000-8000-000000000001','Synthetic Gate entry');

SET LOCAL ROLE service_role;
DO $ack$
DECLARE
  owner_id constant uuid := '90cf0000-0000-4000-8000-000000000001';
  device_id constant uuid := '90cf0000-0000-4000-8000-000000000002';
  entry_id constant uuid := '90cf0000-0000-4000-8000-000000000003';
  operation_id constant uuid := '90cf0000-0000-4000-8000-000000000004';
  first_result jsonb;
  replay jsonb;
  conflict jsonb;
BEGIN
  first_result := public.apply_widget_black_box_action(owner_id,device_id,entry_id,'complete',1,operation_id);
  replay := public.apply_widget_black_box_action(owner_id,device_id,entry_id,'complete',1,operation_id);
  conflict := public.apply_widget_black_box_action(owner_id,device_id,entry_id,'read',1,operation_id);
  IF first_result->'ok' IS DISTINCT FROM 'true'::jsonb
    OR first_result->>'operationId' IS DISTINCT FROM operation_id::text
    OR first_result->>'entryId' IS DISTINCT FROM entry_id::text
    OR first_result->>'action' IS DISTINCT FROM 'complete'
    OR first_result->>'completedAt' IS NULL
    OR replay IS DISTINCT FROM first_result
    OR conflict->>'code' IS DISTINCT FROM 'OPERATION_ID_CONFLICT'
  THEN RAISE EXCEPTION 'First apply, exact replay or conflict did not preserve the Gate ACK'; END IF;
END;
$ack$;
RESET ROLE;

DO $receipt$
BEGIN
  IF (SELECT count(*) FROM public.widget_black_box_action_receipts
      WHERE user_id='90cf0000-0000-4000-8000-000000000001') <> 1
  THEN RAISE EXCEPTION 'Expected exactly one Gate action receipt'; END IF;
END;
$receipt$;

UPDATE public.widget_black_box_action_receipts
SET canonical_response = canonical_response - 'operationId'
WHERE operation_id='90cf0000-0000-4000-8000-000000000004';

SET LOCAL ROLE service_role;
DO $legacy$
DECLARE
  response jsonb := public.apply_widget_black_box_action(
    '90cf0000-0000-4000-8000-000000000001','90cf0000-0000-4000-8000-000000000002',
    '90cf0000-0000-4000-8000-000000000003','complete',1,'90cf0000-0000-4000-8000-000000000004');
BEGIN
  IF response->>'operationId' IS DISTINCT FROM '90cf0000-0000-4000-8000-000000000004'
  THEN RAISE EXCEPTION 'Legacy receipt did not return its persisted operation identity'; END IF;
END;
$legacy$;
RESET ROLE;

DO $unchanged$
BEGIN
  IF EXISTS (SELECT 1 FROM public.widget_black_box_action_receipts
    WHERE operation_id='90cf0000-0000-4000-8000-000000000004' AND canonical_response ? 'operationId')
  THEN RAISE EXCEPTION 'Legacy receipt was rewritten during replay'; END IF;
END;
$unchanged$;

UPDATE public.widget_black_box_action_receipts
SET canonical_response = jsonb_set(canonical_response,'{action}','"read"')
WHERE operation_id='90cf0000-0000-4000-8000-000000000004';

SET LOCAL ROLE service_role;
DO $malformed$
DECLARE
  response jsonb := public.apply_widget_black_box_action(
    '90cf0000-0000-4000-8000-000000000001','90cf0000-0000-4000-8000-000000000002',
    '90cf0000-0000-4000-8000-000000000003','complete',1,'90cf0000-0000-4000-8000-000000000004');
BEGIN
  IF response->>'code' IS DISTINCT FROM 'RECEIPT_MALFORMED'
  THEN RAISE EXCEPTION 'Invalid receipt was accepted'; END IF;
END;
$malformed$;
RESET ROLE;

INSERT INTO public.widget_instances (id, device_id, user_id, platform, host_instance_id, size_bucket, binding_generation, activation_id)
VALUES ('90cf0000-0000-4000-8000-000000000011','90cf0000-0000-4000-8000-000000000002',
  '90cf0000-0000-4000-8000-000000000001','android-widget','synthetic-gate-host','small',1,
  '90cf0000-0000-4000-8000-000000000021');
INSERT INTO public.black_box_entries(id,user_id,content)
VALUES ('90cf0000-0000-4000-8000-000000000012','90cf0000-0000-4000-8000-000000000001','Synthetic Gate fence entry');

SET LOCAL ROLE service_role;
DO $installation$
DECLARE
  owner_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000001';
  device_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000002';
  instance_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000011';
  entry_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000012';
  operation_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000013';
  current_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000021';
  old_id CONSTANT UUID := '90cf0000-0000-4000-8000-000000000020';
  result JSONB;
BEGIN
  result := public.apply_widget_black_box_action_for_instance(owner_id, device_id, entry_id, 'complete',
    1, operation_id, instance_id, old_id);
  IF result->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_MISMATCH' THEN
    RAISE EXCEPTION 'A stale installation reached Gate mutation';
  END IF;
  result := public.apply_widget_black_box_action_for_instance(owner_id, device_id, entry_id, 'complete',
    1, operation_id, instance_id, NULL);
  IF result->>'code' IS DISTINCT FROM 'WIDGET_ACTIVATION_MISMATCH' THEN
    RAISE EXCEPTION 'Missing activation bypassed the instance check';
  END IF;
  IF (SELECT is_completed FROM public.black_box_entries WHERE id = entry_id) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'Stale request changed the Gate entry';
  END IF;
  result := public.apply_widget_black_box_action_for_instance(owner_id, device_id, entry_id, 'complete',
    1, operation_id, instance_id, current_id);
  IF result->>'ok' IS DISTINCT FROM 'true' OR result IS DISTINCT FROM
    public.apply_widget_black_box_action_for_instance(owner_id, device_id, entry_id, 'complete',
      1, operation_id, instance_id, current_id) THEN
    RAISE EXCEPTION 'Current installation did not preserve its canonical action result';
  END IF;
END;
$installation$;
RESET ROLE;
ROLLBACK;
