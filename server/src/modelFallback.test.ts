import assert from 'node:assert/strict';
import test from 'node:test';
import { isUpstreamCapacityError, pingableAlternatives, parseCandidates, resetAlternativeCache, DEFAULT_CANDIDATES, probeBody, sameModel } from './modelFallback.js';

test('only provider capacity/credential failures qualify for alternatives', () => {
  for (const yes of ['API Error: 402 Insufficient Balance', 'runs → 503', '"type":"authentication_error"', 'invalid api-key', 'Provider openrouter_paid exhausted: all 3 keys on cooldown', 'Rate limit exceeded', 'overloaded_error',
    // The proxy's answer for a route it no longer serves, and a model that went silent mid-turn.
    'HTTP 400: The model `deepseek-v4.1-flash-expires-on-0910` does not exist or you do not have access to it.', '{"code":"model_not_found"}', 'The model stopped responding.']) {
    assert.equal(isUpstreamCapacityError(yes), true, yes);
  }
  for (const no of ['Hermes route mismatch: requested a, executed b. The selected route was not honored.', 'Lost the gateway run stream.', 'The gateway lost this run (restart or expiry).', 'interrupted', undefined, 42]) {
    assert.equal(isUpstreamCapacityError(no), false, String(no));
  }
});

test('alternatives are the families with a live id, in preference order, first live id wins, failed route excluded, cached briefly', async () => {
  resetAlternativeCache();
  let clock = 1_000_000;
  const calls: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = (async (url: string, init: any) => {
    if (String(url).endsWith('/health')) return new Response(JSON.stringify({ providers: {} }));
    const { model } = JSON.parse(init.body);
    calls.push(model);
    peak = Math.max(peak, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    clock += 100;
    if (model.startsWith('openai/') || model === 'gpt-6-astra') return new Response(JSON.stringify({ detail: 'Provider openrouter_paid exhausted' }), { status: 503 });
    if (model === 'anthropic/claude-opus-5') throw new Error('timeout');
    if (model === 'oai/gpt-5.6-sol') return new Response('{}', { status: 502 });
    return new Response(JSON.stringify({ model, choices: [{ message: { content: 'pong' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const first = await pingableAlternatives({ base: 'http://proxy', exclude: ['tiller-proxy::claude-sonnet-5'], fetchImpl, now: () => clock });
  // GPT-6: both ids dead. Opus 5: prefixed id times out, bare id answers. Sonnet 5: only the
  // prefixed id is left (bare excluded as the failed route) and it answers. GPT-5.6: sol 502, luna answers.
  assert.deepEqual(first.map((a) => [a.label, a.model]), [
    ['Opus 5', 'tiller-proxy::claude-opus-5'],
    ['Sonnet 5', 'tiller-proxy::anthropic/claude-sonnet-5'],
    ['GPT-5.6', 'tiller-proxy::oai/gpt-5.6-luna'],
    ['DeepSeek 4.1 (pool)', 'tiller-proxy::deepseek-flash'],
  ]);
  assert.ok(first.every((a) => a.ms >= 0));
  assert.ok(!calls.includes('claude-sonnet-5'), 'the failed route is never re-pinged');
  // A family stops at its first live id instead of spending a completion on every alias…
  assert.ok(!calls.some((id) => ['openai/gpt-5.6-sol', 'gpt-5.6-sol', 'deepseek/deepseek-v4.1-flash-1017', 'volcengine/deepseek-v4-1-flash-261017'].includes(id)), calls.join());
  // …and never more than three completions are in flight together.
  assert.ok(peak <= 3, `peak ${peak}`);
  // Cache: an immediate second call re-probes nothing.
  calls.length = 0;
  await pingableAlternatives({ base: 'http://proxy', exclude: ['claude-sonnet-5'], fetchImpl, now: () => clock });
  assert.deepEqual(calls, []);
  // After the failure TTL a family with a fresh success still costs nothing; only the
  // family with no live id at all is probed again.
  clock += 25_000;
  calls.length = 0;
  await pingableAlternatives({ base: 'http://proxy', exclude: ['claude-sonnet-5'], fetchImpl, now: () => clock });
  assert.deepEqual(calls.sort(), ['gpt-6-astra', 'openai/gpt-6-astra']);
});

test('a 200 is not an answer: the reply must exist, come from the asked model, and not sit in a pool the proxy reports dry', async () => {
  resetAlternativeCache();
  const calls: string[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    if (String(url).endsWith('/health')) return new Response(JSON.stringify({ providers: { anthropic: { active_keys: 0 }, openai: { active_keys: 3, circuit_breaker_open: true }, deepseek: { active_keys: 2 } } }));
    const { model } = JSON.parse(init.body);
    calls.push(model);
    if (model === 'gpt-6-astra') return new Response(JSON.stringify({ model: 'gpt-4o-mini', choices: [{ message: { content: 'pong' } }] }));
    if (model === 'claude-opus-5') return new Response(JSON.stringify({ choices: [] }));
    if (model === 'claude-sonnet-5') return new Response(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }));
    // The proxy's own spelling of the same model, and a reasoning reply cut off by the tiny budget.
    if (model === 'deepseek-flash') return new Response(JSON.stringify({ model: 'deepseek-flash', choices: [{ message: { content: null }, finish_reason: 'length' }] }));
    return new Response(JSON.stringify({ detail: 'cooldown' }), { status: 503 });
  }) as unknown as typeof fetch;
  const offered = await pingableAlternatives({ base: 'http://proxy', fetchImpl, now: () => 5_000_000 });
  assert.deepEqual(offered.map((a) => a.model), ['tiller-proxy::deepseek-flash']);
  // Dry pools (no keys, or breaker open) are skipped without a completion.
  assert.ok(!calls.some((id) => id.startsWith('anthropic/') || id.startsWith('openai/')), calls.join());
  assert.ok(sameModel('oai/gpt-5.6-sol', 'gpt-5.6-sol-2026-08-01'));
  assert.ok(!sameModel('claude-opus-5', 'claude-sonnet-5-20260901'));
  assert.ok(sameModel('claude-opus-5', undefined), 'no model reported is no evidence of substitution');
});

test('candidate spec parsing falls back to the owner defaults', () => {
  assert.deepEqual(parseCandidates(undefined), DEFAULT_CANDIDATES);
  assert.deepEqual(parseCandidates(' , =, bad id'), DEFAULT_CANDIDATES);
  assert.deepEqual(parseCandidates('GPT-6=openai/gpt-6-astra|gpt-6-astra, claude-opus-5'), [
    { label: 'GPT-6', ids: ['openai/gpt-6-astra', 'gpt-6-astra'] },
    { label: 'claude-opus-5', ids: ['claude-opus-5'] },
  ]);
});

test('a chat probe mirrors a hermes turn (tool + reasoning effort on OpenAI-style ids); a plain probe is a bare completion', async () => {
  const chat = probeBody('oai/gpt-5.6-sol', 'chat');
  assert.ok(Array.isArray(chat.tools) && chat.tool_choice === 'auto' && chat.reasoning_effort === 'medium');
  const opus = probeBody('anthropic/claude-opus-5', 'chat');
  assert.ok(Array.isArray(opus.tools) && !('reasoning_effort' in opus));
  const plain = probeBody('oai/gpt-5.6-sol', 'plain');
  assert.ok(!('tools' in plain) && !('reasoning_effort' in plain));
  // The two modes are cached apart: a lane that only answers bare completions is offered to the digest, not to chat.
  resetAlternativeCache();
  const fetchImpl = (async (url: string, init: any) => {
    if (String(url).endsWith('/health')) return new Response('{}');
    const body = JSON.parse(init.body);
    if (body.model === 'oai/gpt-5.6-sol') return body.tools ? new Response(JSON.stringify({ detail: 'Function tools with reasoning_effort are not supported' }), { status: 400 }) : new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), { status: 200 });
    return new Response(JSON.stringify({ detail: 'cooldown' }), { status: 503 });
  }) as unknown as typeof fetch;
  assert.deepEqual((await pingableAlternatives({ base: 'http://proxy', fetchImpl, mode: 'chat' })).map((a) => a.label), []);
  assert.deepEqual((await pingableAlternatives({ base: 'http://proxy', fetchImpl, mode: 'plain' })).map((a) => a.label), ['GPT-5.6']);
});

test('retired provider and missing service routes offer a working alternative', () => {
  assert.equal(isUpstreamCapacityError('HTTP 400: Unknown provider tiller-proxy'), true);
  assert.equal(isUpstreamCapacityError('The model or service ID tokenhub/deepseek-v4.1-flash does not exist'), true);
});
