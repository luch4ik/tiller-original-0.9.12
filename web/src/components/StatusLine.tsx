import { useState } from 'react';
import { tr } from '../lib/i18n';
import { buzz, HAPTIC } from '../lib/haptics';
import { phaseText, phaseTicks, turnPhase, type TurnPhase } from '../lib/turnPhase';
import { useTicker } from '../lib/useTicker';
import type { Helm } from '../lib/useHelm';
import './turnState.css';

/** The phase the open turn is in right now — shared by the line and the transcript's announcer. */
export function useTurnPhase(helm: Helm, approvalPending: boolean, clarifyPending: boolean): TurnPhase | null {
  const { state, conn } = helm;
  const now = useTicker(phaseTicks(state));
  const at = state.activeItemId ? state.pos[state.activeItemId] : undefined;
  const activeItem = at === undefined ? undefined : state.items[at];
  return turnPhase({
    runState: state.runState,
    activeTurnId: state.activeTurnId,
    submittedAt: state.submittedAt,
    turnStartedAt: state.turnStartedAt,
    lastEventAt: state.lastEventAt,
    activeItemType: activeItem?.type ?? null,
    approvalPending,
    clarifyPending,
    stalled: state.stalled,
    stop: state.stop,
    online: conn === 'online',
    now,
  });
}

/**
 * One line under the live turn saying what it is doing — "Thinking · 12s",
 * "Writing reply", "Needs your approval" — and, when it has gone quiet or a
 * Stop was never confirmed, the way out. Replaces "Working · waiting for the
 * next update", which looked the same for a model that was thinking and one
 * that had stopped responding.
 */
export function StatusLine({
  helm,
  phase,
  onReveal,
}: {
  helm: Helm;
  phase: TurnPhase | null;
  /** Scroll the parked approval or question into view. */
  onReveal: () => void;
}) {
  const [retrying, setRetrying] = useState(false);
  if (!phase) return null;
  const copy = phaseText(phase);
  if (!copy) return null;
  // A watched terminal's run belongs to that process; this tab only narrates it.
  const owned = !helm.state.readOnly;
  const words = (
    <span className="turn-status__text">
      {/* The ticking clock is for eyes; a screen reader hears the phase once. */}
      <span className="visually-hidden">{tr(copy.stable)}</span>
      <span aria-hidden>{helm.state.progress && !['approval', 'clarify', 'stopUnconfirmed', 'stopping'].includes(phase.kind) ? helm.state.progress : tr(copy.text)}</span>
    </span>
  );
  const prompt = phase.kind === 'approval' || phase.kind === 'clarify';
  return (
    <div className="turn-status" data-phase={phase.kind} role="status">
      {prompt ? (
        <button type="button" className="turn-status__reveal" onClick={onReveal}>
          <span className="turn-status__dot" aria-hidden />
          {words}
        </button>
      ) : (
        <>
          <span className="turn-status__dot" aria-hidden />
          {words}
        </>
      )}
      {phase.kind === 'quiet' && owned && (
        <span className="turn-status__actions">
          <button
            type="button"
            className="turn-status__btn"
            disabled={retrying}
            onClick={() => {
              buzz(HAPTIC.stop);
              void helm.interrupt();
            }}
          >
            {tr('Stop')}
          </button>
          {/* Still working (the helm's gateway reports the run): a retry would
              only start the same slow work over, so Stop is the one way out. */}
          {!phase.alive && <button
            type="button"
            className="turn-status__btn"
            data-primary
            disabled={retrying}
            onClick={() => {
              buzz(HAPTIC.send);
              setRetrying(true);
              void helm.retryStuck().finally(() => setRetrying(false));
            }}
          >
            {tr(retrying ? 'Retrying…' : 'Retry')}
          </button>}
        </span>
      )}
      {phase.kind === 'stopUnconfirmed' && (
        <>
          {phase.error && <span className="turn-status__detail">{phase.error}</span>}
          <span className="turn-status__actions">
            <button type="button" className="turn-status__btn" data-primary onClick={helm.markStopped}>
              {tr('Mark stopped')}
            </button>
          </span>
        </>
      )}
    </div>
  );
}
