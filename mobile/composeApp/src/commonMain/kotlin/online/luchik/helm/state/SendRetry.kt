package online.luchik.helm.state

import kotlinx.serialization.json.*

/** 64-bit FNV-1a over UTF-8 bytes as 16 hex digits — a stable, non-reversible retry key. */
internal fun fnv1a64Hex(text: String): String {
    var hash = 0xcbf29ce484222325uL.toLong()
    for (byte in text.encodeToByteArray()) {
        hash = hash xor (byte.toLong() and 0xff)
        hash *= 0x100000001b3L
    }
    return hash.toULong().toString(16).padStart(16, '0')
}

/** Reuse the ID after an unknown HTTP outcome, not after an acknowledged send. */
internal class SendRetry(private val read: () -> String? = { null }, private val write: (String) -> Unit = {}) {
    private var pending: Pair<String, String>? = runCatching {
        val saved = Json.parseToJsonElement(read() ?: return@runCatching null).jsonObject
        saved.str("signature")!! to saved.str("id")!!
    }.getOrNull()
    fun id(signature: String, fresh: () -> String): String {
        // Only a hash reaches preferences: the signature carries the full
        // text of what the operator typed. A legacy plaintext marker simply
        // never matches and is replaced on the next send.
        val key = fnv1a64Hex(signature)
        if (pending?.first == key) return pending!!.second
        return fresh().also {
            pending = key to it
            write(buildJsonObject { put("signature", key); put("id", it) }.toString())
        }
    }
    fun accepted(id: String) { if (pending?.second == id) { pending = null; write("") } }
}
