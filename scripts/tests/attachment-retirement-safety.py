"""Synthetic SQL proof for attachment retirement, using the exact repository SQL.

Requires an owned managed PostgreSQL container and a new attachment_* database
based on the Supabase postgres template. It never creates/stops containers,
resets a database, contacts production, or invokes a Storage object API.
"""
import argparse
import hashlib
import json
import queue
import re
import subprocess
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATION = ROOT / 'supabase/migrations/20261129130000_attachment_object_retirement_protocol.sql'
OWNER = '11111111-1111-4111-8111-111111111111'
PROJECT = '22222222-2222-4222-8222-222222222222'


def lit(value):
    return "'" + str(value).replace("'", "''") + "'"


def js(value):
    return lit(json.dumps(value, ensure_ascii=True)) + '::jsonb'


class Session:
    def __init__(self, harness, role='authenticated'):
        self.harness = harness
        self.name = 'attachment-safety-' + uuid.uuid4().hex
        self.proc = subprocess.Popen(harness.base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, encoding='utf-8', bufsize=1)
        self.proc.stdin.reconfigure(newline='\n')
        self.lines = []
        self.queue = queue.Queue()

        def read():
            for line in self.proc.stdout:
                value = line.strip()
                self.lines.append(value)
                self.queue.put(value)
            self.queue.put(None)
        threading.Thread(target=read, daemon=True).start()
        if not self.send_wait("SET application_name=" + lit(self.name) + ';' + harness.auth(role)): raise RuntimeError("session authentication failed")
        harness.sessions.append(self)

    def send(self, sql):
        marker = 'DONE_' + uuid.uuid4().hex
        self.proc.stdin.write(sql + ';SELECT ' + lit(marker) + ';\n')
        self.proc.stdin.flush()
        return marker

    def wait(self, marker, timeout=16):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                line = self.queue.get(timeout=max(.01, deadline-time.monotonic()))
            except queue.Empty:
                break
            if line == marker:
                return True
            if line is None:
                self.proc.wait(timeout=2)
                return False
        raise RuntimeError('session did not finish its bounded statement: ' + self.name)

    def send_wait(self, sql):
        return self.wait(self.send(sql))

    def close(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            self.proc.wait(timeout=5)
        return {'exitCode':self.proc.returncode, 'stderr':self.proc.stderr.read(),
                'values':[line for line in self.lines if not line.startswith('DONE_')]}


class Harness:
    def __init__(self, container, database):
        if not re.fullmatch(r'attachment_[a-z0-9_]+', database):
            raise ValueError('a dedicated attachment_* database is required')
        inspected = subprocess.run(['docker','inspect','--format','{{json .Config.Labels}}',container],
                                   capture_output=True,text=True,timeout=15,check=True)
        labels = json.loads(inspected.stdout)
        if labels.get('codex.postgres-sandbox.managed') != 'true':
            raise ValueError('container must be the managed local PostgreSQL sandbox')
        self.base=['docker','exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1',
                   '-h','/tmp','-U','postgres','-d',database]
        self.sessions=[]

    def run(self, sql, ok=True):
        result=subprocess.run(self.base,input=sql.encode('utf-8'),capture_output=True,timeout=35)
        result.stdout=result.stdout.decode('utf-8')
        result.stderr=result.stderr.decode('utf-8')
        if ok and result.returncode:
            raise RuntimeError(result.stderr)
        return result

    def json(self, sql):
        return json.loads(self.run(sql).stdout.strip().splitlines()[-1])

    def auth(self, role='authenticated'):
        return ("SET request.jwt.claim.sub="+lit(OWNER)+";SET request.jwt.claim.role="+lit(role)+
                ';SET ROLE '+role+";SET statement_timeout='12s';")

    def create(self, task_id=None, attachments=None):
        task_id=task_id or str(uuid.uuid4())
        aid=str(uuid.uuid4())
        meta=[{'id':aid,'name':'report.txt','storageGeneration':str(uuid.uuid4())}]
        path=OWNER+'/'+PROJECT+'/'+task_id+'/'+aid+'--'+meta[0]['storageGeneration']+'.txt'
        self.run('INSERT INTO public.tasks(id,project_id,attachments) VALUES('+lit(task_id)+','+
                 lit(PROJECT)+','+js(attachments if attachments is not None else [])+');')
        return {'id':task_id,'meta':meta,'path':path}

    def update(self, task, meta=None):
        return 'UPDATE public.tasks SET attachments='+js(task['meta'] if meta is None else meta)+' WHERE id='+lit(task['id'])

    def retire(self, tasks):
        intents=[{'object_path':t['path'],'operation_id':str(uuid.uuid4())} for t in tasks]
        return 'SELECT public.retire_attachment_objects('+lit(OWNER)+','+js(intents)+",'synthetic-safety-test')"

    def unsafe(self, tasks):
        paths=[t['path'] for t in tasks]
        return self.json("SELECT jsonb_build_object('active',count(*) FILTER (WHERE cardinality(public.attachment_object_paths("+lit(OWNER)+",t.project_id,t.id,t.attachments,true))>0),"
                         "'retired',count(*) FILTER (WHERE EXISTS(SELECT 1 FROM public.attachment_object_retirements r WHERE r.object_path IN ("+
                         ','.join(lit(p) for p in paths)+"))), 'unsafe',count(*) FILTER (WHERE EXISTS(SELECT 1 FROM public.attachment_object_retirements r "
                         'WHERE r.object_path=ANY(public.attachment_object_paths('+lit(OWNER)+",t.project_id,t.id,t.attachments,true))))) "
                         'FROM public.tasks t WHERE t.id IN ('+','.join(lit(t['id']) for t in tasks)+');')

    def wait_advisory(self, session):
        deadline=time.monotonic()+6
        while time.monotonic()<deadline:
            state=self.run("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name="+lit(session.name)+" AND wait_event='advisory');").stdout.strip()
            if state=='t':
                return True
            if session.proc.poll() is not None:
                return False
            time.sleep(.04)
        raise RuntimeError('no exact advisory wait observed for '+session.name)

    def cleanup(self):
        for s in self.sessions:
            if s.proc.poll() is None:
                s.proc.stdin.close()
                try:s.proc.wait(timeout=2)
                except subprocess.TimeoutExpired:s.proc.kill()


def setup(h):
    h.run("CREATE TABLE public.projects(id uuid PRIMARY KEY,owner_id uuid NOT NULL);"
          "CREATE TABLE public.tasks(id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES public.projects(id),attachments jsonb,updated_at timestamptz DEFAULT now());"
          "ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;"
          "CREATE POLICY fixture_projects_owner ON public.projects FOR ALL TO authenticated USING(owner_id=auth.uid()) WITH CHECK(owner_id=auth.uid());"
          "CREATE POLICY fixture_tasks_owner ON public.tasks FOR ALL TO authenticated USING(EXISTS(SELECT 1 FROM public.projects p WHERE p.id=project_id AND p.owner_id=auth.uid())) "
          "WITH CHECK(EXISTS(SELECT 1 FROM public.projects p WHERE p.id=project_id AND p.owner_id=auth.uid()));"
          "GRANT SELECT,INSERT,UPDATE,DELETE ON public.projects,public.tasks TO authenticated;"
          'INSERT INTO public.projects VALUES('+lit(PROJECT)+','+lit(OWNER)+');')
    h.run((ROOT/'supabase/migrations/20260715005823_attachment_cleanup_cloud_outbox.sql').read_text(encoding='utf-8'))
    h.run('CREATE TYPE public.purge_result AS (purged_count integer,attachment_paths text[]);')
    h.run((ROOT/'supabase/migrations/20261128185509_attachment_storage_generation_paths_20261129.sql').read_text(encoding='utf-8'))
    h.run((ROOT/'supabase/migrations/20261128210231_attachment_purge_extension_regex_fix_20261129.sql').read_text(encoding='utf-8'))


def fingerprint(h):
    return h.json("SELECT jsonb_build_object('purge',md5(pg_get_functiondef('public.purge_tasks_v3(uuid,uuid[])'::regprocedure)),"
                  "'ledger',to_regclass('public.attachment_object_retirements') IS NOT NULL,"
                  "'triggers',(SELECT count(*) FROM pg_trigger WHERE tgname IN ('guard_retired_task_attachment_paths','retire_attachment_cleanup_job_path')),"
                  "'policies',(SELECT count(*) FROM pg_policies WHERE schemaname='storage' AND policyname LIKE 'attachment_objects_%'));")


def snapshot_cases(h):
    results=[]
    t=h.create()
    a=Session(h)
    a.send_wait('BEGIN ISOLATION LEVEL REPEATABLE READ;SELECT count(*) FROM public.tasks')
    retired=h.json(h.auth()+h.retire([t]))
    done=a.send_wait(h.update(t)+';COMMIT')
    outcome=a.close()
    state=h.unsafe([t])
    results.append({'name':'repeatable-read-metadata-old-snapshot','initialRetirement':retired['status'], 'operationCompleted':done,
                    'state':state,'result':outcome,'pass':not done and 'READ COMMITTED' in outcome['stderr'] and state['unsafe']==0})
    t=h.create()
    a=Session(h)
    a.send_wait('BEGIN ISOLATION LEVEL REPEATABLE READ;SELECT count(*) FROM public.tasks')
    h.run(h.auth()+h.update(t))
    done=a.send_wait(h.retire([t])+';COMMIT')
    outcome=a.close()
    state=h.unsafe([t])
    results.append({'name':'repeatable-read-retirement-old-snapshot','operationCompleted':done,'state':state,'result':outcome,
                    'pass':not done and 'READ COMMITTED' in outcome['stderr'] and state['unsafe']==0})
    t=h.create()
    a=Session(h)
    a.send_wait('BEGIN ISOLATION LEVEL REPEATABLE READ;SELECT count(*) FROM public.tasks')
    h.run(h.auth()+h.retire([t]))
    done=a.send_wait("SELECT public.attachment_object_upload_allowed('attachments',"+lit(t['path'])+');COMMIT')
    outcome=a.close()
    results.append({'name':'repeatable-read-storage-upload-old-snapshot','operationCompleted':done,'result':outcome,
                    'pass':not done and 'READ COMMITTED' in outcome['stderr']})
    for iso in ('READ UNCOMMITTED','SERIALIZABLE'):
        t=h.create()
        r=h.run(h.auth()+'BEGIN ISOLATION LEVEL '+iso+';'+h.retire([t])+';COMMIT;',ok=False)
        results.append({'name':iso.lower().replace(' ','-')+'-retirement-rejected','exitCode':r.returncode,
                        'pass':r.returncode!=0 and 'READ COMMITTED' in r.stderr})
    return results


def sanitizer_cases(h):
    fixtures=json.loads(subprocess.run(['node',str(ROOT/'scripts/tests/attachment-retirement-safety-fixtures.mjs')],
                                       capture_output=True,text=True,encoding='utf-8',timeout=20,check=True).stdout)
    i=fixtures['identity'];out=[]
    for f in fixtures['fixtures']:
        sql='SELECT to_jsonb(public.attachment_object_paths('+','.join(lit(i[k]) for k in ('userId','projectId','taskId'))+','+js([{'id':i['attachmentId'],'name':f['name']}])+',false));'
        result=h.run(sql,ok=False)
        actual=None
        if result.returncode==0:actual=json.loads(result.stdout.strip())
        passed=(result.returncode!=0 if f.get('rejected') else actual==[f['path']])
        out.append({'name':f['label'],'pass':passed,'sqlRejected':result.returncode!=0,'jsRejected':f.get('rejected',False),'actual':actual,'expected':None if f.get('rejected') else [f['path']]})
    return {'sourceSha256':fixtures['sourceSha256'],'trimCodePoints':fixtures['trimCodePoints'],'cases':out,'pass':all(x['pass'] for x in out)}


def ordinary_cases(h):
    out=[]
    t=h.create();a=Session(h);a.send_wait('BEGIN;'+h.retire([t]))
    b=Session(h);marker=b.send(h.update(t)+';COMMIT')
    observed=h.wait_advisory(b);a.send_wait('COMMIT');a.close();done=b.wait(marker);r=b.close()
    out.append({'name':'retirement-before-direct-metadata','observedAdvisoryWait':observed,'pass':observed and not done and 'path is retired' in r['stderr'] and h.unsafe([t])['unsafe']==0})
    t=h.create();a=Session(h);a.send_wait('BEGIN;'+h.update(t))
    b=Session(h);marker=b.send(h.retire([t]));observed=h.wait_advisory(b);a.send_wait('COMMIT');a.close();done=b.wait(marker);r=b.close()
    last=next((json.loads(s) for s in reversed(r['values']) if s.startswith('{')),None)
    out.append({'name':'direct-metadata-before-retirement','observedAdvisoryWait':observed,'pass':observed and done and last['status']=='referenced' and h.unsafe([t])['unsafe']==0})
    t=h.create();r=h.run(h.auth()+'BEGIN;'+h.retire([t])+';ROLLBACK;'+h.update(t))
    out.append({'name':'retirement-rollback-keeps-path-usable','pass':r.returncode==0 and h.unsafe([t])['unsafe']==0})
    return out


def cycle_case(h, kind):
    # A test-only AFTER UPDATE barrier stops the actual multirow transaction/claim after
    # the y row has taken its ordinary row and protocol path locks.
    small='10000000-'+str(uuid.uuid4())[9:];large='f0000000-'+str(uuid.uuid4())[9:]
    y=h.create(large);x=h.create(small)
    for t,prefix in ((x,'10000000-'),(y,'f0000000-')):
        t['meta'][0]['id']=prefix+str(uuid.uuid4())[9:]
        t['path']=OWNER+'/'+PROJECT+'/'+t['id']+'/'+t['meta'][0]['id']+'--'+t['meta'][0]['storageGeneration']+'.txt'
    gate=Session(h,'service_role');gate.send_wait('BEGIN;SELECT pg_advisory_xact_lock(987610239::bigint)')
    h.run("CREATE OR REPLACE FUNCTION public.fixture_attachment_pause() RETURNS trigger LANGUAGE plpgsql AS $b$ BEGIN IF NEW.id="+lit(y['id'])+"::uuid THEN PERFORM pg_advisory_xact_lock(987610239::bigint); END IF; RETURN NEW; END; $b$;"
          "CREATE TRIGGER zzz_fixture_attachment_pause AFTER UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.fixture_attachment_pause();")
    a=Session(h,'service_role' if kind=='cleanup-claim' else 'authenticated')
    if kind=='cleanup-claim':
        # Seed x as expired metadata; the real claim keeps y and creates the x job.
        deleted={**x['meta'][0],'deletedAt':'2026-01-01T00:00:00Z'}
        # Both paths must share a task for a real cleanup claim.
        x['path']=OWNER+'/'+PROJECT+'/'+y['id']+'/'+x['path'].rsplit('/',1)[1]
        h.run('DROP TRIGGER zzz_fixture_attachment_pause ON public.tasks;'+h.update(y,[deleted])+";CREATE TRIGGER zzz_fixture_attachment_pause AFTER UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.fixture_attachment_pause();")
        x['id']=y['id']
        baseline=h.run('SELECT updated_at FROM public.tasks WHERE id='+lit(y['id'])).stdout.strip()
        job={'bucket':'attachments','object_path':x['path'],'owner_id':OWNER,'project_id':PROJECT,'task_id':y['id']}
        sql_a='SELECT public.claim_task_attachment_cleanup('+lit(y['id'])+','+lit(PROJECT)+','+lit(baseline)+','+js(y['meta'])+','+js([job])+')'
    elif kind=='multirow-upsert-vs-retirement':
        sql_a='INSERT INTO public.tasks(id,project_id,attachments) VALUES ('+lit(y['id'])+','+lit(PROJECT)+','+js(y['meta'])+'),('+lit(x['id'])+','+lit(PROJECT)+','+js(x['meta'])+') ON CONFLICT(id) DO UPDATE SET attachments=EXCLUDED.attachments'
    else:
        sql_a=h.update(y)+';'+h.update(x)
    h.run('CREATE TABLE IF NOT EXISTS public.fixture_attempt_effects(id text PRIMARY KEY);GRANT INSERT,SELECT ON public.fixture_attempt_effects TO authenticated,service_role;')
    attempt_a='A-'+uuid.uuid4().hex;attempt_b='B-'+uuid.uuid4().hex
    marker_a=a.send('BEGIN;INSERT INTO public.fixture_attempt_effects VALUES('+lit(attempt_a)+');'+sql_a+';COMMIT')
    paused=h.wait_advisory(a)
    b=Session(h)
    if kind=='reverse-batch-direct':
        sql_b='INSERT INTO public.tasks(id,project_id,attachments) VALUES ('+lit(x['id'])+','+lit(PROJECT)+','+js(x['meta'])+'),('+lit(y['id'])+','+lit(PROJECT)+','+js(y['meta'])+') ON CONFLICT(id) DO UPDATE SET attachments=EXCLUDED.attachments'
    else:sql_b=h.retire([x,y])
    marker_b=b.send('BEGIN;INSERT INTO public.fixture_attempt_effects VALUES('+lit(attempt_b)+');'+sql_b+';COMMIT')
    # For reverse DML the wait is a row transaction lock; for retirement it is path advisory.
    deadline=time.monotonic()+5;waiting=False
    while time.monotonic()<deadline:
        waiting=h.run("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name="+lit(b.name)+" AND wait_event_type='Lock');").stdout.strip()=='t'
        if waiting:break
        time.sleep(.04)
    if not waiting:raise RuntimeError(kind+': second writer never reached a lock wait')
    locks=h.json("SELECT coalesce(jsonb_agg(jsonb_build_object('app',a.application_name,'wait',a.wait_event,'type',l.locktype,'granted',l.granted,'classid',l.classid,'objid',l.objid)), '[]'::jsonb) FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid WHERE a.application_name IN ("+lit(a.name)+','+lit(b.name)+") AND l.locktype IN ('advisory','transactionid');")
    gate.send_wait('ROLLBACK');gate.close()
    done_a=a.wait(marker_a);done_b=b.wait(marker_b);result_a=a.close();result_b=b.close()
    h.run('DROP TRIGGER zzz_fixture_attachment_pause ON public.tasks;DROP FUNCTION public.fixture_attachment_pause();')
    state=h.unsafe([x,y])
    deadlock=any('deadlock detected' in r['stderr'] for r in (result_a,result_b))
    jobs=h.json('SELECT count(*) FROM public.attachment_cleanup_jobs WHERE task_id IN ('+lit(x['id'])+','+lit(y['id'])+');')
    # Whichever transaction PostgreSQL aborts must leave no active retired path.
    effects=h.json("SELECT jsonb_build_object('a',EXISTS(SELECT 1 FROM public.fixture_attempt_effects WHERE id="+lit(attempt_a)+"),'b',EXISTS(SELECT 1 FROM public.fixture_attempt_effects WHERE id="+lit(attempt_b)+"));")
    last_b=next((json.loads(value) for value in reversed(result_b['values']) if value.startswith('{')),None)
    serialization=kind=='multirow-upsert-vs-retirement' and done_a and done_b and last_b and last_b.get('status')=='referenced'
    atomic_effects=effects=={'a':done_a,'b':done_b}
    check=paused and waiting and (serialization or (deadlock and done_a!=done_b)) and state['unsafe']==0 and atomic_effects
    check=check and state['active']==((1 if kind=='cleanup-claim' else 2) if done_a else 0)
    if kind=='cleanup-claim' and not done_a:check=check and jobs==0
    # Clear live references as a new successful transaction, then retry retirement.
    h.run(h.auth()+h.update(y,[])+(';'+h.update(x,[]) if x['id']!=y['id'] else ''))
    retry=h.json(h.auth()+h.retire([x,y]))
    return {'name':kind,'firstWriterPaused':paused,'secondWriterLockWait':waiting,'deadlockObserved':deadlock,
            'aCommitted':done_a,'bCommitted':done_b,'transactionSideEffects':effects,'resolution':'serialized-referenced' if serialization else 'deadlock-whole-transaction-rollback','a':result_a,'b':result_b,'state':state,'jobCount':jobs,'locksAtBarrier':locks,
            'retryStatus':retry['status'],'pass':check and retry['status']=='retired'}


def job_conflict_case(h):
    t=h.create()
    job={'bucket':'attachments','object_path':t['path'],'owner_id':OWNER,'project_id':PROJECT,'task_id':t['id']}
    insert=('INSERT INTO public.attachment_cleanup_jobs(bucket,object_path,owner_id,project_id,task_id) VALUES('+','.join(lit(job[k]) for k in ('bucket','object_path','owner_id','project_id','task_id'))+') ON CONFLICT(bucket,object_path) DO NOTHING')
    h.run(h.auth('service_role')+insert)
    a=Session(h,'service_role');a.send_wait('BEGIN;'+insert)
    b=Session(h);marker=b.send(h.update(t));observed=h.wait_advisory(b)
    a.send_wait('COMMIT');a.close();done=b.wait(marker);r=b.close()
    state=h.unsafe([t])
    return {'name':'existing-job-on-conflict-still-runs-retirement-trigger','observedAdvisoryWait':observed,'restoreSucceeded':done,
            'state':state,'pass':observed and not done and 'path is retired' in r['stderr'] and state['unsafe']==0}


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--container',required=True);parser.add_argument('--database',required=True)
    parser.add_argument('--initialize',action='store_true');parser.add_argument('--red-only',action='store_true')
    parser.add_argument('--migration',type=Path,default=MIGRATION);parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args();h=Harness(args.container,args.database)
    report={'database':args.database,'migrationSha256':hashlib.sha256(args.migration.read_bytes()).hexdigest(),'syntheticOnly':True}
    try:
        if args.initialize:setup(h)
        migration=args.migration.read_text(encoding='utf-8');before=fingerprint(h)
        if not before['ledger']:
            rollback_sql='BEGIN;\n'+migration+'\nROLLBACK;\n'
            artifact=args.output.parent/'rollback-final.sql';artifact.parent.mkdir(parents=True,exist_ok=True);artifact.write_bytes(rollback_sql.encode('utf-8'))
            h.run(rollback_sql);report['rollbackExactSource']=migration in artifact.read_text(encoding='utf-8')
            report['rollbackRestoredFingerprint']=fingerprint(h)==before
        h.run(migration)
        report['sanitizer']=sanitizer_cases(h);report['isolation']=snapshot_cases(h)
        checks=[report['sanitizer']['pass']]+[c['pass'] for c in report['isolation']]
        if not args.red_only:
            report['ordinary']=ordinary_cases(h)
            report['concurrency']=[cycle_case(h,k) for k in ('multirow-direct-transaction-vs-retirement','multirow-upsert-vs-retirement','reverse-batch-direct','cleanup-claim')]
            report['jobConflict']=job_conflict_case(h)
            checks += [c['pass'] for c in report['ordinary']+report['concurrency']]+[report['jobConflict']['pass']]
            if 'rollbackRestoredFingerprint' in report:checks.append(report['rollbackRestoredFingerprint'])
        report['checksPassed']=sum(checks);report['checksTotal']=len(checks);report['verdict']='GREEN' if all(checks) else 'RED'
        args.output.parent.mkdir(parents=True,exist_ok=True);args.output.write_bytes(json.dumps(report,ensure_ascii=True,indent=2).encode('utf-8'))
        print(json.dumps({'verdict':report['verdict'],'checksPassed':sum(checks),'checksTotal':len(checks),'sanitizerFailures':[c['name'] for c in report['sanitizer']['cases'] if not c['pass']], 'output':str(args.output)}))
        if not all(checks):raise SystemExit(1)
    except BaseException as error:
        report['error']=str(error)
        args.output.parent.mkdir(parents=True,exist_ok=True)
        args.output.write_bytes(json.dumps(report,ensure_ascii=True,indent=2).encode('utf-8'))
        raise
    finally:h.cleanup()


if __name__=='__main__':main()