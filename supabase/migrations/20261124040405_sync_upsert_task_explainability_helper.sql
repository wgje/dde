create or replace function public.sync_task_changed_fields(p_task_id uuid,p_task jsonb)
returns jsonb language plpgsql stable security definer
set search_path to 'pg_catalog','pg_temp'
as $$
declare v_remote public.tasks%rowtype;v_changed_fields jsonb:='[]'::jsonb;
begin
 select task.* into v_remote from public.tasks task join public.projects project on project.id=task.project_id where task.id=p_task_id and project.owner_id=auth.uid();
 if not found then return null; end if;
 if (p_task?'project_id') and v_remote.project_id is distinct from nullif(p_task->>'project_id','')::uuid then v_changed_fields:=v_changed_fields||jsonb_build_array('project_id'); end if;
 if ((p_task?'parent_id') or(p_task?'parentId')) and v_remote.parent_id is distinct from nullif(coalesce(p_task->>'parent_id',p_task->>'parentId'),'')::uuid then v_changed_fields:=v_changed_fields||jsonb_build_array('parent_id'); end if;
 if (p_task?'title') and v_remote.title is distinct from p_task->>'title' then v_changed_fields:=v_changed_fields||jsonb_build_array('title'); end if;
 if (p_task?'content') and v_remote.content is distinct from p_task->>'content' then v_changed_fields:=v_changed_fields||jsonb_build_array('content'); end if;
 if (p_task?'stage') and v_remote.stage is distinct from nullif(p_task->>'stage','')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('stage'); end if;
 if (p_task?'order') and v_remote."order" is distinct from nullif(p_task->>'order','')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('order'); end if;
 if (p_task?'rank') and v_remote.rank is distinct from nullif(p_task->>'rank','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('rank'); end if;
 if (p_task?'status') and v_remote.status is distinct from p_task->>'status' then v_changed_fields:=v_changed_fields||jsonb_build_array('status'); end if;
 if (p_task?'x') and v_remote.x is distinct from nullif(p_task->>'x','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('x'); end if;
 if (p_task?'y') and v_remote.y is distinct from nullif(p_task->>'y','')::numeric then v_changed_fields:=v_changed_fields||jsonb_build_array('y'); end if;
 if ((p_task?'short_id') or(p_task?'shortId')) and v_remote.short_id is distinct from coalesce(p_task->>'short_id',p_task->>'shortId') then v_changed_fields:=v_changed_fields||jsonb_build_array('short_id'); end if;
 if (p_task?'priority') and v_remote.priority is distinct from p_task->>'priority' then v_changed_fields:=v_changed_fields||jsonb_build_array('priority'); end if;
 if ((p_task?'due_date') or(p_task?'dueDate')) and v_remote.due_date is distinct from nullif(coalesce(p_task->>'due_date',p_task->>'dueDate'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('due_date'); end if;
 if ((p_task?'expected_minutes') or(p_task?'expectedMinutes')) and v_remote.expected_minutes is distinct from nullif(coalesce(p_task->>'expected_minutes',p_task->>'expectedMinutes'),'')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('expected_minutes'); end if;
 if ((p_task?'cognitive_load') or(p_task?'cognitiveLoad')) and v_remote.cognitive_load is distinct from coalesce(p_task->>'cognitive_load',p_task->>'cognitiveLoad') then v_changed_fields:=v_changed_fields||jsonb_build_array('cognitive_load'); end if;
 if ((p_task?'wait_minutes') or(p_task?'waitMinutes')) and v_remote.wait_minutes is distinct from nullif(coalesce(p_task->>'wait_minutes',p_task->>'waitMinutes'),'')::integer then v_changed_fields:=v_changed_fields||jsonb_build_array('wait_minutes'); end if;
 if (p_task?'tags') and v_remote.tags is distinct from nullif(p_task->'tags','null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('tags'); end if;
 if (p_task?'attachments') and v_remote.attachments is distinct from nullif(p_task->'attachments','null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('attachments'); end if;
 if ((p_task?'deleted_at') or(p_task?'deletedAt')) and v_remote.deleted_at is distinct from nullif(coalesce(p_task->>'deleted_at',p_task->>'deletedAt'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('deleted_at'); end if;
 if ((p_task?'completed_at') or(p_task?'completedAt')) and v_remote.completed_at is distinct from nullif(coalesce(p_task->>'completed_at',p_task->>'completedAt'),'')::timestamptz then v_changed_fields:=v_changed_fields||jsonb_build_array('completed_at'); end if;
 if ((p_task?'parking_meta') or(p_task?'parkingMeta')) and v_remote.parking_meta is distinct from nullif(coalesce(p_task->'parking_meta',p_task->'parkingMeta'),'null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('parking_meta'); end if;
 if ((p_task?'attention_meta') or(p_task?'attentionMeta')) and v_remote.attention_meta is distinct from nullif(coalesce(p_task->'attention_meta',p_task->'attentionMeta'),'null'::jsonb) then v_changed_fields:=v_changed_fields||jsonb_build_array('attention_meta'); end if;
 return v_changed_fields;
end;$$;
revoke all on function public.sync_task_changed_fields(uuid,jsonb) from public,anon,authenticated,service_role;
notify pgrst,'reload schema';