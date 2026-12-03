import http from 'node:http';
/** Broker can access only this workspace's code-service socket. */
export function privateCode(socketPath) {
 let busy=false, requests=0;
 return async(req,res)=>{
  if(req.url!=='/v1/private/code')return false;
  const reply=(status,data)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(data));};
  if(req.method!=='POST'){reply(405,{error:'POST required'});return true;}
  if(requests>=8){reply(429,{error:'Too many workspace code requests'});return true;}
  requests++;let foreground=false;
  try {
   let size=0;const chunks=[];for await(const c of req){size+=c.length;if(size>20000)throw Error();chunks.push(c);}
   const data=JSON.parse(Buffer.concat(chunks).toString());
   const action=data.action??'run';
   if(!['run','poll','cancel','acknowledge'].includes(action)||(action==='run'&&(typeof data.command!=='string'||!data.command.trim()||data.command.length>12000))||(action!=='run'&&!/^proc_[a-f0-9]{32}$/.test(data.session_id??''))||(data.background!==undefined&&typeof data.background!=='boolean')){reply(400,{error:'Invalid command or job'});return true;}
   foreground=action==='run'&&!data.background;
   if(foreground&&busy){foreground=false;reply(429,{error:'Workspace code is busy'});return true;}
   if(foreground)busy=true;
   const result=await new Promise((resolve,reject)=>{
    const encoded=JSON.stringify({action,command:data.command,background:data.background===true,session_id:data.session_id});
    const r=http.request({socketPath,path:'/exec',method:'POST',headers:{'content-type':'application/json','content-length':Buffer.byteLength(encoded)}},up=>{
     let body='';up.on('data',c=>{body+=c;if(body.length>800000)r.destroy();});up.on('end',()=>{
      try{resolve({status:up.statusCode,body:JSON.parse(body)});}catch{reject(Error());}
     });up.on('error',reject);
    });r.setTimeout(35000,()=>r.destroy());r.on('error',reject);r.end(encoded);
   });reply(result.status,result.body);
  }catch{reply(503,{error:'Workspace code service unavailable'});}finally{requests--;if(foreground)busy=false;}
  return true;
 };
}
