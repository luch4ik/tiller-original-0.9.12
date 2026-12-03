import type { Express, RequestHandler, Response } from 'express';
import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DesktopHub, HEARTBEAT_MS, TOPIC_PATTERN, desktopMessage, desktopModels,
  encodeFrame, routeSlug, type ModelRoute, type PartType, type Publication,
} from './desktopWire.js';

type Dependencies = {
  auth: RequestHandler;
  websocketAuth: (request: IncomingMessage) => boolean;
  websocketUrl: (request: IncomingMessage) => string;
  rpc: (method: string, params: any) => Promise<any>;
  models: () => Promise<{ models: ModelRoute[]; suggested: ModelRoute | null }>;
};

/** Frozen desktop transport over the same engine dispatcher as /api/rpc. */
export class DesktopAdapter {
  readonly hub = new DesktopHub();
  private activeTurns = new Map<string, string>();
  private texts = new Map<string, string>();
  private ws: WebSocketServer | null = null;

  constructor(private readonly dependencies: Dependencies) {}

  /** Feed only observed Tiller notifications; no synthetic agent outcomes. */
  notification(method: string, p: any): void {
    const conversationId = p?.threadId ?? p?.params?.threadId;
    if (typeof conversationId !== 'string') return;
    if (method === 'turn/started' && typeof p?.turn?.id === 'string') {
      this.activeTurns.set(conversationId, p.turn.id);
    }
    const turnId = p?.turnId ?? p?.turn?.id ?? this.activeTurns.get(conversationId);
    if (typeof turnId !== 'string') return;
    if (this.hub.isComplete(conversationId, turnId)) return;
    this.hub.ensure(conversationId, turnId);
    if (method === 'turn/completed') {
      const status = p?.turn?.status;
      if (status !== 'completed') {
        const error = p?.turn?.error;
        this.hub.item(conversationId, turnId, {
          conversation_id: conversationId, status,
          error: typeof error === 'string' ? error : error?.message ?? `Turn ${status ?? 'ended without a success status'}`,
        });
      }
      this.hub.done(conversationId, turnId);
      this.activeTurns.delete(conversationId);
      for (const key of this.texts.keys()) if (key.startsWith(`${conversationId}/${turnId}/`)) this.texts.delete(key);
      return;
    }
    if (method === 'turn/diff/updated') {
      this.hub.item(conversationId, turnId, {
        conversation_id: conversationId, path: p.path ?? null,
        message: desktopMessage(`${turnId}-diff`, String(p.diff ?? ''), 'diff'),
      });
      return;
    }
    if (method === 'turn/plan/updated') {
      this.hub.item(conversationId, turnId, {
        conversation_id: conversationId, plan: p.plan,
        message: desktopMessage(`${turnId}-plan`, (p.plan ?? []).map((step: any) => `${step.status}: ${step.step}`).join('\n'), 'plan'),
      });
      return;
    }
    if (method === 'tiller/approvalRequested' || method === 'tiller/clarifyRequested') {
      this.hub.item(conversationId, turnId, {
        conversation_id: conversationId, status: 'waiting_for_input',
        message: desktopMessage(`request-${p.id}`, p.question ?? p.params?.command ?? 'Approval required in Tiller.', 'text'),
        approval: p,
      });
      return;
    }
    const item = p.item;
    let kind: PartType = 'text';
    let text: string | undefined;
    const id = item?.id ?? p.itemId;
    if (typeof id !== 'string') return;
    const key = `${conversationId}/${turnId}/${id}`;
    if (method.endsWith('/delta') || method.endsWith('/outputDelta') || method.endsWith('TextDelta')) {
      kind = method.includes('reasoning') ? 'reasoning' : method.includes('commandExecution') ? 'exec' : 'text';
      text = (this.texts.get(key) ?? '') + (typeof p.delta === 'string' ? p.delta : '');
    } else if (method === 'item/started' || method === 'item/completed') {
      switch (item?.type) {
        case 'agentMessage': text = item.text; break;
        case 'reasoning': kind = 'reasoning'; text = (item.summary ?? item.content ?? []).map((part: any) => typeof part === 'string' ? part : part.text ?? '').join('\n'); break;
        case 'commandExecution': kind = 'exec'; text = `${item.command ?? ''}\n${item.aggregatedOutput ?? ''}`; break;
        case 'fileChange': kind = 'diff'; text = (item.changes ?? []).map((change: any) => `${change.path}\n${change.diff ?? ''}`).join('\n'); break;
        default: return;
      }
    }
    if (typeof text !== 'string') return;
    this.texts.set(key, text);
    const success = method === 'item/completed' && item?.status !== 'failed' && (item?.exitCode == null || item.exitCode === 0);
    this.hub.item(conversationId, turnId, {
      conversation_id: conversationId, status: item?.status ?? 'in_progress',
      message: desktopMessage(id, text, kind, success),
      ...(item?.exitCode != null ? { outcome: { exit_code: item.exitCode } } : {}),
    });
  }

  routes(app: Express): void {
    const { auth, models, rpc } = this.dependencies;
    app.get('/api/celsius/ws/user', auth, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ websocket_url: this.dependencies.websocketUrl(req) });
    });
    app.get('/api/desktop/models', auth, async (_req, res) => {
      res.json(desktopModels(await models()));
    });
    app.post('/api/f/conversation/prepare', auth, (_req, res) => res.json({}));
    app.post('/api/f/conversation', auth, async (req, res) => {
      try {
        const body = req.body ?? {};
        const catalogue = await models();
        const selected = typeof body.model === 'string'
          ? catalogue.models.find(route => routeSlug(route) === body.model)
          : catalogue.suggested;
        if (!selected) throw new Error(`Exact model route unavailable: ${String(body.model ?? '(no configured default)')}`);
        const userMessages = (Array.isArray(body.messages) ? body.messages : []).filter((message: any) => message.author?.role === 'user');
        const parts = userMessages.at(-1)?.content?.parts;
        if (!Array.isArray(parts) || !parts.length || parts.some(part => typeof part !== 'string')) {
          throw new Error('This desktop submit path requires text parts. Attachments must use Tiller upload first.');
        }
        const route = selected.provider === 'hermes' || selected.provider === 'claude'
          ? { engine: selected.provider, ...(selected.provider === 'hermes' && selected.id !== 'hermes-agent' ? { model: selected.id } : {}) }
          : { model: selected.id, modelProvider: selected.provider };
        let conversationId = body.conversation_id;
        if (conversationId == null) {
          const started = await rpc('thread/start', { ...route, approvalPolicy: 'on-request' });
          conversationId = started?.thread?.id;
        } else {
          const engine = String(conversationId).startsWith('hermes-') ? 'hermes'
            : String(conversationId).startsWith('claude-') ? 'claude' : 'codex';
          const selectedEngine = selected.provider === 'hermes' || selected.provider === 'claude' ? selected.provider : 'codex';
          if (engine !== selectedEngine) throw new Error(`Conversation belongs to ${engine}; selected route belongs to ${selectedEngine}. Start a new conversation.`);
          await rpc('thread/resume', { threadId: conversationId, ...route });
        }
        if (typeof conversationId !== 'string') throw new Error('Engine returned no conversation id.');
        const started = await rpc('turn/start', {
          threadId: conversationId, input: parts.map(text => ({ type: 'text', text })),
          ...(selected.provider !== 'hermes' && selected.provider !== 'claude' ? { model: selected.id } : {}),
        });
        const turnId = started?.turn?.id;
        if (typeof turnId !== 'string') throw new Error('Engine returned no turn id; inspect the thread before retrying.');
        if (!this.hub.isComplete(conversationId, turnId)) this.activeTurns.set(conversationId, turnId);
        this.hub.ensure(conversationId, turnId);
        // Captured client sets its completion owner to WS on this event and
        // ignores SSE EOF after handoff. All agent items are retained for WS.
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.end(encodeFrame(this.hub.handoff(conversationId, turnId)));
      } catch (error) {
        res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
      }
    });
    app.post('/api/f/conversation/resume', auth, (req, res) => {
      const conversationId = req.body?.conversation_id;
      const turnId = req.body?.turn_exchange_id ?? req.body?.turn_id;
      if (typeof conversationId !== 'string' || typeof turnId !== 'string') {
        res.status(400).json({ error: 'conversation_id and turn_exchange_id are required.' });
        return;
      }
      this.resumeSse(this.hub.topicId(conversationId, turnId), res);
    });
    app.post('/api/stop_conversation', auth, async (req, res) => {
      try {
        const threadId = req.body?.conversation_id;
        const turnId = req.body?.turn_id ?? this.activeTurns.get(threadId);
        if (!threadId || !turnId) throw new Error('No known live turn to interrupt.');
        await rpc('turn/interrupt', { threadId, turnId });
        res.json({ ok: true });
      } catch (error) { res.status(502).json({ error: (error as Error).message }); }
    });
  }

  private resumeSse(topicId: string, res: Response): void {
    const history = this.hub.subscribe(topicId, '0');
    if (!history.recovered) {
      res.status(410).json({ error: 'Stream retention expired. Reload the persisted conversation.' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.flushHeaders();
    const send = (publication: Publication) => {
      if (publication.topic_id !== topicId || res.writableEnded) return;
      const payload = publication.payload.payload;
      if (payload.type === 'stream-item') res.write(payload.encoded_item);
      if (payload.type === 'done') res.end();
    };
    this.hub.on('publication', send);
    const heartbeat = setInterval(() => res.write('event: heartbeat\ndata: {}\n\n'), HEARTBEAT_MS);
    res.on('close', () => { clearInterval(heartbeat); this.hub.off('publication', send); });
    for (const publication of history.catchups) send(publication);
  }

  /**
   * `elsewhere` names upgrade paths another listener owns. Node runs every
   * 'upgrade' listener, so ending the socket here would kill a route this
   * adapter has never heard of; deferring instead lets that listener run.
   */
  attach(server: Server, elsewhere: (pathname: string) => boolean = () => false): void {
    const ws = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
    this.ws = ws;
    server.on('upgrade', (req, socket, head) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (pathname !== '/api/celsius/ws') {
        if (elsewhere(pathname)) return;
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return;
      }
      if (!this.dependencies.websocketAuth(req)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return;
      }
      ws.handleUpgrade(req, socket, head, client => ws.emit('connection', client, req));
    });
    ws.on('connection', client => {
      const subscriptions = new Set<string>();
      const send = (value: unknown) => { if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(value)); };
      const publication = (message: Publication) => { if (subscriptions.has(message.topic_id)) send([message]); };
      this.hub.on('publication', publication);
      send([]); // Immediate activity, before the first client command.
      const beat = () => {
        for (const topicId of subscriptions) {
          const payload = this.hub.heartbeat(topicId);
          if (payload) send([{ type: 'message', topic_id: topicId, payload }]);
        }
        if (!subscriptions.size) send([]);
      };
      const heartbeat = setInterval(beat, HEARTBEAT_MS);
      client.on('message', raw => {
        try {
          const commands: unknown = JSON.parse(raw.toString());
          if (!Array.isArray(commands)) throw new Error('Client commands must be an array.');
          for (const value of commands) {
            const { id, command } = value ?? {};
            if (typeof id !== 'number' || !Number.isSafeInteger(id) || !command) throw new Error('Invalid pubsub command.');
            if (command.type === 'connect' || command.type === 'presence') {
              send([{ id, reply: { type: command.type } }]); continue;
            }
            if (typeof command.topic_id !== 'string' || !TOPIC_PATTERN.test(command.topic_id)) throw new Error('Invalid conversation topic.');
            if (command.type === 'subscribe') {
              const reply = this.hub.subscribe(command.topic_id, command.offset);
              if (reply.recovered) subscriptions.add(command.topic_id);
              send([{ id, reply }]);
              beat();
            } else if (command.type === 'unsubscribe') {
              subscriptions.delete(command.topic_id);
              send([{ id, reply: { type: 'unsubscribe', topic_id: command.topic_id } }]);
            } else throw new Error('Unknown pubsub command.');
          }
        } catch { client.close(1008, 'Invalid pubsub command'); }
      });
      client.on('error', () => client.close());
      client.on('close', () => { clearInterval(heartbeat); this.hub.off('publication', publication); });
    });
  }

  close(): void {
    for (const client of this.ws?.clients ?? []) client.close(1001, 'Release restart');
    this.ws?.close();
  }
}
