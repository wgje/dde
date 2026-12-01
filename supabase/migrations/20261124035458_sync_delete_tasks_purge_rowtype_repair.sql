set local lock_timeout = '5s';
set local statement_timeout = '30s';
do $$ declare v_definition text; begin
  select pg_get_functiondef('public.sync_delete_tasks(jsonb)'::regprocedure) into v_definition;
  if v_definition is null or position('SELECT purged_count, attachment_paths' in v_definition)=0 then
    raise exception 'sync_delete_tasks purge rowtype repair stop condition: expected known defect not found';
  end if;
  v_definition:=replace(v_definition,
    'SELECT purged_count, attachment_paths'||chr(10)||'      INTO v_deleted_count, v_attachment_paths'||chr(10)||'      FROM public.purge_tasks_v3(v_project_id, v_task_ids);',
    'SELECT (public.purge_tasks_v3(v_project_id, v_task_ids)).*'||chr(10)||'      INTO v_deleted_count, v_attachment_paths;');
  if position('SELECT purged_count, attachment_paths' in v_definition)>0 then raise exception 'sync_delete_tasks purge rowtype replacement failed'; end if;
  execute v_definition;
end $$;
notify pgrst,'reload schema';