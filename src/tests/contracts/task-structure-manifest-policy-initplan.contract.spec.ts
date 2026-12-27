import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const MIGRATION = 'supabase/migrations/20261207120000_task_structure_manifest_policy_initplan.sql';
const SQL_TEST = 'supabase/tests/task-structure-manifest-policy-initplan.sql';
const INIT_SQL = 'scripts/init-supabase.sql';
const PRIOR_MIGRATION = 'supabase/migrations/20261207110000_task_structure_keep_children_manifest.sql';

const migration = readFileSync(MIGRATION, 'utf8');
const sqlTest = readFileSync(SQL_TEST, 'utf8');
const initSql = readFileSync(INIT_SQL, 'utf8');
const priorMigrationBytes = readFileSync(PRIOR_MIGRATION);

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex');
const count = (value: string, pattern: RegExp): number => (value.match(pattern) ?? []).length;

const MANIFESTS_OLD = 'e0c5f772f714c133ab547fbb3f6befbd';
const MANIFESTS_NEW = '14aaaf87120a738bf76d35f9e7adab64';
const MEMBERS_OLD = '185dbf9bf88181a129a70ea5ab999661';
const MEMBERS_NEW = '3de380ca0ce92f9ddb994969f04a3f68';
// Advanced after the reviewed Widget/Focus fresh-init convergence; bytes before the 120 block stay pinned.
const INIT_BASELINE = '1d01900e47815ef666520d57ecda3d7c54500e3ae2402af4e14244ae5334fd38';
const PRIOR_110_SHA = 'aa5baaf0168c355e2545ba3805be26d5201098934eccd5be1d29364e562238e0';

const INIT_BLOCK = '\n-- ============================================================\n-- 120_task_structure_manifest_policy_initplan';
const blockStart = initSql.indexOf(INIT_BLOCK);
const markerAt = initSql.indexOf('-- 120_task_structure_manifest_policy_initplan');

describe('task structure manifest policy initplan contract', () => {
  it('admits only the two reviewed pg_get_expr MD5 states per policy', () => {
    for (const md5 of [MANIFESTS_OLD, MANIFESTS_NEW, MEMBERS_OLD, MEMBERS_NEW]) {
      expect(migration).toContain(`'${md5}'`);
    }
    // Exact-MD5 admission only: no whitespace normalization or paren tolerance.
    expect(count(migration, /regexp_replace/gi)).toBe(0);
    expect(migration).not.toContain('_norm');
    expect(migration).toContain('IF v_qual_md5 = v_target.old_md5 AND v_check_md5 = v_target.old_md5 THEN');
    expect(migration).toContain('ELSIF v_qual_md5 <> v_target.new_md5 OR v_check_md5 <> v_target.new_md5 THEN');
    expect(migration).toContain('md5(v_qual) IS DISTINCT FROM v_target.new_md5');
    expect(migration).toContain('md5(v_check) IS DISTINCT FROM v_target.new_md5');
  });

  it('re-expresses only the two owner-access policies through ALTER POLICY', () => {
    expect(migration).toContain('task_structure_manifests_owner_access');
    expect(migration).toContain('task_structure_members_owner_access');
    expect(count(migration, /ALTER POLICY/g)).toBe(2);
    expect(count(migration, /\bCREATE POLICY\b/gi)).toBe(0);
    expect(count(migration, /\bDROP POLICY\b/gi)).toBe(0);
    expect(migration).toContain('EXECUTE v_target.alter_sql;');
    expect(migration).toContain('USING (owner_id = (SELECT auth.uid()))');
    expect(migration).toContain('WITH CHECK (owner_id = (SELECT auth.uid()))');
  });

  it('fails closed on owner, RLS, FORCE, role, command or permissiveness drift', () => {
    expect(migration).toContain('relowner');
    expect(migration).toContain("'postgres'::regrole");
    expect(migration).toContain('relrowsecurity');
    expect(migration).toContain('relforcerowsecurity');
    expect(migration).toContain('polpermissive');
    expect(migration).toContain("polcmd::text <> '*'");
    expect(migration).toContain("ARRAY['postgres']::text[]");
    expect(migration).toContain('120 preflight failed: policy % expression drift');
    expect(migration).toContain('120 postcondition failed');
    expect(migration).toContain("SET LOCAL lock_timeout = '5s'");
    expect(migration).toContain("SET LOCAL statement_timeout = '60s'");
    expect(count(migration, /^BEGIN;$/gm)).toBe(1);
    expect(count(migration, /^COMMIT;$/gm)).toBe(1);
  });

  it('changes no grants, no Auth configuration and no business rows', () => {
    expect(migration).not.toMatch(/^GRANT\b/im);
    expect(migration).not.toMatch(/ALTER ROLE/i);
    expect(migration).not.toMatch(/^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\b/im);
    expect(migration).not.toMatch(/SECURITY DEFINER/i);
    expect(migration).toContain("NOTIFY pgrst, 'reload schema'");
  });

  it('keeps the already-applied 110 source bytes untouched', () => {
    expect(sha256(priorMigrationBytes)).toBe(PRIOR_110_SHA);
  });

  it('appends one 120 section after the frozen pre-120 bytes', () => {
    expect(blockStart).toBeGreaterThan(0);
    expect(markerAt).toBeGreaterThan(blockStart);
    expect(count(initSql, /-- 120_task_structure_manifest_policy_initplan/g)).toBe(1);
    // Exact byte check: everything before the appended block is the frozen file.
    expect(sha256(initSql.slice(0, blockStart))).toBe(INIT_BASELINE);
    expect(Buffer.byteLength(initSql.slice(0, blockStart), 'utf8')).toBe(1033704);
    // The former tail (routine completion function) is still present.
    expect(initSql).toContain('sync_increment_routine_completion__unguarded_20260628');
    expect(initSql.indexOf('CREATE POLICY task_structure_manifests_owner_access')).toBeLessThan(blockStart);
    const blockEnd = initSql.indexOf("NOTIFY pgrst, 'reload schema';", markerAt);
    expect(blockEnd).toBeGreaterThan(markerAt);
    const section = initSql.slice(blockStart, blockEnd);
    expect(section).toContain(MANIFESTS_OLD);
    expect(section).toContain(MANIFESTS_NEW);
    expect(section).toContain(MEMBERS_OLD);
    expect(section).toContain(MEMBERS_NEW);
    expect(count(section, /regexp_replace/gi)).toBe(0);
  });

  it('covers semantics, metadata, repeat and drift-fail-closed in a synthetic SQL test', () => {
    for (const notice of [
      'PASS: policy metadata preserved',
      'PASS: both policies use the scalar-subquery InitPlan form',
      'PASS: owner/null/foreign semantics equivalent between old and new expressions',
      'PASS: repeat is idempotent for both policies',
      'PASS: drift guard rejects unexpected policy expression',
      'PASS: no table privilege escalation',
    ]) {
      expect(sqlTest).toContain(notice);
    }
    for (const md5 of [MANIFESTS_OLD, MANIFESTS_NEW, MEMBERS_OLD, MEMBERS_NEW]) {
      expect(sqlTest).toContain(md5);
    }
    expect(count(sqlTest, /regexp_replace/gi)).toBe(0);
    // pg_policy JOIN pg_roles aggregates must group the non-aggregated policy columns.
    const policyJoinSelects = sqlTest.match(/SELECT array_agg\(r\.rolname[\s\S]*?p\.polpermissive;/g) ?? [];
    expect(policyJoinSelects).toHaveLength(2);
    for (const select of policyJoinSelects) {
      expect(select).toContain('GROUP BY p.polcmd, p.polpermissive;');
    }
    expect(sqlTest).toContain("set_config('request.jwt.claim.sub'");
    expect(sqlTest).toContain('ON COMMIT DROP');
    expect(sqlTest).toMatch(/^BEGIN;$/m);
    expect(sqlTest).toMatch(/^ROLLBACK;$/m);
    expect(sqlTest).not.toMatch(/^GRANT\b/im);
  });
});