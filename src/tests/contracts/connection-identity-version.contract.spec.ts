import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

describe('connection identity version contract', () => {
  it('uses an owner-scoped capability gate before declaring a new relation v2', () => {
    const service = read('src/services/task-connection.service.ts');
    const anonymousCreate = service.slice(
      service.indexOf('async addCrossTreeConnectionDurably'),
      service.indexOf('relinkCrossTreeConnection('),
    );
    expect(anonymousCreate).toContain('this.resolveConnectionIdentityCapability().currentWriteVersion()');
    expect(anonymousCreate).toContain('identityVersion,');
    expect(anonymousCreate).not.toContain('identityVersion: 2');
    const relink = service.slice(service.indexOf('async relinkCrossTreeConnectionDurably'));
    expect(relink).not.toContain('identityVersion:');
    expect(service).not.toContain('constructor() {\n    void this.connectionIdentityCapability.warm();\n  }');
  });

  it('carries identity and explicit relation semantics through RPC and REST writes', () => {
    const rpc = read('src/services/sync-rpc-client.service.ts');
    expect(rpc).toContain("...(conn.identityVersion === undefined ? {} : { identity_version: conn.identityVersion })");
    expect(rpc).toContain("...(conn.relationKind === undefined ? {} : { relation_kind: conn.relationKind })");
    const rest = read('src/app/core/services/sync/connection-rest-persistence.service.ts');
    expect(rest).toContain("...(connection.identityVersion === undefined ? {} : { identity_version: connection.identityVersion })");
    expect(rest).toContain("...(connection.relationKind === undefined ? {} : { relation_kind: connection.relationKind })");
  });

  it('keeps historical relation semantics unknown and only writes explicit kinds', () => {
    const model = read('src/models/index.ts');
    expect(model).toContain("relationKind?: 'dependency' | 'reference'");
    expect(model).not.toContain("relationKind: 'dependency' | 'reference' =");
    const create = read('src/services/task-connection.service.ts');
    expect(create).toContain("relationKind: NonNullable<Connection['relationKind']> = 'reference'");
    expect(create).toContain('identityVersion,');
    expect(create).toContain('identityVersion,\n          relationKind,');
  });

  it('carries relation_kind through projections, import/export and backups', () => {
    const config = read('src/config/sync.config.ts');
    expect(config).toContain("CONNECTION_FIELDS: 'id,source_id,target_id,title,description,deleted_at,updated_at,identity_version,relation_kind'");
    expect(config).toContain("CONNECTION_FULL_FIELDS: 'id,project_id,source_id,target_id,title,description,deleted_at,updated_at,identity_version,relation_kind'");
    for (const path of [
      'src/app/core/services/sync/project-data.service.ts',
      'src/services/export-build.utils.ts',
      'src/services/import-backup-conversion.helpers.ts',
      'src/services/import.service.ts',
      'src/utils/validation.ts',
      'supabase/functions/_shared/backup-utils.ts',
    ]) expect(read(path), path).toContain('relationKind');
  });

  it('adds relation kind support without rewriting historical rows', () => {
    const migration = read('supabase/migrations/20261211001935_connection_relation_kind.sql');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS relation_kind TEXT');
    expect(migration).toContain("CHECK (relation_kind IS NULL OR relation_kind IN ('dependency', 'reference'))");
    expect(migration).toContain("relation_kind = CASE WHEN v_relation_kind IS NOT NULL AND NOT v_is_stale THEN EXCLUDED.relation_kind ELSE c.relation_kind END");
    expect(migration).not.toMatch(/UPDATE\s+public\.connections\s+SET\s+relation_kind/i);
    const manifest = JSON.parse(read('scripts/migration-dry-run-manifest.json')) as { entries: Array<{ path: string }> };
    expect(manifest.entries.some((entry: { path: string }) => entry.path === 'supabase/migrations/20261211001935_connection_relation_kind.sql')).toBe(true);
  });

  it('reads identity_version in every connection projection', () => {
    const config = read('src/config/sync.config.ts');
    expect(config).toContain(
      "CONNECTION_FIELDS: 'id,source_id,target_id,title,description,deleted_at,updated_at,identity_version,relation_kind'",
    );
    expect(config).toContain(
      "CONNECTION_FULL_FIELDS: 'id,project_id,source_id,target_id,title,description,deleted_at,updated_at,identity_version,relation_kind'",
    );
  });

  it('keeps canonical precheck exact-id and same-version only', () => {
    const precheck = read('src/app/core/services/sync/connection-canonical-precheck.service.ts');
    expect(precheck).toContain('const exactMatch = data.find(match => match.id === connection.id);');
    expect(precheck).toContain('const version = connection.identityVersion ?? 1;');
    expect(precheck).toContain('(match.identity_version ?? 1) === version');
    expect(precheck).toContain('(connection.identityVersion ?? 1) !== (canonicalEndpointMatch.identity_version ?? 1)');
    const tombstones = read('src/app/core/services/sync/connection-tombstone-lookup.service.ts');
    expect(tombstones).toContain('if (connection.identityVersion === 2)');
    expect(tombstones).toContain('return { tombstoneFound: false, error: null };');
  });

  it('defaults to legacy and only service_role can move an owner to dual or hard', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.connection_identity_owner_floors');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.connection_identity_rollout');
    expect(migration).toContain("SELECT f.floor");
    expect(migration).toContain("), 'legacy');");
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.set_connection_identity_rollout(');
    expect(migration).toContain("IF NOT public.connection_identity_request_is_service_role() THEN");
    expect(migration).toContain('connection identity rollout requires service_role');
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION public.set_connection_identity_rollout(uuid, text, text) TO service_role');
    expect(migration).toContain('connection identity hard floor cannot be lowered');
    expect(migration).not.toContain('connection_identity_owner_floor_activate(');
  });

  it('does not let a capability header or ordinary v2 insert activate hard mode', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    const trigger = migration.slice(
      migration.indexOf('CREATE OR REPLACE FUNCTION public.guard_connection_identity_version()'),
      migration.indexOf('DROP TRIGGER IF EXISTS zz_connection_identity_version_guard'),
    );
    expect(trigger).toContain("v_mode NOT IN ('dual', 'hard')");
    expect(trigger).toContain("RAISE EXCEPTION 'CONNECTION_IDENTITY_NOT_ENABLED'");
    expect(trigger).not.toContain('connection_identity_owner_floor_activate');
    expect(trigger).not.toContain('set_connection_identity_rollout');
    const preRequest = migration.slice(
      migration.indexOf('CREATE OR REPLACE FUNCTION public.enforce_connection_identity_request()'),
      migration.indexOf('CREATE OR REPLACE FUNCTION public.connection_identity_row_visible'),
    );
    expect(preRequest).toContain('PERFORM public.connection_identity_owner_floor_lock_shared();');
    expect(preRequest).toContain("IF v_mode <> 'hard' THEN");
    expect(preRequest).toContain('RAISE EXCEPTION \'UPGRADE_REQUIRED\' USING ERRCODE=\'P0001\';');
  });

  it('preserves legacy v1 and hides/makes v2 read-write incompatible for legacy callers', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    expect(migration).toContain('DROP INDEX IF EXISTS public.uq_connections_project_source_target_active;');
    expect(migration).toContain('uq_connections_project_source_target_active_v1');
    expect(migration).toContain('WHERE deleted_at IS NULL AND identity_version = 1');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.connection_identity_row_visible(p_identity_version smallint)');
    expect(migration).toContain('CREATE POLICY connections_identity_select');
    expect(migration).toContain('CREATE POLICY connections_identity_insert');
    expect(migration).toContain('CREATE POLICY connections_identity_update');
    expect(migration).toContain('CREATE POLICY connections_identity_delete');
    expect(migration).toContain('connection endpoint identity conflict');
    expect(migration).toContain('connection identity version cannot be promoted');
    expect(migration).toContain('connection identity version cannot be downgraded');
    expect(migration).toContain('v_identity_version = 1');
    expect(migration).not.toMatch(/UPDATE\s+public\.connections\s+SET\s+identity_version/i);
    expect(migration).not.toMatch(/DELETE\s+FROM\s+public\.connections/i);
  });

  it('exposes a read-only owner capability RPC with fail-closed defaults', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.get_connection_identity_capability()');
    expect(migration).toContain("'v2_write_allowed', s.mode IN ('dual', 'hard')");
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION public.get_connection_identity_capability() TO authenticated, service_role');
    const service = read('src/services/connection-identity-rollout.service.ts');
    expect(service).toContain('this.resolveSyncRpc().readConnectionIdentityCapability()');
    expect(service).toContain('currentWriteVersion(): ConnectionIdentityWriteVersion');
    expect(service).toContain('let version: ConnectionIdentityWriteVersion = 1;');
    expect(service).not.toContain('client.rpc');
    const rpc = read('src/services/sync-rpc-client.service.ts');
    expect(rpc).toContain("| 'get_connection_identity_capability'");
    expect(rpc).toContain("'get_connection_identity_capability',");
    expect(rpc).toContain('async readConnectionIdentityCapability(): Promise<ConnectionIdentityCapabilitySnapshot>');
  });

  it('sends the v2 request header from the main SDK client without making it an activation switch', () => {
    const factory = read('src/services/supabase-client-options-factory.service.ts');
    expect(factory).toContain("'x-nanoflow-connection-identity': '2'");
    expect(factory).toContain('fetch: fetchHandler');
  });

  it('lets service-role maintenance callers bypass the hard gate before any advisory lock', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    const gate = migration.slice(
      migration.indexOf('CREATE OR REPLACE FUNCTION public.enforce_connection_identity_request()'),
      migration.indexOf('CREATE OR REPLACE FUNCTION public.connection_identity_row_visible'),
    );
    const bypassIndex = gate.indexOf("IF v_owner IS NULL OR v_role = 'service_role' THEN");
    const lockIndex = gate.indexOf('PERFORM public.connection_identity_owner_floor_lock_shared();');
    expect(bypassIndex).toBeGreaterThan(-1);
    expect(lockIndex).toBeGreaterThan(bypassIndex);
    expect(gate).toContain("(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb)->>'role'");
    expect(gate.slice(bypassIndex, lockIndex)).toContain('RETURN;');
    expect(migration).toContain('TO anon, authenticated, service_role, authenticator;');
  });

  it('derives the reviewed final helper md5 from the exact fdcb preimage', () => {
    const init = read('scripts/init-supabase.sql');
    const marker = 'CREATE OR REPLACE FUNCTION public.sync_upsert_connection__unguarded_20260628(payload jsonb)';
    const functionStart = init.indexOf(marker);
    const bodyStart = init.indexOf('AS $$', functionStart) + 'AS $$'.length;
    const bodyEnd = init.indexOf('$$;', bodyStart);
    let body = init.slice(bodyStart, bodyEnd).replace(/\r\n/g, '\n');
    const md5 = (value: string) => createHash('md5').update(value).digest('hex');
    expect(functionStart).toBeGreaterThan(-1);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    expect(body.length).toBe(10951);
    expect(md5(body)).toBe('fdcb737166c84f502f2a1f4c551bd8f2');
    const replacements: Array<[string, string]> = [
      [
        "  v_local_deleted TIMESTAMPTZ := NULLIF(payload->'connection'->>'deleted_at', '')::TIMESTAMPTZ;",
        "  v_local_deleted TIMESTAMPTZ := NULLIF(payload->'connection'->>'deleted_at', '')::TIMESTAMPTZ;\n  v_identity_version SMALLINT := COALESCE((v_conn->>'identity_version')::SMALLINT, 1);",
      ],
      [
        '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness THEN',
        '  IF v_endpoint_tombstone_deleted IS NOT NULL AND v_endpoint_tombstone_deleted >= v_local_freshness\n    AND v_identity_version = 1 THEN',
      ],
      [
        'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at)',
        'INSERT INTO public.connections AS c (id, project_id, source_id, target_id, title, description, deleted_at, updated_at, identity_version)',
      ],
      [
        "    NULLIF(v_conn->>'deleted_at', '')::TIMESTAMPTZ,\n    NOW()",
        "    NULLIF(v_conn->>'deleted_at', '')::TIMESTAMPTZ,\n    NOW(),\n    v_identity_version",
      ],
      [
        '        updated_at = NOW()',
        '        updated_at = NOW(),\n        identity_version = GREATEST(c.identity_version, EXCLUDED.identity_version)',
      ],
      [
        '  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted',
        "  IF public.connection_identity_owner_floor() = 2\n    AND NOT public.connection_identity_request_is_v2() THEN\n    RAISE EXCEPTION 'UPGRADE_REQUIRED' USING ERRCODE='P0001';\n  END IF;\n  SELECT ct.deleted_at INTO v_same_id_tombstone_deleted",
      ],
    ];
    for (const [from, to] of replacements) body = body.split(from).join(to);
    expect(body.length).toBe(11408);
    expect(md5(body)).toBe('ff79a3724c4e11a28b387837b8c82413');
  });

  it('no-ops only the exact reviewed RPC body and reviewed helper metadata', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    const start = migration.indexOf('DO $connection_identity_rpc$');
    const end = migration.indexOf('$connection_identity_rpc$;', start);
    const rpc = migration.slice(start, end);
    expect(rpc).toContain("v_final_body_md5 text := 'ff79a3724c4e11a28b387837b8c82413'");
    expect(rpc).toContain('INTO v_definition,v_body,v_owner,v_secdef,v_config,v_acl');
    expect(rpc).toContain("v_owner IS DISTINCT FROM 'postgres'::regrole");
    expect(rpc).toContain('v_secdef IS DISTINCT FROM true');
    expect(rpc).toContain("v_config IS DISTINCT FROM ARRAY['search_path=public, pg_temp']::text[]");
    expect(rpc).toContain('v_acl IS NULL');
    expect(rpc).toContain("pg_catalog.has_function_privilege('anon', v_fn, 'EXECUTE')");
    expect(rpc).toContain("pg_catalog.has_function_privilege('authenticated', v_fn, 'EXECUTE')");
    expect(rpc).toContain("pg_catalog.has_function_privilege('service_role', v_fn, 'EXECUTE')");
    expect(rpc).toContain("acl.privilege_type = 'EXECUTE' AND acl.grantee <> v_owner");
    const finalGate = rpc.indexOf('IF v_body_md5 = v_final_body_md5 THEN');
    const preimageGate = rpc.indexOf("IF v_body_md5 <> 'fdcb737166c84f502f2a1f4c551bd8f2' THEN");
    expect(finalGate).toBeGreaterThan(-1);
    expect(preimageGate).toBeGreaterThan(finalGate);
    expect(rpc).not.toContain('position(v_version_decl IN v_body) > 0');
    expect(rpc).toContain('IF pg_catalog.md5(v_expected) <> v_final_body_md5 THEN');
    expect(rpc).toContain('v_after_md5 IS DISTINCT FROM v_final_body_md5');
    expect(rpc).toContain('postimage changed reviewed function metadata');
  });

  it('mirrors rollout 090 into the consolidated init script', () => {
    const migration = read('supabase/migrations/20261207090000_connection_identity_version.sql');
    const init = read('scripts/init-supabase.sql');
    expect(init).toContain('CREATE TABLE IF NOT EXISTS public.connection_identity_rollout');
    expect(init).toContain('CREATE OR REPLACE FUNCTION public.set_connection_identity_rollout(');
    expect(init).toContain('CREATE POLICY connections_identity_select');
    expect(init).toContain('connection endpoint identity conflict');
    const init090 = init.slice(
      init.indexOf('-- Source migration 20261207090000_connection_identity_version.sql'),
      init.indexOf('-- Source migration 20261207110000_task_structure_keep_children_manifest.sql'),
    ).trimEnd();
    const expected = '-- Source migration 20261207090000_connection_identity_version.sql\n'
      + migration.replace(/^BEGIN;\n/, '').replace(/\nCOMMIT;\n$/, '').trimEnd();
    expect(init090).toBe(expected);
  });
});