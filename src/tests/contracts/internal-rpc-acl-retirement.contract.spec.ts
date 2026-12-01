import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string => fs.readFileSync(path.join(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');
const migration = read('supabase/migrations/20261201029000_internal_rpc_acl_retirement.sql');
const behavior = read('supabase/tests/database/internal-rpc-acl-retirement.sql');
interface SourceVariant { body_md5: string; security_definer: boolean; language: string; config: string[]; result: string }
interface ReviewedFunction { signature: string; variants: SourceVariant[] }
const match = /reviewed constant jsonb:='((?:[^']|'')*)'::jsonb;/.exec(migration);
const reviewed = JSON.parse(match![1].replace(/''/g, "'")) as ReviewedFunction[];
const signatures = [
  'public.get_full_project_data(uuid)',
  'public.increment_routine_completion(uuid,uuid,date)',
  'public.is_connection_tombstoned(uuid)',
  'public.is_task_tombstoned(uuid)',
  'public.migrate_all_projects_to_v2()',
  'public.migrate_project_data_to_v2(uuid)',
  'public.prevent_black_box_content_loss()',
  'public.record_sync_write_quarantine(uuid,uuid,text,uuid,text,text,text,jsonb)',
  'public.sync_canonical_payload_digest(jsonb)',
];

describe('retired and internal RPC direct-execute convergence', () => {
  it('binds nine exact signatures and complete reviewed source metadata variants', () => {
    expect(reviewed.map(source => source.signature)).toEqual(signatures);
    for (const source of reviewed) for (const variant of source.variants) {
      expect(Object.keys(variant).sort()).toEqual(['body_md5', 'config', 'language', 'result', 'security_definer']);
      expect(variant.body_md5).toMatch(/^[a-f0-9]{32}$/);
      expect(variant.config).toHaveLength(1);
      expect(variant.config[0]).toMatch(/^search_path=/);
      expect(['sql', 'plpgsql']).toContain(variant.language);
    }
    expect(migration).toMatch(/source\.proowner<>postgres_oid/);
    expect(migration).toMatch(/variant=actual_variant/);
    expect(migration).toMatch(/acl\.grantee NOT IN\(postgres_oid,service_oid\)/);
    expect(migration).toMatch(/acl\.grantor<>postgres_oid/);
    expect(migration).toMatch(/md5\(pg_catalog\.replace\(source\.prosrc,E'\\r\\n',E'\\n'\)\)/);
  });

  it('retains the scoped INVOKER and captured DEFINER point-probe bodies as explicit variants', () => {
    for (const name of ['is_task_tombstoned', 'is_connection_tombstoned']) {
      const source = reviewed.find(row => row.signature === `public.${name}(uuid)`)!;
      expect(source.variants.some(variant => !variant.security_definer && variant.language === 'sql'
        && variant.config[0] === 'search_path=pg_catalog, pg_temp')).toBe(true);
      expect(source.variants.some(variant => variant.security_definer
        && variant.config[0] === 'search_path=pg_catalog, public')).toBe(true);
    }
    expect(reviewed.some(source => source.signature.includes('safe_delete_tasks'))).toBe(false);
  });

  it('changes only direct EXECUTE and retains owner metadata plus trigger attachments', () => {
    expect(migration).toMatch(/REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role/);
    expect(migration).toMatch(/metadata_after IS DISTINCT FROM metadata_before/);
    expect(migration).toMatch(/triggers_after IS DISTINCT FROM triggers_before/);
    expect(migration).toMatch(/NOT pg_catalog\.has_function_privilege\('postgres',function_oid,'EXECUTE'\)/);
    expect(migration).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/m);
    expect(migration).not.toMatch(/^\s*(GRANT|ALTER FUNCTION|INSERT INTO|UPDATE|DELETE FROM)\b/m);
    expect(migration).not.toMatch(/CREATE OR REPLACE FUNCTION|CREATE POLICY|DROP TRIGGER/);
  });

  it('probes real API-role EXECUTE while rolling back RED successes and tests genuine internal paths', () => {
    for (const signature of signatures) {
      const name = signature.slice('public.'.length, signature.indexOf('('));
      expect(behavior).toMatch(new RegExp(`public\\.${name}\\(`));
    }
    expect(behavior).toMatch(/ERRCODE='PZ029'/);
    expect(behavior).toMatch(/WHEN SQLSTATE 'PZ029'/);
    expect(behavior).toMatch(/result->>'sqlState'='42501'/);
    expect(behavior).toMatch(/result:=public\.sync_upsert_task\(payload\)/);
    expect(behavior).toMatch(/replayed:=public\.sync_upsert_task\(payload\)/);
    expect(behavior).toMatch(/'guarded-owner-definer-quarantine-and-digest-still-work'/);
    expect(behavior).toMatch(/'existing-blackbox-trigger-still-invokes-owner-function'/);
    expect(behavior).toMatch(/INTERNAL_RPC_ACL_RETIREMENT_FAILED/);
    expect(behavior.trimEnd().endsWith('ROLLBACK;')).toBe(true);
  });
});
