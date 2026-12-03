import {useState, type ReactNode} from 'react';
import type {BackgroundReceipt as Receipt} from '../lib/backgroundReceipt';
import './background-receipt.css';

/**
 * A background job's receipt in the transcript's own grammar: one quiet
 * activity row (state glyph, what happened, chevron for the raw details) with
 * the artifacts it produced directly beneath. No card, no icon tile, no
 * eyebrow, no badge — those stacked into card soup around nested artifact
 * frames. A finished job needs no explanatory sentence; failures keep theirs.
 */
export function BackgroundReceipt({receipt, children}: {receipt: Receipt; children?: ReactNode}) {
  const [open, setOpen] = useState(false);
  const glyph = receipt.state === 'finished' ? '✓' : receipt.state === 'failed' ? '✕' : '–';
  return (
    <div className="item receipt" data-state={receipt.state} aria-label={receipt.title}>
      <button type="button" className="receipt__row" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="receipt__glyph" aria-hidden="true">{glyph}</span>
        <span className="receipt__title">{receipt.title}<span className="receipt__chevron" aria-hidden="true">›</span></span>
      </button>
      {receipt.state !== 'finished' && <p className="receipt__note">{receipt.description}</p>}
      {children}
      {open && (
        <div className="receipt__details">
          <code>{receipt.id}</code>
          {receipt.details && <pre>{receipt.details}</pre>}
        </div>
      )}
    </div>
  );
}
