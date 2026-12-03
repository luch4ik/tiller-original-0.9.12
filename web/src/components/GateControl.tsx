/**
 * The house gates. These open a real gate, so nothing on the home screen
 * fires one: the card only opens a sheet, and inside it each gate needs a
 * deliberate slide across the whole track. The old button sat where a thumb
 * rests while scrolling and fired Gate B's gate on a 650 ms hold with no
 * confirmation at all.
 */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { openGate } from '../lib/client';
import { buzz } from '../lib/haptics';
import { GateGlyph } from './Icons';
import { Sheet } from './Sheet';

type GateId = 'btzet' | 'shlomi';
type Outcome = { tone: 'busy' | 'ok' | 'bad'; text: string };

const GATES: { id: GateId; name: string }[] = [
  { id: 'btzet', name: 'Main gate' },
  { id: 'shlomi', name: 'Gate B gate' },
];

/** The track counts as crossed past this fraction of its travel. */
const COMMIT = 0.9;

function SlideToOpen({ name, disabled, onCommit }: { name: string; disabled: boolean; onCommit: () => void }) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ start: number; max: number; pointer: number } | null>(null);
  const [x, setX] = useState(0);
  const [dragging, setDragging] = useState(false);

  // The thumb waits at the far end while the gate answers, then slides home.
  useEffect(() => { if (!disabled) setX(0); }, [disabled]);

  const travel = () => {
    const node = track.current;
    const thumb = node?.querySelector<HTMLElement>('.slide__thumb');
    return node && thumb ? Math.max(1, node.clientWidth - thumb.offsetWidth - 8) : 1;
  };

  const down = (event: PointerEvent<HTMLButtonElement>) => {
    if (disabled) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { start: event.clientX - x, max: travel(), pointer: event.pointerId };
    setDragging(true);
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    setX(Math.min(d.max, Math.max(0, event.clientX - d.start)));
  };
  const up = (event: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    const crossed = x >= d.max * COMMIT;
    setX(crossed ? d.max : 0);
    if (crossed) onCommit();
  };
  // Keyboard and switch users: the sheet itself was the first deliberate
  // step, Enter or Space on the focused thumb is the second.
  const key = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    setX(travel());
    onCommit();
  };

  const progress = Math.min(1, x / travel());
  return (
    <div className="slide" ref={track} data-disabled={disabled || undefined}>
      <span className="slide__label" style={{ opacity: 1 - progress * 0.9 }} aria-hidden>Slide to open · {name}</span>
      <button
        type="button"
        className="slide__thumb"
        aria-label={`Open ${name}: slide right, or press Enter`}
        disabled={disabled}
        style={{ transform: `translateX(${x}px)`, transition: dragging ? 'none' : undefined }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
        // A tap is not a slide: nudge, so the gesture explains itself.
        onClick={(event) => { if (event.detail > 0 && x === 0 && !disabled) { setX(18); setTimeout(() => setX(0), 180); } }}
      >
        <GateGlyph size={20} />
      </button>
    </div>
  );
}

/** The home card: names the gates, opens the sheet, fires nothing. */
export function PalGateButton() {
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const busy = outcome?.tone === 'busy';

  const fire = async (gate: GateId, name: string) => {
    if (busy) return;
    buzz(14);
    setOutcome({ tone: 'busy', text: `Opening ${name}…` });
    try {
      await openGate(gate);
      setOutcome({ tone: 'ok', text: `${name} · command accepted` });
    } catch (error) {
      setOutcome({ tone: 'bad', text: `${name} · ${(error as Error).message || 'the command failed'}` });
    }
  };

  return (
    <>
      <button type="button" className="sugg sugg--starter gatecard" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <GateGlyph size={18} />
        <span className="sugg__body">
          <span className="sugg__text">Gates</span>
          <span className="sugg__detail">{outcome && !busy ? outcome.text : 'PalGate · main and Gate B'}</span>
        </span>
      </button>
      <Sheet open={open} title="Open a gate" onClose={() => setOpen(false)}>
        <div className="gates">
          {GATES.map((gate) => (
            <SlideToOpen key={gate.id} name={gate.name} disabled={busy} onCommit={() => void fire(gate.id, gate.name)} />
          ))}
          <p className="gates__status" role="status" aria-live="polite" data-tone={outcome?.tone}>
            {outcome?.tone === 'ok' && <span className="gates__mark" aria-hidden>✓</span>}
            {outcome?.tone === 'bad' && <span className="gates__mark" aria-hidden>✕</span>}
            {outcome ? outcome.text : 'Slide all the way across. This opens the real gate.'}
          </p>
        </div>
      </Sheet>
    </>
  );
}
