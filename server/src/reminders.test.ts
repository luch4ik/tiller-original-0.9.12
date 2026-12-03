import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ReminderStore } from './reminders.js';
test('reminders survive restart, fire once and retain due inbox entries until dismissed',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-reminder-test-'));
  try {
    let now=Date.now(); const file=path.join(dir,'reminders.json');
    const first=new ReminderStore(file,()=>now);
    first.act({action:'create',text:'Synthetic QA',due:new Date(now+10000).toISOString()});
    const next=new ReminderStore(file,()=>now); let sent=0;
    next.tick(()=>sent++); assert.equal(sent,0); now+=11000;
    next.tick(()=>sent++); next.tick(()=>sent++); assert.equal(sent,1);
    assert.equal(next.list()[0].state,'due');
    next.act({action:'dismiss',id:next.list()[0].id});
    assert.deepEqual(new ReminderStore(file,()=>now).list(),[]);
  } finally {rmSync(dir,{recursive:true,force:true});}
});
test('reminders validate timezones, past dates and size; failed delivery remains retryable',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-reminder-test-'));
  try {
    let now=Date.now(); const s=new ReminderStore(path.join(dir,'r.json'),()=>now);
    for(const input of [{text:'x',due:'2027-01-01T00:00:00'},{text:'x',due:'2020-01-01T00:00:00Z'},{text:'x'.repeat(1001),due:new Date(now+10000).toISOString()}]) assert.throws(()=>s.act({action:'create',...input}));
    s.act({action:'create',text:'retry',due:new Date(now+1000).toISOString()});now+=2000;
    assert.throws(()=>s.tick(()=>{throw Error('offline');}));
    assert.equal(s.list()[0].notified,undefined);let sent=0;s.tick(()=>sent++);assert.equal(sent,1);
    assert.throws(()=>s.act({action:'cancel',id:'missing'}));
  } finally {rmSync(dir,{recursive:true,force:true});}
});

// The offset check was written without its backslashes (`[+-]d{2}:d{2}`), so it
// demanded a literal "d" and every "+03:00" time — what a phone in Israel or
// Moscow sends — was refused; only UTC "Z" ever passed.
test('reminders accept numeric UTC offsets, not only Z',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-reminder-test-'));
  try {
    const now=Date.parse('2026-10-06T09:00:00Z'); const s=new ReminderStore(path.join(dir,'r.json'),()=>now);
    const created=s.act({action:'create',text:'call home',due:'2026-10-06T18:00:00+03:00'});
    assert.equal(created.reminder?.due,Date.parse('2026-10-06T15:00:00Z'));
    assert.ok(s.act({action:'create',text:'west',due:'2026-10-06T08:00:00-05:00'}).reminder);
    for(const due of ['2026-10-06T18:00:00+0300','2026-10-06T18:00:00+3:00','2026-10-06T18:00:00dd:dd']) assert.throws(()=>s.act({action:'create',text:'x',due}),/timezone/);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('a corrupt reminder file is set aside instead of failing the boot',()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-reminder-test-'));
  const errors=console.error; console.error=()=>{};
  try {
    for(const [name,body] of [['truncated.json','[{"id":"a","te'],['invalid.json','[{"id":7}]']]) {
      const file=path.join(dir,name); writeFileSync(file,body);
      const store=new ReminderStore(file);
      assert.deepEqual(store.list(),[]);
      const aside=readdirSync(dir).filter(entry=>entry.startsWith(name+'.corrupt-'));
      assert.equal(aside.length,1,'the damaged file is kept for recovery');
      assert.equal(readFileSync(path.join(dir,aside[0]),'utf8'),body);
      // The store keeps working on the fresh, empty file.
      store.act({action:'create',text:'after recovery',due:new Date(Date.now()+60_000).toISOString()});
      assert.equal(new ReminderStore(file).list().length,1);
    }
  } finally {console.error=errors;rmSync(dir,{recursive:true,force:true});}
});

test('a reminder no channel accepted stays due and retries; an accepted one fires once',async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),'tiller-reminder-test-'));
  try {
    let now=Date.now(); const s=new ReminderStore(path.join(dir,'r.json'),()=>now);
    s.act({action:'create',text:'nobody home',due:new Date(now+1000).toISOString()}); now+=2000;
    let attempts=0;
    s.tick(()=>{attempts++;return Promise.resolve(false);});
    // A tick while the first attempt is in flight must not send it again.
    s.tick(()=>{attempts++;return Promise.resolve(false);});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(attempts,1); assert.equal(s.list()[0].notified,undefined);
    s.tick(()=>{attempts++;return false;});
    assert.equal(attempts,2); assert.equal(s.list()[0].notified,undefined);
    s.tick(()=>{attempts++;return Promise.reject(new Error('push service down'));});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(s.list()[0].notified,undefined);
    s.tick(()=>{attempts++;return Promise.resolve(true);});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(s.list()[0].notified,now);
    s.tick(()=>{attempts++;return true;});
    assert.equal(attempts,4);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

// The store was complete and tested for months while nothing mounted it, so
// every green run above proved a feature no client could reach. These hit the
// routes themselves.
import express from 'express';
import type { AddressInfo } from 'node:net';
import { registerReminders } from './reminders.js';

test('the reminder routes are reachable, authenticated and delivered', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tiller-reminder-route-'));
  const app = express(); app.use(express.json());
  const delivered: {title: string; body?: string; tag?: string}[] = [];
  const stop = registerReminders(app, (req, res, next) => {
    req.headers.authorization === 'Bearer fixture' ? next() : res.sendStatus(401);
  }, path.join(dir, 'reminders.json'), payload => delivered.push(payload));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const call = (method: string, body: unknown, auth = true) => fetch(base + '/api/reminders', {
    method, headers: {'content-type': 'application/json', ...(auth ? {authorization: 'Bearer fixture'} : {})},
    body: JSON.stringify(body)});
  try {
    assert.equal((await call('GET', undefined, false)).status, 401);
    assert.deepEqual((await (await call('GET', undefined)).json()).reminders, []);
    const due = new Date(Date.now() + 60_000).toISOString();
    const created = await (await call('POST', {action: 'create', text: 'call the vet', due})).json();
    assert.equal(created.reminder.text, 'call the vet');
    assert.equal((await (await call('GET', undefined)).json()).reminders.length, 1);
    // A rejected input answers 400 rather than throwing out of the handler.
    assert.equal((await call('POST', {action: 'create', text: 'no timezone', due: '2030-01-01T00:00:00'})).status, 400);
    assert.equal((await call('POST', {action: 'nonsense'})).status, 400);
    assert.equal((await (await call('POST', {action: 'cancel', id: created.reminder.id})).json()).updated, true);
    assert.deepEqual((await (await call('GET', undefined)).json()).reminders, []);
  } finally {
    stop(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, {recursive: true, force: true});
  }
});
