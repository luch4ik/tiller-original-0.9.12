// Explicitly share device inventory/control, never arbitrary owner endpoints.
export function validCommand(body) {
  return body && typeof body.device_id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(body.device_id) &&
    typeof body.code === 'string' &&
    ((/^(switch(_[a-zA-Z0-9]+)?|power)$/.test(body.code) && typeof body.value === 'boolean') ||
     (body.code === 'control' && ['open','stop','close'].includes(body.value)));
}
function sharedStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) return {};
  return Object.fromEntries(Object.entries(status).filter(([code, value]) =>
    (/^(switch(_\d+|_led)?|power|doorcontact_state|temper_alarm)$/.test(code) && typeof value === 'boolean') ||
    (code === 'control' && ['open', 'stop', 'close'].includes(value)) ||
    (/^(percent_state|percent_control|battery_percentage)$/.test(code) && typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100) ||
    (code === 'pir' && (typeof value === 'boolean' || ['pir', 'none'].includes(value)))));
}
// AC, TV and casting are granted per workspace with allowAc/allowTv/allowCast
// (2026-10-19). Bodies are re-validated here and again by the root bridge.
const AC_MODES=['cool','heat','dry','fan','smart'], AC_FANS=['auto','low','med','high'];
export function validAcCommand(body) {
  if(!body||typeof body!=='object'||Array.isArray(body))return false;
  if(Object.keys(body).some(k=>!['action','temp','mode','fan','power','timer','minutes'].includes(k)))return false;
  if(body.temp!==undefined&&!(Number.isInteger(body.temp)&&body.temp>=16&&body.temp<=30))return false;
  if(body.mode!==undefined&&!AC_MODES.includes(body.mode))return false;
  if(body.fan!==undefined&&!AC_FANS.includes(body.fan))return false;
  const state=body.temp!==undefined||body.mode!==undefined||body.fan!==undefined, none=k=>body[k]===undefined;
  switch(body.action){
    case 'on':case 'set':return none('power')&&none('timer')&&none('minutes');
    case 'off':case 'toggle':return !state&&none('power')&&none('timer')&&none('minutes');
    case 'sync':return !state&&['on','off'].includes(body.power)&&none('timer')&&none('minutes');
    case 'timer':
      if(body.timer==='cancel')return !state&&none('minutes');
      return (body.timer==='on'||(body.timer==='off'&&!state))&&Number.isInteger(body.minutes)&&body.minutes>=1&&body.minutes<=1440;
    default:return false;
  }
}
const TV_KEYS=['power_off','power_on','up','down','left','right','select','back','home','menu','source','play','pause','stop'];
export function validTvCommand(body) {
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!['command','value','request_id'].includes(k)))return false;
  if(typeof body.request_id!=='string'||!/^[A-Za-z0-9-]{16,80}$/.test(body.request_id))return false;
  if(body.command==='volume')return Number.isInteger(body.value)&&body.value>=0&&body.value<=100;
  if(body.command==='mute')return typeof body.value==='boolean';
  return TV_KEYS.includes(body.command)&&!('value' in body);
}
const castText=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max&&!v.trim().startsWith('-');
export function validCastCommand(body) {
  if(!body||typeof body!=='object'||Array.isArray(body))return false;
  const only=keys=>Object.keys(body).every(k=>keys.includes(k));
  switch(body.action){
    case 'stop':return only(['action']);
    case 'media':return only(['action','url','kind'])&&typeof body.url==='string'&&body.url.length<=2000&&/^https:\/\/[^\s]+$/.test(body.url)&&
      (body.kind===undefined||['image','video','audio'].includes(body.kind));
    case 'movie':return only(['action','title','quality'])&&castText(body.title,200)&&(body.quality===undefined||['480p','720p','1080p'].includes(body.quality));
    case 'episode':return only(['action','title','season','episode'])&&castText(body.title,200)&&
      Number.isInteger(body.season)&&body.season>=0&&body.season<=99&&Number.isInteger(body.episode)&&body.episode>=1&&body.episode<=999;
    case 'youtube':return only(['action','query'])&&castText(body.query,200)&&!body.query.split(/\s+/).some(w=>w.startsWith('-'));
    case 'youtube_video':return only(['action','video'])&&typeof body.video==='string'&&/^[A-Za-z0-9_-]{11}$/.test(body.video);
    default:return false;
  }
}
export function sharedDevices(cfg, fetcher = fetch) {
  let cache;
  const pending = new Map();
  const json = (res, status, body) => { res.writeHead(status, {'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body)); };
  async function inventory() {
    if(cache && Date.now()-cache.at<5000 && Date.now()-cache.observedAt<=600000)return cache.devices;
    const r=await fetcher(cfg.devicesUrl+'/snapshot',{redirect:'error',signal:AbortSignal.timeout(35000)});
    if(!r.ok)throw Error('Device inventory unavailable');
    const body=await r.json();if(!Array.isArray(body.devices))throw Error('Invalid inventory');
    const observedAt=Math.trunc(body.observed_at*1000);
    if(body.stale===true || typeof body.observed_at!=='number' || !Number.isFinite(observedAt) ||
      observedAt<=0 || observedAt>Date.now()+60000 || Date.now()-observedAt>600000) {
      throw Error('Live device status is unavailable. The home bridge only has an old snapshot.');
    }
    const allowed=Array.isArray(cfg.allowedDeviceIds)?cfg.allowedDeviceIds:[];
    const devices=body.devices.filter(d=>allowed.includes(d.id)).map(d=>Object.fromEntries(['id','name','online','category','status','power','active'].filter(k=>d[k]!==undefined).map(k=>[k,d[k]])));
    cache={at:Date.now(),observedAt,devices};return devices;
  }
  return async (req,res) => {
    if(!req.url?.startsWith('/shared/'))return false;
    if (req.url === '/shared/gates' || req.url === '/shared/gate/open') {
      const allowed = Array.isArray(cfg.allowedGateIds) ? cfg.allowedGateIds.filter(id => ['btzet', 'shlomi'].includes(id)) : [];
      if (!cfg.gatesUrl || !cfg.gatesToken) { json(res, 503, {error:'Gate sharing not configured'}); return true; }
      let body;
      if (req.method === 'POST' && req.url === '/shared/gate/open') {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 4096) { json(res,413,{error:'Command too large'}); return true; } chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { json(res,400,{error:'Invalid gate command'}); return true; }
        if (body?.confirm !== true) { json(res,400,{error:'Explicit confirmation required'}); return true; }
        if (!allowed.includes(body.gate)) { json(res,403,{error:'Gate not shared'}); return true; }
        body = {gate:body.gate,confirm:true};
      } else if (req.method !== 'GET' || req.url !== '/shared/gates') { json(res,403,{error:'Gate operation not allowed'}); return true; }
      try {
        const upstream = await fetcher(cfg.gatesUrl + (body ? '/api/home/gate/open' : '/api/home/gates'), {
          method:body ? 'POST' : 'GET',redirect:'error',signal:AbortSignal.timeout(25000),
          headers:{authorization:'Bearer '+cfg.gatesToken,'content-type':'application/json'},
          ...(body ? {body:JSON.stringify(body)} : {}),
        });
        const result = await upstream.json();
        if (!upstream.ok) throw Error('Gate unavailable');
        if (body) {
          if (result.status !== 'command-accepted' || result.gate !== body.gate) throw Error('Gate not confirmed');
          json(res,200,{gate:body.gate,status:'command-accepted'});
        } else {
          if (!Array.isArray(result.gates)) throw Error('Gate list unavailable');
          json(res,200,{gates:result.gates.filter(gate => allowed.includes(gate.id)).map(gate => ({id:gate.id,label:gate.label}))});
        }
      } catch { json(res,502,{error:body ? 'Gate command not confirmed. Physical state is unknown; no automatic retry.' : 'Shared gates unavailable'}); }
      return true;
    }
    if (req.method === 'GET' && req.url === '/shared/capabilities') {
      const ids = Array.isArray(cfg.allowedDeviceIds) ? cfg.allowedDeviceIds : [];
      json(res,200,{devices:!!cfg.devicesUrl&&ids.length>0,ac:!!cfg.devicesUrl&&cfg.allowAc===true,
        tv:!!cfg.devicesUrl&&cfg.allowTv===true,cast:!!cfg.devicesUrl&&cfg.allowCast===true,
        gates:!!cfg.gatesUrl&&!!cfg.gatesToken&&Array.isArray(cfg.allowedGateIds)&&cfg.allowedGateIds.some(id=>['btzet','shlomi'].includes(id))});
      return true;
    }
    if(!cfg.devicesUrl){json(res,503,{error:'Device sharing not configured'});return true;}
    const granted = {'/shared/ac':cfg.allowAc===true,'/shared/tv':cfg.allowTv===true,'/shared/cast':cfg.allowCast===true};
    if (req.url in granted) {
      const kind = req.url.slice(8);
      if (!granted[req.url]) { json(res,403,{error:`${kind.toUpperCase()} not shared with this workspace`}); return true; }
      let body;
      if (req.method === 'POST') {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 4096) { json(res,413,{error:'Command too large'}); return true; } chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { json(res,400,{error:'Invalid command'}); return true; }
        const valid = {ac:validAcCommand,tv:validTvCommand,cast:validCastCommand}[kind];
        if (!valid(body)) { json(res,400,{error:`Invalid ${kind} command`}); return true; }
      } else if (req.method !== 'GET') { json(res,403,{error:'Operation not allowed'}); return true; }
      try {
        const upstream = await fetcher(cfg.devicesUrl + '/' + kind, {
          method:body ? 'POST' : 'GET',redirect:'error',signal:AbortSignal.timeout(kind==='cast'&&body?630000:50000),
          headers:{'content-type':'application/json'},...(body ? {body:JSON.stringify(body)} : {}),
        });
        const result = await upstream.json().catch(() => ({}));
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('bad reply');
        // Pass the bridge's own validation and failure messages through; no owner paths are added.
        json(res,upstream.status,result);
      } catch { json(res,502,{error:body ? `${kind} command not confirmed; physical state is unknown. No automatic retry.` : `${kind} unavailable`}); }
      return true;
    }
    if (req.url === '/shared/ir') {
      const allowed = Array.isArray(cfg.allowedDeviceIds) ? cfg.allowedDeviceIds : [];
      let command;
      if (req.method === 'POST') {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 4096) { json(res,413,{error:'Command too large'}); return true; } chunks.push(chunk); }
        try { command = JSON.parse(Buffer.concat(chunks).toString()); } catch { json(res,400,{error:'Invalid IR command'}); return true; }
        if (!command || typeof command !== 'object' || Object.keys(command).length !== 3 ||
            typeof command.device_id !== 'string' || !/^[a-z0-9]{20,25}$/.test(command.device_id) ||
            typeof command.key !== 'string' || !/^[A-Za-z0-9_+\-]{1,40}$/.test(command.key) ||
            typeof command.request_id !== 'string' || !/^[A-Za-z0-9\-]{16,80}$/.test(command.request_id)) {
          json(res,400,{error:'Expected one learned IR key and a unique request_id'}); return true;
        }
        if (!allowed.includes(command.device_id)) { json(res,403,{error:'IR remote not shared'}); return true; }
      } else if (req.method !== 'GET') { json(res,403,{error:'IR operation not allowed'}); return true; }
      try {
        const upstream = await fetcher(cfg.devicesUrl + '/ir', {
          method:command ? 'POST' : 'GET',redirect:'error',signal:AbortSignal.timeout(20000),
          headers:{'content-type':'application/json'},...(command ? {body:JSON.stringify(command)} : {}),
        });
        const result = await upstream.json();
        if (!upstream.ok) throw Error('IR bridge unavailable');
        if (command) {
          if (result.ok !== true || result.status !== 'command-accepted' || result.device_id !== command.device_id || result.key !== command.key) throw Error('IR command not confirmed');
          json(res,200,{ok:true,device_id:command.device_id,key:command.key,status:'command-accepted',physicalVerified:false});
        } else {
          if (!Array.isArray(result.remotes) || result.remotes.length > 32 || !Number.isFinite(result.observedAt) ||
              result.observedAt <= 0 || Date.now()-result.observedAt>120000 || result.observedAt>Date.now()+60000) throw Error('IR capabilities unavailable');
          const remotes = result.remotes.filter(remote => allowed.includes(remote.id)).map(remote => {
            if (!['audio','tv','ac'].includes(remote.kind) || typeof remote.name !== 'string' || !Array.isArray(remote.keys) ||
                remote.keys.length > 256 || remote.keys.some(key => typeof key !== 'string' || !/^[A-Za-z0-9_+\-]{1,40}$/.test(key))) throw Error('Invalid IR capabilities');
            return {id:remote.id,name:remote.name.slice(0,100),kind:remote.kind,available:remote.available===true&&remote.keys.length>0,
              keys:[...new Set(remote.keys)],reason:typeof remote.reason==='string'?remote.reason.slice(0,200):null};
          });
          json(res,200,{remotes,observedAt:result.observedAt,physicalVerified:false});
        }
      } catch { json(res,502,{error:command ? 'IR command not confirmed; physical state is unknown. No automatic retry.' : 'Shared IR capabilities unavailable'}); }
      return true;
    }
    const shadow = /^\/shared\/shadow\/([a-z0-9]{20,25})$/.exec(req.url);
    if (req.method === 'GET' && shadow) {
      const deviceId = shadow[1];
      if (!Array.isArray(cfg.allowedDeviceIds) || !cfg.allowedDeviceIds.includes(deviceId)) { json(res,403,{error:'Device not shared'}); return true; }
      try {
        const upstream = await fetcher((cfg.shadowUrl || cfg.devicesUrl+'/shadow')+'/'+deviceId,{
          redirect:'error',signal:AbortSignal.timeout(15000),
          ...(cfg.shadowUrl ? {headers:{authorization:'Bearer '+cfg.shadowToken}} : {}),
        });
        const body = await upstream.json(), status = sharedStatus(body.status);
        if (!upstream.ok || body.error || body.stale === true || !Object.keys(status).length) throw Error('No live state');
        json(res,200,{device_id:deviceId,status,via:body.via === 'snapshot' ? 'snapshot' : 'bridge'});
      } catch { json(res,503,{error:'Live device verification unavailable'}); }
      return true;
    }
    if(req.method==='GET' && req.url.startsWith('/shared/events?')) {
      const query=new URL(req.url,'http://localhost').searchParams;
      const since=Number(query.get('since')??0);
      if(!Number.isSafeInteger(since)||since<0||[...query.keys()].some(key=>!['since','passive'].includes(key))) {
        json(res,400,{error:'Invalid event cursor'});return true;
      }
      try {
        // Always passive: sharing context never wakes cloud polling. No
        // owner event names, arbitrary payloads, or ungranted device IDs.
        const r=await fetcher(cfg.devicesUrl+'/events?since='+since+'&passive=1',{redirect:'error',signal:AbortSignal.timeout(10000)});
        if(!r.ok)throw Error('Event feed unavailable');
        const body=await r.json(),allowed=Array.isArray(cfg.allowedDeviceIds)?cfg.allowedDeviceIds:[];
        if(!Array.isArray(body.events)||!Number.isSafeInteger(body.cursor))throw Error('Invalid feed');
        const events=body.events.filter(e=>allowed.includes(e.deviceId)&&e.kind==='report'&&
          Object.hasOwn(sharedStatus({[e.code]:e.value}),e.code)&&Number.isSafeInteger(e.id)&&
          Number.isFinite(e.ts)&&e.ts<=Date.now()+300000&&typeof e.key==='string'&&e.key.length<=256)
          .slice(-500).map(e=>({id:e.id,ts:e.ts,deviceId:e.deviceId,name:'',code:e.code,value:e.value,
            kind:'report',physical:e.physical===true?true:null,source:'shared',key:String(e.id)}));
        json(res,200,{events,cursor:body.cursor});
      }catch{json(res,503,{error:'Shared event feed unavailable'});}
      return true;
    }
    if(req.method==='GET' && req.url==='/shared/devices') {
      try {const devices=await inventory();json(res,200,{devices,observedAt:cache.observedAt});}
      catch {json(res,503,{error:'Live device status is unavailable. Check the home bridge connection.'});}
      return true;
    }
    if(req.method!=='POST'||req.url!=='/shared/command'){json(res,403,{error:'Device operation not allowed'});return true;}
    let size=0;const chunks=[];
    for await(const c of req){size+=c.length;if(size>4096){json(res,413,{error:'Command too large'});return true;}chunks.push(c);}
    let body;try{body=JSON.parse(Buffer.concat(chunks).toString());}catch{json(res,400,{error:'Invalid command'});return true;}
    if(!validCommand(body)){json(res,400,{error:'Expected a device switch or curtain command'});return true;}
    let devices;
    try {devices=await inventory();}
    catch {json(res,503,{error:'Live device status is unavailable. No command was sent.'});return true;}
    const device=devices.find(d=>d.id===body.device_id);
    if(!device){json(res,403,{error:'Device not shared'});return true;}
    if(device.online!==true || device.status?.error){json(res,503,{error:'Device is unavailable. No command was sent.'});return true;}
    const clean={device_id:body.device_id,code:body.code,value:body.value};const key=JSON.stringify(clean);
    let job=pending.get(key);
    if(!job){
      job=(async()=>{const r=await fetcher(cfg.devicesUrl+'/command',{method:'POST',redirect:'error',signal:AbortSignal.timeout(40000),headers:{'content-type':'application/json'},body:key});
        const result=await r.json().catch(()=>({}));cache=null;
        return {status:r.status,body:r.ok?{...clean,ok:result.ok!==false}: {error:'Device bridge rejected the command'}};})();
      pending.set(key,job);void job.finally(()=>setTimeout(()=>pending.delete(key),1500).unref()).catch(()=>{});
    }
    const result=await job;json(res,result.status,result.body);return true;
  };
}
