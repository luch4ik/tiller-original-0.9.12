/** Shared by every engine before events enter the replay backlog. */
export class TurnTiming {
  private readonly started = new Map<string, { id: unknown; at: number }>();

  stamp(method: string, params: any, now = performance.now(), wallTime = Date.now()): void {
    // Stamp before replay storage: reconnecting must not make old tools look new.
    if (method.startsWith('item/') && params && typeof params === 'object') {
      params.activityAt = wallTime;
      if (params.item && typeof params.item === 'object') {
        params.item.updatedAtMs = wallTime;
        if (method === 'item/completed') params.item.completedAtMs = wallTime;
      }
    }
    const threadId = params?.threadId;
    const turn = params?.turn;
    if (typeof threadId !== 'string' || !turn) return;
    if (method === 'turn/started') {
      // A repeated start for the same turn must not reset its clock.
      if (!this.started.has(threadId) || this.started.get(threadId)!.id !== turn.id) {
        this.started.set(threadId, { id: turn.id, at: now });
      }
    } else if (method === 'turn/completed') {
      const start = this.started.get(threadId);
      if (start?.id === turn.id && start != null) {
        turn.elapsedMs = Math.max(0, Math.round(now - start.at));
        this.started.delete(threadId);
      }
      // Without a start (e.g. an adopted turn), retain engine timing if present.
      // Leaving unknown timing absent lets older/local client clocks help.
    }
  }
}
