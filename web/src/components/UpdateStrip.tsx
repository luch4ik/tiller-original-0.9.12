/**
 * "A new version is ready · Reload", under the top bar, once the published
 * build moves on. Checked quietly whenever the app returns to the foreground
 * (a home-screen app can stay open for days); before, the only way to learn
 * of an update was a button deep in Settings.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { createUpdateWatch } from '../lib/pwa';
import { checkWebUpdate } from '../lib/updates';
import { useConfirm } from './ConfirmSheet';

const currentBuild = () => document.querySelector<HTMLMetaElement>('meta[name="tiller-build"]')?.content ?? null;
const watch = createUpdateWatch(() => checkWebUpdate(currentBuild()));

/** Reload onto the new build; the query busts any cached index.html. */
export function reloadForUpdate(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('tiller-update', String(Date.now()));
  window.location.replace(url.href);
}

export function UpdateStrip() {
  const available = useSyncExternalStore(watch.subscribe, () => watch.available, () => false);
  const [confirm, confirmSheet] = useConfirm();

  useEffect(() => {
    // A dev server has no build id: nothing to compare against.
    if (!currentBuild()) return;
    const poke = () => { if (document.visibilityState === 'visible') void watch.poke(); };
    poke();
    document.addEventListener('visibilitychange', poke);
    window.addEventListener('focus', poke);
    window.addEventListener('online', poke);
    const timer = setInterval(poke, 30 * 60_000);
    return () => {
      document.removeEventListener('visibilitychange', poke);
      window.removeEventListener('focus', poke);
      window.removeEventListener('online', poke);
      clearInterval(timer);
    };
  }, []);

  const reload = async () => {
    // Only a typed draft is at stake; running work continues on the helm.
    const draft = document.querySelector<HTMLTextAreaElement>('.composer__input')?.value.trim();
    if (draft && !(await confirm({
      title: 'Reload to update?',
      body: 'The message you are typing will be lost. Running work continues on the helm.',
      action: 'Reload',
    }))) return;
    reloadForUpdate();
  };

  return (
    <>
      {available && (
        <div className="updatebar" role="status">
          <span>A new version of Tiller is ready</span>
          <button type="button" className="updatebar__act" onClick={() => void reload()}>Reload</button>
        </div>
      )}
      {confirmSheet}
    </>
  );
}
