package online.luchik.helm.notify

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import online.luchik.helm.AppContext
import java.util.concurrent.TimeUnit

/**
 * The away listener's fallback for when its foreground service cannot run.
 *
 * Android refuses a foreground start from the background — its own restart of the service after a
 * low-memory kill, a periodic job — and alerts used to stop until the app was opened again
 * (13 "too many empty processes" kills in four days, owner audit 2026-10-24). Every 15 minutes, and
 * a minute after a refusal, this worker first asks for the live listener again (Android allows it
 * when the owner exempted Tiller from battery optimisation) and otherwise catches up itself: one
 * pass over the stream from the persisted cursor — the helm replays the alerts of the gap from its
 * alert window — reconciled with what is still pending. No foreground service is involved, so
 * none of Android's foreground-start rules apply to it.
 */
class AwayCatchUpWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val ctx = applicationContext
        AppContext.ensure(ctx)
        val (base, token) = AwayService.creds(ctx) ?: return@withContext Result.success()
        if (AwayService.running) return@withContext Result.success()
        // Issued without an exception: the live listener connects and replays the gap itself.
        if (AwayService.start(ctx, quiet = true)) return@withContext Result.success()
        val http = HttpClient(OkHttp) {
            install(HttpTimeout) {
                connectTimeoutMillis = 15_000
                socketTimeoutMillis = 30_000
            }
        }
        try {
            withTimeoutOrNull(PASS_TIMEOUT_MS) { AwayStream(ctx, http).connect(base, token, untilReady = true) { true } }
            Result.success()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            Result.retry()
        } finally {
            http.close()
        }
    }

    companion object {
        private const val PERIODIC = "tiller-away-catch-up"
        private const val SOON = "tiller-away-catch-up-soon"
        private const val PASS_TIMEOUT_MS = 60_000L

        private fun network() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** Keep the 15-minute catch-up scheduled while the app is paired (idempotent). */
        fun schedule(ctx: Context) {
            runCatching {
                WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP,
                    PeriodicWorkRequestBuilder<AwayCatchUpWorker>(15, TimeUnit.MINUTES).setConstraints(network()).build())
            }
        }

        /** One catch-up shortly after the live listener was refused, instead of waiting for the next period. */
        fun soon(ctx: Context) {
            runCatching {
                WorkManager.getInstance(ctx).enqueueUniqueWork(SOON, ExistingWorkPolicy.REPLACE,
                    OneTimeWorkRequestBuilder<AwayCatchUpWorker>().setInitialDelay(1, TimeUnit.MINUTES)
                        .setConstraints(network()).build())
            }
        }
    }
}
