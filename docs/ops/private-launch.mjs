// Shared launcher: workspace identity comes only from the service environment.
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const home = process.env.HOME;
if (!home || !process.env.HERMES_HOME || process.env.TILLER_ISOLATED_CHAT !== '1') {
  throw new Error('An isolated workspace HOME and HERMES_HOME are required');
}
const clientKey = JSON.parse(readFileSync(join(home, 'model-client.json'), 'utf8')).clientKey;
const bridge = http.createServer((req,res) => {
  const upstream = http.request({socketPath:'/run/model/model.sock',path:req.url,method:req.method,headers:{...req.headers,authorization:'Bearer '+clientKey}}, r => {
    res.writeHead(r.statusCode,r.headers); r.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
const children = [];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
  bridge.close();
  setTimeout(() => process.exit(code), 2000);
}
// Hermes receives only what the gateway and the workspace tools read: never
// TILLER_TOKEN, the enrollment token, the Tiller-side Hermes key or provider
// routes from the unit environment (AUDIT-2026-09-20 §14). API_SERVER_KEY is
// the gateway's OWN inbound key and stays. Anything HERMES_* is the gateway's.
const HERMES_ENV = ['HOME','HERMES_HOME','PATH','PYTHONPATH','PYTHONDONTWRITEBYTECODE','LANG','TERM','TZ','SSL_CERT_FILE','NO_COLOR','INVOCATION_ID',
  'API_SERVER_KEY','API_SERVER_HOST','API_SERVER_PORT','API_SERVER_CORS_ORIGINS','TILLER_ISOLATED_CHAT','TILLER_STATE_DIR'];
const HERMES_ENV_PREFIXES = ['LC_','XDG_','HERMES_','TILLER_WORKSPACE_'];
function hermesEnv(source) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => HERMES_ENV.includes(key) || HERMES_ENV_PREFIXES.some(prefix => key.startsWith(prefix))));
}
function launch(bin,args,cwd,env=process.env) {
  const child = spawn(bin,args,{cwd,stdio:'inherit',env});
  children.push(child);
  child.on('error', () => stop(1));
  child.on('exit', () => stop(1));
}
bridge.listen(8663, '127.0.0.1', () => {
  // Load workspace tools from the SAME release, not a per-person source fork.
  launch('/usr/local/lib/hermes-agent/venv/bin/python',['-c',
    "import runpy; runpy.run_path('/app/docs/ops/private-tools.py', run_name='tiller_workspace_tools'); runpy.run_module('hermes_cli.main', run_name='__main__')",
    'gateway','run'],process.env.HERMES_HOME,hermesEnv(process.env));
  // The Tiller server is the credential holder; it keeps the full unit environment.
  launch('/usr/bin/node',['--import','/app/node_modules/tsx/dist/loader.mjs','/app/server/src/index.ts'],'/app');
});
for (const signal of ['SIGTERM','SIGINT']) process.on(signal, () => stop(0));
