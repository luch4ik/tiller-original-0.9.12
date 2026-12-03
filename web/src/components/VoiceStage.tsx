import {useEffect, useRef} from 'react';
import {AnimatePresence, motion, useReducedMotion} from 'motion/react';
import {tr} from '../lib/i18n';
import {SNAP} from '../lib/motion';
import type {VoiceCall} from '../lib/useVoiceCall';
import './voice.css';

const PHASES: Record<string, string> = {
  'Connecting…': 'Connecting', Listening: 'Listening', Muted: 'Muted', Thinking: 'Thinking', Speaking: 'Speaking',
};
/**
 * Live voice inside the conversation. Collapsed it is one slim row above the
 * composer: the status, the latest caption, End. Expanded it is the live
 * captions with two controls. The status word (Listening, Speaking) is the
 * call's presence: there is no orb, and the background no longer glows with
 * the voices (the locked system keeps the ground still). No model or language
 * pickers here — those live in Settings; a call just starts.
 */
export function VoiceStage({voice}: {voice: VoiceCall}) {
  const reduce = useReducedMotion();
  const {state, expanded, setExpanded, starting, error} = voice;
  const live = state.active || starting;
  const working = (state.working ?? 0) > 0;
  const status = starting && !state.active ? tr('Connecting') : working && state.phase !== 'Speaking' ? tr('Working') : tr(PHASES[state.phase] ?? state.phase);
  const captions = state.captions.slice(-6);
  const latest = captions.at(-1);
  const scroller = useRef<HTMLDivElement>(null);
  // New text keeps the newest line in view; the box grows with it up to its cap, then scrolls.
  useEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight; }, [latest?.text, expanded]);
  if (!live && !error) return null;
  const motionProps = (y: number) => ({
    initial: {opacity: 0, transform: reduce ? 'none' : `translateY(${y}px)`},
    animate: {opacity: 1, transform: 'translateY(0px)'},
    exit: {opacity: 0, transform: reduce ? 'none' : `translateY(${y}px)`},
    transition: reduce ? {duration: 0} : SNAP,
  });
  if (!live) {
    // A failed start: one line, dismiss by tapping.
    return <section className="voice-bar" role="status" aria-live="polite">
      <span className="voice-bar__text voice-bar__text--error">{error}</span>
      <button type="button" className="voice-btn" onClick={voice.stop}>{tr('Dismiss')}</button>
    </section>;
  }
  return <AnimatePresence mode="wait" initial={false}>
    {expanded
      ? <motion.section key="stage" className="voice-stage" aria-label={tr('Live voice')} {...motionProps(12)}>
          <div className="voice-stage__head">
            <span className="voice-stage__status" role="status" aria-live="polite">{status}</span>
            <button type="button" className="voice-btn voice-btn--quiet" aria-label={tr('Collapse voice')} onClick={() => setExpanded(false)}>{tr('Collapse')}</button>
          </div>
          <div className="voice-stage__captions" ref={scroller} aria-label={tr('Live captions')}>
            {captions.map(c => <p key={c.id} dir="auto" data-speaker={c.speaker === 'You' ? 'you' : 'tiller'} data-live={!c.complete || undefined}>
              {c.text}{c.interrupted && <span className="voice-stage__mark"> · {tr('interrupted')}</span>}
            </p>)}
            {!captions.length && <p className="voice-stage__hint">{tr('Speak whenever you like. Tiller answers, and uses your workspace for anything that needs it.')}</p>}
          </div>
          {working && <p className="voice-stage__progress" dir="auto" role="status">{state.progress || tr('Working in the conversation below…')}</p>}
          <div className="voice-stage__controls">
            {state.audioBlocked && <button type="button" className="voice-btn" onClick={voice.playAudio}>{tr('Play audio')}</button>}
            <button type="button" className="voice-btn" aria-pressed={state.muted} onClick={voice.mute}>{state.muted ? tr('Unmute') : tr('Mute')}</button>
            <button type="button" className="voice-btn voice-btn--end" onClick={voice.stop}>{tr('End')}</button>
          </div>
        </motion.section>
      : <motion.section key="bar" className="voice-bar" aria-label={tr('Live voice')} {...motionProps(6)}>
          <button type="button" className="voice-bar__open" onClick={() => setExpanded(true)} aria-label={tr('Expand voice')}>
            <span className="voice-bar__text" dir="auto"><strong>{status}</strong>{working && state.progress ? <span> · {state.progress}</span> : latest && <span> · {latest.text}</span>}</span>
          </button>
          <button type="button" className="voice-btn voice-btn--end" onClick={voice.stop}>{tr('End')}</button>
          {state.audioBlocked && <button type="button" className="voice-btn" onClick={voice.playAudio}>{tr('Play audio')}</button>}
        </motion.section>}
  </AnimatePresence>;
}
