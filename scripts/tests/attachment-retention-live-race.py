"""Synthetic two-session retention/restore race against the exact fresh-init + retirement SQL.

Requires a running task-managed Supabase PostgreSQL sandbox initialized from the candidate.
Uses fixed synthetic IDs only; it never contacts production.
"""
import argparse
import hashlib
import json
import queue
import subprocess
import threading
import time
import uuid
from pathlib import Path

OWNER = '11111111-1111-4111-8111-111111111111'
PROJECT = '22222222-2222-4222-8222-222222222222'
RESTORE_TASK = '33333333-3333-4333-8333-333333333333'
CLEAN_TASK = '44444444-4444-4444-8444-444444444444'
GENERATION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
ROOT = Path(__file__).resolve().parents[2]

def lit(value): return "'" + str(value).replace("'", "''") + "'"
def json_lit(value): return lit(json.dumps(value, separators=(',', ':'))) + '::jsonb'

class Session:
    def __init__(self, base, label):
        self.name = 'retention-race-' + label + '-' + uuid.uuid4().hex[:10]
        self.proc = subprocess.Popen(base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, encoding='utf-8', bufsize=1)
        self.proc.stdin.reconfigure(newline='\n')
        self.lines = []
        self.events = queue.Queue()
        def reader():
            for line in self.proc.stdout:
                value = line.strip()
                self.lines.append(value)
                self.events.put(value)
            self.events.put(None)
        threading.Thread(target=reader, daemon=True).start()
        if not self.send_wait('SET application_name=' + lit(self.name) + "; SET statement_timeout='12s'"):
            raise RuntimeError('could not initialize psql session')
    def send(self, sql):
        marker = 'DONE_' + uuid.uuid4().hex
        self.proc.stdin.write(sql + ';SELECT ' + lit(marker) + ';\n')
        self.proc.stdin.flush()
        return marker
    def wait(self, marker, timeout=18):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try: value = self.events.get(timeout=max(.01, deadline-time.monotonic()))
            except queue.Empty: break
            if value == marker: return True
            if value is None: return False
        raise RuntimeError('psql session did not reach statement barrier: ' + self.name)
    def send_wait(self, sql, timeout=18): return self.wait(self.send(sql), timeout)
    def close(self):
        if self.proc.poll() is None:
            self.proc.stdin.close()
            self.proc.wait(timeout=8)
        return {'exitCode': self.proc.returncode, 'stderr': self.proc.stderr.read(),
                'values': [x for x in self.lines if not x.startswith('DONE_')]}

class Harness:
    def __init__(self, container, database):
        inspected = subprocess.run(['docker','inspect','--format','{{json .Config.Labels}}',container],
                                   check=True,capture_output=True,text=True,timeout=15)
        labels = json.loads(inspected.stdout)
        if labels.get('codex.postgres-sandbox.managed') != 'true':
            raise ValueError('container is not the managed synthetic PostgreSQL sandbox')
        self.base=['docker','exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1',
                   '-h','/tmp','-U','postgres','-d',database]
        self.sessions=[]
    def run(self, sql, ok=True, timeout=25):
        result=subprocess.run(self.base,input=sql.encode(),capture_output=True,timeout=timeout)
        result.stdout=result.stdout.decode(); result.stderr=result.stderr.decode()
        if ok and result.returncode: raise RuntimeError(result.stderr)
        return result
    def scalar(self, sql): return self.run(sql).stdout.strip().splitlines()[-1]
    def session(self, label):
        item=Session(self.base,label); self.sessions.append(item); return item
    def wait_lock(self, name):
        deadline=time.monotonic()+8
        while time.monotonic()<deadline:
            found=self.scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name="+lit(name)+" AND wait_event_type='Lock')")
            if found=='t': return True
            time.sleep(.04)
        return False
    def cleanup(self):
        for item in self.sessions:
            if item.proc.poll() is None:
                try: item.send_wait('ROLLBACK', timeout=2)
                except Exception: pass
                try: item.proc.stdin.close(); item.proc.wait(timeout=3)
                except Exception: item.proc.kill()

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--container',required=True); parser.add_argument('--database',default='sandbox')
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args(); h=Harness(args.container,args.database)
    restore_path=f'{OWNER}/{PROJECT}/{RESTORE_TASK}/restore--{GENERATION}.txt'
    clean_path=f'{OWNER}/{PROJECT}/{CLEAN_TASK}/cleanup_legacy.txt'
    report={'database':args.database,'syntheticOnly':True,
            'freshInitSha256':hashlib.sha256((ROOT/'scripts/init-supabase.sql').read_bytes()).hexdigest(),
            'retirementMigrationSha256':hashlib.sha256((ROOT/'supabase/migrations/20261129130000_attachment_object_retirement_protocol.sql').read_bytes()).hexdigest()}
    try:
        h.run("INSERT INTO auth.users(id,aud,role,email,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) VALUES ("+
              ','.join([lit(OWNER),"'authenticated'","'authenticated'",lit('retention-race@example.invalid'),"'{}'::jsonb","'{}'::jsonb",'now()','now()'])+
              "); INSERT INTO public.projects(id,owner_id,title) VALUES ("+lit(PROJECT)+','+lit(OWNER)+",'retention race');")
        restore_meta=[{'id':'restore','name':'report.txt','storageGeneration':GENERATION}]
        clean_meta=[{'id':'cleanup_legacy','name':'report.txt'}]
        h.run("INSERT INTO public.tasks(id,project_id,title,content,attachments,deleted_at) VALUES ("+
              ','.join([lit(RESTORE_TASK),lit(PROJECT),lit('restore winner'),lit('synthetic body'),json_lit(restore_meta),"now()-interval '31 days'"])+');')

        # Restore wins the task row lock; the bounded cleanup scan must skip this row.
        restore=h.session('restore-first')
        restore.send_wait('BEGIN; SELECT id FROM public.tasks WHERE id='+lit(RESTORE_TASK)+' FOR UPDATE')
        cleaned=int(h.scalar('SELECT public.cleanup_old_deleted_tasks()'))
        restore.send_wait('UPDATE public.tasks SET deleted_at=NULL WHERE id='+lit(RESTORE_TASK)+'; COMMIT')
        restore_out=restore.close()
        state=json.loads(h.scalar("SELECT jsonb_build_object('task',count(*),'restored',count(*) FILTER(WHERE deleted_at IS NULL),'attachments',count(*) FILTER(WHERE jsonb_array_length(attachments)>0),'jobs',(SELECT count(*) FROM public.attachment_cleanup_jobs WHERE task_id="+lit(RESTORE_TASK)+"),'retirements',(SELECT count(*) FROM public.attachment_object_retirements WHERE task_id="+lit(RESTORE_TASK)+")) FROM public.tasks WHERE id="+lit(RESTORE_TASK)))
        report['restoreWins']={'cleanupCount':cleaned,'state':state,'session':restore_out,
          'pass':cleaned==0 and state=={'task':1,'restored':1,'attachments':1,'jobs':0,'retirements':0} and restore_out['exitCode']==0}
        h.run("INSERT INTO public.tasks(id,project_id,title,content,attachments,deleted_at) VALUES ("+
              ','.join([lit(CLEAN_TASK),lit(PROJECT),lit('cleanup winner'),lit('synthetic body'),json_lit(clean_meta),"now()-interval '31 days'"])+');')

        # Cleanup wins, retaining its transaction locks until the concurrent restore is waiting.
        cleaner=h.session('cleanup-first')
        cleaner.send_wait('BEGIN; SELECT public.cleanup_old_deleted_tasks()')
        reported=[v for v in cleaner.lines if v.isdigit()]
        cleanup_count=int(reported[-1]) if reported else None
        restorer=h.session('restore-after-cleanup')
        update_marker=restorer.send('UPDATE public.tasks SET deleted_at=NULL WHERE id='+lit(CLEAN_TASK)+' RETURNING id')
        lock_wait=h.wait_lock(restorer.name)
        cleaner.send_wait('COMMIT')
        restorer_done=restorer.wait(update_marker)
        restorer_out=restorer.close(); cleaner_out=cleaner.close()
        durable=json.loads(h.scalar("SELECT jsonb_build_object('task',(SELECT count(*) FROM public.tasks WHERE id="+lit(CLEAN_TASK)+"),'jobs',(SELECT count(*) FROM public.attachment_cleanup_jobs WHERE task_id="+lit(CLEAN_TASK)+" AND object_path="+lit(clean_path)+"),'retirements',(SELECT count(*) FROM public.attachment_object_retirements WHERE task_id="+lit(CLEAN_TASK)+" AND object_path="+lit(clean_path)+"),'retirementOperation',(SELECT operation_id FROM public.attachment_object_retirements WHERE task_id="+lit(CLEAN_TASK)+" AND object_path="+lit(clean_path)+"))"))
        expected_op='cloud-cleanup:'+hashlib.md5(('attachments:'+clean_path).encode()).hexdigest()
        report['cleanupWins']={'cleanupCount':cleanup_count,'restoreBlockedOnTaskLock':lock_wait,
          'restoreCompletedAfterCommit':restorer_done,'durableState':durable,'cleaner':cleaner_out,'restorer':restorer_out,
          'pass':cleanup_count==1 and lock_wait and restorer_done and restorer_out['exitCode']==0 and
          durable=={'task':0,'jobs':1,'retirements':1,'retirementOperation':expected_op}}
        report['checksPassed']=sum([report['restoreWins']['pass'],report['cleanupWins']['pass']])
        report['checksTotal']=2; report['verdict']='GREEN' if report['checksPassed']==2 else 'RED'
        args.output.parent.mkdir(parents=True,exist_ok=True); args.output.write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
        print(json.dumps({'verdict':report['verdict'],'checksPassed':report['checksPassed'],'checksTotal':2,
          'restoreWins':report['restoreWins']['pass'],'cleanupWins':report['cleanupWins']['pass'],'output':str(args.output)}))
        if report['verdict']!='GREEN': raise SystemExit(1)
    except BaseException as e:
        report['error']=str(e); args.output.parent.mkdir(parents=True,exist_ok=True)
        args.output.write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8'); raise
    finally: h.cleanup()

if __name__=='__main__': main()
