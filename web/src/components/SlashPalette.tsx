/**
 * The `/` palette above the composer: built-in commands and sheets first, then
 * the helm's skills, ranked as you type. The textarea keeps focus and drives
 * it (↑ ↓ to move, Enter or Tab to pick, Esc to close) through
 * `aria-activedescendant`, so typing never stops while it is open.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import type { PaletteRow } from '../lib/slash';
import type { SkillsState } from '../lib/skills';
import { Cube, Enter, Folder, Gear, Photo, Play, Plus, Shield, Spark, Threads, Waveform } from './Icons';

const GLYPHS: Record<string, ReactNode> = {
  img: <Photo size={16} />,
  tts: <Waveform size={16} />,
  video: <Play size={16} />,
  new: <Plus size={16} />,
  model: <Cube size={16} />,
  mode: <Shield size={16} />,
  cwd: <Folder size={16} />,
  threads: <Threads size={16} />,
  settings: <Gear size={16} />,
};

export const optionId = (listId: string, index: number) => `${listId}-opt-${index}`;

type Props = {
  id: string;
  query: string;
  rows: PaletteRow[];
  active: number;
  skills: SkillsState;
  onPick: (row: PaletteRow) => void;
  onHover: (index: number) => void;
  onRetry: () => void;
  onClose: () => void;
};

export function SlashPalette({ id, query, rows, active, skills, onPick, onHover, onRetry, onClose }: Props) {
  const list = useRef<HTMLDivElement>(null);
  // Keep the highlighted row in view as the arrows walk past the fold.
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`#${CSS.escape(optionId(id, active))}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, id]);

  const skillRows = rows.filter((row) => row.kind === 'skill').length;
  return (
    <div className="palette" role="dialog" aria-label="Commands and skills">
      <div className="palette__head">
        <span className="palette__query">/{query}</span>
        <button type="button" className="palette__close" aria-label="Close commands" onMouseDown={(e) => e.preventDefault()} onClick={onClose}>×</button>
      </div>
      <div className="palette__list" id={id} role="listbox" aria-label="Commands" ref={list}>
        {rows.map((row, index) => (
          <div
            key={row.key}
            id={optionId(id, index)}
            role="option"
            aria-selected={index === active}
            className="palette__row"
            data-active={index === active || undefined}
            // mousedown, not click: the textarea must keep focus (and the keyboard stay up).
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(row)}
            onPointerMove={() => { if (index !== active) onHover(index); }}
          >
            <span className="palette__glyph" aria-hidden>{row.kind === 'builtin' ? GLYPHS[row.name] ?? <Spark size={16} /> : <Spark size={16} />}</span>
            <span className="palette__name">{row.name}</span>
            <span className="palette__hint">{row.hint}</span>
            {index === active && <span className="palette__enter" aria-hidden><Enter /></span>}
          </div>
        ))}
        {rows.length === 0 && skills.status !== 'loading' && (
          <p className="palette__note">No command or skill matches “/{query}”. Sending it asks first.</p>
        )}
        {skills.status === 'loading' && <p className="palette__note shimmer">Loading skills…</p>}
        {skills.status === 'error' && (
          <div className="palette__note palette__note--error" role="alert">
            <span><span aria-hidden>✕ </span>Skills couldn’t load. {skills.error}</span>
            <button type="button" className="btn btn--ghost" onMouseDown={(e) => e.preventDefault()} onClick={onRetry}>Retry</button>
          </div>
        )}
        {skills.status === 'ready' && skills.skills.length === 0 && !query && (
          <p className="palette__note">No skills on this helm.</p>
        )}
        {skills.status === 'ready' && skills.skills.length > 0 && skillRows === 0 && query && rows.length > 0 && (
          <p className="palette__note">No skill matches “{query}”.</p>
        )}
      </div>
    </div>
  );
}
