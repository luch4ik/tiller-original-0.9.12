import { randomUUID } from 'node:crypto';
import type { Express, RequestHandler } from 'express';
import { readJsonState, writeJsonAtomic } from './stateFile.js';

type Reminder = { id: string; text: string; due: number; state: 'pending' | 'due' | 'dismissed' | 'cancelled'; notified?: number };
/** What a delivery attempt reports: `false` (or a promise of it) means no channel took the alert; anything else counts as delivered. */
type Delivery = unknown;
export class ReminderStore {
  private rows: Reminder[];
  /** Reminders whose asynchronous delivery has not settled; a tick must not send them twice. */
  private sending = new Set<string>();
  constructor(private file: string, private now = Date.now) {
    // A damaged file is quarantined, not fatal: this store loads at boot, so a
    // throw here was a systemd crash loop instead of an empty reminder list.
    this.rows = readJsonState(file, (rows) => {
      if (!Array.isArray(rows) || rows.some(r => !r || typeof r.id !== 'string' || typeof r.text !== 'string' || !Number.isFinite(r.due) || !['pending','due','dismissed','cancelled'].includes(r.state))) throw new Error('Invalid reminder store');
      return rows as Reminder[];
    }, 'reminders') ?? [];
  }
  private save() { writeJsonAtomic(this.file, this.rows); }
  list() { return this.rows.filter(r => r.state === 'pending' || r.state === 'due').map(r => ({ ...r })).sort((a,b) => a.due-b.due); }
  act(input: any) {
    if (input?.action === 'list') return { reminders: this.list() };
    if (input?.action === 'create') {
      if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 1000) throw new Error('Reminder text must be 1–1000 characters');
      if (typeof input.due !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(input.due)) throw new Error('Due time must include a timezone offset');
      const due = Date.parse(input.due);
      if (!Number.isFinite(due) || due <= this.now() || due > this.now()+366*86400000) throw new Error('Due time must be in the next year');
      if (this.list().length >= 100) throw new Error('Maximum 100 active reminders');
      // Bound history; never discard pending or undismissed reminders.
      this.rows = this.rows.filter(r => r.state === 'pending' || r.state === 'due' || r.due > this.now()-30*86400000);
      const row: Reminder = { id: randomUUID(), text: input.text.trim(), due, state: 'pending' };
      this.rows.push(row); this.save(); return { reminder: { ...row }, delivery: 'Notification while Tiller is connected. Due reminders persist until dismissed; offline delivery is not guaranteed.' };
    }
    if (!['cancel','dismiss'].includes(input?.action)) throw new Error('Use create, list, cancel or dismiss');
    const row = this.rows.find(r => r.id === input.id);
    if (!row) throw new Error('Reminder not found');
    row.state = input.action === 'cancel' ? 'cancelled' : 'dismissed'; this.save(); return { updated: true };
  }
  /**
   * Fire due reminders. A reminder counts as notified only once a channel
   * took it: `deliver` returning `false` (or a promise resolving to it), or
   * throwing, leaves it due and the next tick retries. It used to be stamped
   * notified whatever happened, so a reminder that fell due with no device
   * reachable was silently spent.
   */
  tick(deliver: (r: Reminder) => Delivery) {
    for (const row of this.rows) {
      if (row.state === 'pending' && row.due <= this.now()) { row.state = 'due'; this.save(); }
      if (row.state !== 'due' || row.notified || this.sending.has(row.id)) continue;
      // At-least-once scheduling: crash before save may repeat the stable tag.
      const outcome = deliver({ ...row });
      if (!(outcome instanceof Promise)) {
        if (outcome !== false) { row.notified = this.now(); this.save(); }
        continue;
      }
      this.sending.add(row.id);
      void outcome.then(
        (delivered) => { if (delivered !== false) this.markNotified(row.id); },
        (error) => console.error(`[reminders] delivery of ${row.id} failed; retrying: ${(error as Error)?.message ?? error}`),
      ).finally(() => this.sending.delete(row.id));
    }
  }
  private markNotified(id: string) {
    const row = this.rows.find(r => r.id === id);
    if (!row || row.state !== 'due' || row.notified) return;
    row.notified = this.now();
    try { this.save(); }
    catch (error) { console.error(`[reminders] could not record delivery of ${id}; it may repeat: ${(error as Error).message}`); }
  }
}
export function registerReminders(app: Express, auth: RequestHandler, file: string, notify: (payload: {title:string;body:string;tag:string}) => Delivery) {
  const store = new ReminderStore(file);
  app.get('/api/reminders', auth, (_req,res) => res.set('Cache-Control','no-store').json({ reminders:store.list() }));
  app.post('/api/reminders', auth, (req,res) => {
    try { res.set('Cache-Control','no-store').json(store.act(req.body)); }
    catch(e) { res.status(400).json({error:(e as Error).message}); }
  });
  const tick = () => { try { store.tick(r => notify({title:'Tiller reminder',body:r.text,tag:'reminder-'+r.id})); } catch { console.error('[reminders] delivery/store check failed; retrying'); } };
  const timer = setInterval(tick, 5000); timer.unref();
  return () => clearInterval(timer);
}
