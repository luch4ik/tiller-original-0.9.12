import { useEffect, useState } from 'react';
import { sessionNamingSettings } from '../lib/client';
import { tr } from '../lib/i18n';
import type { SessionNamingSettings as NamingSettings } from '../lib/sessionNaming';

export function SessionNamingSettings() {
  const [settings, setSettings] = useState<NamingSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failedUpdate, setFailedUpdate] = useState<Pick<NamingSettings, 'enabled' | 'model'> | null>(null);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const value = await sessionNamingSettings();
        if (active) { setSettings(value); setError(null); }
      } catch {
        if (active) setError(tr('Could not load session naming settings.'));
      } finally {
        if (active) timer = setTimeout(() => void load(), 5000);
      }
    };
    if (saving) return;
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [saving, reload]);

  const save = async (enabled: boolean, model: string) => {
    setSaving(true);
    setError(null);
    setSaveError(null);
    setFailedUpdate(null);
    try { setSettings(await sessionNamingSettings({ enabled, model })); }
    catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : tr('Could not save session naming settings.'));
      setFailedUpdate({ enabled, model });
    }
    finally { setSaving(false); }
  };

  return <>
    <button type="button" className="row" role="switch" aria-checked={settings?.enabled ?? false}
      disabled={saving || !settings?.configured} onClick={() => settings && void save(!settings.enabled, settings.model)}>
      <span className="row__main"><span className="row__title">{tr('AI session names')}</span>
        <span className="row__sub">{tr('Names only; running agents keep their models')}</span></span>
      <span>{tr(!settings ? 'Loading…' : settings.enabled ? 'On' : 'Off')}</span>
    </button>
    {settings && <label className="row">
      <span className="row__main">{tr('Naming model')}</span>
      <select aria-label={tr('Naming model')} value={settings.model} disabled={saving || !settings.configured}
        onChange={event => void save(settings.enabled, event.target.value)}>
        {settings.models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
      </select>
    </label>}
    {settings && settings.pending > 0 && <p className="list__footnote" role="status">{tr('Naming live sessions…')}</p>}
    {(saveError || error || settings?.error) && <div className="list__error" role="alert">
      <span>{saveError || error || settings?.error}</span>
      <button type="button" className="btn btn--ghost" disabled={saving}
        onClick={() => failedUpdate ? void save(failedUpdate.enabled, failedUpdate.model)
          : settings?.error && !error ? void save(settings.enabled, settings.model) : setReload(value => value + 1)}>{tr('Retry')}</button>
    </div>}
  </>;
}
