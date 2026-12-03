package online.luchik.helm.notify

import android.content.Context
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.HttpHeaders
import io.ktor.http.encodeURLQueryComponent
import io.ktor.http.isSuccess
import io.ktor.utils.io.readUTF8Line
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import online.luchik.helm.AutomationPlatform
import online.luchik.helm.net.SseFrames
import online.luchik.helm.net.StreamCursor
import online.luchik.helm.net.decodeStreamCursor
import online.luchik.helm.net.encode
import online.luchik.helm.net.parseStreamReady

/**
 * One connection of the away listener, shared by [AwayService] (held open) and
 * [AwayCatchUpWorker] (one pass when the service may not run).
 *
 * - It resumes from a cursor persisted per helm, with the boot it belongs to, so a process the
 *   system killed still asks the helm for the gap; the helm replays alert-class events from a
 *   window of their own, and pings carry the stream's position so the cursor keeps moving.
 * - Frames before `ready` are that replay. They are held until `ready` and then reconciled with
 *   what is still pending (`/api/notify/pending`): prompts answered meanwhile are dropped, prompts
 *   whose alert was lost entirely (a resync) are raised, none twice ([AlertLedger]).
 * - The cursor is saved only after the frames it covers were shown.
 */
internal class AwayStream(private val ctx: Context, private val http: HttpClient) {
    enum class Outcome { Refused, Closed }

    suspend fun connect(
        base: String,
        token: String,
        untilReady: Boolean,
        onOpen: () -> Unit = {},
        active: () -> Boolean,
    ): Outcome {
        val cursor = AwayState.cursor(ctx, base)
        val url = buildString {
            append(base).append('/').append(AwayService.AWAY_STREAM)
            cursor.bootId?.let { append("&bootId=").append(it.encodeURLQueryComponent()) }
        }
        var outcome = Outcome.Closed
        http.prepareGet(url) {
            header(HttpHeaders.Authorization, "Bearer $token")
            header(HttpHeaders.Accept, "text/event-stream")
            if (cursor.lastSeq > 0) header("Last-Event-ID", cursor.lastSeq.toString())
        }.execute { response ->
            if (response.status.value == 401 || response.status.value == 403) { outcome = Outcome.Refused; return@execute }
            if (!response.status.isSuccess()) return@execute
            onOpen()
            val ch = response.bodyAsChannel()
            val frames = SseFrames()
            val replayed = mutableListOf<AwayAlert>()
            var ready = false
            var savedAt = 0L
            fun save(force: Boolean) {
                val now = System.currentTimeMillis()
                if (force || now - savedAt >= SAVE_EVERY_MS) {
                    AwayState.saveCursor(ctx, base, cursor)
                    savedAt = now
                }
            }
            while (active()) {
                val line = ch.readUTF8Line() ?: break
                val frame = frames.line(line) ?: continue
                when (frame.event) {
                    "ready" -> {
                        val hello = parseStreamReady(frame.data) ?: continue
                        val stale = cursor.ready(hello)
                        // Everything this stream asked for up to the ready frame was replayed.
                        cursor.seen(hello.seq)
                        ready = true
                        if (stale || replayed.isNotEmpty()) settle(base, token, replayed.toList())
                        replayed.clear()
                        save(force = true)
                        if (untilReady) break
                    }
                    "ping" -> {
                        // The helm always says `ready` before its first ping; one that never does
                        // must not hold its alerts back forever.
                        if (!ready) {
                            ready = true
                            if (replayed.isNotEmpty()) settle(base, token, replayed.toList())
                            replayed.clear()
                        }
                        // The helm's position: every frame this stream asked for up to it has arrived.
                        frame.id?.toLongOrNull()?.let { seq -> cursor.seen(seq) }
                        save(force = false)
                    }
                    else -> {
                        when (val parsed = parseAwayFrame(frame.data)) {
                            is AwayFrame.Alert -> if (ready) raise(parsed.alert) else { replayed.add(parsed.alert) }
                            is AwayFrame.Automations -> applyAutomations(parsed)
                            null -> Unit
                        }
                        frame.id?.toLongOrNull()?.let { seq ->
                            cursor.seen(seq)
                            if (ready) save(force = true)
                        }
                    }
                }
            }
        }
        return outcome
    }

    /** Show the replayed alerts that still matter, and the pending prompts this phone never raised. */
    private suspend fun settle(base: String, token: String, replayed: List<AwayAlert>) {
        val pending = fetchPending(base, token)
        val ledger = AwayState.ledger(ctx)
        ledger.prune(System.currentTimeMillis())
        for (alert in reconcileAlerts(replayed, pending, raised = { ledger.has(it.tag) })) raise(alert, ledger)
        // Only prompts still waiting need remembering; a prompt id the helm reuses later (its
        // counters restart with each boot) must then raise its alert again.
        if (pending != null && !pending.partial) ledger.retainOnly(pending.alerts.map { it.tag }.toSet())
        AwayState.saveLedger(ctx, ledger)
    }

    private suspend fun fetchPending(base: String, token: String): PendingAlerts? = try {
        withTimeoutOrNull(PENDING_TIMEOUT_MS) {
            val response = http.get("$base/api/notify/pending") { header(HttpHeaders.Authorization, "Bearer $token") }
            if (response.status.isSuccess()) parsePendingAlerts(response.bodyAsText()) else null
        }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    /** Raise one alert; a prompt goes into the ledger so a later reconcile does not raise it again. */
    private fun raise(alert: AwayAlert, ledger: AlertLedger? = null) {
        AwayService.show(ctx, alert)
        if (!alert.isPrompt) return
        val book = ledger ?: AwayState.ledger(ctx)
        book.record(alert.tag, System.currentTimeMillis())
        if (ledger == null) AwayState.saveLedger(ctx, book)
    }

    private fun applyAutomations(frame: AwayFrame.Automations) {
        runCatching { if (frame.deviceId == AutomationPlatform.deviceId()) AutomationPlatform.applyNeeds(frame.location) }
    }

    private companion object {
        /** A ping arrives every 20 s; the cursor need not hit the disk that often. */
        const val SAVE_EVERY_MS = 60_000L
        const val PENDING_TIMEOUT_MS = 10_000L
    }
}

/** The away listener's persisted state: its replay cursor (per helm) and the prompts it raised. */
internal object AwayState {
    private const val PREFS = "tiller-away"
    private const val KEY_CURSOR = "cursor"
    private const val KEY_CURSOR_HELM = "cursor_helm"
    private const val KEY_LEDGER = "raised_prompts"

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** A cursor belongs to one helm: after re-pairing elsewhere it starts fresh. */
    fun cursor(ctx: Context, base: String): StreamCursor {
        val prefs = prefs(ctx)
        if (prefs.getString(KEY_CURSOR_HELM, null) != base) return StreamCursor()
        return decodeStreamCursor(prefs.getString(KEY_CURSOR, null))
    }

    fun saveCursor(ctx: Context, base: String, cursor: StreamCursor) {
        prefs(ctx).edit().putString(KEY_CURSOR_HELM, base).putString(KEY_CURSOR, cursor.encode()).apply()
    }

    fun ledger(ctx: Context): AlertLedger = AlertLedger.decode(prefs(ctx).getString(KEY_LEDGER, null))

    fun saveLedger(ctx: Context, ledger: AlertLedger) {
        prefs(ctx).edit().putString(KEY_LEDGER, ledger.encode()).apply()
    }
}
