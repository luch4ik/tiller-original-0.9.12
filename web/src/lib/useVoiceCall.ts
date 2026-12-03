import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import type {OrbSignal, OrbState} from './dotOrb';
import {ChatVoice, idleVoice, orbSignalOf, orbStateOf, type VoiceState} from './realtimeVoice';
import type {Helm} from './useHelm';

export type VoiceModel = {id: string; label: string; failed: boolean};
const KEY_MODEL = 'tiller.voice.model';
const KEY_LANGUAGE = 'tiller.voice.language';
const ZERO: OrbSignal = {input: 0, output: 0};
export const VOICE_LANGUAGES: [string, string][] = [['auto', 'Automatic · multilingual'], ['he', 'עברית'], ['en', 'English'], ['ru', 'Русский'], ['ar', 'العربية'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['pt', 'Português'], ['uk', 'Українська']];

export function savedVoiceModel(): string { try { return localStorage.getItem(KEY_MODEL) || ''; } catch { return ''; } }
export function savedVoiceLanguage(): string { try { return localStorage.getItem(KEY_LANGUAGE) || 'auto'; } catch { return 'auto'; } }
export function saveVoicePreference(key: 'model' | 'language', value: string): void {
  try { localStorage.setItem(key === 'model' ? KEY_MODEL : KEY_LANGUAGE, value); } catch { /* optional preference */ }
}
export async function fetchVoiceModels(signal?: AbortSignal): Promise<VoiceModel[]> {
  const r = await fetch('/api/realtime/models', {credentials: 'same-origin', signal});
  if (!r.ok) throw Error('Voice availability could not be checked.');
  const data = await r.json();
  return (data.models || []).map((id: string) => {
    const d = data.modelDetails?.find((x: {id: string}) => x.id === id);
    return {id, label: d?.label || id.replace(/^gpt-/, 'GPT ').replaceAll('-', ' '), failed: d?.health?.status === 'failed'};
  });
}

/**
 * One live voice call per helm. The call lives here so the composer glyph and
 * the stage draw the same session; audio levels are read through a getter so
 * the orb never re-renders React.
 */
export function useVoiceCall(helm: Helm, composerBusy = false) {
  const [state, setState] = useState<VoiceState>(idleVoice);
  const [expanded, setExpanded] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [, setTick] = useState(0);
  const call = useRef<ChatVoice | null>(null);
  const adopting = useRef<string | null>(null);
  const preparation = useRef<AbortController | null>(null);
  const thread = helm.state.threadId;

  useEffect(() => {
    const audio = document.createElement('audio');
    audio.autoplay = true; audio.setAttribute('playsinline', ''); audio.style.display = 'none';
    document.body.appendChild(audio);
    const session = new ChatVoice(setState, audio);
    call.current = session;
    const hide = () => { if (document.hidden) { preparation.current?.abort(); setStarting(false); session.stop('Voice paused while the page is hidden'); } };
    const typed = () => { preparation.current?.abort(); setStarting(false); if (session.state.active) session.stop('Voice ended for your typed message. Reply continues in chat.'); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('tiller:typed-turn', typed);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('tiller:typed-turn', typed);
      preparation.current?.abort(); session.stop(); call.current = null; audio.remove();
    };
  }, []);

  // Leaving the conversation ends its call; adopting the thread the call created does not.
  useEffect(() => {
    if (adopting.current === thread && thread) { adopting.current = null; return; }
    adopting.current = null;
    preparation.current?.abort(); setStarting(false);
    if (call.current?.state.active) call.current.stop();
    setExpanded(false);
  }, [thread]);

  // The interruption snap is a 350 ms window; re-render once it has passed.
  const interruptedAt = call.current?.interruptedAt ?? 0;
  useEffect(() => {
    if (!interruptedAt) return;
    const timer = setTimeout(() => setTick(t => t + 1), 360);
    return () => clearTimeout(timer);
  }, [interruptedAt]);

  // A workspace tool call collapses the stage to its bar, so the conversation underneath shows the work.
  const working = (state.working ?? 0) > 0;
  useEffect(() => { if (working) setExpanded(false); }, [working]);

  // Voice is offered in every chat. A Hermes thread hosts the call itself; from a
  // Codex or Claude thread the call opens a new Hermes conversation and switches to it.
  const hermesThread = thread?.startsWith('hermes-') ? thread : null;
  const allowed = !helm.state.readOnly && helm.state.runState !== 'running' && !composerBusy;

  const start = useCallback(async () => {
    const session = call.current;
    if (!session || session.state.active || starting) return;
    const pending = new AbortController(); preparation.current?.abort(); preparation.current = pending;
    setError(''); setStarting(true); setExpanded(true);
    try {
      const models = await fetchVoiceModels(AbortSignal.any([pending.signal, AbortSignal.timeout(12_000)]));
      if (pending.signal.aborted) return;
      const saved = savedVoiceModel();
      // A saved pick the helm has seen fail is skipped; healthy models are tried in order,
      // and a provider refusal (HTTP 502/403) moves on to the next one instead of ending.
      const ordered = [...new Set([...(saved && models.some(m => m.id === saved && !m.failed) ? [saved] : []), ...models.filter(m => !m.failed).map(m => m.id), ...models.map(m => m.id)])];
      if (!ordered.length) throw Error('Realtime voice is not available on this workspace.');
      let boundThread = hermesThread;
      for (let i = 0; i < ordered.length; i++) {
        if (pending.signal.aborted) return;
        const model = ordered[i];
        await session.start(boundThread, model, savedVoiceLanguage(), async id => {
          if (pending.signal.aborted) return;
          if (!boundThread) { adopting.current = id; boundThread = id; await helm.openThread(id); }
        });
        const message = session.state.error ?? '';
        if (session.state.active || !/HTTP (502|403)|rejected/.test(message) || i === ordered.length - 1) { if (session.state.active) saveVoicePreference('model', model); break; }
      }
    } catch (err) {
      if (!pending.signal.aborted) setError((err as Error).message);
    } finally { if (preparation.current === pending) { preparation.current = null; setStarting(false); } }
  }, [helm, hermesThread, starting]);

  const stop = useCallback(() => { preparation.current?.abort(); setStarting(false); setError(''); call.current?.stop(); setExpanded(false); }, []);
  const playAudio = useCallback(() => { void call.current?.resumeAudio(); }, []);
  const mute = useCallback(() => call.current?.mute(), []);
  const interrupt = useCallback(() => call.current?.interrupt(), []);
  const levels = useCallback((): OrbSignal => call.current ? orbSignalOf(call.current.levels) : ZERO, []);
  const orbState: OrbState = starting && !state.active ? 'connecting' : orbStateOf(state, Date.now() - interruptedAt < 350);

  return useMemo(() => ({
    state, orbState, levels, expanded, setExpanded, starting, error: error || state.error || '', allowed,
    start, stop, mute, interrupt, playAudio,
  }), [state, orbState, levels, expanded, starting, error, allowed, start, stop, mute, interrupt, playAudio]);
}
export type VoiceCall = ReturnType<typeof useVoiceCall>;
