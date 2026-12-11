-- Trigger EXECUTE privilege hygiene (ACL-only; not a privilege-escalation fix).
--
-- Both targets are trigger functions (RETURNS trigger), so a plain SQL
-- statement and a PostgREST /rpc endpoint have no trigger context to supply.
-- They are also SECURITY INVOKER, so when a trigger does fire it runs with the
-- rights of the role that issued the write. The PUBLIC/anon/authenticated
-- EXECUTE bits were therefore dead surface rather than an escalation path.
--
-- Scope: ACLs only. No function body, trigger, table, row, RLS or ownership
-- change. The orphan function is never created.
--
-- service_role is deliberately left with EXECUTE. That is a least-privilege
-- choice for server-side callers, not a requirement of trigger execution:
-- PostgreSQL checks EXECUTE when a trigger is created, not on every firing.

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $trigger_execute_privilege_hardening$
DECLARE
  target record;
  function_oid oid;
BEGIN
  FOR target IN
    SELECT * FROM (VALUES
      ('set_task_completed_at', true),
      ('update_black_box_updated_at', false)
    ) AS reviewed(function_name, required)
  LOOP
    function_oid := pg_catalog.to_regprocedure(
      pg_catalog.format('public.%I()', target.function_name)
    );

    -- The orphan function is intentionally absent from the repository history.
    -- Harden it only when it already exists; never create it.
    IF function_oid IS NULL THEN
      IF target.required THEN
        RAISE EXCEPTION 'trigger EXECUTE hardening target missing: public.%()', target.function_name;
      END IF;
      CONTINUE;
    END IF;

    -- Source-kind guard. Any drift stops the migration instead of revoking an
    -- object this migration was not reviewed for.
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc function_row
      JOIN pg_catalog.pg_roles owner_row ON owner_row.oid = function_row.proowner
      WHERE function_row.oid = function_oid
        AND function_row.prorettype = 'pg_catalog.trigger'::regtype
        AND function_row.pronargs = 0
        AND NOT function_row.proretset
        AND NOT function_row.prosecdef
        AND owner_row.rolname = 'postgres'
    ) THEN
      RAISE EXCEPTION 'trigger EXECUTE hardening shape drift: public.%()', target.function_name;
    END IF;

    -- Only the client-facing roles. service_role is preserved on purpose.
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION public.%I() FROM PUBLIC, anon, authenticated',
      target.function_name
    );

    IF pg_catalog.has_function_privilege('anon', function_oid, 'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated', function_oid, 'EXECUTE')
    THEN
      RAISE EXCEPTION 'trigger EXECUTE still reachable for client roles: public.%()', target.function_name;
    END IF;

    IF NOT pg_catalog.has_function_privilege('service_role', function_oid, 'EXECUTE')
    THEN
      RAISE EXCEPTION 'service_role EXECUTE unexpectedly lost: public.%()', target.function_name;
    END IF;
  END LOOP;
END
$trigger_execute_privilege_hardening$;
