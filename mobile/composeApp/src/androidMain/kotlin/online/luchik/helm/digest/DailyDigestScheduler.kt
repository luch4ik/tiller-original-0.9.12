package online.luchik.helm.digest

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import online.luchik.helm.SecureStorage
import java.util.concurrent.TimeUnit

/** WorkManager plumbing for [DailyDigestWorker]: one daily periodic slot, one on-demand slot. */
internal object DailyDigestScheduler {
    private const val PERIODIC = "tiller-daily-digest"
    private const val ONCE = "tiller-daily-digest-now"
    /** The signature the periodic slot was last built for — decides KEEP vs re-enqueue. */
    private const val SIGNATURE = "digest.scheduled"
    /**
     * Everything the periodic request is built from besides the clock time. Bump the version when the
     * request's shape changes so an installed slot from an older build is rebuilt once.
     */
    private const val REQUEST_SHAPE = "v2;period=24h;net=connected;backoff=exp10m"

    private val online = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** What [schedule] compares: clock time, enabled, and the constraints/shape of the request. */
    internal fun signature(hour: Int, minute: Int, enabled: Boolean = true): String =
        "${clockLabel(hour, minute)};enabled=$enabled;$REQUEST_SHAPE"

    fun schedule(ctx: Context, hour: Int, minute: Int) {
        val signature = signature(hour, minute, enabled = true)
        val now = System.currentTimeMillis()
        val delay = nextOccurrenceDelayMs(now, hour, minute, localZoneOffsetMinutes(now))
        val request = PeriodicWorkRequestBuilder<DailyDigestWorker>(24, TimeUnit.HOURS)
            .setConstraints(online)
            .setInitialDelay(delay, TimeUnit.MILLISECONDS)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.MINUTES)
            .addTag("sig:$signature")
            .build()
        // schedule() runs on every launch and every boot. KEEP leaves an
        // identical slot exactly where it is: UPDATE would re-apply a fresh
        // initialDelay that WorkManager measures from the *original* enqueue
        // time, so the period drifted on every launch (AUDIT-2026-09-20
        // finding 13). Only a changed signature — new clock time, or a new
        // request shape — cancels and re-enqueues so the new delay takes
        // effect. KEEP also enqueues when no slot exists yet.
        val policy = if (SecureStorage.get(ctx, SIGNATURE) == signature) {
            ExistingPeriodicWorkPolicy.KEEP
        } else {
            ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE
        }
        WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(PERIODIC, policy, request)
        SecureStorage.put(ctx, SIGNATURE, signature)
    }

    fun cancel(ctx: Context) {
        WorkManager.getInstance(ctx).cancelUniqueWork(PERIODIC)
        SecureStorage.put(ctx, SIGNATURE, "")
    }

    fun runNow(ctx: Context) {
        val request = OneTimeWorkRequestBuilder<DailyDigestWorker>()
            .setConstraints(online)
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .build()
        // KEEP: a second tap while one is queued or running is not a second digest.
        WorkManager.getInstance(ctx).enqueueUniqueWork(ONCE, ExistingWorkPolicy.KEEP, request)
    }
}
