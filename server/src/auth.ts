import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import path from 'node:path';

const VERSION = 'ts1';
/** A device session lives this long unless POST /api/session/refresh rolls it forward. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = SESSION_TTL_MS;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function signature(secret: string, unsigned: string): string {
  return createHmac('sha256', secret).update(unsigned).digest('base64url');
}

/**
 * Mint a scoped client credential after the operator enrollment secret has
 * been checked. The enrollment secret is never itself accepted by protected
 * routes, so a copied onboarding URL cannot become a permanent bearer token.
 */
export function mintSessionToken(
  secret: string,
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
): string {
  const expiresAt = now + ttlMs;
  // The issue time rides in the nonce, ahead of a `~` that base64url never
  // produces: verifiers that predate it treat the nonce as opaque, so the
  // format stays `ts1` and old helms on either side of the laptop bridge keep
  // accepting these tokens.
  const unsigned = `${VERSION}.${expiresAt}.${now.toString(36)}~${randomBytes(18).toString('base64url')}`;
  return `${unsigned}.${signature(secret, unsigned)}`;
}

/**
 * When a session token was minted. Tokens from before the issue time was
 * recorded only carry their expiry; every one of those was a 30-day session,
 * so expiry minus that TTL is when it was issued.
 */
export function sessionIssuedAt(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return null;
  const expiresAt = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAt)) return null;
  const marker = parts[2].indexOf('~');
  if (marker < 0) return expiresAt - DEFAULT_TTL_MS;
  const issuedAt = parseInt(parts[2].slice(0, marker), 36);
  return /^[0-9a-z]{1,11}$/.test(parts[2].slice(0, marker)) && Number.isSafeInteger(issuedAt) ? issuedAt : null;
}

/**
 * `notBefore` is the revocation epoch: a session issued before it is refused
 * even though its signature and expiry are fine, which is how every device is
 * signed out at once without rotating the signing key.
 */
export function verifySessionToken(secret: string, token: string, now = Date.now(), notBefore = 0): boolean {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
  const unsigned = parts.slice(0, 3).join('.');
  if (!safeEqual(parts[3], signature(secret, unsigned))) return false;
  if (notBefore > 0) {
    const issuedAt = sessionIssuedAt(token);
    if (issuedAt === null || issuedAt < notBefore) return false;
  }
  return true;
}

/**
 * The revocation epoch (ms since 1970): the later of TILLER_SESSION_EPOCH_MS
 * and `session-epoch.json` in the state directory (a bare number or
 * `{"epochMs": n}`), so an operator can sign everyone out by editing a file,
 * without a restart. The file is re-read at most every few seconds; an
 * unreadable file is reported once per distinct problem, never treated as 0
 * silently.
 */
export class SessionEpoch {
  private cached = { at: -Infinity, value: 0 };
  private fault: string | null = null;
  constructor(
    private readonly stateDir: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = Date.now,
    private readonly refreshMs = 5_000,
  ) {}

  current(): number {
    const now = this.now();
    if (now - this.cached.at < this.refreshMs) return this.cached.value;
    const fromEnv = Number(this.env.TILLER_SESSION_EPOCH_MS ?? 0);
    let fromFile = 0;
    try {
      const raw: unknown = JSON.parse(readFileSync(path.join(this.stateDir, 'session-epoch.json'), 'utf8'));
      const value = typeof raw === 'number' ? raw : (raw as { epochMs?: unknown })?.epochMs;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('expected a number of milliseconds');
      fromFile = value;
      this.fault = null;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        const message = (error as Error).message;
        if (message !== this.fault) {
          this.fault = message;
          console.error(`[auth] session-epoch.json is unreadable and was ignored: ${message}`);
        }
        // Keep the last good epoch rather than reopening every revoked session.
        fromFile = this.cached.value;
      }
    }
    const value = Math.max(Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : 0, fromFile);
    this.cached = { at: now, value };
    return value;
  }
}

const SCOPED_VERSION = 'ts2';

/**
 * A credential for one privileged automation lane (today: `deploy`). It is
 * deliberately NOT a session token: `verifySessionToken` rejects it, and a
 * session token never satisfies `verifyScopedToken`, so a leaked phone
 * session cannot drive the deploy gate and the deploy script cannot chat.
 */
export function mintScopedToken(secret: string, scope: string, now = Date.now(), ttlMs = 10 * 60 * 1000): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(scope)) throw new Error('Invalid scope');
  const unsigned = `${SCOPED_VERSION}.${now + ttlMs}.${scope}.${randomBytes(18).toString('base64url')}`;
  return `${unsigned}.${signature(secret, unsigned)}`;
}

export function verifyScopedToken(secret: string, token: string, scope: string, now = Date.now()): boolean {
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== SCOPED_VERSION || parts[2] !== scope) return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
  return safeEqual(parts[4], signature(secret, parts.slice(0, 4).join('.')));
}

export function enrollmentTokenMatches(secret: string, presented: string): boolean {
  return Boolean(presented) && safeEqual(secret, presented);
}

/** Atomic, durable consumption. Store only a keyed fingerprint, never a credential.
 * Keep this directory across deployments. Rotating TILLER_ENROLLMENT_TOKEN
 * permits a new pairing without revoking sessions signed by TILLER_TOKEN.
 */
export function consumeEnrollment(stateDir: string, signingSecret: string, enrollment: string): boolean {
  const directory = path.join(stateDir, 'enrollment-used');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fingerprint = createHmac('sha256', signingSecret).update(enrollment).digest('hex');
  let fd: number;
  try { fd = openSync(path.join(directory, fingerprint), 'wx', 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try { writeSync(fd, `${Date.now()}\n`); fsyncSync(fd); }
  finally { closeSync(fd); }
  const directoryFd = openSync(directory, 'r');
  try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  return true;
}
