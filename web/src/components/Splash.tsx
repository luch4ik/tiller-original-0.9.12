/**
 * What shows while the app asks the helm whether this device is signed in —
 * the mark and one line, instead of a black screen that looks like a crash.
 * Same markup as the placeholder index.html paints before any script runs,
 * so the hand-over is seamless. The line fades in late: a fast launch never
 * flashes it.
 */
import { HelmMark } from './Icons';

export function Splash({ label = 'Connecting to your helm…', onRetry }: { label?: string; onRetry?: () => void }) {
  return (
    <div className="splash" role="status" aria-live="polite">
      <HelmMark size={40} />
      <span className="splash__label">{label}</span>
      {onRetry && <button type="button" className="btn" onClick={onRetry}>Retry connection</button>}
    </div>
  );
}
