set local lock_timeout = '5s';
set local statement_timeout = '30s';
create table if not exists public.attachment_cleanup_jobs (
  bucket text not null default 'attachments',
  object_path text not null,
  owner_id uuid not null,
  project_id uuid not null,
  task_id uuid not null,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  next_attempt_at timestamptz not null default now(),
  locked_until timestamptz,
  claim_token uuid,
  last_error text check (last_error is null or length(last_error) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (bucket,object_path),
  constraint attachment_cleanup_jobs_bucket_check check (bucket='attachments'),
  constraint attachment_cleanup_jobs_path_check check (
    length(object_path) between 1 and 1024
    and object_path not like '/%'
    and object_path not like '../%'
    and object_path not like '%/../%'
    and object_path not like '%/..'
    and object_path like (owner_id::text || '/' || project_id::text || '/' || task_id::text || '/%')
  ),
  constraint attachment_cleanup_jobs_claim_check check ((claim_token is null)=(locked_until is null))
);
create index if not exists idx_attachment_cleanup_jobs_due
  on public.attachment_cleanup_jobs(next_attempt_at,created_at,object_path);
alter table public.attachment_cleanup_jobs enable row level security;
alter table public.attachment_cleanup_jobs force row level security;
drop policy if exists "attachment_cleanup_jobs_service_role_all" on public.attachment_cleanup_jobs;
create policy "attachment_cleanup_jobs_service_role_all" on public.attachment_cleanup_jobs
  for all to service_role using (true) with check (true);
revoke all on table public.attachment_cleanup_jobs from public,anon,authenticated;
grant select,insert,update,delete on table public.attachment_cleanup_jobs to service_role;

create or replace function public.claim_task_attachment_cleanup(
  p_task_id uuid,p_project_id uuid,p_expected_updated_at timestamptz,p_remaining_attachments jsonb,p_jobs jsonb
) returns boolean language plpgsql security definer set search_path to 'pg_catalog','pg_temp' as $$
declare v_updated boolean := false;
begin
  if p_expected_updated_at is null then return false; end if;
  if p_remaining_attachments is not null and jsonb_typeof(p_remaining_attachments)<>'array' then raise exception 'remaining attachments must be a JSON array or null'; end if;
  if p_jobs is null or jsonb_typeof(p_jobs)<>'array' then raise exception 'attachment cleanup jobs must be a JSON array'; end if;
  if jsonb_array_length(p_jobs)=0 then raise exception 'attachment cleanup jobs must not be empty'; end if;
  if exists (select 1 from jsonb_to_recordset(p_jobs) as job(bucket text,object_path text,owner_id uuid,project_id uuid,task_id uuid)
    where job.bucket is distinct from 'attachments' or job.object_path is null or job.owner_id is null
       or job.project_id is distinct from p_project_id or job.task_id is distinct from p_task_id)
  then raise exception 'attachment cleanup job ownership does not match the task claim'; end if;
  update public.tasks as task
  set attachments=case when p_remaining_attachments is null or jsonb_array_length(p_remaining_attachments)=0 then null else p_remaining_attachments end
  where task.id=p_task_id and task.project_id=p_project_id and task.updated_at=p_expected_updated_at
  returning true into v_updated;
  if not coalesce(v_updated,false) then return false; end if;
  insert into public.attachment_cleanup_jobs(bucket,object_path,owner_id,project_id,task_id)
  select job.bucket,job.object_path,job.owner_id,job.project_id,job.task_id
  from jsonb_to_recordset(p_jobs) as job(bucket text,object_path text,owner_id uuid,project_id uuid,task_id uuid)
  on conflict(bucket,object_path) do nothing;
  return true;
end;
$$;

create or replace function public.claim_attachment_cleanup_jobs(p_limit integer default 100,p_lease_seconds integer default 300)
returns table(bucket text,object_path text,claim_token uuid,attempt_count integer)
language sql security definer set search_path to 'pg_catalog','pg_temp' as $$
with lease as materialized (
  select now()+make_interval(secs=>least(greatest(p_lease_seconds,30),1800)) as expires_at
), candidates as materialized (
  select jobs.bucket as candidate_bucket,jobs.object_path as candidate_path
  from public.attachment_cleanup_jobs as jobs
  where jobs.next_attempt_at<=now() and (jobs.locked_until is null or jobs.locked_until<=now())
  order by jobs.next_attempt_at asc,jobs.created_at asc,jobs.object_path asc
  for update of jobs skip locked limit least(greatest(p_limit,1),500)
), claimed as (
  update public.attachment_cleanup_jobs as jobs
  set claim_token=extensions.gen_random_uuid(),next_attempt_at=lease.expires_at,locked_until=lease.expires_at,updated_at=now()
  from candidates,lease
  where jobs.bucket=candidates.candidate_bucket and jobs.object_path=candidates.candidate_path
  returning jobs.bucket as claimed_bucket,jobs.object_path as claimed_path,jobs.claim_token as claimed_token,jobs.attempt_count as claimed_attempt_count
)
select claimed.claimed_bucket,claimed.claimed_path,claimed.claimed_token,claimed.claimed_attempt_count from claimed;
$$;

create or replace function public.complete_attachment_cleanup_job(p_bucket text,p_object_path text,p_claim_token uuid)
returns boolean language plpgsql security definer set search_path to 'pg_catalog','pg_temp' as $$
declare v_deleted boolean := false;
begin
  delete from public.attachment_cleanup_jobs as jobs where jobs.bucket=p_bucket and jobs.object_path=p_object_path and jobs.claim_token=p_claim_token returning true into v_deleted;
  return coalesce(v_deleted,false);
end;
$$;

create or replace function public.fail_attachment_cleanup_job(p_bucket text,p_object_path text,p_claim_token uuid,p_error text)
returns boolean language plpgsql security definer set search_path to 'pg_catalog','pg_temp' as $$
declare v_updated boolean := false;
begin
  update public.attachment_cleanup_jobs as jobs
  set attempt_count=jobs.attempt_count+1,
      next_attempt_at=now()+make_interval(secs=>least(3600,(30*power(2,least(jobs.attempt_count,7)))::integer)),
      locked_until=null,claim_token=null,last_error=left(coalesce(nullif(btrim(p_error),''),'storage delete failed'),1000),updated_at=now()
  where jobs.bucket=p_bucket and jobs.object_path=p_object_path and jobs.claim_token=p_claim_token
  returning true into v_updated;
  return coalesce(v_updated,false);
end;
$$;

revoke all on function public.claim_task_attachment_cleanup(uuid,uuid,timestamptz,jsonb,jsonb) from public,anon,authenticated;
revoke all on function public.claim_attachment_cleanup_jobs(integer,integer) from public,anon,authenticated;
revoke all on function public.complete_attachment_cleanup_job(text,text,uuid) from public,anon,authenticated;
revoke all on function public.fail_attachment_cleanup_job(text,text,uuid,text) from public,anon,authenticated;
grant execute on function public.claim_task_attachment_cleanup(uuid,uuid,timestamptz,jsonb,jsonb) to service_role;
grant execute on function public.claim_attachment_cleanup_jobs(integer,integer) to service_role;
grant execute on function public.complete_attachment_cleanup_job(text,text,uuid) to service_role;
grant execute on function public.fail_attachment_cleanup_job(text,text,uuid,text) to service_role;
comment on table public.attachment_cleanup_jobs is 'Service-role-only durable outbox for retrying attachment Storage deletions.';
comment on function public.claim_task_attachment_cleanup(uuid,uuid,timestamptz,jsonb,jsonb) is 'Atomically CAS-updates task attachment metadata and enqueues Storage deletion jobs.';
comment on function public.claim_attachment_cleanup_jobs(integer,integer) is 'Claims due attachment cleanup jobs with a bounded lease using SKIP LOCKED.';
notify pgrst,'reload schema';