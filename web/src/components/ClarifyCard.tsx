import { useEffect, useState, type FormEvent } from 'react';
import { tr } from '../lib/i18n';
import { buzz, HAPTIC } from '../lib/haptics';
import type { Clarify } from '../lib/protocol';
import type { ClarifyStatus } from '../lib/useHelm';
import './turnState.css';

/**
 * The agent asking the person a question mid-run (Hermes' clarify tool,
 * Claude's AskUserQuestion — Tiller's own threads and live laptop terminals
 * alike). The run is parked until it is answered; before this card the web
 * client had no way to show the question at all, so those turns simply hung.
 *
 * Same shape as the Compose dock: choices start unselected and take a full
 * row each; a single-select answer sends on tap, a multi-select gathers
 * toggles behind one send; free text always works — here, or straight from
 * the composer, whose Enter answers while a question waits.
 */
export function ClarifyCard({
  clarify,
  waiting,
  status,
  onAnswer,
}: {
  clarify: Clarify;
  /** Questions this thread has parked, this one included. */
  waiting: number;
  status?: ClarifyStatus;
  onAnswer: (clarify: Clarify, answer: string) => Promise<boolean>;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  const busy = status?.busy === true;
  const choices = clarify.choices ?? [];
  const multi = clarify.multiSelect && choices.length > 0;

  // A new question starts clean — nothing preselected, nothing carried over —
  // and is the one moment worth pulling the hand back to the phone.
  useEffect(() => {
    setPicked([]);
    setText('');
    buzz(HAPTIC.approval);
  }, [clarify.id]);

  const submit = (answer: string) => {
    if (busy || !answer.trim()) return;
    buzz(HAPTIC.decide);
    void onAnswer(clarify, answer).then((sent) => {
      if (sent) {
        setText('');
        setPicked([]);
      }
    });
  };

  const toggle = (choice: string) =>
    setPicked((current) => current.includes(choice) ? current.filter((c) => c !== choice) : [...current, choice]);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit(text);
  };

  return (
    <section className="clarify" data-prompt="clarify" aria-label={tr('The agent asks')}>
      <div className="clarify__head">
        <span>{tr('The agent asks')}</span>
        {clarify.header && <span className="clarify__tag" dir="auto">{clarify.header}</span>}
        {waiting > 1 && <span>· {waiting} {tr('waiting')}</span>}
      </div>
      <p className="clarify__question" dir="auto">
        {clarify.question || tr('The agent needs an answer to continue.')}
      </p>

      {choices.length > 0 && (
        <ul className="clarify__choices">
          {choices.map((choice) => (
            <li key={choice}>
              <button
                type="button"
                className="clarify__choice"
                dir="auto"
                aria-pressed={multi ? picked.includes(choice) : undefined}
                disabled={busy}
                onClick={() => (multi ? toggle(choice) : submit(choice))}
              >
                <span className="clarify__label">{choice}</span>
                {clarify.details?.[choice] && <span className="clarify__detail" dir="auto">{clarify.details[choice]}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {multi && (
        <button
          type="button"
          className="clarify__send"
          disabled={busy || picked.length === 0}
          // In the order offered, not the order tapped: the agent reads a list.
          onClick={() => submit(choices.filter((choice) => picked.includes(choice)).join(', '))}
        >
          {tr(busy ? 'Sending…' : 'Send answer')}
        </button>
      )}

      {status?.error && (
        <p className="problem-line" role="alert">
          <span className="problem-line__glyph" aria-hidden>✕</span>
          <span className="problem-line__text">{status.error}</span>
          {status.answer && (
            <button type="button" className="problem-line__retry" onClick={() => submit(status.answer ?? '')}>
              {tr('Retry')}
            </button>
          )}
        </p>
      )}

      <form className="clarify__row" onSubmit={onSubmit}>
        <textarea
          className="clarify__input"
          rows={1}
          dir="auto"
          value={text}
          placeholder={tr('Answer in your own words…')}
          aria-label={tr('Your answer')}
          enterKeyHint="send"
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit(text);
            }
          }}
        />
        <button type="submit" className="clarify__send" disabled={busy || !text.trim()}>
          {tr(busy ? 'Sending…' : 'Send')}
        </button>
      </form>
      <p className="clarify__hint">{tr('You can also answer from the message box below.')}</p>
    </section>
  );
}
