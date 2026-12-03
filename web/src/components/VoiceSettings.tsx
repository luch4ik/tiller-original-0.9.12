import {useEffect, useState} from 'react';
import {tr} from '../lib/i18n';
import {fetchVoiceModels, saveVoicePreference, savedVoiceLanguage, savedVoiceModel, VOICE_LANGUAGES, type VoiceModel} from '../lib/useVoiceCall';

/** Voice preferences. The call itself starts from the orb in the composer. */
export function VoiceSettings() {
  const [models, setModels] = useState<VoiceModel[]>([]);
  const [note, setNote] = useState(tr('Checking realtime voice availability…'));
  const [model, setModel] = useState(savedVoiceModel());
  const [language, setLanguage] = useState(savedVoiceLanguage());
  const [busy, setBusy] = useState(false);
  const [music, setMusic] = useState(tr('Choose a short music clip (up to 2 MiB).'));
  useEffect(() => {
    let live = true;
    void fetchVoiceModels().then(list => {
      if (!live) return;
      setModels(list);
      setNote(list.length ? tr('Tap the orb in the composer to talk. Tiller answers itself and uses your workspace for actions and memory.') : tr('Realtime voice is not available on this workspace. Dictation in chat still works.'));
      if (!list.some(m => m.id === model)) { const pick = list.find(m => !m.failed)?.id ?? list[0]?.id ?? ''; setModel(pick); if (pick) saveVoicePreference('model', pick); }
    }).catch(() => { if (live) setNote(tr('Could not check realtime voice. Reopen Settings to retry.')); });
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <section className="list__group">
    <h3 className="list__label">{tr('Voice & music')}</h3>
    <p className="list__footnote" role="status">{note}</p>
    {models.length > 0 && <>
      <label className="row" style={{display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 8}}>
        <span className="row__title">{tr('Voice model')}</span>
        <select value={model} onChange={e => { setModel(e.target.value); saveVoicePreference('model', e.target.value); }} style={{font: 'inherit', minHeight: 40, padding: '6px 10px', borderRadius: 12, background: 'var(--n-raised)', color: 'inherit', border: '1px solid rgba(255,255,255,.12)'}}>
          {models.map(m => <option key={m.id} value={m.id}>{m.label}{m.failed ? ' · ' + tr('last connection failed') : ''}</option>)}
        </select>
      </label>
      <label className="row" style={{display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 8}}>
        <span className="row__title">{tr('Spoken language')}</span>
        <select value={language} onChange={e => { setLanguage(e.target.value); saveVoicePreference('language', e.target.value); }} style={{font: 'inherit', minHeight: 40, padding: '6px 10px', borderRadius: 12, background: 'var(--n-raised)', color: 'inherit', border: '1px solid rgba(255,255,255,.12)'}}>
          {VOICE_LANGUAGES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <p className="list__footnote">{tr('Changes apply to the next call.')}</p>
    </>}
    <label className="row" style={{display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 12}}><span>{tr('Recognize music')}</span>
      <input style={{maxWidth: '100%', minWidth: 0, font: 'inherit'}} type="file" accept="audio/*" aria-label={tr('Music clip')} disabled={busy} onChange={async event => {
        const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
        if (file.size > 2 * 1024 * 1024) { setMusic(tr('Choose a clip smaller than 2 MiB.')); return; }
        setBusy(true); setMusic(tr('Recognizing…'));
        try {
          const r = await fetch('/api/music/recognize', {method: 'POST', headers: {'content-type': 'application/octet-stream'}, body: file, signal: AbortSignal.timeout(50000)});
          const body = await r.json(); if (!r.ok) throw Error(body.error || 'Recognition unavailable');
          setMusic(body.title ? [body.title, body.artist].filter(Boolean).join(' — ') : tr('No match found. Try a clearer clip.'));
        } catch (e) { setMusic((e as Error).message); } finally { setBusy(false); }
      }}/>
    </label><p className="list__footnote" role="status">{music}</p>
  </section>;
}
