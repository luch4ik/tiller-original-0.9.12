package online.luchik.helm.net

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.timeout
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.prepareGet
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import io.ktor.http.encodeURLPathPart
import io.ktor.http.encodeURLQueryComponent
import io.ktor.http.isSuccess
import io.ktor.utils.io.readAvailable
import io.ktor.utils.io.readRemaining
import io.ktor.utils.io.readUTF8Line
import kotlinx.coroutines.CancellationException
import kotlinx.io.readByteArray
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import online.luchik.helm.state.ClaudeSession
import online.luchik.helm.state.HomeDevice
import online.luchik.helm.state.HomeEvent
import online.luchik.helm.state.HomeFeed
import online.luchik.helm.state.HomeSnapshot
import online.luchik.helm.state.InfraredRemote
import online.luchik.helm.state.nowMs
import online.luchik.helm.state.labelOf
import online.luchik.helm.state.ReflectConfig
import online.luchik.helm.state.Skill
import online.luchik.helm.state.ReflectPreset
import online.luchik.helm.state.DirEntry
import online.luchik.helm.state.HermesDefault
import online.luchik.helm.state.ModelCatalog
import online.luchik.helm.state.ModelChoice
import online.luchik.helm.state.Peer
import online.luchik.helm.state.PingResult
import online.luchik.helm.state.SessionNamingSettings
import online.luchik.helm.state.parseSessionNaming
import online.luchik.helm.state.ProxyHealth
import online.luchik.helm.state.Suggestion
import online.luchik.helm.state.ThreadListing
import online.luchik.helm.state.ThreadSummary
import online.luchik.helm.state.bool
import online.luchik.helm.state.long
import online.luchik.helm.state.unixSeconds
import online.luchik.helm.state.str

val json = Json { ignoreUnknownKeys = true; isLenient = true }

/** One server-sent event off the helm's `/api/events` stream. */
data class HelmEvent(val seq: Long, val method: String, val params: JsonObject)

sealed interface StreamStatus {
    data object Up : StreamStatus
    data object Down : StreamStatus
    data object Unauthorized : StreamStatus
    /**
     * The ready frame says this connection cannot replay what the client missed — the helm
     * restarted, or the cursor fell out of its window (C1). State must be re-read, not trusted.
     */
    data object Resync : StreamStatus
}

/** What `POST /api/session/refresh` (C2) did with the current bearer. */
sealed interface SessionRenewal {
    data class Renewed(val token: String, val expiresAt: Long?) : SessionRenewal
    /** An older helm without the route: nothing to roll forward, nothing wrong. */
    data object Unsupported : SessionRenewal
    /** The bearer is no longer accepted — only a new pairing helps. */
    data object Unauthorized : SessionRenewal
    data class Failed(val reason: String) : SessionRenewal
}

/**
 * Routes whose 401 means "this pairing's session is gone". The voice call routes are gated by a
 * one-use ticket or a call token instead of the bearer, so their 401 is about the call, and the
 * enrollment exchange's 401 is about the one-time code.
 */
internal fun bearerGated(path: String): Boolean {
    val route = path.substringBefore('?')
    if (route == "/api/session") return false
    if (route.startsWith("/api/realtime/")) return route == "/api/realtime/ticket" || route == "/api/realtime/models"
    return route.startsWith("/api/") || route.endsWith("/tiller-native.json") || route.endsWith("/tiller-native-auto.json")
}

sealed interface MediaFetchResult {
    data class Loaded(val bytes: ByteArray) : MediaFetchResult
    data class Unavailable(val message: String) : MediaFetchResult
}

private class SessionExpired : Exception("Session expired. Connect again.")

/**
 * The wire to one Tiller helm: plain HTTP + one SSE stream, same contract the
 * web client speaks. Auth rides a bearer header on every request — no cookie
 * jar needed on native.
 */
class HelmClient(httpBase: HttpClient, val baseUrl: String, token: String) {

    /**
     * The session bearer. It rotates: the app renews it (C2) and adopts a copy another path
     * renewed, so requests already in flight finish on the old one (still valid until its own
     * expiry) and every later request carries the new one.
     */
    @kotlin.concurrent.Volatile
    private var token: String = token

    /** The bearer this client currently presents — for comparing with the stored copy, never for display. */
    val currentToken: String get() = token

    fun adoptToken(fresh: String) {
        if (fresh.isNotBlank()) token = fresh
    }

    /**
     * Fired when a bearer-gated route answers 401: the pairing's session is gone and the app shows
     * its re-pair state instead of failing one request at a time.
     */
    var onUnauthorized: (() -> Unit)? = null

    private fun noteStatus(path: String, status: Int) {
        if (status == 401 && bearerGated(path)) onUnauthorized?.invoke()
    }

    private val mediaCacheScope = "${kotlin.random.Random.nextLong()}-${kotlin.random.Random.nextLong()}"

    internal fun mediaCacheKey(path: String): String = "$mediaCacheScope:$path"

    // thread/list on a helm with years of rollouts takes tens of seconds —
    // stock engine timeouts are far too twitchy for this API.
    private val http = httpBase.config {
        install(HttpTimeout) {
            requestTimeoutMillis = 120_000
            connectTimeoutMillis = 12_000
            socketTimeoutMillis = 120_000
        }
    }

    private fun url(path: String) = baseUrl.trimEnd('/') + path

    /**
     * Body decode + JSON parse off the caller's dispatcher: callers sit on
     * Main, and a multi-MB `thread/resume` parsed there is a frozen screen.
     */
    private suspend fun HttpResponse.bodyAsJsonObject(): JsonObject = withContext(Dispatchers.Default) {
        json.parseToJsonElement(bodyAsText()).jsonObject
    }

    private suspend fun HttpResponse.bodyAsJsonObjectOrEmpty(): JsonObject = try {
        bodyAsJsonObject()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        JsonObject(emptyMap())
    }

    private suspend fun getJson(path: String): JsonObject {
        val timing=kotlin.time.TimeSource.Monotonic.markNow()
        var status=0;var outcome="error"
        try {
            val res = http.get(url(path)) { header(HttpHeaders.Authorization, "Bearer $token") }
            status=res.status.value
            noteStatus(path, status)
            if (!res.status.isSuccess()) {
                val body = res.bodyAsJsonObjectOrEmpty()
                throw HelmError(body.str("error") ?: "GET $path → ${res.status.value}")
            }
            return res.bodyAsJsonObject().also { outcome="ok" }
        } catch(cancelled: CancellationException) { outcome="aborted";throw cancelled }
        finally { recordRequest(path,timing,status,outcome) }
    }

    private suspend fun recordRequest(path:String,timing:kotlin.time.TimeMark,status:Int,outcome:String) {
        if(path.startsWith("/api/context/"))return
        // Telemetry must not change request cancellation/success semantics.
        try { online.luchik.helm.PersonalContext.diagnostic("client.request",buildJsonObject {
            put("durationMs",timing.elapsedNow().inWholeMilliseconds.coerceIn(0,3_600_000));put("status",status)
            put("operation",when { path.startsWith("/api/fs/media")->"media";path.startsWith("/api/realtime")||path=="/api/stt"||path=="/api/gen/speech"->"voice";else->"rpc" })
            put("outcome",outcome)
        }) } catch(_: Exception) { }
    }

    private suspend fun postJson(path: String, body: JsonElement): JsonObject {
        val timing=kotlin.time.TimeSource.Monotonic.markNow()
        val res = try {
            http.post(url(path)) {
                header(HttpHeaders.Authorization, "Bearer $token")
                contentType(ContentType.Application.Json)
                setBody(body.toString())
            }
        } catch(cancelled: CancellationException) { throw cancelled }
        catch(error: Exception) {
            if(!path.startsWith("/api/context/")) online.luchik.helm.PersonalContext.diagnostic("client.request",buildJsonObject {
                put("durationMs",timing.elapsedNow().inWholeMilliseconds.coerceIn(0,3_600_000))
                put("status",0); put("operation","rpc"); put("outcome","error")
            })
            throw error
        }
        val parsed = res.bodyAsJsonObjectOrEmpty()
        noteStatus(path, res.status.value)
        if(!path.startsWith("/api/context/")) online.luchik.helm.PersonalContext.diagnostic("client.request",buildJsonObject {
            put("durationMs",timing.elapsedNow().inWholeMilliseconds.coerceIn(0,3_600_000))
            put("status",res.status.value); put("operation","rpc"); put("outcome",if(res.status.isSuccess()) "ok" else "error")
        })
        if (!res.status.isSuccess()) {
            val message = parsed["error"]?.let { el ->
                (el as? JsonObject)?.get("message")?.jsonPrimitive?.content
                    ?: (el as? JsonPrimitive)?.content
            }
            throw HelmError(message ?: "POST $path → ${res.status.value}")
        }
        return parsed
    }

    // Automatable actions (server actionRoutes.ts, smartthings.ts): catalog, a run, Tasker keys, near-home, SmartThings setup.
    suspend fun actions(): JsonObject = getJson("/api/actions")
    suspend fun runAction(id: String, body: JsonObject): JsonObject = postJson("/api/actions/" + id.encodeURLPathPart() + "/run", body)
    suspend fun actionKeys(): JsonObject = getJson("/api/actions/keys")
    suspend fun mintActionKey(body: JsonObject): JsonObject = postJson("/api/actions/keys", body)
    suspend fun revokeActionKey(id: String): JsonObject = postJson("/api/actions/keys/" + id.encodeURLPathPart() + "/revoke", JsonObject(emptyMap()))
    suspend fun actionSettings(): JsonObject = getJson("/api/actions/settings")
    suspend fun updateActionSettings(body: JsonObject): JsonObject = postJson("/api/actions/settings", body)
    suspend fun smartThingsSetup(): JsonObject = getJson("/api/smartthings/setup")
    suspend fun smartThingsClient(id: String, secret: String): JsonObject = postJson("/api/smartthings/setup", buildJsonObject { put("stClientId", id); put("stClientSecret", secret) })
    suspend fun smartThingsLinkCode(gates: Boolean): JsonObject = postJson("/api/smartthings/link-code", buildJsonObject { put("gates", gates) })
    suspend fun smartThingsRevoke(id: String): JsonObject = postJson("/api/smartthings/links/" + id.encodeURLPathPart() + "/revoke", JsonObject(emptyMap()))
    suspend fun automations(): JsonObject = getJson("/api/automations")
    suspend fun automationDevice(body: JsonObject): JsonObject = postJson("/api/automations/devices", body)
    suspend fun automationEvents(body: JsonObject): JsonObject = postJson("/api/automations/events", body)
    suspend fun automationRuleEnabled(id: String, enabled: Boolean): JsonObject = postJson("/api/automations/rules/" + id.encodeURLQueryComponent(), buildJsonObject { put("enabled", enabled) })

    suspend fun contextStatus(): JsonObject = getJson("/api/context/status")
    suspend fun contextSettings(body: JsonObject): JsonObject = postJson("/api/context/settings", body)
    suspend fun contextEvents(body: JsonArray): JsonObject = postJson("/api/context/events", body)
    suspend fun contextTimeline(cursor: String? = null): JsonObject = postJson("/api/context/timeline", buildJsonObject { put("limit", 15);cursor?.let { put("cursor",it) } })
    suspend fun contextRemove(id: String, device: String): JsonObject = postJson("/api/context/remove",buildJsonObject { put("id",id);put("device",device) })
    suspend fun contextDelete(): JsonObject = postJson("/api/context/delete", buildJsonObject { put("confirm", "delete-context") })
    /** Plain-language lines for tool steps; presentation only. */
    suspend fun narrateTools(items: JsonArray): JsonObject = postJson("/api/tools/narrate", buildJsonObject { put("items", items) })
    suspend fun realtimeModels(): JsonObject = getJson("/api/realtime/models")
    suspend fun realtimeLink(threadId: String? = null): String {
        val reply = postJson("/api/realtime/ticket", buildJsonObject { threadId?.let { put("threadId", it) } })
        val ticket = reply.str("ticket") ?: throw HelmError("No voice session ticket")
        val models = reply["models"]?.jsonArray?.joinToString(",") { it.jsonPrimitive.content } ?: ""
        val thread = reply.str("threadId")?.let { "&thread=" + it.encodeURLQueryComponent() } ?: ""
        val details = reply["modelDetails"]?.toString()?.let { "&details=" + it.encodeURLQueryComponent() } ?: ""
        return baseUrl.trimEnd('/') + "/voice.html#ticket=" + ticket.encodeURLQueryComponent() + "&models=" + models.encodeURLQueryComponent() + thread + details
    }

    /** The laptop's screen page (screen.html) with a one-use ticket in its fragment: the
     *  fallback when live sessions misbehave. The browser it opens in has no session of its own. */
    suspend fun screenLink(): String {
        val reply = postJson("/api/screen/ticket", buildJsonObject {})
        val path = reply.str("url") ?: throw HelmError("No laptop screen link")
        return baseUrl.trimEnd('/') + path
    }

    /**
     * The socket-lane call itself. A native client never needs the
     * `voice.html#…` fragment that [realtimeLink] builds for the browser — it
     * opens the socket directly against the one-use ticket.
     */
    fun voiceSocketUrl(ticket: String, model: String, language: String): String {
        val base = baseUrl.trimEnd('/')
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        return base + "/api/realtime/voice?ticket=" + ticket.encodeURLQueryComponent() +
            "&model=" + model.encodeURLQueryComponent() +
            "&language=" + (language.ifBlank { "auto" }).encodeURLQueryComponent()
    }

    /**
     * The four receipt/workspace calls are gated by the call token alone — the
     * bearer is not read on those routes, exactly as the helm documents.
     */
    suspend fun voiceTurn(callToken: String, callId: String, text: String): String {
        val reply = postJson("/api/realtime/workspace-turn", buildJsonObject {
            put("callToken", callToken); put("callId", callId); put("text", text)
        })
        return reply.str("output") ?: throw HelmError("The workspace did not answer")
    }

    suspend fun voiceProgress(callToken: String, callId: String): JsonObject =
        getJson("/api/realtime/workspace-progress?callToken=" + callToken.encodeURLQueryComponent() +
            "&callId=" + callId.encodeURLQueryComponent())

    suspend fun voiceTranscript(callToken: String, id: String, role: String, text: String): JsonObject =
        postJson("/api/realtime/transcript", buildJsonObject {
            put("callToken", callToken); put("id", id); put("role", role); put("text", text)
        })

    suspend fun voiceEnd(callToken: String, exchanges: JsonArray): JsonObject =
        postJson("/api/realtime/end", buildJsonObject {
            put("callToken", callToken); put("exchanges", exchanges)
        })

    /** Null means the session could not be checked; only an explicit refusal signs out. */
    suspend fun confirmedAuth(): Boolean? {
        val res = http.get(url("/api/session")) { header(HttpHeaders.Authorization, "Bearer $token") }
        if (res.status.value == 401 || res.status.value == 403) return false
        if (!res.status.isSuccess()) return null
        return res.bodyAsJsonObject().bool("authenticated")
    }

    suspend fun checkAuth(): Boolean = runCatching {
        getJson("/api/session").bool("authenticated") == true
    }.getOrDefault(false)

    /**
     * Roll the 30-day session bearer forward (C2). The caller stores and adopts the new token;
     * this only asks. A 404/405/501 is a helm that predates the route.
     */
    suspend fun refreshSession(): SessionRenewal {
        val res = try {
            http.post(url("/api/session/refresh")) {
                header(HttpHeaders.Authorization, "Bearer $token")
                contentType(ContentType.Application.Json)
                setBody("{}")
                timeout {
                    requestTimeoutMillis = 20_000
                    connectTimeoutMillis = 12_000
                    socketTimeoutMillis = 20_000
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            // Transport messages can carry the URL; the class name is enough to retry on.
            return SessionRenewal.Failed(error::class.simpleName ?: "transport error")
        }
        val status = res.status.value
        val body = res.bodyAsJsonObjectOrEmpty()
        return when {
            status == 401 -> SessionRenewal.Unauthorized
            status == 404 || status == 405 || status == 501 -> SessionRenewal.Unsupported
            !res.status.isSuccess() -> SessionRenewal.Failed("HTTP $status")
            else -> body.str("token")?.takeIf { it.isNotBlank() }
                ?.let { SessionRenewal.Renewed(it, body.long("expiresAt")) }
                ?: SessionRenewal.Failed("no token in the answer")
        }
    }

    suspend fun resolvePairingCredential(): String {
        if (!token.startsWith("ts1.")) return exchangeEnrollment()
        if (getJson("/api/session").bool("authenticated") != true) {
            throw HelmError("Session expired or revoked. Obtain a new pairing token.")
        }
        return token
    }

    /** The enrollment secret is used only here, never retained as session auth. */
    suspend fun exchangeEnrollment(): String {
        val res = http.post(url("/api/session")) {
            contentType(ContentType.Application.Json)
            setBody(buildJsonObject { put("token", token) }.toString())
        }
        val body = res.bodyAsJsonObjectOrEmpty()
        if (!res.status.isSuccess()) throw HelmError(body.str("error") ?: "Enrollment failed (${res.status.value})")
        return body.str("sessionToken") ?: throw HelmError("Enrollment returned no session credential")
    }

    /** Physical gate command; `confirm` is the explicit intent the route insists on. */
    suspend fun openGate(gate: String): JsonObject =
        postJson("/api/home/gate/open", buildJsonObject {
            put("gate", gate)
            put("confirm", true)
        })

    /** JSON-RPC pass-through: `{method, params}` → `result`. */
    suspend fun rpc(method: String, params: JsonObject): JsonElement {
        val body = buildJsonObject {
            put("method", method)
            put("params", params)
        }
        return postJson("/api/rpc", body)["result"] ?: JsonNull
    }

    // ---------------------------------------------------------------- threads

    suspend fun listThreads(pageSize: Int = 60): List<ThreadSummary> = listThreadPage(pageSize).rows

    /** The drawer's rows, and where older Hermes conversations continue (`hermesCursor`; null: none, or an older helm). */
    suspend fun listThreadPage(pageSize: Int = 60): ThreadListing {
        val result = rpc("thread/list", buildJsonObject {
            put("pageSize", pageSize)
            put("includeLaptopSessions", online.luchik.helm.state.AppPreferences.showLaptopSessions)
        }) as? JsonObject
        return ThreadListing(threadRows(result), result?.str("hermesCursor")?.takeIf { it.isNotEmpty() })
    }

    /** The next page of older Hermes conversations, from a listing's `hermesCursor`. */
    suspend fun listHermesThreads(cursor: String): ThreadListing {
        val result = rpc("thread/list", buildJsonObject {
            put("engine", "hermes")
            put("cursor", cursor)
        }) as? JsonObject
        return ThreadListing(threadRows(result), result?.str("nextCursor")?.takeIf { it.isNotEmpty() })
    }

    private fun threadRows(result: JsonObject?): List<ThreadSummary> =
        (result?.get("data") as? JsonArray)
            ?.mapNotNull { it as? JsonObject }
            ?.mapNotNull { t ->
                val id = t.str("id") ?: return@mapNotNull null
                ThreadSummary(
                    id = id,
                    title = (t.str("name")?.trim().orEmpty().ifEmpty {
                        t.str("preview")?.trim().orEmpty()
                    }),
                    updatedAt = t.unixSeconds("updatedAt") ?: 0L,
                    cwd = t.str("cwd"),
                    tillerOwned = t.bool("tillerOwned") == true,
                    scheduled = t.bool("scheduled") == true,
                )
            } ?: emptyList()

    /**
     * Re-pin a Hermes conversation to another model in place (null follows the helm default),
     * from its next turn. Returns the helm's route label for the header, when it sends one.
     */
    suspend fun setThreadModel(threadId: String, model: String?): String? {
        val result = rpc("thread/model/set", buildJsonObject {
            put("threadId", threadId)
            if (model != null) put("model", model) else put("model", JsonNull)
        }) as? JsonObject
        return result?.str("routeLabel")?.takeIf { it.isNotBlank() }
    }

    /** `thread/resume` carries the full turn list — never follow with thread/read. */
    suspend fun resumeThread(threadId: String): JsonObject? {
        val result = rpc("thread/resume", buildJsonObject { put("threadId", threadId) })
        return (result as? JsonObject)?.get("thread") as? JsonObject
    }

    suspend fun renameThread(threadId: String, name: String) {
        rpc("thread/name/set", buildJsonObject { put("threadId", threadId); put("name", name) })
    }

    suspend fun archiveThread(threadId: String) {
        rpc("thread/archive", buildJsonObject { put("threadId", threadId) })
    }

    /** Branch at (through) a turn; returns the fork's thread id. */
    suspend fun forkThread(threadId: String, lastTurnId: String?, extras: JsonObject): String? {
        val result = rpc("thread/fork", buildJsonObject {
            put("threadId", threadId)
            if (lastTurnId != null) put("lastTurnId", lastTurnId)
            extras.forEach { (k, v) -> put(k, v) }
        })
        return ((result as? JsonObject)?.get("thread") as? JsonObject)?.str("id")
    }

    // ------------------------------------------------------------------ turns

    /** What `thread/start` answered: the id, its working folder, and the helm's own route label. */
    data class StartedThread(val id: String, val cwd: String?, val routeLabel: String?)

    suspend fun startThread(params: JsonObject): StartedThread? {
        val result = rpc("thread/start", params)
        val thread = (result as? JsonObject)?.get("thread") as? JsonObject ?: return null
        val id = thread.str("id") ?: return null
        return StartedThread(id, thread.str("cwd"), thread.str("routeLabel"))
    }

    suspend fun startTurn(threadId: String, clientId: String, input: JsonElement, extras: JsonObject) {
        val params = buildJsonObject {
            put("threadId", threadId)
            put("clientUserMessageId", clientId)
            put("input", input)
            extras.forEach { (k, v) -> put(k, v) }
        }
        rpc("turn/start", params)
    }

    /** Inject guidance into the running turn without stopping it. */
    suspend fun steerTurn(threadId: String, expectedTurnId: String, clientId: String, input: JsonElement) {
        rpc("turn/steer", buildJsonObject {
            put("threadId", threadId)
            put("expectedTurnId", expectedTurnId)
            put("clientUserMessageId", clientId)
            put("input", input)
        })
    }

    /** Queue text for a watched Claude session; the server delivers it after release. */
    suspend fun queueTurn(threadId: String, clientId: String, text: String): JsonElement =
        rpc("turn/queue", buildJsonObject {
            put("threadId", threadId)
            put("clientUserMessageId", clientId)
            put("input", buildJsonArray {
                add(buildJsonObject {
                    put("type", "text")
                    put("text", text)
                    put("text_elements", buildJsonArray {})
                })
            })
        })

    /** Fresh liveness+queue truth — the heal after any missed SSE event. */
    suspend fun threadStatus(threadId: String): JsonObject =
        rpc("thread/status", buildJsonObject { put("threadId", threadId) }) as? JsonObject
            ?: JsonObject(emptyMap())

    suspend fun cancelQueued(threadId: String, queueId: String) {
        rpc("turn/queue/cancel", buildJsonObject {
            put("threadId", threadId)
            put("queueId", queueId)
        })
    }

    /**
     * Explicit terminal injection; only succeeds for a validated tmux owner.
     * `clientId` lets a 2026-09-20+ helm echo the row at once (`item/completed`
     * with `terminalInjected: true`) and dedupe the later transcript row; older
     * helms ignore the field.
     */
    suspend fun sendToTerminal(threadId: String, text: String, clientId: String? = null, parts: List<JsonObject> = emptyList()) {
        rpc("turn/terminal-send", buildJsonObject {
            put("threadId", threadId)
            clientId?.let { put("clientId", it) }
            put("input", buildJsonArray {
                if (text.isNotBlank() || parts.isEmpty()) {
                    add(buildJsonObject {
                        put("type", "text")
                        put("text", text)
                        put("text_elements", buildJsonArray {})
                    })
                }
                // Attached uploads: `localImage` (path + name) for images, a host-file reference text
                // part for anything else — the helm turns them into lines the live TUI can open.
                parts.forEach { add(it) }
            })
        })
    }

    /**
     * One round trip for "interrupt, wait for the prompt, paste, Enter" on a
     * terminal-owned Claude session (`turn/terminal-steer`, 2026-09-20 helm).
     * An older helm answers with an unknown-method error — see
     * `isUnknownMethodFailure` — and the caller falls back to the old sequence.
     */
    suspend fun steerTerminal(threadId: String, text: String, clientId: String): JsonElement =
        rpc("turn/terminal-steer", buildJsonObject {
            put("threadId", threadId)
            put("text", text)
            put("clientId", clientId)
        })

    suspend fun interrupt(threadId: String) {
        rpc("turn/interrupt", buildJsonObject { put("threadId", threadId) })
    }

    // -------------------------------------------------------------- approvals

    suspend fun decide(approvalId: Long, decision: String) {
        postJson("/api/approvals/$approvalId", buildJsonObject { put("decision", decision) })
    }

    /** `strict` throws on failure, so a reconcile can tell "none pending" from "could not ask". */
    suspend fun pendingApprovals(strict: Boolean = false): List<JsonObject> = try {
        val rows = getJson("/api/approvals")["approvals"] as? JsonArray
            ?: if (strict) throw HelmError("GET /api/approvals → 200 without approvals[]") else null
        rows?.mapNotNull { it as? JsonObject } ?: emptyList()
    } catch (error: Exception) {
        if (strict || error is CancellationException) throw error
        emptyList()
    }

    // -------------------------------------------------------------- clarifies

    /** Answer the hermes agent's clarifying question — the blocked run resumes. */
    suspend fun answerClarify(clarifyId: Long, answer: String, attachments: List<String> = emptyList()) {
        postJson("/api/clarifies/$clarifyId", buildJsonObject {
            put("answer", answer)
            put("attachments", buildJsonArray { attachments.forEach { add(JsonPrimitive(it)) } })
        })
    }

    suspend fun pendingClarifies(strict: Boolean = false): List<JsonObject> = try {
        val rows = getJson("/api/clarifies")["clarifies"] as? JsonArray
            ?: if (strict) throw HelmError("GET /api/clarifies → 200 without clarifies[]") else null
        rows?.mapNotNull { it as? JsonObject } ?: emptyList()
    } catch (error: Exception) {
        if (strict || error is CancellationException) throw error
        emptyList()
    }

    /**
     * A prompt list as the helm answered it. `partial`: the laptop missed the helm's deadline and its
     * share is the last one it reported, so a laptop prompt missing from `rows` may still be waiting.
     */
    data class PromptList(val rows: List<JsonObject>, val partial: Boolean)

    suspend fun approvalList(): PromptList = promptList("/api/approvals", "approvals")

    suspend fun clarifyList(): PromptList = promptList("/api/clarifies", "clarifies")

    private suspend fun promptList(path: String, key: String): PromptList {
        val body = getJson(path)
        val rows = body[key] as? JsonArray ?: throw HelmError("GET $path → 200 without $key[]")
        return PromptList(rows.mapNotNull { it as? JsonObject }, (body["partial"] as? JsonPrimitive)?.booleanOrNull == true)
    }

    // -------------------------------------------------------------- catalogue

    /** `routes` is the small startup shape (engines + default); null fetches the full picker list. */
    suspend fun modelCatalog(scope: String? = null): ModelCatalog = runCatching {
        val body = getJson(if (scope == null) "/api/models" else "/api/models?scope=$scope")
        fun choice(o: JsonObject): ModelChoice? {
            val id = o.str("id") ?: return null
            return ModelChoice(
                id = id,
                label = o.str("label") ?: id,
                provider = o.str("provider"),
                upstream = o.str("upstream"),
                dry = o.bool("dry") == true,
            )
        }
        ModelCatalog(
            models = (body["models"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let(::choice) } ?: emptyList(),
            proxy = (body["proxy"] as? JsonObject)?.let { p ->
                ProxyHealth(
                    reachable = p.bool("reachable") == true,
                    pools = p.long("pools")?.toInt() ?: 0,
                    dry = p.long("dry")?.toInt() ?: 0,
                )
            },
            suggested = (body["suggested"] as? JsonObject)?.let(::choice),
            hermesDefault = (body["hermesDefault"] as? JsonObject)?.let { h ->
                HermesDefault(
                    model = h.str("model") ?: return@let null,
                    env = h.str("env"),
                    pinned = h.bool("pinned") == true,
                    since = h.long("since"),
                    reason = h.str("reason"),
                )
            },
        )
    }.getOrDefault(ModelCatalog(emptyList(), null, null))

    /** Pin the helm's hermes default route by hand, or clear a pin (`null`) back to the env default. */
    suspend fun setHermesDefault(model: String?) {
        postJson("/api/hermes/default", buildJsonObject {
            if (model != null) put("model", model) else put("model", JsonNull)
        })
    }

    suspend fun sessionNamingSettings(): SessionNamingSettings? {
        val response = http.get(url("/api/claude/session-naming")) {
            header(HttpHeaders.Authorization, "Bearer $token")
        }
        noteStatus("/api/claude/session-naming", response.status.value)
        if (response.status.value == 403) return null
        if (!response.status.isSuccess()) throw HelmError("Session naming → ${response.status.value}")
        return parseSessionNaming(response.bodyAsJsonObject())
    }

    suspend fun setSessionNaming(enabled: Boolean, model: String): SessionNamingSettings =
        parseSessionNaming(postJson("/api/claude/session-naming", buildJsonObject {
            put("enabled", enabled)
            put("model", model)
        }))

    /** Sibling helms (other Tiller deployments) offered as jump rows. */
    suspend fun listPeers(): List<Peer> = runCatching {
        getJson("/api/peers")["peers"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            Peer(o.str("name") ?: return@mapNotNull null, o.str("url") ?: return@mapNotNull null)
        } ?: emptyList()
    }.getOrDefault(emptyList())

    /** Platform-specific metadata. Never send a private helm credential to the iOS feed. */
    suspend fun appManifest(): JsonObject? = runCatching {
        val platform = online.luchik.helm.appPlatform()
        // An Android Auto build polls its own feed: a plain build must never be offered to it.
        val target = online.luchik.helm.state.updateManifestUrl(platform, baseUrl, online.luchik.helm.appChannel())
            ?: return@runCatching null
        val response = http.get(target) {
            if (platform == "android") header(HttpHeaders.Authorization, "Bearer $token")
            header(HttpHeaders.CacheControl, "no-cache, no-store")
            timeout {
                requestTimeoutMillis = 10_000
                connectTimeoutMillis = 10_000
                socketTimeoutMillis = 10_000
            }
        }
        check(response.status.isSuccess()) { "Update check failed" }
        response.bodyAsJsonObject().also {
            if (platform == "ios") check(it["platform"]?.jsonPrimitive?.content == "ios") { "Invalid iOS update feed" }
        }
    }.getOrNull()

    /**
     * Streams one published APK (`/tiller-native*.apk`) into [sink], in order, refusing anything
     * but exactly [expectedSize] bytes; the caller verifies the digest before installing. The APK
     * is ~80 MB, so only a stalled socket fails the transfer, not the overall time it takes.
     */
    suspend fun downloadNativeApk(
        path: String,
        expectedSize: Long,
        sink: (ByteArray, Int) -> Unit,
        progress: (Long) -> Unit = {},
    ) {
        require(path.startsWith("/tiller-native") && path.endsWith(".apk") && '/' !in path.drop(1)) { "Not a published APK path" }
        require(expectedSize in 1..online.luchik.helm.state.MAX_NATIVE_APK_BYTES) { "Implausible APK size" }
        http.prepareGet(url(path)) {
            header(HttpHeaders.Authorization, "Bearer $token")
            header(HttpHeaders.CacheControl, "no-cache, no-store")
            timeout {
                requestTimeoutMillis = 30 * 60_000L
                connectTimeoutMillis = 15_000
                socketTimeoutMillis = 60_000
            }
        }.execute { res ->
            val channel = res.bodyAsChannel()
            try {
                if (!res.status.isSuccess()) throw HelmError(when (res.status.value) {
                    401 -> "Your session expired. Reconnect, then retry the update."
                    404 -> "This update is no longer published. Check for updates again."
                    else -> "The update download failed (HTTP ${res.status.value})."
                })
                val length = res.headers[HttpHeaders.ContentLength]?.toLongOrNull()
                if (length != null && length != expectedSize) throw HelmError("The published update changed while downloading. Check for updates again.")
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val read = channel.readAvailable(buffer, 0, buffer.size)
                    if (read < 0) break
                    if (read == 0) continue
                    total += read
                    if (total > expectedSize) throw HelmError("The download is larger than the published update.")
                    sink(buffer, read)
                    progress(total)
                }
                if (total != expectedSize) throw HelmError("The download ended early. Retry the update.")
            } finally {
                channel.cancel(null)
            }
        }
    }

    /** The gateway's skill catalogue for the `/` palette (helm-proxied). */
    suspend fun listSkills(): List<Skill> = runCatching {
        getJson("/api/skills")["skills"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            Skill(
                name = o.str("name") ?: return@mapNotNull null,
                description = o.str("description") ?: "",
                category = o.str("category") ?: "other",
            )
        } ?: emptyList()
    }.getOrDefault(emptyList())

    /** Habit-ranked prompt suggestions, learned from recent threads. */
    suspend fun listSuggestions(): List<Suggestion> = runCatching {
        getJson("/api/suggestions")["suggestions"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            Suggestion(o.str("text") ?: return@mapNotNull null, o.long("count")?.toInt() ?: 1, o.str("reason"))
        } ?: emptyList()
    }.getOrDefault(emptyList())

    /** Fire a 1-token completion at a model and report the round-trip. */
    suspend fun pingModel(id: String, provider: String?): PingResult = runCatching {
        val body = postJson("/api/ping", buildJsonObject {
            put("id", id)
            if (provider != null) put("provider", provider) else put("provider", JsonNull)
        })
        PingResult(ok = body.bool("ok"), ms = body.long("ms"), error = body.str("error"), note = body.str("note"))
    }.getOrElse { PingResult(ok = false, ms = null, error = it.message) }

    /**
     * Every Claude Code session on the host machine, newest first.
     *
     * Fails loudly: a non-2xx answer throws [HelmError] with the status, an unreadable body throws
     * its parse error, and a 200 without `sessions[]` throws too — so the caller can say why the
     * "Live on laptop" group is missing. The old `runCatching { … }.getOrDefault(emptyList())`
     * turned every one of those into "no sessions" (AUDIT-2026-09-20, device matrix flow 15). One
     * row that does not parse is skipped and logged; the rest of the list still lands. The wire
     * contract is unchanged.
     */
    // includeDetached=1: the drawer shows every session's lifetime — detached
    // workers carry their own status word and dot, and the old default (only
    // headed/live rows) is what made sessions silently vanish from the list.
    suspend fun claudeSessionsEnvelope(limit: Int = 40): JsonObject =
        getJson("/api/claude/sessions?limit=$limit&includeDetached=1")

    suspend fun listClaudeSessions(limit: Int = 40): List<ClaudeSession> =
        parseClaudeSessions(claudeSessionsEnvelope(limit), "GET /api/claude/sessions")

    /** The Live drawer's "+": spawn a fresh interactive agent session. */
    suspend fun spawnAgentSession(engine: String, cwd: String? = null): JsonObject =
        postJson("/api/claude/sessions/spawn", buildJsonObject {
            put("engine", engine)
            if (cwd != null) put("cwd", cwd)
        })

    // ------------------------------------------------------------------- home

    /** Tuya device tiles — the bridge snapshot via the helm. */
    suspend fun tuyaSnapshot(): HomeSnapshot {
        val body = getJson("/api/tuya/devices?fresh=1")
        val devices = body["devices"]?.jsonArray
            ?.mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                val id = o.str("id") ?: return@mapNotNull null
                HomeDevice(
                    id = id,
                    name = o.str("name") ?: id,
                    online = o.bool("online") ?: false,
                    power = o.str("power"),
                    status = o["status"] as? JsonObject ?: JsonObject(emptyMap()),
                    category = o.str("category"),
                    active = o.bool("active") ?: false,
                    usageCount = o.long("usageCount")?.toInt() ?: 0,
                    activeSeconds = (o["activeSeconds"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: 0.0,
                    timeCount = o.long("timeCount")?.toInt() ?: 0,
                    relevance = (o["relevance"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: 0.0,
                    contextReason = o.str("contextReason"),
                    // Contract v2 (docs/ops/DEVICES-API.md) — every field optional.
                    kind = o.str("kind"),
                    source = o.str("source"),
                    availability = o.str("availability"),
                    reason = o.str("reason"),
                    reasonText = o.str("reasonText"),
                    controllable = o.bool("controllable"),
                    controls = (o["controls"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val c = el as? JsonObject ?: return@mapNotNull null
                        online.luchik.helm.state.DeviceCommand(
                            code = c.str("code") ?: return@mapNotNull null,
                            type = c.str("type") ?: return@mapNotNull null,
                            label = c.str("label"),
                            values = (c["values"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content },
                            min = (c["min"] as? JsonPrimitive)?.content?.toIntOrNull(),
                            max = (c["max"] as? JsonPrimitive)?.content?.toIntOrNull(),
                        )
                    },
                    gangs = (o["gangs"] as? JsonArray).orEmpty().mapNotNull { el ->
                        val g = el as? JsonObject ?: return@mapNotNull null
                        online.luchik.helm.state.GangName(g.str("code") ?: return@mapNotNull null, g.str("name") ?: return@mapNotNull null)
                    },
                    lastSeenAt = o.long("lastSeenAt"),
                    lastKnown = (o["lastKnown"] as? JsonObject)?.let { seen ->
                        val status = seen["status"] as? JsonObject
                        val at = seen.long("at")
                        if (status != null && at != null) online.luchik.helm.state.LastKnown(status, at) else null
                    },
                    stale = o.bool("stale") == true,
                )
            } ?: throw HelmError("Home bridge returned no device snapshot")
        val lan = ((body["home"] as? JsonObject)?.get("lan") as? JsonObject)?.let { l ->
            online.luchik.helm.state.HouseLan(
                state = l.str("state") ?: "unknown",
                reason = l.str("reason"),
                reasonText = l.str("reasonText"),
                rekeyNeeded = l.bool("rekeyNeeded") == true,
                lastOkAt = l.long("lastOkAt"),
                checkedAt = l.long("checkedAt"),
            )
        }
        return HomeSnapshot(devices, body.long("observedAt") ?: throw HelmError("No home observation timestamp"), body.bool("stale") == true, lan)
    }

    suspend fun tuyaCommand(deviceId: String, code: String, value: JsonElement) {
        val result = postJson("/api/tuya/command", buildJsonObject {
            put("device_id", deviceId)
            put("code", code)
            put("value", value)
        })
        if (result.bool("ok") == false) throw HelmError("Device rejected the command")
    }

    suspend fun acStatus(): online.luchik.helm.state.AcSnapshot =
        online.luchik.helm.state.parseAcSnapshot(getJson("/api/tuya/ac"))

    suspend fun acCommand(command: JsonObject): online.luchik.helm.state.AcSnapshot? {
        val body = postJson("/api/tuya/ac", command)
        if (body.bool("ok") != true) throw HelmError("AC command not confirmed")
        return (body["state"] as? JsonObject)?.let { online.luchik.helm.state.parseAcSnapshot(it) }
    }

    suspend fun tvStatus(): online.luchik.helm.state.TvSnapshot =
        online.luchik.helm.state.parseTvSnapshot(getJson("/api/tv"))

    suspend fun tvCommand(command: String, value: JsonPrimitive?, requestId: String) {
        val body = postJson("/api/tv", buildJsonObject {
            put("command", command)
            value?.let { put("value", it) }
            put("request_id", requestId)
        })
        if (body.bool("ok") != true || body.str("status") != "command-accepted" ||
            body.str("command") != command || body.str("request_id") != requestId) throw HelmError("TV command not confirmed")
    }

    suspend fun infraredRemotes(): List<InfraredRemote> {
        val body = getJson("/api/tuya/ir")
        val observedAt = body.long("observedAt") ?: throw HelmError("No IR capability timestamp")
        if (observedAt <= 0 || nowMs() - observedAt > 120_000 || observedAt > nowMs() + 60_000) throw HelmError("IR capabilities are stale")
        val rows = body["remotes"] as? JsonArray ?: throw HelmError("No IR capabilities returned")
        return rows.map { element ->
            val remote = element as? JsonObject ?: throw HelmError("Invalid IR remote")
            val id = remote.str("id") ?: throw HelmError("Invalid IR remote")
            val kind = remote.str("kind") ?: throw HelmError("Invalid IR remote")
            val keys = (remote["keys"] as? JsonArray)?.map { (it as? JsonPrimitive)?.content ?: throw HelmError("Invalid IR key") }
                ?: throw HelmError("No IR keys returned")
            if (!Regex("[a-z0-9]{20,25}").matches(id) || kind !in listOf("audio", "tv", "ac") ||
                keys.any { !Regex("[A-Za-z0-9_+\\-]{1,40}").matches(it) }) throw HelmError("Invalid IR capabilities")
            InfraredRemote(id, remote.str("name") ?: id, kind, remote.bool("available") == true && keys.isNotEmpty(), keys.distinct(), remote.str("reason"))
        }
    }

    suspend fun infraredCommand(deviceId: String, key: String, requestId: String) {
        val result = postJson("/api/tuya/ir", buildJsonObject {
            put("device_id", deviceId)
            put("key", key)
            put("request_id", requestId)
        })
        if (result.bool("ok") != true || result.str("status") != "command-accepted" ||
            result.str("device_id") != deviceId || result.str("key") != key) throw HelmError("IR command not confirmed")
    }

    /** Fresh one-device status — the verify read after a command. */
    suspend fun tuyaShadow(deviceId: String): JsonObject {
        val body = getJson("/api/tuya/shadow/$deviceId")
        if (body.str("via") == "snapshot" || body.bool("stale") == true) throw HelmError("Live device state is unavailable; the saved snapshot cannot confirm this command")
        val status = body["status"] as? JsonObject ?: throw HelmError("No device status returned")
        if (body.str("error") != null || status.str("error") != null || status.isEmpty()) throw HelmError("Live device verification unavailable")
        return status
    }

    /** Home activity feed page; hitting it also keeps the helm's demand window alive. */
    suspend fun homeEvents(since: Long): HomeFeed {
        val body = getJson("/api/tuya/events?since=$since")
        val events = body["events"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            HomeEvent(
                id = o.long("id") ?: return@mapNotNull null,
                ts = o.long("ts") ?: 0L,
                deviceId = o.str("deviceId") ?: "",
                name = o.str("name") ?: "",
                code = o.str("code") ?: "",
                value = labelOf(o["value"]) ?: o["value"]?.toString() ?: "",
                kind = o.str("kind") ?: "report",
                physical = o.bool("physical"),
                source = o.str("source") ?: "cloud",
                key = o.str("key") ?: "",
            )
        } ?: emptyList()
        return HomeFeed(events, body.long("cursor") ?: 0L)
    }

    // ----------------------------------------------------------------- studio

    private suspend fun postRaw(path: String, bytes: ByteArray): JsonObject {
        val res = http.post(url(path)) {
            header(HttpHeaders.Authorization, "Bearer $token")
            contentType(ContentType.Application.OctetStream)
            setBody(bytes)
            timeout { requestTimeoutMillis = 300_000 }
        }
        val parsed = res.bodyAsJsonObjectOrEmpty()
        noteStatus(path, res.status.value)
        if (!res.status.isSuccess()) {
            throw HelmError(parsed.str("error") ?: "POST $path → ${res.status.value}")
        }
        return parsed
    }

    /** Push a photo to the host so the engine can read it as `localImage`. */
    suspend fun upload(bytes: ByteArray, name: String): String =
        postRaw("/api/upload?name=${name.encodeURLQueryComponent()}", bytes).str("path")
            ?: throw HelmError("Upload failed")

    /** Audio bytes → text, via the helm's transcription route (≤30MB). */
    suspend fun transcribe(bytes: ByteArray, name: String, model: String? = null, language: String? = null): String {
        val query = (model?.let { "&model=${it.encodeURLQueryComponent()}" } ?: "") +
            (language?.let { "&language=${it.encodeURLQueryComponent()}" } ?: "")
        return postRaw("/api/stt?name=${name.encodeURLQueryComponent()}$query", bytes).str("text")
            ?: throw HelmError("Transcription failed")
    }

    suspend fun recognizeMusic(bytes: ByteArray): JsonObject = postRaw("/api/music/recognize", bytes)

    /** STT models the helm can ride (operator chain + proxy catalogue matches). */
    suspend fun sttModels(): List<String> = runCatching {
        getJson("/api/studio/stt-models")["models"]?.jsonArray
            ?.mapNotNull { (it as? JsonPrimitive)?.content } ?: emptyList()
    }.getOrDefault(emptyList())

    /** A week of home telemetry packed into an analysis prompt (+ pinned model). */
    suspend fun homeInsights(): JsonObject = getJson("/api/studio/home-insights")

    /** Reflection with memory: final prompt (contact + prior calls) + a history row. */
    suspend fun reflectPrepare(
        contact: String,
        file: String,
        preset: String,
        transcript: String,
    ): JsonObject = postJson("/api/studio/reflect-prepare", buildJsonObject {
        put("contact", contact)
        put("file", file)
        put("preset", preset)
        put("transcript", transcript)
    })

    suspend fun callHistory(): List<JsonObject> = runCatching {
        getJson("/api/calls")["calls"]?.jsonArray?.mapNotNull { it as? JsonObject } ?: emptyList()
    }.getOrDefault(emptyList())

    suspend fun attachCallThread(callId: String, threadId: String) {
        postJson("/api/calls/$callId/thread", buildJsonObject { put("threadId", threadId) })
    }

    /**
     * Hand the helm one day's calls + SMS (see digest.DigestPayload). Answers
     * 202 `{id, status}` at once; the reflection lands later as `tiller/notify`.
     */
    suspend fun dailyDigest(payload: JsonObject): JsonObject = postJson("/api/studio/daily-digest", payload)

    suspend fun dailyDigests(strict: Boolean = false): List<JsonObject> = try {
        getJson("/api/studio/daily-digests")["digests"]?.jsonArray?.mapNotNull { it as? JsonObject } ?: emptyList()
    } catch (error: Exception) {
        if (strict || error is kotlinx.coroutines.CancellationException) throw error
        emptyList()
    }

    /** Server-owned reflection presets + the operator's pinned proxy model. */
    suspend fun reflectPresets(): ReflectConfig {
        val body = getJson("/api/studio/reflect-presets")
        val presets = body["presets"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            ReflectPreset(
                id = o.str("id") ?: return@mapNotNull null,
                label = o.str("label") ?: o.str("id")!!,
                prompt = o.str("prompt") ?: "",
            )
        } ?: emptyList()
        return ReflectConfig(presets, body.str("model"), body.str("provider"))
    }

    suspend fun genImage(prompt: String): String =
        postJson("/api/gen/image", buildJsonObject { put("prompt", prompt) }).str("path")
            ?: throw HelmError("Image generation failed")

    suspend fun genSpeech(text: String): String =
        postJson("/api/gen/speech", buildJsonObject { put("text", text) }).str("path")
            ?: throw HelmError("Speech generation failed")

    suspend fun genVideo(prompt: String): String =
        postJson("/api/gen/video", buildJsonObject { put("prompt", prompt) }).str("taskId")
            ?: throw HelmError("Video generation failed")

    /** Poll an async video task: status / path / error. */
    suspend fun pollVideo(taskId: String): JsonObject =
        getJson("/api/gen/video/${taskId.encodeURLQueryComponent()}")

    // --------------------------------------------------------------------- fs

    suspend fun readDirectory(path: String): List<DirEntry> {
        val result = rpc("fs/readDirectory", buildJsonObject { put("path", path) })
        return ((result as? JsonObject)?.get("entries") as? JsonArray)
            ?.mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                DirEntry(
                    fileName = o.str("fileName") ?: return@mapNotNull null,
                    isDirectory = o.bool("isDirectory") == true,
                )
            } ?: emptyList()
    }

    /**
     * `imageView` carries a host-local absolute path. The server streams it
     * back through `/api/fs/media`; bearer auth means we fetch bytes ourselves
     * and hand the decoder a ByteArray.
     */
    suspend fun fetchMedia(path: String, cap: Long = 8_000_000): ByteArray? =
        (fetchMediaResult(path, cap) as? MediaFetchResult.Loaded)?.bytes

    suspend fun fetchMediaResult(path: String, cap: Long = 8_000_000): MediaFetchResult {
        require(cap in 1 until Int.MAX_VALUE.toLong()) { "Media cap must fit a bounded byte array" }
        val timing=kotlin.time.TimeSource.Monotonic.markNow()
        var status=0;var outcome="error"
        fun tooLarge() = MediaFetchResult.Unavailable("This file exceeds the preview limit of $cap bytes.")
        return try {
            // A scoped streaming response avoids Ktor caching the whole body
            // before checking headers. Read one extra byte to detect overflow
            // even when a proxy sends a chunked response without a length.
            http.prepareGet(url("/api/fs/media?path=${path.encodeURLQueryComponent()}")) {
                header(HttpHeaders.Authorization, "Bearer $token")
            }.execute { res ->
                status=res.status.value
                val channel = res.bodyAsChannel()
                try {
                    if (!res.status.isSuccess()) {
                        val message = when (res.status.value) {
                            401 -> "Your session expired. Reconnect to load this preview."
                            403 -> "Access to this file was denied."
                            404 -> "This file is no longer available on the server."
                            else -> "The server could not load this preview (HTTP ${res.status.value})."
                        }
                        return@execute MediaFetchResult.Unavailable(message)
                    }
                    val length = res.headers[HttpHeaders.ContentLength]?.toLongOrNull()
                    if (length != null && length > cap) return@execute tooLarge()
                    val bytes = channel.readRemaining(cap + 1).readByteArray()
                    when {
                        bytes.size > cap -> tooLarge()
                        bytes.isEmpty() -> MediaFetchResult.Unavailable("The server returned a file with no content.")
                        length != null && length != bytes.size.toLong() ->
                            MediaFetchResult.Unavailable("The file transfer ended before all content arrived. Retry the preview.")
                        else -> MediaFetchResult.Loaded(bytes).also { outcome="ok" }
                    }
                } finally {
                    // Early header/status rejection must cancel the unread
                    // body too; otherwise scoped cleanup waits for the stream.
                    channel.cancel(null)
                }
            }
        } catch (cancelled: CancellationException) {
            outcome="aborted"
            throw cancelled
        } catch (_: Exception) {
            // Transport exceptions can contain authenticated URLs or headers.
            MediaFetchResult.Unavailable("The file transfer was interrupted. Check the connection and retry.")
        } finally { recordRequest("/api/fs/media",timing,status,outcome) }
    }

    /**
     * Link-preview metadata for one http(s) URL (`/api/unfurl`: oEmbed or the
     * page's head, cached and SSRF-guarded on the helm). Null when the helm
     * cannot say anything; the link then stays a plain link.
     */
    suspend fun unfurl(url: String): JsonObject? = try {
        getJson("/api/unfurl?url=${url.encodeURLQueryComponent()}")
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    /** A preview's remote image or favicon through the helm (`/api/unfurl/image`), bounded by `cap`. */
    suspend fun fetchUnfurlImage(url: String, cap: Long = 4_000_000): ByteArray? {
        require(cap in 1 until Int.MAX_VALUE.toLong()) { "Image cap must fit a bounded byte array" }
        return try {
            http.prepareGet(url("/api/unfurl/image?url=${url.encodeURLQueryComponent()}")) {
                header(HttpHeaders.Authorization, "Bearer $token")
            }.execute { res ->
                val channel = res.bodyAsChannel()
                try {
                    if (!res.status.isSuccess()) return@execute null
                    val length = res.headers[HttpHeaders.ContentLength]?.toLongOrNull()
                    if (length != null && length > cap) return@execute null
                    val bytes = channel.readRemaining(cap + 1).readByteArray()
                    if (bytes.isEmpty() || bytes.size > cap) null else bytes
                } finally {
                    channel.cancel(null)
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    // -------------------------------------------------------------------- SSE

    /**
     * Where replay resumes. Kept on the client, not in one collection of [events], so a stream the
     * app paused in the background picks up after the last event it applied — the helm replays
     * the gap — and a helm restart is recognised against the boot this cursor belongs to.
     */
    private val cursor = StreamCursor()

    /** This client's name on the stream when it reports presence ([online.luchik.helm.OwnerPresence]). */
    private val presenceId: String = "native-" + kotlin.random.Random.nextBytes(12)
        .joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

    /** `?client=…&visible=…` while this platform says whether the owner is here; empty otherwise. */
    private fun presenceQuery(): String {
        val watching = online.luchik.helm.OwnerPresence.watching.value ?: return ""
        return "?client=$presenceId&visible=${if (watching) 1 else 0}"
    }

    /**
     * Whether the owner is at this client now (server `presence.ts`): the helm notifies a turn's end
     * only while nobody watches. An older helm answers 404 — the caller ignores it.
     */
    suspend fun reportPresence(visible: Boolean) {
        postJson("/api/presence", buildJsonObject {
            put("client", presenceId)
            put("visible", visible)
        })
    }

    /**
     * The event stream. Emits status flips around a hand-rolled SSE read loop —
     * reconnects itself with `Last-Event-ID` so the server replays the gap.
     * Line reading and event parsing run on Default (`flowOn`), so only the
     * collector's state mutation touches Main. `onStatus` fires on Default too.
     * Collect it from one collector at a time: the replay cursor is shared.
     *
     * The shared cursor moves in the collector's context, in stream order, and only once an event
     * was applied. `flowOn` buffers what the reader got ahead with; cancelling the collection (the
     * app leaving the foreground) drops that buffer, and a cursor the reader had already moved
     * past it told the helm never to replay those events — a truncated reply, or a "Working…" whose
     * `turn/completed` was among them (2026-10-24 audit).
     */
    fun events(onStatus: (StreamStatus) -> Unit): Flow<HelmEvent> = flow<StreamItem> {
        var backoff = 1_500L
        // This collection's reading position: where a reconnect inside it resumes (its buffer still
        // delivers what was read before the drop) and the bar a replayed frame must clear. A new
        // collection starts again from what was applied.
        val read = StreamCursor(cursor.lastSeq, cursor.bootId)
        while (true) {
            try {
                http.prepareGet(url("/api/events" + presenceQuery())) {
                    header(HttpHeaders.Authorization, "Bearer $token")
                    header(HttpHeaders.Accept, "text/event-stream")
                    if (read.lastSeq > 0) header("Last-Event-ID", read.lastSeq.toString())
                    timeout {
                        // The stream lives until we hang up; the helm pings every 20 s
                        // (keepalive comments every 15 s on older builds), so only the
                        // connect phase stays bounded.
                        requestTimeoutMillis = Long.MAX_VALUE
                        socketTimeoutMillis = 45_000
                    }
                }.execute { res ->
                    if (res.status.value == 401) throw SessionExpired()
                    if (!res.status.isSuccess()) throw HelmError("events → ${res.status.value}")
                    backoff = 1_500L
                    val channel = res.bodyAsChannel()
                    val frames = SseFrames()
                    // Up waits for the ready frame: the helm replays the gap first and only
                    // then says whether that replay was complete, so Up can tell the caller
                    // whether its state still holds (no Resync) or must be re-read. Announcing
                    // Up at connect made every foreground re-read the open thread.
                    var up = false
                    fun announce(stale: Boolean) {
                        if (stale) onStatus(StreamStatus.Resync)
                        if (!up) { up = true; onStatus(StreamStatus.Up) }
                    }
                    while (!channel.isClosedForRead) {
                        val line = channel.readUTF8Line() ?: break
                        val frame = frames.line(line) ?: continue
                        when (frame.event) {
                            // Liveness only: it keeps the socket from timing out and is never
                            // turn activity, so a stalled model cannot hide behind it. A helm
                            // too old to send `ready` is assumed to have missed things.
                            "ping" -> if (!up) announce(stale = true)
                            "ready" -> parseStreamReady(frame.data)?.let { ready ->
                                val stale = read.ready(ready)
                                // Through the buffer, so the cursor follows a restart only after
                                // the old boot's buffered events were applied.
                                emit(StreamItem.Ready(ready, stale))
                                announce(stale)
                            }
                            else -> parseEvent(frame.data)?.let { event ->
                                // Already read by this collection: a replay overlapping its buffer.
                                if (event.seq > 0 && event.seq <= read.lastSeq) return@let
                                read.seen(event.seq)
                                emit(StreamItem.Event(event))
                            }
                        }
                    }
                }
            } catch (err: Throwable) {
                if (err is kotlinx.coroutines.CancellationException) throw err
                if (err is SessionExpired) {
                    onStatus(StreamStatus.Unauthorized)
                    return@flow
                }
            }
            onStatus(StreamStatus.Down)
            // Quick first retry, then back off: a helm that is down for minutes
            // should not be polled every 1.5 s on battery.
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(30_000L)
        }
    }.flowOn(Dispatchers.Default).transform { item ->
        // The collector's context: `emit` runs its apply before returning.
        when (item) {
            is StreamItem.Ready -> cursor.follow(item.frame, item.stale)
            is StreamItem.Event -> {
                emit(item.event)
                cursor.seen(item.event.seq)
            }
        }
    }

    private fun parseEvent(data: String): HelmEvent? = runCatching {
        val obj = json.parseToJsonElement(data).jsonObject
        HelmEvent(
            seq = obj["seq"]?.jsonPrimitive?.long ?: 0L,
            method = obj["method"]?.jsonPrimitive?.content ?: return null,
            params = obj["params"] as? JsonObject ?: JsonObject(emptyMap()),
        )
    }.getOrNull()
}

class HelmError(message: String) : Exception(message)

/** What the stream reader hands its collector: an event to apply, or a ready frame it judged. */
private sealed interface StreamItem {
    class Event(val event: HelmEvent) : StreamItem
    class Ready(val frame: StreamReady, val stale: Boolean) : StreamItem
}

/**
 * The `{desktop, headedAgents, sessions:[…]}` envelope of `GET /api/claude/sessions` — and,
 * byte-for-byte the same JSON, the `tiller/sessions` SSE push (2026-09-20 helm). One parser for
 * both so the drawer sees identical rows whichever way they arrived. `source` only labels logs
 * and errors. Throws [HelmError] when `sessions[]` is missing; a row that does not parse is
 * skipped and logged, the rest still land.
 */
internal fun parseClaudeSessions(body: JsonObject, source: String): List<ClaudeSession> {
    val rows = body["sessions"] as? JsonArray
        ?: throw HelmError("$source → 200 without sessions[] (keys: ${body.keys.joinToString().ifEmpty { "none" }})")
    var skipped = 0
    val parsed = rows.mapNotNull { el ->
        try {
            claudeSessionRow(el)
        } catch (err: Exception) {
            skipped++
            println("[tiller] $source: row did not parse (${err::class.simpleName}: ${err.message?.lineSequence()?.first()?.take(120)})")
            null
        }
    }
    if (skipped > 0) println("[tiller] $source: kept ${parsed.size} of ${rows.size} rows, skipped $skipped")
    return parsed
}

/** One `/api/claude/sessions` row; null when it has no usable id. Optional agent fields are null when absent. */
private fun claudeSessionRow(el: JsonElement): ClaudeSession? {
    val o = el as? JsonObject ?: return null
    val id = o.str("id") ?: return null
    val live = o["live"] as? JsonObject
    return ClaudeSession(
        id = id,
        sessionId = o.str("sessionId") ?: id.removePrefix("claude-"),
        title = o.str("title")?.takeIf { it.isNotBlank() } ?: id.take(16),
        cwd = o.str("cwd"),
        updatedAt = o.long("updatedAt") ?: 0L,
        liveState = live?.str("state") ?: live?.str("kind"),
        // Headed rows carry the wrapper inside `live`; since 2026-09-20 detached rows carry it top-level.
        wrapper = live?.str("wrapper") ?: o.str("wrapper"),
        live = live != null,
        // The server sends `live` only for HEADED terminals, so a
        // running-but-unheaded session arrives with live=null and
        // detached=true. Both are attachable.
        detached = o.bool("detached") ?: false,
        window = (live?.get("window") as? JsonObject)?.str("address") ?: (o["window"] as? JsonObject)?.str("address"),
        windowTitle = (live?.get("window") as? JsonObject)?.str("title") ?: (o["window"] as? JsonObject)?.str("title"),
        agentName = o.str("agentName")?.takeIf { it.isNotBlank() },
        agentStatus = o.str("agentStatus")?.takeIf { it == "busy" || it == "idle" },
        agentStatusAt = o.long("agentStatusAt"),
        lastPrompt = o.str("lastPrompt")?.takeIf { it.isNotBlank() },
        model = o.str("model")?.takeIf { it.isNotBlank() },
        startedAt = o.long("startedAt"),
        // Sent only while the registry says `waiting` (index.ts liveRowFields).
        waitingFor = o.str("waitingFor")?.trim()?.takeIf { it.isNotEmpty() }?.take(80),
    )
}
