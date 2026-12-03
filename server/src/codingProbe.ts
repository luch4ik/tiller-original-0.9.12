import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agentLaunch } from './agentLauncher.js';
import { childEnv } from './childEnv.js';
import { claudeConfigured, spawnEnv } from './claude.js';

export function codingProbeArgs(engine: 'claude' | 'codex', model: string, sentinel: string): string[] {
  const prompt = 'Connectivity test. Do not use tools. Reply with exactly: ' + sentinel;
  return engine === 'claude'
    ? ['-p', prompt, '--output-format', 'json', '--max-turns', '1', '--tools', '',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
      ...(model ? ['--model', model] : [])]
    : ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
      '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', '--model', model, prompt];
}

export function codingProbeAnswered(engine: 'claude' | 'codex', output: string, sentinel: string): boolean {
  try {
    if (engine === 'claude') {
      const row = JSON.parse(output);
      return row.type === 'result' && !row.is_error && row.result?.trim() === sentinel;
    }
    const rows = output.trim().split('\n').map(line => JSON.parse(line));
    const items = rows.filter(row => row.type === 'item.completed').map(row => row.item);
    return rows.some(row => row.type === 'turn.completed') &&
      !rows.some(row => row.type === 'turn.failed' || row.type === 'error') &&
      !items.some(item => !['agent_message', 'reasoning'].includes(item?.type)) &&
      items.some(item => item?.type === 'agent_message' && item.text?.trim() === sentinel);
  } catch { return false; }
}

/** Disposable CLI invocation; never writes to an operator's existing session.
 * Proves an engine response, not upstream identity (Codex JSON omits it). */
export async function pingCodingModel(engine: 'claude' | 'codex', id: string,
  configured: (engine: 'claude' | 'codex') => boolean = candidate => candidate !== 'claude' || claudeConfigured()) {
  // `ok: null` is the third answer a probe can give: not probed. A missing
  // credential is that, never `ok: false`, which says the engine broke.
  if (!configured(engine)) {
    return { ok: null as boolean | null, ms: null as number | null,
      note: 'No credential is configured for the ' + engine + ' engine; nothing was probed.' };
  }
  const model = engine === 'claude' ? process.env.TILLER_CLAUDE_MODEL ?? '' : id;
  const sentinel = 'TILLER_' + randomUUID().replaceAll('-', '');
  const cwd = mkdtempSync(path.join(tmpdir(), 'tiller-engine-probe-'));
  const launch = agentLaunch(engine, codingProbeArgs(engine, model, sentinel));
  const started = Date.now();
  try {
    const ok = await new Promise<boolean>((resolve) => {
      const proc = spawn(launch.command, launch.args, { cwd, env: engine === 'claude' ? spawnEnv() : childEnv(),
        detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = ''; let oversized = false;
      const stop = () => { if (proc.pid) { try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already exited */ } } };
      const timer = setTimeout(stop, 45_000);
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', chunk => {
        if (output.length + chunk.length > 512_000) { oversized = true; stop(); }
        else output += chunk;
      });
      proc.stderr.resume(); // Never expose secret-bearing launcher diagnostics.
      proc.on('error', () => { clearTimeout(timer); resolve(false); });
      proc.on('close', code => {
        clearTimeout(timer);
        resolve(code === 0 && !oversized && codingProbeAnswered(engine, output, sentinel));
      });
    });
    return ok ? { ok: true, ms: Date.now() - started, note: 'Engine responded; upstream model identity not attested' }
      : { ok: false, ms: Date.now() - started, error: 'Engine check failed or timed out; no valid test response' };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
