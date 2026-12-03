import importlib.util
from pathlib import Path
import tempfile
import time
import unittest

spec=importlib.util.spec_from_file_location('jobs',Path(__file__).resolve().parents[1]/'docs/ops/workspace-jobs.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Tests(unittest.TestCase):
    def wait(self,jobs,id):
        until=time.monotonic()+5
        while time.monotonic()<until:
            row=jobs.poll(id)
            if row['status']!='running':return row
            time.sleep(.02)
        self.fail('Job did not settle')
    def test_background_persistence_failure_cancel_and_isolation(self):
        with tempfile.TemporaryDirectory() as root:
            jobs=m.Jobs(Path(root)/'jobs',root)
            job=jobs.start('sleep .1; printf JOB_OK')
            self.assertEqual(job['status'],'running')
            row=self.wait(jobs,job['session_id']);self.assertEqual(row['stdout'],'JOB_OK');self.assertEqual(row['exitCode'],0)
            reopened=m.Jobs(Path(root)/'jobs',root)
            self.assertEqual(reopened.poll(job['session_id'])['stdout'],'JOB_OK')
            self.assertEqual(m.Jobs(Path(root)/'other',root).poll(job['session_id']),{'status':'not_found'})
            with self.assertRaises(ValueError):jobs.poll('../../secret')
            failed=jobs.start('exit 7');self.assertEqual(self.wait(jobs,failed['session_id'])['exitCode'],7)
            cancelled=jobs.start('sleep 10');jobs.cancel(cancelled['session_id'])
            self.assertEqual(self.wait(jobs,cancelled['session_id'])['stderr'],'Cancelled by user.')
            expired=jobs.start('sleep 10',.1);self.assertEqual(self.wait(jobs,expired['session_id'])['stderr'],'Execution deadline reached.')
    def test_interrupted_receipt_never_reruns_and_limits(self):
        with tempfile.TemporaryDirectory() as root:
            jobs=m.Jobs(Path(root)/'jobs',root)
            jobs.save({'session_id':'proc_'+'a'*32,'status':'running','stdout':''})
            recovered=m.Jobs(Path(root)/'jobs',root)
            self.assertEqual(recovered.poll('proc_'+'a'*32)['status'],'interrupted')
            jobs.running={'a':None,'b':None}
            with self.assertRaises(ValueError):jobs.start('true')
    def test_pruning_preserves_undelivered_results(self):
        with tempfile.TemporaryDirectory() as root:
            jobs=m.Jobs(Path(root)/'jobs',root)
            job=jobs.start('printf saved');row=self.wait(jobs,job['session_id'])
            row['completedAt']=1;jobs.save(row);jobs.prune()
            self.assertEqual(jobs.poll(job['session_id'])['stdout'],'saved')
            jobs.acknowledge(job['session_id']);jobs.prune()
            self.assertEqual(jobs.poll(job['session_id']),{'status':'not_found'})
if __name__=='__main__':unittest.main()
