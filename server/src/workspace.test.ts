import test from 'node:test';
import assert from 'node:assert/strict';
import {workspaceIdentity} from './workspace.js';
import {isolatedEndpoint,isolatedRpc} from './isolation.js';
test('workspace identity never grants administrator privileges through its name',()=>{
  const w=workspaceIdentity({TILLER_ISOLATED_CHAT:'1',TILLER_WORKSPACE_ID:'owner',TILLER_WORKSPACE_NAME:'My space'});
  assert.equal(w.role,'member');assert.equal(w.product,'Tiller');assert.equal(w.dataScope,'workspace');
  assert.equal(workspaceIdentity({TILLER_WORKSPACE_ID:'../other'}).id,'personal');
});
test('workspace-local preferences are available without exposing owner services',()=>{
  assert.equal(isolatedEndpoint('GET','/api/workspace'),true);
  assert.equal(isolatedEndpoint('POST','/api/hermes/default'),true);
  assert.equal(isolatedRpc('thread/name/set',{threadId:'hermes-mine'}),true);
  assert.equal(isolatedRpc('thread/name/set',{threadId:'terminal-other'}),false);
  assert.equal(isolatedEndpoint('POST','/api/home/gate/open'),false);
  assert.equal(isolatedEndpoint('GET','/api/fs/list'),false);
});
