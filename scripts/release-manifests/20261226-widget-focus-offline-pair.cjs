'use strict';

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const reviewedSources = {
  dispatcher: ['supabase/migrations/20261225170000_widget_focus_offline_command_revision.sql',
    'd219dfe3038f4fcf225d3fe4e05ddcaf306918197d4518fa1205bfc7a324c68f'],
  retry: ['supabase/migrations/20261225180000_widget_focus_dependency_retry.sql',
    '4a39d23beab5884dd1e89bea1f905bdcdb85c984e86300655859726e29b327b6'],
  fullRollback: ['scripts/release-manifests/20261225-widget-focus-revision-chain.rollback.sql',
    '3c520167f072c97171d7e26357c121a871b8cdc1f89154f7c405878fd4b64ffd'],
};

function readReviewed([file, expectedHash]) {
  const bytes = readFileSync(path.join(root, file));
  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error(`Reviewed source changed: ${file}`);
  }
  return bytes.toString('utf8').replaceAll('\r\n', '\n');
}

function migrationBody(sql) {
  const frame = sql.match(/^-- [^\n]+\nBEGIN;\nSET LOCAL lock_timeout = '2s';\nSET LOCAL statement_timeout = '20s';\n([\s\S]+)\nCOMMIT;\n?$/);
  if (!frame || /^(?:BEGIN|COMMIT|ROLLBACK);\s*$/m.test(frame[1])) {
    throw new Error('Unexpected transaction framing in reviewed migration');
  }
  return frame[1].trim();
}

const action = process.argv[2];
if (process.argv.length !== 3 || !['forward', 'rollback'].includes(action)) {
  throw new Error('Usage: node 20261226-widget-focus-offline-pair.cjs forward|rollback');
}

const dispatcher = migrationBody(readReviewed(reviewedSources.dispatcher));
const retry = migrationBody(readReviewed(reviewedSources.retry));
const rollback = readReviewed(reviewedSources.fullRollback);
const preChain = JSON.parse(rollback.match(/v_before CONSTANT jsonb := \$catalog\$(.+)\$catalog\$;/)[1]);
const fullChain = JSON.parse(rollback.match(/v_after CONSTANT jsonb := \$catalog\$(.+)\$catalog\$;/)[1]);
const functions = { ...preChain.functions };
for (const signature of [
  'sync_upsert_focus_session(jsonb)',
  'advance_focus_session_updated_at()',
  'focus_session_write_requires_base()',
]) {
  functions[signature] = fullChain.functions[signature];
}
const baseOnly = { ...fullChain, functions };
const trackedFunctions = Object.keys(fullChain.functions)
  .map(signature => `to_regprocedure('public.${signature}')`).join(',\n      ');

function assertCatalog(expected, phase) {
  return `DO $focus_pair_catalog$
DECLARE
  actual jsonb;
  expected CONSTANT jsonb := $catalog$${JSON.stringify(expected)}$catalog$;
BEGIN
  SELECT jsonb_build_object(
    'functions', (SELECT jsonb_object_agg(p.oid::regprocedure::text,
      encode(sha256(convert_to(pg_get_functiondef(p.oid), 'UTF8')), 'hex'))
      FROM pg_proc p WHERE p.oid IN (
      ${trackedFunctions})),
    'trigger', (SELECT jsonb_build_array(pg_get_triggerdef(oid), tgenabled)
      FROM pg_trigger WHERE tgrelid = 'public.focus_sessions'::regclass
      AND tgname = 'trg_focus_sessions_updated_at'),
    'policies', (SELECT jsonb_object_agg(polname, jsonb_build_array(polcmd::text,
      polpermissive, (SELECT jsonb_agg(rolname ORDER BY rolname) FROM pg_roles
        WHERE oid = ANY(polroles)), pg_get_expr(polqual, polrelid),
      pg_get_expr(polwithcheck, polrelid)))
      FROM pg_policy WHERE polrelid = 'public.focus_sessions'::regclass
      AND polname IN ('focus_session_legacy_insert','focus_session_legacy_update','focus_session_legacy_delete'))
  ) INTO actual;

  IF actual IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair ${phase} catalog';
  END IF;
  IF public.focus_session_write_requires_base() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'Focus offline pair requires the legacy write fence to remain disabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM (VALUES
      ('public.sync_upsert_focus_session(jsonb)', true),
      ('public.sync_get_offline_command_status(jsonb)', true),
      ('public.sync_apply_command_domain_tables()', false),
      ('public.sync_retry_offline_command_domain(uuid,jsonb,text)', false)
    ) AS monitored(signature, can_execute)
    JOIN pg_proc p ON p.oid = to_regprocedure(monitored.signature)
    WHERE pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE') IS DISTINCT FROM monitored.can_execute
  ) OR EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = to_regprocedure('public.sync_offline_focus_rpc_payload(uuid,uuid,uuid,text,jsonb,jsonb)')
      AND (pg_get_userbyid(p.proowner) <> 'postgres'
      OR has_function_privilege('anon', p.oid, 'EXECUTE')
      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
      OR has_function_privilege('service_role', p.oid, 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION 'Unexpected Focus offline pair ${phase} privileges';
  END IF;
END;
$focus_pair_catalog$;`;
}

const undoPatch = rollback.match(/^  FOR v_target IN[\s\S]*?^  END LOOP;/m)[0]
  .replace('\n    WHERE v_catalog = v_after\n', '\n');
if (undoPatch.includes('v_catalog')) throw new Error('Unexpected guarded rollback block');

const revertPair = `DO $rollback_focus_pair$
DECLARE
  v_target record;
  v_definition text;
BEGIN
${undoPatch}
  DROP FUNCTION public.sync_offline_focus_rpc_payload(uuid, uuid, uuid, text, jsonb, jsonb) RESTRICT;
END;
$rollback_focus_pair$;`;

const forward = action === 'forward';
const sql = [
  '-- Focus offline revision forwarding and predecessor retry. Generated from reviewed sources.',
  ...Object.values(reviewedSources).map(([file, digest]) => `-- SHA-256 ${digest}  ${file}`),
  'BEGIN;',
  "SET LOCAL lock_timeout = '2s';",
  "SET LOCAL statement_timeout = '20s';",
  'SET LOCAL search_path TO pg_catalog, public;',
  assertCatalog(forward ? baseOnly : fullChain, 'preflight'),
  ...(forward ? [dispatcher, retry] : [revertPair]),
  assertCatalog(forward ? fullChain : baseOnly, 'readback'),
  'COMMIT;',
];
process.stdout.write(sql.join('\n\n') + '\n');
