package online.luchik.helm.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import io.ktor.client.HttpClient
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import online.luchik.helm.AppContext
import online.luchik.helm.MainActivity
import online.luchik.helm.SecureStorage

/**
 * Keeps one `/api/events` stream open so an away-mode alert can raise a real
 * Android notification while the app is closed.
 *
 * Why a foreground service and not push: this helm has no Firebase project and
 * the phone has no UnifiedPush distributor, so there is no third-party lane to
 * borrow. The app already speaks SSE to the helm, so holding that one socket is
 * the whole transport — at the cost of the low-importance "listening"
 * notification Android requires in exchange, which is the honest trade.
 *
 * Doze does not kill a foreground service, but it does freeze the radio between
 * maintenance windows; an alert can therefore land a few minutes late on a long
 * idle. When Android will not let the service run at all (it refuses a
 * foreground start from the background, e.g. its own restart after a low-memory
 * kill), [AwayCatchUpWorker] catches up every 15 minutes instead, and opening the
 * app brings the live listener back at once.
 *
 * Every connection resumes from a cursor persisted across process deaths
 * ([AwayStream]); the helm keeps alerts in a window of their own, so a reconnect
 * after a busy stretch still replays the alert it missed.
 */
class AwayService : Service() {

    private var scope: CoroutineScope? = null
    private var foregroundStarted = false

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * Enter (or re-assert) the foreground state for the current start. Idempotent: a repeat only
     * refreshes the notification. Every startForegroundService() call must be answered with
     * startForeground() before this service stops, or the system kills the process with
     * ForegroundServiceDidNotStartInTimeException (seen on device 2026-09-20 14:54).
     */
    private fun enterForeground(): Boolean = try {
        if (Build.VERSION.SDK_INT >= 34) startForeground(ONGOING_ID, ongoing(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(ONGOING_ID, ongoing())
        foregroundStarted = true
        nm(this).cancel(PAUSED_ID)
        // Foreground starts work again: background callers may ask again too.
        clearForegroundBlock(this)
        true
    } catch (_: RuntimeException) {
        // IllegalStateException (incl. ForegroundServiceStartNotAllowedException), SecurityException,
        // InvalidForegroundServiceTypeException: all mean "not now".
        foregroundStarted = false
        false
    }

    override fun onCreate() {
        super.onCreate()
        AppContext.ensure(this)
        channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // A refused instance must still answer this start with startForeground(); stopping first
        // is exactly what crashed the app. startForeground() runs here, right after onCreate.
        if (!foregroundStarted && !enterForeground()) {
            // A null intent is Android restarting this sticky service after it killed the
            // process: always refused from the background, and no crash risk. Only a refused
            // explicit start arms the cooldown.
            if (AwayPolicy.armsCooldown(explicitStart = intent != null)) blockForegroundStarts(this)
            notifyPaused(this)
            AwayCatchUpWorker.soon(this)
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (scope == null) {
            val s = CoroutineScope(SupervisorJob() + Dispatchers.IO)
            scope = s
            running = true
            s.launch { listen() }
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // The system withdrew our foreground time budget; do not ask again until it is back.
        blockForegroundStarts(this)
        foregroundStarted = false
        scope?.cancel()
        scope = null
        running = false
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        notifyPaused(this)
        AwayCatchUpWorker.soon(this)
    }

    override fun onDestroy() {
        scope?.cancel()
        scope = null
        running = false
        super.onDestroy()
    }

    /** Read the stream forever; every failure is just a reconnect with backoff. */
    private suspend fun listen() {
        // Same 45 s socket timeout as the in-app client (the helm pings every
        // 20 s): a half-open socket after Doze otherwise reads nothing forever
        // instead of falling into the reconnect backoff below.
        val http = HttpClient(OkHttp) {
            install(HttpTimeout) {
                connectTimeoutMillis = 15_000
                socketTimeoutMillis = 45_000
            }
        }
        var backoff = 3_000L
        val stream = AwayStream(this, http)
        try {
            while (scope?.isActive == true) {
                val c = creds(this)
                if (c == null) {
                    // Not paired yet — idle cheaply rather than spinning.
                    delay(60_000)
                    continue
                }
                val (base, token) = c
                var refused = false
                try {
                    refused = stream.connect(base, token, untilReady = false, onOpen = { backoff = 3_000L }) {
                        scope?.isActive == true
                    } == AwayStream.Outcome.Refused
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Throwable) {
                    // network flap, helm restart, token rotation — all the same here
                }
                // A refused session stays refused until the app renews or re-pairs:
                // poll for that slowly instead of every few seconds forever.
                delay(if (refused) REFUSED_RETRY_MS else backoff)
                if (!refused) backoff = (backoff * 2).coerceAtMost(120_000L)
            }
        } finally {
            http.close()
        }
    }

    private fun ongoing(): Notification =
        NotificationCompat.Builder(this, CH_ONGOING)
            .setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
            .setContentTitle("Tiller")
            .setContentText("Listening for home alerts")
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setShowWhen(false)
            .build()

    companion object {
        const val CH_ALERT = "tiller-alerts"
        const val CH_ONGOING = "tiller-listening"
        /** Turn cards of conversations started from Tiller. */
        const val CH_TURNS = "tiller-turns"
        /** Turn cards of laptop/terminal sessions the helm only watches: the owner's switch for them. */
        const val CH_SESSION_TURNS = "tiller-session-turns"
        private const val ONGOING_ID = 4711
        private const val PAUSED_ID = 4712
        /**
         * `only=` makes this a background listener, not presence: see `pushWorthy` in the helm. Both
         * methods are alert-class, so the helm replays them from its alert window.
         */
        internal const val AWAY_STREAM = "api/events?only=tiller/notify,tiller/automations"
        private const val REFUSED_RETRY_MS = 10 * 60_000L

        /** The live listener runs in this process (the catch-up worker then has nothing to do). */
        @Volatile var running = false
            private set

        fun nm(ctx: Context): NotificationManager =
            ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        internal fun creds(ctx: Context): Pair<String, String>? {
            val url = SecureStorage.get(ctx, "url")?.trim()?.trimEnd('/')
            val token = SecureStorage.get(ctx, "token")?.trim()
            if (url.isNullOrEmpty() || token.isNullOrEmpty()) return null
            return url to token
        }

        @Volatile private var channelsMade = false

        fun channels(ctx: Context) {
            if (channelsMade) return
            val m = nm(ctx)
            m.createNotificationChannel(
                NotificationChannel(CH_ALERT, "Home alerts", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "Away mode: lights or TV left on" },
            )
            m.createNotificationChannel(
                NotificationChannel(CH_ONGOING, "Listening", NotificationManager.IMPORTANCE_MIN)
                    .apply { description = "Keeps the alert connection open" },
            )
            m.createNotificationChannel(
                NotificationChannel(CH_TURNS, "Agent turns", NotificationManager.IMPORTANCE_HIGH)
                    .apply { description = "A conversation you started finished its turn" },
            )
            m.createNotificationChannel(
                NotificationChannel(CH_SESSION_TURNS, "Laptop session turns", NotificationManager.IMPORTANCE_DEFAULT)
                    .apply { description = "A laptop session finished a turn. One card per session; turn this off to stop them." },
            )
            channelsMade = true
        }

        /** Raise one alert. The tag is the card's identity: a newer alert with the same tag replaces it. */
        fun show(ctx: Context, alert: AwayAlert) {
            // Inside the app the owner already sees turns, prompts and deliveries. An alert with
            // buttons (the away/goodbye offer) has no in-app twin, so it still raises.
            if (online.luchik.helm.MainActivity.onScreen && alert.actions.isEmpty()) return
            channels(ctx)
            val intent = Intent(ctx, MainActivity::class.java)
                // SINGLE_TOP so a live activity gets onNewIntent instead of being
                // torn down and rebuilt for a notification tap.
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if (alert.threadId != null) intent.putExtra(MainActivity.EXTRA_OPEN_THREAD, alert.threadId)
            // Request code per tag: with a shared code every alert would rewrite
            // the same PendingIntent and all of them would open the newest thread.
            val open = PendingIntent.getActivity(
                ctx, alert.tag.hashCode(), intent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val channel = when (awayChannelFor(alert)) {
                AwayChannel.Alerts -> CH_ALERT
                AwayChannel.AgentTurns -> CH_TURNS
                AwayChannel.SessionTurns -> CH_SESSION_TURNS
            }
            val b = NotificationCompat.Builder(ctx, channel)
                .setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
                .setContentTitle(alert.title)
                .setContentText(alert.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(alert.body))
                .setPriority(if (channel == CH_SESSION_TURNS) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_HIGH)
                .setCategory(if (channel == CH_SESSION_TURNS) NotificationCompat.CATEGORY_STATUS else NotificationCompat.CATEGORY_REMINDER)
                .setOnlyAlertOnce(alertsOnlyOnce(alert))
                .setAutoCancel(true)
                .setContentIntent(open)

            for (a in alert.actions) {
                val label = when (a) {
                    "goodbye" -> "Turn off"
                    "lights" -> "Lights only"
                    else -> a.replaceFirstChar { it.uppercase() }
                }
                b.addAction(0, label, ActionReceiver.intent(ctx, a, alert.tag))
            }
            if (alert.actions.isNotEmpty()) {
                b.addAction(0, "Ignore", ActionReceiver.intent(ctx, "ignore", alert.tag))
            }
            // Notification denial must not take the listener down with it.
            try { nm(ctx).notify(alert.tag.hashCode(), b.build()) } catch (_: SecurityException) { }
        }

        /**
         * Listener plumbing, filed with the "listening" card rather than the alerts it is about: the
         * catch-up worker still delivers meanwhile, so this must not sound or pop up (owner
         * 2026-11-05: "less notifications about background stuff").
         */
        fun notifyPaused(ctx: Context) {
            channels(ctx)
            val reopen = PendingIntent.getActivity(ctx, PAUSED_ID,
                Intent(ctx, MainActivity::class.java),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = NotificationCompat.Builder(ctx, CH_ONGOING)
                .setSmallIcon(online.luchik.helm.R.drawable.ic_stat_tiller)
                .setContentTitle("Home alerts delayed")
                .setContentText("Android paused the live listener, so alerts may arrive late. Open Tiller to reconnect.")
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setSilent(true)
                .setContentIntent(reopen)
                // Re-posted while it is still showing, it must not sound again.
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .build()
            // Notification denial must not turn a safe shutdown into a crash.
            try { nm(ctx).notify(PAUSED_ID, notification) } catch (_: SecurityException) { }
        }

        private const val PREFS = "tiller-away"
        private const val KEY_BLOCKED_UNTIL = "fgs_blocked_until"

        fun blockForegroundStarts(ctx: Context) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putLong(KEY_BLOCKED_UNTIL, System.currentTimeMillis() + AwayPolicy.FGS_COOLDOWN_MS).apply()
        }

        private fun clearForegroundBlock(ctx: Context) {
            val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (prefs.getLong(KEY_BLOCKED_UNTIL, 0L) != 0L) prefs.edit().remove(KEY_BLOCKED_UNTIL).apply()
        }

        fun foregroundStartsBlockedUntil(ctx: Context): Long =
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(KEY_BLOCKED_UNTIL, 0L)

        /**
         * Ask for the live listener. [visible]: called from an activity the owner is looking at,
         * which Android always lets enter the foreground, so the cooldown does not apply.
         * [quiet]: a background retry (the catch-up worker) that must not re-post the paused
         * notice every 15 minutes. True when the start was issued.
         */
        fun start(ctx: Context, visible: Boolean = false, quiet: Boolean = false): Boolean {
            if (AwayPolicy.startAction(System.currentTimeMillis(), foregroundStartsBlockedUntil(ctx), visible) ==
                AwayPolicy.StartAction.SkipBlocked) {
                // A recent refusal or timeout: asking again from the background could be answered
                // with a process kill. The catch-up worker covers alerts meanwhile.
                if (!quiet) notifyPaused(ctx)
                return false
            }
            val i = Intent(ctx, AwayService::class.java)
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i)
                else ctx.startService(i)
                true
            } catch (_: IllegalStateException) {
                // Includes ForegroundServiceStartNotAllowedException on API 31+: a background start.
                if (!quiet) notifyPaused(ctx)
                false
            } catch (_: SecurityException) {
                if (!quiet) notifyPaused(ctx)
                false
            }
        }
    }
}
