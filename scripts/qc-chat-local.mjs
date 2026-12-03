import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const token = randomBytes(32).toString('hex');
const state = mkdtempSync(path.join(tmpdir(), 'tiller-ui-qc-'));
const env = { ...process.env, TILLER_TOKEN: token, TILLER_PORT: '4189', TILLER_HOST: '127.0.0.1',
  TILLER_STATE_DIR: state, TILLER_CLAUDE: '0', TILLER_AI_BIN: '/bin/false',
  TILLER_HERMES_KEY: '', TILLER_HERMES_URL: 'http://127.0.0.1:1', TILLER_PROXY_URL: '', NODE_ENV: 'production' };
const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
server.stderr.on('data', chunk => {
  const text = chunk.toString();
  if (/Error|server\/src|appserver\.ts/.test(text)) console.error(text.replaceAll(token, '[redacted]'));
});
server.on('exit', (code, signal) => console.error('Isolated QC server exited:', code, signal));
try {
  for (let i = 0; i < 50; i++) {
    try { await fetch('http://127.0.0.1:4189'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  const browser = spawn('python3', ['scripts/qc-chat-polish.py'], {
    env: { ...process.env, TILLER_QC_URL: 'http://127.0.0.1:4189', TILLER_QC_TOKEN: token }, stdio: 'inherit',
  });
  const timer = setTimeout(() => browser.kill('SIGTERM'), 60_000);
  process.exitCode = await new Promise(resolve => browser.on('exit', code => resolve(code ?? 1)));
  clearTimeout(timer);
} finally { server.kill('SIGTERM'); }
