import { tr } from '../lib/i18n';
import { useEffect, useState, type FormEvent } from 'react';
import { motion, useAnimate } from 'motion/react';
import { SNAP } from '../lib/motion';
import { authenticate, pairingFailure, type PairingFailure } from '../lib/client';
import { tokenFromInput } from '../lib/pairing';
import { trackViewport } from '../lib/viewport';
import { HelmMark } from './Icons';

/**
 * Sign-in for a device that has no session. `failure` is why a pairing link
 * that was just opened did not sign this device in (expired, already used,
 * helm unreachable) — the person sees the reason instead of a blank form.
 */
export function Gate({ onUnlocked, failure = null }: { onUnlocked: () => void; failure?: PairingFailure | null }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(0);
  const [field, animateField] = useAnimate<HTMLInputElement>();
  const canPaste = typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';

  // The token field sits low on a phone; keep it above the iOS keyboard.
  useEffect(() => trackViewport(), []);

  // The shake, driven imperatively rather than through `key` + `animate`.
  // Re-keying the input on every failure REMOUNTED it: the DOM node was
  // replaced, so focus and the caret went with it and the second attempt
  // started by making the user click the field again. animate() also retargets
  // from wherever x currently is, so two fast failures do not restart the
  // keyframes from zero mid-throw.
  useEffect(() => {
    if (!shake || !field.current) return;
    void animateField(
      field.current,
      { x: [0, -7, 7, -4, 4, 0] },
      { type: 'spring', stiffness: 700, damping: 18 },
    );
  }, [shake, animateField, field]);

  async function submit(value: string) {
    const secret = tokenFromInput(value);
    if (!secret || busy) return;
    setBusy(true);
    setError(null);
    try {
      await authenticate(secret);
      onUnlocked();
    } catch (err) {
      setError(pairingFailure(err).message);
      setShake((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void submit(token);
  }

  async function paste() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) { setError('The clipboard is empty. Copy the pairing link or token first.'); return; }
      setToken(text);
      field.current?.focus();
    } catch {
      setError('Tiller could not read the clipboard. Long-press the field and choose Paste.');
    }
  }

  const shown = error ?? failure?.message ?? null;
  const host = typeof window !== 'undefined' ? window.location.host : '';

  return (
    <div className="gate">
      <motion.form
        className="gate__card"
        onSubmit={onSubmit}
        // Opacity and transform only. This used to animate filter: blur(6px)
        // -> blur(0px), which lib/motion.ts documents as removed from the
        // entrance vocabulary for freezing 90-item hydrations on weak GPUs.
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={SNAP}
      >
        <div className="gate__mark" aria-hidden>
          <HelmMark size={36} />
        </div>
        <h1 className="gate__title">Tiller</h1>
        <p className="gate__blurb">
          Your conversations, tools and home. Connected through your helm.
        </p>
        {/* The helm is where this page came from: a fact, not a field. It used
            to be a read-only input that looked editable and wasn't. */}
        <p className="gate__helm"><span className="gate__label">{tr('Helm')}</span><span className="gate__host">{host}</span></p>
        {shown && (
          <p className="gate__error" role="alert"><span aria-hidden>✕</span>{shown}</p>
        )}
        <label className="gate__label" htmlFor="helm-token">{tr('Pairing link or token')}</label>
        <div className="gate__field">
          <motion.input
            id="helm-token"
            ref={field}
            className="gate__input"
            type="password"
            value={token}
            autoComplete="current-password"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder={tr('Paste the link or enter the token')}
            onChange={(event) => setToken(event.target.value)}
          />
          {canPaste && (
            <button type="button" className="gate__paste" onClick={() => void paste()} disabled={busy}>{tr('Paste')}</button>
          )}
        </div>
        <button type="submit" className="btn btn--primary gate__go" disabled={busy || !token.trim()}>
          {busy ? tr('Connecting…') : tr('Connect')}
        </button>
        <p className="gate__note">
          {tr('No link? Ask whoever runs this helm for a pairing link — open it on this device once and you stay signed in.')}
        </p>
      </motion.form>
    </div>
  );
}
