import { useEffect, useRef, useState } from 'react';
import { tvCommand, tvStatus } from '../lib/client';
import { validTvValue, type TvCommand, type TvState } from '../lib/tv';

export function TvControls() {
  const [tv, setTv] = useState<TvState | null>(null);
  const [absent, setAbsent] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const pending = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    const refresh = async () => {
      if (pending.current || loading) return;
      loading = true;
      const started = revision.current;
      try {
        const state = await tvStatus(controller.signal);
        if (controller.signal.aborted || started !== revision.current || pending.current) return;
        setAbsent(state === null); setTv(state); setError('');
      } catch {
        if (!controller.signal.aborted && started === revision.current && !pending.current) setError('TV connection unavailable.');
      } finally { loading = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [reload]);

  async function send(command: TvCommand, value?: number | boolean) {
    if (!tv?.available || error || pending.current || !validTvValue(command, value)) return;
    pending.current = true; revision.current++; setBusy(true); setMessage('');
    let accepted = false;
    try {
      await tvCommand(command.id, value); accepted = true;
      setMessage('Command accepted');
      const state = await tvStatus();
      if (!state) throw Error('TV state missing');
      setTv(state); setError('');
    } catch {
      setError(accepted ? 'Command accepted, but current TV status is unavailable. Refresh before another command.' : 'Command not confirmed. Refresh before another command. No automatic retry.');
    } finally { pending.current = false; setBusy(false); }
  }

  if (absent) return null;
  const disabled = busy || !!error || !tv?.available;
  const groups = [...new Set(tv?.commands.map(command => command.group) ?? [])];
  return <section className="device-controls" aria-label="Samsung TV controls">
    <h4 className="devices__group">{tv?.name ?? 'TV Samsung'}</h4>
    {tv ? <p className="row__sub">{tv.power === 'unknown' ? 'Power unknown' : tv.power === 'on' ? 'On' : 'Off'}
      {tv.volume !== null ? ` · volume ${tv.volume}` : ''}{tv.muted === true ? ' · muted' : ''} · read from the TV</p>
      : !error && <p className="row__sub" role="status">Finding the TV…</p>}
    {tv?.reason && <p className="row__sub">{tv.reason}</p>}
    {error && <p role="alert" className="row__sub">{error}</p>}
    {(error || (tv && !tv.available)) && <button className="btn" type="button" disabled={busy} onClick={() => setReload(value => value + 1)}>Find TV again</button>}
    {groups.map(group => <div key={group} role="group" aria-label={`TV ${group}`} style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBlock: 8 }}>
      {tv!.commands.filter(command => command.group === group).map(command => {
        if (command.id === 'volume' && command.value?.type === 'integer') return <div key={command.id} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="key" type="button" aria-label="TV volume down" style={{ minHeight: 44 }} disabled={disabled || tv!.volume === null || tv!.volume <= (command.value.min ?? 0)} onClick={() => void send(command, tv!.volume! - 1)}>−</button>
          <span>Volume {tv!.volume ?? 'unknown'}</span>
          <button className="key" type="button" aria-label="TV volume up" style={{ minHeight: 44 }} disabled={disabled || tv!.volume === null || tv!.volume >= (command.value.max ?? 100)} onClick={() => void send(command, tv!.volume! + 1)}>+</button>
        </div>;
        if (command.value?.type === 'boolean') return (command.id === 'mute' && tv!.muted !== null ? [!tv!.muted] : [true, false]).map(value => <button key={`${command.id}-${value}`} className="key" type="button" style={{ minHeight: 44 }} disabled={disabled} onClick={() => void send(command, value)}>{command.id === 'mute' ? value ? 'Mute' : 'Unmute' : `${command.label} ${value ? 'on' : 'off'}`}</button>);
        if (command.value) return null;
        return <button key={command.id} className="key" type="button" style={{ minHeight: 44 }} disabled={disabled} onClick={() => void send(command)}>{command.label}</button>;
      })}
    </div>)}
    <p className="row__sub" role="status">{busy ? 'Sending to the TV…' : message}</p>
  </section>;
}
