/**
 * Whether the owner is looking at Tiller right now. It decides whether a finished turn notifies
 * (index.ts `pushWorthy` → pushEvents.ts: a turn's end is pushed only while nobody is present).
 *
 * Any open foreground event stream used to count by itself, so a web tab left in the background,
 * or the desktop app idling on an unattended laptop, silenced every turn notification on the
 * phone. A stream now counts while its client says its owner can see it: clients that can tell
 * name themselves on the stream (`/api/events?client=<id>&visible=0|1`) and report each change
 * (`POST /api/presence {client, visible}`) — the web tab from `document.visibilityState`, the
 * desktop app from window focus and recent input. A stream that names no client keeps counting
 * as before: the installed Android app (0.9.4) holds its stream open only while it is in the
 * foreground, and older web bundles cannot say. Background listeners (`?only=`, `?bg=1`) never
 * count, as before.
 */
import type { Request, Response } from 'express';

/** A client-chosen id: opaque, bounded, never echoed anywhere but this map. */
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** Reporting clients remembered; the oldest report goes first past this. */
const MAX_CLIENTS = 512;

export type StreamPresence = {
  /** False for background listeners: they hold a stream open precisely because nobody looks. */
  foreground: boolean;
  /** The reporting client this stream belongs to; null when it names none (it counts while open). */
  client: string | null;
};

export class Presence {
  private readonly clients = new Map<string, { visible: boolean; at: number }>();

  /** What an opening stream says about its watcher. A `visible` claim is its client's state now. */
  open(query: Record<string, unknown>, foreground: boolean, now = Date.now()): StreamPresence {
    const client = typeof query.client === 'string' && CLIENT_ID.test(query.client) ? query.client : null;
    if (client !== null) {
      if (query.visible === '0' || query.visible === '1') this.set(client, query.visible === '1', now);
      else if (!this.clients.has(client)) this.set(client, true, now);
    }
    return { foreground, client };
  }

  /** A client's report (`POST /api/presence`). False when it is not one. */
  report(client: unknown, visible: unknown, now = Date.now()): boolean {
    if (typeof client !== 'string' || !CLIENT_ID.test(client) || typeof visible !== 'boolean') return false;
    this.set(client, visible, now);
    return true;
  }

  /** Whether this stream means the owner is watching. */
  watching(stream: StreamPresence): boolean {
    if (!stream.foreground) return false;
    if (stream.client === null) return true;
    return this.clients.get(stream.client)?.visible ?? true;
  }

  private set(client: string, visible: boolean, now: number): void {
    this.clients.delete(client);
    this.clients.set(client, { visible, at: now });
    while (this.clients.size > MAX_CLIENTS) this.clients.delete(this.clients.keys().next().value as string);
  }
}

/** `POST /api/presence {client, visible}` — 204, or 400 for a malformed report. */
export function presenceRoute(presence: Presence) {
  return (req: Request, res: Response): void => {
    if (!presence.report(req.body?.client, req.body?.visible)) {
      res.status(400).json({ error: 'Expected {client, visible}.', code: 'invalid', retryable: false });
      return;
    }
    res.status(204).end();
  };
}
