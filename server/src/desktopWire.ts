import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export const TOPIC_RETENTION_MS = 25 * 60_000;
export const HEARTBEAT_MS = 15_000;
export const TOPIC_PATTERN = /^conversation-.+$/;
export const PART_TYPES = ['text', 'image', 'diff', 'reasoning', 'exec', 'code', 'title', 'plan'] as const;
export type PartType = typeof PART_TYPES[number];
export type SseFrame = { event?: string; data: unknown };

/** Captured Qot semantics: a DONE literal is skipped, never a transport stop. */
export function parseDesktopFrame(frame: string): SseFrame | null {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (event === 'heartbeat' || !data.length) return null;
  try { return { ...(event ? { event } : {}), data: JSON.parse(data.join('\n')) }; }
  catch { return null; }
}

export class DesktopSseParser {
  private buffer = '';
  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let boundary: RegExpExecArray | null;
    while ((boundary = /\r\n\r\n|\n\n/.exec(this.buffer))) {
      const frame = parseDesktopFrame(this.buffer.slice(0, boundary.index));
      this.buffer = this.buffer.slice(boundary.index + boundary[0].length);
      if (frame) frames.push(frame);
    }
    return frames;
  }
}

export function encodeFrame(data: unknown, event = 'delta'): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Random base is sampled once per policy, as in frozen HCn/UCn. */
export function reconnectPolicy(background: boolean, random = Math.random) {
  const base = background ? 2000 + random() * 8000 : 1000 + random() * 4000;
  const retries = background ? 5 : 20;
  return {
    maxRetries: retries,
    delay: (attempt: number): number | null => attempt >= 0 && attempt < retries
      ? base * (background ? 2 : 1.5) ** attempt : null,
  };
}

export type Envelope = {
  type: 'conversation-turn-stream';
  payload: { conversation_id: string; turn_id: string } & (
    | { type: 'done' | 'heartbeat' }
    | { type: 'stream-item'; encoded_item: string; stream_item_id: string; parent_stream_item_id: string | null }
  );
};
export type Publication = { offset: string; payload: Envelope; topic_id: string; type: 'message' };
type Topic = {
  conversationId: string; turnId: string; updatedAt: number; offset: number;
  parent: string | null; messages: Publication[]; completed: boolean;
};

/** One retained history feeds live WS, catchups and resumed SSE alike. */
export class DesktopHub extends EventEmitter {
  private topics = new Map<string, Topic>();
  constructor(private readonly now: () => number = Date.now, private readonly id: () => string = randomUUID) { super(); }

  topicId(conversationId: string, turnId: string): string {
    return `conversation-${conversationId}-turn-${turnId}`;
  }

  isComplete(conversationId: string, turnId: string): boolean {
    return this.topics.get(this.topicId(conversationId, turnId))?.completed === true;
  }

  ensure(conversationId: string, turnId: string): string {
    this.prune();
    const id = this.topicId(conversationId, turnId);
    if (!this.topics.has(id)) this.topics.set(id, {
      conversationId, turnId, updatedAt: this.now(), offset: 0, parent: null, messages: [], completed: false,
    });
    return id;
  }

  private publish(topicId: string, payload: Envelope['payload']): Publication {
    const topic = this.topics.get(topicId);
    if (!topic) throw new Error('Conversation stream expired; reload its persisted history.');
    const message: Publication = {
      type: 'message', topic_id: topicId, offset: String(++topic.offset),
      payload: { type: 'conversation-turn-stream', payload },
    };
    topic.updatedAt = this.now();
    topic.messages.push(message);
    this.emit('publication', message);
    return message;
  }

  item(conversationId: string, turnId: string, data: unknown, event = 'delta'): Publication {
    const topicId = this.ensure(conversationId, turnId);
    const topic = this.topics.get(topicId)!;
    if (topic.completed) throw new Error('Cannot append to a completed conversation stream.');
    const streamId = this.id();
    const parent = topic.parent;
    topic.parent = streamId;
    return this.publish(topicId, {
      type: 'stream-item', conversation_id: conversationId, turn_id: turnId,
      encoded_item: encodeFrame(data, event), stream_item_id: streamId, parent_stream_item_id: parent,
    });
  }

  done(conversationId: string, turnId: string): void {
    const topicId = this.ensure(conversationId, turnId);
    const topic = this.topics.get(topicId)!;
    if (topic.completed) return;
    this.item(conversationId, turnId, { type: 'message_stream_complete', conversation_id: conversationId }, 'last');
    topic.completed = true;
    this.publish(topicId, { type: 'done', conversation_id: conversationId, turn_id: turnId });
  }

  heartbeat(topicId: string): Envelope | null {
    const topic = this.topics.get(topicId);
    if (topic && !topic.completed) topic.updatedAt = this.now();
    return topic ? { type: 'conversation-turn-stream', payload: {
      type: 'heartbeat', conversation_id: topic.conversationId, turn_id: topic.turnId,
    } } : null;
  }

  subscribe(topicId: string, offset?: string) {
    this.prune();
    const topic = this.topics.get(topicId);
    const numeric = offset === undefined ? 0 : Number(offset);
    const recovered = Boolean(topic && Number.isSafeInteger(numeric) && numeric >= 0 && numeric <= topic.offset);
    return {
      type: 'subscribe' as const, topic_id: topicId, recovered,
      ...(topic ? { last_offset: String(topic.offset) } : {}),
      catchups: recovered ? topic!.messages.filter(message => Number(message.offset) > numeric) : [],
    };
  }

  handoff(conversationId: string, turnId: string) {
    return { type: 'stream_handoff', turn_exchange_id: turnId, options: [
      { type: 'resume_sse_endpoint' },
      { type: 'subscribe_ws_topic', topic_id: this.ensure(conversationId, turnId) },
    ] };
  }

  prune(): void {
    for (const [id, topic] of this.topics) {
      if (this.now() - topic.updatedAt >= TOPIC_RETENTION_MS) this.topics.delete(id);
    }
  }
}

export type ModelRoute = { id: string; label: string; provider: string | null; upstream?: string };
export function routeSlug(route: ModelRoute): string {
  return `${route.provider ?? 'codex'}::${route.id}`;
}

export function desktopModels(catalogue: { models: ModelRoute[]; suggested: ModelRoute | null }) {
  return {
    categories: [], default_model_slug: catalogue.suggested ? routeSlug(catalogue.suggested) : null,
    internal_groups: [], slider_settings: [], versions: [], workspace_model_policy: null,
    models: catalogue.models.map(model => ({
      ...model, slug: routeSlug(model), title: model.label,
      description: `${model.provider ?? 'codex'} / ${model.id}${model.upstream ? ` / ${model.upstream}` : ''}`,
      defaultThinkingEffort: null,
    })),
  };
}

/** Message shape consumed by captured gCn/mCn. Tool and reasoning content
 * keeps its source kind in metadata; no event manufactures execution success. */
export function desktopMessage(id: string, text: string, kind: PartType, completed = false) {
  return {
    id, author: { role: kind === 'exec' ? 'tool' : 'assistant', ...(kind === 'exec' ? { name: 'terminal' } : {}) },
    content: { content_type: 'text', parts: [text] },
    channel: kind === 'reasoning' || kind === 'plan' ? 'analysis' : 'final',
    status: completed ? 'finished_successfully' : 'in_progress',
    end_turn: false, metadata: { tiller_part_type: kind },
  };
}
