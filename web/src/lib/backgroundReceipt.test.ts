import test from 'node:test';
import assert from 'node:assert/strict';
import {backgroundReceipt} from './backgroundReceipt.js';
test('background receipt recognizes exact legacy states without claiming upstream success',()=>{
 const result=backgroundReceipt('[Background job proc_abc123]\nBackground process finished (exit 0). This confirms process completion, not the success of every upstream job.\n\nOutput:\nSTATUS running');
 assert.equal(result?.title,'Background step finished');assert.match(result!.details,/STATUS running/);
 assert.equal(backgroundReceipt('[Background job proc_abc]\nBackground process failed (exit 2). The command was not restarted.')?.state,'failed');
 assert.equal(backgroundReceipt('[Background job proc_abc]\nTracking was interrupted; completion could not be verified. The command was not restarted.')?.state,'interrupted');
 for(const text of ['ordinary reply','[Background job x]\nBackground process finished (exit 0).','prefix [Background job proc_abc]\nBackground process finished (exit 0).','[Background job proc_abc]\nqueued'])assert.equal(backgroundReceipt(text),null);
});
