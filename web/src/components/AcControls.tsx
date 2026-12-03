import { useEffect, useRef, useState } from 'react';
import { acCommand, acStatus, type AcCommand, type AcState } from '../lib/client';
import { agoWords } from '../lib/houseView';

const MODES = ['cool', 'heat', 'dry', 'fan', 'smart'] as const;
const FANS = ['auto', 'low', 'med', 'high'] as const;

/** The living-room AC through partsbox `acctl`. Its power is a toggle and
 * nothing reads the unit back, so every state shown is the last requested state; "It's actually on/off" corrects that memory without sending. */
export function AcControls() {
  const [ac, setAc] = useState<AcState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [absent, setAbsent] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    const refresh = async () => {
      if (pending.current || loading) return;
      loading = true;
      const started = revision.current;
      try {
        const state = await acStatus(controller.signal);
        if (controller.signal.aborted || started !== revision.current || pending.current) return;
        if (state === null) { setAbsent(true); return; }
        setAbsent(false); setAc(state); setError(null);
      } catch {
        if (!controller.signal.aborted && started === revision.current && !pending.current) setError('AC control unavailable. Check the home bridge and the partsbox blaster.');
      } finally { loading = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [reload]);

  async function send(command: AcCommand, done: string) {
    if (pending.current || error) return;
    revision.current++;
    pending.current = true; setBusy(true); setMessage('');
    try {
      const state = await acCommand(command);
      if (state) { setAc(state); setError(null); setMessage(done); }
      else setError('Command accepted, but the remembered state could not be read. Refresh before another command.');
    } catch {
      setError('Command not confirmed. Check the AC and refresh before another command. No automatic retry.');
    } finally { pending.current = false; setBusy(false); }
  }

  if (absent) return null;
  const on = ac?.power === 'on';
  // Old memory counts as no memory: power is a toggle IR code, so a wrong memory makes "Turn off"
  // switch the AC on. Ask what the unit is doing first (contract v2 `stale`).
  const unknown = ac?.power === 'unknown' || ac?.stale === true;
  const age = ac?.ageS != null ? agoWords(Date.now() - ac.ageS * 1000, Date.now()) : null;
  const disabled = busy || !!error;
  const stateDisabled = disabled || unknown;
  const timerLeft = ac?.timers.length ? ac.timers.length : 0;
  return <section className="device-controls" aria-label="Air conditioner">
    <div className="row" aria-busy={busy} style={{ flexWrap: 'wrap', gap: 8 }}>
      <div className="row__body" style={{ minWidth: '100%' }}>
        <div className="row__title">Air living room</div>
        {ac && <p className="row__sub" data-stale={unknown || undefined}>
          {ac.power === 'unknown' ? 'Power unknown' : `Last set: ${on ? 'on' : 'off'}`} · {ac.mode} {ac.temp}°C · fan {ac.fan}
          {timerLeft ? ` · ${timerLeft} timer${timerLeft > 1 ? 's' : ''} set` : ''}{age ? ` · ${age}` : ''} · remembered, not read from the AC
        </p>}
        {ac && unknown && <p className="row__sub" role="status" style={{ color: 'var(--warn)' }}>
          {ac.power === 'unknown' ? "Tiller doesn't know if the AC is on." : ac.staleReason ?? "The AC's remembered state is old."} Look at the unit and tell Tiller what it is doing — nothing is sent to the AC.
        </p>}
        {!ac && !error && <p role="status" className="row__sub">Reading AC…</p>}
        {error && <p role="alert" className="row__sub">{error} <button className="btn" type="button" onClick={() => setReload(value => value + 1)}>Refresh AC</button></p>}
      </div>
      {ac && unknown && <div style={{ display: 'flex', gap: 8, width: '100%' }}>
        {(['on', 'off'] as const).map(power => <button key={power} className="key" type="button" style={{ flex: 1 }} disabled={disabled}
          onClick={() => void send({ action: 'sync', power }, `Remembered power set to ${power}; no IR sent`)}>It's {power}</button>)}
      </div>}
      {ac && !unknown && <>
        <button className={on ? 'btn' : 'btn btn--primary'} type="button" style={{ minHeight: 44, width: '100%' }} disabled={stateDisabled}
          onClick={() => void send({ action: on ? 'off' : 'on' }, on ? 'Off command accepted' : 'On command accepted')}>
          {unknown ? 'Check power first' : on ? 'Turn off' : 'Turn on'}
        </button>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 16, width: '100%' }}>
        <button className="key" type="button" style={{ minHeight: 44 }} aria-label="Colder"
          disabled={stateDisabled || ac.temp <= 16} onClick={() => void send({ action: 'set', temp: ac.temp - 1 }, `Requested ${ac.temp - 1}°C`)}>−</button>
        <span className="row__title" aria-live="polite" style={{ alignSelf: 'center', minWidth: 48, textAlign: 'center' }}>{ac.temp}°</span>
        <button className="key" type="button" style={{ minHeight: 44 }} aria-label="Warmer"
          disabled={stateDisabled || ac.temp >= 30} onClick={() => void send({ action: 'set', temp: ac.temp + 1 }, `Requested ${ac.temp + 1}°C`)}>+</button>
        </div>
        <div className="seg" role="radiogroup" aria-label="AC mode" style={{ minWidth: '100%' }}>
          {MODES.map(mode => <button key={mode} type="button" className="seg__opt" role="radio" disabled={stateDisabled}
            aria-checked={ac.mode === mode} data-on={ac.mode === mode || undefined}
            onClick={() => void send({ action: 'set', mode }, `Requested ${mode} mode`)}>{mode}</button>)}
        </div>
        <div className="seg" role="radiogroup" aria-label="AC fan" style={{ minWidth: '100%' }}>
          {FANS.map(fan => <button key={fan} type="button" className="seg__opt" role="radio" disabled={stateDisabled}
            aria-checked={ac.fan === fan} data-on={ac.fan === fan || undefined}
            onClick={() => void send({ action: 'set', fan }, `Requested ${fan} fan`)}>fan {fan}</button>)}
        </div>
        {on
          ? [30, 60, 120].map(minutes => <button key={minutes} className="key" type="button" style={{ minHeight: 44 }} disabled={stateDisabled}
              onClick={() => void send({ action: 'timer', timer: 'off', minutes }, `Off timer set for ${minutes < 60 ? minutes + ' min' : minutes / 60 + ' h'}`)}>
              Off in {minutes < 60 ? `${minutes}m` : `${minutes / 60}h`}</button>)
          : null}
        {timerLeft > 0 && <button className="key" type="button" style={{ minHeight: 44 }} disabled={disabled}
          onClick={() => void send({ action: 'timer', timer: 'cancel' }, 'Timers cancelled')}>Cancel timer</button>}
        {([on ? 'off' : 'on'] as const).map(power => <button key={power} className="key" type="button" style={{ minHeight: 44 }} disabled={disabled}
          onClick={() => void send({ action: 'sync', power }, `Remembered power changed to ${power}; no IR sent`)}>
          It's actually {power}
        </button>)}
        <p role="status" className="row__sub" style={{ minWidth: '100%' }}>
          {busy ? 'Sending to the AC…' : message || (ac.power === 'off' ? 'Changes while off are kept for the next turn-on' : '')}
        </p>
      </>}
    </div>
  </section>;
}
