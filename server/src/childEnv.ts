/**
 * The environment an agent child process (Claude, Codex, their probes) starts
 * with. These agents run tools on the operator's behalf, and one `env` tool
 * call prints whatever they inherited: the helm's own settings carry its
 * session-signing key (TILLER_TOKEN), the Hermes gateway key and the laptop
 * bridge secret. No agent CLI reads a TILLER_* variable — the helm consumes
 * its launcher settings itself before spawning — so none is passed on.
 */
export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (!key.startsWith('TILLER_')) env[key] = value;
  }
  return env;
}
