package online.luchik.helm.actions

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import io.ktor.http.encodeURLPathPart
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import online.luchik.helm.SecureStorage
import online.luchik.helm.net.json
import java.io.IOException

/**
 * One round trip to the helm's `POST /api/actions/<id>/run` (server actionRoutes.ts), shared by the
 * shortcut trampoline, the Quick Settings tiles and the Tasker/MacroDroid broadcast. The helm owns
 * every rule — permissions, confirm, cooldown, near-home, audit — so this only carries the request.
 */
internal object ActionRunner {
    /** Intent action of every action shortcut and of the trampoline activity. */
    const val ACTION_RUN = "online.luchik.helm.action.RUN"
    const val EXTRA_ACTION_ID = "online.luchik.helm.extra.ACTION_ID"
    const val EXTRA_SOURCE = "online.luchik.helm.extra.SOURCE"
    /** Encrypted slot (SecureStorage.SECURED) for the action key the Tasker broadcast must present. */
    const val KEY_SLOT = "actions.key.v1"

    private val ID = Regex("^[a-z0-9][a-z0-9._-]{1,63}$")
    private val SOURCE = Regex("^[a-z][a-z0-9-]{0,23}$")
    fun validId(id: String?): Boolean = id != null && ID.matches(id)
    fun validSource(source: String?): Boolean = source != null && SOURCE.matches(source)

    data class Outcome(val ok: Boolean, val label: String, val message: String, val signedOut: Boolean = false)

    /**
     * Runs [id] and waits for the helm's answer (polling a 202 for up to ~90 s). [requestId] makes a
     * repeat harmless: the one retry below, after a connection that never produced an answer, reuses
     * it, so the helm replays the first result instead of moving anything twice.
     */
    suspend fun run(ctx: Context, id: String, source: String, requestId: String, useKey: Boolean, confirm: Boolean): Outcome {
        val base = SecureStorage.get(ctx, "url")?.trim()?.trimEnd('/')
        val bearer = SecureStorage.get(ctx, if (useKey) KEY_SLOT else "token")?.trim()
        if (base.isNullOrEmpty()) return Outcome(false, id, "Tiller is not paired with a helm yet. Open Tiller first.")
        if (bearer.isNullOrEmpty()) return Outcome(false, id,
            if (useKey) "No action key on this phone. Create one in Tiller › Settings › Actions." else "Open Tiller and sign in, then try again.", signedOut = !useKey)
        val body = buildJsonObject {
            put("requestId", requestId)
            put("confirm", confirm)
            put("source", source)
            put("wait", 25)
            // Gate rules may ask whether the phone is near home; a cached fix costs no battery.
            if (id.startsWith("gate.")) lastFix(ctx)?.let { fix ->
                putJsonObject("location") {
                    put("latitude", fix.latitude); put("longitude", fix.longitude)
                    put("accuracy", fix.accuracy.toDouble()); put("at", fix.time)
                }
            }
        }
        val http = HttpClient(OkHttp) {
            install(HttpTimeout) { requestTimeoutMillis = 40_000; connectTimeoutMillis = 10_000; socketTimeoutMillis = 40_000 }
        }
        try {
            var answer = attempt { http.post("$base/api/actions/${id.encodeURLPathPart()}/run") {
                header(HttpHeaders.Authorization, "Bearer $bearer")
                header("X-Tiller-Source", source)
                contentType(ContentType.Application.Json)
                setBody(body.toString())
            } } ?: run {
                delay(2_000)
                attempt { http.post("$base/api/actions/${id.encodeURLPathPart()}/run") {
                    header(HttpHeaders.Authorization, "Bearer $bearer")
                    contentType(ContentType.Application.Json)
                    setBody(body.toString())
                } }
            } ?: return Outcome(false, id, "Couldn’t reach the helm. Nothing was confirmed; check the connection.")
            var polls = 0
            while (answer.first == 202 && polls++ < 30) {
                delay(3_000)
                answer = attempt { http.get("$base/api/actions/runs/${requestId.encodeURLPathPart()}") {
                    header(HttpHeaders.Authorization, "Bearer $bearer")
                } } ?: answer
            }
            return outcome(id, answer.first, answer.second, useKey)
        } finally {
            http.close()
        }
    }

    /** Null when no HTTP answer came back at all (the only case worth one retry). */
    private suspend fun attempt(call: suspend () -> HttpResponse): Pair<Int, JsonObject>? = try {
        val response = call()
        val parsed = runCatching { json.parseToJsonElement(response.bodyAsText()).jsonObject }.getOrNull() ?: JsonObject(emptyMap())
        response.status.value to parsed
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: IOException) {
        null
    }

    private fun outcome(id: String, status: Int, body: JsonObject, useKey: Boolean): Outcome {
        val label = body["label"]?.jsonPrimitive?.contentOrNull ?: id
        val error = body["error"]?.jsonPrimitive?.contentOrNull ?: body["detail"]?.jsonPrimitive?.contentOrNull
        return when {
            status == 200 && body["ok"]?.jsonPrimitive?.booleanOrNull == true ->
                Outcome(true, label, if (id.startsWith("gate.")) "$label: open command sent" else "$label: done")
            status == 202 -> Outcome(false, label, "$label: still running on the helm. Check Tiller for the result.")
            status == 401 -> Outcome(false, label,
                if (useKey) "The action key was refused (revoked?). Create a new one in Tiller › Settings › Actions." else "Tiller’s sign-in expired. Open Tiller to reconnect.",
                signedOut = !useKey)
            else -> Outcome(false, label, "$label: ${error ?: "failed (helm answered $status)"}")
        }
    }

    /** The freshest cached position, only when location permission is already granted. */
    private fun lastFix(ctx: Context): Location? {
        val granted = listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
            .any { ctx.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
        if (!granted) return null
        val manager = ctx.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
        return runCatching {
            manager.getProviders(true).mapNotNull { provider -> runCatching { manager.getLastKnownLocation(provider) }.getOrNull() }
                .maxByOrNull { it.time }
        }.getOrNull()
    }
}
