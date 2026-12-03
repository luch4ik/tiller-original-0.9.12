/**
 * Web-push: the away-mode channel. Subscriptions and the VAPID keypair
 * persist under TILLER_STATE_DIR so restarts keep both. Pushes go straight
 * to the browser push services (FCM/Mozilla) — no third-party relay.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import webpush, { type PushSubscription } from 'web-push';
import { pushEndpointAllowed } from './pushPolicy.js';
export { pushEndpointAllowed } from './pushPolicy.js';

const STATE_DIR = process.env.TILLER_STATE_DIR ?? '.';
const KEYS_FILE = path.join(STATE_DIR, 'push-vapid.json');
const SUBS_FILE = path.join(STATE_DIR, 'push-subs.json');

function loadJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function saveJson(file: string, value: unknown): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (err) {
    console.error(`[push] failed to persist ${file}: ${(err as Error).message}`);
  }
}

// VAPID identity — generated once per deployment, then stable.
let keys = loadJson<{ publicKey: string; privateKey: string } | null>(KEYS_FILE, null);
if (!keys?.publicKey || !keys?.privateKey) {
  keys = webpush.generateVAPIDKeys();
  saveJson(KEYS_FILE, keys);
  console.error('[push] generated new VAPID keypair');
}
webpush.setVapidDetails('mailto:user@example.invalid', keys.publicKey, keys.privateKey);
if (existsSync(KEYS_FILE)) chmodSync(KEYS_FILE, 0o600);

let subs = loadJson<PushSubscription[]>(SUBS_FILE, []);
if (!existsSync(SUBS_FILE)) saveJson(SUBS_FILE, subs);
// Endpoints + p256dh/auth keys let anyone push to the owner's browser: owner-only.
if (existsSync(SUBS_FILE)) chmodSync(SUBS_FILE, 0o600);

export function vapidPublicKey(): string {
  return keys!.publicKey;
}

export function subscriberCount(): number {
  return subs.length;
}

// Only browser push services may be registered. Anything else would turn
// pushAll() into an authenticated POST cannon aimed at an attacker-chosen URL.
const MAX_SUBSCRIPTIONS = 32;

/** False when the endpoint is not a recognised push service; nothing is stored then. */
export function addSubscription(sub: PushSubscription): boolean {
  if (!pushEndpointAllowed(sub?.endpoint)) return false;
  try { webpush.generateRequestDetails(sub, 'validate', { TTL:600 }); }
  catch { return false; }
  const others = subs.filter((s) => s.endpoint !== sub.endpoint);
  subs = [...others.slice(-(MAX_SUBSCRIPTIONS - 1)), sub];
  saveJson(SUBS_FILE, subs);
  return true;
}

export function removeSubscription(endpoint: string): void {
  subs = subs.filter((s) => s.endpoint !== endpoint);
  saveJson(SUBS_FILE, subs);
}

export type PushPayload = { title: string; body?: string; tag?: string; threadId?: string };

/** True when the ntfy lane is live — a push reaches devices with zero web-push subs. */
export function ntfyConfigured(): boolean {
  return process.env.TILLER_ISOLATED_CHAT !== '1' && Boolean(NTFY_URL && NTFY_TOPIC);
}

// ntfy / UnifiedPush lane — reaches the native app through any UnifiedPush
// distributor (or the ntfy app directly), which web-push cannot: WebViews have
// no service workers and background SSE dies under Doze. Publish-only, no SDK:
// one POST per notification. Off unless TILLER_NTFY_URL + TILLER_NTFY_TOPIC
// are set; TILLER_NTFY_TOKEN adds bearer auth for a private server.
const NTFY_URL = (process.env.TILLER_NTFY_URL ?? '').replace(/\/+$/, '');
const NTFY_TOPIC = process.env.TILLER_NTFY_TOPIC ?? '';
const NTFY_TOKEN = process.env.TILLER_NTFY_TOKEN ?? '';
const PUBLIC_URL = process.env.TILLER_PUBLIC_URL ?? '';
/** The current ntfy failure, so an outage is one line when it starts and one when it clears. */
let ntfyFault: string | null = null;
function ntfyState(fault: string | null): void {
  if (fault === ntfyFault) return;
  if (fault) console.error(`[push] ntfy publish failed: ${fault}`);
  else console.log('[push] ntfy publish recovered');
  ntfyFault = fault;
}

export function notificationUrl(base: string, threadId?: string): string {
  const url = new URL(base);
  if (threadId) url.searchParams.set('thread', threadId);
  return url.toString();
}

/** True when ntfy accepted the notification. */
async function ntfyPublish(payload: PushPayload): Promise<boolean> {
  if (!ntfyConfigured()) return false;
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (NTFY_TOKEN) headers.Authorization = `Bearer ${NTFY_TOKEN}`;
    // Published as JSON to the server root, never as Title/Tags headers: header
    // values are Latin-1, so a Hebrew, Cyrillic or emoji title made fetch throw
    // before anything was sent and that alert was simply lost.
    const res = await fetch(`${NTFY_URL}/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        topic: NTFY_TOPIC,
        title: payload.title,
        message: payload.body || payload.title,
        // Approvals are the away-mode moment — urgent, so the distributor
        // bypasses quiet delivery; everything else rides the default.
        priority: payload.tag?.startsWith('tiller-approval') ? 5 : 3,
        tags: [payload.tag ?? 'tiller'],
        ...(PUBLIC_URL ? { click: notificationUrl(PUBLIC_URL, payload.threadId) } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      ntfyState(`${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim());
      return false;
    }
    ntfyState(null);
    return true;
  } catch (err) {
    ntfyState(`unreachable: ${(err as Error).message}`);
    return false;
  }
}

/** The push service's host only: the endpoint path is itself a credential. */
function pushHost(endpoint: string): string {
  try { return new URL(endpoint).host; } catch { return 'an unknown push service'; }
}

/**
 * Fan a notification out to every device; prune the ones that are gone.
 * Resolves to how many channels took it (web-push subscriptions plus ntfy),
 * so a caller can tell an alert nobody received from one that landed.
 */
export async function pushAll(payload: PushPayload): Promise<number> {
  const body = JSON.stringify(payload);
  const accepted = await Promise.all([
    ntfyPublish(payload),
    ...subs.map(async (sub) => {
      try {
        if(!pushEndpointAllowed(sub.endpoint))return false;
        if(process.env.TILLER_ISOLATED_CHAT==='1') {
          const details=webpush.generateRequestDetails(sub,body,{TTL:600});
          const r=await fetch((process.env.TILLER_PROXY_URL||'http://127.0.0.1:8663')+'/v1/private/push',{
            method:'POST',headers:{'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(20000),
            body:JSON.stringify({endpoint:details.endpoint,headers:details.headers,body:details.body.toString('base64')}),
          });
          if(!r.ok)throw Object.assign(Error('Push unavailable'),{statusCode:r.status});
        }else await webpush.sendNotification(sub, body, { TTL: 600, timeout:15000 });
        return true;
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          removeSubscription(sub.endpoint);
          return false;
        }
        // Everything else used to vanish here, so a broken VAPID key or a push
        // service outage looked exactly like "nothing to send".
        console.error(`[push] web push to ${pushHost(sub.endpoint)} failed: ${err?.statusCode ?? ''} ${String(err?.body ?? err?.message ?? err).slice(0, 200)}`.replace(/\s+/g, ' ').trim());
        return false;
      }
    }),
  ]);
  return accepted.filter(Boolean).length;
}
