import { useEffect, useRef, useState } from 'react';
import { infraredCommand, infraredRemotes } from '../lib/client';
import { infraredControls, type InfraredRemote } from '../lib/infrared';

export function InfraredControls() {
  const [remotes, setRemotes] = useState<InfraredRemote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const pending = useRef(new Set<string>());
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let loading = false;
    const refresh = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await infraredRemotes(controller.signal);
        if (!controller.signal.aborted) { setRemotes(result); setError(null); }
      } catch {
        if (!controller.signal.aborted) setError('IR capabilities unavailable. Check the local blaster and bridge.');
      } finally { loading = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [reload]);

  async function send(remote: InfraredRemote, key: string) {
    if (error || !remote.available || !remote.keys.includes(key) || pending.current.has(remote.id)) return;
    pending.current.add(remote.id); setBusy(new Set(pending.current));
    setMessages(previous => ({ ...previous, [remote.id]: '' }));
    try {
      await infraredCommand(remote.id, key, crypto.randomUUID());
      setMessages(previous => ({ ...previous, [remote.id]: 'Command accepted · check the device; no physical readback' }));
    } catch {
      setMessages(previous => ({ ...previous, [remote.id]: 'Command not confirmed; physical state unknown. No automatic retry.' }));
    } finally { pending.current.delete(remote.id); setBusy(new Set(pending.current)); }
  }

  return <section className="device-controls" aria-label="TV, soundbar and infrared controls">
    <h4 className="devices__group">Saved IR remotes</h4>
    <p className="row__sub">IR does not report power or volume. Check the device after sending.</p>
    {remotes === null && !error && <p role="status" className="row__sub">Reading IR controls…</p>}
    {error && <p role="alert">{error} <button className="btn" type="button" onClick={() => setReload(value => value + 1)}>Retry IR connection</button></p>}
    {remotes?.map(remote => {
      const controls = infraredControls(remote);
      if (remote.kind === 'tv' && controls.length === 0) return null;
      if (remote.control === 'climate' && controls.length === 0) return null;
      const groups = [...new Set(controls.map(control => control.group))];
      const name = remote.kind === 'audio' && /^audio$/i.test(remote.name) ? 'Soundbar / audio' : remote.name;
      return <div className="row" key={remote.id} aria-busy={busy.has(remote.id)} style={{ flexWrap: 'wrap' }}>
        <div className="row__body" style={{ minWidth: '100%' }}>
          <div className="row__title">{name}</div>
          <p className="row__sub">{remote.reason ?? (remote.kind === 'ac' ? 'Learned AC presets' : remote.available ? `${controls.length} saved buttons` : 'No buttons learned yet. Use the physical remote to set up this remote.')}</p>
        </div>
        {groups.map(group => <div key={group} role="group" aria-label={`${name} ${group}`} style={{ width: '100%' }}>
          {groups.length > 1 && <p className="row__sub" style={{ marginBottom: 6 }}>{group}</p>}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {controls.filter(control => control.group === group).map(control => <button className="key" type="button" key={control.key}
              aria-label={`${name} ${control.label}`} style={{ minHeight: 44 }}
              disabled={!!error || !remote.available || busy.has(remote.id)}
              onClick={() => void send(remote, control.key)}>{control.label}</button>)}
          </div>
        </div>)}
        <p role="status" className="row__sub">{busy.has(remote.id) ? 'Sending one IR command…' : messages[remote.id]}</p>
      </div>;
    })}
  </section>;
}
