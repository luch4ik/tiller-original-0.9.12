import test from 'node:test';
import assert from 'node:assert/strict';
import {HomeDeviceState, publishHomeReports, subscribeHomeReports, type HomeFeed} from './homeDevices';
import type {TuyaDevice} from './client';

const device = (id: string, online = true): TuyaDevice => ({id, name:id, online, category:'kg', power:'off', status:{switch_1:false}});
function house() {
  const state = new HomeDeviceState();
  state.snapshot({devices:[device('first'),device('second')],observedAt:Date.now()-5_000});
  return state;
}
const report = (value: boolean, ts: number, kind = 'report'): HomeFeed => ({events:[{id:ts,ts,deviceId:'second',code:'switch_1',value,kind}],cursor:ts});

test('reports change tiles immediately without sorting and older inventory cannot undo them', () => {
  const state = house(), now = Date.now();
  state.ingest(report(true, now, 'command'));
  assert.equal(state.devices![1].power,'off');
  state.ingest(report(true, now));
  assert.equal(state.devices![1].power,'on');
  state.ingest(report(false, now - 1_000));
  state.snapshot({devices:[device('second'),device('first')],observedAt:now-2_000});
  assert.deepEqual(state.devices!.map(row=>row.id),['first','second']);
  assert.equal(state.devices![1].status!.switch_1,true);
});
test('pending feedback is immediate and locks only that device', () => {
  const state = house();
  assert.equal(state.begin('first','switch_1',true),true);
  assert.equal(state.devices![0].power,'on');
  assert.equal(state.begin('first','switch_1',false),false);
  assert.equal(state.begin('second','switch_1',true),true);
  state.snapshot({devices:[device('first'),device('second')],observedAt:Date.now()-1_000});
  assert.equal(state.devices![0].status!.switch_1,true);
  state.observe('second',{switch_1:true});state.finish('second');
  assert.equal(state.devices![1].power,'on');
  assert.equal(state.pending.has('first'),true);
  state.finish('first');
  assert.equal(state.devices![0].power,'off');
});
test('rollback follows the latest confirmed reading, not the original stale tile', () => {
  const state = house();
  state.begin('second','switch_1',true);
  state.ingest(report(true,Date.now()));
  state.finish('second');
  assert.equal(state.devices![1].power,'on');
  state.begin('second','switch_1',false);
  state.observe('second',{switch_1:false});state.finish('second');
  assert.equal(state.devices![1].power,'off');
});
test('offline devices never enter a command and event subscriptions clean up', () => {
  const state = new HomeDeviceState([device('first',false)]);
  assert.equal(state.begin('first','switch_1',true),false);
  let count = 0;
  const stop = subscribeHomeReports(()=>count++);
  publishHomeReports(report(true,Date.now()));stop();publishHomeReports(report(false,Date.now()));
  assert.equal(count,1);
});
test('stale snapshots and future reports do not replace confirmed readings', () => {
  const state = house();
  state.ingest(report(true,Date.now()+120_000));
  assert.equal(state.devices![1].power,'off');
  state.observe('second',{switch_1:true});
  state.snapshot({devices:[device('first'),device('second')],observedAt:Date.now()-1000,stale:true});
  assert.equal(state.devices![1].power,'on');
});
