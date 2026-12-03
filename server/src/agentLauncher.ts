import { spawnSync } from 'node:child_process';

const capability = new Map<string, boolean>();
/**
 * The unified CLI must both advertise `ai run <profile>` and actually run the
 * profile with a piped stdin: Tiller drives engines over stdio, and an adapter
 * that answers "stdin is not a terminal" (seen with `ai run codex`, 2026-09)
 * would otherwise be chosen and crash on every spawn. Probed once per profile.
 */
function supportsRun(command: string, profile: string): boolean {
  const key = `${command}\u0000${profile}`;
  if (!capability.has(key)) {
    const help = spawnSync(command, ['--help'], { encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024 });
    let ok = help.status === 0 && /ai run <profile>/.test(help.stdout ?? '');
    if (ok) {
      const probe = spawnSync(command, ['run', profile, '--', '--version'], { encoding: 'utf8', input: '', timeout: 8000, maxBuffer: 128 * 1024 });
      ok = probe.status === 0;
      if (!ok) console.error(`[launcher] ${command} run ${profile} cannot run non-interactively (${(probe.stderr ?? '').trim().split('\n')[0] || 'exit ' + probe.status}); using the host ${profile} wrapper`);
    }
    capability.set(key, ok);
  }
  return capability.get(key)!;
}

/** Select a launcher, never an alternate model. Explicit configuration wins.
 * Some hosts have an unrelated status utility named ai; do not execute it as
 * a session manager. Without the unified CLI, use the host's engine wrapper. */
export function agentLaunch(
  engine: 'claude' | 'codex', args: string[],
  env: NodeJS.ProcessEnv = process.env, supports: (command: string, profile: string) => boolean = supportsRun,
): { command: string; args: string[] } {
  const prefix = 'TILLER_' + engine.toUpperCase();
  const binary = env[prefix + '_BIN'];
  if (binary) return { command: binary, args };
  const ai = env.TILLER_AI_BIN ?? 'ai';
  const profile = env[prefix + '_PROFILE'] ?? engine;
  if (env.TILLER_AI_BIN || env[prefix + '_PROFILE'] || supports(ai, profile)) {
    return { command: ai, args: ['run', env[prefix + '_PROFILE'] ?? engine, '--', ...args] };
  }
  return { command: engine, args };
}
