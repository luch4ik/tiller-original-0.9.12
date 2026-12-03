"""Durable process receipts inside the existing workspace code jail."""
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import threading
import time
import uuid

class Jobs:
    def __init__(self,directory,workspace='/workspace'):
        self.directory=Path(directory);self.directory.mkdir(parents=True,exist_ok=True)
        self.workspace=workspace;self.lock=threading.RLock();self.running={}
        for file in self.directory.glob('proc_*.json'):
            try:row=json.loads(file.read_text())
            except (ValueError,OSError):continue
            if row['status']=='running':
                row.update(status='interrupted',exitCode=None,stderr='Service restarted; command was not restarted.',completedAt=time.time())
                self.save(row)

    def prune(self):
        # Output is discarded only after its receipt is durably saved in chat.
        rows=[]
        for file in self.directory.glob('proc_*.json'):
            try:row=json.loads(file.read_text())
            except (ValueError,OSError):continue
            if row.get('acknowledged') and row.get('status')!='running':
                rows.append((row.get('completedAt',0),file))
        count=len(list(self.directory.glob('proc_*.json')))
        for completed,file in sorted(rows):
            if count<200 and completed>time.time()-30*86400:continue
            file.unlink(missing_ok=True);count-=1

    def acknowledge(self,job):
        with self.lock:
            row=self.poll(job)
            if row['status'] not in ('running','not_found'):
                row['acknowledged']=True;self.save(row)
            return {'status':row['status']}

    def save(self,row):
        file=self.directory/(row['session_id']+'.json');temporary=file.with_suffix('.tmp')
        temporary.write_text(json.dumps(row));temporary.chmod(0o600);temporary.replace(file)

    def poll(self,job):
        if not isinstance(job,str) or not re.fullmatch(r'proc_[a-f0-9]{32}',job):raise ValueError('Invalid job ID')
        with self.lock:
            try:return json.loads((self.directory/(job+'.json')).read_text())
            except FileNotFoundError:return {'status':'not_found'}

    def start(self,command,timeout=1800):
        if not isinstance(command,str) or not command.strip() or len(command)>12000:raise ValueError('Invalid command')
        with self.lock:
            if len(self.running)>=2:raise ValueError('Two workspace jobs are already running')
            self.prune()
            if len(list(self.directory.glob('proc_*.json')))>=200:raise ValueError('Undelivered job history full; wait for chat delivery')
            job='proc_'+uuid.uuid4().hex
            row={'session_id':job,'status':'running','exitCode':None,'stdout':'','stderr':'','createdAt':time.time()}
            child=subprocess.Popen(['/bin/bash','--noprofile','--norc','-c',command],cwd=self.workspace,
                env={'PATH':'/usr/bin:/bin','HOME':self.workspace,'LANG':'C.UTF-8','TMPDIR':'/tmp'},
                stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
            self.running[job]=child
            try:self.save(row)
            except Exception:self.kill(child);self.running.pop(job,None);raise
            threading.Thread(target=self.collect,args=(row,child,timeout),daemon=True).start()
            return dict(row)

    @staticmethod
    def kill(child):
        try:os.killpg(child.pid,signal.SIGKILL)
        except ProcessLookupError:pass

    def cancel(self,job):
        with self.lock:
            row=self.poll(job);child=self.running.get(job)
            if child:row['cancelRequested']=True;self.save(row);self.kill(child)
            return row

    def collect(self,row,child,timeout):
        output=bytearray();limited=False;timed_out=threading.Event();failure=''
        def deadline():timed_out.set();self.kill(child)
        timer=threading.Timer(timeout,deadline);timer.start()
        try:
            while True:
                chunk=child.stdout.read(4096)
                if not chunk:break
                output.extend(chunk)
                if len(output)>131072:limited=True;self.kill(child);break
            child.wait(timeout=3)
        except Exception:
            failure='Output collection interrupted.'
        finally:
            timer.cancel();self.kill(child);child.stdout.close()
            try:child.wait(timeout=3)
            except subprocess.TimeoutExpired:pass
            with self.lock:
                previous=self.poll(row['session_id'])
                row.update(status='interrupted' if failure else 'exited',exitCode=None if failure else child.returncode,stdout=output[:131072].decode('utf-8',errors='replace'),
                    stderr='Cancelled by user.' if previous.get('cancelRequested') else 'Execution deadline reached.' if timed_out.is_set() else 'Output limit reached.' if limited else failure,completedAt=time.time())
                try:self.save(row)
                finally:self.running.pop(row['session_id'],None)
