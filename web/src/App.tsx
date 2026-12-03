import { useCallback, useEffect, useRef, useState } from 'react';
import { useLanguage } from './lib/preferences';
import { MotionConfig } from 'motion/react';
import { Composer, type SheetName } from './components/Composer';
import { VoiceStage } from './components/VoiceStage';
import { Gate } from './components/Gate';
import { Splash } from './components/Splash';
import { Sheet } from './components/Sheet';
import { ModelSheet, ModeSheet, SettingsSheet, ThreadsSheet, WorkdirSheet } from './components/LazySheets';
import { TopBar } from './components/TopBar';
import { Transcript } from './components/Transcript';
import { StatusLine, useTurnPhase } from './components/StatusLine';
import { authenticate, genSpeech, sessionCheck, refreshSession } from './lib/client';
import { buzz } from './lib/haptics';
import { ItemMenuContext } from './lib/itemMenu';
import { itemText } from './lib/itemText';
import type { TItem } from './lib/protocol';
import { registerWorker } from './lib/push';
import { switchThreadDraft, useHelm } from './lib/useHelm';
import { useVoiceCall } from './lib/useVoiceCall';
import { clearNarrations } from './lib/toolNarration';
import { copyText } from './lib/toast';

export default function App() {
  const language = useLanguage();
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    // A `?token=` link exchanges itself for a session cookie, then scrubs the
    // URL — a phone onboards with one link instead of typed secrets.
    const url = new URL(window.location.href);
    const token = url.searchParams.get('token');
    if (token) {
      url.searchParams.delete('token');
      window.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }

    let cancelled = false;
    setUnreachable(false);
    async function boot() {
      if (token) {
        try {
          await authenticate(token);
          if (!cancelled) setAuthed(true);
          return;
        } catch {
          /* fall through to the normal session check */
        }
      }
      const status = await sessionCheck();
      if (cancelled) return;
      if (status === 'unknown') setUnreachable(true);
      else setAuthed(status === 'ok');
    }

    void boot();
    // Push notifications ride a service worker; register it early so an
    // existing subscription keeps working without a settings visit.
    void registerWorker();
    return () => { cancelled = true; };
  }, [bootAttempt]);

  useEffect(() => {
    if (!authed) return;
    let lastRefresh = 0;
    const refresh = () => {
      if (document.visibilityState === 'hidden' || Date.now() - lastRefresh < 60 * 60 * 1000) return;
      lastRefresh = Date.now();
      void refreshSession().then(ok => { if (!ok) lastRefresh = 0; });
    };
    refresh();
    const timer = setInterval(refresh, 6 * 60 * 60 * 1000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [authed]);

  return (
    <MotionConfig reducedMotion="user">
      {authed === null ? (
        <Splash label={unreachable ? 'Cannot reach your helm. Your sign-in is still saved.' : undefined} onRetry={unreachable ? () => setBootAttempt(n => n + 1) : undefined} />
      ) : authed ? (
        <Helm onAuthLost={() => setAuthed(false)} />
      ) : (
        <Gate onUnlocked={() => setAuthed(true)} />
      )}
    </MotionConfig>
  );
}

/** Full item text with native selection enabled, pre-selected for handles. */
function SelectableText({ text }: { text: string }) {
  const ref = useCallback((node: HTMLPreElement | null) => {
    if (!node) return;
    try {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      const range = document.createRange();
      range.selectNodeContents(node);
      selection?.addRange(range);
    } catch {
      /* selection APIs vary; the text stays selectable by hand */
    }
  }, []);

  return (
    <pre className="selectable" ref={ref}>
      {text || '(no text)'}
    </pre>
  );
}

const SHEET_TITLES: Record<SheetName, string> = {
  threads: 'threads',
  models: 'model',
  mode: 'approvals',
  workdir: 'working directory',
  settings: 'settings',
};

/** `onAuthLost`: the stream found the session cookie gone — back to the gate. */
function Helm({ onAuthLost }: { onAuthLost: () => void }) {
  useEffect(() => () => clearNarrations(), []);
  const helm = useHelm(true, onAuthLost);
  const navigationButtonRef = useRef<HTMLButtonElement>(null);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [menuItem, setMenuItem] = useState<TItem | null>(null);
  /** Message sheet mode: action list, or free text selection. */
  const [selecting, setSelecting] = useState(false);
  const [draft, setDraft] = useState('');
  // A draft belongs to its conversation: leaving one keeps what was typed for
  // the way back, and never carries it into another chat. A lazily started
  // thread (same conversation, new id) takes its draft along.
  const drafts = useRef(new Map<string, string>());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftOwner = useRef({ conversation: helm.state.conversation, threadId: helm.state.threadId });
  useEffect(() => {
    const { conversation, threadId } = helm.state;
    const owner = draftOwner.current;
    if (owner.conversation === conversation) {
      owner.threadId = threadId;
      return;
    }
    draftOwner.current = { conversation, threadId };
    setDraft(switchThreadDraft(drafts.current, owner.threadId, threadId, draftRef.current));
  }, [helm.state.conversation, helm.state.threadId]);
  const [focusNonce, setFocusNonce] = useState(0);
  const [composerBusy, setComposerBusy] = useState(false);
  const voice = useVoiceCall(helm, composerBusy);
  const [speech, setSpeech] = useState<{busy:boolean;path?:string;error?:string}>({busy:false});
  const speechEpoch = useRef(0);
  const speechAudio = useRef<HTMLAudioElement | null>(null);
  const attachSpeechAudio = useCallback((element:HTMLAudioElement|null)=>{
    if(speechAudio.current && speechAudio.current!==element)speechAudio.current.pause();
    speechAudio.current=element;
  },[]);
  useEffect(()=>()=>{speechEpoch.current++;speechAudio.current?.pause();},[]);
  const speak = async(text:string) => {
    const epoch=++speechEpoch.current;
    if(text.length>3000){setSpeech({busy:false,error:'Read-aloud supports messages up to 3,000 characters.'});return;}
    setSpeech({busy:true});
    try {
      const result=await genSpeech(text);
      if(epoch===speechEpoch.current)setSpeech({busy:false,path:result.path});
    } catch {
      if(epoch===speechEpoch.current)setSpeech({busy:false,error:"Read-aloud unavailable. Try again from the message menu."});
    }
  };
  const close = () => setSheet(null);
  const closeMenu = () => {
    setMenuItem(null);
    setSelecting(false);
  };

  const openSheet = (name: SheetName) => {
    if (name === 'threads') void helm.refreshThreads();
    // Any sheet takes the keyboard down: blur whatever has focus (the composer) before it slides in.
    (document.activeElement as HTMLElement | null)?.blur?.();
    setSheet(name);
  };

  /** Put text in the composer and hand it the caret. */
  const prefill = useCallback((text: string) => {
    setDraft(text);
    setFocusNonce((n) => n + 1);
  }, []);

  const openItemMenu = useCallback((item: TItem) => setMenuItem(item), []);

  const menuText = menuItem ? itemText(menuItem) : '';
  const turnPhase = useTurnPhase(helm, helm.state.approvals.some(a => a.params.threadId === helm.state.threadId), !!helm.pendingClarify);

  return (
    <ItemMenuContext.Provider value={openItemMenu}>
    <div className="app">
      {(speech.busy || speech.path || speech.error) && <section aria-label="Read aloud" className="readaloud">
        <p role="status" className="readaloud__status">{speech.busy?"Preparing audio…":speech.error || "Read aloud · Sonic 2"}</p>
        {speech.path && <audio ref={attachSpeechAudio} className="readaloud__audio" controls autoPlay src={"/api/fs/media?path="+encodeURIComponent(speech.path)} onError={()=>setSpeech({busy:false,error:"Audio playback failed. Try again from the message menu."})}/>}
        <button type="button" className="btn btn--ghost readaloud__close" onClick={()=>{speechEpoch.current++;setSpeech({busy:false});}}>Close audio</button>
      </section>}
      <TopBar
        helm={helm}
        onThreads={() => openSheet('threads')}
        onSettings={() => openSheet('settings')}
        navigationButtonRef={navigationButtonRef}
      />

      <Transcript helm={helm} onPickModel={() => openSheet('models')} onPrefill={prefill} />

      <div className="bottom">
        <VoiceStage voice={voice} />
        <StatusLine helm={helm} phase={turnPhase} onReveal={() => document.querySelector('.dock, .clarify')?.scrollIntoView({ block: 'center' })} />
        {helm.state.undeliveredSteer && <div className="problem-line" role="status"><span>That follow-up was not delivered.</span><button type="button" onClick={() => { prefill(helm.state.undeliveredSteer!); helm.clearUndeliveredSteer(); }}>Edit and send again</button></div>}
        {helm.routeUnavailable && <p className="problem-line" role="status">This model is unavailable. <button type="button" onClick={() => openSheet('models')}>Choose a model</button></p>}
        <Composer
          helm={helm}
          voice={voice}
          openSheet={openSheet}
          draft={draft}
          setDraft={setDraft}
          focusNonce={focusNonce}
          onBusyChange={setComposerBusy}
        />
      </div>

      <Sheet
        open={sheet !== null}
        title={sheet === 'threads' ? 'Tiller' : sheet ? SHEET_TITLES[sheet] : ''}
        onClose={close}
        side={sheet === 'threads'}
        returnFocusRef={sheet === 'threads' ? navigationButtonRef : undefined}
      >
        {sheet === 'threads' && <>
          <p className="drawer__host">{window.location.host}</p>
          <ThreadsSheet helm={helm} close={close} />
          <nav className="drawer__nav" aria-label="Main navigation">
            <button type="button" onClick={() => openSheet('settings')}>Settings</button>
          </nav>
          <footer className="drawer__session">Authenticated on this device</footer>
        </>}
        {sheet === 'models' && <ModelSheet helm={helm} close={close} />}
        {sheet === 'mode' && helm.capabilities.coding && <ModeSheet helm={helm} close={close} />}
        {sheet === 'workdir' && helm.capabilities.coding && <WorkdirSheet helm={helm} close={close} />}
        {sheet === 'settings' && <SettingsSheet helm={helm} open={openSheet} close={close} />}
      </Sheet>

      <Sheet open={helm.routeChange !== null} title="Start a new conversation?" onClose={helm.cancelRouteChange}>
        <div className="confirm"><p className="confirm__body">This route uses a different engine. Your current conversation stays in history.</p><div className="confirm__actions"><button type="button" className="btn btn--ghost" onClick={helm.cancelRouteChange}>Keep this chat</button><button type="button" className="btn" onClick={helm.confirmRouteChange}>Start new chat</button></div></div>
      </Sheet>

      {/* Long-press actions for one message block. */}
      <Sheet
        open={menuItem !== null}
        title={selecting ? 'select text' : 'message'}
        onClose={closeMenu}
      >
        {menuItem && selecting ? (
          <SelectableText text={menuText} />
        ) : menuItem ? (
          <div className="list">
            {menuText && <p className="menu__preview">{menuText.slice(0, 200)}</p>}
            <ul className="list__items">
              <li>
                <button
                  type="button"
                  className="row"
                  onClick={() => {
                    void copyText(menuText);
                    buzz(8);
                    closeMenu();
                  }}
                >
                  <span className="row__main">
                    <span className="row__title">Copy text</span>
                  </span>
                </button>
              </li>
              <li>
                <button type="button" className="row" onClick={() => setSelecting(true)}>
                  <span className="row__main">
                    <span className="row__title">Select text</span>
                    <span className="row__sub">native selection, pick a fragment</span>
                  </span>
                </button>
              </li>
              {menuText && helm.capabilities.speechOutput && (
                <li>
                  <button
                    type="button"
                    className="row"
                    onClick={() => {
                      void speak(menuText);
                      buzz(8);
                      closeMenu();
                    }}
                  >
                    <span className="row__main">
                      <span className="row__title">Speak</span>
                      <span className="row__sub">read this message aloud</span>
                    </span>
                  </button>
                </li>
              )}
              {helm.capabilities.coding && (menuItem as any)._turnId && helm.state.threadId && (
                <li>
                  <button
                    type="button"
                    className="row"
                    onClick={() => {
                      void helm.forkFrom(menuItem as any);
                      buzz(8);
                      closeMenu();
                    }}
                  >
                    <span className="row__main">
                      <span className="row__title">Fork from here</span>
                      <span className="row__sub">new thread, history up to this turn</span>
                    </span>
                  </button>
                </li>
              )}
              {menuItem.type === 'userMessage' && (
                <>
                  <li>
                    <button
                      type="button"
                      className="row"
                      onClick={() => {
                        prefill(menuText);
                        closeMenu();
                      }}
                    >
                      <span className="row__main">
                        <span className="row__title">Edit &amp; resend</span>
                      </span>
                    </button>
                  </li>
                  <li>
                    <button
                      type="button"
                      className="row"
                      onClick={() => {
                        // A failed message is replaced, a delivered one repeated.
                        void helm.resend(menuItem.id);
                        buzz(8);
                        closeMenu();
                      }}
                    >
                      <span className="row__main">
                        <span className="row__title">Resend now</span>
                      </span>
                    </button>
                  </li>
                </>
              )}
            </ul>
          </div>
        ) : null}
      </Sheet>
    </div>
    </ItemMenuContext.Provider>
  );
}
