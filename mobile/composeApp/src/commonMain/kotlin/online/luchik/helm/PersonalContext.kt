package online.luchik.helm

import androidx.compose.runtime.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*
import online.luchik.helm.net.HelmClient
import online.luchik.helm.state.nowMs
import kotlin.random.Random

data class ContextSample(val kind: String, val category: String, val values: JsonObject, val at: Long = nowMs(), val checkpoint: Pair<String,String>? = null)
expect object ContextPlatform {
    fun capability(category: String): String
    fun request(category: String)
    suspend fun sample(categories: Set<String>): List<ContextSample>
}

/** Serialized producer/uploader. The encrypted outbox is bound to both the
 * authenticated workspace and local pairing, never replayed into a new share. */
object PersonalContext {
    var status by mutableStateOf<JsonObject?>(null); private set
    var error by mutableStateOf<String?>(null); private set
    var queued by mutableStateOf(0); private set
    private var dropped=0
    private val mutex = Mutex()
    private val diagnosticMutex = Mutex()
    private val diagnostics = mutableListOf<ContextSample>()
    private const val SLOT = "context.outbox.v1"
    private fun id() = List(4) { Random.nextInt().toUInt().toString(16) }.joinToString("")
    suspend fun setEnabled(category: String, enabled: Boolean) = mutex.withLock {
        Storage.put("context.enabled."+category,enabled.toString())
        ContextPlatform.request("refresh-"+category)
        if(category=="activity")Storage.put("context.usage.cursor",nowMs().toString())
        if(!enabled) {
            // Disabling a local source purges its pending data immediately, even offline.
            val saved=Storage.get(SLOT)?.let { Json.parseToJsonElement(it).jsonObject }
            if(saved!=null) Storage.put(SLOT,JsonObject(saved+mapOf("events" to JsonArray(saved["events"]!!.jsonArray.filter { it.jsonObject["category"]?.jsonPrimitive?.content!=category }))).toString())
            if(category=="diagnostics")diagnosticMutex.withLock { diagnostics.clear() }
        }
    }
    suspend fun diagnostic(kind: String, values: JsonObject) = diagnosticMutex.withLock {
        val current=status ?: return@withLock
        if(current["paused"]?.jsonPrimitive?.boolean==true || runCatching { Storage.get("context.enabled.diagnostics") }.getOrNull()!="true") return@withLock
        if(current["consent"]?.jsonObject?.get("diagnostics")?.jsonObject?.get("sync")?.jsonPrimitive?.boolean!=true) return@withLock
        if(diagnostics.size<100)diagnostics+=ContextSample(kind,"diagnostics",values) else dropped=(dropped+1).coerceAtMost(1_000_000)
    }
    suspend fun refresh(client: HelmClient): JsonObject = client.contextStatus().also { next ->
        if(status?.get("consent") != next["consent"] || next["paused"]?.jsonPrimitive?.boolean==true)
            diagnosticMutex.withLock { diagnostics.clear() }
        status = next
        if(next["paused"]?.jsonPrimitive?.boolean==true || next["consent"]?.jsonObject?.get("diagnostics")?.jsonObject?.get("sync")?.jsonPrimitive?.boolean!=true)
            ContextPlatform.request("refresh-diagnostics")
    }
    suspend fun configure(client: HelmClient, body: JsonObject) = mutex.withLock {
        status = client.contextSettings(body)
        ContextPlatform.request("refresh-diagnostics")
        Storage.put(SLOT, ""); queued = 0
        diagnosticMutex.withLock { diagnostics.clear() }
    }
    suspend fun delete(client: HelmClient) = mutex.withLock {
        status = client.contextDelete(); Storage.put(SLOT, ""); queued = 0
        ContextPlatform.request("refresh-diagnostics")
        diagnosticMutex.withLock { diagnostics.clear() }
    }
    suspend fun run(client: HelmClient) {
        try { while (true) { if(VoicePresentation.foreground.value) tick(client); delay(60_000) } }
        finally { status = null; error = null; queued = 0; diagnosticMutex.withLock { diagnostics.clear() } }
    }
    suspend fun tick(client: HelmClient, background: Boolean = false) = mutex.withLock {
        try {
            // A queued worker can start after its switch was disabled. Check
            // inside the producer lock as well as in the WorkManager adapter.
            if(background && Storage.get("context.background")!="true")return@withLock
            // Transient secure-storage failure is a collector error, never an app crash.
            // A new pairing never inherits another person's device opt-ins.
            // Bound to the pairing, not the bearer: the bearer rotates daily (C2), a re-pair does not.
            val binding=client.baseUrl+"|"+(online.luchik.helm.state.Pairing.id() ?: "")
            if(Storage.get("context.grant.v1")!=binding) {
                Storage.put("context.background","false")
                Storage.put("context.background.location","false")
                listOf("diagnostics","activity","location","notifications","health","home").forEach { Storage.put("context.enabled."+it,"false") }
                Storage.put(SLOT,""); Storage.put("context.grant.v1",binding)
            }
            // No new capture while remote consent cannot be verified.
            val current = refresh(client)
            val workspace = current["workspace"]!!.jsonPrimitive.content
            val previousWorkspace=Storage.get("context.workspace.v1")
            if(previousWorkspace!=null && previousWorkspace!=workspace) {
                Storage.put("context.background","false")
                Storage.put("context.background.location","false")
                listOf("diagnostics","activity","location","notifications","health","home").forEach { Storage.put("context.enabled."+it,"false") }
                Storage.put(SLOT,""); queued=0
                diagnosticMutex.withLock { diagnostics.clear() }
                ContextPlatform.request("refresh-diagnostics")
            }
            Storage.put("context.workspace.v1",workspace)
            if(background && Storage.get("context.background")!="true")return@withLock
            val consent = current["consent"]!!.jsonObject
            val categories = if(current["paused"]?.jsonPrimitive?.boolean == true) emptySet() else
                consent.filter { (category, grant) -> grant.jsonObject["sync"]?.jsonPrimitive?.boolean == true && Storage.get("context.enabled."+category)=="true" }.keys
            val pairing = online.luchik.helm.state.Pairing.id() ?: return@withLock
            val saved = Storage.get(SLOT)?.let { runCatching { Json.parseToJsonElement(it).jsonObject }.getOrNull() }
            val valid = saved?.get("workspace")?.jsonPrimitive?.content == workspace &&
                saved?.get("base")?.jsonPrimitive?.content == client.baseUrl && saved?.get("pairing")?.jsonPrimitive?.content == pairing
            val device = Storage.get("context.device") ?: id().also { Storage.put("context.device", it) }
            val events = (if(valid) saved!!["events"]!!.jsonArray else JsonArray(emptyList())).filter {
                val e=it.jsonObject; val cat=e["category"]!!.jsonPrimitive.content
                cat in categories && e["consentVersion"] == consent[cat]!!.jsonObject["version"] &&
                    nowMs()-e["at"]!!.jsonPrimitive.long < consent[cat]!!.jsonObject["retentionDays"]!!.jsonPrimitive.long*86_400_000
            }.toMutableList()
            val allowBackgroundLocation=background && appPlatform()=="android" && Storage.get("context.background.location")=="true"
            val samples = ContextPlatform.sample(if(background&&!allowBackgroundLocation) categories-"location" else categories).toMutableList()
            val pendingDiagnostics=diagnosticMutex.withLock {
                if("diagnostics" in categories)diagnostics.toList() else { diagnostics.clear(); emptyList() }
            }
            samples+=pendingDiagnostics
            if("diagnostics" in categories) samples += ContextSample("collector.heartbeat", "diagnostics", buildJsonObject {
                put("platform", appPlatform()); put("queued", events.size); put("dropped", dropped)
            })
            val checkpoints=mutableListOf<Pair<String,String>>()
            samples.forEach { sample -> if(sample.category in categories && events.size < 500) {
                events += buildJsonObject {
                put("id", id()); put("device", device); put("kind", sample.kind); put("category", sample.category)
                put("at", sample.at); put("consentVersion", consent[sample.category]!!.jsonObject["version"]!!)
                put("values", sample.values)
                }
                sample.checkpoint?.let { checkpoints+=it }
            } else if(sample.category in categories) dropped=(dropped+1).coerceAtMost(1_000_000) }
            fun save() {
                queued=events.size
                Storage.put(SLOT, if(events.isEmpty()) "" else buildJsonObject {
                    put("workspace",workspace); put("base",client.baseUrl); put("pairing",pairing); put("events",JsonArray(events))
                }.toString())
            }
            save()
            // Keep unsaved diagnostics on disk-full/storage errors; new arrivals
            // during this tick are not consumed by the older snapshot.
            diagnosticMutex.withLock { diagnostics.removeAll { row -> pendingDiagnostics.any { it===row } } }
            // Never advance OS query cursors until the sample is in the encrypted outbox.
            checkpoints.forEach { (key,value)->Storage.put(key,value) }
            if(events.isNotEmpty()) {
                val batch=events.take(100)
                client.contextEvents(JsonArray(batch.map { JsonObject(it.jsonObject.filterKeys { key -> key != "category" }) }))
                repeat(batch.size) { events.removeAt(0) }; save()
            }
            error=null
        } catch(cancelled: CancellationException) { throw cancelled }
        catch(_: Exception) { error="Collection or sync unavailable. Encrypted queued data will retry; no capture without verified consent." }
    }
}
