"""Live browser QA for the socket voice lanes: no physical microphone.

`voice-lane-canary.mjs` proves the helm serves a bridge lane to a Node client.
This proves the *app* uses it -- the real ChatVoice in the real page, with a
real microphone (Chrome's synthetic capture, fed a speech fixture), real
capture resampling and real playout. The Android APK and the iPhone PWA are
both shells around this same web client, so this is the phone check too.

  python3 scripts/voice-browser-canary.py [model] [--speech /path/file.wav]

Run it on the helm host: it mints a session from the helm's own env (the
`?token=` link exchanges the operator's SINGLE-USE enrollment secret, which
this deliberately never touches -- it sets the session cookie directly).
"""
import asyncio
import base64
import hashlib
import hmac
import json
import secrets
import sys
import time
from pathlib import Path

import wave

import nodriver as uc

HELM = 'http://127.0.0.1:4173'
MODEL = next((a for a in sys.argv[1:] if not a.startswith('-')), 'gemini-3.8-live')
SPEECH = '/tmp/tiller-voice-qa.wav'
if '--speech' in sys.argv:
    SPEECH = sys.argv[sys.argv.index('--speech') + 1]

# Installed before any app code: records what the client sends and receives,
# and counts playout starts, without the app knowing it is being watched.
HOOK = r"""
(() => {
  window.__qa = {sent: [], recv: {}, audioBytes: 0, played: 0, socket: null, errors: [], url: null};
  window.addEventListener('unhandledrejection', e => window.__qa.errors.push('rejection: ' + ((e.reason && e.reason.message) || e.reason)));
  window.addEventListener('error', e => window.__qa.errors.push('error: ' + e.message));
  const Native = window.WebSocket;
  function Patched(url, protocols) {
    const socket = new Native(url, protocols);
    window.__qa.url = String(url);
    const send = socket.send.bind(socket);
    socket.send = data => {
      try { const m = JSON.parse(data); if (m.type) window.__qa.sent.push(m.type); } catch {}
      return send(data);
    };
    socket.addEventListener('message', event => {
      try {
        const m = JSON.parse(event.data);
        if (!m.type) return;
        window.__qa.recv[m.type] = (window.__qa.recv[m.type] || 0) + 1;
        if (m.type === 'response.output_audio.delta' && typeof m.delta === 'string')
          window.__qa.audioBytes += Math.floor(m.delta.length * 3 / 4);
      } catch {}
    });
    window.__qa.socket = socket;
    return socket;
  }
  Patched.prototype = Native.prototype;
  for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Patched[key] = Native[key];
  window.WebSocket = Patched;
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) { window.__qa.played++; return start.apply(this, args); };
})();
"""


def padded_speech(source: str) -> str:
    """Append silence to the fixture before Chrome loops it.

    The vendors close a turn on a pause, so a capture file that runs straight
    from the end of speech back into the start of speech never ends a turn --
    the call connects, the model hears every word and answers nothing. A
    microphone in a real room has that pause for free; a looped file does not.
    """
    with wave.open(source, 'rb') as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise SystemExit('the fixture must be 16-bit mono PCM')
        frames, rate = handle.readframes(handle.getnframes()), handle.getframerate()
    target = '/tmp/tiller-voice-qa-padded.wav'
    with wave.open(target, 'wb') as handle:
        handle.setnchannels(1); handle.setsampwidth(2); handle.setframerate(rate)
        handle.writeframes(frames + b'\x00' * (rate * 2 * 2))
    return target


def session_token() -> str:
    """The `ts1.…` session the helm's own cookie carries. Signed, not exchanged."""
    env = dict(
        line.split('=', 1) for line in
        Path.home().joinpath('.config/tiller/env').read_text().splitlines()
        if '=' in line and not line.strip().startswith('#'))
    env = {k.strip(): v.strip() for k, v in env.items()}
    expires = int(time.time() * 1000) + 30 * 60_000
    unsigned = 'ts1.%d.%s' % (expires, base64.urlsafe_b64encode(secrets.token_bytes(18)).decode().rstrip('='))
    signature = hmac.new(env['TILLER_TOKEN'].encode(), unsigned.encode(), hashlib.sha256).digest()
    return unsigned + '.' + base64.urlsafe_b64encode(signature).decode().rstrip('=')


async def read(tab, expression):
    try:
        value = await tab.evaluate(expression)
    except Exception as error:      # an evaluation that throws is data here, not a crash
        return '<threw: %s>' % str(error)[:120]
    text = getattr(value, 'value', value)
    return text if isinstance(text, (str, int, float, bool, type(None))) else str(text)


async def main():
    browser = await uc.start(headless=True, browser_args=[
        '--autoplay-policy=no-user-gesture-required', '--mute-audio',
        '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
        '--use-file-for-fake-audio-capture=' + padded_speech(SPEECH)])
    try:
        tab = await browser.get('about:blank')
        await tab.send(uc.cdp.network.set_cookie(
            name='tiller_session', value=session_token(), url=HELM, http_only=True, path='/'))
        await tab.get(HELM)
        await asyncio.sleep(4)
        # Installed after load, before the click: the socket only exists once a
        # call starts, so this still sees every frame it sends and receives.
        await tab.evaluate(HOOK)
        if await read(tab, 'typeof window.__qa') != 'object':
            print('BLOCKED: the instrumentation did not install')
            return 2
        if not await read(tab, 'document.querySelector("button[aria-label=\'Start live voice\']") !== null'):
            print('BLOCKED: the voice button is not on screen; the page did not reach a ready state')
            print((await read(tab, 'document.body.innerText') or '')[:400])
            return 2

        await tab.evaluate('localStorage.setItem("tiller.voice.model", %s)' % json.dumps(MODEL))
        await tab.evaluate('document.querySelector("button[aria-label=\'Start live voice\']").click()')
        print('started a call on %s (speech fixture: %s)' % (MODEL, Path(SPEECH).name))

        state = {}
        for _ in range(75):
            await asyncio.sleep(1)
            state = json.loads(await read(tab, 'JSON.stringify(window.__qa)') or '{}')
            if state.get('audioBytes') and state.get('played'):
                break

        recv = state.get('recv') or {}
        sent = state.get('sent') or []
        result = {'model': MODEL, 'audioBytes': state.get('audioBytes', 0), 'played': state.get('played', 0),
                  'sentFrames': {kind: sent.count(kind) for kind in sorted(set(sent))},
                  'recvEvents': {kind: recv[kind] for kind in sorted(recv)},
                  'socketUrl': state.get('url'), 'readyState': await read(tab, 'String(window.__qa.socket ? window.__qa.socket.readyState : "none")'),
                  'errors': state.get('errors', [])[:5]}
        print('\nRESULT ' + json.dumps(result))
        checks = {
            'mic frames reached the helm': sent.count('input_audio_buffer.append') > 0,
            'the lane answered with audio': state.get('audioBytes', 0) > 0,
            'the browser played that audio': state.get('played', 0) > 0,
        }
        for name, ok in checks.items():
            print(('  PASS ' if ok else '  FAIL ') + name)
        if not all(checks.values()):
            print('page says: ' + str(await read(tab, 'document.body.innerText'))[:400])
        return 0 if all(checks.values()) else 1
    finally:
        browser.stop()


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
