/**
 * The laptop's screen, for when live sessions misbehave. A standalone page:
 * the native app opens it in a browser with a one-use ticket in the fragment
 * (never sent to the server as part of the URL); signed-in web gets one itself.
 * Bytes travel noVNC ⇄ /api/screen/ws ⇄ the laptop helm ⇄ wayvnc.
 */
import RFB from '@novnc/novnc';
import './screen.css';
import { keysymsForText, NAMED_KEYS } from '../lib/screenKeys';

const status = document.getElementById('status')!;
const note = document.getElementById('note')!;
const keys = document.getElementById('keys') as HTMLTextAreaElement;
const keyboard = document.getElementById('keyboard')!;
const viewOnly = document.getElementById('viewonly')!;

function say(state: 'connecting' | 'live' | 'closed', label: string, detail?: string): void {
  status.dataset.state = state;
  status.textContent = label;
  note.hidden = !detail;
  note.textContent = detail ?? '';
}

/** The fragment's ticket, scrubbed from the address bar at once; else ask with this browser's session. */
async function ticket(): Promise<string | null> {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('ticket');
  if (fromLink) {
    history.replaceState(null, '', location.pathname);
    return fromLink;
  }
  const response = await fetch('/api/screen/ticket', { method: 'POST', credentials: 'same-origin' }).catch(() => null);
  if (!response?.ok) return null;
  return (await response.json().catch(() => null))?.ticket ?? null;
}

async function open(): Promise<void> {
  say('connecting', 'connecting');
  const pass = await ticket();
  if (!pass) {
    say('closed', 'not signed in', 'Open the laptop screen from Tiller again.');
    return;
  }
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const rfb = new RFB(document.getElementById('screen')!, `${scheme}://${location.host}/api/screen/ws?ticket=${encodeURIComponent(pass)}`);
  // The native app draws its own car keyboard over the screen and has no DOM
  // focus to type into. Expose the same path a physical keyboard uses: press
  // or release one X keysym at a time, modifiers included.
  (window as Window & { tillerKey?: (keysym: number, down?: boolean) => void }).tillerKey =
    (keysym, down) => rfb.sendKey(keysym, null, down);
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.qualityLevel = 6;
  rfb.compressionLevel = 2;
  rfb.addEventListener('connect', () => say('live', 'live'));
  rfb.addEventListener('disconnect', (event: Event) => {
    const clean = (event as CustomEvent<{ clean: boolean }>).detail?.clean;
    say('closed', 'closed', clean
      ? 'The screen closed. Open it again from Tiller to reconnect.'
      : 'Could not reach the laptop screen. Check that the laptop is awake, then open it again from Tiller.');
  });

  viewOnly.addEventListener('click', () => {
    rfb.viewOnly = !rfb.viewOnly;
    viewOnly.setAttribute('aria-pressed', String(rfb.viewOnly));
  });

  // A phone keyboard needs a focused text field; what it types is sent as key
  // presses. Physical keyboards already reach the canvas through noVNC.
  keyboard.addEventListener('click', () => {
    const on = keyboard.getAttribute('aria-pressed') !== 'true';
    keyboard.setAttribute('aria-pressed', String(on));
    if (on) keys.focus(); else keys.blur();
  });
  keys.addEventListener('blur', () => keyboard.setAttribute('aria-pressed', 'false'));
  keys.addEventListener('keydown', (event) => {
    const named = NAMED_KEYS[event.key];
    if (named === undefined) return;
    event.preventDefault();
    rfb.sendKey(named, event.code || null);
  });
  keys.addEventListener('input', () => {
    for (const sym of keysymsForText(keys.value)) rfb.sendKey(sym, null);
    keys.value = '';
  });

  document.getElementById('close')!.addEventListener('click', () => {
    rfb.disconnect();
    // Opened by the app: hand back; opened directly: leave for Tiller itself.
    if (history.length > 1) history.back(); else location.replace('/');
  });
}

void open();
