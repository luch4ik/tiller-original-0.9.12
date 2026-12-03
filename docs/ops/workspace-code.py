"""Runs inside a dedicated systemd jail, never the Hermes/app service identity."""
import http.server
import json
import os
from pathlib import Path
import signal
import socketserver
import subprocess
import threading
import importlib.util

spec=importlib.util.spec_from_file_location('workspace_jobs',Path(__file__).with_name('workspace-jobs.py'))
jobs_module=importlib.util.module_from_spec(spec);spec.loader.exec_module(jobs_module)

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_POST(self):
        if self.path!='/exec':self.send_error(404);return
        try:
            size=int(self.headers.get('Content-Length','0'))
            if size<1 or size>20000:raise ValueError()
            data=json.loads(self.rfile.read(size));command=data.get('command')
            if data.get('action','run') not in ('run','poll','cancel','acknowledge'):raise ValueError()
            if 'background' in data and not isinstance(data['background'],bool):raise ValueError()
            if data.get('action') in ('poll','cancel','acknowledge') or data.get('background') is True:
                action=data.get('action','run')
                if action=='run':result=self.server.jobs.start(command)
                elif action in ('poll','cancel','acknowledge'):result=getattr(self.server.jobs,action)(data.get('session_id'))
                else:raise ValueError()
                body=json.dumps(result).encode()
                self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
                return
            if not isinstance(command,str) or not command.strip() or len(command)>12000:raise ValueError()
        except Exception:
            body=json.dumps({'error':'Invalid job request or workspace job limit reached'}).encode()
            self.send_response(400);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body);return
        # Broker serializes foreground work; polling stays responsive meanwhile.
        child=subprocess.Popen(['/bin/bash','--noprofile','--norc','-c',command],cwd='/workspace',
            env={'PATH':'/usr/bin:/bin','HOME':'/workspace','LANG':'C.UTF-8','TMPDIR':'/tmp'},
            stdout=subprocess.PIPE,stderr=subprocess.STDOUT,start_new_session=True)
        output=bytearray();limited=False
        def kill():
            try:os.killpg(child.pid,signal.SIGKILL)
            except ProcessLookupError:pass
        timer=threading.Timer(30,kill);timer.start()
        try:
            while True:
                chunk=child.stdout.read(4096)
                if not chunk:break
                output.extend(chunk)
                if len(output)>131072:limited=True;kill();break
            child.wait(timeout=3)
        finally:timer.cancel();kill();child.stdout.close()
        body=json.dumps({'exitCode':child.returncode,'stdout':output[:131072].decode('utf-8',errors='replace'),'stderr':'Output limit reached.' if limited else ''}).encode()
        self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers()
        try:self.wfile.write(body)
        except BrokenPipeError:pass

class Server(socketserver.ThreadingMixIn,socketserver.UnixStreamServer):
    daemon_threads=True

if __name__=='__main__':
    target=Path('/run/code/code.sock');target.unlink(missing_ok=True)
    server=Server(str(target),Handler)
    server.jobs=jobs_module.Jobs('/state/jobs')
    os.chmod(target,0o660)
    server.serve_forever()
