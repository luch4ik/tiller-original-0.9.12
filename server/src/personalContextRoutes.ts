import type {Express, RequestHandler} from 'express';
import {PersonalContextStore, ContextError} from './personalContext.js';

export function registerPersonalContext(app:Express, auth:RequestHandler, store:PersonalContextStore){
  // Retention does not depend on somebody opening the settings page.
  const sweep=setInterval(()=>{try{store.status();}catch{/* Keep failed writes visible on next request. */}},3600000);
  sweep.unref();
  const handle=(operation:(body:unknown)=>unknown):RequestHandler=>(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    try{res.json(operation(req.body));}
    catch(e){res.status(e instanceof ContextError?e.status:500).json({error:e instanceof ContextError?e.message:'Context storage unavailable'});}
  };
  app.get('/api/context/status',auth,handle(()=>store.status()));
  app.post('/api/context/settings',auth,handle(body=>store.configure(body)));
  app.post('/api/context/events',auth,handle(body=>store.ingest(body)));
  app.get('/api/context/export',auth,handle(()=>store.export()));
  app.post('/api/context/timeline',auth,handle(body=>store.timeline(body)));
  app.post('/api/context/retrieve',auth,handle(body=>store.timeline(body,true)));
  app.post('/api/context/remove',auth,handle(body=>store.remove(body)));
  app.post('/api/context/delete',auth,handle(body=>{
    if(!body||typeof body!=='object'||(body as Record<string,unknown>).confirm!=='delete-context')throw new ContextError('Explicit context deletion confirmation required');
    return store.clear();
  }));
}
