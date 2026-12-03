/** Defense in depth, not a guarantee that arbitrary prose contains no private data.
 * Apply BEFORE clipping so a truncated credential cannot evade the patterns.
 * Mirrors the server-side list (2026-09-20 review, finding 19): labels also
 * cover `*_KEY`, `*_KEY_ID`, passphrase, pwd, auth, sig/signature; literals
 * also cover bare JWTs, Slack `xox*`, Google `AIza`, and `Basic <base64>`. */
export function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[private key removed]')
    .replace(/(\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi, '$1[redacted]')
    // Long labels anywhere in a name; the short ones (key, pwd, auth, sig) only at a letter boundary, so
    // `PRIVATE_KEY=`, `privateKey=`, `AWS_ACCESS_KEY_ID=`, `db_pwd=`, `x-auth:` and `?sig=` are caught while
    // `hotkey=`, `monkey=`, `design=` and `author:` are not. Same rule as the server's toolNarration pass.
    .replace(/(\b[a-z0-9_-]*(?:api[_-]?key|private[_-]?key|access[_-]?key|secret|token|password|passwd|passphrase|credential|signature|(?<![a-z])(?:key|auth|sig|pwd)(?![a-z]))[a-z0-9_-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[redacted]')
    .replace(/\bBearer\s+[a-z0-9._~+\/-]+=*/gi, 'Bearer [redacted]')
    // `Basic <base64>` only when it looks like credentials (12+ chars, mixed case or digits), never a plain word.
    .replace(/\bBasic\s+(?=\S*[a-z])(?=\S*[A-Z0-9+\/=])[A-Za-z0-9+\/_-]{12,}={0,2}/g, 'Basic [redacted]')
    .replace(/\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/gi, '[redacted]')
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|AKIA[A-Z0-9]{16}|xox[abprs]-[a-z0-9-]{10,}|AIza[a-z0-9_-]{30,})\b/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@');
}
