package online.luchik.helm.digest

import android.Manifest
import android.app.Notification
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.Telephony
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import online.luchik.helm.AppContext
import online.luchik.helm.MediaHost
import online.luchik.helm.RecordingMeta
import online.luchik.helm.SecureStorage
import online.luchik.helm.Storage
import online.luchik.helm.net.HelmClient
import online.luchik.helm.net.HelmError
import online.luchik.helm.net.json
import online.luchik.helm.notify.AwayService
import online.luchik.helm.state.AppPreferences
import online.luchik.helm.state.long
import online.luchik.helm.state.str
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream

/**
 * The daily digest run. Collects today's call recordings (transcribed and
 * registered with the helm one by one) and, opted in, today's SMS, then posts
 * the bundle to `/api/studio/daily-digest`. The helm does the reflecting and
 * answers later with a `tiller/notify` that AwayService turns into the
 * notification.
 *
 * Runs as a foreground worker because STT of several recordings can pass the
 * ten-minute job budget. Android 12+ may refuse the foreground promotion when
 * the app is in the background; the run then continues un-promoted, and every
 * transcript is checkpointed to a file so a stopped or retried run picks up
 * where it left off instead of paying for the same STT twice.
 */
class DailyDigestWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {

    private val ctx: Context = applicationContext
    private var promotionTried = false
    private var promoted = false
    private var workspaceKey = ""

    override suspend fun getForegroundInfo(): ForegroundInfo = foregroundInfo("Digesting today's calls")

    override suspend fun doWork(): Result = lock.withLock {
        AppContext.ensure(ctx)
        val base = SecureStorage.get(ctx, "url")?.trim()?.trimEnd('/')
        val token = SecureStorage.get(ctx, "token")?.trim()
        if (base.isNullOrEmpty() || token.isNullOrEmpty()) return@withLock Result.success()
        workspaceKey = java.security.MessageDigest.getInstance("SHA-256")
            .digest((base + "\n" + token).toByteArray()).joinToString("") { "%02x".format(it) }
        promote("Digesting today's calls")
        val http = HttpClient(OkHttp)
        try {
            run(HelmClient(http, base, token))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (err: Throwable) {
            AppPreferences.recordDigest(null, "failed: ${err.message ?: err::class.simpleName ?: "error"}")
            Result.retry()
        } finally {
            http.close()
        }
    }

    private suspend fun run(client: HelmClient): Result {
        val pendingFile = pendingFile()
        if (pendingFile.exists()) {
            val pending = json.parseToJsonElement(pendingFile.readText()).jsonObject
            val pendingId = pending.str("id")
            val resubmits = pending.long("resubmits")?.toInt() ?: 0
            val receipt = if (pendingId != null) client.dailyDigests(strict = true).firstOrNull { it.str("id") == pendingId } else null
            when (pendingDigestAction(receipt?.str("status"), hasId = pendingId != null, resubmits = resubmits)) {
                PendingDigestAction.Completed -> {
                    clearCheckpoint(); AppPreferences.recordDigest(pending.long("through"), "completed")
                    pendingFile.delete()
                    return Result.success()
                }
                PendingDigestAction.AwaitAnalysis -> { AppPreferences.recordDigest(null, "awaiting analysis"); return Result.retry() }
                PendingDigestAction.Failed -> {
                    // The helm analysed this digest and gave up (its receipt says why). Resubmitting the
                    // same payload only makes the server dedupe it back to this failed row — terminal.
                    // The checkpoint stays so the next scheduled run reuses the transcripts.
                    val reason = receipt?.str("error")?.takeIf { it.isNotBlank() } ?: "the helm could not analyse this digest"
                    AppPreferences.recordDigest(null, "failed: $reason")
                    pendingFile.delete()
                    return Result.failure()
                }
                PendingDigestAction.GiveUp -> {
                    AppPreferences.recordDigest(null, "failed: digest ${pendingId?.take(8)} never appeared on the helm after $MAX_RESUBMITS resubmits")
                    pendingFile.delete()
                    return Result.failure()
                }
                PendingDigestAction.Resubmit -> {
                    // Same durable payload and day even after midnight, a lost HTTP
                    // acknowledgement or a server restart. Server dedupes its hash.
                    // Counted, so an id the helm never reports back stops after
                    // MAX_RESUBMITS instead of resubmitting forever.
                    return submit(client, pending["payload"]!!.jsonObject, pending.long("through")!!, resubmits + 1)
                }
            }
        }
        val now = System.currentTimeMillis()
        val offset = localZoneOffsetMinutes(now)
        val window = digestWindow(now, AppPreferences.lastDigestAt, offset)
        val notes = mutableListOf<String>()
        val calls = loadCheckpoint(window.day).toMutableList()

        // ------------------------------------------------------------ calls
        val audioOk = granted(MediaHost.audioReadPermission())
        if (!audioOk) notes += "no audio access on the phone"
        val recordings = if (audioOk) listRecordings(window.fromMs) else emptyList()
        val analyzed = client.callHistory()
            .mapNotNull { row -> row.str("file")?.takeIf { row.str("threadId") != null } }
            .toSet()
        val checkpointed = calls.map { it.file }.toSet()
        val pending = recordings.filter { it.name !in analyzed && it.name !in checkpointed }
        val stt = Storage.get("sttModel")?.ifBlank { null }
        val preset = Storage.get("reflectPreset")?.ifBlank { null } ?: "summary"

        for ((index, rec) in pending.withIndex()) {
            promote("Digesting today's calls · ${index + 1}/${pending.size}")
            if (rec.sizeBytes > MAX_UPLOAD) {
                notes += "${rec.name} skipped (over 29 MB)"
                continue
            }
            val bytes = readRecording(rec.id)
            if (bytes == null) { notes += "${rec.name} could not be read"; continue }
            if (bytes.size > MAX_UPLOAD) { notes += "${rec.name} skipped (over 29 MB)"; continue }
            try {
                val transcript = client.transcribe(bytes, rec.name, stt)
                if (transcript.isBlank()) { notes += "${rec.name}: empty transcript"; continue }
                val prepared = client.reflectPrepare(rec.contact, rec.name, preset, transcript)
                val callId = prepared.str("callId")
                if (callId == null) { notes += "${rec.name}: helm returned no callId"; continue }
                calls += DigestCall(
                    callId = callId,
                    contact = rec.contact,
                    file = rec.name,
                    startedAt = recordingStartSeconds(rec.name, rec.addedAt, rec.durationMs, offset),
                    durationMs = rec.durationMs,
                    transcript = transcript,
                )
                saveCheckpoint(window.day, calls)
            } catch (err: HelmError) {
                // The helm rejected this one file; the rest of the day still counts.
                notes += "${rec.name}: ${err.message}"
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Transport failure: keep what is done, let WorkManager back off.
                AppPreferences.recordDigest(null, "retrying · network")
                return Result.retry()
            }
        }

        // -------------------------------------------------------------- sms
        var sms = emptyList<DigestSms>()
        if (AppPreferences.dailyDigestIncludeSms) {
            if (granted(Manifest.permission.READ_SMS)) sms = readSms(window.fromMs)
            else notes += "SMS access not granted"
        }

        if (calls.isEmpty() && sms.isEmpty()) {
            clearCheckpoint()
            AppPreferences.recordDigest(null, "nothing to digest")
            return Result.success()
        }

        // ----------------------------------------------------------- upload
        promote("Uploading today's digest")
        val payload = DigestPayload.build(window.day, localZoneId(), calls, sms, notes.joinToString("; ").ifEmpty { null })
        savePending(payload, now, null)
        return submit(client, payload, now)
    }

    private fun pendingFile() = File(ctx.filesDir, "daily-digest-pending-$workspaceKey.json")
    private fun savePending(payload: JsonObject, through: Long, id: String?, resubmits: Int = 0) {
        val target = pendingFile()
        val temporary = File(target.path + ".tmp")
        temporary.writeText(buildJsonObject {
            put("payload", payload); put("through", through); if (id != null) put("id", id)
            put("resubmits", resubmits)
        }.toString())
        check(temporary.renameTo(target)) { "Could not checkpoint digest" }
    }
    private suspend fun submit(client: HelmClient, payload: JsonObject, through: Long, resubmits: Int = 0): Result {
        try {
            val receipt = client.dailyDigest(payload)
            val id = receipt.str("id") ?: error("Digest receipt missing")
            savePending(payload, through, id, resubmits)
        } catch (err: HelmError) {
            val message = err.message ?: "rejected"
            if (transientStatus.containsMatchIn(message)) {
                AppPreferences.recordDigest(null, "retrying · $message")
                return Result.retry()
            }
            // A 4xx is the helm refusing this payload for good: drop the pending
            // file so the next run builds a fresh one from the checkpoint instead
            // of re-offering the same refused bundle every period.
            AppPreferences.recordDigest(null, "failed: $message")
            pendingFile().delete()
            return Result.failure()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            AppPreferences.recordDigest(null, "retrying · network")
            return Result.retry()
        }
        AppPreferences.recordDigest(null, "submitted · awaiting analysis")
        return Result.retry()
    }

    // ---------------------------------------------------------------- phone

    private fun granted(permission: String): Boolean =
        ContextCompat.checkSelfPermission(ctx, permission) == PackageManager.PERMISSION_GRANTED

    /** Same store and path as Media.listCallRecordings, bounded by time instead of by count. */
    private fun listRecordings(fromMs: Long): List<RecordingMeta> = runCatching {
        val projection = arrayOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.DATE_ADDED,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
        )
        val out = mutableListOf<RecordingMeta>()
        ctx.contentResolver.query(
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            projection,
            "${MediaStore.Audio.Media.RELATIVE_PATH} LIKE ? AND ${MediaStore.Audio.Media.DATE_ADDED} >= ?",
            arrayOf("%Recordings/Call%", (fromMs / 1000).toString()),
            "${MediaStore.Audio.Media.DATE_ADDED} ASC",
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                out += RecordingMeta(
                    id = cursor.getLong(0).toString(),
                    name = cursor.getString(1) ?: "recording",
                    addedAt = cursor.getLong(2),
                    durationMs = cursor.getLong(3),
                    sizeBytes = cursor.getLong(4),
                )
            }
        }
        out
    }.getOrDefault(emptyList())

    private fun readRecording(id: String): ByteArray? = runCatching {
        val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id.toLong())
        ctx.contentResolver.openInputStream(uri)?.use { readBounded(it, MAX_UPLOAD + 1) }
    }.getOrNull()

    /** Never more than `budget` bytes in memory — an oversize file is skipped, not an OOM. */
    private fun readBounded(stream: InputStream, budget: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        while (out.size() <= budget) {
            val count = stream.read(buffer, 0, minOf(buffer.size, budget + 1 - out.size()))
            if (count < 0) break
            out.write(buffer, 0, count)
        }
        return out.toByteArray()
    }

    private fun readSms(fromMs: Long): List<DigestSms> = runCatching {
        val out = mutableListOf<DigestSms>()
        val contactsOk = granted(Manifest.permission.READ_CONTACTS)
        val names = HashMap<String, String?>()
        ctx.contentResolver.query(
            Telephony.Sms.CONTENT_URI,
            arrayOf(Telephony.Sms.ADDRESS, Telephony.Sms.DATE, Telephony.Sms.TYPE, Telephony.Sms.BODY),
            "${Telephony.Sms.DATE} >= ?",
            arrayOf(fromMs.toString()),
            "${Telephony.Sms.DATE} DESC",
        )?.use { cursor ->
            while (cursor.moveToNext() && out.size < DigestPayload.MAX_SMS) {
                val direction = smsDirection(cursor.getInt(2)) ?: continue
                val body = cursor.getString(3)?.takeIf { it.isNotBlank() } ?: continue
                val address = cursor.getString(0).orEmpty()
                val name = if (contactsOk && address.isNotBlank()) {
                    names.getOrPut(address) { contactName(address) }
                } else null
                out += DigestSms(cursor.getLong(1), direction, address, name, body)
            }
        }
        out
    }.getOrDefault(emptyList())

    private fun contactName(address: String): String? = runCatching {
        val uri = ContactsContract.PhoneLookup.CONTENT_FILTER_URI.buildUpon().appendPath(Uri.encode(address)).build()
        ctx.contentResolver.query(uri, arrayOf(ContactsContract.PhoneLookup.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0)?.takeIf { it.isNotBlank() } else null
        }
    }.getOrNull()

    // ----------------------------------------------------------- checkpoint

    private fun checkpointFile() = File(ctx.filesDir, "daily-digest-partial-$workspaceKey.json")

    private fun loadCheckpoint(day: String): List<DigestCall> = runCatching {
        val file = checkpointFile()
        if (!file.exists()) return emptyList()
        val obj = json.parseToJsonElement(file.readText()).jsonObject
        // Retain unsent calls across midnight. Payload has its own durable day.
        obj["calls"]?.jsonArray?.mapNotNull { el ->
            val o = el as? JsonObject ?: return@mapNotNull null
            DigestCall(
                callId = o.str("callId") ?: return@mapNotNull null,
                contact = o.str("contact") ?: "",
                file = o.str("file") ?: return@mapNotNull null,
                startedAt = o.long("startedAt") ?: 0L,
                durationMs = o.long("durationMs") ?: 0L,
                transcript = o.str("transcript") ?: "",
            )
        } ?: emptyList()
    }.getOrDefault(emptyList())

    private fun saveCheckpoint(day: String, calls: List<DigestCall>) {
        runCatching {
            val body = buildJsonObject {
                put("day", day)
                put("calls", buildJsonArray {
                    for (c in calls) add(buildJsonObject {
                        put("callId", c.callId)
                        put("contact", c.contact)
                        put("file", c.file)
                        put("startedAt", c.startedAt)
                        put("durationMs", c.durationMs)
                        put("transcript", c.transcript)
                    })
                })
            }
            checkpointFile().writeText(body.toString())
        }
    }

    private fun clearCheckpoint() { runCatching { checkpointFile().delete() } }

    // ----------------------------------------------------------- foreground

    private fun notification(text: String): Notification =
        NotificationCompat.Builder(ctx, AwayService.CH_ONGOING)
            .setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
            .setContentTitle("Tiller")
            .setContentText(text)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .build()

    private fun foregroundInfo(text: String): ForegroundInfo {
        AwayService.channels(ctx)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(NOTIFICATION_ID, notification(text), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            ForegroundInfo(NOTIFICATION_ID, notification(text))
        }
    }

    /** First call promotes; later calls only refresh the text once promotion took. */
    private suspend fun promote(text: String) {
        if (promotionTried && !promoted) return
        promotionTried = true
        try {
            setForeground(foregroundInfo(text))
            promoted = true
        } catch (_: IllegalStateException) {
            // ForegroundServiceStartNotAllowedException on 12+ from the
            // background — carry on as a plain job; the checkpoint covers a stop.
        } catch (_: SecurityException) {
        }
    }

    companion object {
        /** A scheduled run and a "run now" tap must not transcribe the same file twice. */
        private val lock = Mutex()
        private const val NOTIFICATION_ID = 4713
        /** Same cap Session.analyzeCall applies ahead of the helm's 30 MB STT limit. */
        private const val MAX_UPLOAD = 29_000_000
        /** See [pendingDigestAction]: how many times one pending payload is re-offered to the helm. */
        private const val MAX_RESUBMITS = online.luchik.helm.digest.MAX_DIGEST_RESUBMITS
        private val transientStatus = Regex("→ 5\\d\\d$")
    }
}
