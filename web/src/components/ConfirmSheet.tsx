/**
 * The app's own confirmation, replacing `window.confirm`: the native dialog
 * is unstyled, blocks the page (a streaming turn freezes behind it), shows the
 * site's origin as its title and cannot say what the button will do. This one
 * names the action on its button and sits in the same sheet as everything else.
 *
 *   const [confirm, confirmSheet] = useConfirm();
 *   if (!(await confirm({ title: 'Archive this chat?', action: 'Archive' }))) return;
 *   …
 *   return <>{…}{confirmSheet}</>;
 */
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { Sheet } from './Sheet';

export type ConfirmOptions = {
  title: string;
  /** One sentence naming the real consequence. */
  body?: ReactNode;
  /** The affirmative button's words — a verb, never "OK". */
  action: string;
  cancel?: string;
};

export function useConfirm(): [(options: ConfirmOptions) => Promise<boolean>, ReactNode] {
  const [options, setOptions] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((value: boolean) => void) | null>(null);
  // The last question stays rendered while the sheet slides away.
  const last = useRef<ConfirmOptions | null>(null);
  if (options) last.current = options;
  const shown = options ?? last.current;

  const settle = useCallback((value: boolean) => {
    resolver.current?.(value);
    resolver.current = null;
    setOptions(null);
  }, []);

  const confirm = useCallback((next: ConfirmOptions) => {
    // A second ask replaces the first, which reads as cancelled.
    resolver.current?.(false);
    setOptions(next);
    return new Promise<boolean>((resolve) => { resolver.current = resolve; });
  }, []);

  const sheet = (
    <Sheet open={options !== null} title={shown?.title ?? ''} onClose={() => settle(false)}>
      {shown && (
        <div className="confirm">
          {shown.body && <p className="confirm__body">{shown.body}</p>}
          <div className="confirm__actions">
            {/* Focus starts on the way out: Enter on a sheet that just slid in must not act. */}
            <button type="button" className="btn btn--ghost" autoFocus onClick={() => settle(false)}>{shown.cancel ?? 'Cancel'}</button>
            <button type="button" className="btn btn--primary" onClick={() => settle(true)}>{shown.action}</button>
          </div>
        </div>
      )}
    </Sheet>
  );
  return [confirm, sheet];
}
