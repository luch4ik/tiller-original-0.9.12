package online.luchik.helm

import kotlinx.serialization.json.*

/** The picker and call launcher must offer the same platform-supported lanes. */
fun supportedVoiceModels(catalogue: JsonObject, transports: Set<String>): List<String> {
    val details = (catalogue["modelDetails"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
    val routes = details.associate {
        (it["id"] as? JsonPrimitive)?.contentOrNull to (it["transport"] as? JsonPrimitive)?.contentOrNull
    }
    return (catalogue["models"] as? JsonArray).orEmpty().mapNotNull {
        (it as? JsonPrimitive)?.contentOrNull
    }.filter { (routes[it] ?: "webrtc") in transports }.distinct()
}

/**
 * The lane a call starts on.
 *
 * A saved pick is honoured while it is still offered here — the picker must
 * never look like it changed behind the user's back. The one exception is the
 * same one the web client already makes: a lane the helm has seen fail is
 * skipped for a lane that works, so a dead provider does not make voice look
 * broken until the user finds Settings.
 */
fun selectedVoiceModel(catalogue: JsonObject, transports: Set<String>, saved: String?): String? {
    val models = supportedVoiceModels(catalogue, transports)
    val failed = (catalogue["modelDetails"] as? JsonArray).orEmpty().filterIsInstance<JsonObject>()
        .filter { (it["health"] as? JsonObject)?.get("status")?.jsonPrimitive?.contentOrNull == "failed" }
        .mapNotNull { (it["id"] as? JsonPrimitive)?.contentOrNull }
        .toSet()
    if (!saved.isNullOrBlank()) {
        // Not offered here at all: leave it alone and let the caller say so,
        // rather than quietly substituting a different lane.
        if (saved !in models) return null
        if (saved !in failed) return saved
        return models.firstOrNull { it !in failed } ?: saved
    }
    return models.firstOrNull { it !in failed } ?: models.firstOrNull()
}
