/**
 * What `/api/events` replays to a stream that reconnects with `Last-Event-ID`.
 *
 * One global window holds the newest events of every kind, and a busy stretch rolls it over in
 * seconds: every Hermes token is its own event, and a laptop bridge re-sends its session list on
 * each change (582 pushes in 9 h, owner audit 2026-10-24). The Android away listener asks for alerts
 * only (`?only=tiller/notify`), so after any busy stretch its cursor sat below that window: every
 * reconnect was a resync with nothing replayed, and the alert it had missed was simply gone.
 *
 * Alert-class methods are therefore also kept in a window of their own, bounded by count and age.
 * A stream that asks only for alert-class methods replays from it, so its cursor only has to be
 * younger than that window; when it is not (or it names another boot), what the window still holds
 * is replayed and the ready frame says `resync`, so the listener re-reads what is pending.
 */

export type StoredEvent = { seq: number; method: string; params: unknown };

/** Methods a background listener must not lose to a busy stretch: alerts and the prompts behind them. */
export const RETAINED_METHODS: ReadonlySet<string> = new Set([
  'tiller/notify',
  'tiller/automations',
  'tiller/delivery',
  'tiller/approvalRequested',
  'tiller/approvalResolved',
  'tiller/clarifyRequested',
  'tiller/clarifyResolved',
  'tiller/inputRequested',
]);

export type ReplayRequest = {
  /** The `Last-Event-ID` the stream presented; 0 (or not a number) when it presented none. */
  lastSeen: number;
  /**
   * The boot the stream says its cursor belongs to (`?bootId=`): this process, another one, or
   * unknown (it named none). A stream that names this boot resumes even from 0 — it connected
   * before this boot's first event — where a bare 0 is a first connection.
   */
  boot: 'this' | 'other' | 'unknown';
  /** `?only=` methods; null for every method. */
  only: ReadonlySet<string> | null;
};

export type Replay = {
  /** Frames to write before the ready frame, oldest first. */
  events: StoredEvent[];
  /** The stream may have missed events this replay cannot give it: re-read state. */
  resync: boolean;
};

export type EventReplayOptions = {
  /** Events of every kind kept for an unfiltered reconnect. */
  limit?: number;
  /** Alert-class events kept for an alert-only reconnect. */
  retainedLimit?: number;
  /** How long an alert stays replayable; older alerts are stale news, not missed ones. */
  retainedMaxAgeMs?: number;
  /** An alert-class event larger than this (a file-change approval can carry whole files) is not kept for hours. */
  retainedMaxBytes?: number;
  /** At most this many alert-class events in a replay that is already incomplete (`resync`). */
  resyncReplayLimit?: number;
  now?: () => number;
};

export class EventReplay {
  private counter = 0;
  private readonly backlog: StoredEvent[] = [];
  private readonly retained: { at: number; event: StoredEvent }[] = [];
  /**
   * The newest alert-class seq the retained window no longer holds (evicted, aged out, or too
   * large to keep): every alert-class event after it is still there. 0 while nothing left.
   */
  private retainedFloor = 0;
  private readonly limit: number;
  private readonly retainedLimit: number;
  private readonly retainedMaxAgeMs: number;
  private readonly retainedMaxBytes: number;
  private readonly resyncReplayLimit: number;
  private readonly now: () => number;

  constructor(options: EventReplayOptions = {}) {
    this.limit = options.limit ?? 500;
    this.retainedLimit = options.retainedLimit ?? 500;
    this.retainedMaxAgeMs = options.retainedMaxAgeMs ?? 12 * 60 * 60_000;
    this.retainedMaxBytes = options.retainedMaxBytes ?? 16 * 1024;
    this.resyncReplayLimit = options.resyncReplayLimit ?? 100;
    this.now = options.now ?? Date.now;
  }

  /** The newest event's seq: where a ready frame says this boot's counter stands. */
  get seq(): number {
    return this.counter;
  }

  /** Stamp one event, remember it, and hand back its wire JSON (serialised once, here). */
  record(method: string, params: unknown): { event: StoredEvent; data: string } {
    const event: StoredEvent = { seq: ++this.counter, method, params };
    const data = JSON.stringify(event);
    this.backlog.push(event);
    if (this.backlog.length > this.limit) this.backlog.shift();
    if (RETAINED_METHODS.has(method)) {
      if (data.length > this.retainedMaxBytes) {
        this.retainedFloor = Math.max(this.retainedFloor, event.seq);
      } else {
        this.retained.push({ at: this.now(), event });
        if (this.retained.length > this.retainedLimit) this.retainedFloor = this.retained.shift()!.event.seq;
      }
    }
    return { event, data };
  }

  private prune(): void {
    const oldest = this.now() - this.retainedMaxAgeMs;
    while (this.retained.length && this.retained[0].at < oldest) this.retainedFloor = this.retained.shift()!.event.seq;
  }

  replay({ lastSeen, boot, only }: ReplayRequest): Replay {
    const cursor = lastSeen > 0 ? lastSeen : 0;
    // A first connection starts at the ready frame; there is nothing it missed.
    if (cursor === 0 && boot === 'unknown') return { events: [], resync: false };
    const wanted = (event: StoredEvent) => !only || only.has(event.method);
    // Sequence numbers restart with every boot: a cursor from another boot, or one ahead of this
    // boot's counter, has seen nothing of this boot.
    const sameBoot = boot !== 'other' && cursor <= this.counter;
    if (only && only.size > 0 && [...only].every((method) => RETAINED_METHODS.has(method))) {
      this.prune();
      const from = sameBoot ? cursor : 0;
      const events = this.retained.filter(({ event }) => event.seq > from && wanted(event)).map(({ event }) => event);
      const resync = !sameBoot || from < this.retainedFloor;
      return { events: resync ? events.slice(-this.resyncReplayLimit) : events, resync };
    }
    const resync = !sameBoot || (this.backlog.length > 0 && cursor < this.backlog[0].seq - 1);
    return { events: resync ? [] : this.backlog.filter((event) => event.seq > cursor && wanted(event)), resync };
  }
}
