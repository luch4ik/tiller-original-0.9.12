package online.luchik.helm.actions

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import online.luchik.helm.AppContext
import online.luchik.helm.MainActivity
import online.luchik.helm.R
import online.luchik.helm.unattendedSource
import java.util.UUID

/**
 * Runs one action off the caller's lifetime. The trampoline activity, a tile and the Tasker
 * receiver all return at once; an expedited job then holds the process for the helm round trip,
 * which a finishing activity or a returning receiver cannot be trusted to do.
 */
class ActionWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

    override suspend fun doWork(): Result {
        val id = inputData.getString(KEY_ID)?.takeIf(ActionRunner::validId) ?: return Result.failure()
        // Every job here was started by a shortcut, tile or broadcast: never reported as an in-app tap.
        val source = unattendedSource(inputData.getString(KEY_SOURCE), "shortcut")
        val requestId = inputData.getString(KEY_REQUEST)?.takeIf { it.length in 8..80 } ?: UUID.randomUUID().toString()
        AppContext.ensure(applicationContext)
        val outcome = ActionRunner.run(applicationContext, id, source, requestId,
            useKey = inputData.getBoolean(KEY_USE_KEY, false), confirm = inputData.getBoolean(KEY_CONFIRM, false))
        ActionFeedback.show(applicationContext, id, outcome)
        // Never Result.retry(): a physical action is not repeated behind the owner's back.
        return Result.success(workDataOf("ok" to outcome.ok, "message" to outcome.message))
    }

    /** Below Android 12 an expedited job runs as a foreground service and needs this notification. */
    override suspend fun getForegroundInfo(): ForegroundInfo {
        val notification = NotificationCompat.Builder(applicationContext, ActionFeedback.channel(applicationContext))
            .setSmallIcon(R.drawable.ic_stat_tiller)
            .setContentTitle("Running a Tiller action…")
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setOngoing(true)
            .build()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ForegroundInfo(FOREGROUND_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        else ForegroundInfo(FOREGROUND_ID, notification)
    }

    companion object {
        private const val KEY_ID = "id"
        private const val KEY_SOURCE = "source"
        private const val KEY_REQUEST = "requestId"
        private const val KEY_USE_KEY = "useKey"
        private const val KEY_CONFIRM = "confirm"
        private const val FOREGROUND_ID = 4731

        /**
         * One run per action at a time: a second tap while the first is still talking to the helm is
         * dropped (KEEP) rather than queued into a second physical command. The helm coalesces too.
         * `useKey` makes the job authenticate with the stored action key (never placed in job data).
         */
        fun enqueue(ctx: Context, id: String, source: String, confirm: Boolean, useKey: Boolean = false) {
            val request = OneTimeWorkRequestBuilder<ActionWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setInputData(workDataOf(KEY_ID to id, KEY_SOURCE to source, KEY_REQUEST to UUID.randomUUID().toString(),
                    KEY_USE_KEY to useKey, KEY_CONFIRM to confirm))
                .addTag("tiller-action")
                .build()
            WorkManager.getInstance(ctx.applicationContext).enqueueUniqueWork("tiller-action-$id", ExistingWorkPolicy.KEEP, request)
        }
    }
}

/** A short toast for a success; a notification too when it failed or moved a gate. */
internal object ActionFeedback {
    private const val CHANNEL = "tiller-actions"
    @Volatile private var made = false

    fun channel(ctx: Context): String {
        if (!made && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(
                NotificationChannel(CHANNEL, "Action results", NotificationManager.IMPORTANCE_DEFAULT)
                    .apply { description = "Results of actions run from shortcuts, routines, tiles and Tasker" })
            made = true
        }
        return CHANNEL
    }

    fun show(ctx: Context, id: String, outcome: ActionRunner.Outcome) {
        Handler(Looper.getMainLooper()).post {
            runCatching { Toast.makeText(ctx, outcome.message, if (outcome.ok) Toast.LENGTH_SHORT else Toast.LENGTH_LONG).show() }
        }
        val gate = id.startsWith("gate.")
        if (outcome.ok && !gate) return
        val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE)
        val notification = NotificationCompat.Builder(ctx, channel(ctx))
            .setSmallIcon(R.drawable.ic_stat_tiller)
            .setContentTitle(if (outcome.ok) outcome.message else "Action failed: ${outcome.label}")
            .setContentText(if (outcome.ok) "The gate does not report back; this is PalGate accepting the command." else outcome.message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(outcome.message))
            .setContentIntent(open)
            .setAutoCancel(true)
            .apply { if (outcome.ok) setTimeoutAfter(15_000) }
            .build()
        runCatching {
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify("tiller-action-$id".hashCode(), notification)
        }
    }
}
