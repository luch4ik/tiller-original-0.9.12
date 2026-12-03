package online.luchik.helm.voice

import io.ktor.http.decodeURLQueryComponent

/**
 * What a realtime link carries. `HelmClient.realtimeLink` builds a browser URL
 * (`…/voice.html#ticket=…&models=…&thread=…`), and every native client needs the
 * same two fields out of it: the one-use ticket that authenticates the upgrade,
 * and the conversation the call is bound to.
 *
 * Parsing lives here, in commonMain, so both transports read it the same way and
 * a test can pin the shape — Android's own copy used `Uri`, which no other
 * platform has.
 */
data class ParsedRealtimeLink(val base: String, val ticket: String?, val thread: String?, val models: List<String>)

fun parseRealtimeLink(link: String): ParsedRealtimeLink {
    // Everything after '#' is the fragment; a link without one carries no ticket.
    val hash = link.indexOf('#')
    // The origin, not the browser page: the socket URL is built from a base, and
    // a caller that has to strip `/voice.html` itself will eventually not.
    val base = (if (hash >= 0) link.substring(0, hash) else link).removeSuffix("/voice.html")
    val fragment = if (hash >= 0) link.substring(hash + 1) else ""
    var ticket: String? = null
    var thread: String? = null
    var models: List<String> = emptyList()
    for (pair in fragment.split('&')) {
        if (pair.isEmpty()) continue
        val split = pair.indexOf('=')
        if (split <= 0) continue
        val decoded = runCatching { pair.substring(split + 1).decodeURLQueryComponent() }.getOrNull() ?: continue
        when (pair.substring(0, split)) {
            "ticket" -> ticket = decoded.takeIf { it.isNotBlank() }
            "thread" -> thread = decoded.takeIf { it.isNotBlank() }
            "models" -> models = decoded.split(',').filter { it.isNotBlank() }
        }
    }
    return ParsedRealtimeLink(base, ticket, thread, models)
}
