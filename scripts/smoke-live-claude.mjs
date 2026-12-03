#!/usr/bin/env node
// Queue/cancel probe for a watched Claude session created by the caller.
// The explicit acknowledgement prevents accidental use on an owner's session.
const base = (process.env.TILLER_URL || 'http://127.0.0.1:8655').replace(/\/$/, '');
const token = process.env.TILLER_TOKEN;
const threadId = process.env.TILLER_THREAD_ID;
const acknowledged = process.env.TILLER_SMOKE_OWNS_SESSION === 'yes';

if (!token || !threadId?.startsWith('claude-') || !acknowledged) {
  throw new Error(
    'Set TILLER_TOKEN, TILLER_THREAD_ID=claude-<uuid>, and TILLER_SMOKE_OWNS_SESSION=yes.',
  );
}

async function rpc(method, params) {
  const response = await fetch(`${base}/api/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${method}: ${body?.error ?? response.status}`);
  return body.result;
}

const text = process.env.TILLER_SMOKE_TEXT || 'What is the capital of France?';
const queued = await rpc('turn/queue', {
  threadId,
  clientUserMessageId: `smoke-${Date.now()}`,
  input: [{ type: 'text', text, text_elements: [] }],
});
const queueId = queued?.queued?.id;
if (!queueId) throw new Error('Server did not return a queue id.');

const resumed = await rpc('thread/resume', { threadId });
const thread = resumed?.thread ?? {};
const row = thread.queued?.find((candidate) => candidate.id === queueId);
console.log(
  JSON.stringify({
    queueId,
    persisted: Boolean(row),
    readOnly: thread.readOnly === true,
    terminalAvailable: thread.terminal?.available === true,
  }),
);
if (!row) throw new Error('Queued message was not returned by thread/resume.');

await rpc('turn/queue/cancel', { threadId, queueId });
const afterCancel = await rpc('thread/resume', { threadId });
const stillQueued = afterCancel?.thread?.queued?.some((candidate) => candidate.id === queueId);
console.log(JSON.stringify({ queueId, cancelled: !stillQueued }));
if (stillQueued) throw new Error('Queued message remained after cancellation.');

if (process.env.TILLER_SMOKE_SEND_TO_TERMINAL === 'yes') {
  const terminalText = process.env.TILLER_SMOKE_TERMINAL_TEXT || 'Name the capital of France.';
  const sent = await rpc('turn/terminal-send', {
    threadId,
    input: [{ type: 'text', text: terminalText, text_elements: [] }],
  });
  console.log(
    JSON.stringify({
      terminalSent: sent?.terminal?.available === true,
      terminalKind: sent?.terminal?.kind ?? null,
    }),
  );
  if (sent?.terminal?.available !== true) throw new Error('Terminal injection was not acknowledged.');
}
