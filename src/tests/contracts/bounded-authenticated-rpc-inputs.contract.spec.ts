import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const migrationPath =
  'supabase/migrations/20260716001900_bounded_authenticated_rpc_inputs.sql';
const initPath = 'scripts/init-supabase.sql';

function read(relativePath: string): string {
  const absolutePath = path.join(process.cwd(), relativePath);
  expect(fs.existsSync(absolutePath), `${relativePath} should exist`).toBe(true);
  return fs.existsSync(absolutePath) ? fs.readFileSync(absolutePath, 'utf8') : '';
}

function normalize(sql: string): string {
  return sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function functionDefinition(sql: string, functionName: string): string {
  const signature = new RegExp(
    `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${functionName}\\s*\\(`,
    'gim',
  );
  const declarations = [...sql.matchAll(signature)];
  const declaration = declarations[declarations.length - 1];
  expect(declaration, `${functionName} should have a final declaration`).toBeDefined();
  if (!declaration) return '';

  const tail = sql.slice(declaration.index);
  const opening = /\bAS\s+(\$(?:[a-z_][a-z_0-9]*)?\$)/i.exec(tail);
  expect(opening, `${functionName} should have a dollar-quoted body`).not.toBeNull();
  if (!opening) return '';

  const bodyStart = opening.index + opening[0].length;
  const bodyEnd = tail.indexOf(opening[1], bodyStart);
  expect(bodyEnd, `${functionName} body should close`).toBeGreaterThanOrEqual(bodyStart);
  if (bodyEnd < bodyStart) return '';

  const delimiterEnd = bodyEnd + opening[1].length;
  const terminator = /^\s*;/.exec(tail.slice(delimiterEnd));
  expect(terminator, `${functionName} declaration should terminate`).not.toBeNull();
  return terminator ? normalize(tail.slice(0, delimiterEnd + terminator[0].length)) : '';
}

function expectBoundedRpcInputs(sql: string): void {
  const normalized = normalize(sql);
  const tombstoneFunction = functionDefinition(sql, 'batch_get_tombstones');
  const taskDeleteFunction = functionDefinition(sql, 'sync_delete_tasks');

  expect(tombstoneFunction).toContain('v_max_project_ids constant integer := 100;');
  expect(tombstoneFunction).toContain(
    'if cardinality(coalesce(p_project_ids, array[]::uuid[])) > v_max_project_ids then',
  );
  expect(tombstoneFunction).toContain(
    "raise exception 'batch_get_tombstones accepts at most % project ids', v_max_project_ids using errcode = '22023';",
  );
  const tombstoneHeader = tombstoneFunction.split(/\bas\s+\$/)[0];
  // pg_get_functiondef omits SECURITY INVOKER because it is PostgreSQL's default.
  // Inspect the final header so a DEFINER override cannot hide behind an older declaration.
  expect(tombstoneHeader).toMatch(/\bstable\b/);
  expect(tombstoneHeader).not.toMatch(/\b(?:volatile|immutable)\b/);
  expect(tombstoneHeader).not.toMatch(/\bsecurity\s+definer\b/);
  expect(tombstoneHeader).toMatch(/\bset search_path (?:to|=) ''/);
  expect(tombstoneFunction).toContain('v_user_id := auth.uid();');
  expect(tombstoneFunction).toContain(
    "if v_user_id is null then raise exception 'not authenticated' using errcode = 'p0001'; end if;",
  );
  for (const [table, alias] of [['task_tombstones', 'tt'], ['connection_tombstones', 'ct']]) {
    expect(tombstoneFunction).toContain(
      `from public.${table} as ${alias} inner join public.projects as p on p.id = ${alias}.project_id where ${alias}.project_id = any(p_project_ids) and p.owner_id = v_user_id`,
    );
  }

  expect(taskDeleteFunction).toContain('v_max_task_ids constant integer := 100;');
  expect(taskDeleteFunction).toContain(
    "if payload ? 'task_ids' and jsonb_typeof(payload->'task_ids') <> 'array' then",
  );
  expect(taskDeleteFunction).toContain(
    "raise exception 'sync_delete_tasks task_ids must be a json array' using errcode = '22023';",
  );
  expect(taskDeleteFunction).toContain(
    "if jsonb_array_length(coalesce(payload->'task_ids', '[]'::jsonb)) > v_max_task_ids then",
  );
  expect(taskDeleteFunction).toContain(
    "raise exception 'sync_delete_tasks accepts at most % task ids', v_max_task_ids using errcode = '22023';",
  );
  expect(taskDeleteFunction.split(/\bas\s+\$/)[0]).toMatch(/\bsecurity\s+definer\b/);
  expect(taskDeleteFunction).toContain('v_user uuid := auth.uid();');

  expect(normalized).toContain(
    'revoke all on function public.batch_get_tombstones(uuid[]) from public, anon;',
  );
  expect(normalized).toContain(
    'grant execute on function public.batch_get_tombstones(uuid[]) to authenticated;',
  );
  expect(normalized).toContain(
    'revoke all on function public.sync_delete_tasks(jsonb) from public, anon;',
  );
  expect(normalized).toContain(
    'grant execute on function public.sync_delete_tasks(jsonb) to authenticated;',
  );
}

describe('bounded authenticated RPC input contract', () => {
  it.each(['$$', '$function$'])('accepts the final %s exported declaration with implicit INVOKER', delimiter => {
    const sql = read(initPath);
    const final = functionDefinition(sql, 'batch_get_tombstones');
    const formatted = final.replace(/as \$\$/, () => `AS ${delimiter}\n`)
      .replace(/\$\$;$/, () => `\n${delimiter}\n;`);

    expectBoundedRpcInputs(`${sql}\n${formatted}`);
  });

  it.each([
    { label: 'tombstone DEFINER override', name: 'batch_get_tombstones', from: ' stable ', to: ' stable security definer ' },
    { label: 'tombstone volatility', name: 'batch_get_tombstones', from: ' stable ', to: ' volatile ' },
    { label: 'tombstone 100-ID limit', name: 'batch_get_tombstones', from: 'v_max_project_ids constant integer := 100;', to: 'v_max_project_ids constant integer := 101;' },
    { label: 'task tombstone owner fence', name: 'batch_get_tombstones', from: 'where tt.project_id = any(p_project_ids) and p.owner_id = v_user_id', to: 'where tt.project_id = any(p_project_ids)' },
    { label: 'connection tombstone owner fence', name: 'batch_get_tombstones', from: 'where ct.project_id = any(p_project_ids) and p.owner_id = v_user_id', to: 'where ct.project_id = any(p_project_ids)' },
    { label: 'task-delete 100-ID limit', name: 'sync_delete_tasks', from: 'v_max_task_ids constant integer := 100;', to: 'v_max_task_ids constant integer := 101;' },
  ])('rejects a later declaration that changes the $label', ({ name, from, to }) => {
    const sql = read(initPath);
    expectBoundedRpcInputs(sql);
    const final = functionDefinition(sql, name);
    const unsafeFinal = final.replace(from, to);
    expect(unsafeFinal).not.toBe(final);

    expect(() => expectBoundedRpcInputs(`${sql}\n${unsafeFinal}`)).toThrow();
  });

  it('ships a forward migration that bounds tombstone and task-delete arrays', () => {
    const migration = read(migrationPath);
    expectBoundedRpcInputs(migration);
    expect(normalize(migration)).toContain("notify pgrst, 'reload schema';");
  });

  it('keeps fresh-init aligned with the same 100-ID boundary', () => {
    expectBoundedRpcInputs(read(initPath));
  });
});
