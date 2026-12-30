import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripApprovedInitBlackboxOwnerFence } from './blackbox-owner-conflict-fence.helpers';
const initPath = 'scripts/init-supabase.sql';
const replayPath = 'supabase/migrations/20260319153259_personal_backend_slimdown.sql';
const marker = '-- FINAL CONVERGENCE: 20260319153259 get_vault_secret fresh-init parity';
const functionName = 'get_vault_secret';
const roles = ['PUBLIC', 'anon', 'authenticated'] as const;
const approvedBlock = { bytes: 550, sha256: '947c74b3f76b512652b4aadc971754800459b5c12d82c66b0d4397ebfea67224' } as const;
// Fresh-init dependency ordering and initial active_tasks prefix repaired after local PostgreSQL replay.
// Updated after removing duplicate Widget owner-index declarations from fresh-init.
// Advanced after the reviewed Widget/Focus fresh-init convergence; the rest stays pinned.
const frozenPreimageSha = '69b1c5c82944c80ea439840408c508edef114b0f0e3a3a29c5cb217077606949';
type Token = { text: string; start: number; quoted?: true; delimiter?: string };
type Definition = { header: string; body: string };
function read(relativePath: string): string { return fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8'); }
function readBytes(relativePath: string): Buffer { return fs.readFileSync(path.join(process.cwd(), relativePath)); }
const tokenCache = new Map<string, Token[]>();
const TOKEN_CACHE_MIN_LENGTH = 4096;
const TOKEN_CACHE_MAX_ENTRIES = 2;
const delimiterPattern = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;
function isSqlWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}
function isSqlWordCode(code: number): boolean {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}
function tokens(sql: string): Token[] {
  const cacheable = sql.length >= TOKEN_CACHE_MIN_LENGTH;
  const cached = cacheable ? tokenCache.get(sql) : undefined;
  if (cached) return cached;
  const result: Token[] = [];
  for (let index = 0; index < sql.length;) {
    const start = index;
    const code = sql.charCodeAt(index);
    if (isSqlWhitespace(code)) { index += 1; continue; }
    if (code === 45 && sql.charCodeAt(index + 1) === 45) {
      const newline = sql.indexOf('\n', index + 2);
      index = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (code === 47 && sql.charCodeAt(index + 1) === 42) {
      let depth = 1;
      for (index += 2; index < sql.length && depth > 0;) {
        if (sql.startsWith('/*', index)) { depth += 1; index += 2; }
        else if (sql.startsWith('*/', index)) { depth -= 1; index += 2; }
        else index += 1;
      }
      if (depth > 0) throw new Error(`Unterminated block comment at ${start}`);
      continue;
    }
    if (code === 39 || code === 34) {
      let closed = false;
      for (index += 1; index < sql.length;) {
        const close = sql.indexOf(sql[start], index);
        if (close < 0) break;
        if (sql.charCodeAt(close + 1) === code) { index = close + 2; continue; }
        index = close + 1; closed = true; break;
      }
      if (!closed) throw new Error(`Unterminated quote at ${start}`);
      result.push({ text: sql.slice(start, index), start, quoted: true });
      continue;
    }
    delimiterPattern.lastIndex = index;
    const delimiter = delimiterPattern.exec(sql)?.[0];
    if (delimiter) {
      const close = sql.indexOf(delimiter, index + delimiter.length);
      if (close < 0) throw new Error(`Unterminated ${delimiter} at ${start}`);
      index = close + delimiter.length;
      result.push({ text: sql.slice(start, index), start, quoted: true, delimiter });
      continue;
    }
    if (isSqlWordCode(code)) {
      while (index < sql.length && isSqlWordCode(sql.charCodeAt(index))) index += 1;
    } else index += 1;
    result.push({ text: sql.slice(start, index), start });
  }
  if (cacheable) {
    tokenCache.set(sql, result);
    if (tokenCache.size > TOKEN_CACHE_MAX_ENTRIES) {
      const oldest = tokenCache.keys().next().value;
      if (oldest !== undefined) tokenCache.delete(oldest);
    }
  }
  return result;
}
function normalized(sql: string): string { return tokens(sql).map(token => token.quoted ? token.text : token.text.toLowerCase()).join(' '); }
function identifier(token: Token | undefined, expected: string): boolean {
  if (!token) return false;
  if (token.text.startsWith('"')) return token.text.slice(1, -1).replaceAll('""', '"') === expected;
  return !token.quoted && token.text.toLowerCase() === expected;
}
function targetAt(all: Token[], cursor: number, targetName = functionName, schema = 'public'): boolean {
  const name = all[cursor + 1]?.text.toLowerCase() === 'if' && all[cursor + 2]?.text.toLowerCase() === 'exists' ? cursor + 3 : cursor + 1;
  return all[cursor]?.text.toLowerCase() === 'function' && identifier(all[name], schema)
    && all[name + 1]?.text === '.' && identifier(all[name + 2], targetName) && all[name + 3]?.text === '(';
}
function definitions(sql: string, targetName = functionName, schema = 'public'): Definition[] {
  const all = tokens(sql);
  const result: Definition[] = [];
  for (let index = 0; index < all.length; index += 1) {
    if (all[index].text.toLowerCase() !== 'create') continue;
    let cursor = index + 1;
    if (all[cursor]?.text.toLowerCase() === 'or' && all[cursor + 1]?.text.toLowerCase() === 'replace') cursor += 2;
    if (!targetAt(all, cursor, targetName, schema)) continue;
    let asIndex = -1;
    for (let tokenIndex = cursor + 5; tokenIndex < all.length; tokenIndex += 1) {
      if (all[tokenIndex].text.toLowerCase() === 'as') { asIndex = tokenIndex; break; }
    }
    const body = asIndex < 0 ? undefined : all[asIndex + 1];
    if (!body?.delimiter) throw new Error(`Missing dollar body for public.${targetName}`);
    result.push({ header: sql.slice(all[index].start, body.start),
      body: body.text.slice(body.delimiter.length, -body.delimiter.length) });
  }
  return result;
}
function one<T>(values: T[], label: string): T {
  if (values.length !== 1) throw new Error(`${label} must have exactly one executable definition; found ${values.length}`);
  return values[0];
}
function targetDdl(sql: string): string[] {
  const all = tokens(sql);
  return all.flatMap((token, index) => {
    const operation = token.text.toLowerCase();
    if (!['create', 'drop', 'alter'].includes(operation)) return [];
    let cursor = index + 1;
    if (operation === 'create' && all[cursor]?.text.toLowerCase() === 'or'
      && all[cursor + 1]?.text.toLowerCase() === 'replace') cursor += 2;
    return targetAt(all, cursor) ? [operation] : [];
  });
}
function executableCalls(sql: string): number {
  return tokens(sql).filter(token => token.delimiter).reduce((count, body) => {
    const inner = body.text.slice(body.delimiter!.length, -body.delimiter!.length);
    const all = tokens(inner);
    return count + all.filter((_token, index) => (
      identifier(all[index], 'public') && all[index + 1]?.text === '.'
      && identifier(all[index + 2], functionName) && all[index + 3]?.text === '('
    ) || (identifier(all[index], functionName) && all[index + 1]?.text === '('
      && all[index - 1]?.text !== '.')).length;
  }, 0);
}
function vaultCallNames(body: string): string[] {
  const all = tokens(body);
  return all.flatMap((_token, index) => {
    if (!identifier(all[index], 'public') || all[index + 1]?.text !== '.'
      || !identifier(all[index + 2], functionName) || all[index + 3]?.text !== '(') return [];
    const argument = all[index + 4];
    if (!argument?.text.startsWith("'") || all[index + 5]?.text !== ')') {
      throw new Error('Vault callers must use a reviewed literal secret name');
    }
    return [argument.text.slice(1, -1).replaceAll("''", "'")];
  });
}
function statements(sql: string): string[] {
  const result: string[] = [];
  let current: Token[] = [];
  for (const token of tokens(sql)) {
    current.push(token);
    if (token.text === ';') {
      result.push(current.map(item => item.quoted ? item.text : item.text.toLowerCase()).join(' '));
      current = [];
    }
  }
  return result;
}
function expectAcl(sql: string): void {
  const actual = statements(sql);
  for (const role of roles) {
    const revoke = normalized(`REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM ${role};`);
    expect(actual.filter(statement => statement === revoke), `${role} revoke`).toHaveLength(1);
  }
  for (const statement of actual.filter(value => value.startsWith('grant '))) {
    const all = tokens(statement);
    const on = all.findIndex(token => token.text === 'on');
    const scope = all.slice(on + 1, all.findIndex((token, index) => index > on && token.text === 'to'));
    const helper = scope.some((_token, index) => identifier(scope[index], 'public')
      && scope[index + 1]?.text === '.' && identifier(scope[index + 2], functionName)
      && scope[index + 3]?.text === '(');
    const publicSchema = scope[0]?.text === 'all' && ['functions', 'routines'].includes(scope[1]?.text)
      && scope[2]?.text === 'in' && scope[3]?.text === 'schema'
      && scope.slice(4).some(token => identifier(token, 'public'));
    expect(helper || publicSchema, 'Vault helper must not receive a direct or schema-wide grant').toBe(false);
  }
}
const sha256 = (source: Buffer): string => createHash('sha256').update(source).digest('hex');
function assertFrozenPreimage(input: Buffer): void {
  const retirementSuffix = Buffer.from('\n\n-- FINAL CONVERGENCE: 20261129130000 attachment object retirement protocol\n');
  const suffixStart = input.indexOf(retirementSuffix);
  if (suffixStart >= 0) {
    const approvedRetirement = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/20261129130000_attachment_object_retirement_protocol.sql'));
    const directDeleteSuffix = Buffer.from(`\n-- FINAL CONVERGENCE: deny direct hard-delete of attachment-bearing entities\n--\n-- User-facing deletes must use the owner-scoped sync/purge RPCs. A direct\n-- task/project DELETE can cascade through attachments without producing a\n-- retirement receipt or cleanup job, so RLS policies alone are insufficient.\nDROP POLICY IF EXISTS \"owner delete\" ON public.projects;\nDROP POLICY IF EXISTS projects_delete_optimized ON public.projects;\nDROP POLICY IF EXISTS projects_owner_delete ON public.projects;\nDROP POLICY IF EXISTS \"tasks owner delete\" ON public.tasks;\nDROP POLICY IF EXISTS tasks_delete_optimized ON public.tasks;\nDROP POLICY IF EXISTS tasks_owner_delete ON public.tasks;\nREVOKE DELETE ON TABLE public.projects, public.tasks FROM PUBLIC, anon, authenticated;\n\n-- Rebuild core table grants from zero so stale broad ACLs (including\n-- TRUNCATE/REFERENCES/TRIGGER/MAINTAIN) cannot survive historical replay.\nREVOKE ALL ON TABLE\n  public.black_box_entries,\n  public.connection_tombstones,\n  public.connections,\n  public.projects,\n  public.task_tombstones,\n  public.tasks,\n  public.user_preferences\nFROM PUBLIC, anon, authenticated;\nGRANT SELECT, INSERT, UPDATE, DELETE ON TABLE\n  public.black_box_entries, public.connections, public.user_preferences\nTO authenticated;\nGRANT SELECT, INSERT, UPDATE ON TABLE public.projects, public.tasks TO authenticated;\nGRANT SELECT, INSERT ON TABLE\n  public.task_tombstones, public.connection_tombstones\nTO authenticated;\n`);
    expect(input.subarray(suffixStart).equals(Buffer.concat([retirementSuffix, approvedRetirement, directDeleteSuffix]))).toBe(true);
  }
  const source = stripApprovedInitBlackboxOwnerFence(suffixStart < 0 ? input : input.subarray(0, suffixStart));
  const markerBytes = Buffer.from(marker);
  const start = source.indexOf(markerBytes);
  if (start < 0 || source.indexOf(markerBytes, start + 1) >= 0) throw new Error('Final helper marker must occur exactly once');
  const end = start + approvedBlock.bytes;
  const block = source.subarray(start, end);
  expect(block.filter(byte => byte === 10)).toHaveLength(18);
  expect(sha256(block)).toBe(approvedBlock.sha256);
  const preimage = Buffer.concat([source.subarray(0, start), source.subarray(end)]);
  expect(sha256(preimage)).toBe(frozenPreimageSha);
}
const reviewedAppendixMarker = '\n-- FINAL CONVERGENCE: reviewed Nov 30 installed maintenance, retention and graph schema.\n';
const novemberSources = [
  '20261130161000_bounded_cleanup_old_logs_convergence.sql',
  '20261130162000_schedule_cleanup_attachments.sql',
  '20261130163000_retire_legacy_attachment_mutation_service_role.sql',
  '20261130164000_durable_explicit_purge_outbox.sql',
  '20261130165000_attachment_cleanup_dead_letter.sql',
  '20261130166000_project_owner_rls_deleted_at_convergence.sql',
  '20261130167000_project_scoped_graph_fk_convergence.sql',
  '20261130168000_widget_black_box_receipt_retention.sql',
] as const;
const decemberFunctions = [
  ['20261201010000_graph_integrity_and_delete_baseline.sql', 'prevent_tombstoned_task_writes'],
  ['20261201010000_graph_integrity_and_delete_baseline.sql', 'sync_delete_project__unguarded_20260628'],
  ['20261201011000_sync_replay_identity_convergence.sql', 'sync_rpc_replay_identity'],
  ['20261201011000_sync_replay_identity_convergence.sql', 'sync_operation_log_fill_payload_digest'],
  ['20261201011000_sync_replay_identity_convergence.sql', 'sync_resolve_operation_replay'],
  ['20261201012000_offline_command_retryable_domain_apply.sql', 'sync_retry_offline_command_domain'],
  ['20261201012000_offline_command_retryable_domain_apply.sql', 'sync_get_offline_command_status'],
  ['20261201013000_attachment_cleanup_recovery.sql', 'inspect_attachment_cleanup_dead_letters'],
  ['20261201013000_attachment_cleanup_recovery.sql', 'requeue_attachment_cleanup_dead_letter'],
] as const;
const domainApplySources = [
  '20261201012000_offline_command_retryable_domain_apply.sql',
  '20261209150000_command_domain_task_write_intent.sql',
] as const;
// 20261211122000 redefines the reviewed offline-command ingest in place so tombstone
// admission is reported synchronously; both reviewed bodies must appear in this order.
const offlineCommandSources = [
  '20261201012000_offline_command_retryable_domain_apply.sql',
  '20261211122000_sync_command_domain_tombstone_admission.sql',
] as const;
const cleanupSecretNames = ['widget_notify_base_url', 'cleanup_attachments_bearer'];
const cleanupInvokerSources = [
  ['20261130162000_schedule_cleanup_attachments.sql', '74851434e8e8228cf6f7b7e9d3541b3ffad8996b085cd39bc16023d333f78f8a'],
  ['20261201030000_cleanup_dispatch_correlation.sql', 'd9aa85c5e54b7a4a498079ac25aca96efa71a85d17c855b473f24bffcbe68a66'],
] as const;
const widgetNotifyOutboxSource = '20261228060000_widget_notify_durable_outbox.sql';
const widgetNotifyOutboxSha = '67d5d4f9069558da6c5c93e39f927443570991b7bbb53ab0b83ee2a4fd34a160';
function cleanupInvokerHeader(header: string): string {
  // pg_get_functiondef exports the same setting as quoted TO syntax.
  return normalized(header).replace(/set search_path = pg_catalog , public , vault , net as$/,
    "set search_path to 'pg_catalog' , 'public' , 'vault' , 'net' as");
}
function assertReviewedCleanupInvokers(sql: string): number {
  const installed = definitions(sql, 'invoke_cleanup_attachments_worker');
  expect(installed, 'only the exact historical and 030 terminal cleanup invokers are reviewed').toHaveLength(cleanupInvokerSources.length);
  for (const [index, [sourceName, sourceSha]] of cleanupInvokerSources.entries()) {
    const source = readBytes(`supabase/migrations/${sourceName}`);
    expect(sha256(source), sourceName).toBe(sourceSha);
    const reviewed = one(definitions(source.toString('utf8'), 'invoke_cleanup_attachments_worker'), sourceName);
    const actual = installed[index];
    expect(cleanupInvokerHeader(actual.header), sourceName).toBe(cleanupInvokerHeader(reviewed.header));
    expect(actual.body, sourceName).toBe(reviewed.body);
    expect(vaultCallNames(actual.body), sourceName).toEqual(cleanupSecretNames);
  }
  return installed.reduce((count, definition) => count + vaultCallNames(definition.body).length, 0);
}
function assertReviewedWidgetNotifyDispatcher(sql: string): number {
  const source = readBytes('supabase/migrations/' + widgetNotifyOutboxSource);
  expect(sha256(source), widgetNotifyOutboxSource).toBe(widgetNotifyOutboxSha);
  const reviewed = one(definitions(source.toString('utf8'), 'dispatch_widget_notify', 'nanoflow_internal'), widgetNotifyOutboxSource);
  const installed = one(definitions(sql, 'dispatch_widget_notify', 'nanoflow_internal'), 'init widget notify dispatcher');
  expect(installed).toEqual(reviewed);
  const names = vaultCallNames(installed.body);
  expect(names).toEqual(['widget_notify_base_url', 'widget_notify_webhook_secret']);
  return names.length;
}
function assertAppendixSources(appendix: string): void {
  const sourceMarkers = Array.from(appendix.matchAll(/^-- SOURCE: ([^\r\n]+)$/gm), match => match[1]);
  expect(sourceMarkers).toEqual(novemberSources);
  for (const sourceName of novemberSources) {
    const marker = `-- SOURCE: ${sourceName}\n`;
    const start = appendix.indexOf(marker) + marker.length;
    const remaining = appendix.slice(start);
    const boundary = /^-- (?:SOURCE:|FINAL CONVERGENCE:)/m.exec(remaining)?.index ?? remaining.length;
    const expected = read(`supabase/migrations/${sourceName}`)
      .replace(/^\s*NOTIFY\s+pgrst\s*,\s*'reload schema'\s*;\s*$/gmi, '').trim();
    expect(remaining.slice(0, boundary).trim(), sourceName).toBe(expected);
  }
  for (const [sourceName, name] of decemberFunctions) {
    const installed = one(definitions(appendix, name), `appendix public.${name}`);
    const reviewed = one(definitions(read(`supabase/migrations/${sourceName}`), name), `${sourceName} public.${name}`);
    expect(normalized(installed.body), name).toBe(normalized(reviewed.body));
  }
  const installedDomainApply = definitions(appendix, 'sync_apply_command_domain_tables');
  expect(installedDomainApply, 'appendix domain-apply source lineage').toHaveLength(domainApplySources.length);
  for (const [index, sourceName] of domainApplySources.entries()) {
    const reviewed = one(definitions(read(`supabase/migrations/${sourceName}`), 'sync_apply_command_domain_tables'), sourceName);
    expect(installedDomainApply[index].body, sourceName).toBe(reviewed.body);
  }
  const installedOfflineCommand = definitions(appendix, 'sync_apply_offline_command');
  expect(installedOfflineCommand, 'appendix offline-command source lineage').toHaveLength(offlineCommandSources.length);
  for (const [index, sourceName] of offlineCommandSources.entries()) {
    const reviewed = one(definitions(read(`supabase/migrations/${sourceName}`), 'sync_apply_offline_command'), sourceName);
    expect(normalized(installedOfflineCommand[index].body), sourceName).toBe(normalized(reviewed.body));
  }
  expect(installedDomainApply[1].body).toContain('v_write_intent');
  expect(installedDomainApply[1].body).not.toContain('connection.delete');
  expect(targetDdl(appendix)).toEqual([]);
  expect(executableCalls(appendix)).toBe(assertReviewedCleanupInvokers(appendix) + assertReviewedWidgetNotifyDispatcher(appendix));
}
function hasVaultPlaintextReference(all: Token[]): boolean {
  return all.some((_token, index) => identifier(all[index], 'vault') && all[index + 1]?.text === '.'
    && identifier(all[index + 2], 'decrypted_secrets'));
}
function assertNoVaultPlaintextExposure(sql: string): void {
  const all = tokens(sql);
  expect(hasVaultPlaintextReference(all), 'Vault plaintext must not be selected at init top level').toBe(false);
  expect(all.some((token, index) => identifier(token, functionName) && all[index + 1]?.text === '('
    && all[index - 1]?.text !== '.' && all[index - 1]?.text.toLowerCase() !== 'function'),
  'Unqualified Vault helper calls must not expose plaintext at init top level').toBe(false);
  expect(all.some((_token, index) => identifier(all[index], 'public') && all[index + 1]?.text === '.'
    && identifier(all[index + 2], functionName) && all[index + 3]?.text === '('
    && all[index - 1]?.text.toLowerCase() !== 'function'), 'Vault helper must not be called at init top level').toBe(false);
  const plaintextBodies = all.filter(token => token.delimiter && hasVaultPlaintextReference(
    tokens(token.text.slice(token.delimiter.length, -token.delimiter.length)),
  ));
  const canonical = one(definitions(read(replayPath)), 'reviewed Vault helper');
  const onlyPlaintextBody = one(plaintextBodies, 'only the canonical helper may read Vault plaintext');
  expect(normalized(onlyPlaintextBody.text.slice(onlyPlaintextBody.delimiter!.length, -onlyPlaintextBody.delimiter!.length)))
    .toBe(normalized(canonical.body));
}
function assertSourceBoundInit(input: Buffer): void {
  const boundary = Buffer.from(reviewedAppendixMarker);
  const start = input.indexOf(boundary);
  if (start < 0 || input.indexOf(boundary, start + boundary.length) >= 0) {
    throw new Error('Reviewed init appendix must occur exactly once');
  }
  // The immutable historical prefix/helper is still frozen byte-for-byte.
  // New reviewed catalog exports are bound to their sources, not to a volatile whole-file hash.
  assertFrozenPreimage(input.subarray(0, start));
  const sql = input.toString('utf8');
  assertAppendixSources(input.subarray(start).toString('utf8'));
  expect(targetDdl(sql), 'no earlier/later Vault helper alteration is allowed').toEqual(['create']);
  expectAcl(sql);
  const reviewedCalls = assertReviewedCleanupInvokers(sql) + assertReviewedWidgetNotifyDispatcher(sql);
  expect(executableCalls(sql)).toBe(8 + reviewedCalls);
  assertNoVaultPlaintextExposure(sql);
}
function synthetic(body = 'SELECT decrypted_secret FROM vault.decrypted_secrets;', orReplace = true): string {
  return `CREATE ${orReplace ? 'OR REPLACE ' : ''}FUNCTION public.get_vault_secret(p_name text) RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = 'pg_catalog', 'vault' AS $body$${body}$body$;`;
}
describe('widget Vault helper SQL scanner', () => {
  it('ignores comment, string, and dollar-body definition decoys and call decoys', () => {
    const decoy = synthetic();
    const hidden = `-- ${decoy}\n/* ${decoy} */\nSELECT '${decoy.replaceAll("'", "''")}';\nCREATE FUNCTION public.wrapper() RETURNS void AS $outer$${decoy}$outer$ LANGUAGE sql;`;
    expect(definitions(`${hidden}\n${decoy}`)).toHaveLength(1);
    expect(executableCalls(`CREATE FUNCTION public.wrapper() RETURNS void AS $b$BEGIN PERFORM public.get_vault_secret('real'); PERFORM 'public.get_vault_secret(''fake'')'; -- public.get_vault_secret('fake')\nEND;$b$ LANGUAGE plpgsql;`)).toBe(1);
  });
  it('rejects duplicate/redefined helpers and later DROP or ALTER operations', () => {
    expect(() => one(definitions(`${synthetic()}\n${synthetic('SELECT NULL;', false)}`), 'synthetic')).toThrow(/exactly one/i);
    expect(targetDdl(`${synthetic()}\nDROP FUNCTION IF EXISTS public.get_vault_secret(text);`)).toEqual(['create', 'drop']);
    expect(targetDdl(`${synthetic()}\nALTER FUNCTION public.get_vault_secret(text) OWNER TO postgres;`)).toEqual(['create', 'alter']);
  });
  it('rejects each missing revoke and every target grant independently', () => {
    const acl = roles.map(role => `REVOKE ALL ON FUNCTION public.get_vault_secret(text) FROM ${role};`).join('\n');
    expectAcl(acl);
    for (const role of roles) expect(() => expectAcl(acl.replace(new RegExp(`^.*FROM ${role};$`, 'm'), ''))).toThrow();
    expect(() => expectAcl(`${acl}\nGRANT EXECUTE ON FUNCTION public.get_vault_secret(text) TO service_role;`)).toThrow();
  });
  it('keeps the historical prefix frozen while accepting a source-bound appendix', () => {
    const init = readBytes(initPath);
    assertSourceBoundInit(init);
    expect(() => assertSourceBoundInit(Buffer.concat([Buffer.from('drift'), init]))).toThrow();
  });
  it.each([
    'GRANT EXECUTE ON FUNCTION public.get_vault_secret(text) TO authenticated;',
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;',
    'GRANT EXECUTE ON FUNCTION "public"."get_vault_secret"(text) TO authenticated;',
    'GRANT EXECUTE ON ALL ROUTINES IN SCHEMA "public" TO authenticated;',
    'ALTER FUNCTION "public"."get_vault_secret"(text) SECURITY INVOKER;',
    "SELECT get_vault_secret('synthetic-secret-name');",
    'ALTER FUNCTION public.get_vault_secret(text) SECURITY INVOKER;',
    'DROP FUNCTION public.get_vault_secret(text);',
    "SELECT public.get_vault_secret('synthetic-secret-name');",
    'SELECT decrypted_secret FROM vault.decrypted_secrets;',
    'CREATE FUNCTION public.leak_secret() RETURNS text LANGUAGE sql AS $leak$SELECT decrypted_secret FROM vault.decrypted_secrets;$leak$;',
    "CREATE FUNCTION public.leak_secret() RETURNS text LANGUAGE sql AS $leak$SELECT get_vault_secret('synthetic-secret-name');$leak$;",
    "CREATE FUNCTION public.leak_secret() RETURNS text LANGUAGE sql AS $leak$SELECT public.get_vault_secret('synthetic-secret-name');$leak$;",
  ])('rejects Vault permission/plaintext mutations before and after approved init: %s', mutation => {
    const init = readBytes(initPath);
    expect(() => assertSourceBoundInit(Buffer.concat([Buffer.from(mutation + '\n'), init]))).toThrow();
    expect(() => assertSourceBoundInit(Buffer.concat([init, Buffer.from('\n' + mutation)]))).toThrow();
  });
});
describe('widget Vault helper fresh-init parity', () => {
  it('binds the reviewed appendix to exact Nov 30, Dec 1 and reviewed writeIntent function bodies', () => {
    const init = read(initPath);
    const start = init.indexOf(reviewedAppendixMarker);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(init.indexOf(reviewedAppendixMarker, start + 1)).toBe(-1);
    assertAppendixSources(init.slice(start));
  });
  it('keeps the eight frozen Widget calls plus the reviewed cleanup and widget-notify outbox reads', () => {
    const init = read(initPath);
    const actual = one(definitions(init), `${initPath} helper`);
    const replay = one(definitions(read(replayPath)), `${replayPath} helper`);
    const suffix = init.slice(init.indexOf(marker));
    expect(targetDdl(suffix)).toEqual(['create']);
    const appendixStart = init.indexOf('\n-- FINAL CONVERGENCE: reviewed Nov 30 installed maintenance, retention and graph schema.\n');
    expect(appendixStart).toBeGreaterThanOrEqual(0);
    const appendix = init.slice(appendixStart);
    const reviewedCalls = assertReviewedCleanupInvokers(appendix) + assertReviewedWidgetNotifyDispatcher(appendix);
    expect(executableCalls(init.slice(0, appendixStart))).toBe(8);
    expect(executableCalls(appendix)).toBe(reviewedCalls);
    expect(executableCalls(init)).toBe(8 + reviewedCalls);
    expect(normalized(actual.header)).toBe(normalized(replay.header));
    expect(normalized(actual.body)).toBe(normalized(replay.body));
  });
  it.each([
    { label: 'unreviewed secret name', from: "public.get_vault_secret('cleanup_attachments_bearer')", to: "public.get_vault_secret('unreviewed_secret')" },
    { label: 'unqualified alias', from: "public.get_vault_secret('cleanup_attachments_bearer')", to: "get_vault_secret('cleanup_attachments_bearer')" },
    { label: 'computed secret name', from: "public.get_vault_secret('cleanup_attachments_bearer')", to: "public.get_vault_secret('cleanup_attachments_bearer' || '')" },
    { label: 'extra Vault read', from: '  v_request_id BIGINT;', to: "  v_request_id BIGINT := length(public.get_vault_secret('widget_notify_base_url'));" },
    { label: 'plaintext result', from: '  RETURN v_request_id;', to: '  RETURN v_bearer;' },
  ])('rejects a terminal caller change: $label', ({ from, to }) => {
    const init = readBytes(initPath);
    assertSourceBoundInit(init);
    const source = one(definitions(read('supabase/migrations/20261201030000_cleanup_dispatch_correlation.sql'),
      'invoke_cleanup_attachments_worker'), '030 source');
    const sql = init.toString('utf8');
    const start = sql.lastIndexOf(source.body);
    expect(start).toBeGreaterThanOrEqual(0);
    const changed = source.body.replace(from, to);
    expect(changed).not.toBe(source.body);
    expect(() => assertSourceBoundInit(Buffer.from(sql.slice(0, start) + changed + sql.slice(start + source.body.length)))).toThrow();
  }, 10_000);
  it('rejects a third cleanup definition and a renamed terminal alias even with unchanged read counts', () => {
    const init = readBytes(initPath);
    assertSourceBoundInit(init);
    const sql = init.toString('utf8');
    const versions = definitions(sql, 'invoke_cleanup_attachments_worker');
    const terminal = versions[versions.length - 1];
    const start = sql.lastIndexOf(terminal.header);
    expect(start).toBeGreaterThanOrEqual(0);
    const renamed = terminal.header.replace('public.invoke_cleanup_attachments_worker', 'public.unreviewed_cleanup_alias');
    expect(renamed).not.toBe(terminal.header);
    expect(() => assertSourceBoundInit(Buffer.from(sql.slice(0, start) + renamed + sql.slice(start + terminal.header.length)))).toThrow();
    expect(() => assertSourceBoundInit(Buffer.concat([init, Buffer.from(`\n${terminal.header}$$${terminal.body}$$;`)]))).toThrow();
  });
  it('revokes every direct role and grants the target to nobody', () => expectAcl(read(initPath)));
});
