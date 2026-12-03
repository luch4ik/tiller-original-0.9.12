import { tr } from '../lib/i18n';
/**
 * The bottom chrome: a thumb-reachable control strip (connection, mode,
 * model, context) over the input row. While a turn runs the input
 * becomes the steering wheel — type to inject guidance, Stop to stop. A
 * leading `/` opens the command palette (built-ins and the helm's skills).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { rpc, speechToText, uploadImage as uploadFile } from '../lib/client';
import { preparePhoto } from '../lib/photoUpload';
import { engineName, engineOf } from '../lib/engine';
import { compact, contextLeft } from '../lib/format';
import { buzz, HAPTIC } from '../lib/haptics';
import { PRESS, SNAP } from '../lib/motion';
import { modeById } from '../lib/protocol';
import { loadSkills, useSkills } from '../lib/skills';
import { builtins, hermesSkillPrompt, paletteQuery, paletteRows, slashIntent, type PaletteRow, type Skill } from '../lib/slash';
import { threadStartParams, type Helm } from '../lib/useHelm';
import { trackViewport } from '../lib/viewport';
import { ArrowUp, Plus, Photo, Mic, Queue, Steer, Stop, Terminal, Folder, Waveform } from './Icons';
import type { VoiceCall } from '../lib/useVoiceCall';
import { useConfirm } from './ConfirmSheet';
import { Sheet } from './Sheet';
import { optionId, SlashPalette } from './SlashPalette';

export type SheetName = 'threads' | 'models' | 'mode' | 'workdir' | 'settings';

// Keep in sync with commonMain/online/luchik/helm/Media.kt.
const MAX_ATTACHMENT_COUNT = 20;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_BATCH_BYTES = 50 * 1024 * 1024;
type PendingAttachment = { path: string; name: string; isImage: boolean; size: number };

/** The container this browser can record — WebM/Opus where supported, MP4 on Safari — or its default. */
function recorderMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined;
  return ['audio/webm', 'audio/mp4'].find((type) => MediaRecorder.isTypeSupported(type));
}

type Props = {
  helm: Helm;
  openSheet: (sheet: SheetName) => void;
  /** Controlled draft — suggestions and "edit & resend" prefill it. */
  draft: string;
  setDraft: (text: string) => void;
  /** Bumps when a prefill wants the input focused. */
  focusNonce: number;
  onBusyChange?: (busy: boolean) => void;
  /** The live voice call: the trailing glyph starts it or reopens its stage. */
  voice?: VoiceCall;
};

function ContextRing({ left }: { left: number }) {
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const tone = left <= 10 ? 'bad' : left <= 25 ? 'warn' : 'ok';
  return (
    <span className="ring" data-tone={tone}>
      <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
        <circle className="ring__track" cx="7" cy="7" r={radius} />
        <circle
          className="ring__fill"
          cx="7"
          cy="7"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - left / 100)}
        />
      </svg>
      {left}%
    </span>
  );
}

export function Composer({ helm, openSheet, draft, setDraft, focusNonce, onBusyChange, voice }: Props) {
  const { state, conn, model, modeId } = helm;
  const modelLabel = state.routeLabel || (state.threadModel && state.threadModel !== model?.id ? state.threadModel.split('::').at(-1)! : model?.label ?? 'default');
  const value = draft;
  const valueRef = useRef(value);
  valueRef.current = value;
  const setValue = setDraft;
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const attachRef = useRef<HTMLButtonElement>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const chooseAttachment = (photos: boolean) => {
    const input = fileRef.current;
    if (!input) return;
    input.accept = photos ? 'image/*' : '';
    input.click();
    setAttachOpen(false);
  };
  /** Keep filenames: server paths are opaque identifiers, not display names. */
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const uploadBusy = useRef(false);
  const sendBusy = useRef(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const running = state.runState === 'running';
  const mode = modeById(modeId);

  const attach = useCallback(async (picked: File[]) => {
    if (!picked.length || uploadBusy.current || sendBusy.current || state.readOnly) return;
    setMediaError(null);
    // Validate the entire selection before uploading any of it. Include files
    // already staged in the composer so repeated picks cannot bypass limits.
    if (attachments.length + picked.length > MAX_ATTACHMENT_COUNT) {
      setMediaError('Attach up to 20 files per message.');
      return;
    }
    uploadBusy.current = true;
    setUploading(true);
    try {
      // Photos leave at most 2048 px on the long edge (JPEG, orientation kept):
      // full-size phone photos held a Hermes turn for minutes before a word.
      const files = await Promise.all(picked.map(preparePhoto));
      const invalid = files.find(file => file.size === 0 || file.size > MAX_ATTACHMENT_BYTES);
      if (invalid) {
        setMediaError(invalid.name + (invalid.size === 0 ? ' is empty.' : ' exceeds the 25 MiB attachment limit.'));
        return;
      }
      const total = attachments.reduce((sum, file) => sum + file.size, 0) + files.reduce((sum, file) => sum + file.size, 0);
      if (total > MAX_ATTACHMENT_BATCH_BYTES) {
        setMediaError('Attachments exceed the 50 MiB total limit.');
        return;
      }
      for (const file of files) {
        const name = file.name || 'attachment.bin';
        const isImage = /[.](jpe?g|png|gif|webp)$/i.test(name);
        const path = await uploadFile(file, name);
        setAttachments(current => [...current, { path, name, isImage, size: file.size }]);
      }
      buzz(6);
    } catch (err) {
      setMediaError('Attachment upload failed: ' + (err as Error).message);
    } finally {
      setUploading(false);
      uploadBusy.current = false;
    }
  }, [attachments, state.readOnly]);

  // Grow with content instead of scrolling a fixed-height box.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 168)}px`;
  }, [value]);

  // A prefill (suggestion long-press, "edit & resend") wants the caret.
  useEffect(() => {
    if (focusNonce > 0) inputRef.current?.focus();
  }, [focusNonce]);

  // ---- `/` palette -------------------------------------------------------
  const skills = useSkills();
  const [confirm, confirmSheet] = useConfirm();
  const commands = useMemo(
    () => builtins({ generation: helm.capabilities.generation, coding: helm.capabilities.coding, shell: helm.capabilities.shell }),
    [helm.capabilities.generation, helm.capabilities.coding, helm.capabilities.shell],
  );
  // A live terminal takes raw input — its own slash commands included.
  const query = state.readOnly ? null : paletteQuery(value);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  const [paletteActive, setPaletteActive] = useState(0);
  const paletteOpen = query !== null && !paletteDismissed;
  const rows = useMemo(() => (query === null ? [] : paletteRows(query, commands, skills.skills)), [query, commands, skills.skills]);
  useEffect(() => { setPaletteActive(0); }, [query]);
  useEffect(() => { if (query === null) setPaletteDismissed(false); }, [query]);
  useEffect(() => { if (paletteOpen) void loadSkills(); }, [paletteOpen]);
  const paletteId = 'composer-palette';

  // The keyboard and every bottom sheet stay above the iOS keyboard.
  useEffect(() => trackViewport(), []);

  const runOpen = useCallback((name: string) => {
    if (name === 'new') helm.newThread();
    else if (name === 'model') openSheet('models');
    else if (name === 'mode') openSheet('mode');
    else if (name === 'cwd') openSheet('workdir');
    else if (name === 'threads') openSheet('threads');
    else if (name === 'settings') openSheet('settings');
  }, [helm, openSheet]);

  /** A skill picked on another engine waits here until its Hermes chat is open. */
  const [pendingSkill, setPendingSkill] = useState<{ threadId: string; prompt: string; at: number } | null>(null);
  useEffect(() => {
    if (!pendingSkill) return;
    if (Date.now() - pendingSkill.at > 30_000) { setPendingSkill(null); return; }
    // Sent from an effect, after the open has committed: by then the helm's
    // own view of the open thread is the Hermes chat, not the one we left.
    if (state.threadId !== pendingSkill.threadId || state.hydrating) return;
    setPendingSkill(null);
    void helm.send(pendingSkill.prompt);
  }, [pendingSkill, state.threadId, state.hydrating, helm]);

  /**
   * Skills belong to the Hermes gateway. On a Hermes chat — or a fresh one
   * that will start on Hermes — the skill rides this conversation; on another
   * engine it gets its own Hermes chat, after asking.
   */
  const runSkill = useCallback(async (skill: Skill, args: string): Promise<boolean> => {
    const prompt = hermesSkillPrompt(skill.name, args);
    const engine = engineOf(state.threadId);
    const hermesRoute = !model || model.provider === 'hermes';
    if (engine === 'hermes' || (engine === null && hermesRoute)) {
      if (running) await helm.steer(prompt);
      else if (!await helm.send(prompt)) return false;
      return true;
    }
    const ok = await confirm({
      title: `Run ${skill.name} in a new Hermes chat?`,
      body: `Skills run on Hermes, and this chat uses ${engineName(engine ?? 'codex')}. This conversation stays as it is.`,
      action: 'Start Hermes chat',
    });
    if (!ok) return false;
    const started = await rpc<{ thread?: { id?: string } }>('thread/start', threadStartParams({ id: 'hermes-agent', provider: 'hermes', label: 'Hermes' }, modeId, null));
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error('Hermes did not open a chat.');
    setPendingSkill({ threadId, prompt, at: Date.now() });
    void helm.openThread(threadId);
    return true;
  }, [state.threadId, model, modeId, running, helm, confirm]);

  const pickRow = useCallback((row: PaletteRow) => {
    if (row.kind === 'builtin' && row.builtin.kind === 'open') {
      setValue('');
      runOpen(row.name);
      return;
    }
    // Generators and skills take words after the name: fill it in and wait.
    setValue(`/${row.name} `);
    setPaletteDismissed(false);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }, [setValue, runOpen]);

  const submit = useCallback(async () => {
    const text = value.trim();
    if ((!text && !attachments.length) || uploadBusy.current || sendBusy.current) return;
    if (attachments.length && (running || state.readOnly)) {
      setMediaError(running ? 'Wait for this turn to finish before sending attachments.' : 'Live terminals accept text only. Take control before sending attachments.');
      return;
    }
    sendBusy.current = true;
    setSending(true);
    const submitted = value;
    const pending = attachments.map(({ path, name, isImage }) => ({ path, name, isImage }));
    const intent = helm.pendingClarify || state.readOnly || pending.length ? { kind: 'none' as const } : slashIntent(text, commands, skills.skills);
    let accepted = false;
    let cleared = false;
    const clearDraft = () => { setValue(''); valueRef.current = ''; cleared = true; };
    // Clear the submitted text before waiting, so typing a follow-up is safe.
    try {
      if (intent.kind !== 'unknown') clearDraft();
      if (intent.kind === 'open') {
        runOpen(intent.name);
      } else if (intent.kind === 'generate') {
        await helm.generate(intent.media, intent.prompt);
      } else if (intent.kind === 'skill') {
        if (!await runSkill(intent.skill, intent.args)) return;
      } else {
        if (intent.kind === 'unknown') {
          // Anything else after a slash used to go to the agent as text without
          // a word. It still can — once the person says that is what they mean.
          const unsure = skills.status === 'error' ? ' Tiller could not load this helm’s skills, so it cannot tell whether it is one.' : '';
          const ok = await confirm({
            title: `Send “/${intent.token}” as a message?`,
            body: `/${intent.token} is not a Tiller command or a skill on this helm.${unsure} It will reach ${engineName(engineOf(state.threadId))} as ordinary text.`,
            action: 'Send as message',
            cancel: 'Keep editing',
          });
          if (!ok) return;
          clearDraft();
        }
        if (helm.pendingClarify || state.readOnly || pending.length) {
          if (!await helm.send(text, pending)) return;
        } else if (helm.capabilities.shell && text.startsWith('!') && text.length > 1) await helm.execShell(text.slice(1));
        else if (running) await helm.steer(text);
        else if (!await helm.send(text, pending)) return;
      }
      accepted = true;
      buzz(HAPTIC.send);
      setAttachments(current => current.filter(file => !pending.some(sent => sent.path === file.path)));
    } catch (error) {
      setMediaError('Message could not be sent: ' + (error as Error).message);
    } finally {
      if (!accepted && cleared && !valueRef.current) setValue(submitted);
      sendBusy.current = false;
      setSending(false);
    }
  }, [value, attachments, running, state.readOnly, state.threadId, helm, setValue, commands, skills, runOpen, runSkill, confirm]);

  // Hold-free mic: tap to record, tap again to transcribe into the draft.
  const [recording, setRecording] = useState(false);
  useEffect(() => { onBusyChange?.(recording || uploading || sending || attachments.length > 0); }, [recording, uploading, sending, attachments.length, onBusyChange]);
  const recRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  // Leaving the composer mid-recording must not leave the microphone hot.
  useEffect(() => () => {
    const rec = recRef.current;
    if (!rec) return;
    recRef.current = null;
    rec.onstop = null;
    if (rec.state !== 'inactive') rec.stop();
    rec.stream.getTracks().forEach((track) => track.stop());
  }, []);

  const toggleMic = useCallback(async () => {
    if (recRef.current) {
      recRef.current.stop();
      return;
    }
    setMediaError(null);
    let mic: MediaStream | undefined;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mic = stream;
      const mimeType = recorderMimeType();
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recRef.current = rec;
      chunksRef.current = [];
      rec.ondataavailable = (event) => event.data.size && chunksRef.current.push(event.data);
      rec.onstop = async () => {
        stream.getTracks().forEach((track) => track.stop());
        recRef.current = null;
        setRecording(false);
        const type = rec.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type });
        if (blob.size < 1200) return; // a tap, not speech
        try {
          const text = await speechToText(blob, type.includes('mp4') ? 'mic.mp4' : 'mic.webm');
          // The draft as it is now — not as it was when recording began.
          const current = valueRef.current;
          setValue(current ? `${current} ${text}` : text);
          buzz(8);
        } catch (err) {
          setMediaError(`Transcription failed: ${(err as Error).message}`);
        }
      };
      rec.start();
      setRecording(true);
      buzz(6);
    } catch (err) {
      // The recorder never started (iOS Safari throws on an unsupported container): release the mic.
      mic?.getTracks().forEach((track) => track.stop());
      recRef.current = null;
      setMediaError(`Recording could not start: ${(err as Error).message}`);
    }
  }, [setValue]);

  const usage = state.usage;
  const left =
    usage?.totalTokens != null && usage.contextWindow
      ? contextLeft(usage.totalTokens, usage.contextWindow)
      : null;

  const connWord =
    conn === 'online'
      ? 'online'
      : conn === 'connecting'
        ? 'connecting'
        : conn === 'offline'
          ? 'offline'
          : 'reconnecting';

  return (
    <div className="composer">
      {mediaError && <div className="notice" role="alert">
        <span>{mediaError}</span>
        <button type="button" className="btn btn--ghost" onClick={() => setMediaError(null)}>Dismiss</button>
      </div>}
      {!state.hydrating && <div className="strip" role="toolbar" aria-label="Session controls">
        <span className="strip__conn" data-state={running ? 'busy' : conn}>
          <span className="strip__dot" aria-hidden />
          {connWord}
        </span>

        {helm.capabilities.coding && !state.readOnly && (state.threadId ? engineOf(state.threadId) !== 'hermes' : !!model && model.provider !== 'hermes') && <button
          type="button"
          className="chip"
          data-mode={mode.id}
          onClick={() => openSheet('mode')}
          aria-label={`Approval mode: ${mode.label}`}
        >
          <span className="chip__glyph" aria-hidden>
            {mode.glyph}
          </span>
          {mode.label.toLowerCase()}
        </button>}

        <button
          type="button"
          className="chip chip--fade"
          disabled={state.readOnly}
          onClick={() => openSheet('models')}
          aria-label={`Model: ${modelLabel}`}
        >
          {modelLabel}
        </button>

        <span className="strip__end">
          {left != null ? (
            <ContextRing left={left} />
          ) : usage?.totalTokens != null ? (
            <span className="strip__tok">{compact(usage.totalTokens)} tok</span>
          ) : null}
        </span>
      </div>}

      {uploading && <p className="composer__status" role="status">{tr("Uploading attachments…")}</p>}
      {attachments.length > 0 && (running || state.readOnly) && <p className="composer__status" role="status">
        {running ? 'Attachments are ready. Send them after this turn finishes.' : 'Take control of this terminal to send attachments.'}
      </p>}
      <div className="attachments" aria-label={tr("Attachments")}>
      <AnimatePresence>
        {attachments.map(({ path: image, name, isImage }) => (
          <motion.div
            key={image}
            className="pending"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={SNAP}
          >
            {isImage ? <img src={'/api/fs/media?path=' + encodeURIComponent(image)} alt={name} /> : <Folder size={20} />}
            <span className="pending__name">{name}</span>
            <button
              type="button"
              className="pending__x"
              aria-label={'Remove attachment ' + name}
              disabled={sending}
              onClick={() => setAttachments(current => current.filter(file => file.path !== image))}
            >
              ×
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
      </div>

      {state.readOnly && (
        <div className="composer__ro">
          <span className="livedot" data-busy={running || undefined} aria-hidden />
          <span>
            {state.terminal?.available
              ? `live ${engineOf(state.threadId) === 'terminal' ? 'Codex' : 'Claude'} terminal · send now or interrupt & steer`
              : state.terminal?.takeover
                ? 'direct Claude terminal · take control for native interrupt & steer'
                : 'terminal unavailable · messages wait in the queue'}
          </span>
          {state.terminal?.takeover && (
            <button
              type="button"
              className="composer__terminal"
              onClick={() => void helm.takeOverClaude()}
              aria-label="Stop the direct terminal and resume this Claude session in Tiller"
            >
              <Steer />
              Take control
            </button>
          )}
          {state.terminal?.available && value.trim() && (
            <>
              <button
                type="button"
                className="composer__terminal"
                onClick={() => {
                  const submitted = value;
                  void helm.interruptAndSteer(submitted).then((sent) => {
                    if (sent && valueRef.current === submitted) setValue('');
                  });
                }}
                aria-label="Interrupt and steer the live terminal"
              >
                <Steer />
                Interrupt &amp; steer
              </button>
              <button
                type="button"
                className="composer__terminal"
                onClick={() => {
                  const submitted = value;
                  void helm.queueForTerminal(submitted).then((queued) => {
                    if (queued && valueRef.current === submitted) setValue('');
                  });
                }}
                aria-label="Queue message for later"
              >
                <Queue />
                Queue
              </button>
            </>
          )}
        </div>
      )}

      {state.queued.length > 0 && (
        <div className="queued" aria-label="Queued messages">
          {state.queued.map((row) => (
            <div className="queued__chip" key={row.id}>
              <Queue />
              <span className="queued__text">{row.text}</span>
              <button
                type="button"
                className="queued__cancel"
                aria-label={`Cancel queued message: ${row.text}`}
                onClick={() => void helm.cancelQueued(row.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {paletteOpen && (
        <SlashPalette
          id={paletteId}
          query={query ?? ''}
          rows={rows}
          active={paletteActive}
          skills={skills}
          onPick={pickRow}
          onHover={setPaletteActive}
          onRetry={() => void loadSkills(true)}
          onClose={() => setPaletteDismissed(true)}
        />
      )}
      {confirmSheet}
      <div className="composer__shell" data-running={running || undefined}>
        <Sheet open={attachOpen} compact title={tr("Add to your message")} onClose={() => setAttachOpen(false)} returnFocusRef={attachRef}>
          <button type="button" className="row attachment-option" onClick={() => chooseAttachment(true)}>
            <Photo /><span className="row__main"><span className="row__title">{tr("Photos")}</span><span className="row__sub">{tr("Choose images from your library")}</span></span>
          </button>
          <button type="button" className="row attachment-option" onClick={() => chooseAttachment(false)}>
            <Folder /><span className="row__main"><span className="row__title">{tr("Files")}</span><span className="row__sub">{tr("Documents, code, and more")}</span></span>
          </button>
          <p className="attachment-limit">{tr("Up to 20 files · 25 MiB each · 50 MiB total")}</p>
        </Sheet>
        <input
          ref={fileRef}
          type="file"
          multiple
          className="visually-hidden"
          aria-label={tr("Attach files")}
          disabled={uploading || sending || state.readOnly}
          onChange={(event) => {
            void attach(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <button
          type="button"
          className="attach"
          aria-label={tr("Attach files")}
          ref={attachRef}
          aria-haspopup="dialog"
          aria-expanded={attachOpen}
          title={tr("Up to 20 files · 25 MiB each · 50 MiB total")}
          disabled={uploading || sending || state.readOnly}
          data-busy={uploading || undefined}
          onClick={() => setAttachOpen(true)}
        >
          <Plus />
        </button>
        <button
          type="button"
          className="attach"
          data-rec={recording || undefined}
          aria-label={recording ? 'Stop recording' : 'Dictate'}
          aria-pressed={recording}
          onClick={() => void toggleMic()}
        >
          <Mic />
        </button>
        <textarea
          ref={inputRef}
          className="composer__input"
          rows={1}
          value={value}
          placeholder={tr(
            helm.pendingClarify ? 'Answer the question…' : state.readOnly
              ? state.terminal?.available
                ? 'Send to the live terminal…'
                : 'Queue — sends when it’s free'
              : engineOf(state.threadId) === 'claude'
                ? running
                  ? 'Claude is working…'
                  : 'Ask anything…'
                : running
                  ? 'Steer this turn…'
                  : 'Ask anything…'
          )}
          aria-label={helm.pendingClarify ? 'Answer the question' : state.readOnly
            ? state.terminal?.available
              ? 'Message the live terminal'
              : 'Queue message until the terminal is free'
            : running
              ? 'Steer the running turn'
              : 'Message'}
          enterKeyHint="send"
          aria-controls={paletteOpen ? paletteId : undefined}
          aria-activedescendant={paletteOpen && rows.length ? optionId(paletteId, paletteActive) : undefined}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (paletteOpen) {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                if (!rows.length) return;
                event.preventDefault();
                const step = event.key === 'ArrowDown' ? 1 : -1;
                setPaletteActive((index) => (index + step + rows.length) % rows.length);
                return;
              }
              if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                const row = rows[paletteActive];
                if (row) {
                  event.preventDefault();
                  pickRow(row);
                  return;
                }
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                setPaletteDismissed(true);
                return;
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void submit();
            }
          }}
        />

        <div className="composer__buttons">
          <AnimatePresence mode="popLayout" initial={false}>
            {running && !state.readOnly && (
              <motion.button
                key="stop"
                type="button"
                className="send send--stop"
                aria-label="Stop the turn"
                initial={{ scale: 0.92, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.92, opacity: 0 }}
                whileTap={{ scale: 0.92, transition: PRESS }}
                transition={SNAP}
                onClick={() => {
                  buzz(HAPTIC.stop);
                  void helm.interrupt();
                }}
              >
                <Stop />
                <span>{tr('Stop')}</span>
              </motion.button>
            )}
            {voice && !running && !state.readOnly && !value.trim() && attachments.length === 0 && (voice.state.active || voice.allowed) ? (
              <motion.button
                key="voice"
                type="button"
                className="send send--voice"
                aria-label={voice.state.active ? tr('Open live voice') : tr('Start live voice')}
                disabled={voice.starting}
                initial={{ scale: 0.92, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.92, opacity: 0 }}
                whileTap={{ scale: 0.92, transition: PRESS }}
                transition={SNAP}
                onClick={() => {
                  buzz(HAPTIC.send);
                  if (voice.state.active) voice.setExpanded(true);
                  else void voice.start();
                }}
              >
                <Waveform size={18} />
              </motion.button>
            ) : (!running || value.trim() || attachments.length > 0) && (
              <motion.button
                key={state.readOnly ? (state.terminal?.available ? 'terminal' : 'queue') : running ? 'steer' : 'send'}
                type="button"
                className="send"
                data-kind={state.readOnly ? (state.terminal?.available ? 'terminal' : 'queue') : running ? 'steer' : 'send'}
                aria-label={helm.pendingClarify ? 'Answer the question' : state.readOnly
                  ? state.terminal?.available
                    ? 'Send to the terminal now'
                    : 'Queue message — sends when it’s free'
                  : running
                    ? 'Steer the turn'
                    : 'Send message'}
                disabled={uploading || sending || (attachments.length > 0 && (running || state.readOnly)) || (!value.trim() && !attachments.length)}
                initial={{ scale: 0.92, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.92, opacity: 0 }}
                whileTap={{ scale: 0.92, transition: PRESS }}
                transition={SNAP}
                onClick={submit}
              >
                {state.readOnly
                  ? state.terminal?.available
                    ? <Terminal />
                    : <Queue />
                  : running
                    ? <Steer />
                    : <ArrowUp />}
              </motion.button>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}
