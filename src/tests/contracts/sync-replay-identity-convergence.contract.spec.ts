import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationPath = 'supabase/migrations/20261201011000_sync_replay_identity_convergence.sql';
const read = (relativePath: string): string => readFileSync(resolve(process.cwd(), relativePath), 'utf8');
const migration = read(migrationPath);
const hash = (body: string): string => createHash('md5').update(body).digest('hex');
const bodies = (sql: string, name: string): string[] => [...sql.matchAll(new RegExp(
  String.raw`CREATE OR REPLACE FUNCTION public\.${name}\s*\([\s\S]*?AS \$\$([\s\S]*?)\$\$;`, 'gi',
))].map(match => match[1]);
const body = (name: string): string => bodies(migration, name).at(-1) ?? '';

// Exact final public function bodies independently read back after the selected
// production upgrade. Dynamic 011 patches preserve these declarations; terminal
// init uses their tested static postimages rather than replaying the patch twice.
const reviewedTerminalBodies: Record<string, string> = {
  sync_upsert_focus_session: 'f06dcfb0cbd77fab18597d884b9b7dfe',
  sync_upsert_routine_task: '98f34e7abe6b655c396803aa7a1f22b3',
  sync_upsert_user_preferences: 'e5c76546b7ee44482286ef677ab17237',
};
/** SQL behavior runs separately against both real installation shapes; these
 * contracts protect its source/preimage boundary and the private helper seam. */
describe('sync replay identity forward convergence', () => {
  it('binds the exact checked-in fresh-init and production resolver preimages', () => {
    const allowed = [...migration.matchAll(/ARRAY\[([^\]]+)\]/g)]
      .flatMap(match => [...match[1].matchAll(/'([0-9a-f]{32})'/g)].map(value => value[1]));
    const init = read('scripts/init-supabase.sql');
    const names = ['sync_resolve_operation_replay', 'sync_operation_log_fill_payload_digest',
      'sync_rpc_replay_payload_digest', 'sync_upsert_focus_session', 'sync_upsert_routine_task', 'sync_upsert_user_preferences'];
    for (const name of names) {
      const source = bodies(init, name).at(-1);
      expect(source, `missing fresh-init preimage ${name}`).toBeTypeOf('string');
      const acceptedBootstrapBodies = new Set([...allowed, ...bodies(migration, name).map(hash),
        ...(reviewedTerminalBodies[name] ? [reviewedTerminalBodies[name]] : [])]);
      expect(acceptedBootstrapBodies.has(hash(source ?? '')), `unbound fresh-init preimage ${name}`).toBe(true);
    }
    const productionResolver = bodies(read('supabase/migrations/20261123115247_restore_sync_increment_routine_completion.sql'), 'sync_resolve_operation_replay')[0];
    expect(hash(productionResolver)).toBe('844c0645856e4cbe270027e659b09bcf');
    expect(allowed).toContain(hash(productionResolver));
  });

  it('binds the guarded Focus revision migration to the same terminal RPC body', () => {
    const upgrade = read('supabase/migrations/20261225160000_widget_focus_session_base_revision.sql');
    const name = 'sync_upsert_focus_session';
    const terminal = bodies(read('scripts/init-supabase.sql'), name).at(-1);
    expect(bodies(upgrade, name)).toEqual([terminal]);
    expect(upgrade).toContain(reviewedTerminalBodies[name]);
    expect(upgrade).toContain('e4d3b628b8b6cde57b36f73edd9bd7c7');
  });

  it('requires an explicit UNKNOWN return before a legacy result can be replayed', () => {
    const resolver = body('sync_resolve_operation_replay');
    const unknown = resolver.indexOf("'reason','legacy_receipt_identity_unproven'");
    const ratchet = resolver.indexOf('UPDATE public.sync_operation_log');
    const replay = resolver.indexOf('RETURN COALESCE(v_log_existing.result_payload');
    expect(unknown).toBeGreaterThan(0);
    expect(ratchet).toBeGreaterThan(unknown);
    expect(replay).toBeGreaterThan(ratchet);
    const legacyBranch = resolver.slice(resolver.lastIndexOf('  IF ', unknown), ratchet);
    expect(legacyBranch).toMatch(/payload_digest IS NULL OR v_log_existing\.payload_digest IS DISTINCT FROM v_payload_digest/);
    expect(legacyBranch).toMatch(/RETURN jsonb_build_object\('status','reconciliation-pending'/);
    expect(legacyBranch).not.toMatch(/UPDATE|DELETE|INSERT INTO/);
  });

  it('scopes and consumes receipt context by owner, operation and entity', () => {
    const trigger = body('sync_operation_log_fill_payload_digest');
    const scope = [...trigger.matchAll(/v_context->>'([^']+)'=NEW\.([a-z_]+)::?text?/g)].map(match => [match[1], match[2]]);
    // entity_type is already text and therefore does not require a cast.
    expect(scope).toEqual([['operation_id', 'operation_id'], ['user_id', 'user_id']]);
    expect(trigger).toMatch(/v_context->>'entity_type' IS DISTINCT FROM NEW\.entity_type/);
    expect(trigger).toMatch(/v_context->>'entity_id' IS DISTINCT FROM NEW\.entity_id::text/);
    expect(trigger).toMatch(/RAISE EXCEPTION 'receipt entity does not match the bound replay identity'/);
    expect(trigger.indexOf("set_config('app.replay_identity_context','',true)")).toBeGreaterThan(trigger.indexOf('NEW.replay_identity_digest:='));
    expect(trigger).not.toMatch(/NEW\.replay_payload_digest:=COALESCE\(NEW\.replay_payload_digest,[^;]*current_setting/);
  });

  it('binds all current RPC entity identities without changing payload normalization', () => {
    const kinds = [...body('sync_rpc_replay_identity').matchAll(/v_kind:='([^']+)'/g)].map(match => match[1]);
    expect(kinds).toEqual(['task', 'connection', 'blackbox', 'project', 'focus-session', 'routine-task',
      'routine-completion', 'user-preferences', 'task-delete', 'project-delete']);
    expect(bodies(migration, 'sync_rpc_replay_payload_digest')).toHaveLength(0);
    const identity = body('sync_rpc_replay_identity');
    expect(identity).toMatch(/'operation_id',p_operation_id,'user_id',p_user_id/);
    expect(identity).toMatch(/'entity_type',v_kind,'entity_id',v_id::uuid/);
  });

  it('uses nonwaiting operation serialization and does not grant helper access', () => {
    const resolver = body('sync_resolve_operation_replay');
    expect(resolver).toMatch(/IF NOT pg_catalog\.pg_try_advisory_xact_lock/);
    expect(resolver).not.toMatch(/PERFORM (?:pg_catalog\.)?pg_advisory_xact_lock/);
    const grants = [...migration.matchAll(/GRANT\s+([\s\S]*?);/gi)].map(match => match[0]);
    expect(grants).toEqual([]);
    const revokes = [...migration.matchAll(/REVOKE ALL ON FUNCTION public\.(sync_rpc_replay_identity|sync_resolve_operation_replay)\([^;]+;/g)].map(match => match[1]);
    expect(revokes).toEqual(['sync_rpc_replay_identity', 'sync_resolve_operation_replay']);
  });
});
