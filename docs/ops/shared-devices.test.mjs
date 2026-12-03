import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {sharedDevices} from './shared-devices.mjs';
async function call(handler,method,url,body){
 const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);req.method=method;req.url=url;
 let status,data;await handler(req,{writeHead(s){status=s;},end(b){data=JSON.parse(b);}});return {status,data};
}
test('IR sharing filters inventory, preserves learned keys and rejects unshared actuation',async()=>{
 const deviceId='000000000000000000000b';let commands=0;
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:[deviceId]},async(url,options)=>{
  assert.equal(url,'https://devices.test/ir');
  if(options.method==='GET')return Response.json({observedAt:Date.now(),remotes:[
   {id:deviceId,name:'Audio',kind:'audio',available:true,keys:['volup','mute'],token:'private'},
   {id:'owner-only',name:'private',kind:'ac',keys:[]}
  ]});
  commands++;return Response.json({...JSON.parse(options.body),ok:true,status:'command-accepted'});
 });
 const inventory=await call(handler,'GET','/shared/ir');
 assert.equal(inventory.status,200);assert.equal(inventory.data.remotes.length,1);
 assert.equal(JSON.stringify(inventory).includes('private'),false);
 assert.equal(inventory.data.physicalVerified,false);
 const command={device_id:deviceId,key:'volup',request_id:'ir-request-000000001'};
 assert.equal((await call(handler,'POST','/shared/ir',{...command,device_id:'0000000000000000000016'})).status,403);
 assert.equal((await call(handler,'POST','/shared/ir',{...command,count:20})).status,400);
 assert.equal(commands,0);
 assert.equal((await call(handler,'POST','/shared/ir',command)).status,200);assert.equal(commands,1);
 assert.equal((await call(handler,'DELETE','/shared/ir')).status,403);
});
test('IR sharing grants nothing by default and rejects stale capability snapshots',async()=>{
 const remote={id:'000000000000000000000b',name:'Audio',kind:'audio',available:true,keys:['mute']};
 const handler=sharedDevices({devicesUrl:'https://devices.test'},async()=>Response.json({observedAt:Date.now(),remotes:[remote]}));
 assert.deepEqual((await call(handler,'GET','/shared/ir')).data.remotes,[]);
 const stale=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:[remote.id]},async()=>Response.json({observedAt:Date.now()-180000,remotes:[remote]}));
 assert.equal((await call(stale,'GET','/shared/ir')).status,502);
});
test('device sharing exposes and controls only explicitly granted IDs',async()=>{
 let commands=0;
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async(url)=>{
  if(url.endsWith('/snapshot'))return Response.json({observed_at:Date.now()/1000,devices:[{id:'light',name:'Light',online:true},{id:'curtain',name:'Curtain'}]});
  commands++;return Response.json({ok:true});
 });
 assert.deepEqual((await call(handler,'GET','/shared/devices')).data.devices,[{id:'light',name:'Light',online:true}]);
 assert.equal((await call(handler,'POST','/shared/command',{device_id:'curtain',code:'control',value:'open'})).status,403);
 assert.equal(commands,0);
 assert.equal((await call(handler,'POST','/shared/command',{device_id:'light',code:'switch',value:true})).status,200);assert.equal(commands,1);
});
test('future workspaces inherit no devices without an explicit grant',async()=>{
 const handler=sharedDevices({devicesUrl:'https://devices.test'},async()=>Response.json({observed_at:Date.now()/1000,devices:[{id:'owner-light'}]}));
 assert.deepEqual((await call(handler,'GET','/shared/devices')).data.devices,[]);
});
test('shared Home Watch exposes only granted switch reports and always reads passively',async()=>{
 let target='';const event={id:1,ts:Date.now(),deviceId:'light',name:'private room',kind:'report',code:'switch',value:true,key:'private vendor key',physical:true};
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async url=>{
  target=url;return Response.json({cursor:4,events:[event,{...event,id:2,deviceId:'owner-only'}, {...event,id:3,kind:'command'},{...event,id:4,code:'arbitrary',value:'private text'}]});
 });
 const result=await call(handler,'GET','/shared/events?since=0');
 assert.equal(result.status,200);assert.equal(result.data.events.length,1);
 assert.equal(target,'https://devices.test/events?since=0&passive=1');
 assert.equal(JSON.stringify(result).includes('private'),false);
 assert.equal((await call(handler,'GET','/shared/events?since=-1')).status,400);
 const none=sharedDevices({devicesUrl:'https://devices.test'},async()=>Response.json({cursor:1,events:[event]}));
 assert.deepEqual((await call(none,'GET','/shared/events?since=0')).data.events,[]);
});
test('stale, missing, invalid and future timestamps cannot expose old state or send commands',async()=>{
 for(const extra of [{},{observed_at:0},{observed_at:'123'}, {observed_at:Date.now()/1000-601}, {observed_at:Date.now()/1000+120}, {observed_at:Date.now()/1000,stale:true}]) {
  let commands=0;
  const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async url=>{
   if(url.endsWith('/snapshot'))return Response.json({...extra,devices:[{id:'light',online:true}]});
   commands++;return Response.json({ok:true});
  });
  assert.equal((await call(handler,'GET','/shared/devices')).status,503);
  assert.equal((await call(handler,'POST','/shared/command',{device_id:'light',code:'switch',value:true})).status,503);
  assert.equal(commands,0);
 }
});
test('offline devices and failed readings never dispatch a command',async()=>{
 for(const d of [{online:false},{online:true,status:{error:'failed'}}]) {
  let commands=0;
  const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async url=>{
   if(url.endsWith('/snapshot'))return Response.json({observed_at:Date.now()/1000,devices:[{id:'light',...d}]});
   commands++;return Response.json({ok:true});
  });
  assert.equal((await call(handler,'POST','/shared/command',{device_id:'light',code:'switch',value:true})).status,503);
  assert.equal(commands,0);
 }
});
test('verification is limited to granted devices and keeps snapshot provenance', async () => {
 const deviceId='0000000000000000000011';let calls=0;let via='lan';
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:[deviceId],shadowUrl:'http://owner.test/api/tuya/shadow',shadowToken:'read-only'},async(url,options)=>{
  calls++;assert.equal(url,'http://owner.test/api/tuya/shadow/'+deviceId);assert.equal(options.headers.authorization,'Bearer read-only');
  return Response.json({status:{switch_1:true,private:'owner-only',switch_backlight:true},via});
 });
 assert.equal((await call(handler,'GET','/shared/shadow/bf000000000000000000')).status,403);assert.equal(calls,0);
 const live=await call(handler,'GET','/shared/shadow/'+deviceId);
 assert.deepEqual(live.data,{device_id:deviceId,status:{switch_1:true},via:'bridge'});
 via='snapshot';assert.equal((await call(handler,'GET','/shared/shadow/'+deviceId)).data.via,'snapshot');
 assert.equal((await call(handler,'POST','/shared/shadow/'+deviceId)).status,403);
 assert.equal((await call(handler,'GET','/shared/shadow/'+deviceId+'/extra')).status,403);
});
test('shared inventory carries the actual observation time',async()=>{
 const observedAt=Date.now()-1000;
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async()=>Response.json({observed_at:observedAt/1000,devices:[{id:'light',online:true}]}));
 assert.equal((await call(handler,'GET','/shared/devices')).data.observedAt,observedAt);
});
test('shared reports include safe curtain readings without leaking other fields',async()=>{
 const base={id:1,ts:Date.now(),deviceId:'curtain',kind:'report',key:'key'};
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['curtain']},async()=>Response.json({cursor:5,events:[
  {...base,code:'control',value:'stop'}, {...base,id:2,code:'percent_control',value:45},
  {...base,id:3,code:'control',value:'private'}, {...base,id:4,code:'percent_control',value:101},
  {...base,id:5,code:'switch_backlight',value:true},
 ]}));
 assert.deepEqual((await call(handler,'GET','/shared/events?since=0')).data.events.map(event=>[event.code,event.value]),[['control','stop'],['percent_control',45]]);
});
test('gate sharing is separately granted, requires confirmation and never exposes upstream errors',async()=>{
 let calls=0;let failed=false;
 const handler=sharedDevices({gatesUrl:'http://owner.test',gatesToken:'gate-only',allowedGateIds:['btzet']},async(url,options)=>{
  calls++;assert.equal(options.headers.authorization,'Bearer gate-only');assert.equal(options.redirect,'error');
  if(url.endsWith('/gates'))return Response.json({gates:[{id:'btzet',label:'Main',secret:'hidden'},{id:'shlomi',label:'Other'}]});
  assert.equal(url,'http://owner.test/api/home/gate/open');assert.deepEqual(JSON.parse(options.body),{gate:'btzet',confirm:true});
  return failed?Response.json({error:'private owner details'},{status:502}):Response.json({status:'command-accepted',gate:'btzet',secret:'hidden'});
 });
 assert.deepEqual((await call(handler,'GET','/shared/gates')).data,{gates:[{id:'btzet',label:'Main'}]});
 assert.equal((await call(handler,'POST','/shared/gate/open',{gate:'btzet'})).status,400);
 assert.equal((await call(handler,'POST','/shared/gate/open',{gate:'shlomi',confirm:true})).status,403);assert.equal(calls,1);
 assert.deepEqual((await call(handler,'POST','/shared/gate/open',{gate:'btzet',confirm:true,command:'ignored'})).data,{status:'command-accepted',gate:'btzet'});
 failed=true;const rejected=await call(handler,'POST','/shared/gate/open',{gate:'btzet',confirm:true});
 assert.equal(rejected.status,502);assert.match(rejected.data.error,/unknown; no automatic retry/);assert.equal(calls,3);
 assert.equal(JSON.stringify(rejected).includes('private'),false);
 assert.equal((await call(handler,'GET','/shared/gate/open')).status,403);
});
test('gate credentials alone confer no gate grant',async()=>{
 let calls=0;
 const handler=sharedDevices({gatesUrl:'http://owner.test',gatesToken:'gate-only'},async()=>{calls++;return Response.json({gates:[{id:'btzet',label:'Main'}]});});
 assert.equal((await call(handler,'POST','/shared/gate/open',{gate:'btzet',confirm:true})).status,403);
 assert.equal(calls,0);assert.deepEqual((await call(handler,'GET','/shared/gates')).data.gates,[]);
});
test('AC, TV and cast are denied unless granted and report capabilities',async()=>{
 let calls=0;
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:['light']},async()=>{calls++;return Response.json({});});
 for(const path of ['/shared/ac','/shared/tv','/shared/cast'])assert.equal((await call(handler,'GET',path)).status,403);
 assert.equal(calls,0);
 assert.deepEqual((await call(handler,'GET','/shared/capabilities')).data,{devices:true,ac:false,tv:false,cast:false,gates:false});
 const granted=sharedDevices({devicesUrl:'https://devices.test',allowedDeviceIds:[],allowAc:true,allowTv:true,allowCast:true},async()=>Response.json({}));
 assert.deepEqual((await call(granted,'GET','/shared/capabilities')).data,{devices:false,ac:true,tv:true,cast:true,gates:false});
});
test('granted AC, TV and cast forward only validated commands',async()=>{
 const seen=[];
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowAc:true,allowTv:true,allowCast:true},async(url,options)=>{
  seen.push([url,options.method,options.body&&JSON.parse(options.body)]);
  return Response.json(url.endsWith('/cast')&&options.method==='POST'?{ok:true,status:'command-accepted'}:{ok:true});
 });
 const bad=[['/shared/ac',{action:'on',temp:40}],['/shared/ac',{action:'off',temp:22}],['/shared/ac',{action:'shell'}],
  ['/shared/tv',{command:'volume',value:150,request_id:'tv-request-0000000001'}],['/shared/tv',{command:'power_on',request_id:'short'}],
  ['/shared/tv',{command:'KEY_FACTORY',request_id:'tv-request-0000000001'}],
  ['/shared/cast',{action:'media',url:'file:///etc/passwd'}],['/shared/cast',{action:'youtube',query:'cats --cast 2'}],
  ['/shared/cast',{action:'movie',title:'--help'}],['/shared/cast',{action:'episode',title:'South Park',season:'29',episode:1}],
  ['/shared/cast',{action:'episode',title:'South Park',season:29,episode:0}],['/shared/cast',{action:'stop',extra:1}],['/shared/cast',{action:'exec',cmd:'id'}]];
 for(const [path,body] of bad)assert.equal((await call(handler,'POST',path,body)).status,400,JSON.stringify(body));
 assert.equal(seen.length,0);
 const good=[['/shared/ac',{action:'on',temp:23,mode:'cool',fan:'low'}],['/shared/ac',{action:'timer',timer:'off',minutes:60}],
  ['/shared/tv',{command:'volume',value:20,request_id:'tv-request-0000000001'}],['/shared/tv',{command:'power_off',request_id:'tv-request-0000000002'}],
  ['/shared/cast',{action:'youtube',query:'lofi hip hop'}],['/shared/cast',{action:'movie',title:'дюна',quality:'720p'}],['/shared/cast',{action:'episode',title:'Южный парк',season:29,episode:1}],['/shared/cast',{action:'stop'}]];
 for(const [path,body] of good)assert.equal((await call(handler,'POST',path,body)).status,200,JSON.stringify(body));
 assert.deepEqual(seen.map(([url,method,body])=>[url.slice('https://devices.test'.length),method,body]),good.map(([path,body])=>[path.slice(7),'POST',body]));
 assert.equal((await call(handler,'DELETE','/shared/ac')).status,403);
});
test('a failing bridge reports physical state unknown',async()=>{
 const handler=sharedDevices({devicesUrl:'https://devices.test',allowAc:true},async()=>{throw new Error('down');});
 const r=await call(handler,'POST','/shared/ac',{action:'off'});
 assert.equal(r.status,502);assert.match(r.data.error,/physical state is unknown/);
});
