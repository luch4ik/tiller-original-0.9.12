package online.luchik.helm.state

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.longOrNull

data class SessionNamingModel(val id: String, val label: String)

data class SessionNamingSettings(
    val enabled: Boolean,
    val model: String,
    val configured: Boolean,
    val models: List<SessionNamingModel>,
    val pending: Int,
    val error: String?,
)

fun parseSessionNaming(body: JsonObject): SessionNamingSettings {
    fun text(value: JsonObject, key: String): String =
        requireNotNull((value[key] as? JsonPrimitive)?.takeIf { it.isString }?.content)
    fun flag(key: String): Boolean =
        requireNotNull((body[key] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull)
    val models = (body["models"] as? JsonArray)?.map { entry ->
        val model = requireNotNull(entry as? JsonObject)
        SessionNamingModel(text(model, "id"), text(model, "label"))
    } ?: error("Invalid session naming models")
    val model = text(body, "model")
    require(models.any { it.id == model })
    val pending = requireNotNull((body["pending"] as? JsonPrimitive)?.takeUnless { it.isString }?.longOrNull)
    require(pending in 0..Int.MAX_VALUE.toLong())
    val failure = if (body["error"] == JsonNull) null else text(body, "error")
    return SessionNamingSettings(
        enabled = flag("enabled"),
        model = model,
        configured = flag("configured"),
        models = models,
        pending = pending.toInt(),
        error = failure,
    )
}
