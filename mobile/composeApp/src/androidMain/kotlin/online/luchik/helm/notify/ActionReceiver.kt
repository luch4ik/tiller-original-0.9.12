package online.luchik.helm.notify

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.contentType
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import online.luchik.helm.SecureStorage

/**
 * The notification's buttons. "Turn off" runs the same home-goodbye the offer
 * was computed from, so the button can never act on a staler picture than the
 * text the user just read.
 */
class ActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.getStringExtra(EXTRA_ACTION) ?: return
        val tag = intent.getStringExtra(EXTRA_TAG) ?: "tiller-notify"
        AwayService.nm(context).cancel(tag.hashCode())
        if (action == "ignore") return

        // The receiver's process can die the moment onReceive returns; hold it
        // open for the round trip.
        val pending = goAsync()
        val app = context.applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeoutOrNull(120_000) { post(app, action) }
            } finally {
                pending.finish()
            }
        }
    }

    private suspend fun post(ctx: Context, action: String) {
        val base = SecureStorage.get(ctx, "url")?.trim()?.trimEnd('/') ?: return
        val token = SecureStorage.get(ctx, "token")?.trim() ?: return
        val http = HttpClient(OkHttp)
        try {
            http.post("$base/api/away/goodbye") {
                header(HttpHeaders.Authorization, "Bearer $token")
                contentType(ContentType.Application.Json)
                setBody(if (action == "lights") """{"lightsOnly":true}""" else "{}")
            }
        } catch (_: Throwable) {
            // The helm confirms by broadcasting its own tiller/notify result;
            // a failure here simply means no confirmation arrives.
        } finally {
            http.close()
        }
    }

    companion object {
        private const val EXTRA_ACTION = "action"
        private const val EXTRA_TAG = "tag"

        fun intent(ctx: Context, action: String, tag: String): PendingIntent {
            val i = Intent(ctx, ActionReceiver::class.java)
                .setAction("online.luchik.helm.AWAY_$action")
                .putExtra(EXTRA_ACTION, action)
                .putExtra(EXTRA_TAG, tag)
            return PendingIntent.getBroadcast(
                ctx,
                (tag + action).hashCode(),
                i,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
        }
    }
}
