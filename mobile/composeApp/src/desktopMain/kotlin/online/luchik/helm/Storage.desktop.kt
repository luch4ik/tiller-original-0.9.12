package online.luchik.helm

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermissions
import java.util.prefs.Preferences
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * One JSON file under XDG config, mode 0600, written atomically. The first
 * run migrates whatever the dev harness left in java.util.prefs so an
 * enrolled laptop does not have to pair again.
 */
actual object Storage {
    private val file: File by lazy {
        val base = System.getenv("XDG_CONFIG_HOME")?.takeIf { it.isNotBlank() }
            ?: (System.getProperty("user.home") + "/.config")
        File(base, "tiller-desktop/state.json")
    }
    private val json = Json { prettyPrint = true }
    private val values: MutableMap<String, String> by lazy { load() }

    private fun load(): MutableMap<String, String> {
        val map = mutableMapOf<String, String>()
        if (file.exists()) {
            runCatching {
                json.parseToJsonElement(file.readText()).jsonObject.forEach { (k, v) ->
                    map[k] = v.jsonPrimitive.content
                }
            }
            return map
        }
        runCatching {
            val prefs = Preferences.userRoot().node("online.luchik.helm")
            prefs.keys().forEach { key -> prefs.get(key, null)?.let { map[key] = it } }
        }
        if (map.isNotEmpty()) persist(map)
        return map
    }

    private fun persist(map: Map<String, String>, strict: Boolean = false) {
        val result=runCatching {
            file.parentFile.mkdirs()
            val tmp = File(file.parentFile, file.name + ".tmp")
            tmp.writeText(json.encodeToString(JsonObject.serializer(), JsonObject(map.mapValues { JsonPrimitive(it.value) })))
            runCatching { Files.setPosixFilePermissions(tmp.toPath(), PosixFilePermissions.fromString("rw-------")) }
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        }
        if(strict)result.getOrThrow()
    }

    @Synchronized
    actual fun get(key: String): String? = when(key) {
        "context.outbox.v1" -> ContextVault.read(file.parentFile)
        "context.grant.v1" -> ContextVault.read(File(file.parentFile,"context-grant"))
        else -> migratedHelmUrl(key, values[key]?.takeIf { it.isNotEmpty() }) { put(key, it) }
    }

    @Synchronized
    actual fun put(key: String, value: String) {
        if(key == "context.outbox.v1") { ContextVault.write(file.parentFile, value); return }
        if(key == "context.grant.v1") { ContextVault.write(File(file.parentFile,"context-grant"), value); return }
        val previous=values[key]
        if (value.isEmpty()) values.remove(key) else values[key] = value
        try { persist(values,strict=key.startsWith("context.")) }
        catch(error: Exception) {
            if(previous==null)values.remove(key) else values[key]=previous
            throw error
        }
    }
}
