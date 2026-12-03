import type { Express, RequestHandler } from 'express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AutomationError, AutomationStore, type DeviceNeeds } from './automations.js';

/** Separate from phone auth and accepted on exactly one tool endpoint. Each isolated helm gets its own key. */
export function automationKey(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, 'automation-tool.key');
  try { return readFileSync(file, 'utf8').trim(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const key = randomBytes(32).toString('hex');
  try { writeFileSync(file, key, { flag: 'wx', mode: 0o600 }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readFileSync(file, 'utf8').trim(); throw error; }
  return key;
}
export function automationToolAuth(key: string): RequestHandler {
  return (req, res, next) => {
    const presented = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const expected = Buffer.from(key);
    if (expected.length >= 32 && expected.length === presented.length && timingSafeEqual(expected, presented)) { next(); return; }
    res.status(401).json({ error: 'Automation tool authentication required.' });
  };
}
/**
 * `announce` hears each phone whose needs a rule change moved (a location rule added, paused or
 * deleted), so a listening phone starts or stops location at once instead of at its next heartbeat.
 */
export function registerAutomations(app: Express, auth: RequestHandler, store: AutomationStore, key: string,
  announce?: (deviceId: string, needs: DeviceNeeds) => void) {
  const handle = (fn: (body: any, params: Record<string, any>) => unknown): RequestHandler => (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { res.json(fn(req.body, req.params)); }
    catch (error) { res.status(error instanceof AutomationError ? error.status : 500).json({ error: error instanceof AutomationError ? error.message : 'Automation storage unavailable.' }); }
  };
  let announced = store.needsByDevice();
  /** Runs only after a successful change: a refused one changed nothing. */
  const changed = <T>(result: T): T => {
    const next = store.needsByDevice();
    for (const [deviceId, needs] of Object.entries(next)) {
      if ((announced[deviceId]?.location ?? false) !== needs.location) {
        try { announce?.(deviceId, needs); } catch { /* a listener must not fail the change */ }
      }
    }
    announced = next;
    return result;
  };
  app.get('/api/automations', auth, handle(() => store.snapshot()));
  app.post('/api/automations/devices', auth, handle(body => changed(store.register(body))));
  app.delete('/api/automations/devices/:id', auth, handle((_body, params) => changed(store.removeDevice(params.id))));
  app.post('/api/automations/events', auth, handle(body => store.ingest(body)));
  app.post('/api/automations/rules', auth, handle(body => changed(store.create(body))));
  app.post('/api/automations/rules/:id', auth, handle((body, params) => changed(store.update(params.id, body))));
  app.delete('/api/automations/rules/:id', auth, handle((_body, params) => changed(store.remove(params.id))));
  app.post('/api/automations/tool', automationToolAuth(key), handle(body => {
    switch (body?.action) {
      case 'list': return store.snapshot();
      case 'devices': return { devices: store.snapshot().devices };
      case 'create': return changed(store.create(body.rule));
      case 'update': return changed(store.update(String(body.id ?? ''), body.rule));
      case 'delete': return changed(store.remove(String(body.id ?? '')));
      default: throw new AutomationError('Choose list, devices, create, update or delete.');
    }
  }));
  const timer = setInterval(() => { try { store.tick(); } catch (error) { console.error('[automations] Scheduler failed: ' + (error as Error).message); } }, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function automationInstructions(store: AutomationStore | null, deviceId: unknown): string {
  if (!store) return '';
  const device = store.device(deviceId);
  return 'For phone automations, use the tiller_automation tool to inspect devices and persist rules. '
    + 'The owner can request any instruction you can carry out as the action, including home controls and reminders. '
    + 'Support nested all/any conditions for Bluetooth connected/disconnected, location inside/outside and time. '
    + 'Rules fire when the complete condition changes from false to true, once per transition with a cooldown. '
    + 'Use exact Bluetooth addresses from devices; never invent a phone, address, coordinate, timezone or action. '
    + 'Clarify ambiguous AND/OR groupings, place coordinates or actions before saving. Resolve named places using known context or available tools. '
    + 'An explicit request to add an automation authorizes saving it enabled; read back its exact conditions and action after the tool confirms persistence. '
    + 'Pause/resume use update enabled false/true; edit and delete also use the tool. Never substitute cron or claim success without a successful tool result. '
    + 'If no phone is registered or permissions are missing, explain which Automations setting to enable. '
    + (device ? 'This chat was sent from automation device ' + JSON.stringify({ id: device.id, label: device.label, timezone: device.timezone }) + '. '
      : 'No phone identity was supplied with this message. If exactly one phone is registered you may use it; otherwise ask which phone. ');
}
