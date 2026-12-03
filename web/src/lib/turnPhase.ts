/**
 * What the open turn is doing right now, in one line — the status line under
 * the live turn.
 *
 * It replaces "Working · waiting for the next update", which said nothing
 * about phase or time and never escalated: a model that had stopped
 * responding looked exactly like one that was thinking, for up to twenty
 * minutes. Every phase here names what is happening, and silence is a phase
 * of its own that offers a way out.
 *
 * Pure on purpose: the hook supplies the clock, so a test walks a turn
 * through every phase without timers. The copy is shared word for word with
 * the Compose client — one phase reading two ways reads as two products.
 */

/** No turn event for this long and the line says so (pings never count). */
export const QUIET_AFTER_MS = 45_000;
/** A Stop the helm has not settled within this window is reported, with a local way out. */
export const STOP_CONFIRM_MS = 10_000;

export type TurnPhase =
  /** Submitted; the engine has not opened the turn yet. */
  | { kind: 'sending' }
  /** Turn open, no output yet — or a reasoning item streaming. */
  | { kind: 'thinking'; elapsedMs: number | null }
  | { kind: 'writing' }
  | { kind: 'plan' }
  /** A tool row is running; it shows its own status and clock. */
  | { kind: 'tool' }
  | { kind: 'approval' }
  | { kind: 'clarify' }
  /** Silent past `QUIET_AFTER_MS`, or the helm reported the turn stalled.
   * `alive`: the helm's gateway still reports the run (compressing context,
   * reading photos) — still working, so the way out is Stop, not Retry. */
  | { kind: 'quiet'; silentMs: number; alive?: boolean }
  | { kind: 'stopping' }
  | { kind: 'stopUnconfirmed'; error: string | null }
  | { kind: 'offline' };

export type PhaseInput = {
  runState: 'idle' | 'running';
  activeTurnId: string | null;
  /** A local send still waiting for `turn/started`. */
  submittedAt: number | null;
  turnStartedAt: number | null;
  /** Wall clock of the newest event the engine emitted for this turn. */
  lastEventAt: number | null;
  /** Type of the item producing output right now, if any. */
  activeItemType: string | null;
  approvalPending: boolean;
  clarifyPending: boolean;
  /** `tiller/turnStalled`: the silence the helm measured, when we heard it,
   * and whether its gateway still reports the run. */
  stalled: { silentForMs: number; at: number; alive?: boolean } | null;
  stop: { at: number; error: string | null } | null;
  /** The live link is up (after the hook's blip grace). */
  online: boolean;
  now: number;
};

const OUTPUT_TYPES = new Set(['agentMessage', 'reasoning', 'plan']);

/** The phase to show, or null when nothing is in flight. */
export function turnPhase(input: PhaseInput): TurnPhase | null {
  const { now } = input;
  const busy = input.runState === 'running' || input.submittedAt != null;

  // The person's own Stop outranks everything: it is what they are waiting on.
  if (input.stop && busy) {
    return input.stop.error != null || now - input.stop.at >= STOP_CONFIRM_MS
      ? { kind: 'stopUnconfirmed', error: input.stop.error }
      : { kind: 'stopping' };
  }
  const prompt = input.clarifyPending || input.approvalPending;
  if (!busy && !prompt) return null;
  // Whatever the turn is doing, this tab cannot see it while the link is down.
  if (!input.online) return { kind: 'offline' };
  // A parked run is not stuck: it is waiting for the person.
  if (input.clarifyPending) return { kind: 'clarify' };
  if (input.approvalPending) return { kind: 'approval' };

  if (input.stalled) {
    const silentMs = input.stalled.silentForMs + Math.max(0, now - input.stalled.at);
    return input.stalled.alive === true ? { kind: 'quiet', silentMs, alive: true } : { kind: 'quiet', silentMs };
  }
  const tool = input.activeItemType != null && !OUTPUT_TYPES.has(input.activeItemType);
  // The newest sign of life: a send or a turn start counts, so the previous
  // turn's last event cannot make a fresh one read as silent.
  const marks = [input.lastEventAt, input.turnStartedAt, input.submittedAt].filter((at): at is number => at != null);
  const since = marks.length ? Math.max(...marks) : null;
  // A silent tool is the tool's business (its row has a clock); the helm's own
  // stall report still covers one that never returns.
  if (!tool && since != null && now - since >= QUIET_AFTER_MS) {
    return { kind: 'quiet', silentMs: now - since };
  }
  if (input.activeTurnId == null && input.submittedAt != null) return { kind: 'sending' };
  if (tool) return { kind: 'tool' };
  if (input.activeItemType === 'agentMessage') return { kind: 'writing' };
  if (input.activeItemType === 'plan') return { kind: 'plan' };
  return {
    kind: 'thinking',
    elapsedMs: input.turnStartedAt == null ? null : Math.max(0, now - input.turnStartedAt),
  };
}

/** "12s", "1m 05s", "1h 02m" — tabular enough to tick once a second without jumping. */
export function formatClock(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Static copy, keyed by phase — the Compose client carries the same strings. */
export const PHASE_COPY = {
  sending: 'Sending…',
  thinking: 'Thinking',
  writing: 'Writing reply',
  plan: 'Updating plan',
  approval: 'Needs your approval',
  clarify: 'Needs your answer',
  stopping: 'Stopping…',
  stopUnconfirmed: "Couldn't confirm the stop",
  offline: 'Reconnecting…',
  quietTail: 'the model may be stuck',
  stillWorking: 'Still working',
} as const;

/**
 * The visible line, or null for a phase that shows nothing. `stable` is the
 * same sentence without the ticking clock: what a screen reader is told, so a
 * live region does not announce every second.
 */
export function phaseText(phase: TurnPhase): { text: string; stable: string } | null {
  switch (phase.kind) {
    case 'tool':
      return null;
    case 'thinking':
      return {
        text: phase.elapsedMs == null ? PHASE_COPY.thinking : `${PHASE_COPY.thinking} · ${formatClock(phase.elapsedMs)}`,
        stable: PHASE_COPY.thinking,
      };
    case 'quiet':
      return phase.alive
        ? {
          text: `${PHASE_COPY.stillWorking} · no updates for ${formatClock(phase.silentMs)}`,
          stable: `${PHASE_COPY.stillWorking} — no recent updates`,
        }
        : {
          text: `No updates for ${formatClock(phase.silentMs)} — ${PHASE_COPY.quietTail}`,
          stable: `No recent updates — ${PHASE_COPY.quietTail}`,
        };
    default: {
      const text = PHASE_COPY[phase.kind];
      return { text, stable: text };
    }
  }
}

/** Phases worth a second-by-second clock; the rest only change on events. */
export function phaseTicks(input: Pick<PhaseInput, 'runState' | 'submittedAt' | 'stop'>): boolean {
  return input.runState === 'running' || input.submittedAt != null || input.stop != null;
}
