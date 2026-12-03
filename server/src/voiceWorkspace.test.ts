import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {workspaceVoice} from './voiceWorkspace.js';
test('voice binds existing threads only after checking workspace membership',async()=>{
  const engine:any={owns:(id:string)=>id.startsWith('hermes-'),hasThread:async(id:string)=>id==='hermes-mine',startThread:async()=>({id:'hermes-new'})};
  const bridge=workspaceVoice(engine);
  assert.equal(await bridge.bind(null),'hermes-new');
  assert.equal(await bridge.bind('hermes-mine'),'hermes-mine');
  await assert.rejects(bridge.bind('hermes-other'),/not in this workspace/);
  await assert.rejects(bridge.bind('terminal-owner'));
});
test('voice uses the same Hermes thread and cleans listeners on success and failure',async()=>{
  const engine:any=new EventEmitter();engine.isRunning=()=>false;
  const bridge=workspaceVoice(engine);
  engine.startTurn=async(id:string,text:string)=>{
    assert.equal(id,'hermes-mine');assert.equal(text,'Remember the blue bicycle');
    engine.emit('notification',{method:'item/completed',params:{threadId:id,item:{type:'agentMessage',text:'Saved in this workspace.'}}});
    engine.emit('notification',{method:'turn/completed',params:{threadId:id,turn:{status:'completed'}}});
  };
  assert.equal(await bridge.turn('hermes-mine','Remember the blue bicycle'),'Saved in this workspace.');
  assert.equal(engine.listenerCount('notification'),0);
  engine.startTurn=async()=>{throw Error('offline');};
  await assert.rejects(bridge.turn('hermes-mine','test'),/offline/);
  assert.equal(engine.listenerCount('notification'),0);
});
test('voice leaves approval and clarification decisions in the existing chat',async()=>{
  for(const method of ['tiller/approvalRequested','tiller/clarifyRequested']) {
    const engine:any=new EventEmitter();engine.isRunning=()=>false;
    engine.startTurn=async(id:string)=>{engine.emit('notification',{method,params:{threadId:id}});};
    assert.match(await workspaceVoice(engine).turn('hermes-mine','test'),/Return to the chat/);
    assert.equal(engine.listenerCount('notification'),0);
    // A thread still answering makes the voice turn WAIT (the voice model has
    // already acknowledged), and only gives up after the configured bound.
    let running=true;engine.isRunning=()=>running;
    await assert.rejects(workspaceVoice(engine,{idleWaitMs:30}).turn('hermes-mine','test'),/still answering/);
    setTimeout(()=>{running=false;},60);
    assert.match(await workspaceVoice(engine,{idleWaitMs:2000}).turn('hermes-mine','test'),/Return to the chat/);
  }
});
test('voice narrates pre-tool commentary as progress and files a call note with tools off',async()=>{
  const engine:any=new EventEmitter();engine.isRunning=()=>false;
  const progress:string[]=[];
  engine.startTurn=async(id:string)=>{
    engine.emit('notification',{method:'item/completed',params:{threadId:id,item:{type:'agentMessage',text:'Checking the calendar.'}}});
    engine.emit('notification',{method:'item/completed',params:{threadId:id,item:{type:'agentMessage',text:'Tuesday is free after six.'}}});
    engine.emit('notification',{method:'turn/completed',params:{threadId:id,turn:{status:'completed'}}});
  };
  const bridge=workspaceVoice(engine);
  assert.equal(await bridge.turn('hermes-mine','is tuesday free',(t)=>progress.push(t)),'Tuesday is free after six.');
  assert.deepEqual(progress,['Checking the calendar.','Tuesday is free after six.']);
  let noted:any;engine.startTurn=async(id:string,text:string,_client:string,_model:unknown,options:any)=>{noted={id,text,options};};
  await bridge.note('hermes-mine','Voice call transcript');
  assert.equal(noted.id,'hermes-mine');assert.equal(noted.options.toolChoice,'none');assert.equal(noted.options.promote,false);
  engine.recentContext=async()=>[{role:'user',content:'hi'},{role:'assistant',content:'hello'}];
  assert.deepEqual(await bridge.context('hermes-mine'),[{role:'user',content:'hi'},{role:'assistant',content:'hello'}]);
});
