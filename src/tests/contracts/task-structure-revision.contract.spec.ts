import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sql = readFileSync('supabase/migrations/20261206070000_task_structure_revision.sql', 'utf8');
const body = sql.split('AS $function$')[1]?.split('$function$;')[0]?.replace(/\r\n/g, '\n');
if (body === undefined) throw new Error('Missing structure revision trigger body');

describe('server task structure revision foundation', () => {
  it('keeps fresh initialization byte-identical to the forward migration', () => {
    const init = readFileSync('scripts/init-supabase.sql', 'utf8');
    expect(init).toContain(sql);
    expect(init.split(sql)).toHaveLength(2);
  });
  it('is a server-owned version counter rather than an entity identity generator', () => {
    expect(sql).toContain('structure_revision bigint NOT NULL DEFAULT 0');
    expect(sql).toContain('CHECK (structure_revision >= 0)');
    expect(body).toContain("IF TG_OP = 'INSERT' THEN\n    NEW.structure_revision := 0;");
    expect(body).toContain('NEW.structure_revision := OLD.structure_revision + 1;');
    expect(body).toContain('NEW.structure_revision := OLD.structure_revision;');
    expect(sql).not.toMatch(/gen_random_uuid\s*\(|uuid_generate|serial\b|DROP\s+(?:TABLE|COLUMN|FUNCTION)/i);
  });
  it('observes actual structural row values including old clients and non-topology layout fields', () => {
    for (const field of ['project_id', 'parent_id', 'stage', '"order"', 'rank', 'x', 'y', 'short_id', 'deleted_at', 'parking_meta']) {
      expect(body).toContain(`NEW.${field}`);
      expect(body).toContain(`OLD.${field}`);
    }
    expect(body).toContain('IS DISTINCT FROM ROW(');
    expect(sql).toMatch(/BEFORE INSERT OR UPDATE ON public\.tasks/);
    expect(sql).not.toMatch(/BEFORE INSERT OR UPDATE OF/);
    for (const field of ['content', 'title', 'updated_at']) expect(body).not.toContain(`NEW.${field}`);
  });
  it('fails closed on existing column, trigger or body drift instead of accepting a marker substring', () => {
    expect(sql).toContain("unreviewed tasks.structure_revision column contract");
    expect(sql).toContain("unreviewed guard_task_structure_revision function contract");
    expect(sql).toContain("unreviewed zz_task_structure_revision_guard trigger contract");
    const digest = createHash('md5').update(body).digest('hex');
    expect(sql).toContain(`IS DISTINCT FROM '${digest}'`);
    expect(sql).toContain('t.tgtype<>23');
    expect(sql).toContain("t.tgenabled<>'O'");
    expect(sql).toContain('t.tgqual IS NOT NULL');
    expect(sql).toContain("existing_column.attidentity<>'' OR existing_column.attgenerated<>''");
    expect(sql).toContain("AND c.contype='c' AND c.convalidated");
    expect(sql).toContain("pg_catalog.pg_get_expr(c.conbin,c.conrelid)='(structure_revision >= 0)'");
  });
  it('keeps the trigger helper private, invoker scoped and search-path pinned', () => {
    expect(sql).toContain('SECURITY INVOKER SET search_path = pg_catalog');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.guard_task_structure_revision() FROM PUBLIC,anon,authenticated,service_role;');
    expect(sql).not.toMatch(/GRANT\s+EXECUTE|DISABLE\s+ROW\s+LEVEL\s+SECURITY|SECURITY\s+DEFINER/i);
  });
});
