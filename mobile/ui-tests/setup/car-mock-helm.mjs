// Mock helm for the car preview on the tiller-car emulator (docs/ops/ANDROID-AUTO.md,
// "Emulator preview"). Read-only by construction: it has no backend, binds to 127.0.0.1
// only (the emulator reaches it as 10.0.2.2), and refuses every actuation route — gates,
// switches, curtains, AC, IR, TV, actions, goodbye, and the legacy `home/*` RPCs — so a tap
// in the preview can never move anything. Screenshots must never come from an app paired
// with a real helm: taps there flip real switches and open real gates.
//
//   node mobile/ui-tests/setup/car-mock-helm.mjs [port]     (default 4199)
import http from 'node:http';

const port = Number(process.argv[2] ?? 4199);
const now = () => Date.now();
const lightSwitch = (gangs) => Object.fromEntries(gangs.map((on, i) => [`switch_${i + 1}`, on]));

// The house's shape on 2026-11-28 (docs: BRIEF-COMMON), with made-up ids.
const devices = [
  { id: 'preview-main-light', name: 'Main light', online: true, power: 'on', category: 'kg', status: lightSwitch([true, false]) },
  { id: 'preview-outside', name: 'Outside', online: true, power: 'off', category: 'kg', status: lightSwitch([false, false]) },
  { id: 'preview-bedroom', name: 'bedroom light', online: true, power: 'on', category: 'kg', status: lightSwitch([true]) },
  { id: 'preview-above-bed', name: 'above bed', online: true, power: 'off', category: 'kg', status: lightSwitch([false]) },
  { id: 'preview-bath-laundry', name: 'bathroom & laundry', online: true, power: 'off', category: 'kg', status: lightSwitch([false, false]) },
  { id: 'preview-kitchen-curtain', name: 'Kitchen curtain', online: true, power: 'off', category: 'kg', status: lightSwitch([false, false]) },
  { id: 'preview-curtain-2g4', name: '1 Curtain switch 2.4G', online: true, power: null, category: 'clkg', status: { control: 'stop', percent_state: 40 } },
  { id: 'preview-parking', name: 'parking', online: false, power: 'off', category: 'tdq', status: lightSwitch([false]) },
  { id: 'preview-door', name: 'Door Sensor', online: true, power: null, category: 'mcs', status: { doorcontact_state: false, battery_percentage: 87 } },
];

const ACTUATION = /^\/api\/(home|tuya\/(command|ac|ir)|tv|ir|ac|actions|away\/goodbye|scenes?)(\/|$)/;
const refuse = { error: 'Car preview helm: read-only, nothing is ever actuated.', code: 'preview', retryable: false };

const server = http.createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://preview').pathname;
  const json = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1_000_000) req.destroy(); });
  req.on('end', () => {
    console.log(`${new Date().toISOString()} ${req.method} ${path}`);
    if (path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write(`event: ready\ndata: ${JSON.stringify({ seq: 0, bootId: 'car-preview', resync: false })}\n\n`);
      const ping = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 15_000);
      req.on('close', () => clearInterval(ping));
      return;
    }
    if (req.method !== 'GET' && ACTUATION.test(path)) return json(403, refuse);
    if (path === '/api/rpc') {
      let method = '';
      try { method = String(JSON.parse(body || '{}').method ?? ''); } catch { /* not JSON */ }
      if (method.startsWith('home/')) return json(403, refuse);
      return json(200, { result: {} });
    }
    if (path === '/api/claude/sessions') return json(200, { sessions: [] });
    if (path === '/api/tuya/devices') return json(200, { devices, observedAt: now(), stale: false });
    if (path === '/api/tuya/events') return json(200, { events: [], cursor: 0 });
    if (path.startsWith('/api/tuya/shadow/')) {
      const device = devices.find(d => d.id === decodeURIComponent(path.split('/').pop() ?? ''));
      return json(device ? 200 : 404, device ? device.status : { error: 'unknown device' });
    }
    if (path === '/tiller-native.json' || path === '/tiller-native-auto.json') return json(404, { error: 'No update feed on the preview helm.' });
    if (path.startsWith('/api/')) return json(200, { result: {} });
    json(404, { error: 'Not found.' });
  });
});

server.listen(port, '127.0.0.1', () => console.log(`car mock helm listening on http://127.0.0.1:${port}`));
