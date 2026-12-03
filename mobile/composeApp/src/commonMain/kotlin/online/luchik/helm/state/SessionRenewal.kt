package online.luchik.helm.state

import online.luchik.helm.Storage

/**
 * Session bearers are fixed 30-day credentials; without renewal a pairing simply lapses (the
 * desktop pairing was due to lapse on 2026-10-19). The app rolls the bearer forward with
 * `POST /api/session/refresh` (C2) when it starts, when it returns to the foreground, hourly while
 * visible, and from a daily background job on Android.
 */

/** Renew at most this often; a daily background job always finds a day-old bearer due. */
const val SESSION_RENEW_AFTER_MS = 20L * 60 * 60 * 1000

/** A bearer this close to its expiry is renewed whenever possible, whatever the last renewal. */
const val SESSION_EXPIRY_MARGIN_MS = 7L * 24 * 60 * 60 * 1000

/** Where the last renewal (or the helm saying it has no such route) was recorded; not a secret. */
const val SESSION_RENEWED_AT_KEY = "session.renewedAt"

/** The expiry a `ts1.<expiresAtMs>.<nonce>.<signature>` session token carries; null for any other shape. */
fun sessionTokenExpiry(token: String): Long? {
    val parts = token.split('.')
    if (parts.size != 4 || parts[0] != "ts1") return null
    return parts[1].toLongOrNull()?.takeIf { it > 0 }
}

fun sessionRenewalDue(token: String, lastRenewedAt: Long?, now: Long): Boolean {
    val expiry = sessionTokenExpiry(token)
    if (expiry != null && expiry - now <= SESSION_EXPIRY_MARGIN_MS) return true
    // A clock that moved backwards past the last renewal must not postpone it for good.
    return lastRenewedAt == null || now < lastRenewedAt || now - lastRenewedAt >= SESSION_RENEW_AFTER_MS
}

/**
 * One pairing's identity, stable across renewals. What must not outlive a re-pair but must survive
 * the daily bearer rotation — personal-context grants and outbox, the clap-light selection, "is
 * this still the same workspace" guards — binds to this, never to the token itself.
 *
 * It is the credential the pairing began with, stored encrypted like the token. An install paired
 * before renewal existed adopts its current token on first use, so every binding already made from
 * that token still matches byte for byte and nothing resets on upgrade. Ask for it before the
 * first renewal replaces the token (the renewal paths do).
 */
object Pairing {
    const val KEY = "pairing.v1"

    fun id(): String? = Storage.get(KEY) ?: Storage.get("token")?.takeIf { it.isNotBlank() }?.also { Storage.put(KEY, it) }

    /** The gate accepted a new pairing: bindings made under the previous one lapse. */
    fun begin(credential: String) = Storage.put(KEY, credential)

    /** "Forget this helm". */
    fun forget() = Storage.put(KEY, "")
}
