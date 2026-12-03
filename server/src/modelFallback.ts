/**
 * When a turn dies on the provider (balance, key, quota, overload), offer the
 * routes that answer a live ping through the proxy right now — in the owner's
 * preference order — so the client can resend on the same thread with `model`.
 * Read-only evidence: a ping that succeeded seconds ago, never a guarantee.
 */
export type Alternative = { model: string; label: string; ms: number };
/** One family the owner would accept, with the proxy ids that may serve it:
 * the same model is reachable under several ids that route to different
 * pools (`oai/…` vs `openai/…` vs bare), and only a ping says which is live. */
export type Candidate = { label: string; ids: readonly string[] };

/** Owner order; override with TILLER_FALLBACK_CANDIDATES="Label=id|id,Label=id". */
export const DEFAULT_CANDIDATES: readonly Candidate[] = Object.freeze([
  { label: 'GPT-6', ids: ['openai/gpt-6-astra', 'gpt-6-astra'] },
  // The Bedrock lanes went with their AWS credentials (revoked 2026-09-21);
  // offering one only produced a chip that could never answer.
  { label: 'Opus 5', ids: ['anthropic/claude-opus-5', 'claude-opus-5'] },
  { label: 'Sonnet 5', ids: ['anthropic/claude-sonnet-5', 'claude-sonnet-5'] },
  // The oai/ lanes inject reasoning effort themselves and refuse tool definitions
  // with it, so they only ever pass the plain probe (digest), never chat.
  { label: 'GPT-5.6', ids: ['oai/gpt-5.6-sol', 'oai/gpt-5.6-luna', 'openai/gpt-5.6-sol', 'gpt-5.6-sol'] },
  // V4.1-Flash-1017 only: DeepSeek's own pool first, then the dated aggregator lanes.
  { label: 'DeepSeek 4.1 (pool)', ids: ['deepseek-flash', 'deepseek/deepseek-v4.1-flash-1017', 'volcengine/deepseek-v4-1-flash-261017'] },
]);

export function parseCandidates(spec: string | undefined): readonly Candidate[] {
  if (!spec?.trim()) return DEFAULT_CANDIDATES;
  const rows: Candidate[] = [];
  for (const part of spec.split(',')) {
    const eq = part.indexOf('=');
    const label = (eq >= 0 ? part.slice(0, eq) : part).trim();
    const ids = (eq >= 0 ? part.slice(eq + 1) : part).split('|').map((s) => s.trim())
      .filter((id) => id && !/[\s\x00-\x1f]/.test(id) && id.length <= 200);
    if (label && ids.length) rows.push({ label, ids });
  }
  return rows.length ? rows : DEFAULT_CANDIDATES;
}

/** Provider-side refusals a different route can get past: capacity and
 * credentials, a model the route no longer serves (the proxy's 400 "model …
 * does not exist"), and a model that went silent mid-turn. Route-lock
 * mismatches, cancellations and lost streams are not on this list on purpose. */
const CAPACITY = /insufficient balance|insufficient_quota|\bquota\b|\b40[123]\b|invalid[ _-]?api[ _-]?key|authentication_error|unauthori[sz]ed|permission_error|\b429\b|rate[ _-]?limit|too many requests|overloaded|exhausted|cooldown|\b50[234]\b|bad gateway|service unavailable|gateway timeout|billing|payment required|credit|model[ _-]not[ _-]found|\bmodel\b[^\n]{0,120}?\b(?:does not exist|not exist|is not available|is not supported)|no such model|unknown model|unknown provider|stopped responding/i;
export function isUpstreamCapacityError(message: unknown): boolean {
  return typeof message === 'string' && CAPACITY.test(message);
}

type Probe = { id: string; ok: boolean; ms: number; reason?: string };
/** `chat` mirrors what a hermes turn sends (a tool definition, and reasoning
 * effort on OpenAI-style ids); `plain` is a bare completion, what a tools-off
 * run (the daily digest) needs. A lane can pass one and fail the other. */
export type ProbeMode = 'chat' | 'plain';
const OPENAI_STYLE = /^(oai|openai)\/|^gpt-|^o\d/;
export function probeBody(id: string, mode: ProbeMode): Record<string, unknown> {
  const body: Record<string, unknown> = { model: id, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false };
  if (mode === 'chat') {
    body.tools = [{ type: 'function', function: { name: 'noop', description: 'does nothing', parameters: { type: 'object', properties: {} } } }];
    body.tool_choice = 'auto';
    if (OPENAI_STYLE.test(id)) body.reasoning_effort = 'medium';
  }
  return body;
}
/** Slow lanes answer in 5–9 s (measured 2026-09-18); an 8 s cut-off called them dead. */
export const PROBE_TIMEOUT_MS = 15_000;
/** Completions in flight at once. A capacity failure used to fire one per
 * candidate id together (thirteen) into a proxy that was already short. */
export const PROBE_CONCURRENCY = 3;
const OK_TTL_MS = 60_000;
const FAIL_TTL_MS = 20_000;
const cache = new Map<string, { at: number; probe: Probe }>();
const healthCache = new Map<string, { at: number; dry: Set<string> }>();

/** Namespace, punctuation and a version/date suffix aside, the same model:
 * the proxy answers `deepseek-v4.1-flash` as `deepseek-v4-1-flash-260910`. */
export function sameModel(requested: string, answered: unknown): boolean {
  if (typeof answered !== 'string' || !answered.trim()) return true; // nothing to compare
  const tail = (id: string) => (id.toLowerCase().split('/').at(-1) ?? '').replace(/^us[.]/, '').replace(/[._:]/g, '-');
  const want = tail(requested);
  const got = tail(answered);
  return got.startsWith(want) || want.startsWith(got);
}

/** A 200 is not an answer: it needs a reply (text, a tool call, reasoning, or
 * a reply cut off by the tiny budget) from the model that was asked. */
function answerProblem(id: string, body: any): string | null {
  const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
  const message = choice?.message;
  const replied = [message?.content, message?.reasoning_content, message?.reasoning].some((part) => typeof part === 'string' && part.trim())
    || (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0)
    || choice?.finish_reason === 'length';
  if (!replied) return 'empty reply';
  if (!sameModel(id, body?.model)) return `answered by ${String(body.model).slice(0, 80)}`;
  return null;
}

/** One tiny completion through the proxy; the reply must exist and come from the asked model. */
export async function probeProxyModel(
  base: string, id: string, fetchImpl: typeof fetch = fetch, timeoutMs = PROBE_TIMEOUT_MS, now: () => number = Date.now, mode: ProbeMode = 'chat',
): Promise<Probe> {
  const started = now();
  try {
    const response = await fetchImpl(base.replace(/\/$/, '') + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(probeBody(id, mode)),
    });
    const ms = now() - started;
    const body: any = await response.json().catch(() => null);
    if (response.ok) {
      const problem = answerProblem(id, body);
      return problem ? { id, ok: false, ms, reason: problem } : { id, ok: true, ms };
    }
    const reason = String(body?.detail ?? body?.error?.message ?? `HTTP ${response.status}`).slice(0, 160);
    return { id, ok: false, ms, reason };
  } catch (err) {
    return { id, ok: false, ms: now() - started, reason: (err as Error).message.slice(0, 160) };
  }
}

/**
 * Pools the proxy itself reports dry (no live keys, or its breaker open), by
 * name. A namespaced id (`anthropic/…`) names its pool; bare ids are routed
 * by rules this side cannot see, so they are always probed. Best effort: no
 * health answer means no skipping.
 */
async function dryPools(base: string, fetchImpl: typeof fetch, now: () => number): Promise<Set<string>> {
  const cached = healthCache.get(base);
  if (cached && now() - cached.at < OK_TTL_MS) return cached.dry;
  const dry = new Set<string>();
  try {
    const response = await fetchImpl(base.replace(/\/$/, '') + '/health', { redirect: 'error', signal: AbortSignal.timeout(4000) });
    const body: any = response.ok ? await response.json() : null;
    for (const [name, pool] of Object.entries<any>(body?.providers ?? {})) {
      if ((pool?.active_keys ?? 1) === 0 || pool?.circuit_breaker_open === true) dry.add(name.toLowerCase());
    }
  } catch { /* unknown health skips nothing */ }
  healthCache.set(base, { at: now(), dry });
  return dry;
}

/** Runs at most `limit` tasks at once, in submission order. */
function limiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try { return await task(); }
    finally { active -= 1; waiting.shift()?.(); }
  };
}

/** Families with at least one id that answered, preference order kept, the
 * first live id per family. Results are cached briefly per id and preferred:
 * a family with a fresh success costs no request, and the rest are probed in
 * owner order, stopping at the first live id, never more than
 * PROBE_CONCURRENCY at once. Ids in a pool the proxy reports dry are skipped. */
export async function pingableAlternatives(options: {
  base: string;
  exclude?: readonly string[];
  candidates?: readonly Candidate[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  mode?: ProbeMode;
}): Promise<Alternative[]> {
  const now = options.now ?? Date.now;
  const fetchImpl = options.fetchImpl ?? fetch;
  const mode: ProbeMode = options.mode ?? 'chat';
  const exclude = new Set((options.exclude ?? []).map(stripProxyPrefix));
  const candidates = options.candidates ?? parseCandidates(process.env.TILLER_FALLBACK_CANDIDATES);
  const dry = await dryPools(options.base, fetchImpl, now);
  const inDryPool = (id: string) => id.includes('/') && dry.has(id.split('/')[0].toLowerCase());
  const run = limiter(PROBE_CONCURRENCY);
  const cachedProbe = (id: string): Probe | null => {
    const cached = cache.get(mode + ':' + id);
    return cached && now() - cached.at < (cached.probe.ok ? OK_TTL_MS : FAIL_TTL_MS) ? cached.probe : null;
  };
  const probeId = async (id: string): Promise<Probe> => cachedProbe(id) ?? run(async () => {
    const probe = await probeProxyModel(options.base, id, fetchImpl, options.timeoutMs, now, mode);
    cache.set(mode + ':' + id, { at: now(), probe });
    return probe;
  });
  const families = await Promise.all(candidates.map(async (candidate) => {
    const ids = candidate.ids.filter((id) => !exclude.has(id) && !inDryPool(id));
    let live = ids.map(cachedProbe).find((probe) => probe?.ok) ?? null;
    for (const id of ids) {
      if (live) break;
      const probe = await probeId(id);
      if (probe.ok) live = probe;
    }
    return live ? { model: 'tiller-proxy::' + live.id, label: candidate.label, ms: live.ms } : null;
  }));
  return families.filter((f): f is Alternative => f !== null);
}

export function stripProxyPrefix(id: string): string {
  return id.startsWith('tiller-proxy::') ? id.slice('tiller-proxy::'.length) : id;
}

/** Tests only. */
export function resetAlternativeCache(): void { cache.clear(); healthCache.clear(); }
